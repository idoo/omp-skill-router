import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { Routing } from './src/routing.ts';
import { search, words, type Evidence, type Skill } from './src/rank.ts';
import { lastReport, reviewDue, runReview, settings } from './src/schedule.ts';
import { ServerBusy } from './src/review.ts';
import { Semantic } from './src/semantic.ts';
import { Usage, lifecycle, type UsageSnapshot } from './src/usage.ts';
import { CreationGuard, draftSkill } from './src/guard.ts';
import { Workflow } from './src/workflow.ts';

function matches(skills: readonly Skill[], query: string, evidence: Evidence) {
  const hits = search(skills, query.trim(), 8, evidence);
  return hits.map(skill => `skill://${skill.name} — ${skill.description.replace(/\s+/g, ' ').slice(0, 240)}`).join('\n') || 'No matching skills.';
}

export default function skillRouter(pi: ExtensionAPI) {
  const dir = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.omp', 'agent'), 'skill-router');
  const { limit, pins, endpoint, semantic } = settings(dir);
  const encoder = new Semantic(dir, semantic);
  let usage: Usage | undefined;
  let history: UsageSnapshot | undefined;
  let historyIssue = '';
  let workflow = new Workflow();
  let guard = new CreationGuard();
  let project: string | undefined;
  let duplicates: [string, string][] = [];
  function snapshot(ctx: ExtensionContext) {
    try {
      usage ??= new Usage(dir);
      history = usage.snapshot(ctx.cwd, ctx.skills);
      historyIssue = '';
    } catch {
      history = undefined;
      historyIssue = 'Project usage store unavailable';
    }
    return history;
  }
  async function find(ctx: ExtensionContext, query: string) {
    const scores = await encoder.scores(ctx.skills, query, true);
    return matches(ctx.skills, query, { semantic: scores, usage: snapshot(ctx), duplicates });
  }
  let routing = new Routing(limit, pins);
  let active: AbortController | undefined;

  function reset() {
    active?.abort();
    history = project = undefined;
    workflow = new Workflow();
    guard = new CreationGuard();
    routing = new Routing(limit, pins);
  }
  pi.on('session_start', (_, ctx) => {
    if (ctx.agent.kind === 'main') encoder.warm(ctx.skills);
  });
  pi.on('session_shutdown', () => {
    active?.abort();
    usage?.close();
    usage = undefined;
  });
  pi.on('session_switch', reset);
  pi.on('session_clear', reset);
  pi.on('session_branch', reset);
  pi.on('session_tree', reset);
  pi.on('session_compact', () => routing.refresh('compaction'));
  pi.on('auto_compaction_end', event => {
    if (!event.aborted && !event.skipped && !event.errorMessage && event.action === 'shake') {
      routing.refresh('compaction');
    }
  });
  pi.on('tool_call', async (event, ctx) => {
    const draft = draftSkill(event.toolName, event.input);
    if (!draft) return;
    const skills = ctx.skills.filter(s => s.source === 'omp-managed:user');
    const scores = await encoder.scores(skills, `${draft.name}: ${draft.description}`);
    const reason = guard.check(draft, skills, scores);
    if (reason) return { block: true, reason };
  });
  pi.on('tool_result', (event, ctx) => {
    const path = event.input.path;
    if (!event.isError && event.toolName === 'read' && typeof path === 'string') {
      const location = path.replace(/(?::(?:raw|[-\d,+]+))+$/, '');
      const name = location.startsWith('skill://')
        ? location.slice('skill://'.length).split('/')[0]
        : ctx.skills.find(skill => skill.filePath === location)?.name;
      if (name && ctx.skills.some(skill => skill.name === name)) {
        routing.observe(`skill://${name}`);
        try {
          usage ??= new Usage(dir);
          usage.record(ctx.cwd, name);
        } catch { historyIssue = 'Could not save project usage'; }
        return;
      }
    }
    const signal = workflow.observe(event);
    if (!signal) return;
    const hints = routing.workflowHints(signal);
    if (hints.length) return {
      additionalContext: `Relevant workflow references (read only if applicable): ${hints.map(n => `skill://${n}`).join(', ')}`,
    };
  });
  pi.on('before_agent_start', async (event, ctx) => {
    if (event.reason === 'revive') return;
    active?.abort();
    if (project !== ctx.cwd) {
      workflow = new Workflow();
      guard = new CreationGuard();
      project = ctx.cwd;
      history = undefined;
    }
    if (!routing.names || !history) {
      snapshot(ctx);
      duplicates = lastReport(dir)?.pairs ?? [];
    }
    const current = routing;
    const scores = words(event.prompt.slice(0, 1024)).size >= 3
      ? await encoder.scores(ctx.skills, event.prompt) : undefined;
    if (current !== routing || project !== ctx.cwd) return;
    const { systemPrompt, hints } = routing.prepare(event.systemPrompt, ctx.skills, ctx.cwd,
      event.prompt, ctx.sessionManager.getLeafId(), ctx.model?.contextWindow ?? undefined,
      { semantic: scores, usage: history, duplicates }, workflow.snapshot());
    const changed = systemPrompt.some((part, i) => part !== event.systemPrompt[i]);
    if (!changed && !hints.length) return;
    return {
      ...(changed ? { systemPrompt } : {}),
      ...(hints.length ? { message: {
        customType: 'skill-router',
        display: false,
        content: `Other matching skills for this request (read if relevant): ${hints.map(n => `skill://${n}`).join(', ')}`,
      } } : {}),
    };
  });

  pi.registerTool({
    name: 'search_skills', label: 'Search skills', approval: 'read', loadMode: 'essential',
    description: 'The skill list is a shortlist. Search all installed skills by topic or name; read matches with read skill://<name> before use or creating a similar skill.',
    parameters: pi.zod.object({ query: pi.zod.string() }),
    async execute(_id, { query }, _signal, _update, ctx) {
      return { content: [{ type: 'text', text: await find(ctx, query) }], details: {} };
    },
  });

  async function check(ctx: ExtensionContext, force: boolean) {
    if (!endpoint || active) return;
    const controller = new AbortController();
    active = controller;
    try {
      if (!force && !reviewDue(dir)) return;
      const neighbors = await encoder.neighbors(ctx.skills.filter(s => s.source === 'omp-managed:user'));
      if (controller.signal.aborted) return;
      const report = await runReview(dir, endpoint, ctx.skills, controller.signal, force, undefined, neighbors);
      if (report) duplicates = report.pairs;
      if (report && (force || report.pairs.length)) {
        ctx.ui.notify(`Skill review: ${report.pairs.length} possible duplicates in ${report.compared} pairs. /skill-router report`, 'info');
      } else if (!report && force) ctx.ui.notify('No managed user skills to review.', 'info');
    } catch (error) {
      if (!force && error instanceof ServerBusy) return;
      if (!controller.signal.aborted) ctx.ui.notify(`Skill review failed: ${error instanceof Error ? error.message : String(error)}`, 'warning');
    } finally { active = undefined; }
  }
  if (endpoint) {
    pi.on('session_start', (_, ctx) => {
      if (ctx.agent.kind !== 'main' || !ctx.hasUI) return;
      ctx.setInterval(() => {
        if (ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.getAsyncJobSnapshot()?.running.length) {
          void check(ctx, false);
        }
      }, 60_000);
    });
  }

  pi.registerCommand('skill-router', {
    description: 'Inspect routing: explain [name], lifecycle [state] [page], find <topic>, refresh, review, report',
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg === 'explain' || arg.startsWith('explain ')) {
        const info = routing.explain(arg.slice(7).trim(), ctx.skills);
        return ctx.ui.notify([encoder.status, historyIssue, info].filter(Boolean).join('\n'), 'info');
      }
      if (arg === 'lifecycle' || arg.startsWith('lifecycle ')) {
        const info = snapshot(ctx);
        return ctx.ui.notify(info ? lifecycle(info, arg.slice(9).trim()) : historyIssue, info ? 'info' : 'warning');
      }
      if (arg === 'refresh') {
        routing.refresh('manual');
        ctx.ui.notify('The next prompt will rebuild the skill list.', 'info');
        return;
      }
      if (arg === 'review') {
        if (!endpoint) ctx.ui.notify(`Set endpoint in ${join(dir, 'config.json')} and restart omp.`, 'warning');
        else if (active) ctx.ui.notify('Review in progress.', 'info');
        else void check(ctx, true);
        return;
      }
      if (arg === 'report') {
        const report = lastReport(dir);
        ctx.ui.notify(report ? [`${report.date} · ${report.compared} compared · ${report.pairs.length} possible duplicates`,
          ...report.pairs.map(pair => pair.join(' ↔ '))].join('\n') : 'No review yet.', 'info');
        return;
      }
      if (arg) return ctx.ui.notify(await find(ctx, arg.replace(/^find\s+/, '')), 'info');
      const { names, reason } = routing;
      if (!names) return ctx.ui.notify(`Up to ${limit} skills on next prompt · /skill-router find <topic>`, 'info');
      ctx.ui.notify(`Shortlist ${names.length}/${ctx.skills.length} · ${reason} · ${encoder.status}\n/skill-router explain [name] · lifecycle · refresh\n${names.join(', ')}`, 'info');
    },
  });
}
