import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectSignals } from '../src/project.ts';

let temp: string;
function fixture() {
  temp = mkdtempSync(join(tmpdir(), 'signals-'));
  const root = join(temp, 'sandbox');
  mkdirSync(join(root, '.git'), { recursive: true });
  return root;
}
afterEach(() => rmSync(temp, { recursive: true, force: true }));

test('a nested package wins over the outer repository; only dependency keys count', () => {
  const root = fixture();
  writeFileSync(join(root, 'Cargo.toml'), '');
  const app = join(root, 'client');
  const cwd = join(app, 'src', 'pages');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify({
    name: 'internal-name', scripts: { build: 'vite' }, description: 'expo',
    dependencies: { next: 'latest', 'private-dependency': 'react-native' }, devDependencies: { typescript: '*' },
  }));
  const signals = projectSignals(cwd);
  expect(signals.split(' ')).toEqual(expect.arrayContaining(['client', 'react', 'nextjs', 'web', 'typescript']));
  expect(signals).not.toMatch(/sandbox|rust|pages|internal|private|latest|vite|expo|mobile/);
});

test('a worktree file stops ascent, and source contents and subtrees stay out', () => {
  const root = fixture();
  writeFileSync(join(root, 'go.mod'), '');
  const tree = join(root, 'checkout');
  mkdirSync(join(tree, 'other'), { recursive: true });
  writeFileSync(join(tree, '.git'), 'gitdir: hidden');
  writeFileSync(join(tree, 'other', 'project.godot'), '');
  writeFileSync(join(tree, 'secret.py'), 'import django');
  expect(projectSignals(tree)).toBe('checkout python');
});

test('symlinks, malformed manifests and over-limit manifests do not contribute framework hints', () => {
  const root = fixture();
  const target = join(temp, 'target');
  writeFileSync(target, '{"dependencies":{"expo":"*"}}');
  symlinkSync(target, join(root, 'package.json'));
  writeFileSync(join(root, 'Cargo.toml'), 'bevy = "*"\n' + ' '.repeat(65536));
  writeFileSync(join(root, 'pyproject.toml'), 'dependencies = ["fastapi"]');
  writeFileSync(join(root, 'other.json'), '{"dependencies":{"expo":"*"}}');
  const signals = projectSignals(root);
  expect(signals).toContain('fastapi');
  expect(signals).not.toMatch(/expo|bevy/);
  const sub = join(root, 'broken');
  mkdirSync(sub);
  writeFileSync(join(sub, 'package.json'), '{"dependencies":{"expo":');
  expect(projectSignals(sub)).toMatch(/^broken .*javascript/);
  expect(projectSignals(sub)).not.toMatch(/expo|fastapi/);
});

test('combines project bundles, declared platforms and infrastructure without exposing filenames', () => {
  const root = fixture();
  mkdirSync(join(root, 'Unlisted.xcodeproj'));
  writeFileSync(join(root, 'Package.swift'), 'platforms: [.iOS(.v17), .macOS(.v14)]');
  writeFileSync(join(root, 'wrangler.jsonc'), '');
  const signals = projectSignals(root);
  expect(signals.split(' ')).toEqual(expect.arrayContaining(['xcode', 'swift', 'ios', 'macos', 'cloudflare', 'workers']));
  expect(signals).not.toContain('Unlisted');
});

test('a nested game project has its own identity without a git checkout', () => {
  const root = fixture();
  const game = join(root, 'arcade');
  mkdirSync(join(game, 'ProjectSettings'), { recursive: true });
  mkdirSync(join(game, 'Assets'));
  expect(projectSignals(join(game, 'Assets'))).toBe('arcade unity game csharp');
});
