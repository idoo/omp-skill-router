import { mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Skill } from './rank.ts';
import { review, ReviewHistory, type Review } from './review.ts';

export interface Endpoint { baseUrl: string; model: string; checkSlots?: boolean }
export type Report = Review & { date: string };
const WEEK = 7 * 86400_000;
const HOUR = 3600_000;

function readJson(path: string) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw new Error('Invalid skill router JSON');
    throw error;
  }
}

function writeJson(path: string, value: unknown, modified?: Date) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    if (modified) utimesSync(temp, modified, modified);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function settings(dir: string): { limit: number; pins: string[]; semantic: boolean; endpoint?: Endpoint } {
  const config = readJson(join(dir, 'config.json')) ?? {};
  const { limit = 40, pins = [], endpoint, semantic = false } = config;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Array.isArray(pins) ||
      !pins.every(name => typeof name === 'string') || pins.length > limit ||
      typeof semantic !== 'boolean' ||
      (endpoint !== undefined && (typeof endpoint?.baseUrl !== 'string' || typeof endpoint.model !== 'string' ||
        !endpoint.model.trim() || typeof (endpoint.checkSlots ?? false) !== 'boolean'))) {
    throw new Error('Expected limit 1–50, pins within that limit, semantic boolean, and optional endpoint {baseUrl, model}');
  }
  return { limit, pins, endpoint, semantic };
}

export function lastReport(dir: string): Report | undefined {
  return readJson(join(dir, 'report.json'));
}

export function reviewDue(dir: string): boolean {
  const now = Date.now();
  const report = statSync(join(dir, 'report.json'), { throwIfNoEntry: false });
  if (report && now - report.mtimeMs < WEEK) return false;
  const attempt = statSync(join(dir, 'attempt'), { throwIfNoEntry: false });
  return !attempt || now - attempt.mtimeMs >= HOUR;
}

// A process-held SQLite writer lock releases on exit, including a crash.
export async function runReview(dir: string, endpoint: Endpoint, skills: readonly Skill[],
  signal: AbortSignal, force = false, scan = review, neighbors?: readonly [string, string][]): Promise<Report | undefined> {
  if (!force && !reviewDue(dir)) return;
  const managed = skills.filter(s => s.source === 'omp-managed:user');
  const statePath = join(dir, 'review-state.json');
  const reportPath = join(dir, 'report.json');
  if (!managed.length && !statSync(statePath, { throwIfNoEntry: false }) &&
      !statSync(reportPath, { throwIfNoEntry: false })) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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
    if (!force && !reviewDue(dir)) return;
    if (!managed.length) {
      rmSync(statePath, { force: true });
      rmSync(reportPath, { force: true });
      return;
    }
    writeFileSync(join(dir, 'attempt'), '', { mode: 0o600 });
    const history = new ReviewHistory(managed, readJson(statePath), state => writeJson(statePath, state));
    if (history.invalidated) {
      // Withdraw stale findings even if the server is busy, without renewing
      // the weekly deadline or publishing a first report before completion.
      const previous = lastReport(dir);
      if (previous) writeJson(reportPath, { ...history.report(), date: previous.date }, statSync(reportPath).mtime);
    }
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    const result = await scan(managed, endpoint.baseUrl, endpoint.model, timeout, endpoint.checkSlots, history, neighbors);
    timeout.throwIfAborted();
    const report = { ...result, date: new Date().toISOString() };
    writeJson(reportPath, report);
    return report;
  } finally {
    lock.close();
  }
}
