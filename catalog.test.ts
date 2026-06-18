import { expect, test } from 'bun:test';
import { projectCatalog } from './catalog.ts';

const skills = [
  { name: 'fruit:pear', description: 'Orchard' },
  { name: 'fruit', description: 'Market' },
  { name: 'off', description: 'Manual', hide: true },
];

test('only filters visible rows, leaving surrounding policy and original formatting intact', () => {
  const prompt = ['rules', 'header\n<skills>\n- fruit: Market\n- fruit:pear: Orchard: extra detail\n</skills>\nfooter', 'other rules'];
  const result = projectCatalog(prompt, skills, 'orchard', '', 1, ['off']);
  expect(result.names).toEqual(['fruit:pear']);
  expect(result.systemPrompt).toEqual(['rules', 'header\n<skills>\n- fruit:pear: Orchard: extra detail\n</skills>\nfooter', 'other rules']);
  expect(prompt[1]).toContain('fruit: Market');
});

test('never inserts disabled skills or rewrites unrecognized instructions', () => {
  const prompt = ['No automatic skills.', '<skills>\n- fruit: Market\nDo not change these rules.\n</skills>'];
  expect(projectCatalog(prompt, skills, '', 'pear', 1, []).systemPrompt).toEqual(prompt);
});
