import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

const markers: Record<string, string> = {
  '.git': '', 'package.json': 'javascript node', 'tsconfig.json': 'typescript',
  'bun.lock': 'bun', 'bun.lockb': 'bun', 'deno.json': 'deno typescript', 'deno.jsonc': 'deno typescript',
  'package.swift': 'apple swift swiftpm', podfile: 'apple ios cocoapods',
  'androidmanifest.xml': 'android mobile', 'build.gradle': 'gradle', 'build.gradle.kts': 'gradle kotlin',
  'pubspec.yaml': 'dart', 'cargo.toml': 'rust', 'go.mod': 'go golang', 'go.work': 'go golang',
  'pyproject.toml': 'python', 'requirements.txt': 'python', 'setup.py': 'python',
  gemfile: 'ruby', 'composer.json': 'php', 'pom.xml': 'java maven', 'cmakelists.txt': 'cmake cpp',
  'project.godot': 'godot game', 'index.html': 'html web', dockerfile: 'docker',
  'docker-compose.yml': 'docker compose', 'docker-compose.yaml': 'docker compose',
  'compose.yaml': 'docker compose', 'compose.yml': 'docker compose', 'chart.yaml': 'helm kubernetes',
  'wrangler.toml': 'cloudflare workers web', 'wrangler.json': 'cloudflare workers web',
  'wrangler.jsonc': 'cloudflare workers web', 'ansible.cfg': 'ansible',
};
const projects: Record<string, string> = {
  '.xcodeproj': 'apple xcode swift', '.xcworkspace': 'apple xcode', '.uproject': 'unreal game',
  '.csproj': 'csharp dotnet', '.sln': 'dotnet', '.tf': 'terraform infrastructure',
};
const sources: Record<string, string> = {
  '.js': 'javascript', '.jsx': 'javascript react', '.ts': 'typescript', '.tsx': 'typescript react',
  '.vue': 'vue web', '.svelte': 'svelte web', '.html': 'html web', '.css': 'css web',
  '.swift': 'swift', '.kt': 'kotlin', '.java': 'java', '.dart': 'dart', '.cs': 'csharp dotnet',
  '.rs': 'rust', '.go': 'go golang', '.py': 'python', '.rb': 'ruby', '.php': 'php',
  '.c': 'c', '.cpp': 'cpp', '.sh': 'shell', '.sql': 'sql', '.lua': 'lua',
};

// Only known stack vocabulary can influence ranking, not arbitrary filenames.
export function fileSignals(path: string): string | undefined {
  if (path.includes('://')) return;
  const name = basename(path).split(':', 1)[0].toLowerCase();
  if (Object.hasOwn(markers, name)) return markers[name];
  const ext = extname(name);
  return sources[ext] ?? projects[ext];
}
const dependencies: Record<string, string> = {
  typescript: 'typescript', react: 'react', 'react-dom': 'react web', next: 'next nextjs react web',
  vue: 'vue web', nuxt: 'nuxt vue web', '@angular/core': 'angular web', svelte: 'svelte web',
  '@sveltejs/kit': 'svelte sveltekit web', astro: 'astro web', vite: 'vite web', tailwindcss: 'tailwind css web',
  express: 'express web', fastify: 'fastify web', wrangler: 'cloudflare workers web',
  'react-native': 'react native mobile ios android', expo: 'expo react native mobile ios android',
  electron: 'electron desktop', '@tauri-apps/api': 'tauri desktop', phaser: 'phaser game',
  vitest: 'vitest', jest: 'jest', '@playwright/test': 'playwright',
};

// Read only small regular manifests. A swapped link or FIFO must not redirect or stall startup.
function manifest(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > 64 * 1024) return '';
    const buffer = Buffer.allocUnsafe(stat.size);
    return readSync(fd, buffer, 0, stat.size, 0) === stat.size ? buffer.toString() : '';
  } catch (error) {
    if (!(error as NodeJS.ErrnoException).code) throw error;
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function frameworks(name: string, text: string, terms: Set<string>) {
  if (!text) return;
  if (name === 'package.json') {
    let pkg;
    try { pkg = JSON.parse(text); }
    catch (error) { if (error instanceof SyntaxError) return; throw error; }
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const deps = pkg?.[section];
      if (!deps || typeof deps !== 'object') continue;
      for (const id in dependencies) if (Object.hasOwn(deps, id)) terms.add(dependencies[id]);
    }
  } else if (name === 'Package.swift') {
    for (const [, platform] of text.matchAll(/\.(iOS|macOS|watchOS|tvOS|visionOS)\b/g)) terms.add(platform.toLowerCase());
  } else if (name === 'pubspec.yaml') {
    if (/^\s*flutter\s*:/m.test(text)) terms.add('flutter mobile');
  } else if (name === 'Cargo.toml') {
    if (/^\s*bevy\s*=/m.test(text)) terms.add('bevy game');
    if (/^\s*tauri\s*=/m.test(text)) terms.add('tauri desktop');
  } else {
    for (const [lib] of text.matchAll(/\b(?:django|flask|fastapi|pytest|pytorch|numpy)\b/gi)) terms.add(lib.toLowerCase());
  }
}

const readable: Record<string, true> = {
  'package.json': true, 'Package.swift': true, 'pubspec.yaml': true, 'Cargo.toml': true,
  'pyproject.toml': true, 'requirements.txt': true,
};

function inspect(dir: string, terms: Set<string>): boolean {
  const files: string[] = [];
  let root = false;
  let sampled = true;
  const entries = opendirSync(dir);
  try {
    for (let i = 0; i < 256; i++) {
      const entry = entries.readSync();
      if (!entry) { sampled = false; break; }
      const file = entry.isFile();
      if (!file && !entry.isDirectory()) continue;
      const name = entry.name.toLowerCase();
      const ext = extname(name);
      let label = (file || name === '.git') && Object.hasOwn(markers, name) ? markers[name] : undefined;
      if (name === 'projectsettings' && !file) label = 'unity game csharp';
      if (file || ext === '.xcodeproj' || ext === '.xcworkspace') label ??= projects[ext];
      if (label !== undefined) root = true;
      else if (file) label = sources[ext];
      else if (name === 'android' || name === 'ios') terms.add(`${name} mobile`);
      if (label) terms.add(label);
      if (file && Object.hasOwn(readable, entry.name)) files.push(entry.name);
    }
  } finally { entries.closeSync(); }
  // In a wide directory the manifest may be outside the sample.
  if (sampled) {
    for (const name of Object.keys(readable)) {
      if (files.includes(name) || !lstatSync(join(dir, name), { throwIfNoEntry: false })?.isFile()) continue;
      files.push(name);
      terms.add(markers[name.toLowerCase()]);
      root = true;
    }
  }
  for (const name of files) frameworks(name, manifest(join(dir, name)), terms);
  if (root || !sampled) return root;
  // Even when a large directory was sampled, never walk past a repository boundary.
  const git = lstatSync(join(dir, '.git'), { throwIfNoEntry: false });
  return !!git && (git.isFile() || git.isDirectory());
}

/** Local ranking hints only: a basename plus vocabulary, never paths, source, or manifest values. */
export function projectSignals(cwd: string): string {
  const start = resolve(cwd);
  let dir = start;
  const terms = new Set<string>();
  for (let level = 0; level < 10; level++) {
    try {
      if (inspect(dir, terms)) return [basename(dir), ...terms].join(' ');
    } catch (error) {
      if (!(error as NodeJS.ErrnoException).code) throw error;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [basename(start), ...terms].join(' ');
}
