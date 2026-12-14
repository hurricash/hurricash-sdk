import {
  createSolanaRpcFromTransport,
  getBase58Encoder,
  getBase64Encoder,
  getTransactionDecoder,
  getSignatureFromTransaction,
} from '@solana/kit';
import { publicRpcRateLimit } from './rpc-endpoints.ts';
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from '@solana/rpc-spec-types';

type Transport = Parameters<typeof createSolanaRpcFromTransport>[0];
type Failure =
  | 'network'
  | 'http'
  | 'rpc'
  | 'genesis'
  | 'stale'
  | 'cooldown'
  | 'response'
  | 'submission_unknown'
  | 'unsupported';
export class RpcRouteError extends Error {
  constructor(
    readonly kind: Failure,
    readonly retryable: boolean,
    readonly code?: number,
    readonly retryAfterMs = 0,
    readonly signature?: string,
  ) {
    super(
      `RPC ${kind === 'unsupported' ? 'unsupported transaction version or transaction too large' : kind}${code === undefined ? '' : ' (' + code + ')'}${signature ? '. Transaction ' + signature : ''}`,
    );
    this.name = 'RpcRouteError';
  }
}

type Budget = { nextStart: number; cooldown: number };
const budgets = new Map<string, Budget>();
type Endpoint = {
  url: string;
  verifiedUntil: number;
  readDeferredByProbe: boolean;
  checking?: Promise<void>;
  quarantine: boolean;
  budget: Budget;
  spacing: number;
  cooldown: number;
  failures: number;
  unavailableMethods: Map<string, number>;
};
const readyAt = (e: Endpoint) => Math.max(e.cooldown, e.budget.cooldown, e.budget.nextStart);

type Message = { id: string | number; method: string; params: unknown[]; jsonrpc: '2.0' };
type Envelope = {
  id: unknown;
  jsonrpc: string;
  result?: unknown;
  error?: { code: number | bigint; message?: string };
};
const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
function slot(v: unknown) {
  const n = typeof v === 'bigint' || typeof v === 'number' ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}
const configIndex: Record<string, number> = {
  getAccountInfo: 1,
  getBalance: 1,
  getMultipleAccounts: 1,
  getProgramAccounts: 1,
  getTokenAccountsByOwner: 2,
  getTokenAccountsByDelegate: 2,
  getSignaturesForAddress: 1,
  getBlockHeight: 0,
  getEpochInfo: 0,
  getSlot: 0,
  getLatestBlockhash: 0,
  getFeeForMessage: 1,
  isBlockhashValid: 1,
  sendTransaction: 1,
  simulateTransaction: 1,
};
function atLeast(method: string, params: unknown[], minimum: number) {
  const pos = configIndex[method];
  if (pos === undefined || minimum === 0) return params;
  const cfg = record(params[pos]) ?? {};
  const copy = [...params];
  copy[pos] = { ...cfg, minContextSlot: Math.max(minimum, slot(cfg.minContextSlot)) };
  return copy;
}
function retryAfter(value: string | null) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
  });
}
function signatureOf(params: unknown[]) {
  if (typeof params[0] !== 'string') throw new RpcRouteError('response', false);
  const encoding = record(params[1])?.encoding ?? 'base58';
  try {
    const raw =
      encoding === 'base64'
        ? getBase64Encoder().encode(params[0])
        : encoding === 'base58'
          ? getBase58Encoder().encode(params[0])
          : null;
    if (!raw) throw Error();
    return getSignatureFromTransaction(getTransactionDecoder().decode(raw));
  } catch {
    throw new RpcRouteError('response', false);
  }
}
const unsupported =
  /unsupported transaction version|transaction version.{0,30}(not supported|unsupported)|transaction too large|encoded (solana_)?transaction too large|transaction version mismatch|unsupportedversion/i;
function isTransient(code: number, message: string) {
  return (
    [
      429, -16401, -32001, -32004, -32005, -32007, -32009, -32010, -32011, -32014, -32016, -32601, -32603,
    ].includes(code) ||
    ((code === -32000 || code === -32002) &&
      /too many requests|rate limit|node is behind|blockhash not found/i.test(message))
  );
}
function boundedSet<K, V>(map: Map<K, V>, key: K, value: V) {
  map.set(key, value);
  if (map.size > 1024) map.delete(map.keys().next().value!);
}
function endpointKey(input: string) {
  try {
    const u = new URL(input);
    if (
      (u.protocol !== 'https:' &&
        !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) ||
      u.username ||
      u.password ||
      u.hash
    )
      throw Error();
    return u.href;
  } catch {
    throw new Error('Invalid RPC endpoint. Use HTTPS or loopback HTTP.');
  }
}
export type RpcRouting = { minimumIntervalMs?: number; preferFirst?: boolean };

function makeTransport(urls: string[], genesis: string, spacing?: number, preferFirst = false) {
  const endpoints: Endpoint[] = urls.map((url) => {
    const rate = publicRpcRateLimit(new URL(url));
    const key = rate?.bucket ?? url;
    let budget = budgets.get(key);
    if (!budget) {
      budget = { nextStart: 0, cooldown: 0 };
      budgets.set(key, budget);
    }
    return {
      url,
      verifiedUntil: 0,
      readDeferredByProbe: false,
      quarantine: false,
      budget,
      spacing: Math.max(rate?.minimumIntervalMs ?? 0, spacing ?? 180),
      cooldown: 0,
      failures: 0,
      unavailableMethods: new Map<string, number>(),
    };
  });
  const primary = preferFirst && endpoints.length > 1 ? endpoints[0] : undefined;
  const rotating = primary ? endpoints.slice(1) : endpoints;
  const requestTimeoutMs = Math.max(20000, ...endpoints.map((ep) => ep.spacing * 9));
  const accepted = new Map<string, Endpoint>();
  const finalized = new Map<string, number>();
  let cursor = 0,
    serial = 0,
    highSlot = 0,
    highHeight = 0;
  const nextId = () => 'hc-' + ++serial;

  async function call(ep: Endpoint, msg: Message, precise: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    if (ep.quarantine) throw new RpcRouteError('genesis', true);
    if (readyAt(ep) > Date.now())
      throw new RpcRouteError('cooldown', true, undefined, readyAt(ep) - Date.now());
    ep.budget.nextStart = Date.now() + ep.spacing;
    let response: Response, text: string;
    try {
      response = await fetch(ep.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stringifyJsonWithBigInts(msg),
        signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const code = response.status;
        throw new RpcRouteError(
          code === 413 ? 'unsupported' : 'http',
          [401, 403, 404, 408, 413, 425, 429].includes(code) || code >= 500,
          code,
          retryAfter(response.headers.get('retry-after')),
        );
      }
      text = await response.text();
    } catch (e) {
      signal.throwIfAborted();
      if (e instanceof RpcRouteError) throw e;
      throw new RpcRouteError('network', true);
    }
    let reply: Envelope;
    try {
      reply = precise ? parseJsonWithBigInts(text) : JSON.parse(text);
    } catch {
      throw new RpcRouteError('response', true);
    }
    if (
      !reply ||
      reply.jsonrpc !== '2.0' ||
      String(reply.id) !== String(msg.id) ||
      'result' in reply === 'error' in reply
    )
      throw new RpcRouteError('response', true);
    if (reply.error) {
      const code = Number(reply.error.code);
      if (code === -32015 || unsupported.test(String(reply.error.message ?? '')))
        throw new RpcRouteError('unsupported', true, code);
      if (isTransient(code, String(reply.error.message ?? ''))) throw new RpcRouteError('rpc', true, code);
      // Some providers echo full credential-bearing URLs in their error payloads.
      reply.error = { code, message: 'RPC request rejected (' + code + ')' };
    }
    if (
      msg.method === 'simulateTransaction' &&
      unsupported.test(stringifyJsonWithBigInts(record(record(reply.result)?.value)?.err ?? null))
    )
      throw new RpcRouteError('unsupported', true);
    return reply;
  }

  async function validate(ep: Endpoint) {
    if (!ep.checking)
      ep.checking = (async () => {
        const reply = await call(
          ep,
          { id: nextId(), jsonrpc: '2.0', method: 'getGenesisHash', params: [] },
          false,
          AbortSignal.timeout(6500),
        );
        if (reply.error) throw new RpcRouteError('rpc', true, Number(reply.error.code));
        if (typeof reply.result !== 'string') throw new RpcRouteError('response', true);
        if (reply.result !== genesis) {
          ep.quarantine = true;
          throw new RpcRouteError('genesis', true);
        }
        ep.verifiedUntil = Date.now() + 60000;
      })().finally(() => {
        ep.checking = undefined;
      });
    return ep.checking;
  }

  function observe(msg: Message, reply: Envelope) {
    if (reply.error) return;
    const { method, params } = msg,
      data = record(reply.result);
    const context = record(data?.context);
    if (context && (!Number.isSafeInteger(Number(context.slot)) || slot(context.slot) < highSlot))
      throw new RpcRouteError('stale', true);
    if (method === 'getSignatureStatuses' && Array.isArray(params[0]) && Array.isArray(data?.value)) {
      if (data.value.length !== params[0].length) throw new RpcRouteError('response', true);
      data.value.forEach((value, i) => {
        const sig = String((params[0] as unknown[])[i]),
          status = record(value);
        if (status?.confirmationStatus === 'finalized') {
          const n = slot(status.slot);
          if (!n || (context && n > slot(context.slot))) throw new RpcRouteError('response', true);
          boundedSet(finalized, sig, n);
          highSlot = Math.max(highSlot, n);
        } else if (finalized.has(sig)) throw new RpcRouteError('stale', true);
      });
      return;
    }
    if (method === 'getTransaction' && reply.result === null && finalized.has(String(params[0])))
      throw new RpcRouteError('stale', true);
    const cfg = record(params[configIndex[method] ?? params.length - 1]);
    if (
      (cfg?.commitment ?? 'finalized') !== 'finalized' ||
      method === 'simulateTransaction' ||
      method === 'sendTransaction'
    )
      return;
    if (method === 'getSlot' && slot(reply.result) < highSlot) throw new RpcRouteError('stale', true);
    if (method === 'getBlockHeight') {
      if (slot(reply.result) < highHeight) throw new RpcRouteError('stale', true);
      highHeight = slot(reply.result);
    }
    if (method === 'getTransaction' && data && slot(data.slot)) {
      const n = slot(data.slot);
      boundedSet(finalized, String(params[0]), n);
      highSlot = Math.max(highSlot, n);
    }
    highSlot = Math.max(highSlot, method === 'getSlot' ? slot(reply.result) : slot(context?.slot));
  }

  async function dispatch(msg: Message, precise: boolean, caller?: AbortSignal): Promise<Envelope> {
    if (!Array.isArray(msg.params) || typeof msg.method !== 'string')
      throw new RpcRouteError('response', false);
    const lifetime = AbortSignal.timeout(requestTimeoutMs);
    const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime;
    if (
      msg.method === 'getGenesisHash' &&
      endpoints.some(
        (e) =>
          !e.quarantine &&
          e.verifiedUntil > Date.now() &&
          e.cooldown <= Date.now() &&
          e.budget.cooldown <= Date.now(),
      )
    )
      return { jsonrpc: '2.0', id: msg.id, result: genesis };
    const write = msg.method === 'sendTransaction',
      read = /^(get|is|minimum)/.test(msg.method) || msg.method === 'simulateTransaction';
    const signature = write ? signatureOf(msg.params) : undefined;
    const start = cursor % rotating.length;
    if (!primary) cursor++;
    let usedBackup = false;
    const ordered = [...rotating.slice(start), ...rotating.slice(0, start)];
    if (primary) ordered.unshift(primary);
    const candidates = ordered.filter(
      (e) => !e.quarantine && (e.unavailableMethods.get(msg.method) ?? 0) <= Date.now(),
    );
    if (!candidates.length && endpoints.some((e) => !e.quarantine))
      throw new RpcRouteError('rpc', false, -32601);
    const firstSig =
      msg.method === 'getTransaction'
        ? msg.params[0]
        : msg.method === 'getSignatureStatuses' && Array.isArray(msg.params[0])
          ? msg.params[0][0]
          : undefined;
    const preferred = typeof firstSig === 'string' ? accepted.get(firstSig) : undefined;
    // A short-lived genesis check can spend the provider's only quota slot for
    // this turn. Give it the next available read before the check expires.
    const firstChoice =
      preferred ??
      (!primary && read && msg.method !== 'getGenesisHash'
        ? candidates.find(
            (e) => e.readDeferredByProbe && e.verifiedUntil > Date.now() && readyAt(e) <= Date.now(),
          )
        : undefined);
    if (firstChoice && candidates.includes(firstChoice)) {
      candidates.splice(candidates.indexOf(firstChoice), 1);
      candidates.unshift(firstChoice);
    }
    const verifiedForWrite = new Set<Endpoint>(),
      reconciled = new Set<Endpoint>();
    let last: RpcRouteError | undefined,
      uncertain = false,
      unsupportedCount = 0,
      failures = 0;
    let pending: Envelope | undefined;
    const snapshot = (): Envelope => ({ jsonrpc: '2.0', id: msg.id, result: signature });
    while (candidates.length) {
      if (signal.aborted) {
        if (uncertain) throw new RpcRouteError('submission_unknown', true, undefined, 0, signature);
        signal.throwIfAborted();
      }
      const now = Date.now();
      // Wait for normal pacing on a healthy primary, but skip it during a failure cooldown.
      const eligible =
        primary && candidates[0] === primary && !primary.quarantine &&
        primary.cooldown <= now && primary.budget.cooldown <= now
          ? [primary]
          : candidates;
      const ep = eligible.find(
        (e) =>
          !e.quarantine &&
          (readyAt(e) <= now ||
            (msg.method === 'getGenesisHash' &&
              e.verifiedUntil > now &&
              e.cooldown <= now &&
              e.budget.cooldown <= now)),
      );
      if (!ep) {
        const remaining = eligible.filter((e) => !e.quarantine);
        if (!remaining.length) break;
        if (pending) return pending;
        const ms = Math.max(1, Math.min(...remaining.map(readyAt)) - Date.now());
        if (ms > 15000) {
          last = new RpcRouteError('cooldown', true, undefined, ms);
          break;
        }
        try {
          await wait(ms, signal);
        } catch {
          if (uncertain) throw new RpcRouteError('submission_unknown', true, undefined, 0, signature);
          signal.throwIfAborted();
        }
        continue;
      }
      if (primary && ep !== primary && !usedBackup) {
        cursor++;
        usedBackup = true;
      }
      let broadcast = false;
      try {
        if (ep.verifiedUntil <= now || (!read && !verifiedForWrite.has(ep))) {
          await validate(ep);
          verifiedForWrite.add(ep);
          if (read && msg.method !== 'getGenesisHash') ep.readDeferredByProbe = readyAt(ep) > Date.now();
          if (msg.method !== 'getGenesisHash') continue;
        }
        if (msg.method === 'getGenesisHash') return { jsonrpc: '2.0', id: msg.id, result: genesis };
        if (uncertain && signature && !reconciled.has(ep)) {
          const check: Message = {
            id: nextId(),
            jsonrpc: '2.0',
            method: 'getSignatureStatuses',
            params: [[signature], { searchTransactionHistory: true }],
          };
          const status = await call(ep, check, precise, signal);
          if (status.error) throw new RpcRouteError('rpc', true, Number(status.error.code));
          observe(check, status);
          reconciled.add(ep);
          const values = record(status.result)?.value;
          if (!Array.isArray(values) || values.length !== 1) throw new RpcRouteError('response', true);
          if (values[0]) {
            boundedSet(accepted, signature, ep);
            return snapshot();
          }
          continue;
        }
        broadcast = !read;
        ep.readDeferredByProbe = false;
        const reply = await call(
          ep,
          { ...msg, params: atLeast(msg.method, msg.params, highSlot) },
          precise,
          signal,
        );
        if (uncertain && write && reply.error)
          throw new RpcRouteError('submission_unknown', true, Number(reply.error.code), 0, signature);
        if (write && !reply.error) {
          if (reply.result !== signature)
            throw new RpcRouteError('submission_unknown', true, undefined, 0, signature);
          boundedSet(accepted, signature!, ep);
        }
        observe(msg, reply);
        ep.failures = 0;
        if (
          preferred &&
          !reply.error &&
          (reply.result === null ||
            (msg.method === 'getSignatureStatuses' &&
              (record(reply.result)?.value as unknown[] | undefined)?.some((v) => v === null)))
        ) {
          pending = reply;
          candidates.splice(candidates.indexOf(ep), 1);
          continue;
        }
        return reply;
      } catch (e) {
        last = e instanceof RpcRouteError ? e : new RpcRouteError('network', true);
        if (last.kind === 'cooldown') continue;
        if (write && broadcast && ['response', 'network', 'submission_unknown'].includes(last.kind))
          uncertain = true;
        if (write && broadcast && last.kind === 'http' && (last.code === 408 || (last.code ?? 0) >= 500))
          uncertain = true;
        if (!read && !write && broadcast) throw new RpcRouteError('submission_unknown', false, last.code);
        if (!last.retryable) throw last;
        failures++;
        if (last.kind === 'unsupported') unsupportedCount++;
        candidates.splice(candidates.indexOf(ep), 1);
        if (last.kind === 'rpc' && [-16401, -32601, -32010, -32011].includes(last.code ?? 0)) {
          ep.unavailableMethods.set(msg.method, Date.now() + 600000);
          continue;
        }
        if (last.kind !== 'genesis' && last.kind !== 'unsupported') {
          const backoff = Math.min(10000, 250 * 2 ** Math.min(ep.failures++, 6));
          ep.cooldown = Math.max(ep.cooldown, Date.now() + Math.max(backoff, last.retryAfterMs));
          if (last.code === 429 || last.retryAfterMs > 0)
            ep.budget.cooldown = Math.max(ep.budget.cooldown, ep.cooldown);
        }
      }
    }
    if (pending) return pending;
    const usable = endpoints.filter((ep) => !ep.quarantine);
    const retry = usable.length ? Math.max(0, Math.min(...usable.map(readyAt)) - Date.now()) : 0;
    if (uncertain) throw new RpcRouteError('submission_unknown', true, last?.code, retry, signature);
    if (!usable.length) throw new RpcRouteError('genesis', false);
    if (unsupportedCount > 0 && unsupportedCount === failures && last?.kind === 'unsupported')
      throw new RpcRouteError('unsupported', false, last.code);
    throw new RpcRouteError(
      last?.kind === 'unsupported' ? 'network' : (last?.kind ?? 'cooldown'),
      true,
      last?.code,
      retry,
    );
  }
  // Share concurrent identical reads while keeping each caller's cancellation independent.
  type Inflight = { promise: Promise<Envelope>; controller: AbortController; users: number };
  const inflight = new Map<string, Inflight>();
  async function send(msg: Message, precise: boolean, signal?: AbortSignal) {
    if (!/^(get|is|minimum)/.test(msg.method)) return dispatch(msg, precise, signal);
    signal?.throwIfAborted();
    const key = stringifyJsonWithBigInts([precise, msg.method, msg.params]);
    let active = inflight.get(key);
    if (!active) {
      const controller = new AbortController();
      const promise = dispatch(msg, precise, controller.signal).finally(() => {
        if (inflight.get(key)?.controller === controller) inflight.delete(key);
      });
      active = { promise, controller, users: 0 };
      inflight.set(key, active);
    }
    const call = active;
    call.users++;
    let abort: (() => void) | undefined;
    try {
      const response = signal
        ? await new Promise<Envelope>((resolve, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            call.promise.then(resolve, reject);
          })
        : await call.promise;
      return { ...response, id: msg.id };
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
      if (--call.users === 0 && inflight.get(key) === call) {
        inflight.delete(key);
        call.controller.abort();
      }
    }
  }
  const transport: Transport = async <T>({ payload, signal }: { payload: unknown; signal?: AbortSignal }) =>
    (await send(payload as Message, true, signal)) as T;
  async function request<T>(method: string, params: unknown[] = [], signal?: AbortSignal): Promise<T> {
    const reply = await send({ id: nextId(), method, params, jsonrpc: '2.0' }, false, signal);
    if (reply.error) throw new RpcRouteError('rpc', false, Number(reply.error.code));
    return reply.result as T;
  }
  return { transport, request, requestTimeoutMs };
}
const shared = new Map<string, ReturnType<typeof makeTransport>>();
/** Prefer the first endpoint when configured. The remaining endpoints rotate on failover. */
export function createRpcTransport(
  endpoints: readonly string[],
  expectedGenesis: string,
  options?: RpcRouting,
) {
  const urls = Array.from(new Set(endpoints.map(endpointKey)));
  if (!urls.length || !expectedGenesis) throw new Error('Supply an RPC endpoint and the expected genesis.');
  const spacing = options?.minimumIntervalMs;
  if (spacing !== undefined && (!Number.isSafeInteger(spacing) || spacing < 0))
    throw new Error('Invalid RPC request interval.');
  const preferFirst = options?.preferFirst ?? false;
  const key = JSON.stringify([expectedGenesis, urls, spacing, preferFirst]);
  let result = shared.get(key);
  if (!result) {
    result = makeTransport(urls, expectedGenesis, spacing, preferFirst);
    if (shared.size >= 64) shared.delete(shared.keys().next().value!);
    shared.set(key, result);
  }
  return result;
}
