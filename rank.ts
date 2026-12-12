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

interface Context {
  project: string;
  pins: readonly string[];
}

function rank(skills: readonly Skill[], query: string, limit: number, context?: Context): Skill[] {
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
    if (weights.size) {
      const name = words(skill.name);
      const description = words(skill.description);
      for (const [word, weight] of weights) {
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
      }
    }
    // Leave unused slots empty rather than promote arbitrary catalogue entries.
    if (!tier && !score) continue;
    const prev = matches.get(skill.name);
    if (!prev || tier > prev.tier || (tier === prev.tier && score > prev.score)) {
      matches.set(skill.name, { skill, tier, score });
    }
  }
  return [...matches.values()]
    .sort((a, b) => b.tier - a.tier || b.score - a.score || (a.skill.name < b.skill.name ? -1 : 1))
    .slice(0, limit)
    .map(({ skill }) => skill);
}

export function shortlist(skills: readonly Skill[], project: string, query: string, limit: number, pins: readonly string[]): string[] {
  return rank(skills, query, limit, { project, pins }).map(skill => skill.name);
}

export function search(skills: readonly Skill[], query: string, limit: number): Skill[] {
  return rank(skills, query, limit);
}
