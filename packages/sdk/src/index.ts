// Fixed-width bytes shared with the Rust verifier. Monetary values stay in lamports.
import { sha3_384 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';

export { bytesToHex, hexToBytes };
export const DEPTH = 20;
export const POOLS = [
  { id: '0.01', lamports: 10_000_000n, test: true },
  { id: '0.1', lamports: 100_000_000n, test: false },
  { id: '1', lamports: 1_000_000_000n, test: false },
  { id: '10', lamports: 10_000_000_000n, test: false },
  { id: '25', lamports: 25_000_000_000n, test: false },
  { id: '50', lamports: 50_000_000_000n, test: false },
  { id: '100', lamports: 100_000_000_000n, test: false },
] as const;
export type PoolId = (typeof POOLS)[number]['id'];
export const pool = (id: string) => {
  const match = POOLS.find((p) => p.id === id);
  if (!match) throw new Error('Unknown pool.');
  return match;
};
export function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
export function u64(value: bigint) {
  if (value < 0n || value > 0xffffffffffffffffn)
    throw new RangeError('The value is outside the u64 range.');
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}
export function digest(tag: number, ...parts: Uint8Array[]) {
  return sha3_384(join(...parts, Uint8Array.of(tag & 255, tag >> 8)));
}
export function fixed(bytes: Uint8Array, size: number) {
  if (bytes.length !== size) throw new Error('Unexpected data length.');
  return bytes;
}
export function publicKey(value: string) {
  try {
    return Uint8Array.from(getAddressEncoder().encode(address(value)));
  } catch {
    throw new Error('Enter a valid Base58 Solana address.');
  }
}
export function poolContext(
  genesis: Uint8Array,
  program: Uint8Array,
  pda: Uint8Array,
  nominal: bigint,
) {
  return digest(
    7,
    Uint8Array.of(1, 0),
    fixed(genesis, 32),
    fixed(program, 32),
    fixed(pda, 32),
    u64(nominal),
  );
}
// Separate local namespace. These addresses identify browser simulations only.
const localProgram = address('2UgS88rn7VfvVbnLz3HcF5Bkg8VVr7fJcMhENUZrRSws');
const utf8 = new TextEncoder();
const localGenesis = digest(9, utf8.encode('hurricash/browser-lab/v1')).slice(0, 32);
export async function localContext(id: PoolId) {
  const nominal = pool(id).lamports;
  const [pda] = await getProgramDerivedAddress({
    programAddress: localProgram,
    seeds: [utf8.encode('pool'), u64(nominal)],
  });
  return poolContext(localGenesis, publicKey(localProgram), publicKey(pda), nominal);
}
export function noteIdentifiers(note: Uint8Array, ctx: Uint8Array) {
  const key = digest(1, fixed(note, 64));
  return { commitment: digest(4, key, fixed(ctx, 48)), nullifier: digest(2, key, ctx) };
}
export const parent = (left: Uint8Array, right: Uint8Array) =>
  digest(5, fixed(left, 48), fixed(right, 48));
export const empty: Uint8Array[] = [digest(6)];
for (let level = 0; level < DEPTH; level++) empty.push(parent(empty[level], empty[level]));
export function recoverRoot(leaf: Uint8Array, index: number, path: Uint8Array[]) {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** DEPTH || path.length !== DEPTH)
    throw new Error('Invalid Merkle path.');
  let current = fixed(leaf, 48);
  for (const [level, sibling] of path.entries())
    current = (index >>> level) & 1 ? parent(sibling, current) : parent(current, sibling);
  return current;
}
export function payoutBytes(
  recipient: Uint8Array,
  feeRecipient: Uint8Array,
  fee: bigint,
  expiry: bigint,
) {
  return join(fixed(recipient, 32), fixed(feeRecipient, 32), u64(fee), u64(expiry));
}
export function intent(
  ctx: Uint8Array,
  root: Uint8Array,
  nullifier: Uint8Array,
  payout: Uint8Array,
) {
  return digest(8, fixed(ctx, 48), fixed(root, 48), fixed(nullifier, 48), fixed(payout, 80));
}

// The benchmark ELF uses a 256 KiB heap. Prepend both instructions to each measurement.
function computeBudget(tag: number, value: number) {
  const data = new Uint8Array(5);
  data[0] = tag;
  new DataView(data.buffer).setUint32(1, value, true);
  return { programAddress: address('ComputeBudget111111111111111111111111111111'), data } as const;
}
export function getComputeUnitLimit(units: number) {
  if (!Number.isInteger(units) || units < 1 || units > 1_400_000)
    throw new RangeError('Invalid compute unit limit.');
  return computeBudget(2, units);
}
export function getProbeBudgetInstructions() {
  return [computeBudget(1, 256 * 1024), getComputeUnitLimit(1_400_000)] as const;
}
