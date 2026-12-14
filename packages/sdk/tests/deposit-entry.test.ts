import assert from 'node:assert/strict';
import test from 'node:test';
import { address } from '@solana/kit';
import { chainPool, entryAddress, poolProgram } from '../src/chain.ts';
import { getHurricashPoolEntryEncoder } from '../src/generated-pool/accounts/hurricashPoolEntry.ts';
import { createPoolRpc } from '../src/rpc.ts';

test('deposit confirmation reads the derived account at or after the finalized signature slot', async (t) => {
  const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
  const { key } = await chainPool(genesis, '1');
  const depositor = address('11111111111111111111111111111112');
  const commitment = new Uint8Array(48).fill(4);
  const entry = await entryAddress(key, commitment);
  const signature = '1'.repeat(64);
  const data = Buffer.from(
    getHurricashPoolEntryEncoder().encode({
      pool: key,
      depositor,
      index: 5,
      commitment,
      root: new Uint8Array(48).fill(3),
    }),
  );
  let snapshotSlot = 620,
    ledger = genesis;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, opts?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(opts?.body));
    calls.push(method);
    let result;
    switch (method) {
      case 'getGenesisHash':
        result = ledger;
        break;
      case 'getSignatureStatuses':
        assert.deepEqual(params[0], [signature]);
        result = {
          context: { slot: 625 },
          value: [{ slot: 620, confirmationStatus: 'finalized', err: null }],
        };
        break;
      case 'getAccountInfo':
        assert.equal(params[0], entry);
        assert.equal(params[1].commitment ?? 'finalized', 'finalized');
        assert.equal(params[1].minContextSlot, 620);
        result = {
          context: { slot: snapshotSlot },
          value: {
            owner: poolProgram,
            executable: false,
            space: data.length,
            lamports: 1,
            rentEpoch: 0,
            data: [data.toString('base64'), 'base64'],
          },
        };
        break;
      default:
        throw new Error('Unexpected RPC method.');
    }
    return new Response(JSON.stringify({ id, jsonrpc: '2.0', result }), {
      headers: { 'content-type': 'application/json' },
    });
  });
  const node = createPoolRpc('http://127.0.0.1:8899', genesis);
  const receipt = await node.receipt(signature);
  assert.equal(receipt.slot, 620);
  const check = () => node.depositEntry('1', commitment, BigInt(receipt.slot!));
  assert.deepEqual(await check(), { entry, depositor, index: 5, observedSlot: 620 });
  snapshotSlot--;
  await assert.rejects(check(), /Stale deposit/);
  ledger = '11111111111111111111111111111111';
  calls.length = 0;
  await assert.rejects(check(), /genesis/);
  assert.deepEqual(calls, ['getGenesisHash']);
});
