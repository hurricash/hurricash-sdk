import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { bytesToHex } from '@noble/hashes/utils.js';
import test from 'node:test';
import { poseidon2 } from 'poseidon-lite/poseidon2';
import { classicContext } from '@hurricash/classic/chain';
import { classicDepth, classicMerklePath, fieldBytes, makeClassicNote, openClassicNote, readField, scalarModulus, withdrawalFields } from '@hurricash/classic';
import { proveWithdrawal, verifyWithdrawal } from '@hurricash/classic/prover';

const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const mainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const ctx = await classicContext(genesis, '1');
const terms = { recipient: ctx.program, feeRecipient: ctx.pool, feeLamports: 2_500_000n, expirySlot: 900_000n };
const assets = new URL('../artifacts/', import.meta.url);
const artifacts = {
  wasm: await readFile(new URL('semaphore-16.wasm', assets)),
  zkey: await readFile(new URL('semaphore-16.zkey', assets)),
};

test('a backup binds the seed to the network, program and denomination', async () => {
  const note = await makeClassicNote(ctx);
  const opened = await openClassicNote(note.text);
  assert.deepEqual(opened.context, ctx);
  assert.deepEqual(opened.commitment, note.commitment);
  assert.equal(opened.secret.length, 32);
  await assert.rejects(openClassicNote(note.text.replace(genesis, mainnet)), /checksum/);
  await assert.rejects(openClassicNote(note.text.replace('-1-', '-25-')), /checksum/);
  await assert.rejects(openClassicNote(note.text.replace('v2', 'v1')));
  const last = note.text.at(-1);
  await assert.rejects(openClassicNote(note.text.slice(0, -1) + (last === '0' ? '1' : '0')), /checksum/);
  await assert.rejects(makeClassicNote({ ...ctx, pool: ctx.program }), /context/);
});

test('the v2 backup and field encoding match the fixed test vector', async () => {
  const ctx = await classicContext('11111111111111111111111111111111', '0.01');
  const text = 'hurricash-sol-v2-' + ctx.genesis + '-0.01-' + '01'.repeat(32) + '-b544d98114a22bc1';
  assert.equal(bytesToHex((await openClassicNote(text)).commitment),
    '03ffa447d257bdcb14399078571fb3bb0b57b5c1ad8d5ed2b4de860f2dfa3d38');
  const terms = { recipient: ctx.program, feeRecipient: ctx.pool, feeLamports: 30000n, expirySlot: 69n };
  assert.deepEqual(withdrawalFields(ctx, terms), {
    scope: 269938705298532754985790308653554737527303850617227389435525337245474414405n,
    message: 179299454096999496784484700175697316048377532799692087943462715720817532579n,
  });
});

test('paths preserve left/right order and pad every level through depth 16', () => {
  const leaves = [13n, 17n, 19n, 23n, 29n].map(fieldBytes);
  const path = classicMerklePath(leaves, leaves[3]);
  assert.equal(path.index, 3);
  assert.equal(path.siblings.length, classicDepth);
  assert.equal(path.siblings[0], 19n);
  assert.equal(path.siblings[1], poseidon2([13n, 17n]));
  let node = readField(leaves[path.index]);
  for (const [level, sibling] of path.siblings.entries())
    node = (path.index >> level) & 1 ? poseidon2([sibling, node]) : poseidon2([node, sibling]);
  assert.equal(node, path.root);
  for (const leaf of leaves) assert.equal(classicMerklePath(leaves, leaf).root, node);
  assert.throws(() => fieldBytes(scalarModulus));
  assert.throws(() => readField(new Uint8Array(32).fill(255)));
  assert.throws(() => classicMerklePath(leaves, fieldBytes(127n)));
  assert.throws(() => classicMerklePath([...leaves, leaves[0]], leaves[0]));
});

test('real proofs bind every payout field and consume one nullifier per note in its scope', async () => {
  const first = await makeClassicNote(ctx);
  const second = await makeClassicNote(ctx);
  const leaves = [first.commitment, fieldBytes(17n), second.commitment];
  const withdrawal = await proveWithdrawal(second.text, leaves, terms, artifacts);
  assert.equal(withdrawal.proof.length, 256);
  assert.equal(await verifyWithdrawal(ctx, terms, withdrawal), true);
  for (const change of [
    { recipient: ctx.pool }, { feeRecipient: ctx.program },
    { feeLamports: terms.feeLamports + 1n }, { expirySlot: terms.expirySlot + 1n },
  ]) assert.equal(await verifyWithdrawal(ctx, { ...terms, ...change }, withdrawal), false);
  for (const context of [await classicContext(mainnet, '1'), await classicContext(genesis, '25')])
    assert.equal(await verifyWithdrawal(context, terms, withdrawal), false);
  for (const change of [{ root: fieldBytes(2n) }, { nullifier: fieldBytes(1n) },
    { proof: new Uint8Array(256) }, { proof: new Uint8Array(256).fill(255) }, { proof: withdrawal.proof.subarray(1) }])
    assert.equal(await verifyWithdrawal(ctx, terms, { ...withdrawal, ...change }), false);
  const self = { ...terms, feeRecipient: terms.recipient, feeLamports: 0n };
  const direct = await proveWithdrawal(second.text, leaves, self, artifacts);
  assert.deepEqual(direct.nullifier, withdrawal.nullifier);
  assert.equal(await verifyWithdrawal(ctx, self, direct), true);
  const other = await proveWithdrawal(first.text, leaves, self, artifacts);
  assert.deepEqual(other.root, direct.root);
  assert.notDeepEqual(other.nullifier, direct.nullifier);
  assert.equal(await verifyWithdrawal(ctx, self, other), true);
});

test('the prover rejects altered artifacts before evaluating private inputs', async () => {
  for (const name of ['wasm', 'zkey'] as const) {
    const invalid = Uint8Array.from(artifacts[name]);
    invalid[invalid.length - 1] ^= 1;
    await assert.rejects(proveWithdrawal('', [], terms, { ...artifacts, [name]: invalid }), /artifact/);
  }
});
