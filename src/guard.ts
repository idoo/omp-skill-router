import type { Skill } from './rank.ts';

type Draft = Pick<Skill, 'name' | 'description'>;
const managedName = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function draftSkill(toolName: string, input: unknown): Draft | undefined {
  if (toolName === 'learn') {
    if (!input || typeof input !== 'object' || !('skill' in input)) return;
    input = input.skill;
  } else if (toolName !== 'manage_skill') return;
  if (!input || typeof input !== 'object' || !('action' in input) || input.action !== 'create' ||
      !('name' in input) || !('description' in input)) return;
  const { name, description } = input;
  if (typeof name !== 'string' || !managedName.test(name.trim().toLowerCase()) ||
      typeof description !== 'string' || !description.trim()) return;
  return { name, description };
}

const boilerplate = new Set('a an the and or of to in on for with when use this skill how is it user asks'.split(' '));
// Collapse common task verbs, not the technologies or objects they operate on.
const verbs = new Map<string, string>();
for (const family of [
  'fix fixing repair repairing', 'debug debugging diagnose diagnosing troubleshoot troubleshooting',
  'verify verifying check checking validate validating', 'deploy deploying deployment ship shipping release releasing',
  'create creating generate generating', 'remove removing delete deleting', 'configure configuring configuration setup',
]) {
  const forms = family.split(' ');
  for (const form of forms) verbs.set(form, forms[0]);
}

function terms(text: string) {
  const result = new Set<string>();
  // Preserve versions and conversion direction: csv-to-json is not json-to-csv.
  const tokens = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+(?:\+\+|#)?/gu) ?? [];
  for (const [i, token] of tokens.entries()) {
    if (boilerplate.has(token)) continue;
    const word = verbs.get(token) ?? token.replace(/^([a-z]{2,}x)es$|^([a-z]{3,}[^su])s$/, '$1$2');
    const target = tokens[i - 1] === 'to' && i > 1 && !boilerplate.has(tokens[i - 2]);
    result.add(target ? `to:${word}` : word);
  }
  return result;
}

function overlap(a: Set<string>, b: Set<string>, titles?: [Set<string>, Set<string>]) {
  let hits = 0;
  let extra = false;
  for (const word of a) {
    if (!b.has(word)) continue;
    hits++;
    if (titles && !titles[0].has(word) && !titles[1].has(word)) extra = true;
  }
  const dice = hits ? 2 * hits / (a.size + b.size) : 0;
  return { hits, dice, extra, contained: hits === Math.min(a.size, b.size) };
}

function repeatedLead(title: Set<string>, summary: Set<string>) {
  const first = title.values().next().value;
  return first === summary.values().next().value ? first : undefined;
}

export class CreationGuard {
  // One retry per warning, independent of interleaved calls for other names.
  readonly #warned = new Map<string, string>();

  check(draft: Draft, skills: readonly Skill[], semantic?: ReadonlyMap<string, number>): string | undefined {
    const { name, description } = draft;
    const retry = this.#warned.get(name) === description;
    this.#warned.delete(name);
    const canonical = name.trim().toLowerCase();
    if (retry || skills.some(skill => skill.name === canonical)) return; // Host owns exact collisions.

    const title = terms(name);
    const summary = terms(description);
    const lead = repeatedLead(title, summary);
    let best = '';
    let score = 0;
    for (const skill of skills) {
      if (skill.source !== 'omp-managed:user' || !managedName.test(skill.name)) continue;
      const otherTitle = terms(skill.name);
      const otherSummary = terms(skill.description);
      const t = overlap(title, otherTitle);
      const s = overlap(summary, otherSummary, [title, otherTitle]);
      // Short labels need corroboration. For partial matches, repeating the
      // same topic in both fields is not a second clue, even with high cosine.
      const sameTitle = t.dice === 1 && (t.hits >= 3 || (t.hits === 2 && s.hits > 0));
      const sameTrigger = (s.dice === 1 && (s.hits >= 3 || (s.hits === 2 && t.hits > 0))) ||
        (s.contained && s.hits >= 4 && s.dice >= 0.85);
      const cosine = semantic?.get(skill.name) ?? 0;
      const strong = cosine >= 0.93 && cosine <= 1;
      // Changing only the leading task in both fields (e.g. backup vs
      // restore) can leave almost all words and the embedding unchanged.
      const otherLead = repeatedLead(otherTitle, otherSummary);
      const differentTask = lead && otherLead && lead !== otherLead && !t.contained && !s.contained;
      const related = !differentTask && s.extra && s.hits >= 2 && t.hits > 0 && (
        (s.dice >= 0.8 && t.dice >= 0.5) || (strong && s.dice >= 0.5 && t.dice >= 0.6));
      if (!sameTitle && !sameTrigger && !related) continue;
      const similarity = Math.max(t.dice, s.dice) + Math.min(t.dice, s.dice) / 2;
      if (similarity > score || (similarity === score && skill.name < best)) {
        score = similarity;
        best = skill.name;
      }
    }
    if (!best) return;
    this.#warned.set(name, description);
    return `Possible duplicate. Read skill://${best} and update it instead of creating another skill. If the task is distinct, retry with the identical name and description to create it.`;
  }
}
