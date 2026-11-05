import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastReport, runReview, settings } from './schedule.ts';

const endpoint = { baseUrl: 'http://localhost:1234/v1', model: 'test' };
const dir = mkdtempSync(join(tmpdir(), 'skill-test-'));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const skills = ['omp-managed:user', 'native:project', 'native:user', 'omp-managed:user'].map((source, i) => ({
  source, name: `case-${i}`, description: 'example', hide: i === 3,
}));
const result = { pairs: [['case-0', 'case-3'] as [string, string]], compared: 1 };
const signal = new AbortController().signal;

test('only managed skills, including manual entries, reach one reviewer across sessions', async () => {
  const wait = Promise.withResolvers<void>();
  let calls = 0;
  const scan = async (rows: readonly { name: string }[]) => {
    calls++;
    expect(rows.map(s => s.name)).toEqual(['case-0', 'case-3']);
    await wait.promise;
    return result;
  };
  const first = runReview(dir, endpoint, skills, signal, false, scan);
  try { await expect(runReview(dir, endpoint, skills, signal, true, scan)).rejects.toThrow('Another'); }
  finally { wait.resolve(); }
  await first;
  expect(lastReport(dir)?.pairs).toEqual(result.pairs);
  const old = new Date(Date.now() - 8 * 86400_000);
  utimesSync(join(dir, 'attempt'), old, old);
  expect(await runReview(dir, endpoint, skills, signal, false, scan)).toBeUndefined();
  utimesSync(join(dir, 'report.json'), old, old);
  await runReview(dir, endpoint, skills, signal, false, scan);
  expect(calls).toBe(2);
});

test('failed refresh keeps the last report and backs off', async () => {
  await runReview(dir, endpoint, skills, signal, true, async () => result);
  const old = new Date(0);
  utimesSync(join(dir, 'report.json'), old, old);
  const broken = async () => { throw new Error('offline'); };
  await expect(runReview(dir, endpoint, skills, signal, true, broken)).rejects.toThrow('offline');
  expect(await runReview(dir, endpoint, skills, signal, false, broken)).toBeUndefined();
  expect(lastReport(dir)?.pairs).toEqual(result.pairs);
  writeFileSync(join(dir, 'config.json'), '{"limit":51}');
  expect(() => settings(dir)).toThrow('limit');
});
