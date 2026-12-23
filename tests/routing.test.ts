import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Routing } from '../src/routing.ts';
import { Workflow } from '../src/workflow.ts';

const skills = [
  { name: 'conventions', description: 'Repository rules' },
  { name: 'swiftui-layout', description: 'Layout for SwiftUI' },
  { name: 'docker-compose', description: 'Docker Compose deployment' },
  { name: 'rust-testing', description: 'Verify Rust crates' },
  { name: 'recover-backup', description: 'Database recovery' },
  { name: 'manual-only', description: 'Docker Compose', hide: true },
  { name: 'absent', description: 'Other' },
];
const prompt = ['<skills>\n' + skills.slice(0, -2).map(s => `- ${s.name}: ${s.description}\n`).join('') + '</skills>'];
const cwd = join(import.meta.dir, '..');

test('new topic gets one hint in the tail; steering, repeats and retries keep the prefix', () => {
  const r = new Routing(2, ['conventions']);
  const turn = (q: string, id: string) => r.prepare(prompt, skills, cwd, q, id);
  const first = turn('Fix SwiftUI layout', '1');
  expect(r.names).toEqual(['conventions', 'swiftui-layout']);
  const next = turn('Deploy with Docker Compose', '2');
  expect(next.systemPrompt).toEqual(first.systemPrompt);
  expect(next.hints).toEqual(['docker-compose']);
  expect(turn('Deploy with Docker Compose', '2')).toEqual(next);
  expect(turn('Deploy with Docker Compose', '3').hints).toEqual([]);
  expect(turn('keep going', '4')).toEqual(first);
  r.refresh('compaction');
  turn('continue', '5');
  expect(r.names).toEqual(['conventions', 'docker-compose']);
});

for (const [language, continuation, request, target] of [
  ['Swedish', 'Fortsätt gärna där du slutade', 'Fortsätt med Docker Compose', 'docker-compose'],
  ['Spanish', 'Sigue con lo anterior', 'Ahora usa skill://recover-backup', 'recover-backup'],
  ['German', 'Mach bitte weiter', 'Weiter mit Docker Compose', 'docker-compose'],
  ['English', 'Carry on from where you left off', 'Next use skill://recover-backup', 'recover-backup'],
  ['French', 'Poursuis comme prévu', 'Configure maintenant Docker Compose', 'docker-compose'],
  ['Japanese', 'そのまま続けてください', '次は skill://recover-backup を使ってください', 'recover-backup'],
] as const) {
  test(`${language} topic switches survive an unmatched continuation and compaction`, () => {
    const r = new Routing(2, ['conventions']);
    const turn = (q: string) => r.prepare(prompt, skills, cwd, q, null);
    turn('SwiftUI layout');
    expect(turn(request).hints).toEqual([target]);
    expect(turn(continuation).hints).toEqual([]);
    r.refresh('compaction');
    turn('');
    expect(r.names).toEqual(['conventions', target]);
    r.refresh('manual');
    turn(continuation);
    expect(r.names).toEqual(['conventions', target]);
  });
}

for (const [label, cue] of [
  ['a single word from an unrelated description', 'Verify'],
  ['a repeated technical term found only in a description', 'crates crates'],
  ['an absent qualified reference with a matching local slug', 'skill://missing:docker-compose'],
] as const) {
  test(`${label} cannot displace the current task before compaction`, () => {
    const r = new Routing(2, ['conventions']);
    const turn = (q: string) => r.prepare(prompt, skills, cwd, q, null);
    turn('SwiftUI layout');
    expect(turn(cue).hints).toEqual([]);
    expect(turn(cue).hints).toEqual([]);
    r.refresh('compaction');
    turn('');
    expect(r.names).toEqual(['conventions', 'swiftui-layout']);
  });
}

test('only recent eligible reads carry across one refresh without crowding out the new task', () => {
  const r = new Routing(3, ['conventions']);
  const turn = (q: string) => r.prepare(prompt, skills, cwd, q, null);
  turn('Fix SwiftUI layout');
  r.observe('skill://recover-backup');
  r.refresh('compaction');
  turn('Deploy with Docker Compose');
  expect(r.names).toEqual(['conventions', 'docker-compose', 'recover-backup']);
  r.observe('skill://manual-only');
  r.observe('skill://absent');
  r.observe('local://rust.rs');
  r.refresh('manual');
  turn('ok');
  expect(r.names).toEqual(['conventions', 'docker-compose']);
});

test('file signals matter at refresh but never cross projects', () => {
  const r = new Routing(3, ['conventions']);
  const dir = mkdtempSync(join(tmpdir(), 'orchard-'));
  try {
    mkdirSync(join(dir, '.git'));
    r.prepare(prompt, skills, cwd, 'Docker Compose', 'x');
    const active = new Workflow();
    active.observe({ toolName: 'read', input: { path: 'src/main.rs:22-36' }, content: [], isError: false });
    r.refresh('compaction');
    r.prepare(prompt, skills, cwd, 'continue', 'y', undefined, {}, active.snapshot());
    expect(r.names).toEqual(['conventions', 'docker-compose', 'rust-testing']);
    r.observe('skill://recover-backup');
    r.prepare(prompt, skills, dir, 'go on', 'z');
    expect(r.names).toEqual(['conventions']);
  } finally { rmSync(dir, { recursive: true }); }
});

test('disabled, manual and other-extension exclusions are never promoted by later prompts', () => {
  const r = new Routing(2, ['conventions']);
  r.prepare(prompt, skills, cwd, 'SwiftUI', 'a');
  for (const q of ['manual-only', 'absent']) {
    expect(r.prepare(prompt, skills, cwd, q, q).hints).toEqual([]);
  }
  expect(r.prepare(['no catalog'], skills, cwd, 'docker-compose', 'c').hints).toEqual([]);
});

test('switching to a smaller context drops long rows and preserves a pinned skill', () => {
  const r = new Routing(4, ['conventions']);
  const rows = prompt.map(s => s.replace('Layout for SwiftUI', 'Layout for SwiftUI ' + 'x'.repeat(2000)));
  r.prepare(rows, skills, cwd, 'SwiftUI', '1', 131072);
  expect(r.names).toContain('swiftui-layout');
  r.prepare(rows, skills, cwd, 'continue', '2', 8192);
  expect(r.names).not.toContain('swiftui-layout');
  expect(r.names).toContain('conventions');
});

test('follow-up hints have a cumulative budget that resets on compaction', () => {
  const r = new Routing(1, ['conventions']);
  const all = [...skills.slice(0, 1), ...Array.from({ length: 14 }, (_, i) =>
    ({ name: `dialect-${i}`, description: `Description ${i}` }))];
  const input = ['<skills>\n' + all.map(s => `- ${s.name}: ${s.description}\n`).join('') + '</skills>'];
  const turn = (q: string, id: number) => r.prepare(input, all, cwd, q, String(id)).hints;
  turn('start', 0);
  const emitted = all.slice(1).flatMap((s, i) => turn(`skill://${s.name}`, i + 1));
  expect(new Set(emitted).size).toBe(12);
  expect(emitted.length).toBe(12);
  r.refresh('compaction');
  turn('continue', 15);
  expect(turn('skill://dialect-0', 16)).toEqual(['dialect-0']);
});

test('semantic matches persist through compaction without perturbing the session prefix', () => {
  const r = new Routing(2, ['conventions']);
  const semantic = new Map(skills.map(s => [s.name, s.name === 'recover-backup' ? 0.89 : 0.77]));
  const first = r.prepare(prompt, skills, cwd, 'SwiftUI layout', '1');
  const next = r.prepare(prompt, skills, cwd, 'Recuperar los datos perdidos', '2', undefined, { semantic });
  expect(next.hints).toEqual(['recover-backup']);
  expect(first.systemPrompt).toEqual(next.systemPrompt);
  const weak = new Map(skills.map(s => [s.name, s.name === 'rust-testing' ? 0.79 : 0.73]));
  const reply = r.prepare(prompt, skills, cwd, 'Please carry on', 'next', undefined, { semantic: weak });
  expect(reply.hints).toEqual([]);
  expect(r.prepare(prompt, skills, cwd, 'そのまま続けてください', 'last', undefined, { semantic: weak }).hints).toEqual([]);
  r.refresh('compaction');
  r.prepare(prompt, skills, cwd, 'carry on', '3');
  expect(r.names).toEqual(['conventions', 'recover-backup']);
  expect(r.explain('recover-backup', skills)).toContain('selected · E5');
  expect(r.explain('absent', skills)).toContain('not in the host');
  expect(r.explain('manual-only', skills)).toContain('manual only');
  expect(r.explain('rust-testing', skills)).toContain('no qualifying match');
});

test('task and tool signals share the hint budget and never repeat', () => {
  const r = new Routing(1, ['conventions']);
  r.prepare(prompt, skills, cwd, 'first', '1');
  expect(r.prepare(prompt, skills, cwd, 'Docker Compose', '2').hints).toEqual(['docker-compose']);
  expect(r.workflowHints('docker compose')).toEqual([]);
  expect(r.workflowHints('rust cargo test testing failure debugging')).toEqual(['rust-testing']);
  expect(r.explain('rust-testing', skills)).toContain('hinted: workflow');
  expect(r.prepare(prompt, skills, cwd, 'rust-testing', '3').hints).toEqual([]);
});

test('explain distinguishes a count limit from an oversized row', () => {
  const r = new Routing(1, ['conventions']);
  r.prepare(prompt, skills, cwd, 'rust testing', '1');
  expect(r.explain('rust-testing', skills)).toContain('count limit 1');
  const capped = new Routing(2, ['conventions']);
  capped.prepare(prompt.map(s => s.replace('Verify Rust', 'x'.repeat(1600))), skills, cwd, 'rust testing', '2', 8192);
  expect(capped.explain('rust-testing', skills)).toContain('length budget');
});
