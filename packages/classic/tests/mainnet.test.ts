import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { signatureFeeLamports, walletPriorityFeeLamports, proofLifetimeSlots, assertCurrentProof } from '@hurricash/classic/policy';
import { classicMainnetGenesis, classicPools, classicContext, parseClassicPin } from '@hurricash/classic/chain';
import { rateFee } from '@hurricash/sdk/relayers';
import { walletChainForGenesis } from '@hurricash/sdk/network';
import { makeClassicNote, openClassicNote } from '@hurricash/classic';

test('the release, wallet and all six notes refer to the same ledger', async () => {
  const pin = parseClassicPin(JSON.parse(readFileSync(new URL('../../../releases/mainnet.json', import.meta.url),'utf8')));
  assert.equal(pin.genesis, classicMainnetGenesis);
  assert.equal(walletChainForGenesis(pin.genesis), 'solana:mainnet');
  const addresses = new Set();
  for (const { id, lamports } of classicPools()) {
    const ctx = await classicContext(pin.genesis, id);
    const note = await makeClassicNote(ctx);
    const opened = await openClassicNote(note.text);
    assert.equal(opened.context.amount,lamports);
    opened.secret.fill(0);
    addresses.add(ctx.pool);
  }
  assert.equal(addresses.size, 6);
  await assert.rejects(classicContext('11111111111111111111111111111111','1'), /network/);
});

test('wallet budget, fee boundaries and net payouts are in integer lamports', () => {
  assert.equal(signatureFeeLamports + walletPriorityFeeLamports, 1_000_000n);
  for (const {lamports} of classicPools()) {
    for (const bps of [25, 30, 35])
      assert.equal(rateFee(lamports, bps), lamports * BigInt(bps) / 10_000n);
    for (const bps of [24,36]) assert.throws(() => rateFee(lamports,bps));
  }
});

test('an old root is accepted only in the active window, strictly before expiry', () => {
  const root = new Uint8Array(32).fill(1);
  const other = new Uint8Array(32).fill(2);
  const end = 1000 + proofLifetimeSlots;
  assertCurrentProof([other,root], root, end-1, BigInt(end));
  assert.throws(() => assertCurrentProof([other],root,end-1,BigInt(end)));
  assert.throws(() => assertCurrentProof([root],root,end,BigInt(end)));
  assert.throws(() => assertCurrentProof(undefined,root,end-1,BigInt(end)));
});
