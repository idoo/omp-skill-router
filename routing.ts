import { projectCatalog } from './catalog.ts';
import { suggestions } from './followup.ts';
import { fileSignals, projectSignals } from './project.ts';
import type { Skill } from './rank.ts';

interface Selection {
  project: string;
  query: string;
  pins: readonly string[];
  window?: number;
}

// State belongs to one active branch. No prompt, file path or usage history is persisted here.
export class Routing {
  private cwd?: string;
  private base?: Selection;
  private focus = '';
  private recent: string[] = [];
  private files: string[] = [];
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
    } else {
      const signal = fileSignals(path);
      if (signal) this.files = [signal, ...this.files.filter(s => s !== signal)].slice(0, 2);
    }
  }

  refresh(reason: 'compaction' | 'manual' | 'project' | 'context window') {
    this.reason = reason;
    this.base = this.pending = this.names = undefined;
    this.announced.clear();
  }

  prepare(prompt: string[], skills: readonly Skill[], cwd: string, text: string,
    leaf: string | null, window?: number) {
    if (this.cwd !== undefined && this.cwd !== cwd) {
      this.focus = '';
      this.recent = [];
      this.files = [];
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
        project: [projectSignals(cwd), ...this.files].join(' '),
        query: '',
        pins: [...this.pins, ...carry],
        window,
      };
      this.files = [];
      this.recent = [];
    }
    const base = this.base;
    // Test topic changes against the host's eligible catalog, not a list of
    // phrases. A weak reply keeps the task even on the first turn after compact.
    let matches: string[] = [];
    const result = projectCatalog(prompt, skills, base.project, visible => {
      matches = suggestions(visible, query);
      if (!this.focus || matches.length) this.focus = query;
      if (rebuild) base.query = this.focus;
      return base.query;
    }, this.limit, base.pins, base.window);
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
      hints = matches
        .filter(name => !result.names.includes(name) && !this.announced.has(name) && !this.recent.includes(name))
        .slice(0, Math.min(3, room));
    }
    this.pending = { leaf, hints, rebuild };
    return { systemPrompt: result.systemPrompt, hints };
  }
}
