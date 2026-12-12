// One lazy CPU encoder per user profile. No TCP listener and no query cache.
import { createServer, createConnection } from 'node:net';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createEncoder } from './encoder.mjs';

const [, , dir, cacheRoot] = process.argv;
process.umask(0o077);
const socket = join(dir, 'encoder-v2.sock');
const cache = join(dir, 'e5-large-v1');
mkdirSync(cache, { recursive: true, mode: 0o700 });
let encode;
let idle;
let pending = 0;
let queue = Promise.resolve();
const vectors = new Map();

function cosine(a, b) {
  let value = 0;
  for (let i = 0; i < a.length; i++) value += a[i] * b[i];
  return value;
}

async function run({ texts, query, pairs }, client) {
  const keys = texts.map(text => createHash('sha256').update(text).digest('hex'));
  const missing = [];
  for (const [i, key] of keys.entries()) {
    if (vectors.has(key)) continue;
    const path = join(cache, key);
    if (existsSync(path)) {
      const bytes = readFileSync(path);
      if (bytes.length === 4096) {
        vectors.set(key, new Float32Array(bytes.buffer, bytes.byteOffset, 1024));
        continue;
      }
    }
    missing.push(i);
  }
  if (!pairs || missing.length) encode ??= await createEncoder(cacheRoot);
  for (let i = 0; i < missing.length; i += 8) {
    const indices = missing.slice(i, i + 8);
    const batch = await encode(indices.map(j => `passage: ${texts[j]}`));
    for (const [j, index] of indices.entries()) {
      const vector = Float32Array.from(batch[j]);
      if (vector.length !== 1024 || !vector.every(Number.isFinite)) throw new Error('Invalid E5 vector');
      writeFileSync(join(cache, keys[index]), vector);
      vectors.set(keys[index], vector);
    }
  }
  const docs = keys.map(key => vectors.get(key));
  if (vectors.size > 4096) vectors.clear();
  if (pairs) {
    // A small number of nearest neighbors complements lexical duplicate detection.
    const best = docs.map(() => [-1, -1]);
    for (let i = 0; i < docs.length; i++) {
      for (let j = 0; j < i; j++) {
        const score = cosine(docs[i], docs[j]);
        if (score > best[i][1]) best[i] = [j, score];
        if (score > best[j][1]) best[j] = [i, score];
      }
    }
    return best.flatMap(([j, score], i) => j > i && best[j][0] === i && score >= 0.88 ? [[i, j]] : []);
  }
  if (!query || client.destroyed) return [];
  const [target] = await encode([`query: ${query}`]);
  return docs.map(doc => cosine(doc, target));
}

function retire() {
  clearTimeout(idle);
  if (!pending) idle = setTimeout(() => server.close(), 180_000);
}

const server = createServer(client => {
  client.setTimeout(300_000, () => client.destroy());
  client.on('error', () => client.destroy());
  let data = '';
  client.setEncoding('utf8');
  client.on('data', chunk => {
    data += chunk;
    if (data.length > 8_388_608) return client.destroy();
    if (!data.endsWith('\n')) return;
    client.removeAllListeners('data');
    ++pending;
    clearTimeout(idle);
    queue = queue.then(async () => {
      try {
        const values = await run(JSON.parse(data), client);
        if (!client.destroyed) client.end(JSON.stringify({ values }));
      } catch {
        if (!client.destroyed) client.end(JSON.stringify({ error: 'Offline E5 inference failed' }));
      } finally {
        --pending;
        retire();
      }
    });
  });
});

// A second simultaneous launch exits. Recover a stale socket only when no
// process accepts it, and only if the inode is still the one we probed.
server.once('error', error => {
  if (error.code !== 'EADDRINUSE') throw error;
  const old = lstatSync(socket, { throwIfNoEntry: false });
  if (!old?.isSocket()) return;
  const peer = createConnection(socket, () => peer.destroy());
  peer.on('error', err => {
    if (err.code !== 'ECONNREFUSED' || lstatSync(socket, { throwIfNoEntry: false })?.ino !== old.ino) return;
    unlinkSync(socket);
    server.listen(socket, retire);
  });
});
server.listen(socket, retire);
