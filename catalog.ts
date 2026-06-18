import { shortlist, type Skill } from './rank.ts';

// Only narrow the rows omp actually included. In particular, never synthesize
// entries from a manual skill, another extension's exclusions or a disabled list.
export function projectCatalog(prompt: string[], skills: readonly Skill[], project: string,
  query: string, limit: number, pins: readonly string[]) {
  const names: string[] = [];
  const systemPrompt = prompt.map(part => {
    if (!part.includes('<skills>\n')) return part;
    return part.replace(/^<skills>\n([\s\S]*?)^<\/skills>$/gm, (block, body: string) => {
      const available = new Map(skills.map(s => [s.name, s]));
      const rows = new Map<string, string>();
      const visible: Skill[] = [];
      for (const row of body.trimEnd().split('\n')) {
        const match = /^- (\S+?):(?: |$)/.exec(row);
        const skill = match && available.get(match[1]);
        // A different prompt dialect or user-authored text: leave it intact.
        if (!skill || rows.has(skill.name)) return block;
        rows.set(skill.name, row);
        visible.push(skill);
      }
      if (visible.length <= limit) {
        names.push(...rows.keys());
        return block;
      }
      const keep = new Set(shortlist(visible, project, query, limit, pins));
      const lines: string[] = [];
      for (const [name, row] of rows) {
        if (!keep.has(name)) continue;
        names.push(name);
        lines.push(row);
      }
      return ['<skills>', ...lines, '</skills>'].join('\n');
    });
  });
  return { systemPrompt, names };
}
