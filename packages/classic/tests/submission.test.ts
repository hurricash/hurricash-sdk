import test from 'node:test';
import assert from 'node:assert/strict';
import { classicMainnetGenesis } from '@hurricash/classic/chain';
import { assertReviewedQuote, submitClassicPayout } from '@hurricash/classic/availability';

const worker = '11111111111111111111111111111111';
const quote = {
  genesis: classicMainnetGenesis, registry: 'registry', relayer: 'record', worker,
  endpoint: 'https://worker.example/service', feeBps: 30, denominationLamports: '1000000000',
  feeLamports: '3000000', recipientLamports: '997000000',
};
const payout = {
  pool: '1' as const, recipient: classicMainnetGenesis, feeRecipient: worker,
  feeLamports: '3000000', expirySlot: 1200, proof: new Uint8Array(256),
  root: new Uint8Array(32), nullifier: new Uint8Array(32), extraField: 'never send',
};
const pending = { state: 'submitted', signature: '1'.repeat(64), lastValidBlockHeight: 100 };

test('every field of a reviewed quote is stable across proof generation', () => {
  assertReviewedQuote(quote, { ...quote });
  assert.throws(() => assertReviewedQuote(null, quote));
  for (const key of Object.keys(quote)) {
    assert.throws(() => assertReviewedQuote(quote, { ...quote, [key]: 'changed' }), /quote changed/);
  }
});

test('the worker receives exactly the eight public payout fields', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    calls++;
    assert.equal(url.href, quote.endpoint + '/v2/withdrawals');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.deepEqual(JSON.parse(String(init.body)), {
      pool: '1', recipient: payout.recipient, feeRecipient: worker, feeLamports: '3000000',
      expirySlot: 1200, root: '0'.repeat(64), nullifier: '0'.repeat(64), proof: '0'.repeat(512),
    });
    return Response.json(pending, {status: 202});
  });
  await assert.rejects(submitClassicPayout(quote, { ...payout, feeLamports: '0' }));
  await assert.rejects(submitClassicPayout(quote, { ...payout, feeRecipient: payout.recipient }));
  await assert.rejects(submitClassicPayout(quote, { ...payout, pool: '25' }));
  await assert.rejects(submitClassicPayout(quote, { ...payout, proof: new Uint8Array(255) }));
  assert.equal(calls, 0);
  assert.equal(await submitClassicPayout(quote, payout), pending.signature);
  assert.equal(calls, 1);
});

test('an ambiguous or oversized response never triggers a second submission', async t => {
  const replies = [
    Response.json({state:'finalized'}),
    Response.json({...pending, state:'submission_unknown'}, {status:202}),
    Response.json(pending),
    Response.json({...pending, signature:'invalid'}, {status:202}),
    Response.json({...pending, lastValidBlockHeight:null}, {status:202}),
    Response.json({...pending, padding:'x'.repeat(8192)}, {status:202}),
    new Response('', {status:503}),
  ];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => replies[calls++]);
  assert.equal(await submitClassicPayout(quote, payout), null);
  assert.equal(await submitClassicPayout(quote, payout), pending.signature);
  for (let i=2; i<=replies.length; i++) {
    await assert.rejects(submitClassicPayout(quote, payout), /Check the public nullifier/);
    assert.equal(calls, i+1);
  }
});
