import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSolanaRpcFromTransport,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  signatureBytes,
  blockhash,
  generateKeyPairSigner,
  signTransaction,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  compileTransaction,
  address,
} from '@solana/kit';
import { createRpcTransport, RpcRouteError } from '../src/rpc-transport.ts';
import { proofUploadBatch, poolProgram } from '../src/chain.ts';
import { publicRpcRateLimit } from '../src/rpc-endpoints.ts';
const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  main = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const owner = address('GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq');
type Req = { id: string; method: string; params: any[] };
let id = 0;
function setup(t: any, reply: (host: string, q: Req) => unknown, n = 2, preferFirst = false) {
  const serial = ++id;
  const urls = Array.from({ length: n }, (_, i) => `https://n${i}-${serial}.example/private?token=sensitive`);
  const calls: { host: string; q: Req }[] = [];
  t.mock.method(globalThis, 'fetch', async (u: string, opts: RequestInit) => {
    const host = new URL(u).hostname.split('-')[0],
      q = JSON.parse(String(opts.body));
    calls.push({ host, q });
    const value = await reply(host, q);
    if (value instanceof Response) return value;
    return Response.json({
      jsonrpc: '2.0',
      id: q.id,
      ...(value && typeof value === 'object' && 'error' in value ? value : { result: value }),
    });
  });
  return { ...createRpcTransport(urls, genesis, { minimumIntervalMs: 0, preferFirst }), calls, urls };
}
const snapshot = (slot: number, value: unknown) => ({ context: { slot }, value });
function wire() {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(owner, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhash(genesis), lastValidBlockHeight: 123n },
        m,
      ),
  );
  const tx = compileTransaction(msg);
  const signed = { ...tx, signatures: { [owner]: signatureBytes(new Uint8Array(64).fill(7)) } };
  return { data: getBase64EncodedWireTransaction(signed), sig: getSignatureFromTransaction(signed) };
}

test('round-robin verifies each endpoint, preserves finalized reads and Kit integer precision', async (t) => {
  const c = setup(t, (host, q) => {
    if (q.method === 'getGenesisHash') return genesis;
    if (q.method === 'getSlot') return 110;
    if (q.method === 'getBalance') {
      assert.equal(q.params[1].minContextSlot, 110);
      return host === 'n1'
        ? snapshot(100, 2)
        : new Response(
            `{"jsonrpc":"2.0","id":"${q.id}","result":{"context":{"slot":111},"value":9007199254740993}}`,
          );
    }
    throw Error();
  });
  const kit = createSolanaRpcFromTransport(c.transport);
  assert.equal(await kit.getSlot({ commitment: 'finalized' }).send(), 110n);
  assert.equal((await kit.getBalance(owner, { commitment: 'finalized' }).send()).value, 9007199254740993n);
  assert.deepEqual(
    c.calls.filter((c) => c.q.method === 'getBalance').map((c) => c.host),
    ['n1', 'n0'],
  );
  assert.equal(c.calls.filter((c) => c.q.method === 'getGenesisHash').length, 2);
});

test('a healthy primary handles all reads, backups rotate during throttling and the primary recovers', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let limited = false;
  const c = setup(t, (host, q) => {
    if (q.method === 'getGenesisHash') return genesis;
    if (limited && host === 'n0')
      return new Response(null, { status: 429, headers: { 'Retry-After': '5' } });
    return 17;
  }, 3, true);
  const read = () => c.request('getSlot');
  await read();
  await read();
  limited = true;
  await read();
  await read();
  await read();
  limited = false;
  now += 5001;
  await read();
  assert.deepEqual(c.calls.filter((v) => v.q.method === 'getSlot').map((v) => v.host),
    ['n0', 'n0', 'n0', 'n1', 'n2', 'n1', 'n0']);
  const standard = createRpcTransport(c.urls, genesis, { minimumIntervalMs: 0 });
  assert.notEqual(c.transport, standard.transport);
});

test('the primary waits for its normal pacing interval after the genesis probe', async (t) => {
  const c = setup(t, (_, q) => q.method === 'getGenesisHash' ? genesis : 21);
  const primary = createRpcTransport(c.urls, genesis, { preferFirst: true, minimumIntervalMs: 30 });
  assert.equal(await primary.request('getSlot'), 21);
  assert.equal(await primary.request('getSlot'), 21);
  assert.deepEqual(c.calls.map((v) => v.host), ['n0', 'n0', 'n0']);
});

test('a primary on another cluster receives no signed payload and a lost response is reconciled before retry', async (t) => {
  const tx = wire();
  const c = setup(t, (host, q) => {
    if (q.method === 'getGenesisHash') return host === 'n0' ? main : genesis;
    if (q.method === 'sendTransaction') throw Error('Connection lost');
    if (q.method === 'getSignatureStatuses') return snapshot(8, [{ slot: 7, confirmationStatus: 'finalized' }]);
    throw Error();
  }, 3, true);
  assert.equal(await c.request('sendTransaction', [tx.data, { encoding: 'base64' }]), tx.sig);
  assert.deepEqual(c.calls.filter((v) => v.q.method === 'sendTransaction').map((v) => v.host), ['n1']);
  assert.deepEqual(c.calls.filter((v) => v.host === 'n0').map((v) => v.q.method), ['getGenesisHash']);
  assert.equal(c.calls.at(-1)?.q.method, 'getSignatureStatuses');
});
test('wrong genesis is quarantined before any write; permanent errors do not rotate', async (t) => {
  const tx = wire();
  const c = setup(t, (host, q) =>
    q.method === 'getGenesisHash'
      ? host === 'n0'
        ? main
        : genesis
      : q.method === 'sendTransaction'
        ? tx.sig
        : { error: { code: -32602, message: 'Invalid token sensitive' } },
  );
  assert.equal(await c.request('sendTransaction', [tx.data, { encoding: 'base64' }]), tx.sig);
  await assert.rejects(
    c.request('getBalance', [owner]),
    (e) => e instanceof RpcRouteError && !e.retryable && !e.message.includes('sensitive'),
  );
  assert(!c.calls.some((c) => c.host === 'n0' && c.q.method !== 'getGenesisHash'));
});
test('uncertain send checks its exact signature, then resends only identical signed bytes if absent', async (t) => {
  const tx = wire();
  const c = setup(t, (host, q) => {
    if (q.method === 'getGenesisHash') return genesis;
    if (q.method === 'getSignatureStatuses') {
      assert.equal(q.params[0][0], tx.sig);
      return snapshot(5, [null]);
    }
    if (q.method === 'sendTransaction') {
      assert.equal(q.params[0], tx.data);
      if (host === 'n0') throw new Error('sensitive');
      return tx.sig;
    }
    throw Error();
  });
  assert.equal(await c.request('sendTransaction', [tx.data, { encoding: 'base64' }]), tx.sig);
  assert.deepEqual(
    c.calls.map((x) => x.q.method),
    ['getGenesisHash', 'sendTransaction', 'getGenesisHash', 'getSignatureStatuses', 'sendTransaction'],
  );
});
test('a lost acknowledgement reconciles at finality and does not resend; subsequent reads retain the observed slot', async (t) => {
  const tx = wire();
  const c = setup(t, (host, q) => {
    if (q.method === 'getGenesisHash') return genesis;
    if (q.method === 'sendTransaction') throw Error('private URL sensitive');
    if (q.method === 'getSignatureStatuses')
      return snapshot(100, [{ slot: 98, confirmationStatus: 'finalized', err: null }]);
    if (q.method === 'getAccountInfo') {
      assert.equal(q.params[1].minContextSlot, 98);
      return snapshot(100, null);
    }
    throw Error();
  });
  assert.equal(await c.request('sendTransaction', [tx.data, { encoding: 'base64' }]), tx.sig);
  await c.request('getAccountInfo', [owner]);
  assert.equal(c.calls.filter((x) => x.q.method === 'sendTransaction').length, 1);
});
test('Retry-After in seconds and HTTP date both cool the endpoint; operational RPC codes fail over', async (t) => {
  for (const retry of ['25', new Date(Date.now() + 30000).toUTCString()]) {
    const c = setup(
      t,
      (host, q) =>
        q.method === 'getGenesisHash'
          ? genesis
          : new Response(null, { status: 429, headers: { 'retry-after': retry } }),
      1,
    );
    await assert.rejects(c.request('getSlot'), (e) => e instanceof RpcRouteError && e.retryAfterMs > 20000);
    await assert.rejects(c.request('getSlot'), (e) => e instanceof RpcRouteError && e.kind === 'cooldown');
    t.mock.restoreAll();
  }
  const c = setup(t, (h, q) =>
    q.method === 'getGenesisHash'
      ? genesis
      : h === 'n0'
        ? { error: { code: -32005, message: 'node behind' } }
        : 12,
  );
  assert.equal(await c.request('getSlot'), 12);
});
test('legacy and message-first v1 wire signatures can be acknowledged; capabilities fail over and retain the legacy fallback diagnosis', async (t) => {
  const h = {
    genesis,
    chain: 'solana:devnet',
    poolProgram,
    blockhash: genesis,
    slot: 1,
    lastValidBlockHeight: 20,
    sponsor: null,
    privateSettlementEnabled: false,
  };
  const signer = await generateKeyPairSigner();
  const { transaction, nextOffset } = await proofUploadBatch(
    h,
    signer.address,
    address('CPepCTRkuEfExDGfih7N9hyqSNfVVD8LkW2jidJUn2h1'),
    new Uint8Array(4096).fill(4),
    0,
  );
  const signed = await signTransaction([signer.keyPair], transaction);
  assert.equal(nextOffset, 3739);
  const tx = getBase64EncodedWireTransaction(signed),
    sig = getSignatureFromTransaction(signed);
  const c = setup(t, (h, q) =>
    q.method === 'getGenesisHash'
      ? genesis
      : h === 'n0'
        ? { error: { code: -32015, message: 'Unsupported transaction version' } }
        : sig,
  );
  assert.equal(await c.request('sendTransaction', [tx, { encoding: 'base64' }]), sig);
  t.mock.restoreAll();
  const d = setup(t, (_, q) =>
    q.method === 'getGenesisHash' ? genesis : { error: { code: -32015, message: 'provider details secret' } },
  );
  await assert.rejects(
    d.request('simulateTransaction', [tx, { encoding: 'base64' }]),
    /unsupported transaction version/,
  );
});
test('known finalized history never regresses to a missing transaction', async (t) => {
  const c = setup(t, (h, q) => {
    if (q.method === 'getGenesisHash') return genesis;
    if (q.method === 'getSignatureStatuses')
      return snapshot(10, [{ slot: 9, confirmationStatus: 'finalized' }]);
    return h === 'n1' ? null : { slot: 9 };
  });
  await c.request('getSignatureStatuses', [['sig']]);
  assert.deepEqual(await c.request('getTransaction', ['sig']), { slot: 9 });
});
test('Tatum shares the five-per-minute anonymous budget across public clusters; a ready alternate serves the data after the probe', async (t) => {
  const dev = 'https://solana-devnet.gateway.tatum.io',
    prod = 'https://solana-mainnet.gateway.tatum.io';
  assert.deepEqual(publicRpcRateLimit(new URL(dev)), publicRpcRateLimit(new URL(prod)));
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (u: string, i: RequestInit) => {
    const q = JSON.parse(String(i.body));
    requests.push(new URL(u).origin + ' ' + q.method);
    return Response.json({
      jsonrpc: '2.0',
      id: q.id,
      result: q.method === 'getGenesisHash' ? (u.includes('main') ? main : genesis) : 44,
    });
  });
  const c = createRpcTransport([dev, 'https://test-budgetdev.example'], genesis, { minimumIntervalMs: 0 });
  assert.equal(await c.request('getSlot'), 44);
  const m = createRpcTransport([prod, 'https://test-budgetmain.example'], main, { minimumIntervalMs: 0 });
  assert.equal(await m.request('getSlot'), 44);
  assert.deepEqual(
    requests.filter((x) => x.includes('tatum.io')),
    [dev + ' getGenesisHash'],
  );
});

test('provider-specific method restrictions never consume its quota again on the following poll', async (t) => {
  const c = setup(t, (h, q) =>
    q.method === 'getGenesisHash'
      ? genesis
      : q.method === 'getSignaturesForAddress' && h === 'n0'
        ? { error: { code: -16401, message: 'method unavailable to anonymous accounts' } }
        : [],
  );
  for (let i = 0; i < 4; i++) assert.deepEqual(await c.request('getSignaturesForAddress', [owner]), []);
  assert.equal(c.calls.filter((x) => x.host === 'n0' && x.q.method === 'getSignaturesForAddress').length, 1);
});
test('concurrent reads share a single network call and cancelling one waiter leaves its peers active', async (t) => {
  let release!: () => void;
  const ready = new Promise<void>((r) => {
    release = r;
  });
  const c = setup(
    t,
    async (_, q) => {
      if (q.method === 'getGenesisHash') return genesis;
      await ready;
      return 42;
    },
    1,
  );
  const a = new AbortController();
  const first = c.request('getSlot', [], a.signal);
  const second = c.request('getSlot');
  a.abort();
  release();
  await assert.rejects(first);
  assert.equal(await second, 42);
  assert.equal(c.calls.filter((x) => x.q.method === 'getSlot').length, 1);
});

test('a quota-limited endpoint serves reads even when each full rotation exceeds its genesis TTL', async (t) => {
  const urls = [
    'https://fast-a.example',
    'https://fast-b.example',
    'https://solana-mainnet.gateway.tatum.io',
  ];
  let now = Date.now() + 120_000;
  t.mock.method(Date, 'now', () => now);
  const slow: { method: string; at: number }[] = [];
  const slots = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const q = JSON.parse(String(options.body));
    const origin = new URL(url).origin;
    if (origin === urls[2]) slow.push({ method: q.method, at: now });
    if (q.method === 'getSlot') slots.add(origin);
    now += 450;
    return Response.json({ jsonrpc: '2.0', id: q.id, result: q.method === 'getGenesisHash' ? main : 10 });
  });
  const client = createRpcTransport(urls, main);
  for (let attempt = 0; attempt < 12; attempt++) {
    assert.equal(await client.request('getSlot', [{ commitment: 'finalized' }]), 10);
    now += 25_000;
  }
  assert.deepEqual(slots, new Set(urls));
  assert(slow.filter((call) => call.method === 'getSlot').length >= 2);
  for (let i = 1; i < slow.length; i++) assert(slow[i].at - slow[i - 1].at >= 12_100);
});
