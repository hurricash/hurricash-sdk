import { signatureFeeLamports } from './policy.ts';
import { classicMainnetGenesis, classicProgram, type ClassicPin } from './chain.ts';
import { bytesToHex, pool, type PoolId } from '@hurricash/sdk';
import { quoteFromDirectory, type createPoolRpc } from '@hurricash/sdk/rpc';
import { rateFee, validStakePolicy, type Directory, type Operator, type Quote } from '@hurricash/sdk/relayers';
import { address, getPublicKeyFromAddress, signature, signatureBytes, verifySignature } from '@solana/kit';

export class RelayerHealthError extends Error {}

type Identity = Pick<Quote, 'genesis' | 'worker' | 'endpoint' | 'relayer'>;

export function workerUrl(quote: Pick<Quote, 'endpoint'>, path: '/health' | '/v2/withdrawals') {
  const url = new URL(quote.endpoint);
  if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password)
    throw Error('Invalid registered relayer endpoint.');
  url.pathname = url.pathname.replace(/\/$/, '') + path;
  return url;
}

function retryDelay(value: string | null, fallback: number) {
  if (!value) return fallback;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? fallback : Math.max(fallback, ms);
}

function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

// The response may come from an operator chosen by the user.
async function workerJson(reply: Response) {
  const reader = reply.body?.getReader();
  if (!reader) throw Error();
  const bytes = new Uint8Array(8192);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > bytes.length - size) {
        void reader.cancel().catch(() => {});
        throw Error();
      }
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
}

// Only the public GET can be retried. No note, recipient or proof is sent here.
async function readHealth(url: URL, signal: AbortSignal) {
  const deadline = AbortSignal.timeout(12_000);
  const active = AbortSignal.any([deadline, signal]);
  for (let attempt = 0; ; attempt++) {
    active.throwIfAborted();
    let reply: Response | undefined;
    try {
      reply = await fetch(url, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.any([active, AbortSignal.timeout(4_000)]),
      });
      if (reply.ok) return await workerJson(reply);
      await reply.body?.cancel();
    } catch {
      active.throwIfAborted();
      if (reply?.ok) throw new RelayerHealthError('The relayer returned an invalid health response.');
    }
    const status = reply?.status;
    const transient = !status || status === 408 || status === 425 || status === 429 || status >= 500;
    const delay = retryDelay(reply?.headers.get('Retry-After') ?? null, 600 * 2 ** attempt);
    if (!transient || attempt >= 2 || delay > 4_000) {
      throw new RelayerHealthError(status
        ? `Relayer check failed (HTTP ${status}).`
        : 'Could not reach the relayer. Check your connection.');
    }
    await pause(delay, active);
  }
}

export async function checkClassicWorker(
  quote: Identity, pin: ClassicPin, signal: AbortSignal, signed: boolean | 'if-supported' = false,
) {
  const url = workerUrl(quote, '/health');
  const nonce = signed ? bytesToHex(crypto.getRandomValues(new Uint8Array(16))) : null;
  if (nonce) url.searchParams.set('challenge', nonce);
  const row = await readHealth(url, signal).catch((error) => {
    signal.throwIfAborted();
    if (error instanceof RelayerHealthError) throw error;
    throw new RelayerHealthError('The relayer check timed out.');
  });
  signal.throwIfAborted();
  if (
    quote.genesis !== pin.genesis ||
    row?.genesis !== pin.genesis ||
    row.record !== quote.relayer ||
    row.worker !== quote.worker ||
    row.classic?.program !== classicProgram ||
    row.classic?.sha256 !== pin.sha256 ||
    row.classic?.slot !== pin.slot ||
    row.classic?.authority !== pin.authority ||
    row.classic?.registry?.slot !== pin.registry.slot ||
    row.classic?.registry?.sha256 !== pin.registry.sha256 ||
    row.classic?.registry?.authority !== pin.registry.authority
  ) throw new RelayerHealthError('The relayer does not match the selected network or release.');
  if (row.available !== true) throw new RelayerHealthError('The relayer is not accepting withdrawals right now.');
  if (nonce && (signed === true || row.liveness === 'on-demand')) {
    try {
      if (row.challenge !== nonce || row.liveness !== 'on-demand' ||
          typeof row.availabilitySignature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(row.availabilitySignature))
        throw Error();
      const key = await getPublicKeyFromAddress(address(quote.worker));
      const signature = signatureBytes(Uint8Array.from(atob(row.availabilitySignature), c => c.charCodeAt(0)));
      const message = ['HURRI/availability/2', pin.genesis, quote.relayer, quote.worker, nonce, 'on-demand', '1'].join('/');
      if (!(await verifySignature(key, signature, new TextEncoder().encode(message)))) throw Error();
    } catch {
      throw new RelayerHealthError('The worker could not confirm its availability.');
    }
    signal.throwIfAborted();
  }
}

// A signature can replace only a stale timestamp during discovery. The RPC
// directory has already checked the registry, owner, stake, rate and reserve.
export function mayCheckWorker(list: Directory, op: Operator) {
  if (list.stakingMode === 'required' && (list.decimals === null || !list.mint || !list.tokenProgram ||
      !validStakePolicy(list) || BigInt(op.stakedUnits) < BigInt(list.requiredStakeBaseUnits))) return false;
  if (list.stakingMode === 'bootstrap' && op.operator !== list.bootstrapOperator) return false;
  if (list.stakingMode === 'uninitialized') return false;
  if (list.genesis !== classicMainnetGenesis) return false;
  return (op.eligible || op.status === 'Offline' || op.status === 'Check on selection') && list.reserveLamports !== null &&
    BigInt(op.operatingLamports) >= BigInt(list.reserveLamports) + signatureFeeLamports;
}

export function identity(op: Operator, pin: ClassicPin): Identity {
  return { genesis: pin.genesis, worker: op.worker, relayer: op.address, endpoint: op.endpoint };
}

export async function checkedClassicQuote(
  node: Pick<ReturnType<typeof createPoolRpc>, 'directory'>, id: PoolId, selected: string,
  pin: ClassicPin, signal: AbortSignal,
) {
  signal.throwIfAborted();
  const list = await node.directory(address(selected));
  signal.throwIfAborted();
  const op = list.operators.find((candidate) => candidate.address === selected);
  if (list.genesis !== pin.genesis || !op || !mayCheckWorker(list, op))
    throw new RelayerHealthError('This relayer is unavailable.');
  await checkClassicWorker(identity(op, pin), pin, signal, true);
  return quoteFromDirectory({ ...list, operators: [{ ...op, eligible: true }] }, id, selected);
}

export function assertReviewedQuote(reviewed: Quote | null, current: Quote) {
  if (!reviewed || reviewed.genesis !== current.genesis || reviewed.registry !== current.registry ||
      reviewed.relayer !== current.relayer || reviewed.worker !== current.worker ||
      reviewed.endpoint !== current.endpoint || reviewed.feeBps !== current.feeBps ||
      reviewed.denominationLamports !== current.denominationLamports ||
      reviewed.feeLamports !== current.feeLamports || reviewed.recipientLamports !== current.recipientLamports)
    throw Error('The quote changed. Review the fee and try again.');
}

type PublicPayout = {
  pool: PoolId;
  recipient: string;
  feeRecipient: string;
  feeLamports: string;
  expirySlot: number;
  root: Uint8Array;
  nullifier: Uint8Array;
  proof: Uint8Array;
};

// A POST may have reached the worker even if its response is lost. Reconcile
// the nullifier on chain before retrying. Never pass caller-owned fields through.
export async function submitClassicPayout(quote: Quote, payout: PublicPayout) {
  const amount = pool(payout.pool).lamports;
  const fee = rateFee(amount, quote.feeBps);
  if (quote.genesis !== classicMainnetGenesis || quote.denominationLamports !== String(amount) ||
      quote.feeLamports !== String(fee) || quote.recipientLamports !== String(amount - fee) ||
      payout.feeRecipient !== quote.worker || payout.feeLamports !== quote.feeLamports ||
      !Number.isSafeInteger(payout.expirySlot) || payout.expirySlot < 1 ||
      payout.root.length !== 32 || payout.nullifier.length !== 32 || payout.proof.length !== 256)
    throw Error('The withdrawal does not match the reviewed quote.');
  const url = workerUrl(quote, '/v2/withdrawals');
  const nullifier = bytesToHex(payout.nullifier);
  const body = JSON.stringify({
    pool: payout.pool,
    recipient: address(payout.recipient),
    feeRecipient: address(payout.feeRecipient),
    feeLamports: payout.feeLamports,
    expirySlot: payout.expirySlot,
    root: bytesToHex(payout.root),
    nullifier,
    proof: bytesToHex(payout.proof),
  });
  try {
    const reply = await fetch(url, {
      method: 'POST', body, headers: { 'content-type': 'application/json' },
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
      signal: AbortSignal.timeout(45000),
    });
    if (!reply.ok) {
      await reply.body?.cancel();
      throw Error();
    }
    const row = await workerJson(reply);
    if (reply.status === 200 && row?.state === 'finalized') return null;
    if (reply.status !== 202 || !['submitted', 'submission_unknown'].includes(row?.state) ||
        !Number.isSafeInteger(row.lastValidBlockHeight) || row.lastValidBlockHeight < 1 ||
        typeof row.signature !== 'string') throw Error();
    return signature(row.signature);
  } catch {
    throw Error('Submission unconfirmed. Check the public nullifier before retrying: ' + nullifier);
  }
}
