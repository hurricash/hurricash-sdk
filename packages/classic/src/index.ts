import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { Identity } from '@semaphore-protocol/identity';
import { poseidon2 } from 'poseidon-lite/poseidon2';
import { fixed, join, pool, publicKey, u64 } from '@hurricash/sdk';
import { classicContext, type ClassicContext } from './chain.ts';

export type { ClassicContext };
export type ClassicTerms = { recipient: string; feeRecipient: string; feeLamports: bigint; expirySlot: bigint };
export const classicDepth = 16;
export const scalarModulus = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const prefix = 'hurricash-sol-v2-';
const encoder = new TextEncoder();

export function fieldBytes(n: bigint): Uint8Array<ArrayBuffer> {
  if (n < 0n || n >= scalarModulus) throw Error('Invalid BN254 scalar.');
  return hexToBytes(n.toString(16).padStart(64, '0'));
}

export function readField(bytes: Uint8Array): bigint {
  const n = BigInt('0x' + bytesToHex(fixed(bytes, 32)));
  if (n >= scalarModulus) throw Error('Noncanonical BN254 scalar.');
  return n;
}

function contextBytes(ctx: ClassicContext) {
  return join(publicKey(ctx.genesis), publicKey(ctx.program), publicKey(ctx.pool), u64(ctx.amount));
}

function digest(domain: string, ctx: ClassicContext, ...payload: Uint8Array[]) {
  return sha256(join(encoder.encode(domain), contextBytes(ctx), ...payload));
}

export function withdrawalFields(ctx: ClassicContext, terms: ClassicTerms) {
  if (terms.feeLamports < 0n || terms.feeLamports >= ctx.amount || terms.expirySlot <= 0n)
    throw Error('Invalid Classic payout fee or expiry.');
  const scope = digest('HURRICASH/CLASSIC/SCOPE/V2', ctx);
  const message = digest('HURRICASH/CLASSIC/WITHDRAW/V2', ctx, publicKey(terms.recipient),
    publicKey(terms.feeRecipient), u64(terms.feeLamports), u64(terms.expirySlot));
  return {
    scope: BigInt('0x' + bytesToHex(scope.subarray(0, 31))),
    message: BigInt('0x' + bytesToHex(message.subarray(0, 31))),
  };
}

export function noteIdentity(ctx: ClassicContext, secret: Uint8Array) {
  const privateKey = digest('HURRICASH/CLASSIC/NOTE/V2', ctx, fixed(secret, 32));
  try {
    const { commitment, secretScalar } = new Identity(privateKey);
    return { commitment, secretScalar };
  } finally {
    privateKey.fill(0);
  }
}

function encodeNote(ctx: ClassicContext, secret: Uint8Array) {
  const check = digest('HURRICASH/CLASSIC/BACKUP/V2', ctx, fixed(secret, 32));
  return prefix + [ctx.genesis, ctx.id, bytesToHex(secret), bytesToHex(check.subarray(0, 8))].join('-');
}

export async function makeClassicNote(ctx: ClassicContext) {
  const canonical = await classicContext(ctx.genesis, ctx.id);
  if (ctx.program !== canonical.program || ctx.amount !== canonical.amount || ctx.pool !== canonical.pool)
    throw Error('Invalid Classic note context.');
  const secret = crypto.getRandomValues(new Uint8Array(32));
  try {
    return { text: encodeNote(ctx, secret), commitment: fieldBytes(noteIdentity(ctx, secret).commitment) };
  } finally {
    secret.fill(0);
  }
}

export async function openClassicNote(text: string) {
  if (typeof text !== 'string' || text.length > 192 || !text.startsWith(prefix))
    throw Error('Expected a Classic v2 withdrawal note.');
  const fields = text.slice(prefix.length).split('-');
  if (fields.length !== 4 || !/^[0-9a-f]{64}$/.test(fields[2]) || !/^[0-9a-f]{16}$/.test(fields[3]))
    throw Error('Invalid Classic note encoding.');
  const context = await classicContext(fields[0], pool(fields[1]).id);
  const secret = hexToBytes(fields[2]);
  try {
    if (encodeNote(context, secret) !== text) throw Error('Classic note checksum mismatch.');
    return { context, secret, commitment: fieldBytes(noteIdentity(context, secret).commitment) };
  } catch (error) {
    secret.fill(0);
    throw error;
  }
}

/** Rebuild the fixed-height on-chain tree. Missing right branches use their level's empty root. */
export function classicMerklePath(leaves: readonly Uint8Array[], commitment: Uint8Array) {
  if (leaves.length > 2 ** classicDepth) throw Error('Classic tree capacity exceeded.');
  let level = leaves.map(readField);
  const target = readField(commitment);
  const index = level.indexOf(target);
  if (index < 0 || target === 0n || level.indexOf(target, index + 1) !== -1)
    throw Error('Expected one deposit for this note in the Classic pool.');
  let position = index;
  let empty = 0n;
  const siblings: bigint[] = [];
  for (let height = 0; height < classicDepth; height++) {
    siblings.push(level[position ^ 1] ?? empty);
    const next: bigint[] = [];
    for (let i = 0; i < level.length; i += 2)
      next.push(poseidon2([level[i], level[i + 1] ?? empty]));
    level = next;
    position = Math.floor(position / 2);
    empty = poseidon2([empty, empty]);
  }
  return { index, siblings, root: level[0] };
}
