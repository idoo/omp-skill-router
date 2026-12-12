import { createConnection } from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { Skill } from './rank.ts';

// A cold cache builds outside the agent loop. Only explicit search waits for
// indexing. A missing model never causes a download or a network fallback.
export class Semantic {
  private socket: string;
  private root: string;
  private enabled: boolean;
  private warming?: Promise<void>;
  private lastLaunch = 0;
  status: string;

  constructor(private dir: string, enabled: boolean, root = join(homedir(), '.omp', 'cache')) {
    this.root = root;
    this.socket = join(dir, 'encoder-v2.sock');
    this.enabled = enabled && existsSync(join(root, 'fastembed', 'Qdrant_multilingual-e5-large-onnx', 'model.onnx'))
      && existsSync(join(root, 'fastembed-runtime')) && Boolean(Bun.which('node'));
    this.status = !enabled ? 'disabled' : this.enabled ? 'local E5 available' : 'lexical only: missing local E5 cache or Node';
  }

  private async request(skills: readonly Skill[], query: string, pairs: boolean, timeout: number): Promise<unknown[]> {
    const data = JSON.stringify({
      texts: skills.map(s => `${s.name.replaceAll('-', ' ')}: ${s.description.slice(0, 640)}`),
      query: query.slice(0, 1024), pairs,
    }) + '\n';
    const deadline = Date.now() + timeout;
    for (;;) {
      try {
        const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
        const conn = createConnection(this.socket, () => conn.write(data));
        const timer = setTimeout(() => conn.destroy(new Error('E5 deadline')), Math.max(1, deadline - Date.now()));
        if (!query && !pairs) { conn.unref(); timer.unref(); }
        conn.on('close', () => {
          clearTimeout(timer);
          if (!conn.readableEnded) reject(new Error('Encoder connection closed'));
        });
        conn.on('error', reject);
        let output = '';
        conn.setEncoding('utf8');
        conn.on('data', chunk => { output += chunk; });
        conn.on('end', () => {
          try {
            const result = JSON.parse(output);
            if (!Array.isArray(result.values)) throw new Error('E5 unavailable');
            resolve(result.values);
          } catch (error) { reject(error); }
        });
        return await promise;
      } catch (error) {
        if (Date.now() >= deadline || !(error instanceof Error && 'code' in error &&
            (error.code === 'ENOENT' || error.code === 'ECONNREFUSED'))) throw error;
        if (Date.now() - this.lastLaunch > 5000) {
          this.lastLaunch = Date.now();
          mkdirSync(this.dir, { mode: 0o700, recursive: true });
          const child = spawn('node', [join(import.meta.dir, 'service.mjs'), this.dir, this.root], {
            cwd: this.dir, detached: true, stdio: 'ignore',
            env: { HOME: homedir(), PATH: process.env.PATH },
          });
          child.on('error', () => { this.status = 'lexical only: cannot start local encoder'; });
          child.unref();
        }
        if (Date.now() - this.lastLaunch > 1800) throw error;
        await Bun.sleep(45);
      }
    }
  }

  warm(skills: readonly Skill[]) {
    if (!this.enabled || this.warming || !skills.length) return;
    this.status = 'indexing local E5';
    this.warming = this.request(skills, '', false, 240_000).then(() => {
      this.status = 'local E5 ready';
    }, () => {
      this.status = 'lexical only: E5 indexing failed';
    }).finally(() => { this.warming = undefined; });
  }

  async scores(skills: readonly Skill[], query: string, explicit = false) {
    const scores = new Map<string, number>();
    if (!this.enabled || !query.trim() || !skills.length) return scores;
    try {
      // Small catalogs may finish a first-time warmup during the initial turn.
      // Never hold an automatic turn for the indexing of a large library.
      const deadline = this.warming && skills.length <= 32 ? 2500 : 1000;
      const values = await this.request(skills, query, false, explicit ? 240_000 : deadline);
      if (values.length !== skills.length) throw new Error('E5 size mismatch');
      for (const [i, score] of values.entries()) {
        if (typeof score === 'number' && Number.isFinite(score)) scores.set(skills[i].name, score);
      }
      this.status = 'local E5 ready';
    } catch { this.status = 'lexical fallback: E5 unavailable or still loading'; }
    return scores;
  }

  async neighbors(skills: readonly Skill[]): Promise<[string, string][]> {
    if (!this.enabled || skills.length < 2) return [];
    try {
      const rows = await this.request(skills, '', true, 60_000);
      const pairs: [string, string][] = [];
      for (const row of rows) {
        if (Array.isArray(row) && skills[row[0]] && skills[row[1]]) pairs.push([skills[row[0]].name, skills[row[1]].name]);
      }
      return pairs;
    } catch { this.status = 'lexical fallback: E5 neighbor lookup unavailable'; return []; }
  }
}
