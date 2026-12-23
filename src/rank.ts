export interface Skill {
  name: string;
  description: string;
  source?: string;
  hide?: boolean;
  filePath?: string;
}

const boundaries = new Intl.Segmenter("und", { granularity: "word" });

function* tokens(text: string) {
  for (const token of text.normalize("NFKC").match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:\+\+|#)?/gu) ?? []) {
    if (!/\p{L}/u.test(token)) continue;
    // Let Unicode word boundaries separate adjacent prose and identifiers in
    // scripts without spaces. Keep punctuation on short identifiers intact.
    if (/\p{Lo}/u.test(token)) {
      for (const { segment, index, isWordLike } of boundaries.segment(token)) {
        if (!isWordLike || !/\p{L}/u.test(segment)) continue;
        const end = index + segment.length;
        yield token[end] === "+" || token[end] === "#" ? token.slice(index) : segment;
      }
    } else if (token.length > 1) yield token;
  }
}

export function words(text: string): Set<string> {
  const terms = new Set<string>();
  for (const token of tokens(text)) terms.add(token.toLowerCase());
  return terms;
}

// A single changed ending is weak evidence in prose, never in an identifier.
// In particular, a longer word sharing the entire prefix is not an inflection.
export function near(a: string, b: string): boolean {
  if (a.length < 5 || a.length !== b.length || a[0] !== b[0] || a.at(-1) === b.at(-1)) return false;
  return a.slice(0, -1) === b.slice(0, -1) && /^\p{L}{5,}$/u.test(a) && /\p{L}$/u.test(b);
}

export interface Evidence {
  semantic?: ReadonlyMap<string, number>;
  usage?: ReadonlyMap<string, { count: number; state: string }>;
  duplicates?: readonly [string, string][];
  reasons?: Map<string, string>;
}

// E5 similarities have a high query-dependent baseline. Compare only within
// the eligible catalog; a uniform cloud is not evidence of a topic switch.
export function semanticMatches(skills: readonly Skill[], scores?: ReadonlyMap<string, number>) {
  const best = new Map<string, number>();
  if (!scores?.size || !skills.length) return best;
  const rows: [string, number][] = [];
  let total = 0;
  for (const { name } of skills) {
    const value = scores.get(name);
    if (value === undefined || !Number.isFinite(value)) continue;
    rows.push([name, value]);
    total += value;
  }
  if (!rows.length) return best;
  rows.sort((a, b) => b[1] - a[1]);
  const mean = total / rows.length;
  // Even the closest hit can be irrelevant for acknowledgements. A relative
  // gap alone also overstates weak matches in a multilingual catalog.
  const cutoff = Math.max(0.82, rows[0][1] - 0.023, rows.length > 1 ? mean + 0.02 : 0.88);
  for (const [name, score] of rows) {
    if (score < cutoff || best.size >= 6) break;
    best.set(name, score);
  }
  return best;
}

interface Context {
  project: string;
  pins: readonly string[];
}

function rank(skills: readonly Skill[], query: string, limit: number, context?: Context, evidence?: Evidence): Skill[] {
  if (!(limit >= 1)) return [];
  const raw = query.trim().replace(/^skill:\/\//i, "");
  const requested = raw.toLowerCase();
  const qualified = !/\s/.test(requested) && (requested.includes(":") || /^skill:\/\//i.test(query.trim()));
  const weights = new Map<string, number>();
  const project = context?.project.trim() ?? "";
  for (const word of words(project)) weights.set(word, 1);
  // The folder name is more specific than the rest of the stack.
  for (const word of words(project.split(/\s/, 1)[0])) weights.set(word, 3);
  const terms = new Map<string, boolean>();
  // Short lowercase words in prose are weak evidence on their own. Retain
  // title, standalone and project hits, and case or punctuation cues like Go.
  for (const token of tokens(raw)) {
    const word = token.toLowerCase();
    terms.set(word, terms.get(word) || !/^\p{Ll}{2,3}$/u.test(token));
  }
  for (const word of terms.keys()) weights.set(word, (weights.get(word) ?? 0) + 5);

  const related = semanticMatches(skills, evidence?.semantic);
  const peak = related.values().next().value ?? 0;
  const reasons = evidence?.reasons;
  const matches = new Map<string, { skill: Skill; tier: number; score: number }>();
  for (const skill of skills) {
    if (context && skill.hide) continue;
    const exact = requested === skill.name.toLowerCase();
    if (!context && qualified && !exact) continue;
    const pin = context?.pins.indexOf(skill.name) ?? -1;
    let tier = 0;
    if (context && pin >= 0) tier = 3 + context.pins.length - pin;
    else if (exact) tier = 2;
    else if (context && skill.source?.endsWith(":project")) tier = 1;

    let score = 0;
    let taskScore = 0;
    if (weights.size) {
      const name = words(skill.name);
      const description = words(skill.description);
      for (const [word, weight] of weights) {
        const before = score;
        if (name.has(word)) score += 2 * weight;
        else if (weight === 5 && terms.size > 1 && !terms.get(word)) continue;
        else if (description.has(word)) score += weight;
        else if (weight === 5 && word.length >= 5) {
          for (const other of description) {
            if (near(word, other)) {
              score += weight / 2;
              break;
            }
          }
        }
        if (terms.has(word)) taskScore += score - before;
      }
    }
    const semantic = related.get(skill.name);
    const history = evidence?.usage?.get(skill.name);
    const lexical = score;
    if (semantic !== undefined) score += 12 + (semantic - peak) * 200;
    // History breaks ties; it cannot turn an unrelated skill into a match.
    const prior = history?.state === 'active' ? Math.min(4, Math.log2(1 + history.count)) : 0;
    if (score || tier) score += prior;
    if (reasons) {
      const parts: string[] = [];
      if (pin >= 0) parts.push('pinned or recently read');
      else if (exact) parts.push('exact name');
      else if (tier) parts.push('project scope');
      if (taskScore) parts.push(`task +${taskScore}`);
      if (lexical > taskScore) parts.push(`project / workflow +${lexical - taskScore}`);
      if (semantic !== undefined) parts.push(`E5 ${semantic.toFixed(3)}`);
      if (history?.count) parts.push(`${history.count} project reads (${history.state})${prior && score ? ` +${prior.toFixed(1)}` : ''}`);
      if (!score && !tier) parts.push('no qualifying match');
      reasons.set(skill.name, parts.join(', '));
    }
    // Leave unused slots empty rather than promote arbitrary catalogue entries.
    if (!tier && !score) continue;
    const prev = matches.get(skill.name);
    if (!prev || tier > prev.tier || (tier === prev.tier && score > prev.score)) {
      matches.set(skill.name, { skill, tier, score });
    }
  }
  const order = [...matches.values()]
    .sort((a, b) => b.tier - a.tier || b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  if (!evidence?.duplicates?.length) return order.slice(0, limit).map(row => row.skill);
  const chosen: Skill[] = [];
  const deferred: Skill[] = [];
  const covered = new Set<string>();
  for (const { skill, tier } of order) {
    if (tier < 2 && covered.has(skill.name)) {
      deferred.push(skill);
      if (reasons) reasons.set(skill.name, `${reasons.get(skill.name)}; lower priority: possible duplicate`);
      continue;
    }
    chosen.push(skill);
    for (const [a, b] of evidence.duplicates) {
      if (a === skill.name) covered.add(b);
      if (b === skill.name) covered.add(a);
    }
  }
  return chosen.concat(deferred).slice(0, limit);
}

export function shortlist(skills: readonly Skill[], project: string, query: string, limit: number, pins: readonly string[], evidence?: Evidence): string[] {
  return rank(skills, query, limit, { project, pins }, evidence).map(skill => skill.name);
}

export function search(skills: readonly Skill[], query: string, limit: number, evidence?: Evidence): Skill[] {
  return rank(skills, query, limit, undefined, evidence);
}
