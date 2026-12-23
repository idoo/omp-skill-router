import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lifecycle, Usage } from '../src/usage.ts';

const day = 86_400_000;
const start = Date.UTC(2025, 0, 1);
const skill = { name: 'check-orchard', description: 'Inspect the pear harvest' };
let temp: string;
let dir: string;
let root: string;
let usage: Usage;

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'usage-'));
  root = join(temp, 'orchard-repo');
  mkdirSync(join(root, '.git'), { recursive: true });
  dir = join(temp, 'store');
  usage = new Usage(dir);
});
afterEach(() => {
  usage.close();
  rmSync(temp, { recursive: true, force: true });
});

test('canonical repository scope follows directory aliases and stops at nested worktrees', () => {
  const child = join(root, 'src');
  const alias = join(temp, 'alias');
  const worktree = join(child, 'worktree');
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, '.git'), 'gitdir: elsewhere');
  symlinkSync(child, alias, 'dir');
  usage.record(alias, skill.name, start);
  expect(usage.snapshot(root, [skill], start).get(skill.name)?.count).toBe(1);
  expect(usage.snapshot(worktree, [skill], start).get(skill.name)?.count).toBe(0);
  usage.record(worktree, skill.name, start + day);
  expect(usage.snapshot(child, [skill], start + day).get(skill.name)?.last).toBe(start);
});

test('outside repositories the canonical working directory is the scope', () => {
  const a = join(temp, 'loose');
  const b = join(a, 'nested');
  mkdirSync(b, { recursive: true });
  usage.record(a, skill.name, start);
  expect(usage.snapshot(b, [skill], start).get(skill.name)?.count).toBe(0);
  expect(usage.snapshot(join(b, '..'), [skill], start).get(skill.name)?.count).toBe(1);
});

test('first sight survives reopening; warm snapshots stay read-only and do not reset aging', () => {
  expect(usage.snapshot(root, [skill, skill], start).get(skill.name)).toEqual({ first: start, last: 0, count: 0, state: 'new' });
  usage.close();
  usage = new Usage(dir);
  const writer = new Database(join(dir, 'usage.sqlite'));
  try {
    writer.run('BEGIN IMMEDIATE');
    expect(usage.snapshot(root, [skill], start + 30 * day).get(skill.name)?.state).toBe('rare');
  } finally { writer.close(); }
  const other = { ...skill, name: 'plant-orchard' };
  const now = start + 90 * day;
  expect([...usage.snapshot(root, [other], now).keys()]).toEqual([other.name]);
  const current = usage.snapshot(root, [skill, other], now);
  expect(current.get(skill.name)).toEqual({ first: start, last: 0, count: 0, state: 'archive' });
  expect(current.get(other.name)?.state).toBe('new');
});

test('independent sessions keep successful reads and monotonic last use, including reads before discovery', () => {
  const peer = new Usage(dir);
  try {
    peer.record(root, skill.name, start + day);
    usage.record(root, skill.name, start);
    const entry = peer.snapshot(root, [skill], start + day).get(skill.name);
    expect(entry).toEqual({ count: 2, first: start, last: start + day, state: 'active' });
  } finally { peer.close(); }
  usage.close();
  usage = new Usage(dir);
  const at = (days: number) => usage.snapshot(root, [skill], start + days * day).get(skill.name);
  expect(at(30)?.state).toBe('active');
  expect(at(31)?.state).toBe('rare');
  expect(at(91)?.state).toBe('archive');
  usage.record(root, skill.name, start + 91 * day);
  expect(at(91)).toEqual({ count: 3, first: start, last: start + 91 * day, state: 'active' });
});

test('private storage contains no plaintext catalog fields or project paths, even in sidecars', () => {
  const db = join(dir, 'usage.sqlite');
  usage.close();
  chmodSync(dir, 0o755);
  chmodSync(db, 0o644);
  usage = new Usage(dir);
  const filePath = join(root, 'secret-folder', 'SKILL.md');
  usage.snapshot(root, [{ ...skill, filePath }], start);
  usage.record(root, skill.name, start);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(db).mode & 0o777).toBe(0o600);
  for (const filename of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, filename));
    for (const text of [root, 'orchard-repo', 'secret-folder', skill.name, skill.description]) {
      expect(bytes.includes(text)).toBe(false);
    }
  }
});

test('reports show only current skills, separate candidate state, and page oldest idle entries first', () => {
  const old = Array.from({ length: 16 }, (_, i) => ({ ...skill, name: `batch-${String(i).padStart(2, '0')}` }));
  const recent = { ...skill, name: 'plum' };
  const unread = { ...skill, name: 'apple' };
  usage.snapshot(root, old, start);
  usage.record(root, recent.name, start + 60 * day);
  usage.record(root, skill.name, start + 100 * day);
  const snapshot = usage.snapshot(root, [...old, recent, skill, unread], start + 100 * day);
  const report = lifecycle(snapshot);
  expect(report).toContain('1 new');
  expect(report).toContain('1 active');
  expect(report).toContain('1 rare');
  expect(report).toContain('16 archive');
  expect(report).toContain('batch-00');
  expect(lifecycle(snapshot, 'archive')).not.toContain('batch-15');
  const page = lifecycle(snapshot, 'archive 2');
  expect(page).toContain('batch-15');
  expect(page).not.toContain('batch-00');
  expect(page).not.toContain(skill.name);
  expect(lifecycle(snapshot, 'active')).toContain(skill.name);
  expect(lifecycle(snapshot, 'rare')).toContain(recent.name);
  expect(lifecycle(snapshot, 'new')).toContain(unread.name);
  expect(lifecycle(snapshot, 'archive 3')).toContain('1 to 2');
});

test('untrusted names cannot inject terminal instructions or flood the report', () => {
  const name = 'fruit\n\x1b[2J' + 'x'.repeat(10_000);
  const report = lifecycle(usage.snapshot(root, [{ ...skill, name }], start));
  expect(report).not.toMatch(/fruit\n|\x1b|x{100}/);
  expect(report).toContain('fruit');
});
