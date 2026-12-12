import { Database } from 'bun:sqlite';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Skill } from './rank.ts';

const DAY = 86_400_000;
const states = ['new', 'active', 'rare', 'archive'] as const;
type State = typeof states[number];
type Reads = { count: number; last: number; first: number };
type Entry = Reads & { state: State };
export type UsageSnapshot = Map<string, Entry>;

function classify({ count, last, first }: Reads, now: number): Entry {
  const idle = now - (count ? last : first);
  const state = idle >= 90 * DAY ? 'archive' : idle >= 30 * DAY ? 'rare' : count ? 'active' : 'new';
  return { count, last, first, state };
}

function projectKey(cwd: string): string {
  const start = realpathSync.native(cwd);
  let dir = start;
  for (;;) {
    const git = lstatSync(join(dir, '.git'), { throwIfNoEntry: false });
    if (git?.isDirectory() || git?.isFile()) return Bun.SHA256.hash(dir, 'hex');
    const parent = dirname(dir);
    if (parent === dir) return Bun.SHA256.hash(start, 'hex');
    dir = parent;
  }
}

function skillKey(project: string, name: string): string {
  return Bun.SHA256.hash(project + name, 'hex');
}

function privateFile(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const folder = lstatSync(dir);
  if (!folder.isDirectory()) throw new Error('Expected a private skill router directory');
  if ((folder.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  const path = join(dir, 'usage.sqlite');
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1) throw new Error('Expected a private skill usage file');
    if ((file.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
  } finally { closeSync(fd); }
  return path;
}

export class Usage {
  private readonly db: Database;

  constructor(dir: string) {
    this.db = new Database(privateFile(dir));
    try {
      this.db.run('PRAGMA busy_timeout = 1500');
      this.db.run('PRAGMA journal_mode = WAL');
      this.db.run(`CREATE TABLE IF NOT EXISTS usage (
        project TEXT NOT NULL, skill TEXT NOT NULL, first INTEGER NOT NULL,
        last INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (project, skill)
      ) WITHOUT ROWID`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  snapshot(cwd: string, skills: readonly Skill[], now = Date.now()): UsageSnapshot {
    const result = new Map<string, Entry>();
    if (!skills.length) return result;
    const project = projectKey(cwd);
    const unseen = new Map<string, string>();
    for (const { name } of skills) unseen.set(skillKey(project, name), name);
    const known = this.db.query<Reads & { skill: string }, [string]>(
      'SELECT skill, first, last, count FROM usage WHERE project = ?');
    for (const row of known.iterate(project)) {
      const name = unseen.get(row.skill);
      if (name === undefined) continue;
      result.set(name, classify(row, now));
      unseen.delete(row.skill);
    }
    // A warm catalog never takes the writer lock. Another session may have
    // observed or read a missing skill since our SELECT; keep its counters.
    if (unseen.size) this.db.transaction(() => {
      const add = this.db.query<Reads, [string, string, number]>(`
        INSERT INTO usage (project, skill, first) VALUES (?, ?, ?)
        ON CONFLICT (project, skill) DO UPDATE SET first = min(first, excluded.first)
        RETURNING first, last, count`);
      for (const [key, name] of unseen) result.set(name, classify(add.get(project, key, now)!, now));
    }).immediate();
    return result;
  }

  record(cwd: string, name: string, now = Date.now()): void {
    const project = projectKey(cwd);
    this.db.query(`INSERT INTO usage (project, skill, first, last, count) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT (project, skill) DO UPDATE SET count = count + 1,
        first = min(first, excluded.first), last = max(last, excluded.last)`)
      .run(project, skillKey(project, name), now, now);
  }

  close(): void {
    this.db.close();
  }
}

function example(name: string, { count, first, last }: Entry): string {
  const date = new Date(count ? last : first).toISOString().slice(0, 10);
  const label = count ? `${count} ${count === 1 ? 'read' : 'reads'}, last ${date}` : `unread since ${date}`;
  const safe = (name.length > 100 ? name.slice(0, 99) + '…' : name).replace(/[\p{C}\p{Z}]/gu, ' ');
  return `  ${safe} · ${label}`;
}

export function lifecycle(snapshot: UsageSnapshot, filter = ''): string {
  const [kind, pageText = '1', extra] = filter.trim().toLowerCase().split(/\s+/);
  const page = Number(pageText);
  const selected = states.find(state => state === kind);
  if ((kind && !selected) || extra || !Number.isSafeInteger(page) || page < 1) {
    return 'Choose new, active, rare or archive, optionally followed by a page number.';
  }
  const groups: Record<State, [string, Entry][]> = { new: [], active: [], rare: [], archive: [] };
  for (const item of snapshot) groups[item[1].state].push(item);
  const lines = [
    `Project skills: ${states.map(state => `${groups[state].length} ${state}`).join(' · ')}`,
    'After 30 idle days: rare. After 90: archive candidate. No skills are changed.',
  ];
  for (const state of selected ? [selected] : states) {
    const items = groups[state];
    if (!items.length && !selected) continue;
    items.sort(([a, x], [b, y]) => {
      const order = state === 'active' ? y.count - x.count || y.last - x.last : state === 'new' ? y.first - x.first
        : (x.count ? x.last : x.first) - (y.count ? y.last : y.first);
      return order || (a < b ? -1 : a > b ? 1 : 0);
    });
    const size = selected ? 15 : 3;
    const pages = Math.max(1, Math.ceil(items.length / size));
    const title = state === 'archive' ? 'archive candidates' : state;
    if (page > pages) return `${title}: choose a page from 1 to ${pages}.`;
    const start = (page - 1) * size;
    const end = Math.min(start + size, items.length);
    const detail = selected ? `page ${page}/${pages}` : `${end} of ${items.length}`;
    lines.push(`${title} (${detail})`);
    for (let i = start; i < end; i++) lines.push(example(...items[i]));
  }
  return lines.join('\n');
}
