import {
  address,
  getAddressDecoder,
  getBase58Encoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  signature,
  type Address,
} from '@solana/kit';
import { hexToBytes, publicKey } from './index.ts';
import { chainPool, poolProgram, spentAddress } from './chain.ts';
import { WITHDRAW_DISCRIMINATOR } from './generated-pool/index.ts';
import { createRpcTransport } from './rpc-transport.ts';
import { decodeSpentReceipt, SETTLED_SPEND_BYTES } from './settlement.ts';
import { HURRICASH_VERIFIER_PROBE_PROGRAM_ADDRESS as verificationProgram } from './generated/index.ts';
import type { createPoolRpc } from './rpc.ts';
import type { Directory, Quote } from './relayers.ts';
import type { PoolId } from './index.ts';

export const devnetGenesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const loader = address('BPFLoaderUpgradeab1e11111111111111111111111');
const finalized = { commitment: 'finalized' } as const;
export type DevnetAdmission = {
  poolSlot: number;
  verifierSlot: number;
  payoutSignature: string;
  payoutSlot: number;
  nullifier: string;
  proofBytes: number;
  worker: string;
  recipient: string;
  feeLamports: string;
};
export function readAdmission(raw: string): DevnetAdmission {
  const a = JSON.parse(raw);
  if (
    !a ||
    ![a.poolSlot, a.verifierSlot, a.payoutSlot].every((n) => Number.isSafeInteger(n) && n > 0) ||
    a.payoutSlot < Math.max(a.poolSlot, a.verifierSlot) ||
    typeof a.nullifier !== 'string' ||
    !/^[0-9a-f]{96}$/.test(a.nullifier) ||
    typeof a.feeLamports !== 'string' ||
    !/^(2[5-9]|3[0-5])000$/.test(a.feeLamports) ||
    address(a.worker) === address(a.recipient) ||
    !Number.isSafeInteger(a.proofBytes) ||
    a.proofBytes <= 240 ||
    a.proofBytes > 4 * 1024 * 1024 + 240
  )
    throw Error('The public Devnet release evidence is incomplete.');
  signature(a.payoutSignature);
  return a;
}

type Account = { executable: boolean; owner: string; data: [string, string] };
type Snapshot = { context: { slot: number }; value: (Account | null)[] };
type Tx = {
  slot: number;
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
  };
  transaction: {
    signatures: string[];
    message: {
      accountKeys: string[];
      instructions: { programIdIndex: number; accounts: number[]; data: string }[];
    };
  };
};
const decode = (row: Account | null, owner: string, executable: boolean) => {
  if (!row || row.owner !== owner || row.executable !== executable || row.data[1] !== 'base64')
    throw Error('Devnet returned an unexpected program or payout account.');
  return Uint8Array.from(getBase64Encoder().encode(row.data[0]));
};
const deploymentAddress = async (program: Address) =>
  (await getProgramDerivedAddress({ programAddress: loader, seeds: [publicKey(program)] }))[0];

function verifyProgram(
  program: Account | null,
  data: Account | null,
  expected: Address,
  slot: number,
) {
  const p = decode(program, loader, true),
    d = decode(data, loader, false);
  if (
    p.length !== 36 ||
    new DataView(p.buffer).getUint32(0, true) !== 2 ||
    getAddressDecoder().decode(p, 4) !== expected ||
    d.length < 49 ||
    d[45] !== 0x7f ||
    d[46] !== 0x45 ||
    d[47] !== 0x4c ||
    d[48] !== 0x46 ||
    new DataView(d.buffer).getUint32(0, true) !== 3 ||
    new DataView(d.buffer).getBigUint64(4, true) !== BigInt(slot)
  )
    throw Error(
      'The Devnet programs have changed since this release. Reload after the release is updated.',
    );
}

// The release process verifies both complete binaries. A loader upgrade changes the
// ProgramData slot; subsequent signers can cheaply recheck the deployed revision.
export async function verifyDevnetAdmission(
  rpc: string | readonly string[],
  a: DevnetAdmission,
  currentSlot: number,
  force = false,
) {
  const urls = typeof rpc === 'string' ? [rpc] : rpc;
  if (
    !Number.isSafeInteger(currentSlot) ||
    currentSlot < 0 ||
    !urls.length ||
    urls.some((url) => new URL(url).protocol !== 'https:')
  )
    throw Error('A public Devnet release requires a finalized slot and HTTPS RPC endpoints.');
  const client = createRpcTransport(urls, devnetGenesis);
  const identity = JSON.stringify([urls, a]);
  if (!force && lastCheck?.identity === identity && Date.now() - lastCheck.at < 60000) return;
  const payoutVerified = lastCheck?.identity === identity;
  lastCheck = undefined;
  const nullifier = hexToBytes(a.nullifier);
  const [pool, poolData, verifierData] = await Promise.all([
    chainPool(devnetGenesis, '0.01'),
    deploymentAddress(poolProgram),
    deploymentAddress(verificationProgram),
  ]);
  const spent = await spentAddress(pool.key, nullifier);
  const minContextSlot = Math.max(currentSlot, a.poolSlot, a.verifierSlot, a.payoutSlot);
  const snap = await client.request<Snapshot>('getMultipleAccounts', [
    [poolProgram, poolData, verificationProgram, verifierData, spent],
    {
      ...finalized,
      encoding: 'base64',
      dataSlice: { offset: 0, length: SETTLED_SPEND_BYTES },
      minContextSlot,
    },
  ]);
  if (
    !Number.isSafeInteger(snap.context.slot) ||
    snap.context.slot < minContextSlot ||
    snap.value.length !== 5
  )
    throw Error('The Devnet RPC has not reached the release slot.');
  verifyProgram(snap.value[0], snap.value[1], poolData, a.poolSlot);
  verifyProgram(snap.value[2], snap.value[3], verifierData, a.verifierSlot);
  const receipt = decodeSpentReceipt(
    decode(snap.value[4], poolProgram, false),
    pool.key,
    nullifier,
    10000000n,
    BigInt(snap.context.slot),
  );
  if (
    receipt.kind !== 'payout' ||
    receipt.settlementSlot !== String(a.payoutSlot) ||
    receipt.feeRecipient !== a.worker ||
    receipt.recipient !== a.recipient ||
    receipt.feeLamports !== a.feeLamports
  )
    throw Error('The public Devnet qualification payout is unconfirmed.');
  if (!payoutVerified) {
    const tx = await client.request<Tx | null>('getTransaction', [
      a.payoutSignature,
      { ...finalized, encoding: 'json', maxSupportedTransactionVersion: 1 },
    ]);
    if (
      !tx ||
      tx.slot !== a.payoutSlot ||
      tx.meta?.err !== null ||
      tx.transaction.signatures[0] !== a.payoutSignature
    )
      throw Error('The Devnet qualification transaction does not match its payout.');
    const message = tx.transaction.message,
      loaded = tx.meta.loadedAddresses;
    const keys = [...message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
    const matches = message.instructions.some((ix) => {
      if (
        keys[0] !== a.worker ||
        keys[ix.accounts[0]] !== a.worker ||
        keys[ix.programIdIndex] !== poolProgram ||
        keys[ix.accounts[1]] !== pool.key ||
        keys[ix.accounts[2]] !== pool.vault ||
        keys[ix.accounts[4]] !== spent ||
        keys[ix.accounts[8]] !== a.recipient ||
        keys[ix.accounts[9]] !== a.worker
      )
        return false;
      const bytes = getBase58Encoder().encode(ix.data);
      if (
        bytes.length !== 72 ||
        !WITHDRAW_DISCRIMINATOR.every((b, i) => b === bytes[i]) ||
        !nullifier.every((b, i) => b === bytes[i + 8])
      )
        return false;
      const wire = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return (
        wire.getBigUint64(56, true) === BigInt(a.feeLamports) &&
        wire.getBigUint64(64, true) === BigInt(receipt.expirySlot)
      );
    });
    const delta = (account: string) => {
      const index = keys.indexOf(account);
      const before = tx.meta.preBalances[index],
        after = tx.meta.postBalances[index];
      if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after))
        throw Error('Invalid payout balances.');
      return BigInt(after) - BigInt(before);
    };
    const fee = BigInt(a.feeLamports),
      nominal = BigInt(receipt.denominationLamports);
    if (
      !matches ||
      !Number.isSafeInteger(tx.meta.fee) ||
      tx.meta.fee <= 0 ||
      delta(pool.vault) !== -nominal ||
      delta(a.recipient) !== nominal - fee ||
      delta(spent) <= 0n ||
      delta(a.worker) !== fee - BigInt(tx.meta.fee) - delta(spent)
    )
      throw Error('The Devnet qualification transaction does not match its payout.');
  }
  lastCheck = { identity, at: Date.now() };
}
let lastCheck: { identity: string; at: number } | undefined;

export async function checkSponsorship(
  quote: Quote,
  pool: string,
  packetBytes: number,
  expiry: number,
) {
  const endpoint = new URL(quote.endpoint);
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error('The registered relayer endpoint is invalid.');
  endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/v1/withdrawals/estimate';
  endpoint.search = new URLSearchParams({
    pool,
    packetBytes: String(packetBytes),
    expiry: String(expiry),
  }).toString();
  const response = await fetch(endpoint, {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('The relayer has no sponsorship estimate for this proof.');
  const estimate = await response.json();
  if (
    estimate.worker !== quote.worker ||
    estimate.feeBps !== quote.feeBps ||
    estimate.feeLamports !== quote.feeLamports ||
    estimate.eligible !== true
  )
    throw new Error('The relayer cannot sponsor this proof under the selected terms.');
  return estimate as {
    refundableRentLamports?: string;
    irreversibleAllowanceLamports?: string;
    minimumBalanceLamports?: string;
  };
}

export function hasSponsorshipBalance(
  estimate: Awaited<ReturnType<typeof checkSponsorship>>,
  reserve: string | null,
  balance: string,
  bufferRent: bigint,
) {
  const { refundableRentLamports, irreversibleAllowanceLamports, minimumBalanceLamports } =
    estimate;
  const amount = (value?: string | null): value is string =>
    typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
  if (
    !amount(refundableRentLamports) ||
    !amount(irreversibleAllowanceLamports) ||
    !amount(minimumBalanceLamports) ||
    !amount(reserve) ||
    !amount(balance)
  )
    return false;
  const minimum = BigInt(minimumBalanceLamports);
  return (
    BigInt(refundableRentLamports) >= bufferRent &&
    minimum ===
      BigInt(refundableRentLamports) + BigInt(irreversibleAllowanceLamports) + BigInt(reserve) &&
    BigInt(balance) >= minimum
  );
}

export function isRegisteredQuote(directory: Directory, quote: Quote, selected: string) {
  const operator = directory.operators.find((o) => o.address === selected);
  return (
    !!operator?.eligible &&
    directory.genesis === devnetGenesis &&
    quote.genesis === devnetGenesis &&
    directory.registry === quote.registry &&
    quote.relayer === selected &&
    operator.worker === quote.worker &&
    operator.feeBps === quote.feeBps &&
    operator.endpoint === quote.endpoint
  );
}
export async function checkDevnetDepositFundingForPool(
  node: ReturnType<typeof createPoolRpc>,
  admission: DevnetAdmission,
  id: PoolId,
  slot: number,
) {
  // FRI openings vary by note. Ask the worker to price a larger packet than the measured proof.
  const bytes = Math.min(admission.proofBytes + 65536, 4 * 1024 * 1024 + 240);
  const [directory, bufferRent] = await Promise.all([
    node.directory(),
    node.rpc
      .getMinimumBalanceForRentExemption(BigInt(bytes), { commitment: 'finalized' })
      .send({ abortSignal: AbortSignal.timeout(20000) }),
  ]);
  for (const operator of directory.operators) {
    if (!operator.eligible) continue;
    try {
      const terms = await node.quote(id, operator.address);
      if (isRegisteredQuote(directory, terms, operator.address)) {
        const estimate = await checkSponsorship(terms, id, bytes, slot + 1000000);
        if (
          hasSponsorshipBalance(
            estimate,
            directory.reserveLamports,
            operator.operatingLamports,
            bufferRent,
          )
        )
          return;
      }
    } catch {
      // Another registered worker can still fund this denomination.
    }
  }
  throw Error('Deposits are paused while no relayer can fund a withdrawal from this pool.');
}
