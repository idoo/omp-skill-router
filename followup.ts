import { near, words, type Skill } from "./rank.ts";

function intent(query: string) {
  const named = new Set<string>();
  // Don't leak a namespace or a missing/hidden reference into fuzzy matching.
  const short = new Set<string>();
  const terms = words(query.replace(/(?:skill:\/\/)?[\p{L}\p{N}_-]+(?:[.:][\p{L}\p{N}_-]+)*/giu, token => {
    if (/^\p{Ll}{2,3}$/u.test(token)) short.add(token);
    token = token.toLowerCase();
    if (token.includes(":")) {
      named.add(token.replace(/^skill:\/\//, ""));
      return " ";
    }
    // A literal slug can name a skill even when its words are generic.
    if (/[\p{L}\p{N}][_-][\p{L}\p{N}]/u.test(token)) named.add(token);
    return token;
  }));
  // Two short function words are not independent evidence. Keep identifiers
  // such as Go, SQL, C++ and exact names, even in otherwise short requests.
  if (terms.size > 1) for (const word of short) terms.delete(word);
  return { named, terms };
}

export function suggestions(visible: readonly Skill[], query: string): string[] {
  const { named, terms } = intent(query.normalize("NFKC"));
  if (!named.size && !terms.size) return [];
  named.add(query.trim().toLowerCase());

  const seen = new Set<string>();
  const frequency = new Map<string, number>();
  const matches: { name: string; hits: string[]; titles: number }[] = [];
  const scores = new Map<string, number>();
  for (const { name, description, hide } of visible) {
    if (hide || seen.has(name)) continue;
    seen.add(name);
    const exact = named.has(name.toLowerCase());
    if (exact) scores.set(name, Infinity);
    if (!terms.size) continue;
    const used = new Set<string>();
    const title = words(name.slice(name.lastIndexOf(":") + 1));
    const summary = words(description);
    const hits: string[] = [];
    let titles = 0;
    for (const term of terms) {
      if (title.has(term)) {
        titles++;
      } else if (!summary.has(term)) {
        // A shared ending variant is supporting evidence, never a trigger
        // by itself. Don't count two variants of the same word twice.
        if (terms.size < 2 || term.length < 5) continue;
        let variant: string | undefined;
        for (const word of summary) {
          if (near(term, word)) { variant = word; break; }
        }
        if (!variant || used.has(variant) || terms.has(variant)) continue;
        used.add(variant);
      }
      hits.push(term);
      frequency.set(term, (frequency.get(term) ?? 0) + 1);
    }
    if (!exact && (titles || hits.length >= 2)) matches.push({ name, hits, titles });
  }

  // A lone title word must be rare. With two independent clues allow broader
  // terms, but don't rank every summary sharing the same boilerplate.
  for (const { name, hits, titles } of matches) {
    const ceiling = hits.length === 1 ? Math.max(1, seen.size / 20) : Math.max(2, seen.size / 4);
    if (titles < 2 && !hits.some(term => frequency.get(term)! <= ceiling)) continue;
    scores.set(name, hits.length + titles);
  }
  return [...scores.keys()]
    .sort((a, b) => scores.get(b)! - scores.get(a)! || (a < b ? -1 : 1))
    .slice(0, 3);
}
