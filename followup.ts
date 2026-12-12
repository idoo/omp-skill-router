import { words, type Skill } from "./rank.ts";

// A command without a subject should neither trigger a hint nor replace the
// last task. Normalize the stop list just like the query (including inflections).
const chatter = words(`
  yes yeah ok okay thanks sure fine done now then again more next also just still all everything
  go on ahead continue proceed keep going let us that these those them you we should could would
  do make try run start finish fix fixing check review verify improve update change add adding
  create implement write need want new better work working build test testing debug issue bug
  error problem code file project app apps application tool task feature user
  да нет ок окей ага хорошо спасибо давай давайте дальше еще раз теперь потом снова так же
  все это то тут там вот ну надо нужно можно просто только да и не ты мы уже что-нибудь
  продолжи продолжай продолжить продолжим делай сделай сделаем сделать доделай почини починить
  исправь исправить поправь проверь проверить проверка посмотри прогони запусти попробуй
  добавь обнови измени улучши новый лучше работа работает код файл проект приложение апка
  ошибка проблема баг тест сборка задача скил скиллы
`);

function intent(query: string) {
  const named = new Set<string>();
  // Don't leak a namespace or a missing/hidden reference into fuzzy matching.
  const terms = words(query.toLowerCase().replace(/(?:skill:\/\/)?[\p{L}\p{N}_-]+(?:[.:][\p{L}\p{N}_-]+)*/gu, token => {
    if (token.includes(":")) {
      named.add(token.replace(/^skill:\/\//, ""));
      return " ";
    }
    // A literal slug can name a skill even when its words are generic.
    if (/[\p{L}\p{N}][_-][\p{L}\p{N}]/u.test(token)) named.add(token);
    return token;
  }));
  for (const word of terms) if (chatter.has(word)) terms.delete(word);
  return { named, terms };
}

export function meaningful(query: string): boolean {
  const { named, terms } = intent(query);
  return named.size > 0 || terms.size > 0;
}

export function suggestions(visible: readonly Skill[], query: string): string[] {
  const { named, terms } = intent(query);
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
    const title = words(name.slice(name.lastIndexOf(":") + 1));
    const summary = words(description);
    const hits: string[] = [];
    let titles = 0;
    for (const term of terms) {
      if (title.has(term)) titles++;
      else if (!summary.has(term)) continue;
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
