import { classicDevnetGenesis, classicMainnetGenesis, classicProgram, type ClassicPin } from './chain.ts';
import { bytesToHex, type PoolId } from '@hurricash/sdk';
import { quoteFromDirectory, type createPoolRpc } from '@hurricash/sdk/rpc';
import type { Directory, Operator, Quote } from '@hurricash/sdk/relayers';
import { address, getPublicKeyFromAddress, signatureBytes, verifySignature } from '@solana/kit';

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
async function healthJson(reply: Response) {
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
      if (reply.ok) return await healthJson(reply);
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
      BigInt(op.stakedUnits) < 2000n * 10n ** BigInt(list.decimals))) return false;
  if (list.stakingMode === 'bootstrap' && op.operator !== list.bootstrapOperator) return false;
  if (list.stakingMode === 'uninitialized') return false;
  if (list.genesis === classicDevnetGenesis) return op.eligible;
  return (op.eligible || op.status === 'Offline' || op.status === 'Check on selection') && list.reserveLamports !== null &&
    BigInt(op.operatingLamports) >= BigInt(list.reserveLamports) + 5000n;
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
  const requireSignature = !op.eligible || pin.genesis === classicMainnetGenesis;
  await checkClassicWorker(identity(op, pin), pin, signal, requireSignature ? true : 'if-supported');
  return quoteFromDirectory({ ...list, operators: [{ ...op, eligible: true }] }, id, selected);
}
