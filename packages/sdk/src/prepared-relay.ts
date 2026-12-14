import {
  address,
  blockhash,
  getBase58Decoder,
  getBase58Encoder,
  getBase64Decoder,
  getBase64Encoder,
  signature,
  type Address,
  type TransactionMessageBytesBase64,
} from '@solana/kit';
import { hexToBytes, intent, payoutBytes, publicKey, type PoolId } from './index.ts';
import {
  chainPool,
  entryAddress,
  poolProgram,
  uploadAddress,
  walletTransaction,
  withdrawalInstruction,
  type ChainConfig,
} from './chain.ts';
import {
  getHurricashPoolEntryDecoder,
  getHurricashPoolEntrySize,
  HURRICASH_POOL_ENTRY_DISCRIMINATOR,
} from './generated-pool/accounts/hurricashPoolEntry.ts';
import { SETTLED_SPEND_BYTES } from './settlement.ts';
import { preparedWithdrawalStatement, stageAccountBytes } from './staged.ts';
import type { createPoolRpc } from './rpc.ts';
import type { Quote } from './relayers.ts';

type RentTicket = {
  state: 'awaiting_rent_signature';
  ticket: string;
  blockhash: string;
  lastValidBlockHeight: number;
  checkpointCommitment: string;
  receiptRentLamports: string;
  networkFeeLamports: string;
};
type Payout = {
  node: ReturnType<typeof createPoolRpc>;
  head: ChainConfig;
  id: PoolId;
  recipient: Address;
  buffer: Address;
  session: Address;
  expiry: number;
  statement: Uint8Array;
  terms: Quote;
  payer: Address;
  cap: bigint;
};
const timeout = () => ({ abortSignal: AbortSignal.timeout(15000) });
function equal(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function readRentTicket(value: unknown): RentTicket {
  const t = value as Partial<RentTicket> | null;
  if (
    !t ||
    t.state !== 'awaiting_rent_signature' ||
    typeof t.ticket !== 'string' ||
    !t.ticket.length ||
    t.ticket.length > 4096 ||
    typeof t.blockhash !== 'string' ||
    typeof t.lastValidBlockHeight !== 'number' ||
    !Number.isSafeInteger(t.lastValidBlockHeight) ||
    t.lastValidBlockHeight <= 0 ||
    typeof t.checkpointCommitment !== 'string' ||
    !/^[a-f0-9]{96}$/.test(t.checkpointCommitment) ||
    typeof t.receiptRentLamports !== 'string' ||
    !/^[1-9]\d{0,19}$/.test(t.receiptRentLamports) ||
    typeof t.networkFeeLamports !== 'string' ||
    !/^[1-9]\d{0,19}$/.test(t.networkFeeLamports)
  )
    throw new Error('Invalid receipt rent offer from the selected worker.');
  blockhash(t.blockhash);
  return t as RentTicket;
}

export async function buildReceiptRentTransaction(p: Payout & { ticket: RentTicket }) {
  const { node, head, id, recipient, buffer, session, expiry, statement, terms, payer, ticket } = p;
  const worker = address(terms.worker),
    commitment = hexToBytes(ticket.checkpointCommitment);
  if (
    payer === worker ||
    terms.genesis !== head.genesis ||
    head.slot > expiry ||
    statement.length !== 240 ||
    p.cap <= 0n
  )
    throw Error('Choose a distinct rent payer and a valid prepared withdrawal.');
  const ctx = await chainPool(head.genesis, id);
  const root = statement.subarray(192, 240),
    nullifier = statement.subarray(96, 144);
  const bound = intent(
    ctx.context,
    root,
    nullifier,
    payoutBytes(publicKey(recipient), publicKey(worker), BigInt(terms.feeLamports), BigInt(expiry)),
  );
  if (!equal(ctx.context, statement.subarray(0, 48)) || !equal(bound, statement.subarray(48, 96)))
    throw Error('The proof does not authorize these pool, recipient, fee and expiry terms.');

  const finalized = { commitment: 'finalized', minContextSlot: BigInt(head.slot) } as const;
  const keys = [await entryAddress(ctx.key, commitment), await uploadAddress(buffer), buffer, session];
  const [snapshot, pools, current, rent, balance, height] = await Promise.all([
    node.rpc
      .getMultipleAccounts(keys, {
        ...finalized,
        encoding: 'base64',
        dataSlice: { offset: 0, length: stageAccountBytes.session },
      })
      .send(timeout()),
    node.pools(),
    node.quote(id, terms.relayer),
    node.rpc
      .getMinimumBalanceForRentExemption(BigInt(SETTLED_SPEND_BYTES), { commitment: 'finalized' })
      .send(timeout()),
    node.rpc.getBalance(payer, finalized).send(timeout()),
    node.rpc.getBlockHeight(finalized).send(timeout()),
  ]);
  if (
    current.worker !== worker ||
    current.endpoint !== terms.endpoint ||
    current.registry !== terms.registry ||
    current.feeLamports !== terms.feeLamports ||
    current.relayer !== terms.relayer
  )
    throw Error('The registered relayer terms have changed.');
  if (
    snapshot.context.slot < BigInt(head.slot) ||
    snapshot.context.slot > BigInt(expiry) ||
    snapshot.value.length !== 4
  )
    throw Error('The finalized proof snapshot is stale or incomplete.');
  const [entry, uploadRecord, payload, verifier] = snapshot.value.map(
    (row) =>
      row && {
        owner: row.owner,
        executable: row.executable,
        space: Number(row.space),
        data: Uint8Array.from(getBase64Encoder().encode(row.data[0])),
      },
  );
  if (
    !entry ||
    entry.owner !== poolProgram ||
    entry.executable ||
    entry.space !== getHurricashPoolEntrySize() ||
    entry.data.length !== entry.space
  )
    throw Error('Unknown withdrawal checkpoint.');
  const accepted = await preparedWithdrawalStatement(buffer, session, {
    upload: uploadRecord,
    buffer: payload,
    session: verifier,
  });
  if (!equal(accepted, statement)) throw Error('The accepted session belongs to a different withdrawal.');
  const state = getHurricashPoolEntryDecoder().decode(entry.data),
    pool = pools.pools.find((row) => row.id === id);
  if (
    !equal(state.discriminator, HURRICASH_POOL_ENTRY_DISCRIMINATOR) ||
    !pool?.count ||
    state.index >= pool.count ||
    pool.count - state.index > 64 ||
    state.pool !== ctx.key ||
    !equal(commitment, state.commitment) ||
    !equal(root, state.root)
  )
    throw Error('The receipt offer does not match an active withdrawal checkpoint.');
  if (
    height >= BigInt(ticket.lastValidBlockHeight) ||
    rent !== BigInt(ticket.receiptRentLamports) ||
    rent > p.cap ||
    balance.value < rent
  )
    throw Error('The receipt rent offer exceeds the cap, wallet balance or validity window.');

  const ix = await withdrawalInstruction({
    genesis: head.genesis,
    id,
    payer,
    checkpointCommitment: commitment,
    nullifier,
    buffer,
    publicInputs: session,
    recipient,
    feeRecipient: worker,
    registry: address(terms.registry),
    relayer: address(terms.relayer),
    fee: BigInt(terms.feeLamports),
    expiry: BigInt(expiry),
  });
  const cfg = { ...head, blockhash: ticket.blockhash, lastValidBlockHeight: ticket.lastValidBlockHeight };
  const wire = walletTransaction(cfg, worker, [ix]);
  const message = wire.subarray(129); // The legacy transaction has two 64-byte signature slots.
  if (
    wire[0] !== 2 ||
    message[0] !== 2 ||
    !equal(message.subarray(4, 36), publicKey(worker)) ||
    !equal(message.subarray(36, 68), publicKey(payer))
  )
    throw Error('Unexpected transaction signers.');
  const fee = await node.rpc
    .getFeeForMessage(getBase64Decoder().decode(message) as TransactionMessageBytesBase64, finalized)
    .send(timeout());
  if (fee.value === null || fee.value !== BigInt(ticket.networkFeeLamports))
    throw Error('The blockhash expired or the network fee differs from the worker offer.');
  return { wire, message };
}

async function post(url: URL, statement: Uint8Array<ArrayBuffer>) {
  const res = await fetch(url, {
    method: 'POST',
    body: statement,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    headers: { 'content-type': 'application/octet-stream' },
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok || !res.body || !res.headers.get('content-type')?.includes('application/json'))
    throw Error('The selected relayer rejected this receipt rent request (HTTP ' + res.status + ').');
  const reader = res.body.getReader(),
    decoder = new TextDecoder();
  let bytes = 0,
    text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 16384) throw Error('The worker response exceeds the receipt size limit.');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel();
  }
}
async function verifies(signer: string, sig: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey('raw', publicKey(signer), 'Ed25519', false, ['verify']);
  return crypto.subtle.verify('Ed25519', key, sig, message);
}

export async function submitWithReceiptRent(
  p: Payout & { sign(wire: Uint8Array<ArrayBuffer>): Promise<Uint8Array> },
) {
  const target = new URL(p.terms.endpoint);
  if (target.protocol !== 'https:' || target.username || target.password || target.hash || target.search)
    throw Error('Invalid registered relayer endpoint.');
  if (p.statement.length !== 240 || p.payer === p.terms.worker || p.cap <= 0n)
    throw Error('Invalid receipt rent request.');
  target.pathname = target.pathname.replace(/\/$/, '') + '/v1/withdrawals';
  target.search = new URLSearchParams({
    pool: p.id,
    recipient: p.recipient,
    expiry: String(p.expiry),
    buffer: p.buffer,
    session: p.session,
    rentPayer: p.payer,
  }).toString();
  const statement = Uint8Array.from(p.statement);
  const ticket = readRentTicket(await post(target, statement));
  const { wire, message } = await buildReceiptRentTransaction({ ...p, statement, ticket });
  const signed = await p.sign(wire.slice());
  if (
    signed.length !== wire.length ||
    signed[0] !== 2 ||
    !signed.subarray(1, 65).every((b) => b === 0) ||
    !equal(signed.subarray(129), message)
  )
    throw Error('The rent wallet changed the prepared transaction.');
  const rentSig = Uint8Array.from(signed.subarray(65, 129));
  if (!(await verifies(p.payer, rentSig, message))) throw Error('Invalid receipt payer signature.');
  target.searchParams.set('ticket', ticket.ticket);
  target.searchParams.set('rentSignature', getBase58Decoder().decode(rentSig));
  const ack = await post(target, statement);
  if (
    !ack ||
    !['submitted', 'submission_unknown'].includes(ack.state) ||
    typeof ack.signature !== 'string' ||
    ack.lastValidBlockHeight !== ticket.lastValidBlockHeight ||
    !(await verifies(
      p.terms.worker,
      Uint8Array.from(getBase58Encoder().encode(signature(ack.signature))),
      message,
    ))
  )
    throw Error(
      'The worker acknowledgement does not match the co-signed payout. Check the finalized receipt.',
    );
  return {
    state: ack.state as 'submitted' | 'submission_unknown',
    signature: signature(ack.signature),
    lastValidBlockHeight: ticket.lastValidBlockHeight,
  };
}
