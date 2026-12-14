import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEPTH, empty, bytesToHex, digest, parent, recoverRoot } from '../src/index.ts';
import { WitnessBuilder } from '../src/witness.ts';
test('one-pass witnesses agree with a full depth-20 tree for page boundaries and both child orders', () => {
  const leaves = Array.from({ length: 519 }, (_, i) => digest(4, Uint8Array.of(i & 255, i >> 8)));
  for (const count of [1, 2, 3, 7, 31, 32, 129, 511, 512, 519]) {
    let full = leaves.slice(0, count);
    for (let l = 0; l < DEPTH; l++) {
      const next = [];
      for (let i = 0; i < full.length; i += 2) next.push(parent(full[i], full[i + 1] ?? empty[l]));
      full = next;
    }
    const root = bytesToHex(full[0]);
    for (const i of new Set([0, Math.floor(count / 2), count - 1])) {
      const tree = new WitnessBuilder(leaves[i]);
      for (const leaf of leaves.slice(0, count)) tree.append(leaf);
      const got = tree.finish(root);
      assert.equal(got.index, i);
      assert.equal(got.path.length, 20);
      assert.equal(bytesToHex(recoverRoot(leaves[i], i, got.path)), root);
    }
  }
});
