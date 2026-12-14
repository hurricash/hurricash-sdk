import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPoolRpc } from '@hurricash/sdk/rpc';
import { PUBLIC_SOLANA_RPC_ENDPOINTS } from '@hurricash/sdk/rpc-endpoints';
import { validStakePolicy, rateFee } from '@hurricash/sdk/relayers';
import {
  assertClassicRelease, classicContext, classicPools, classicProgram,
  parseClassicPin, readClassicPool,
} from '@hurricash/classic/chain';
import { checkedClassicQuote } from '@hurricash/classic/availability';

const pin = parseClassicPin(JSON.parse(readFileSync(new URL('../releases/mainnet.json', import.meta.url), 'utf8')));
const endpoint = process.env.HURRICASH_RPC_URL;
if (endpoint) {
  const url = new URL(endpoint);
  assert(url.protocol === 'https:' && !url.username && !url.password && !url.hash);
}
const node = createPoolRpc(endpoint || PUBLIC_SOLANA_RPC_ENDPOINTS.mainnet, pin.genesis);
await assertClassicRelease(node, pin);
const head = await node.config();
const pools = [];
for (const { id, lamports } of classicPools()) {
  const ctx = await classicContext(pin.genesis, id);
  const pool = await readClassicPool(node, ctx, head.slot);
  assert(pool, 'Missing Mainnet pool for ' + id + ' SOL');
  assert.equal(ctx.amount, lamports);
  pools.push({ id, address: ctx.pool, observedSlot: pool.observedSlot });
}
const registry = await node.directory();
assert.equal(registry.genesis, pin.genesis);
assert.equal(registry.reserveLamports, '50000000');
assert.equal(registry.heartbeatSeconds, 120);
assert.equal(registry.minFeeBps, 25);
assert.equal(registry.maxFeeBps, 35);
assert.notEqual(registry.stakingMode, 'uninitialized');
assert(registry.operators.length > 0);
if (registry.stakingMode === 'bootstrap') {
  assert.equal(registry.mint, null);
  assert.equal(registry.requiredStakeBaseUnits, '0');
  assert.equal(registry.activationSupplyBaseUnits, null);
  assert(registry.bootstrapOperator);
  assert(registry.operators.every(op => op.operator === registry.bootstrapOperator));
} else {
  assert.equal(registry.stakingMode, 'required');
  assert(validStakePolicy(registry));
  assert(registry.mint && registry.tokenProgram && registry.decimals !== null);
}
const records = registry.operators.map(op => ({
  record: op.address, feeBps: op.feeBps, operatingLamports: op.operatingLamports,
}));
const selected = process.argv[2];
const quotes = [];
// Never contact an unselected worker. Use a public registry record as the argument.
if (selected) {
  assert(registry.operators.some(op => op.address === selected));
  for (const {id, lamports} of classicPools()) {
    const q = await checkedClassicQuote(node, id, selected, pin, AbortSignal.timeout(30000));
    assert.equal(BigInt(q.denominationLamports), lamports);
    assert.equal(BigInt(q.feeLamports), rateFee(lamports, q.feeBps));
    assert.equal(BigInt(q.recipientLamports) + BigInt(q.feeLamports), lamports);
    quotes.push({id, feeBps:q.feeBps, fee:q.feeLamports, payout:q.recipientLamports});
  }
}
console.log(JSON.stringify({genesis:pin.genesis, program:classicProgram, pools,
  registry:registry.registry, mode:registry.stakingMode, mint:registry.mint, requiredStake:registry.requiredStake, activationSupplyBaseUnits:registry.activationSupplyBaseUnits, records, quotes}, null, 2));
