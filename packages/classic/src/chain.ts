import {
  AccountRole,
  address,
  getAddressDecoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
} from "@solana/kit";
import {
  POOLS,
  bytesToHex,
  fixed,
  join,
  pool,
  publicKey,
  u64,
  type PoolId,
} from "@hurricash/sdk";
import { registryAddress } from "@hurricash/sdk/relayers";
import { poolProgram } from "@hurricash/sdk/chain";
import type { createPoolRpc } from "@hurricash/sdk/rpc";

export const classicProgram = address(
  "3WoU976rjkWaXLMAaBDMRdHGogdxZLxXChrSbqfWt1ks",
);
const system = address("11111111111111111111111111111111");
const loader = address("BPFLoaderUpgradeab1e11111111111111111111111");
const enc = new TextEncoder();
const addresses = getAddressDecoder();
const base64 = getBase64Encoder();
const depth = 16;
const capacity = 2 ** depth;
const pageWidth = 64;
const commitment = "finalized" as const;
const timeout = () => ({ abortSignal: AbortSignal.timeout(20000) });
type Node = Pick<ReturnType<typeof createPoolRpc>, "rpc" | "checkNetwork">;
type Account = {
  owner: Address;
  executable: boolean;
  space: bigint;
  data: readonly [string, "base64"];
};
export type ClassicContext = Awaited<ReturnType<typeof classicContext>>;
type ProgramPin = { slot: number; sha256: string; authority: string | null };
export type ClassicPin = ProgramPin & { genesis: string; registry: ProgramPin };
export type ClassicWithdrawal = {
  root: Uint8Array;
  nullifier: Uint8Array;
  proof: Uint8Array;
  recipient: Address;
  feeRecipient: Address;
  fee: bigint;
  expiry: bigint;
  operator?: Address;
};
function indexBytes(n: number) {
  if (!Number.isSafeInteger(n) || n < 0 || n >= capacity)
    throw Error("Invalid Classic deposit index.");
  const data = new Uint8Array(4);
  new DataView(data.buffer).setUint32(0, n, true);
  return data;
}
async function pda(label: string, ...seeds: Uint8Array[]) {
  return (
    await getProgramDerivedAddress({
      programAddress: classicProgram,
      seeds: [enc.encode(label), ...seeds],
    })
  )[0];
}
export const classicMainnetGenesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const classicDevnetGenesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const productionPools = POOLS.filter((p) => !p.test);
export function classicPools(genesis: string) {
  return genesis === classicMainnetGenesis ? productionPools : POOLS;
}
export async function classicContext(genesis: string, id: PoolId) {
  const denomination = pool(id);
  if (genesis === classicMainnetGenesis && denomination.test)
    throw Error("This test denomination is unavailable on mainnet.");
  const amount = denomination.lamports;
  return {
    genesis: address(genesis),
    id,
    program: classicProgram,
    pool: await pda("pool", publicKey(genesis), u64(amount)),
    amount,
  };
}
export const classicEntryAddress = (ctx: ClassicContext, hash: Uint8Array) =>
  pda("entry", publicKey(ctx.pool), fixed(hash, 32));
export const classicSpentAddress = (ctx: ClassicContext, hash: Uint8Array) =>
  pda("spent", publicKey(ctx.pool), fixed(hash, 32));
const pageAddress = (ctx: ClassicContext, page: number) =>
  pda("page", publicKey(ctx.pool), indexBytes(page));
const meta = (key: Address, role: AccountRole) => ({ address: key, role });
const writable = (key: Address) => meta(key, AccountRole.WRITABLE);
const signer = (key: Address) => meta(key, AccountRole.WRITABLE_SIGNER);
const ro = (key: Address) => meta(key, AccountRole.READONLY);
export async function classicInitializeInstruction(
  ctx: ClassicContext,
  payer: Address,
): Promise<Instruction> {
  const [programData] = await getProgramDerivedAddress({
    programAddress: loader,
    seeds: [publicKey(classicProgram)],
  });
  return {
    programAddress: classicProgram,
    accounts: [signer(payer), writable(ctx.pool), ro(programData), ro(system)],
    data: join(Uint8Array.of(0), publicKey(ctx.genesis), u64(ctx.amount)),
  };
}
export async function classicDepositInstruction(
  ctx: ClassicContext,
  payer: Address,
  hash: Uint8Array,
  index: number,
): Promise<Instruction> {
  indexBytes(index);
  const [entry, page] = await Promise.all([
    classicEntryAddress(ctx, hash),
    pageAddress(ctx, Math.floor(index / pageWidth)),
  ]);
  return {
    programAddress: classicProgram,
    accounts: [
      signer(payer),
      writable(ctx.pool),
      writable(entry),
      writable(page),
      ro(system),
    ],
    data: join(Uint8Array.of(1), fixed(hash, 32)),
  };
}
export async function classicWithdrawInstruction(
  ctx: ClassicContext,
  payer: Address,
  w: ClassicWithdrawal,
): Promise<Instruction> {
  if (
    w.fee < 0n ||
    w.fee >= ctx.amount ||
    (w.fee === 0n
      ? w.feeRecipient !== w.recipient || w.operator !== undefined
      : w.feeRecipient !== payer || !w.operator)
  )
    throw Error("Invalid Classic payout fee, recipient or operator.");
  const accounts = [
    signer(payer),
    writable(ctx.pool),
    writable(await classicSpentAddress(ctx, w.nullifier)),
    writable(w.recipient),
    writable(w.feeRecipient),
    ro(system),
  ];
  if (w.operator)
    accounts.push(ro(await registryAddress(ctx.genesis)), ro(w.operator));
  return {
    programAddress: classicProgram,
    accounts,
    data: join(
      Uint8Array.of(2),
      fixed(w.root, 32),
      fixed(w.nullifier, 32),
      u64(w.fee),
      u64(w.expiry),
      fixed(w.proof, 256),
    ),
  };
}
function uint(raw: Uint8Array, off: number) {
  return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(
    off,
    true,
  );
}
function bigint(raw: Uint8Array, off: number) {
  return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(
    off,
    true,
  );
}
function asSlot(n: bigint) {
  const v = Number(n);
  if (!Number.isSafeInteger(v) || v < 0) throw Error("Invalid finalized slot.");
  return v;
}
function decode(row: Account | null, tag: string, size: number) {
  if (
    row === null ||
    (row.owner === system &&
      !row.executable &&
      row.space === 0n &&
      row.data[0] === "" &&
      row.data[1] === "base64")
  )
    return null;
  if (
    row.executable ||
    row.owner !== classicProgram ||
    row.space !== BigInt(size) ||
    row.data[1] !== "base64"
  )
    throw Error("Invalid Classic program account.");
  const raw = Uint8Array.from(base64.encode(row.data[0]));
  if (raw.length !== size || !enc.encode(tag).every((b, i) => raw[i] === b))
    throw Error("Invalid Classic account layout.");
  return raw;
}
async function rows(node: Node, keys: Address[], minSlot = 0) {
  if (!Number.isSafeInteger(minSlot) || minSlot < 0)
    throw Error("Invalid minimum slot.");
  const res = await node.rpc
    .getMultipleAccounts(keys, {
      encoding: "base64",
      commitment,
      minContextSlot: BigInt(minSlot),
    })
    .send(timeout());
  if (res.value.length !== keys.length || res.context.slot < BigInt(minSlot))
    throw Error("Incomplete finalized account snapshot.");
  return { items: res.value, observedSlot: asSlot(res.context.slot) };
}
async function network(node: Node, genesis: string) {
  if ((await node.rpc.getGenesisHash().send(timeout())) !== genesis)
    throw Error("Classic RPC genesis mismatch.");
}
export async function readClassicPool(
  node: Node,
  ctx: ClassicContext,
  minSlot = 0,
) {
  await network(node, ctx.genesis);
  const { items, observedSlot } = await rows(node, [ctx.pool], minSlot);
  const raw = decode(items[0], "HCPOOLV2", 2648);
  if (!raw) return null;
  const count = uint(raw, 48),
    spentCount = uint(raw, 52),
    root = raw.slice(56, 88);
  const roots = Array.from({ length: Math.min(count + 1, 64) }, (_, i) => {
    const pos = 600 + 32 * ((count - i) % 64);
    return raw.slice(pos, pos + 32);
  });
  if (
    addresses.decode(raw, 8) !== ctx.genesis ||
    bigint(raw, 40) !== ctx.amount ||
    count > capacity ||
    spentCount > count ||
    !root.every((v, i) => roots[0][i] === v)
  )
    throw Error("The pool does not match its Classic denomination or root.");
  return { count, spentCount, root, roots, observedSlot };
}
export async function readClassicEntry(
  node: Node,
  ctx: ClassicContext,
  hash: Uint8Array,
  minSlot = 0,
) {
  await network(node, ctx.genesis);
  const { items, observedSlot } = await rows(
    node,
    [await classicEntryAddress(ctx, hash)],
    minSlot,
  );
  const raw = decode(items[0], "HCENTRV2", 108);
  if (!raw) return null;
  const index = uint(raw, 72);
  if (
    addresses.decode(raw, 8) !== ctx.pool ||
    !hash.every((b, i) => raw[i + 40] === b) ||
    index >= capacity
  )
    throw Error("Classic deposit entry does not match its commitment.");
  return { index, root: raw.slice(76, 108), observedSlot };
}
export async function readClassicLeaves(
  node: Node,
  ctx: ClassicContext,
  observedSlot: number,
  count: number,
) {
  if (!Number.isSafeInteger(count) || count < 0 || count > capacity)
    throw Error("Invalid Classic deposit count.");
  await network(node, ctx.genesis);
  const result: Uint8Array[] = [];
  const pages = Math.ceil(count / pageWidth);
  for (let first = 0; first < pages; first += 32) {
    const keys = await Promise.all(
      Array.from({ length: Math.min(32, pages - first) }, (_, i) =>
        pageAddress(ctx, first + i),
      ),
    );
    const { items } = await rows(node, keys, observedSlot);
    for (const [i, row] of items.entries()) {
      const n = first + i,
        required = Math.min(pageWidth, count - n * pageWidth);
      const raw = decode(row, "HCPAGEV2", 2096);
      if (
        !raw ||
        addresses.decode(raw, 8) !== ctx.pool ||
        uint(raw, 40) !== n ||
        uint(raw, 44) < required ||
        uint(raw, 44) > pageWidth
      )
        throw Error("Incomplete Classic commitment page.");
      for (let j = 0; j < required; j++)
        result.push(raw.slice(48 + 32 * j, 80 + 32 * j));
    }
  }
  return result;
}
export async function classicReceipt(
  node: Node,
  ctx: ClassicContext,
  nullifier: Uint8Array,
  minSlot = 0,
) {
  await network(node, ctx.genesis);
  const { items, observedSlot } = await rows(
    node,
    [await classicSpentAddress(ctx, nullifier)],
    minSlot,
  );
  const raw = decode(items[0], "HCSPNTV2", 152);
  if (!raw) return null;
  const fee = bigint(raw, 136),
    settlementSlot = asSlot(bigint(raw, 144));
  if (
    addresses.decode(raw, 8) !== ctx.pool ||
    !nullifier.every((v, i) => v === raw[40 + i]) ||
    fee >= ctx.amount ||
    settlementSlot > observedSlot
  )
    throw Error("Invalid Classic spent record.");
  return {
    recipient: addresses.decode(raw, 72),
    feeRecipient: addresses.decode(raw, 104),
    feeLamports: String(fee),
    settlementSlot,
    observedSlot,
  };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid Classic release pin.");
  return value as Record<string, unknown>;
}
function parseProgramPin(value: unknown, genesis: string): ProgramPin {
  const { slot, sha256, authority } = record(value);
  if (
    typeof slot !== "number" ||
    !Number.isSafeInteger(slot) ||
    slot < 0 ||
    ((genesis === classicDevnetGenesis || genesis === classicMainnetGenesis) && slot === 0) ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    (authority !== null && typeof authority !== "string")
  )
    throw Error("Invalid Classic program release pin.");
  return {
    slot,
    sha256,
    authority: authority === null ? null : address(authority),
  };
}
export function parseClassicPin(value: unknown): ClassicPin {
  const data = record(value);
  if (typeof data.genesis !== "string")
    throw Error("Classic release is unavailable for this network.");
  const genesis = address(data.genesis);
  return {
    genesis,
    ...parseProgramPin(data, genesis),
    registry: parseProgramPin(data.registry, genesis),
  };
}

async function readProgramPin(
  program: Account | null,
  data: Account | null,
  dataKey: Address,
  expectedElf?: Uint8Array,
): Promise<ProgramPin> {
  if (
    !program?.executable ||
    program.owner !== loader ||
    program.space !== 36n ||
    !data ||
    data.executable ||
    data.owner !== loader ||
    program.data[1] !== "base64" ||
    data.data[1] !== "base64"
  )
    throw Error(
      "The pinned program is not installed under the upgradeable loader.",
    );
  const link = Uint8Array.from(base64.encode(program.data[0]));
  const header = Uint8Array.from(base64.encode(data.data[0]));
  if (
    link.length !== 36 ||
    uint(link, 0) !== 2 ||
    addresses.decode(link, 4) !== dataKey ||
    header.length <= 49 ||
    data.space !== BigInt(header.length) ||
    uint(header, 0) !== 3 ||
    header[12] > 1
  )
    throw Error("Invalid program link or ProgramData header.");
  const code = header.subarray(45);
  if (code[0] !== 0x7f || code[1] !== 69 || code[2] !== 76 || code[3] !== 70)
    throw Error("Installed program is missing its ELF header.");
  if (
    expectedElf !== undefined &&
    (expectedElf.length <= 4 ||
      code.length < expectedElf.length ||
      !expectedElf.every((b, i) => code[i] === b) ||
      code.subarray(expectedElf.length).some((b) => b !== 0))
  )
    throw Error("The installed program differs from the trusted ELF.");
  return {
    slot: asSlot(bigint(header, 4)),
    sha256: bytesToHex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", code)),
    ),
    authority: header[12] === 0 ? null : addresses.decode(header, 13),
  };
}
async function readRelease(
  node: Node,
  genesis: string,
  minSlot: number,
  elfs?: { classic: Uint8Array; registry: Uint8Array },
): Promise<ClassicPin> {
  await network(node, genesis);
  const [classicData, registryData] = await Promise.all(
    [classicProgram, poolProgram].map(
      async (id) =>
        (
          await getProgramDerivedAddress({
            programAddress: loader,
            seeds: [publicKey(id)],
          })
        )[0],
    ),
  );
  const { items, observedSlot } = await rows(
    node,
    [classicProgram, classicData, poolProgram, registryData],
    minSlot,
  );
  const [classic, registry] = await Promise.all([
    readProgramPin(items[0], items[1], classicData, elfs?.classic),
    readProgramPin(items[2], items[3], registryData, elfs?.registry),
  ]);
  if (classic.slot > observedSlot || registry.slot > observedSlot)
    throw Error("ProgramData deployment slot exceeds the finalized snapshot.");
  return parseClassicPin({ genesis, ...classic, registry });
}
export function classicReleaseFromArtifacts(
  node: Node,
  genesis: string,
  elfs: { classic: Uint8Array; registry: Uint8Array },
) {
  return readRelease(node, genesis, 0, elfs);
}
function sameProgram(a: ProgramPin, b: ProgramPin) {
  return (
    a.slot === b.slot && a.sha256 === b.sha256 && a.authority === b.authority
  );
}
export async function assertClassicRelease(node: Node, value: ClassicPin) {
  const pin = parseClassicPin(value);
  const actual = await readRelease(
    node,
    pin.genesis,
    Math.max(pin.slot, pin.registry.slot),
  );
  if (!sameProgram(actual, pin) || !sameProgram(actual.registry, pin.registry))
    throw Error(
      "The installed Classic pool or relayer registry differs from the pinned release.",
    );
}
