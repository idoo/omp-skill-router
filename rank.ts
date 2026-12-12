export interface Skill {
  name: string;
  description: string;
  source?: string;
  hide?: boolean;
  filePath?: string;
}

const noise = new Set((
  "a an and are as at be by can do for from help how in is it me my of on or please skill skills the this to use when with " +
  "для или как мне найти нужен по пожалуйста покажи про скилл скиллы что это"
).split(" "));

export function words(text: string): Set<string> {
  const terms = new Set<string>();
  for (let word of text.normalize("NFKC").toLowerCase().replaceAll("ё", "е").match(/[\p{L}\p{N}]+(?:\+\+|#)?/gu) ?? []) {
    if (word.length < 2 || noise.has(word) || /^\d+$/.test(word)) continue;
    // Keep word boundaries (go != google), but allow common inflections.
    word = word.replace(/^([а-я]{4,}?)(?:иями|ями|ами|ого|ому|ыми|ими|ах|ях|ов|ам|ям|ом|ем|ой|ий|ая|ые|ие|ию|ия|[аеиоуыюя])$/, "$1");
    terms.add(word.replace(/^([a-z]{4,}?)(?:ing|ed|s)$/, "$1"));
  }
  return terms;
}

interface Context {
  project: string;
  pins: readonly string[];
}

function rank(skills: readonly Skill[], query: string, limit: number, context?: Context): Skill[] {
  if (!(limit >= 1)) return [];
  const requested = query.trim().toLowerCase().replace(/^skill:\/\//, "");
  const qualified = !/\s/.test(requested) && (requested.includes(":") || /^skill:\/\//i.test(query.trim()));
  const weights = new Map<string, number>();
  const project = context?.project.trim() ?? "";
  for (const word of words(project)) weights.set(word, 1);
  // The folder name is more specific than the rest of the stack.
  for (const word of words(project.split(/\s/, 1)[0])) weights.set(word, 3);
  for (const word of words(requested)) weights.set(word, (weights.get(word) ?? 0) + 5);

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
        else if (description.has(word)) score += weight;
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
