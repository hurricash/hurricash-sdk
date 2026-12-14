import { address, createNoopSigner, getProgramDerivedAddress, type Address } from '@solana/kit';
import { publicKey } from './index.ts';
import { poolProgram } from './chain.ts';
import {
  getHeartbeatInstruction,
  getInitializeBootstrapRegistryInstruction,
  getActivateStakingInstruction,
  getRegisterBootstrapRelayerInstruction,
  getInitializeRegistryInstruction,
  getStakeRelayerInstruction,
  getUnstakeRelayerInstruction,
  getUpdateRelayerInstruction,
} from './generated-pool/index.ts';
export const token2022 = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const associated = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
  loader = address('BPFLoaderUpgradeab1e11111111111111111111111');
const enc = new TextEncoder();
const derive = async (programAddress: Address, seeds: Uint8Array[]) =>
  (await getProgramDerivedAddress({ programAddress, seeds }))[0];
export const registryAddress = (genesis: string) =>
  derive(poolProgram, [enc.encode('registry'), publicKey(genesis)]);
export const operatorAddress = (registry: Address, owner: Address) =>
  derive(poolProgram, [enc.encode('relayer'), publicKey(registry), publicKey(owner)]);
const escrowAddress = (r: Address) => derive(poolProgram, [enc.encode('stake'), publicKey(r)]);
export const tokenAccount = (mint: Address, owner: Address, program: Address) =>
  derive(associated, [publicKey(owner), publicKey(program), publicKey(mint)]);
export type Operator = {
  address: string;
  operator: string;
  worker: string;
  endpoint: string;
  feeBps: number;
  stakedUnits: string;
  operatingLamports: string;
  lastHeartbeat: number;
  observedSlot: number;
  eligible: boolean;
  status: string;
};
export type Directory = {
  stakingMode: 'uninitialized' | 'bootstrap' | 'required';
  bootstrapOperator: string | null;
  genesis: string;
  registry: string;
  mint: string | null;
  tokenProgram: string | null;
  decimals: number | null;
  requiredStake: number;
  reserveLamports: string | null;
  heartbeatSeconds: number;
  minFeeBps: number;
  maxFeeBps: number;
  operators: Operator[];
};
export type Quote = {
  genesis: string;
  registry: string;
  relayer: string;
  worker: string;
  endpoint: string;
  feeBps: number;
  denominationLamports: string;
  feeLamports: string;
  recipientLamports: string;
};
export function rateFee(amount: bigint, bps: number) {
  if (!Number.isInteger(bps) || bps < 25 || bps > 35)
    throw new Error('Choose a fee from 0.25% to 0.35%.');
  return (amount * BigInt(bps)) / 10000n;
}
export function formatUnits(units: bigint, decimals: number) {
  const power = 10n ** BigInt(decimals);
  const digits = (units % power).toString().padStart(decimals, '0').replace(/0+$/, '');
  return (units / power).toString() + (digits ? '.' + digits : '');
}
export function parseUnits(text: string, decimals: number) {
  if (!/^(0|[1-9]\d*)(\.\d+)?$/.test(text)) throw new Error('Enter a nonnegative token amount.');
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > decimals) throw new Error('Too many decimal places.');
  const units =
    BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
  if (units > 0xffffffffffffffffn) throw new Error('Token amount is too large.');
  return units;
}
export async function initializeRegistry(
  genesis: string,
  authority: Address,
  mint: Address,
  solReserve: bigint,
) {
  const registry = await registryAddress(genesis);
  const programData = await derive(loader, [publicKey(poolProgram)]);
  return getInitializeRegistryInstruction({
    authority: createNoopSigner(authority),
    program: poolProgram,
    programData,
    mint,
    registry,
    genesis: publicKey(genesis),
    solReserve,
  });
}
export async function initializeBootstrapRegistry(
  genesis: string,
  authority: Address,
  solReserve: bigint,
  devOperator: Address,
) {
  if (solReserve <= 0n) throw new Error('The worker SOL reserve must be positive.');
  return getInitializeBootstrapRegistryInstruction({
    authority: createNoopSigner(authority),
    program: poolProgram,
    programData: await derive(loader, [publicKey(poolProgram)]),
    registry: await registryAddress(genesis),
    genesis: publicKey(genesis),
    solReserve,
    devOperator,
  });
}
export async function activateStaking(genesis: string, authority: Address, mint: Address) {
  return getActivateStakingInstruction({
    authority: createNoopSigner(authority),
    program: poolProgram,
    programData: await derive(loader, [publicKey(poolProgram)]),
    registry: await registryAddress(genesis),
    mint,
  });
}
export async function registerBootstrapOperator(
  registry: Address,
  owner: Address,
  worker: Address,
  bps: number,
  endpoint: string,
) {
  rateFee(10000n, bps);
  return getRegisterBootstrapRelayerInstruction({
    operator: createNoopSigner(owner),
    registry,
    relayer: await operatorAddress(registry, owner),
    worker,
    feeBps: bps,
    endpoint,
  });
}
export async function stakeOperator(
  list: Directory,
  owner: Address,
  worker: Address,
  bps: number,
  endpoint: string,
  amount: bigint,
) {
  if (!list.mint || !list.tokenProgram)
    throw new Error('The HURRI mint is not configured for this network.');
  const registry = address(list.registry),
    mint = address(list.mint),
    tokenProgram = address(list.tokenProgram);
  const relayer = await operatorAddress(registry, owner);
  const [source, escrow] = await Promise.all([
    tokenAccount(mint, owner, tokenProgram),
    escrowAddress(relayer),
  ]);
  rateFee(10000n, bps);
  return getStakeRelayerInstruction({
    operator: createNoopSigner(owner),
    registry,
    mint,
    relayer,
    source,
    escrow,
    tokenProgram,
    worker,
    feeBps: bps,
    endpoint,
    amount,
  });
}
export async function unstakeOperator(list: Directory, owner: Address, amount: bigint) {
  if (!list.mint || !list.tokenProgram) throw new Error('The HURRI mint is not configured.');
  const registry = address(list.registry),
    mint = address(list.mint),
    tokenProgram = address(list.tokenProgram);
  const relayer = await operatorAddress(registry, owner);
  const [destination, escrow] = await Promise.all([
    tokenAccount(mint, owner, tokenProgram),
    escrowAddress(relayer),
  ]);
  return getUnstakeRelayerInstruction({
    operator: createNoopSigner(owner),
    registry,
    mint,
    relayer,
    escrow,
    destination,
    tokenProgram,
    amount,
  });
}
export async function updateOperator(
  registry: Address,
  owner: Address,
  worker: Address,
  bps: number,
  endpoint: string,
) {
  rateFee(10000n, bps);
  return getUpdateRelayerInstruction({
    operator: createNoopSigner(owner),
    relayer: await operatorAddress(registry, owner),
    worker,
    feeBps: bps,
    endpoint,
  });
}
export function heartbeat(
  registry: Address,
  record: Address,
  worker: Address,
  observedSlot: bigint,
) {
  return getHeartbeatInstruction({
    registry,
    relayer: record,
    worker: createNoopSigner(worker),
    observedSlot,
  });
}
