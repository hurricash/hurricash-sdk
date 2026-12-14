import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { walletChainForGenesis } from '../src/network.ts';
import {
  bytesToHex,
  hexToBytes,
  digest,
  POOLS,
  empty,
  localContext,
  recoverRoot,
  intent,
  join,
  noteIdentifiers,
  payoutBytes,
  poolContext,
  u64,
} from '../src/index.ts';
const vector = JSON.parse(
  readFileSync(new URL('../../../verification/withdrawal.json', import.meta.url), 'utf8'),
);
const get = (name: string) => hexToBytes(vector[name]);
test('wallet chain labels follow public and private ledger identities', () => {
  assert.equal(walletChainForGenesis('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'), 'solana:mainnet');
  assert.equal(walletChainForGenesis('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'), 'solana:devnet');
  assert.equal(walletChainForGenesis('4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'), 'solana:testnet');
  assert.equal(walletChainForGenesis(vector.genesis), 'solana:localnet');
});
test('Rust, Python and TypeScript wire digests agree', () => {
  const ctx = poolContext(get('genesis'), get('program'), get('pool'), BigInt(vector.nominal));
  assert.equal(bytesToHex(ctx), vector.context);
  const note = join(get('secret'), get('blind'));
  const { commitment, nullifier } = noteIdentifiers(note, ctx);
  assert.equal(bytesToHex(commitment), vector.commitment);
  assert.equal(bytesToHex(nullifier), vector.nullifier);
  assert.equal(
    bytesToHex(recoverRoot(commitment, vector.index, vector.path.map(hexToBytes))),
    vector.root,
  );
  const payout = payoutBytes(
    get('recipient'),
    get('fee_recipient'),
    BigInt(vector.fee),
    BigInt(vector.expiry),
  );
  const i = intent(ctx, get('root'), nullifier, payout);
  assert.equal(bytesToHex(i), vector.intent);
  assert.equal(bytesToHex(digest(3, digest(1, note), i)), vector.auth);
});
test('seven distinct pool contexts and exact lamports', async () => {
  assert.equal(
    new Set(await Promise.all(POOLS.map(async (p) => bytesToHex(await localContext(p.id))))).size,
    7,
  );
  assert.deepEqual(
    POOLS.map((p) => p.lamports),
    [10_000_000n, 100_000_000n, 1_000_000_000n, 10_000_000_000n, 25_000_000_000n, 50_000_000_000n, 100_000_000_000n],
  );
  assert.throws(() => u64(-1n));
  assert.throws(() => u64(1n << 64n));
  assert.throws(() => recoverRoot(empty[0], 1 << 20, empty.slice(0, 20)));
});
