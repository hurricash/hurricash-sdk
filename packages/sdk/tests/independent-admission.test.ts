import assert from 'node:assert/strict';
import test from 'node:test';
import { chainPool, maxUploadBytes } from '../src/chain.ts';
import { devnetGenesis } from '../src/devnet-admission.ts';
import { quoteIndependentDevnetWithdrawal, withdrawalWorkload } from '../src/independent-admission.ts';

const payer = 'CPepCTRkuEfExDGfih7N9hyqSNfVVD8LkW2jidJUn2h1';
test('the independent deposit gate prices one withdrawal and the same-wallet deposit using finalized RPC data', async (t) => {
  const reference = 2_384_302,
    url = 'https://own.rpc.example';
  const context = { slot: 245 },
    system = '11111111111111111111111111111111';
  let balance = 1_000_000_000,
    allocated = false;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    const req = JSON.parse(String(opts.body));
    calls.push(req.method);
    let result;
    switch (req.method) {
      case 'getGenesisHash':
        result = devnetGenesis;
        break;
      case 'getSlot':
        result = context.slot;
        break;
      case 'getLatestBlockhash':
        result = { context, value: { blockhash: devnetGenesis, lastValidBlockHeight: 900 } };
        break;
      case 'getAccountInfo':
        assert.equal(req.params[0], payer);
        assert.equal(req.params[1]?.commitment ?? 'finalized', 'finalized');
        assert(req.params[1].minContextSlot >= context.slot);
        result = {
          context,
          value: {
            owner: system,
            executable: false,
            space: allocated ? 80 : 0,
            lamports: balance,
            data: ['', 'base64'],
            rentEpoch: 12,
          },
        };
        break;
      case 'getFeeForMessage':
        result = { context, value: 5000 };
        break;
      case 'getMinimumBalanceForRentExemption':
        assert.equal(req.params[1]?.commitment ?? 'finalized', 'finalized');
        result = 1000 + req.params[0];
        break;
      default:
        throw Error('Unexpected RPC ' + req.method);
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, result });
  });
  const first = await quoteIndependentDevnetWithdrawal(url, payer, reference, context.slot);
  assert.equal(first.ready, true);
  assert.equal(first.packetBytes, reference + 65536);
  assert.equal(
    first.networkFeeAllowanceLamports,
    String(withdrawalWorkload(first.packetBytes).signatures * 5000),
  );
  assert.equal(first.observedSlot, context.slot);
  assert.equal(first.permanentRentLamports, String(1233 + 1016));
  balance = Number(first.minimumBalanceLamports);
  const [exact, same] = await Promise.all([
    quoteIndependentDevnetWithdrawal(url, payer, reference, context.slot),
    quoteIndependentDevnetWithdrawal(url, payer, reference, context.slot, 100_000_000n),
  ]);
  assert.equal(exact.ready, true);
  assert.equal(same.ready, false);
  assert.equal(same.depositOutlayLamports, String(100_000_000 + 1172 + 2584 + 10000));
  assert.equal(
    BigInt(same.minimumBalanceLamports),
    BigInt(exact.minimumBalanceLamports) + BigInt(same.depositOutlayLamports),
  );
  balance--;
  assert.equal(
    (await quoteIndependentDevnetWithdrawal(url, payer, reference, context.slot)).ready,
    false,
  );
  allocated = true;
  await assert.rejects(
    quoteIndependentDevnetWithdrawal(url, payer, reference, context.slot),
    /system wallet/,
  );
  const previous = calls.length;
  const pda = (await chainPool(devnetGenesis, '0.01')).vault;
  await assert.rejects(quoteIndependentDevnetWithdrawal(url, pda, reference, 0), /signing key/);
  await assert.rejects(
    quoteIndependentDevnetWithdrawal(url, payer, maxUploadBytes + 1, 0),
    /Invalid reference/,
  );
  assert.equal(calls.length, previous);
});
