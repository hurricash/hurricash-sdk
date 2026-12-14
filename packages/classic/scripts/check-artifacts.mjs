import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { zKey } from 'snarkjs';
import manifest from '../artifacts/manifest.json' with { type: 'json' };

const artifacts = new URL('../artifacts/', import.meta.url);
const [wasm, zkey, vk] = await Promise.all([manifest.wasm, manifest.zkey, manifest.vk].map(async item => {
  const bytes = await readFile(new URL(item.file, artifacts));
  assert.equal(bytes.length, item.bytes, item.file);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256, item.file);
  return bytes;
}));
assert(WebAssembly.validate(wasm));
try {
  assert.deepEqual(await zKey.exportVerificationKey(zkey), JSON.parse(vk.toString('utf8')));
  console.log('Depth-16 WASM, proving key and exported verification key match their pins.');
} finally {
  await globalThis.curve_bn128?.terminate();
}
