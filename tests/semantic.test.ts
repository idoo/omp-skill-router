import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Semantic } from '../src/semantic.ts';
import { search } from '../src/rank.ts';

test('a missing offline model leaves lexical search intact and never initializes a cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'router-'));
  try {
    const skills = [{ name: 'docker', description: 'Containers' }, { name: 'gradle', description: 'Build tools' }];
    const encoder = new Semantic(join(root, 'state'), true, root);
    encoder.warm(skills);
    const semantic = await encoder.scores(skills, 'Containers', true);
    expect(search(skills, 'Containers', 2, { semantic })).toEqual([skills[0]]);
    expect(await encoder.neighbors(skills)).toEqual([]);
    expect(encoder.status).toContain('lexical only');
    expect(readdirSync(root)).toEqual([]);
  } finally { rmSync(root, { recursive: true }); }
});
