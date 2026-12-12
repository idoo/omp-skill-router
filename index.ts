import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { Routing } from './routing.ts';
import { search, type Skill } from './rank.ts';
import { lastReport, runReview, settings } from './schedule.ts';
import { ServerBusy } from './review.ts';

function matches(skills: readonly Skill[], query: string) {
  const hits = search(skills, query.trim(), 8);
  return hits.map(skill => `skill://${skill.name} — ${skill.description.replace(/\s+/g, ' ').slice(0, 240)}`).join('\n') || 'No matching skills.';
}

export default function skillRouter(pi: ExtensionAPI) {
  const dir = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.omp', 'agent'), 'skill-router');
  const { limit, pins, endpoint } = settings(dir);
  let routing = new Routing(limit, pins);
  let active: AbortController | undefined;

  function reset() {
    active?.abort();
    routing = new Routing(limit, pins);
  }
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
  pi.on('tool_result', event => {
    if (event.isError || (event.toolName !== 'read' && event.toolName !== 'write')) return;
    if (typeof event.input.path === 'string') routing.observe(event.input.path);
  });
  pi.on('before_agent_start', (event, ctx) => {
    if (event.reason === 'revive') return;
    active?.abort();
    const { systemPrompt, hints } = routing.prepare(event.systemPrompt, ctx.skills, ctx.cwd,
      event.prompt, ctx.sessionManager.getLeafId(), ctx.model?.contextWindow ?? undefined);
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
      return { content: [{ type: 'text', text: matches(ctx.skills, query) }], details: {} };
    },
  });

  async function check(ctx: ExtensionContext, force: boolean) {
    if (!endpoint || active) return;
    const controller = new AbortController();
    active = controller;
    try {
      const report = await runReview(dir, endpoint, ctx.skills, controller.signal, force);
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
    pi.on('session_shutdown', () => { active?.abort(); });
  }

  pi.registerCommand('skill-router', {
    description: 'Show active skills, find <topic>, refresh on next prompt, review duplicates, or show report',
    handler: async (args, ctx) => {
      const arg = args.trim();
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
      if (arg) return ctx.ui.notify(matches(ctx.skills, arg.replace(/^find\s+/, '')), 'info');
      const { names, reason } = routing;
      if (!names) return ctx.ui.notify(`Up to ${limit} skills on next prompt · /skill-router find <topic>`, 'info');
      ctx.ui.notify(`Shortlist ${names.length}/${ctx.skills.length} · ${reason} · /skill-router refresh\n${names.join(', ')}`, 'info');
    },
  });
}
