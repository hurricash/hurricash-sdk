import { bytesToHex } from '@hurricash/sdk';

// Wallet-signed Classic transactions have one signature. The worker prices its own packet.
export const signatureFeeLamports = 5_000n;
export const walletPriorityFeeLamports = 995_000n;
export const proofLifetimeSlots = 900;
export const minimumStakeTokens = 2_000n;

export function assertCurrentProof(
  roots: readonly Uint8Array[] | undefined,
  expected: Uint8Array,
  slot: number,
  expirySlot: bigint,
) {
  const digest = bytesToHex(expected);
  if (BigInt(slot) >= expirySlot || !roots?.some(root => bytesToHex(root) === digest))
    throw Error('The checkpoint expired. Generate a new proof.');
}
