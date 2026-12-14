import { sha256 } from "@noble/hashes/sha2.js";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  AccountRole,
  address,
  createNoopSigner,
  getAddressDecoder,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
} from "@solana/kit";
import { join, publicKey, u64 } from "./index.ts";
import { closeProofUpload, maxUploadBytes, poolProgram, uploadAddress } from "./chain.ts";
import { HURRICASH_VERIFIER_PROBE_PROGRAM_ADDRESS as verifier } from "./generated/index.ts";
import {
  getHurricashPoolUploadDecoder,
  getHurricashPoolUploadSize,
  HURRICASH_POOL_UPLOAD_DISCRIMINATOR,
} from "./generated-pool/accounts/hurricashPoolUpload.ts";

export const verificationProgram = verifier;
const system = address("11111111111111111111111111111111");
const enc = new TextEncoder();
const discriminator = (type: string, name: string) =>
  sha256(enc.encode(type + ":" + name)).subarray(0, 8);
export const stageAccountBytes = {
  sequence: 16,
  session: 422,
  ood: 2145,
  pcs: 1234,
  air: 762,
  mmcs: 8 + 128 + 28 + 2 + 32 + 12 + 88 + 201 + 336 + 176 + 4 + 4224,
  reduction: 8 + 96 + 1 + 4 + 3520 + 1320 + 4,
  fri: 17033,
} as const;

type Key = keyof typeof stageAccountBytes;
type Inputs = {
  authority: Address;
  buffer: Address;
  air: Address;
  fri: Address;
  serial: bigint;
};
export async function verificationAddresses(inputs: Inputs) {
  const pda = async (label: string, ...seeds: Uint8Array[]) =>
    (
      await getProgramDerivedAddress({
        programAddress: verifier,
        seeds: [enc.encode(label), ...seeds],
      })
    )[0];
  const [sequence, session, upload] = await Promise.all([
    pda("verify-sequence", publicKey(inputs.authority)),
    pda("verification", publicKey(inputs.authority), u64(inputs.serial)),
    uploadAddress(inputs.buffer),
  ]);
  const [ood, pcs, mmcs, reduction] = await Promise.all(
    ["ood", "pcs", "mmcs", "reduction"].map((s) => pda(s, publicKey(session))),
  );
  return { ...inputs, sequence, session, upload, ood, pcs, mmcs, reduction };
}
export type VerificationAddresses = Awaited<
  ReturnType<typeof verificationAddresses>
>;
export type StagedAccount = { owner: string; data: Uint8Array };
export type StageSnapshot = Record<Key, StagedAccount | null>;
const accountNames: Record<Key, string> = {
  sequence: "VerificationSequence",
  session: "VerificationSession",
  ood: "OodCheckpoint",
  pcs: "PcsCheckpoint",
  air: "AirCheckpoint",
  mmcs: "MmcsCheckpoint",
  reduction: "ReductionCheckpoint",
  fri: "FriCheckpoint",
};
function checked(account: StagedAccount, name: Key) {
  const prefix = discriminator("account", accountNames[name]);
  if (
    account.owner !== verifier ||
    account.data.length !== stageAccountBytes[name] ||
    !prefix.every((x, i) => x === account.data[i])
  )
    throw Error("Invalid verifier account: " + name);
  return new DataView(
    account.data.buffer,
    account.data.byteOffset,
    account.data.byteLength,
  );
}
export function verificationSequence(account: StagedAccount | null) {
  return account ? checked(account, "sequence").getBigUint64(8, true) : 0n;
}
export function inspectSession(account: StagedAccount) {
  const v = checked(account, "session"),
    d = account.data;
  const key = (off: number) =>
    getAddressDecoder().decode(d.subarray(off, off + 32));
  return {
    authority: key(8),
    buffer: key(40),
    upload: key(72),
    ood: key(104),
    pcs: key(136),
    statement: d.subarray(168, 408),
    serial: v.getBigUint64(408, true),
    accepted: v.getUint8(421) === 1,
  };
}
export const withdrawalStatementBytes = 240;
export type PreparedAccount = StagedAccount & { executable: boolean; space: number };
const proofTag = enc.encode("HCPROOF1");

export function inspectSealedProofUpload(
  buffer: Address,
  upload: PreparedAccount | null,
  payload: PreparedAccount | null,
) {
  if (!upload || upload.owner !== poolProgram || upload.executable ||
      upload.space !== getHurricashPoolUploadSize() || upload.data.length !== upload.space ||
      !HURRICASH_POOL_UPLOAD_DISCRIMINATOR.every((b, i) => upload.data[i] === b))
    throw Error("Invalid proof upload account.");
  const meta = getHurricashPoolUploadDecoder().decode(upload.data);
  if (!payload || payload.owner !== poolProgram || payload.executable ||
      meta.buffer !== buffer || !meta.sealed || meta.written !== meta.length ||
      meta.length <= withdrawalStatementBytes || meta.length > maxUploadBytes ||
      payload.space !== meta.length + proofTag.length ||
      payload.data.length < proofTag.length + withdrawalStatementBytes ||
      !proofTag.every((b, i) => payload.data[i] === b))
    throw Error("The proof upload is incomplete or unsealed.");
  return { authority: meta.authority, statement: payload.data.subarray(proofTag.length, proofTag.length + withdrawalStatementBytes) };
}

/** Read the three accounts together at finalized commitment, including the first 422 bytes of each. */
export async function preparedWithdrawalStatement(
  buffer: Address,
  session: Address,
  accounts: { upload: PreparedAccount | null; buffer: PreparedAccount | null; session: PreparedAccount | null },
): Promise<Uint8Array> {
  const { authority, statement } = inspectSealedProofUpload(buffer, accounts.upload, accounts.buffer);
  if (authority !== session || !accounts.session || accounts.session.executable ||
      accounts.session.space !== stageAccountBytes.session)
    throw Error("The proof upload is not pinned to the selected verification session.");
  const verified = inspectSession(accounts.session);
  if (!verified.accepted || verified.buffer !== buffer || verified.upload !== await uploadAddress(buffer) ||
      !statement.every((b, i) => b === verified.statement[i]))
    throw Error("Withdrawal verification is incomplete.");
  return statement;
}
const ro = (address: Address) => ({ address, role: AccountRole.READONLY });
const rw = (address: Address) => ({ address, role: AccountRole.WRITABLE });
const sign = (address: Address) => ({
  address,
  role: AccountRole.WRITABLE_SIGNER,
});
function make(
  name: string,
  accounts: NonNullable<Instruction["accounts"]>,
  args: Uint8Array = new Uint8Array(),
): Instruction {
  return {
    programAddress: verifier,
    accounts,
    data: join(discriminator("global", name), args),
  };
}
function args32(n: number, count?: number) {
  const out = new Uint8Array(count === undefined ? 4 : 6),
    v = new DataView(out.buffer);
  v.setUint32(0, n, true);
  if (count !== undefined) v.setUint16(4, count, true);
  return out;
}
export type VerificationStep = { name: string; instructions: Instruction[] };
export async function nextVerificationStep(
  a: VerificationAddresses,
  snapshot: StageSnapshot,
  friRent: bigint,
): Promise<VerificationStep | null> {
  const {
    authority,
    sequence,
    session,
    ood,
    pcs,
    buffer,
    mmcs,
    reduction,
    air,
    fri,
    upload,
    serial,
  } = a;
  const valid = (k: Key) => (snapshot[k] ? checked(snapshot[k]!, k) : null);
  const step = (
    name: string,
    accounts: NonNullable<Instruction["accounts"]>,
    data?: Uint8Array,
  ) => ({ name, instructions: [make(name, accounts, data)] });
  if (!snapshot.session) {
    if (verificationSequence(snapshot.sequence) !== serial)
      throw Error("Verification serial has already been used.");
    return step(
      "begin_verification",
      [
        sign(authority),
        rw(sequence),
        rw(session),
        rw(upload),
        ro(buffer),
        ro(poolProgram),
        ro(system),
      ],
      u64(serial),
    );
  }
  const bound = inspectSession(snapshot.session);
  if (
    bound.authority !== authority ||
    bound.serial !== serial ||
    bound.buffer !== buffer ||
    bound.upload !== upload
  )
    throw Error("Verification session does not match this upload.");
  if (bound.accepted) return null;
  const o = valid("ood");
  if (!o)
    return step("begin_bound_ood", [
      sign(authority),
      rw(session),
      rw(ood),
      ro(buffer),
      ro(system),
    ]);
  if (o.getUint8(o.byteLength - 1) < 8)
    return step("advance_quotient", [rw(ood)]);
  const p = valid("pcs");
  if (!p)
    return step("begin_bound_pcs", [
      sign(authority),
      rw(session),
      ro(ood),
      rw(pcs),
      ro(buffer),
      ro(system),
    ]);
  const cursor = p.getUint32(108, true);
  if (cursor < p.getUint32(104, true))
    return step(
      "absorb_bound_claims",
      [ro(session), rw(pcs), ro(buffer)],
      args32(cursor),
    );
  if (!p.getUint8(1201)) return step("sample_queries", [rw(pcs)]);
  const m = valid("mmcs");
  if (!m)
    return step("begin_mmcs", [
      sign(authority),
      rw(mmcs),
      ro(session),
      ro(pcs),
      ro(ood),
      ro(buffer),
      ro(system),
    ]);
  const ma = [rw(mmcs), ro(session), ro(pcs), ro(buffer)];
  if (!m.getUint8(164)) return step("scan_mmcs", ma);
  if (m.getUint8(165) < 3) return step("advance_input_mmcs", ma);
  const ac = valid("air");
  if (!ac)
    return step("begin_air", [
      sign(authority),
      sign(air),
      ro(session),
      ro(ood),
      ro(system),
    ]);
  if (!ac.getUint8(ac.byteLength - 1))
    return step(
      "advance_air",
      [rw(air), ro(session), ro(ood), ro(buffer)],
      args32(ac.getUint32(72, true), 1024),
    );
  const r = valid("reduction");
  if (!r)
    return step("begin_reduction", [
      sign(authority),
      rw(reduction),
      ro(session),
      ro(pcs),
      ro(mmcs),
      ro(system),
    ]);
  if (!r.getUint8(104)) {
    const n = r.getUint32(105, true);
    if (n > 87) throw Error("Invalid reduction cursor.");
    const tail = 109 + n * 40 + 1320;
    const phase = r.getUint8(tail) ? 1 + n : 0;
    const cursor =
      phase * 0x1000000 +
      r.getUint8(tail + 1) * 65536 +
      r.getUint16(tail + 2, true);
    return step(
      "advance_reduction",
      [rw(reduction), ro(session), ro(ood), ro(pcs), ro(mmcs), ro(buffer)],
      args32(cursor, phase ? 512 : 256),
    );
  }
  const f = valid("fri");
  if (!f) {
    const create = getCreateAccountInstruction({
      payer: createNoopSigner(authority),
      newAccount: createNoopSigner(fri),
      space: BigInt(stageAccountBytes.fri),
      lamports: friRent,
      programAddress: verifier,
    });
    return {
      name: "begin_fri",
      instructions: [
        create,
        make("begin_fri", [
          sign(authority),
          sign(fri),
          ro(session),
          ro(reduction),
          ro(mmcs),
        ]),
      ],
    };
  }
  const query = f.getUint8(136);
  if (query < 88) {
    const accounts = [
      rw(fri),
      ro(session),
      ro(pcs),
      ro(reduction),
      ro(mmcs),
      ro(buffer),
    ];
    const instructions = [make("advance_fri", accounts, Uint8Array.of(query))];
    if (query < 87)
      instructions.push(
        make("advance_fri", accounts, Uint8Array.of(query + 1)),
      );
    return { name: "advance_fri", instructions };
  }
  if (m.getUint8(165) < 7)
    return step("advance_fri_mmcs", [
      rw(mmcs),
      ro(session),
      ro(pcs),
      ro(fri),
      ro(buffer),
    ]);
  return step("accept_verification", [
    rw(session),
    ro(ood),
    ro(pcs),
    ro(air),
    ro(mmcs),
    ro(reduction),
    ro(fri),
  ]);
}

// Invoke after payout is finalized, or to abandon an attempt whose proof or quote expired.
export async function releaseVerification(
  a: VerificationAddresses,
  s: StageSnapshot,
  uploadExists: boolean,
): Promise<VerificationStep | null> {
  if (s.session) {
    const binding = inspectSession(s.session);
    if (
      binding.authority !== a.authority ||
      binding.serial !== a.serial ||
      binding.buffer !== a.buffer ||
      binding.upload !== a.upload
    )
      throw Error("Verification session does not match this cleanup.");
  }
  // Random signer accounts and PDA checkpoints must belong to this exact
  // session even if the owner has already closed the session itself.
  for (const [key, offset] of [
    ["air", 40],
    ["fri", 40],
    ["mmcs", 8],
    ["reduction", 8],
    ["ood", 8],
    ["pcs", 8],
  ] as const) {
    const existing = s[key];
    if (!existing) continue;
    checked(existing, key);
    if (
      getAddressDecoder().decode(
        existing.data.subarray(offset, offset + 32),
      ) !== a.session
    )
      throw Error("Refusing to close an unrelated verification checkpoint.");
  }
  for (const [key, name] of [
    ["air", "close_air"],
    ["fri", "close_fri"],
    ["reduction", "close_reduction"],
    ["mmcs", "close_mmcs"],
  ] as const) {
    if (s[key]) {
      checked(s[key], key);
      return {
        name,
        instructions: [make(name, [sign(a.authority), rw(a[key])])],
      };
    }
  }
  if (s.ood || s.pcs) {
    const opts = [
      s.ood ? rw(a.ood) : ro(verifier),
      s.pcs ? rw(a.pcs) : ro(verifier),
    ];
    return {
      name: "close_bound_claims",
      instructions: [
        make(
          "close_bound_claims",
          [sign(a.authority), ro(a.session), ...opts],
          u64(a.serial),
        ),
      ],
    };
  }
  if (s.session)
    return {
      name: "close_verification",
      instructions: [
        make("close_verification", [
          sign(a.authority),
          rw(a.session),
          rw(a.upload),
          ro(a.buffer),
          ro(poolProgram),
        ]),
      ],
    };
  if (uploadExists)
    return {
      name: "close_upload",
      instructions: [await closeProofUpload(a.authority, a.buffer)],
    };
  return null;
}
