import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

function loadRuntime(cacheRoot) {
  const root = join(cacheRoot, 'fastembed-runtime');
  const runtimes = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('fastembed-'))
    .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
  for (const { name } of runtimes) {
    const modules = join(root, name, 'node_modules');
    if (!existsSync(join(modules, 'onnxruntime-node')) || !existsSync(join(modules, '@anush008/tokenizers'))) continue;
    // Resolve only within the installed runtime, never the caller's project.
    const require = createRequire(join(root, name, 'package.json'));
    return {
      ort: require('./node_modules/onnxruntime-node'),
      Tokenizer: require('./node_modules/@anush008/tokenizers').Tokenizer,
    };
  }
  throw new Error('Missing cached fastembed runtime with onnxruntime-node and @anush008/tokenizers');
}

function pool(hidden, mask) {
  const [batch, length, width] = hidden.dims;
  const data = hidden.data;
  return Array.from({ length: batch }, (_, row) => {
    const vector = new Array(width).fill(0);
    let count = 0;
    for (let token = row * length; token < (row + 1) * length; token++) {
      if (!mask[token]) continue;
      count++;
      const offset = token * width;
      for (let j = 0; j < width; j++) vector[j] += data[offset + j];
    }
    let squared = 0;
    for (let j = 0; j < width; j++) {
      vector[j] /= count;
      squared += vector[j] * vector[j];
    }
    if (!Number.isFinite(squared) || squared === 0) throw new Error('Invalid E5 embedding');
    const norm = Math.sqrt(squared);
    for (let j = 0; j < width; j++) vector[j] /= norm;
    return vector;
  });
}

export async function createEncoder(cacheRoot) {
  const model = join(cacheRoot, 'fastembed', 'Qdrant_multilingual-e5-large-onnx');
  for (const file of ['model.onnx', 'model.onnx_data', 'tokenizer.json']) {
    if (!existsSync(join(model, file))) throw new Error(`Missing cached multilingual E5 file: ${file}`);
  }
  // This child reserves parallel CPU work for ONNX, not the tokenizer's Rayon pool.
  process.env.TOKENIZERS_PARALLELISM = 'false';
  const { ort, Tokenizer } = loadRuntime(cacheRoot);
  const tokenizer = Tokenizer.fromFile(join(model, 'tokenizer.json'));
  tokenizer.setTruncation(128);
  tokenizer.setPadding({ padId: tokenizer.tokenToId('<pad>'), padToken: '<pad>' });
  const session = await ort.InferenceSession.create(join(model, 'model.onnx'), {
    executionProviders: ['cpu'], executionMode: 'sequential', intraOpNumThreads: 4, interOpNumThreads: 1,
  });

  return async texts => {
    if (!texts.length) return [];
    if (texts.length > 8) throw new RangeError('E5 accepts at most 8 texts per batch');
    const rows = await tokenizer.encodeBatch(texts, { addSpecialTokens: true });
    const length = rows[0].getLength();
    const dims = [rows.length, length];
    const ids = new BigInt64Array(rows.length * length);
    const mask = new BigInt64Array(ids.length);
    for (const [i, row] of rows.entries()) {
      const tokens = row.getIds();
      const attention = row.getAttentionMask();
      for (let j = 0; j < length; j++) {
        ids[i * length + j] = BigInt(tokens[j]);
        mask[i * length + j] = BigInt(attention[j]);
      }
    }
    const output = await session.run({
      input_ids: new ort.Tensor('int64', ids, dims),
      attention_mask: new ort.Tensor('int64', mask, dims),
    });
    return pool(output.last_hidden_state, mask);
  };
}
