import { getAddressDecoder, type Address, type ReadonlyUint8Array } from '@solana/kit';
import { bytesToHex, fixed } from './index.ts';
import {
  getHurricashPoolSpentDecoder,
  HURRICASH_POOL_SPENT_DISCRIMINATOR,
} from './generated-pool/accounts/hurricashPoolSpent.ts';

export const SETTLED_SPEND_BYTES = 233;

/** Decode the permanent nullifier account, including records created before receipt version 1. */
export function decodeSpentReceipt(
  bytes: ReadonlyUint8Array,
  expectedPool: Address,
  expectedNullifier: Uint8Array,
  expectedDenomination: bigint,
  observedSlot: bigint,
) {
  fixed(expectedNullifier, 48);
  if (bytes.length !== 88 && bytes.length !== SETTLED_SPEND_BYTES)
    throw new Error('Unsupported spent account layout.');
  const prefix = getHurricashPoolSpentDecoder().decode(bytes);
  if (
    !HURRICASH_POOL_SPENT_DISCRIMINATOR.every((v, i) => v === prefix.discriminator[i]) ||
    prefix.pool !== expectedPool ||
    !expectedNullifier.every((v, i) => v === prefix.nullifier[i])
  )
    throw new Error('Spent account does not match this withdrawal.');
  const identity = { pool: prefix.pool, nullifier: bytesToHex(expectedNullifier) };
  if (bytes.length === 88) return { kind: 'legacy-spend' as const, ...identity };
  if (bytes[88] !== 1) throw new Error('Unsupported payout receipt version.');
  const amounts = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const denomination = amounts.getBigUint64(201, true);
  const fee = amounts.getBigUint64(209, true);
  const expiry = amounts.getBigUint64(217, true);
  const settled = amounts.getBigUint64(225, true);
  if (
    denomination !== expectedDenomination ||
    fee >= denomination ||
    settled > expiry ||
    settled > observedSlot
  )
    throw new Error('Invalid finalized payout terms.');
  const address = getAddressDecoder();
  return {
    kind: 'payout' as const,
    ...identity,
    root: bytesToHex(Uint8Array.from(bytes.subarray(89, 137))),
    recipient: address.decode(bytes, 137),
    feeRecipient: address.decode(bytes, 169),
    denominationLamports: String(denomination),
    feeLamports: String(fee),
    expirySlot: String(expiry),
    settlementSlot: String(settled),
  };
}
