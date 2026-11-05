import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Skill } from './rank.ts';
import { review, type Review } from './review.ts';

export interface Endpoint { baseUrl: string; model: string; checkSlots?: boolean }
export type Report = Review & { date: string };
const WEEK = 7 * 86400_000;
const HOUR = 3600_000;

function readJson(path: string) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export function settings(dir: string): { limit: number; pins: string[]; endpoint?: Endpoint } {
  const config = readJson(join(dir, 'config.json')) ?? {};
  const { limit = 40, pins = [], endpoint } = config;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Array.isArray(pins) ||
      !pins.every(name => typeof name === 'string') || pins.length > limit ||
      (endpoint !== undefined && (typeof endpoint?.baseUrl !== 'string' || typeof endpoint.model !== 'string' ||
        !endpoint.model.trim() || typeof (endpoint.checkSlots ?? false) !== 'boolean'))) {
    throw new Error('Expected limit 1–50, pins within that limit, and optional endpoint {baseUrl, model}');
  }
  return { limit, pins, endpoint };
}

export function lastReport(dir: string): Report | undefined {
  return readJson(join(dir, 'report.json'));
}

// A process-held SQLite writer lock releases on exit, including a crash.
export async function runReview(dir: string, endpoint: Endpoint, skills: readonly Skill[],
  signal: AbortSignal, force = false, scan = review): Promise<Report | undefined> {
  const managed = skills.filter(s => s.source === 'omp-managed:user');
  if (!managed.length) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const attempt = join(dir, 'attempt');
  const now = Date.now();
  function age(path: string) {
    return now - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  }
  const due = () => age(join(dir, 'report.json')) >= WEEK && age(attempt) >= HOUR;
  if (!force && !due()) return;
  const lock = new Database(join(dir, 'review.lock'));
  try {
    lock.run('PRAGMA busy_timeout=0');
    lock.run('BEGIN IMMEDIATE');
  } catch (error) {
    lock.close();
    if (!(error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY')) throw error;
    if (force) throw new Error('Another skill review is running');
    return;
  }
  try {
    if (!force && !due()) return;
    writeFileSync(attempt, '', { mode: 0o600 });
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    const result = await scan(managed, endpoint.baseUrl, endpoint.model, timeout, endpoint.checkSlots);
    timeout.throwIfAborted();
    const report = { ...result, date: new Date().toISOString() };
    const temp = join(dir, `${randomUUID()}.tmp`);
    writeFileSync(temp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, join(dir, 'report.json'));
    return report;
  } finally {
    lock.close();
  }
}
