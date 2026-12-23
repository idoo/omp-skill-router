import { expect, test } from 'bun:test';
import { projectCatalog } from '../src/catalog.ts';

const skills = [
  { name: 'fruit:pear', description: 'Orchard' },
  { name: 'fruit', description: 'Market' },
  { name: 'off', description: 'Manual', hide: true },
];

test('only filters visible rows, leaving surrounding policy and original formatting intact', () => {
  const prompt = ['rules', 'header\n<skills>\n- fruit: Market\n- fruit:pear: Orchard: extra detail\n</skills>\nfooter', 'other rules'];
  const result = projectCatalog(prompt, skills, 'orchard', '', 1, ['off']);
  expect(result.visible).toEqual([skills[1], skills[0]]);
  expect(result.names).toEqual(['fruit:pear']);
  expect(result.systemPrompt).toEqual(['rules', 'header\n<skills>\n- fruit:pear: Orchard: extra detail\n</skills>\nfooter', 'other rules']);
  expect(prompt[1]).toContain('fruit: Market');
});

test('never inserts disabled skills or rewrites unrecognized instructions', () => {
  for (const prompt of [
    ['No automatic skills.'],
    ['<skills>\n</skills>'],
    ['<skills>\n- fruit: Market\nDo not change these rules.\n</skills>'],
    ['<skills>\n- fruit: Market\n- unknown: Other\n</skills>'],
    ['<skills>\n- fruit: Market\n- fruit: Duplicate\n</skills>'],
    ['<skills>\n* fruit: Market\n</skills>'],
  ]) {
    expect(projectCatalog(prompt, skills, '', 'pear', 1, ['fruit'])).toEqual({
      systemPrompt: prompt, names: [], visible: [],
    });
  }
});

test('a small catalog keeps unrelated rows but excludes manual and absent skills even when pinned', () => {
  const result = projectCatalog(['<skills>\n- fruit: Market\n- off: Manual\n</skills>'],
    skills, '', 'unrelated', 5, ['off', 'fruit:pear']);
  expect(result).toEqual({
    systemPrompt: ['<skills>\n- fruit: Market\n</skills>'], names: ['fruit'], visible: [skills[1]],
  });
});

test('the window budget counts UTF-16 units and the final newline without rewriting descriptions', () => {
  const row = '- fruit: ' + '𐐀'.repeat(745);
  const prompt = [`<skills>\n${row}\n</skills>`];
  expect(projectCatalog(prompt, skills, '', '', 1, [], 4096).systemPrompt).toEqual(prompt);
  const longer = [`<skills>\n${row}x\n</skills>`];
  const dropped = projectCatalog(longer, skills, '', '', 1, ['fruit'], 15_009);
  expect(dropped).toEqual({ systemPrompt: ['<skills>\n</skills>'], names: [], visible: [skills[1]] });
  expect(projectCatalog(longer, skills, '', '', 1, [], 15_010).systemPrompt).toEqual(longer);
});

test('unknown and large windows cap rows at 14000, preserving short neighbors', () => {
  const prompt = [`<skills>\n${'- fruit: '.padEnd(14_000, 'x')}\n- fruit:pear: Orchard\n</skills>`];
  for (const window of [undefined, 1_000_000]) {
    const result = projectCatalog(prompt, skills, '', '', 2, ['fruit'], window);
    expect(result.systemPrompt).toEqual(['<skills>\n- fruit:pear: Orchard\n</skills>']);
    expect(result.names).toEqual(['fruit:pear']);
    expect(result.visible).toEqual([skills[1], skills[0]]);
  }
});

test('skip oversize pins, fit by pin then relevance, display in source order across blocks', () => {
  const catalog = [...skills, { name: 'large', description: 'Orchard' }, { name: 'last', description: 'Other' }];
  const market = '- fruit: Market'.padEnd(749, 'x');
  const pear = '- fruit:pear: Orchard'.padEnd(749, 'x');
  const last = '- last: Other'.padEnd(749, 'x');
  const prompt = [
    `<skills>\n${market}\n${pear}\n</skills>`,
    `policy\n<skills>\n${'- large: Orchard'.padEnd(1500, 'x')}\n</skills>\n<skills>\n${last}\n</skills>`,
  ];
  const result = projectCatalog(prompt, catalog, 'market', 'fruit:pear', 2, ['large', 'last'], 8192);
  expect(result.names).toEqual(['fruit:pear', 'last']);
  expect(result.systemPrompt).toEqual([
    `<skills>\n${pear}\n</skills>`,
    `policy\n<skills>\n</skills>\n<skills>\n${last}\n</skills>`,
  ]);
  expect(result.visible).toEqual([skills[1], skills[0], catalog[3], catalog[4]]);
});

test('a tight budget honors pin order over an exact query even when the count fits', () => {
  const prompt = [`<skills>\n${'- fruit: Market'.padEnd(1499, 'x')}\n- fruit:pear: Orchard\n</skills>`];
  const result = projectCatalog(prompt, skills, '', 'fruit', 2, ['fruit:pear', 'fruit'], 8192);
  expect(result.names).toEqual(['fruit:pear']);
  expect(result.systemPrompt).toEqual(['<skills>\n- fruit:pear: Orchard\n</skills>']);
});
