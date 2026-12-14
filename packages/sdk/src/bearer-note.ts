import { sha3_384 } from '@noble/hashes/sha3.js';
import { getAddressDecoder } from '@solana/kit';
import { chainPool, poolProgram } from './chain.ts';
import {
  bytesToHex,
  fixed,
  hexToBytes,
  noteIdentifiers,
  pool,
  publicKey,
  u64,
  type PoolId,
} from './index.ts';

export const BEARER_NOTE_PREFIX = 'hurricash-sol-v1-';
export const DEPOSIT_INVOICE_PREFIX = 'hurricash-invoice-sol-v1-';
const noteDomain = new TextEncoder().encode(BEARER_NOTE_PREFIX);
const invoiceDomain = new TextEncoder().encode(DEPOSIT_INVOICE_PREFIX);
const programBytes = publicKey(poolProgram);

export type BearerNoteHeader = {
  genesis: string;
  program: typeof poolProgram;
  pool: PoolId;
  commitment: string;
};

function checksum(domain: Uint8Array, genesis: string, id: PoolId, payload: Uint8Array) {
  const genesisBytes = publicKey(genesis);
  if (getAddressDecoder().decode(genesisBytes) !== genesis)
    throw new Error('Invalid Solana genesis hash.');
  const digest = sha3_384
    .create()
    .update(domain)
    .update(programBytes)
    .update(genesisBytes)
    .update(u64(pool(id).lamports))
    .update(payload)
    .digest();
  return bytesToHex(digest.subarray(0, 8));
}

function canonicalHex(text: string, length: number) {
  return typeof text === 'string' && text.length === length && !/[^0-9a-f]/.test(text);
}

function readFields(text: string, prefix: string, hexLength: number) {
  const fields =
    typeof text === 'string' && text.length <= 256 && text.startsWith(prefix)
      ? text.slice(prefix.length).split('-')
      : [];
  if (fields.length !== 4 || !canonicalHex(fields[2], hexLength) || !canonicalHex(fields[3], 16))
    throw new Error(
      prefix === BEARER_NOTE_PREFIX
        ? 'Invalid Hurricash bearer note.'
        : 'Invalid Hurricash deposit invoice.',
    );
  const [genesis, denomination, hex, check] = fields;
  const { id } = pool(denomination);
  return { genesis, id, hex, check };
}

export function encodeDepositInvoice(
  header: Omit<BearerNoteHeader, 'program'> & { program: string },
) {
  const { genesis, program, pool: id, commitment } = header;
  if (program !== poolProgram || !canonicalHex(commitment, 96))
    throw new Error('Invalid Hurricash deposit invoice.');
  const check = checksum(invoiceDomain, genesis, id, hexToBytes(commitment));
  return `${DEPOSIT_INVOICE_PREFIX}${genesis}-${id}-${commitment}-${check}`;
}

export function readDepositInvoice(text: string): BearerNoteHeader {
  const { genesis, id, hex, check } = readFields(text, DEPOSIT_INVOICE_PREFIX, 96);
  if (checksum(invoiceDomain, genesis, id, hexToBytes(hex)) !== check)
    throw new Error('The deposit invoice checksum does not match.');
  return { genesis, program: poolProgram, pool: id, commitment: hex };
}

/** A bearer note is a spending credential. Keep the resulting string on the user's device. */
export function encodeBearerNote(genesis: string, id: PoolId, secret: Uint8Array): string {
  const check = checksum(noteDomain, genesis, id, fixed(secret, 64));
  return `${BEARER_NOTE_PREFIX}${genesis}-${id}-${bytesToHex(secret)}-${check}`;
}

/** The caller owns the returned secret bytes and should clear them after proving. */
export async function openBearerNote(text: string) {
  const { genesis, id, hex, check } = readFields(text, BEARER_NOTE_PREFIX, 128);
  const secret = hexToBytes(hex);
  try {
    if (checksum(noteDomain, genesis, id, secret) !== check)
      throw new Error('The bearer note checksum does not match.');
    const { context } = await chainPool(genesis, id);
    return {
      genesis,
      program: poolProgram,
      pool: id,
      secret,
      context,
      ...noteIdentifiers(secret, context),
    };
  } catch (error) {
    secret.fill(0);
    throw error;
  }
}

export async function readBearerNote(text: string): Promise<BearerNoteHeader> {
  const { genesis, pool, commitment, secret } = await openBearerNote(text);
  secret.fill(0);
  return { genesis, program: poolProgram, pool, commitment: bytesToHex(commitment) };
}

export async function makeBearerNote(
  genesis: string,
  id: PoolId,
): Promise<BearerNoteHeader & { text: string }> {
  const { context } = await chainPool(genesis, id);
  const secret = crypto.getRandomValues(new Uint8Array(64));
  try {
    const { commitment } = noteIdentifiers(secret, context);
    return {
      text: encodeBearerNote(genesis, id, secret),
      genesis,
      program: poolProgram,
      pool: id,
      commitment: bytesToHex(commitment),
    };
  } finally {
    secret.fill(0);
  }
}
