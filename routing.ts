import { projectCatalog } from './catalog.ts';
import { suggestions } from './followup.ts';
import { projectSignals } from './project.ts';
import { semanticMatches, words, type Evidence, type Skill } from './rank.ts';

interface Selection {
  project: string;
  query: string;
  pins: readonly string[];
  window?: number;
  evidence: Evidence;
}

// State belongs to one active branch. No prompt, file path or usage history is persisted here.
export class Routing {
  private cwd?: string;
  private base?: Selection;
  private focus = '';
  private focusScores?: ReadonlyMap<string, number>;
  private reasons = new Map<string, string>();
  private hinted = new Map<string, string>();
  private recent: string[] = [];
  private announced = new Set<string>();
  private pending?: { leaf: string | null; hints: string[]; rebuild: boolean };
  private eligible: readonly Skill[] = [];
  names?: string[];
  reason = 'start';

  constructor(private limit: number, private pins: readonly string[]) {}

  observe(path: string) {
    if (path.startsWith('skill://')) {
      const name = path.slice('skill://'.length).split('/')[0];
      if (this.eligible.some(s => s.name === name) && !this.pins.includes(name)) {
        this.recent = [name, ...this.recent.filter(n => n !== name)].slice(0, 3);
      }
    }
  }

  refresh(reason: 'compaction' | 'manual' | 'project' | 'context window') {
    this.reason = reason;
    this.base = this.pending = this.names = undefined;
    this.announced.clear();
    this.hinted.clear();
    this.reasons.clear();
  }

  explain(name: string, skills: readonly Skill[]) {
    if (!this.names) return 'Selection pending the next prompt.';
    const explain = (key: string) => {
      const skill = skills.find(s => s.name === key);
      if (!skill) return `${key}: not installed`;
      if (skill.hide) return `${key}: manual only`;
      const selected = this.names?.includes(key);
      const decision = this.reasons.get(key) ?? 'not in the host automatic catalog';
      const hint = this.hinted.get(key);
      return `${key}: ${selected ? 'selected' : 'omitted'} · ${decision}${hint ? ` · hinted: ${hint}` : ''}`;
    };
    if (name) return explain(name.replace(/^skill:\/\//, ''));
    const omitted = Array.from(this.reasons.keys()).filter(key => !this.names?.includes(key));
    return [`${this.reason} · ${this.names.length} selected · ${omitted.length} omitted`,
      ...this.names.slice(0, 6).map(explain), ...omitted.slice(0, 3).map(explain),
      'Use /skill-router explain <name> for an individual decision.'].join('\n');
  }

  workflowHints(signal: string): string[] {
    const room = 12 - this.announced.size - (this.pending?.hints.length ?? 0);
    if (!this.names || room <= 0) return [];
    const hints = suggestions(this.eligible, signal).filter(name =>
      /^[a-zA-Z0-9._:-]{1,128}$/.test(name) && !this.names?.includes(name) &&
      !this.announced.has(name) && !this.pending?.hints.includes(name) && !this.recent.includes(name)
    ).slice(0, Math.min(2, room));
    for (const name of hints) {
      this.announced.add(name);
      this.hinted.set(name, 'workflow');
    }
    return hints;
  }

  prepare(prompt: string[], skills: readonly Skill[], cwd: string, text: string,
    leaf: string | null, window?: number, evidence: Evidence = {}, workflow = '') {
    if (this.cwd !== undefined && this.cwd !== cwd) {
      this.focus = '';
      this.focusScores = undefined;
      this.recent = [];
      this.refresh('project');
    } else if (this.base && this.base.window !== window) {
      this.refresh('context window');
    }
    this.cwd = cwd;
    const query = text.slice(0, 4096);
    const rebuild = !this.base || (this.pending?.leaf === leaf && this.pending.rebuild && leaf !== null);
    if (!this.base) {
      // Preserve room for current work even in small, heavily pinned catalogs.
      const carry = this.recent.slice(0, Math.max(0, this.limit - this.pins.length - 1));
      this.base = {
        project: [projectSignals(cwd), workflow].join(' '),
        query: '',
        pins: [...this.pins, ...carry],
        window,
        evidence: { ...evidence, reasons: this.reasons },
      };
      this.recent = [];
    }
    const base = this.base;
    this.reasons.clear();
    let semantic: string[] = [];
    // Test topic changes against the host's eligible catalog, not a list of
    // phrases. A weak reply keeps the task even on the first turn after compact.
    let matches: string[] = [];
    const result = projectCatalog(prompt, skills, base.project, visible => {
      matches = suggestions(visible, query);
      // Short ungrounded replies should not redirect the task on cosine alone.
      if (words(query).size >= 3 && !query.includes('skill://')) {
        const related = semanticMatches(visible, evidence.semantic);
        // Interrupting an active task needs stronger evidence than initial retrieval.
        semantic = [...related].filter(([, score]) => score >= 0.85).slice(0, 2).map(([name]) => name);
      }
      if (!this.focus || matches.length || semantic.length) {
        this.focus = query;
        this.focusScores = evidence.semantic;
      }
      if (rebuild) {
        base.query = this.focus;
        base.evidence.semantic = this.focusScores;
      }
      return base.query;
    }, this.limit, base.pins, base.window, base.evidence);
    this.names = result.names;
    this.eligible = result.visible;

    // Preparation can replay before the host accepts an override. Don't consume
    // a hint on the discarded attempt or advance the budget twice.
    if (this.pending && (this.pending.leaf !== leaf || leaf === null)) {
      for (const name of this.pending.hints) this.announced.add(name);
      this.pending = undefined;
    }
    const room = 12 - this.announced.size;
    let hints: string[] = [];
    if (!rebuild && room > 0) {
      hints = [...new Set([...matches, ...semantic])]
        .filter(name => !result.names.includes(name) && !this.announced.has(name) && !this.recent.includes(name))
        .slice(0, Math.min(3, room));
    }
    for (const name of hints) this.hinted.set(name, matches.includes(name) ? 'task terms' : 'E5');
    this.pending = { leaf, hints, rebuild };
    return { systemPrompt: result.systemPrompt, hints };
  }
}
