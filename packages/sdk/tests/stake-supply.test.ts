import assert from 'node:assert/strict';
import test from 'node:test';
import { minimumStakeUnits, stakePolicy, registryStakePolicy } from '../src/relayers.ts';

test('supply share uses ceiling division even at the two u64 boundaries', () => {
  for (const supply of [1n, 199n, 200n, 201n, 1000000000000000n, 1000000000000000001n, (1n << 64n) - 1n]) {
    const minimum = minimumStakeUnits(supply);
    assert(minimum * 200n >= supply && (minimum - 1n) * 200n < supply);
  }
  for (const invalid of [-1n, 0n, 1n << 64n]) assert.throws(() => minimumStakeUnits(invalid));
  assert.equal(stakePolicy(1_000_000_000_000_000n, 6).requiredStake, '5000000');
  assert.equal(stakePolicy(1_000_000_000_000_000_001n, 9).requiredStake, '5000000.000000001');
});

test('only the active registry carries the eight byte supply snapshot', () => {
  const bytes = new Uint8Array(125).subarray(4);
  assert.equal(registryStakePolicy(bytes.subarray(0,113), true, 0).requiredStakeBaseUnits, '0');
  assert.throws(() => registryStakePolicy(bytes, false, 6));
  new DataView(bytes.buffer).setBigUint64(117, 1_000_000_000_000_001n, true);
  assert.equal(registryStakePolicy(bytes, false, 6).requiredStakeBaseUnits, '5000000000001');
  assert.throws(() => registryStakePolicy(bytes, true, 0));
  assert.throws(() => registryStakePolicy(bytes.subarray(0,113), false, 6));
});
