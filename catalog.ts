import { shortlist, type Skill, type Evidence } from './rank.ts';

function readRows(body: string, available: Map<string, Skill>) {
  const rows = new Map<string, string>();
  // The newline before </skills> belongs to the final row.
  for (const line of body.slice(0, -1).split('\n')) {
    const match = /^- (\S+?):(?: |$)/.exec(line);
    if (!match || !available.has(match[1]) || rows.has(match[1])) return;
    rows.set(match[1], line + '\n');
  }
  return rows;
}

// Only narrow the rows omp actually included. In particular, never synthesize
// entries from a manual skill, another extension's exclusions or a disabled list.
export function projectCatalog(prompt: string[], skills: readonly Skill[], project: string,
  query: string | ((visible: readonly Skill[]) => string), limit: number, pins: readonly string[], contextWindow?: number,
  evidence?: Evidence) {
  const visible: Skill[] = [];
  const rows = new Map<string, string>();
  const blocks: { part: number; start: number; end: number; names: string[] }[] = [];
  let available: Map<string, Skill> | undefined;
  let length = 0;
  // Share one count and length budget even if the catalog spans prompt parts.
  for (const [part, text] of prompt.entries()) {
    for (const match of text.matchAll(/^<skills>\n([\s\S]*?)^<\/skills>$/gm)) {
      available ??= new Map(skills.map(s => [s.name, s]));
      const entries = readRows(match[1], available);
      if (!entries) continue; // An unfamiliar block is neither rewritten nor used for hints.
      const start = match.index + '<skills>\n'.length;
      const names: string[] = [];
      blocks.push({ part, start, end: start + match[1].length, names });
      for (const [name, row] of entries) {
        const skill = available.get(name)!;
        if (skill.hide || rows.has(name)) continue;
        visible.push(skill);
        names.push(name);
        rows.set(name, row);
        length += row.length;
      }
    }
  }

  const task = typeof query === 'string' ? query : query(visible);
  let budget = contextWindow === undefined ? 14_000 : Math.max(1500, Math.min(14_000, Math.floor(contextWindow * 0.1)));
  const reasons = evidence?.reasons;
  const small = visible.length <= limit;
  if (!small || length > budget) {
    // shortlist ranks pins first. Look past oversized matches to fill their slots.
    const order = shortlist(visible, project, task, visible.length, pins, evidence);
    const keep = new Set<string>();
    function fit(name: string) {
      const cost = rows.get(name)!.length;
      if (keep.has(name)) return;
      if (cost > budget) {
        reasons?.set(name, `${reasons.get(name) || 'eligible'}; length budget (${cost} > ${budget})`);
        return;
      }
      keep.add(name);
      budget -= cost;
    }
    for (const name of order) {
      if (keep.size >= limit) {
        reasons?.set(name, `${reasons.get(name)}; count limit ${limit}`);
        continue;
      }
      fit(name);
    }
    // Small catalogs need no relevance threshold, even if one row was too long.
    if (small) for (const name of rows.keys()) fit(name);
    for (const name of rows.keys()) if (!keep.has(name)) rows.delete(name);
  }
  if (reasons) {
    for (const [name, row] of rows) {
      reasons.set(name, `${reasons.get(name) || 'small catalog'}; ${row.length} characters`);
    }
  }

  const systemPrompt = prompt.slice();
  // Replace from the end so earlier offsets stay valid. Never edit a description.
  for (const { part, start, end, names } of blocks.reverse()) {
    let body = '';
    for (const name of names) body += rows.get(name) ?? '';
    if (body.length === end - start) continue;
    const text = systemPrompt[part];
    systemPrompt[part] = text.slice(0, start) + body + text.slice(end);
  }
  return { systemPrompt, names: [...rows.keys()], visible };
}
