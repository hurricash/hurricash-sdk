import {
  address,
  createSolanaRpc,
  createSolanaRpcFromTransport,
  getAddressDecoder,
  getBase58Decoder,
  getTransactionDecoder,
  getSignatureFromTransaction,
  getBase64Encoder,
  getBase64Decoder,
  signature,
  type Address,
  type Base58EncodedBytes,
  type Base64EncodedWireTransaction,
  type Decoder,
  type ReadonlyUint8Array,
} from '@solana/kit';
import { bytesToHex, DEPTH, fixed, POOLS, pool, type PoolId } from './index.ts';
import { chainPool, entryAddress, pageAddress, poolProgram, spentAddress, type ChainConfig } from './chain.ts';
import { decodeSpentReceipt } from './settlement.ts';
import { walletChainForGenesis } from './network.ts';
import { createRpcTransport, type RpcRouting } from './rpc-transport.ts';
import {
  registryAddress,
  token2022,
  operatorAddress,
  rateFee,
  type Directory,
  type Quote,
} from './relayers.ts';
import {
  getHurricashPoolPoolDecoder,
  getHurricashPoolEntryDecoder,
  HURRICASH_POOL_ENTRY_DISCRIMINATOR,
  HURRICASH_POOL_POOL_DISCRIMINATOR,
  getHurricashPoolPageDecoder,
  HURRICASH_POOL_PAGE_DISCRIMINATOR,
  getHurricashPoolOperatorsRegistryDecoder,
  HURRICASH_POOL_OPERATORS_REGISTRY_DISCRIMINATOR,
  getHurricashPoolOperatorsRelayerDecoder,
  HURRICASH_POOL_OPERATORS_RELAYER_DISCRIMINATOR,
} from './generated-pool/index.ts';

const finalized = { encoding: 'base64', commitment: 'finalized' } as const;
const clock = address('SysvarC1ock11111111111111111111111111111111');
const sysvar = address('Sysvar1111111111111111111111111111111111111');
type AccountRow = { owner: Address; executable: boolean; data: readonly [string, 'base64'] };
type RpcAccount = { owner: string; executable: boolean; space: bigint; data: readonly [string, 'base64'] };
function unallocated(row: RpcAccount | null) {
  return (
    row === null ||
    (row.owner === '11111111111111111111111111111111' &&
      row.executable === false &&
      row.space === 0n &&
      row.data[0] === '' &&
      row.data[1] === 'base64')
  );
}

export function decodeDepositEntry(row: RpcAccount | null, expectedPool: Address, commitment: Uint8Array) {
  fixed(commitment, 48);
  if (row === null || unallocated(row)) return null;
  const decoder = getHurricashPoolEntryDecoder();
  const [encoded, encoding] = row.data;
  if (row.owner !== poolProgram || row.executable !== false || encoding !== 'base64' ||
      row.space !== BigInt(decoder.fixedSize) || encoded.length !== 4 * Math.ceil(decoder.fixedSize / 3))
    throw new Error('Invalid deposit record owner, encoding, or length.');
  const bytes = getBase64Encoder().encode(encoded);
  if (bytes.length !== decoder.fixedSize || getBase64Decoder().decode(bytes) !== encoded ||
      !HURRICASH_POOL_ENTRY_DISCRIMINATOR.every((v, i) => v === bytes[i]))
    throw new Error('Invalid deposit record.');
  const record = decoder.decode(bytes);
  if (record.pool !== expectedPool || record.index >= 2 ** DEPTH ||
      !commitment.every((v, i) => v === record.commitment[i]))
    throw new Error('The finalized deposit does not match the note.');
  return { index: record.index, depositor: record.depositor };
}
function decode<T>(row: AccountRow | null, tag: ReadonlyUint8Array, decoder: Decoder<T>) {
  if (!row || row.owner !== poolProgram || row.executable)
    throw new Error('Invalid program account.');
  const bytes = getBase64Encoder().encode(row.data[0]);
  if (!tag.every((v, i) => bytes[i] === v)) throw new Error('Unexpected account type.');
  return decoder.decode(bytes);
}
function asNumber(value: bigint) {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error('RPC integer exceeds the supported range.');
  return n;
}

export function quoteFromDirectory(list: Directory, id: PoolId, operator: string): Quote {
  const op = list.operators.find((o) => o.address === operator);
  if (!op?.eligible) throw new Error('The selected relayer is unavailable.');
  const amount = pool(id).lamports,
    fee = rateFee(amount, op.feeBps);
  return {
    genesis: list.genesis,
    registry: list.registry,
    relayer: op.address,
    worker: op.worker,
    endpoint: op.endpoint,
    feeBps: op.feeBps,
    denominationLamports: String(amount),
    feeLamports: String(fee),
    recipientLamports: String(amount - fee),
  };
}

/** Read finalized Hurricash accounts and submit wallet-signed bytes through any matching Solana RPC. */
export function createPoolRpc(endpoint: string | readonly string[], expectedGenesis: string, routing?: RpcRouting) {
  const url = typeof endpoint === 'string' ? endpoint : endpoint[0];
  const route = typeof endpoint === 'string' ? null : createRpcTransport(endpoint, expectedGenesis, routing);
  const rpc = route ? createSolanaRpcFromTransport(route.transport) : createSolanaRpc(url);
  const genesis = address(expectedGenesis);
  const addresses = Promise.all(POOLS.map((p) => chainPool(genesis, p.id)));
  const registryKey = registryAddress(genesis);
  const timeout = () => ({ abortSignal: AbortSignal.timeout(route?.requestTimeoutMs ?? 15000) });
  async function checkNetwork() {
    if ((await rpc.getGenesisHash().send(timeout())) !== genesis)
      throw new Error('RPC genesis does not match this deployment.');
  }
  async function config(
    chain: string = walletChainForGenesis(genesis),
    fixtureDepositor: string | null = null,
  ): Promise<ChainConfig> {
    await checkNetwork();
    if (chain !== walletChainForGenesis(genesis))
      throw new Error('Wallet chain does not match the RPC genesis.');
    const sources = typeof endpoint === 'string' ? [endpoint] : endpoint;
    const loopback = sources.every(source => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(source).hostname));
    if (fixtureDepositor && (!loopback || chain !== 'solana:localnet'))
      throw new Error('Qualification deposits require a private loopback validator.');
    const slot = await rpc.getSlot({ commitment: 'finalized' }).send(timeout());
    const head = await rpc
      .getLatestBlockhash({ commitment: 'finalized', minContextSlot: slot })
      .send(timeout());
    if (head.context.slot < slot) throw new Error('RPC returned a stale blockhash.');
    return {
      genesis,
      chain,
      poolProgram,
      blockhash: head.value.blockhash,
      slot: asNumber(head.context.slot),
      lastValidBlockHeight: asNumber(head.value.lastValidBlockHeight),
      sponsor: null,
      directSubmission: true,
      privateSettlementEnabled: false,
      localDepositAccount: fixtureDepositor ? address(fixtureDepositor) : null,
    };
  }
  async function pools() {
    await checkNetwork();
    const keys = await addresses;
    const rows = await rpc
      .getMultipleAccounts(
        keys.map((p) => p.key),
        finalized,
      )
      .send(timeout());
    if (rows.value.length !== keys.length) throw new Error('Incomplete pool response.');
    return {
      genesis,
      commitment: 'finalized',
      pools: keys.map((key, i) => {
        const spec = POOLS[i];
        const state = unallocated(rows.value[i])
          ? null
          : decode(rows.value[i], HURRICASH_POOL_POOL_DISCRIMINATOR, getHurricashPoolPoolDecoder());
        if (
          state &&
          (getAddressDecoder().decode(state.genesis) !== genesis ||
            state.amount !== spec.lamports ||
            !key.context.every((v, j) => state.context[j] === v) ||
            state.count > 2 ** DEPTH ||
            state.spent > state.count)
        )
          throw new Error('Pool account does not match this deployment.');
        return {
          id: spec.id,
          lamports: String(spec.lamports),
          address: key.key,
          vault: key.vault,
          initialized: !!state,
          count: state?.count ?? null,
          root: state ? bytesToHex(Uint8Array.from(state.root)) : null,
          observedSlot: state ? asNumber(rows.context.slot) : null,
        };
      }),
    };
  }
  async function leaves(id: PoolId, from: number, limit: number, observedSlot: number) {
    if (
      !Number.isSafeInteger(from) ||
      from < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 512 ||
      from + limit > 2 ** DEPTH ||
      !Number.isSafeInteger(observedSlot) ||
      observedSlot < 0
    )
      throw new Error('Invalid commitment page request.');
    await checkNetwork();
    const { key } = await chainPool(genesis, id);
    const first = Math.floor(from / 32),
      last = Math.floor((from + limit - 1) / 32);
    const keys = await Promise.all(
      Array.from({ length: last - first + 1 }, (_, n) => pageAddress(key, (first + n) * 32)),
    );
    const response = await rpc
      .getMultipleAccounts(keys, { ...finalized, minContextSlot: BigInt(observedSlot) })
      .send(timeout());
    if (response.context.slot < BigInt(observedSlot) || response.value.length !== keys.length)
      throw new Error('Incomplete commitment snapshot.');
    const commitments = response.value.flatMap((row, i) => {
      const page = decode(row, HURRICASH_POOL_PAGE_DISCRIMINATOR, getHurricashPoolPageDecoder());
      const n = first + i,
        start = Math.max(0, from - n * 32),
        end = Math.min(32, from + limit - n * 32);
      if (page.pool !== key || page.number !== n || page.used < end || page.used > 32)
        throw new Error('Invalid finalized commitment page.');
      return page.leaves.slice(start, end).map((v) => bytesToHex(Uint8Array.from(v)));
    });
    return { pool: key, from, commitments };
  }
  async function directory(record?: Address): Promise<Directory> {
    await checkNetwork();
    const registry = await registryKey;
    const list: Directory = {
      genesis,
      registry,
      mint: null,
      decimals: null,
      tokenProgram: null,
      stakingMode: 'uninitialized',
      bootstrapOperator: null,
      requiredStake: 0,
      reserveLamports: null,
      heartbeatSeconds: 120,
      minFeeBps: 25,
      maxFeeBps: 35,
      operators: [],
    };
    const header = await rpc.getMultipleAccounts([registry, clock], finalized).send(timeout());
    const [registryRow, clockRow] = header.value;
    if (!registryRow || unallocated(registryRow)) return list;
    const meta = decode(
      registryRow,
      HURRICASH_POOL_OPERATORS_REGISTRY_DISCRIMINATOR,
      getHurricashPoolOperatorsRegistryDecoder(),
    );
    if (
      getAddressDecoder().decode(meta.genesis) !== genesis ||
      !clockRow ||
      clockRow.owner !== sysvar
    )
      throw new Error('Invalid registry or clock.');
    const unset = '11111111111111111111111111111111';
    const bootstrap = meta.tokenProgram === unset;
    if (
      meta.solReserve <= 0n ||
      meta.mint === unset ||
      meta.decimals > 15 ||
      (bootstrap
        ? meta.decimals !== 0
        : meta.tokenProgram !== token2022 &&
          meta.tokenProgram !== 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
    )
      throw new Error('Invalid staking configuration.');
    Object.assign(list, {
      stakingMode: bootstrap ? 'bootstrap' : 'required',
      bootstrapOperator: bootstrap ? meta.mint : null,
      mint: bootstrap ? null : meta.mint,
      tokenProgram: bootstrap ? null : meta.tokenProgram,
      decimals: bootstrap ? null : meta.decimals,
      requiredStake: bootstrap ? 0 : 2000,
      reserveLamports: String(meta.solReserve),
    });
    const minimum = BigInt(list.requiredStake) * 10n ** BigInt(meta.decimals);
    const requested = record ?? (bootstrap ? await operatorAddress(registry, meta.mint) : null);
    const records = requested
      ? await rpc
          .getAccountInfo(requested, { ...finalized, minContextSlot: header.context.slot })
          .send(timeout())
          .then(({ value, context }) => ({
            context,
            value: value && !unallocated(value) ? [{ pubkey: requested, account: value }] : [],
          }))
      : await rpc
          .getProgramAccounts(poolProgram, {
            ...finalized,
            withContext: true,
            minContextSlot: header.context.slot,
            filters: [
              {
                memcmp: {
                  offset: 0n,
                  encoding: 'base58',
                  bytes: getBase58Decoder().decode(
                    HURRICASH_POOL_OPERATORS_RELAYER_DISCRIMINATOR,
                  ) as Base58EncodedBytes,
                },
              },
              { memcmp: { offset: 8n, encoding: 'base58', bytes: registry } },
            ],
          })
          .send(timeout());
    if (records.context.slot < header.context.slot) throw new Error('Stale registry snapshot.');
    // A 100-account RPC response can hold the registry, clock and 49 record/worker pairs.
    // Read the stake, fee, worker balance and activation phase from the same finalized bank.
    let minSlot = records.context.slot;
    for (let from = 0; from < Math.max(1, records.value.length); from += 49) {
      const entries = records.value.slice(from, from + 49).map(({ pubkey, account }) => ({
        pubkey,
        worker: decode(
          account,
          HURRICASH_POOL_OPERATORS_RELAYER_DISCRIMINATOR,
          getHurricashPoolOperatorsRelayerDecoder(),
        ).worker,
      }));
      const keys = [registry, clock, ...entries.flatMap(({ pubkey, worker }) => [pubkey, worker])];
      const current = await rpc
        .getMultipleAccounts(keys, {
          ...finalized,
          minContextSlot: minSlot,
          dataSlice: { offset: 0, length: 294 },
        })
        .send(timeout());
      const [currentRegistry, currentClock] = current.value;
      if (
        current.context.slot < minSlot ||
        current.value.length !== keys.length ||
        currentRegistry?.owner !== poolProgram ||
        currentRegistry.executable ||
        currentRegistry.data[0] !== registryRow.data[0] ||
        currentClock?.owner !== sysvar
      )
        throw new Error('The registry changed during this read. Refresh the directory.');
      minSlot = current.context.slot;
      const clockBytes = Uint8Array.from(getBase64Encoder().encode(currentClock.data[0]));
      const now = new DataView(clockBytes.buffer).getBigInt64(32, true);
      for (const [j, { pubkey, worker }] of entries.entries()) {
        const op = decode(
          current.value[2 + j * 2],
          HURRICASH_POOL_OPERATORS_RELAYER_DISCRIMINATOR,
          getHurricashPoolOperatorsRelayerDecoder(),
        );
        if (
          op.registry !== registry ||
          op.worker !== worker ||
          (await operatorAddress(registry, op.operator)) !== pubkey
        )
          throw new Error('The operator changed during this read. Refresh the directory.');
        rateFee(10000n, op.feeBps);
        const balance = current.value[3 + j * 2]?.lamports ?? 0n;
        const status =
          bootstrap && (op.operator !== meta.mint || op.staked !== 0n)
            ? 'Restricted to the bootstrap operator'
            : op.staked < minimum
              ? 'Below stake minimum'
              : balance < meta.solReserve
                ? 'Operating balance low'
                : op.lastSeen <= 0n ||
                    op.lastSeen > now ||
                    now - op.lastSeen > BigInt(list.heartbeatSeconds)
                  ? 'Offline'
                  : 'Available';
        list.operators.push({
          address: pubkey,
          operator: op.operator,
          worker: op.worker,
          endpoint: op.endpoint,
          feeBps: op.feeBps,
          stakedUnits: String(op.staked),
          operatingLamports: String(balance),
          lastHeartbeat: asNumber(op.lastSeen),
          observedSlot: asNumber(op.observedSlot),
          eligible: status === 'Available',
          status,
        });
      }
    }
    list.operators.sort(
      (a, b) =>
        Number(b.eligible) - Number(a.eligible) ||
        a.feeBps - b.feeBps ||
        (a.address < b.address ? -1 : a.address > b.address ? 1 : 0),
    );
    return list;
  }
  async function quote(id: PoolId, operator: string): Promise<Quote> {
    const list = await directory(address(operator));
    return quoteFromDirectory(list, id, operator);
  }
  async function submit(wire: Uint8Array) {
    await checkNetwork();
    const expected = getSignatureFromTransaction(getTransactionDecoder().decode(wire));
    const bytes = getBase64Decoder().decode(wire) as Base64EncodedWireTransaction;
    const sent = await rpc
      .sendTransaction(bytes, {
        encoding: 'base64',
        skipPreflight: false,
        preflightCommitment: 'confirmed',
      })
      .send(timeout());
    if (sent !== expected) throw new Error('RPC returned a different transaction signature.');
    return { signature: sent, state: 'submitted' };
  }
  async function receipt(id: string) {
    await checkNetwork();
    const {
      value: [result],
    } = await rpc
      .getSignatureStatuses([signature(id)], { searchTransactionHistory: true })
      .send(timeout());
    if (result?.confirmationStatus === 'finalized' && result.err)
      return { signature: id, state: 'failed', error: 'Solana rejected the transaction.' };
    if (result?.confirmationStatus === 'finalized')
      return { signature: id, state: 'finalized', slot: asNumber(result.slot) };
    return {
      signature: id,
      state: result?.confirmationStatus ?? 'unknown',
    };
  }
  async function payoutReceipt(id: PoolId, nullifier: Uint8Array) {
    await checkNetwork();
    const { key } = await chainPool(genesis, id);
    const pda = await spentAddress(key, nullifier);
    const { context, value } = await rpc.getAccountInfo(pda, finalized).send(timeout());
    if (!value || unallocated(value)) return null;
    if (value.executable || value.owner !== poolProgram)
      throw new Error('Invalid spent account owner.');
    return decodeSpentReceipt(
      getBase64Encoder().encode(value.data[0]),
      key,
      nullifier,
      pool(id).lamports,
      context.slot,
    );
  }
  async function depositEntry(id: PoolId, commitment: Uint8Array, minContextSlot?: bigint) {
    const expected = Uint8Array.from(fixed(commitment, 48));
    await checkNetwork();
    const { key } = await chainPool(genesis, id);
    const entry = await entryAddress(key, expected);
    const { context, value } = await rpc.getAccountInfo(entry, { ...finalized, minContextSlot }).send(timeout());
    if (minContextSlot !== undefined && context.slot < minContextSlot)
      throw new Error('Stale deposit account snapshot.');
    const record = decodeDepositEntry(value, key, expected);
    return record && { entry, ...record, observedSlot: asNumber(context.slot) };
  }
  return { rpc, checkNetwork, config, pools, leaves, directory, quote, submit, receipt, payoutReceipt, depositEntry };
}
