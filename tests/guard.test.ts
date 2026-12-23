import { expect, test } from 'bun:test';
import { CreationGuard, draftSkill } from '../src/guard.ts';

const draft = { name: 'fixing-search-indexes', description: 'Repair broken search indexes after migration' };
const managed = Object.freeze({
  source: 'omp-managed:user', hide: true, name: 'search-index-repair',
  description: 'Use when fixing search indexes damaged during migration',
});

test('extracts only create metadata, never reading bodies or lessons', () => {
  const create = { action: 'create', ...draft, get body(): never { throw new Error('body read'); } };
  const lesson = { get memory(): never { throw new Error('lesson read'); } };
  expect(draftSkill('manage_skill', create)).toEqual(draft);
  expect(draftSkill('learn', { skill: create, get memory() { return lesson.memory; } })).toEqual(draft);
  expect(draftSkill('learn', lesson)).toBeUndefined();
  expect(draftSkill('learn', create)).toBeUndefined();
  expect(draftSkill('manage_skill', { skill: create })).toBeUndefined();
  expect(draftSkill('other', create)).toBeUndefined();
  for (const input of [null, 1, {}, { ...draft, action: 'update' }, { ...draft, action: 'delete' },
    { action: 'create', name: 'missing' }, { ...draft, action: 'create', description: ' ' },
    { ...draft, action: 'create', name: '../invalid' }]) {
    expect(draftSkill('manage_skill', input)).toBeUndefined();
    expect(draftSkill('learn', { skill: input })).toBeUndefined();
  }
});

test('a manual managed title match warns once per draft, with an explicit one-shot retry', () => {
  const guard = new CreationGuard();
  const skills = Object.freeze([managed]);
  const reason = guard.check(Object.freeze(draft), skills);
  expect(reason).toContain('Read skill://search-index-repair');
  expect(reason).toContain('update');
  expect(reason).toContain('retry');
  const other = { ...draft, name: 'repairing-search-indexes' };
  expect(guard.check(other, skills)).toBeDefined();
  expect(guard.check({ ...draft }, skills)).toBeUndefined();
  expect(guard.check(draft, skills)).toBeDefined();
  expect(guard.check({ ...draft, description: `${draft.description} again` }, skills)).toBeDefined();
  expect(guard.check(other, skills)).toBeUndefined();
});

test('leaves exact host collisions alone and never proposes updating authored skills', () => {
  const guard = new CreationGuard();
  expect(guard.check(draft, ['native:user', 'native:project', 'omp-managed:project', undefined]
    .map(source => ({ ...managed, source })))).toBeUndefined();
  const claimed = { ...draft, source: 'native:user' };
  expect(guard.check({ ...draft, name: ` ${draft.name.toUpperCase()} ` }, [managed, claimed])).toBeUndefined();
  expect(guard.check(draft, [managed, { ...claimed, source: 'omp-managed:user' }])).toBeUndefined();
});

test('finds a paraphrased trigger under another title without quoting untrusted metadata', () => {
  const existing = { ...managed, name: 'restore-catalog', description: 'Use when fixing broken search indexes after migration' };
  const unsafe = { ...existing, name: 'bad\nextra-instructions' };
  const guard = new CreationGuard();
  expect(guard.check(draft, [unsafe])).toBeUndefined();
  const reason = guard.check(draft, [unsafe, existing]);
  expect(reason).toContain('skill://restore-catalog');
  expect(reason).not.toMatch(/extra-instructions|broken|migration|fixing-search/);
});

test('high cosine can support a partial paraphrase, but background similarity cannot', () => {
  const existing = { ...managed, name: 'recover-search-index', description: 'Restore search data after a failed migration' };
  const guard = new CreationGuard();
  for (const cosine of [0.8, NaN, Infinity]) {
    expect(guard.check(draft, [existing], new Map([[existing.name, cosine]]))).toBeUndefined();
  }
  expect(guard.check(draft, [existing], new Map([[existing.name, 0.96]]))).toContain('skill://recover-search-index');
});

test('shared topics, reversed conversions and cosine alone cannot stop creation', () => {
  for (const [name, description, otherName, otherDescription] of [
    ['backup-search-index', 'Back up search indexes nightly', 'restore-search-index', 'Restore search indexes from archives'],
    ['convert-csv-to-json', 'Convert CSV to JSON', 'convert-json-to-csv', 'Convert JSON to CSV'],
    ['edit-book', 'Use when editing chapters', 'publish-book', 'Use when signing a release'],
    ['inspect', 'Use this skill when the user asks', 'create', 'Use this skill when the user asks'],
  ]) {
    const existing = { ...managed, name: otherName, description: otherDescription };
    expect(new CreationGuard().check({ name, description }, [existing], new Map([[otherName, 1]]))).toBeUndefined();
  }
});

test('a change of task can outweigh a nearly identical trigger and high cosine', () => {
  const existing = { ...managed, name: 'export-production-entries', description: 'Export production entries for the annual report' };
  const proposal = { name: 'import-production-entries', description: 'Import production entries for the annual report' };
  expect(new CreationGuard().check(proposal, [existing], new Map([[existing.name, 0.99]]))).toBeUndefined();
});
