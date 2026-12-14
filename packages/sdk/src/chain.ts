import { getCreateAccountInstruction } from '@solana-program/system';
import {
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionMessageWithinSizeLimit,
  blockhash,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getTransactionMessageComputeUnitLimit,
  getProgramDerivedAddress,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageLoadedAccountsDataSizeLimit,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
} from '@solana/kit';
import {
  fixed,
  getComputeUnitLimit,
  getProbeBudgetInstructions,
  pool,
  poolContext,
  publicKey,
  u64,
  type PoolId,
} from './index.ts';
import {
  HURRICASH_POOL_PROGRAM_ADDRESS,
  DEPOSIT_DISCRIMINATOR,
  HEARTBEAT_DISCRIMINATOR,
  getDepositInstruction,
  getBeginUploadInstruction,
  getWriteChunkInstruction,
  getSealUploadInstruction,
  getCloseUploadInstruction,
  getInitializeInstruction,
  getWithdrawInstruction,
} from './generated-pool/index.ts';

export const poolProgram = HURRICASH_POOL_PROGRAM_ADDRESS;
const probe = address('2UgS88rn7VfvVbnLz3HcF5Bkg8VVr7fJcMhENUZrRSws');
const text = new TextEncoder();
const derive = async (label: string, ...parts: Uint8Array[]) =>
  (
    await getProgramDerivedAddress({
      programAddress: poolProgram,
      seeds: [text.encode(label), ...parts],
    })
  )[0];
export type ChainConfig = {
  genesis: string;
  chain: string;
  poolProgram: string;
  sponsor: string | null;
  directSubmission?: boolean;
  blockhash: string;
  slot: number;
  lastValidBlockHeight: number;
  privateSettlementEnabled: boolean;
  localDepositAccount?: string | null;
};
export async function chainPool(genesis: string, id: PoolId) {
  const chain = publicKey(genesis),
    amount = pool(id).lamports;
  const key = await derive('pool', chain, u64(amount));
  const vault = await derive('vault', publicKey(key));
  const context = poolContext(chain, publicKey(poolProgram), publicKey(key), amount);
  return { key, vault, context };
}
export function entryAddress(key: Address, hash: Uint8Array) {
  fixed(hash, 48);
  return derive('entry', publicKey(key), hash.subarray(0, 32), hash.subarray(32));
}
export function spentAddress(key: Address, hash: Uint8Array) {
  fixed(hash, 48);
  return derive('spent', publicKey(key), hash.subarray(0, 32), hash.subarray(32));
}
export function uploadAddress(buffer: Address) {
  return derive('upload', publicKey(buffer));
}
export function pageAddress(key: Address, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 20)
    throw new Error('Invalid leaf index.');
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, Math.floor(index / 32), true);
  return derive('page', publicKey(key), bytes);
}
export async function initializePool(genesis: string, id: PoolId, payer: Address) {
  const { key, vault } = await chainPool(genesis, id);
  return getInitializeInstruction({
    payer: createNoopSigner(payer),
    pool: key,
    vault,
    genesis: publicKey(genesis),
    amount: pool(id).lamports,
  });
}
export async function depositInstruction(
  genesis: string,
  id: PoolId,
  depositor: Address,
  commitment: Uint8Array,
  index: number,
) {
  const { key, vault } = await chainPool(genesis, id);
  const [entry, page] = await Promise.all([entryAddress(key, commitment), pageAddress(key, index)]);
  return getDepositInstruction({
    depositor: createNoopSigner(depositor),
    pool: key,
    vault,
    entry,
    page,
    commitment,
  });
}
export const maxUploadBytes = 4 * 1024 * 1024 + 240;
export async function beginProofUpload(
  authority: Address,
  buffer: Address,
  length: number,
  rentLamports: bigint,
) {
  if (!Number.isSafeInteger(length) || length <= 0 || length > maxUploadBytes || rentLamports <= 0n)
    throw new Error('Invalid proof buffer size or rent.');
  const payer = createNoopSigner(authority),
    account = createNoopSigner(buffer);
  return [
    getCreateAccountInstruction({
      payer,
      newAccount: account,
      space: BigInt(length + 8),
      lamports: rentLamports,
      programAddress: poolProgram,
    }),
    getBeginUploadInstruction({
      authority: payer,
      buffer: account,
      upload: await uploadAddress(buffer),
      length,
    }),
  ];
}
export async function writeProofChunk(
  authority: Address,
  buffer: Address,
  offset: number,
  chunk: Uint8Array,
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    chunk.length === 0 ||
    chunk.length > 900 ||
    offset + chunk.length > maxUploadBytes
  )
    throw new Error('Invalid proof chunk.');
  return getWriteChunkInstruction({
    authority: createNoopSigner(authority),
    buffer,
    upload: await uploadAddress(buffer),
    offset,
    chunk,
  });
}
// A single worker signature and five writes fit 3,739 data bytes in a v1 packet.
export const proofBytesPerBatch = 3739;

export async function proofUploadBatch(
  cfg: ChainConfig,
  authority: Address,
  buffer: Address,
  packet: Uint8Array,
  offset: number,
) {
  if (
    cfg.poolProgram !== poolProgram ||
    packet.length > maxUploadBytes ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= packet.length
  )
    throw new Error('Invalid proof batch or deployment.');
  const end = Math.min(offset + proofBytesPerBatch, packet.length);
  const writes = [];
  for (let cursor = offset; cursor < end; cursor += 900) {
    writes.push(
      writeProofChunk(
        authority,
        buffer,
        cursor,
        packet.subarray(cursor, Math.min(cursor + 900, end)),
      ),
    );
  }
  const instructions = await Promise.all(writes);
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(authority, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash(cfg.blockhash),
          lastValidBlockHeight: BigInt(cfg.lastValidBlockHeight),
        },
        m,
      ),
    (m) => setTransactionMessageComputeUnitLimit(150_000, m),
    (m) => setTransactionMessageLoadedAccountsDataSizeLimit(8 * 1024 * 1024, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  assertIsTransactionMessageWithinSizeLimit(message);
  return { transaction: compileTransaction(message), nextOffset: end };
}
export async function sealProofUpload(authority: Address, buffer: Address) {
  return getSealUploadInstruction({
    authority: createNoopSigner(authority),
    buffer,
    upload: await uploadAddress(buffer),
  });
}
export async function closeProofUpload(authority: Address, buffer: Address) {
  return getCloseUploadInstruction({
    authority: createNoopSigner(authority),
    buffer,
    upload: await uploadAddress(buffer),
  });
}
export async function withdrawalInstruction(args: {
  genesis: string;
  id: PoolId;
  payer: Address;
  checkpointCommitment: Uint8Array;
  nullifier: Uint8Array;
  buffer: Address;
  publicInputs?: Address;
  recipient: Address;
  feeRecipient: Address;
  registry?: Address;
  relayer?: Address;
  fee: bigint;
  expiry: bigint;
}) {
  const { key, vault } = await chainPool(args.genesis, args.id);
  if (args.fee < 0n || args.fee >= pool(args.id).lamports) throw new Error('Invalid relayer fee.');
  if (args.fee > 0n && (!args.registry || !args.relayer))
    throw new Error('Choose a registered relayer for a paid withdrawal.');
  const [rootRecord, spent, upload] = await Promise.all([
    entryAddress(key, args.checkpointCommitment),
    spentAddress(key, args.nullifier),
    uploadAddress(args.buffer),
  ]);
  return getWithdrawInstruction({
    payer: createNoopSigner(args.payer),
    pool: key,
    vault,
    rootRecord,
    spent,
    upload,
    buffer: args.buffer,
    publicInputs: args.publicInputs ?? args.buffer,
    recipient: args.recipient,
    feeRecipient: args.feeRecipient,
    registry: args.registry,
    relayer: args.relayer,
    verifier: probe,
    nullifier: args.nullifier,
    fee: args.fee,
    expiry: args.expiry,
  });
}
export function walletTransaction(
  cfg: ChainConfig,
  payer: Address,
  instructions: Instruction[],
  priorityFeeLamports = 0n,
): Uint8Array<ArrayBuffer> {
  if (cfg.poolProgram !== poolProgram)
    throw new Error('Gateway returned a different pool program.');
  const first = instructions[0];
  const isPoolInstruction = (ix: Instruction, discriminator: typeof DEPOSIT_DISCRIMINATOR) =>
    ix.programAddress === poolProgram && discriminator.every((value, i) => ix.data?.[i] === value);
  let budget: readonly Instruction[] = getProbeBudgetInstructions();
  if (instructions.length === 1 && isPoolInstruction(first, HEARTBEAT_DISCRIMINATOR))
    budget = [getComputeUnitLimit(30_000)];
  if (
    instructions.length &&
    instructions.every((ix) => isPoolInstruction(ix, DEPOSIT_DISCRIMINATOR))
  )
    budget = [getComputeUnitLimit(Math.min(1_400_000, 400_000 * instructions.length))];
  if (priorityFeeLamports < 0n) throw new RangeError('Invalid priority fee.');
  if (priorityFeeLamports > 0n) {
    const limits = appendTransactionMessageInstructions(budget, createTransactionMessage({ version: 'legacy' }));
    const units = getTransactionMessageComputeUnitLimit(limits);
    if (!units) throw Error('Missing compute unit limit.');
    // The runtime rounds the final lamport fee up. Round the unit price down to keep the cap.
    const price = priorityFeeLamports * 1_000_000n / BigInt(units);
    if (!price) throw new RangeError('Priority fee is below the minimum unit price.');
    budget = setTransactionMessageComputeUnitPrice(price, limits).instructions;
  }
  const msg = pipe(
    createTransactionMessage({ version: 'legacy' }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash(cfg.blockhash),
          lastValidBlockHeight: BigInt(cfg.lastValidBlockHeight),
        },
        m,
      ),
    (m) => appendTransactionMessageInstructions([...budget, ...instructions], m),
  );
  return Uint8Array.from(getTransactionEncoder().encode(compileTransaction(msg)));
}
