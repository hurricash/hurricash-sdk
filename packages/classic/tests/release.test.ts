import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { address, getProgramDerivedAddress, type Address } from "@solana/kit";
import { publicKey } from "@hurricash/sdk";
import { poolProgram } from "@hurricash/sdk/chain";
import {
  assertClassicRelease,
  classicProgram,
  classicMainnetGenesis,
  classicPools,
  classicContext,
  classicReleaseFromArtifacts,
  parseClassicPin,
} from "@hurricash/classic/chain";

const genesis = classicMainnetGenesis;
const loader = address("BPFLoaderUpgradeab1e11111111111111111111111");
const authority = address("GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq");
const elf = Uint8Array.of(0x7f, 69, 76, 70, 23, 40, 181);
const elfs = { classic: elf, registry: elf };
const sha = (buf: Uint8Array) => createHash("sha256").update(buf).digest("hex");
function account(raw: Buffer, executable: boolean) {
  return {
    owner: loader,
    executable,
    space: BigInt(raw.length),
    data: [raw.toString("base64"), "base64"],
  };
}
async function fixture() {
  const program = async (id: Address, slot: number, mutable: boolean) => {
    const [key] = await getProgramDerivedAddress({
      programAddress: loader,
      seeds: [publicKey(id)],
    });
    const link = Buffer.alloc(36);
    link.writeUInt32LE(2);
    link.set(publicKey(key), 4);
    const data = Buffer.alloc(45 + elf.length + 8);
    data.writeUInt32LE(3);
    data.writeBigUInt64LE(BigInt(slot), 4);
    data[12] = Number(mutable);
    data.set(publicKey(authority), 13);
    data.set(elf, 45);
    return { keys: [id, key], link, data };
  };
  const v2 = await program(classicProgram, 12, true),
    v1 = await program(poolProgram, 13, false);
  const keys = [...v2.keys, ...v1.keys];
  const node = {
    rpc: {
      getGenesisHash: () => ({ send: async () => genesis }),
      getMultipleAccounts: (requested: Address[]) => ({
        send: async () => {
          assert.deepEqual(requested, keys);
          return {
            context: { slot: 18n },
            value: [
              account(v2.link, true),
              account(v2.data, false),
              account(v1.link, true),
              account(v1.data, false),
            ],
          };
        },
      }),
    },
  } as unknown as Parameters<typeof assertClassicRelease>[0];
  return { node, v1, v2 };
}

test("the two executable pins include zero-filled capacity and mutable or revoked authorities", async () => {
  const { node, v1, v2 } = await fixture();
  const pin = await classicReleaseFromArtifacts(node, genesis, elfs);
  assert.deepEqual(pin, {
    genesis,
    slot: 12,
    sha256: sha(v2.data.subarray(45)),
    authority,
    registry: { slot: 13, sha256: sha(v1.data.subarray(45)), authority: null },
  });
  await assertClassicRelease(node, pin);
  for (const field of ["slot", "sha256", "authority", "registry"]) {
    const altered = { ...pin };
    delete altered[field as keyof typeof altered];
    assert.throws(() => parseClassicPin(altered));
  }
  for (const change of [
    { slot: 11 },
    { sha256: "a".repeat(64) },
    { authority: null },
  ]) {
    await assert.rejects(assertClassicRelease(node, { ...pin, ...change }));
  }
  for (const change of [
    { slot: 11 },
    { sha256: "a".repeat(64) },
    { authority },
  ]) {
    await assert.rejects(
      assertClassicRelease(node, {
        ...pin,
        registry: { ...pin.registry, ...change },
      }),
    );
  }
  const prod = { ...pin, genesis: classicMainnetGenesis };
  assert.deepEqual(parseClassicPin(prod), prod);
  await assert.rejects(assertClassicRelease(node, { ...prod, genesis: loader }), /network/i);
  assert.throws(() => parseClassicPin({ ...prod, slot: 0 }));
  assert.throws(() => parseClassicPin({ ...prod, registry: { ...prod.registry, slot: 0 } }));
  assert.deepEqual(classicPools(classicMainnetGenesis).map(p => p.id), ["0.1","1","10","25","50","100"]);
  await assert.rejects(classicContext(classicMainnetGenesis, "0.01" as never), /Unknown pool/);
  assert.throws(() => classicPools(loader), /Mainnet/);
});

test("only zero extension is accepted when matching each installed ELF to local bytes", async () => {
  for (const name of ["v1", "v2"] as const) {
    const f = await fixture();
    const pin = await classicReleaseFromArtifacts(f.node, genesis, elfs);
    f[name].data[f[name].data.length - 1] = 1;
    await assert.rejects(
      classicReleaseFromArtifacts(f.node, genesis, elfs),
      /trusted ELF/,
    );
    await assert.rejects(assertClassicRelease(f.node, pin), /pinned release/);
    f[name].data[f[name].data.length - 1] = 0;
    await assert.rejects(
      classicReleaseFromArtifacts(f.node, genesis, {
        ...elfs,
        [name === "v2" ? "classic" : "registry"]: Uint8Array.of(...elf, 0, 2),
      }),
    );
    f[name].data[12] = 2;
    await assert.rejects(assertClassicRelease(f.node, pin), /header/);
  }
});
