import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getAddressDecoder } from '@solana/kit';
import { decodeSpentReceipt, SETTLED_SPEND_BYTES } from '../src/settlement.ts';

// The Rust pool serializes the same golden record in settlement_survives_anchor_account_exit.
const bytes = readFileSync(
  new URL('../../../verification/fixtures/settled-spend-v1.bin', import.meta.url),
);
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const nullifier = new Uint8Array(48).fill(2);
const decode = (data: Uint8Array) => decodeSpentReceipt(data, key(1), nullifier, 10_000_000n, 307n);

test('recovers proof-bound terms and the actual slot from a finalized receipt', () => {
  assert.equal(bytes.length, SETTLED_SPEND_BYTES);
  assert.deepEqual(decode(bytes), {
    kind: 'payout',
    pool: key(1),
    nullifier: '02'.repeat(48),
    root: '03'.repeat(48),
    recipient: key(4),
    feeRecipient: key(5),
    denominationLamports: '10000000',
    feeLamports: '25000',
    expirySlot: '400',
    settlementSlot: '307',
  });
});

test('recognizes legacy spends without manufacturing terms or a settlement slot', () => {
  assert.deepEqual(decode(bytes.subarray(0, 88)), {
    kind: 'legacy-spend',
    pool: key(1),
    nullifier: '02'.repeat(48),
  });
});

test('rejects a mismatched identity, unsupported layout or inconsistent payout terms', () => {
  for (const offset of [0, 8, 40, 88, 201]) {
    const changed = Buffer.from(bytes);
    changed[offset] ^= 1;
    assert.throws(() => decode(changed));
  }
  for (const [offset, value] of [
    [209, 10_000_000n],
    [217, 306n],
    [225, 308n],
  ] as const) {
    const changed = Buffer.from(bytes);
    changed.writeBigUInt64LE(value, offset);
    assert.throws(() => decode(changed));
  }
  assert.throws(() => decode(bytes.subarray(0, 232)));
  assert.throws(() => decode(Buffer.concat([bytes, Buffer.alloc(1)])));
});
