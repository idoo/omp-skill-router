import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastReport, reviewDue, runReview, settings } from '../src/schedule.ts';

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
  expect(reviewDue(dir)).toBe(true);
  const first = runReview(dir, endpoint, skills, signal, false, scan);
  try { await expect(runReview(dir, endpoint, skills, signal, true, scan)).rejects.toThrow('Another'); }
  finally { wait.resolve(); }
  await first;
  expect(lastReport(dir)?.pairs).toEqual(result.pairs);
  const old = new Date(Date.now() - 8 * 86400_000);
  utimesSync(join(dir, 'attempt'), old, old);
  expect(reviewDue(dir)).toBe(false);
  expect(await runReview(dir, endpoint, skills, signal, false, scan)).toBeUndefined();
  utimesSync(join(dir, 'report.json'), old, old);
  expect(reviewDue(dir)).toBe(true);
  await runReview(dir, endpoint, skills, signal, false, scan);
  expect(calls).toBe(2);
});

test('failed refresh keeps the last report and backs off', async () => {
  await runReview(dir, endpoint, skills, signal, true, async () => result);
  const old = new Date(0);
  utimesSync(join(dir, 'report.json'), old, old);
  const broken = async () => { throw new Error('offline'); };
  await expect(runReview(dir, endpoint, skills, signal, true, broken)).rejects.toThrow('offline');
  expect(reviewDue(dir)).toBe(false);
  expect(await runReview(dir, endpoint, skills, signal, false, broken)).toBeUndefined();
  expect(lastReport(dir)?.pairs).toEqual(result.pairs);
  writeFileSync(join(dir, 'config.json'), '{"limit":51}');
  expect(() => settings(dir)).toThrow('limit');
});

test('semantic routing requires an explicit boolean and does not opt in to model reviews', () => {
  mkdirSync(dir, { recursive: true });
  expect(settings(dir).semantic).toBe(false);
  const path = join(dir, 'config.json');
  writeFileSync(path, '{"semantic":true}');
  expect(settings(dir).semantic).toBe(true);
  expect(settings(dir).endpoint).toBeUndefined();
  for (const semantic of [null, 1, 'false']) {
    writeFileSync(path, JSON.stringify({ semantic }));
    expect(() => settings(dir)).toThrow('semantic');
  }
});

test('a busy review resumes across sessions, covers the tail and preserves earlier verdicts', async () => {
  const dense = Array.from({ length: 13 }, (_, i) => ({
    name: `case-${i}`, description: 'Repair broken index private-description', source: 'omp-managed:user',
  }));
  const seen: string[] = [];
  let free = 1;
  const server = Bun.serve({ hostname: new URL(endpoint.baseUrl).hostname, port: 0, async fetch(req) {
    if (req.method === 'GET') return Response.json([{ is_processing: free-- <= 0 }]);
    const body = JSON.parse(await req.text());
    const batch = JSON.parse(body.messages[1].content);
    const duplicates = !seen.length ? [batch[0].id] : [];
    for (const { a, b } of batch) seen.push([a.name, b.name].sort().join(':'));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ duplicates }) } }] });
  } });
  try {
    const local = { ...endpoint, baseUrl: server.url.origin, checkSlots: true };
    await expect(runReview(dir, local, dense, signal)).rejects.toThrow('busy');
    expect(lastReport(dir)).toBeUndefined();
    expect(seen).toHaveLength(8);
    expect(reviewDue(dir)).toBe(false);
    free = 8;
    const first = await runReview(dir, local, dense.toReversed(), signal, true);
    expect(first?.compared).toBe(64);
    expect(seen).toHaveLength(64);
    free = 2;
    const second = await runReview(dir, local, dense, signal, true);
    expect(second?.compared).toBe(78);
    expect(second?.pairs.map(pair => pair.sort().join(':'))).toEqual([seen[0]]);
    expect(seen).toHaveLength(78);
    expect(new Set(seen).size).toBe(78);
    expect(readFileSync(join(dir, 'review-state.json'), 'utf8')).not.toMatch(/case-|private-description|omp-managed/);
    expect(readFileSync(join(dir, 'report.json'), 'utf8')).not.toMatch(/private-description|omp-managed/);
    // The oldest repeated pair can receive a new verdict, even in a refresh
    // that has to resume partway through.
    free = 1;
    await expect(runReview(dir, local, dense, signal, true)).rejects.toThrow('busy');
    expect(lastReport(dir)?.pairs).toHaveLength(1);
    free = 7;
    const refreshed = await runReview(dir, local, dense, signal, true);
    expect(refreshed?.pairs).toEqual([]);
    expect(seen.slice(78)).toEqual(seen.slice(0, 64));
  } finally { await server.stop(true); }
});

test('changed or deleted endpoints retire only affected verdicts, including when a refresh fails', async () => {
  const rows = ['alpha', 'beta', 'gamma', 'delta'].map((name, i) => ({
    name, description: `topic${i}`, source: 'omp-managed:user',
  }));
  const neighbors: [string, string][] = [['alpha', 'beta'], ['gamma', 'delta'], ['alpha', 'foreign']];
  const sent: string[][] = [];
  const server = Bun.serve({ hostname: new URL(endpoint.baseUrl).hostname, port: 0, async fetch(req) {
    const body = JSON.parse(await req.text());
    const batch = JSON.parse(body.messages[1].content);
    const duplicates: number[] = [];
    for (const { id, a, b } of batch) {
      sent.push([a.name, b.name]);
      if (!a.description.includes('changed')) duplicates.push(id);
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify({ duplicates }) } }] });
  } });
  try {
    const local = { ...endpoint, baseUrl: server.url.origin };
    const first = await runReview(dir, local, rows, signal, true, undefined, neighbors);
    expect(first?.pairs).toHaveLength(2);
    const changed = rows.map(row => row.name === 'alpha' ? { ...row, description: 'changed' } : row);
    const old = new Date(0);
    utimesSync(join(dir, 'report.json'), old, old);
    const offline = async () => { throw new Error('offline'); };
    await expect(runReview(dir, local, changed, signal, true, offline, neighbors)).rejects.toThrow('offline');
    expect(lastReport(dir)?.pairs).toEqual([['gamma', 'delta']]);
    utimesSync(join(dir, 'attempt'), old, old);
    expect(reviewDue(dir)).toBe(true);
    const second = await runReview(dir, local, changed, signal, false, undefined, neighbors);
    expect(sent.slice(2)).toEqual([['alpha', 'beta']]);
    expect(second?.pairs).toEqual([['gamma', 'delta']]);
    const reduced = await runReview(dir, local, changed.slice(0, 3), signal, true);
    expect(reduced?.pairs).toEqual([]);
    expect(reduced?.compared).toBe(1);
    expect(await runReview(dir, local, [], signal, true)).toBeUndefined();
    expect(lastReport(dir)).toBeUndefined();
  } finally { await server.stop(true); }
});
