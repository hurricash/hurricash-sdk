import {
  address,
  getBase64Decoder,
  getTransactionDecoder,
  isOffCurveAddress,
  type TransactionMessageBytesBase64,
} from '@solana/kit';
import {
  maxUploadBytes,
  chainPool,
  proofBytesPerBatch,
  sealProofUpload,
  walletTransaction,
} from './chain.ts';
import { devnetGenesis } from './devnet-admission.ts';
import {
  getHurricashPoolEntrySize,
  getHurricashPoolPageSize,
  getHurricashPoolUploadSize,
} from './generated-pool/index.ts';
import { createPoolRpc } from './rpc.ts';
import { SETTLED_SPEND_BYTES } from './settlement.ts';
import { stageAccountBytes } from './staged.ts';

export const stagedVerificationAllowance = 3600;
export type UploadTransport = 'legacy' | 'v1';
export function withdrawalWorkload(packetBytes: number, transport: UploadTransport = 'legacy') {
  if (!Number.isSafeInteger(packetBytes) || packetBytes <= 240 || packetBytes > maxUploadBytes)
    throw Error('Invalid proof length.');
  const uploads = Math.ceil(packetBytes / (transport === 'v1' ? proofBytesPerBatch : 900));
  const transactions = uploads + stagedVerificationAllowance + 12;
  return { transactions, signatures: transactions + 3, minimumSlots: transactions * 3 + 128 };
}

/** A finalized balance check for one independently paid withdrawal, using the legacy transport budget. */
export async function quoteIndependentDevnetWithdrawal(
  rpc: string | readonly string[],
  payer: string,
  referencePacketBytes: number,
  minContextSlot: number,
  depositAmountLamports = 0n,
) {
  const urls = typeof rpc === 'string' ? [rpc] : rpc;
  if (!urls.length || urls.some((url) => new URL(url).protocol !== 'https:'))
    throw Error('Select a Devnet HTTPS RPC.');
  if (
    !Number.isSafeInteger(minContextSlot) ||
    minContextSlot < 0 ||
    depositAmountLamports < 0n ||
    depositAmountLamports > 0xffffffffffffffffn
  )
    throw Error('Invalid finalized slot or deposit amount.');
  if (
    !Number.isSafeInteger(referencePacketBytes) ||
    referencePacketBytes <= 240 ||
    referencePacketBytes > maxUploadBytes
  )
    throw Error('Invalid reference proof length.');
  const signer = address(payer);
  if (isOffCurveAddress(signer)) throw Error('Choose a withdrawal payer with a signing key.');
  const packetBytes = Math.min(referencePacketBytes + 65536, maxUploadBytes);
  const node = createPoolRpc(urls, devnetGenesis);
  const cfg = await node.config();
  const floor = BigInt(Math.max(cfg.slot, minContextSlot));
  const finalized = { commitment: 'finalized', minContextSlot: floor } as const;
  const timeout = () => ({ abortSignal: AbortSignal.timeout(20000) });
  // A message quote does not sign or submit a transaction. The staged wallet
  // transaction builder sets the same fee policy used by the independent payer.
  const wire = walletTransaction(cfg, signer, [await sealProofUpload(signer, (await chainPool(devnetGenesis, '0.01')).vault)]);
  const { messageBytes } = getTransactionDecoder().decode(wire);
  const temporarySizes = [
    packetBytes + 8,
    getHurricashPoolUploadSize(),
    ...Object.entries(stageAccountBytes)
      .filter(([name]) => name !== 'sequence')
      .map(([, size]) => size),
  ];
  const sizeList = [...temporarySizes, SETTLED_SPEND_BYTES, stageAccountBytes.sequence];
  if (depositAmountLamports > 0n) sizeList.push(getHurricashPoolEntrySize(), getHurricashPoolPageSize());
  const reads = [...new Set(sizeList)].map(async (size) => {
    const value = await node.rpc
      .getMinimumBalanceForRentExemption(BigInt(size), { commitment: 'finalized' })
      .send(timeout());
    if (value <= 0n) throw Error('Invalid finalized account rent.');
    return [size, value] as const;
  });
  const [account, cost, rents] = await Promise.all([
    node.rpc
      .getAccountInfo(signer, { ...finalized, encoding: 'base64', dataSlice: { offset: 0, length: 0 } })
      .send(timeout()),
    node.rpc
      .getFeeForMessage(
        getBase64Decoder().decode(messageBytes) as TransactionMessageBytesBase64,
        finalized,
      )
      .send(timeout()),
    Promise.all(reads).then((rows) => new Map(rows)),
  ]);
  if (
    account.context.slot < floor ||
    cost.context.slot < floor ||
    cost.value === null ||
    cost.value <= 0n
  )
    throw Error('A fresh finalized payer and network fee quote is unavailable.');
  if (
    account.value &&
    (account.value.executable ||
      account.value.owner !== '11111111111111111111111111111111' ||
      account.value.space !== 0n)
  )
    throw Error('Choose a system wallet that can fund proof accounts.');
  const temporaryRent = temporarySizes.reduce((total, size) => total + rents.get(size)!, 0n);
  const permanentRent = rents.get(SETTLED_SPEND_BYTES)! + rents.get(stageAccountBytes.sequence)!;
  const fees = BigInt(withdrawalWorkload(packetBytes).signatures) * cost.value;
  const depositOutlay =
    depositAmountLamports > 0n
      ? depositAmountLamports +
        rents.get(getHurricashPoolEntrySize())! +
        rents.get(getHurricashPoolPageSize())! +
        2n * cost.value
      : 0n;
  const minimum = temporaryRent + permanentRent + fees + depositOutlay;
  const balance = account.value?.lamports ?? 0n;
  return {
    payer: signer,
    packetBytes,
    observedSlot: Number(account.context.slot),
    ready: balance >= minimum,
    balanceLamports: String(balance),
    temporaryRentLamports: String(temporaryRent),
    permanentRentLamports: String(permanentRent),
    networkFeeAllowanceLamports: String(fees),
    depositOutlayLamports: String(depositOutlay),
    minimumBalanceLamports: String(minimum),
  };
}
