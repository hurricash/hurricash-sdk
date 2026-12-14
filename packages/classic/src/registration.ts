import { minimumStakeTokens, signatureFeeLamports } from './policy.ts';
import { address, getAddressDecoder, getBase64Encoder, isOffCurveAddress, type Address } from '@solana/kit';
import { formatUnits, tokenAccount, type Directory } from '@hurricash/sdk/relayers';
import type { createPoolRpc } from '@hurricash/sdk/rpc';

const system = '11111111111111111111111111111111';
const decode = getAddressDecoder();

export function registrationEndpoint(input: string) {
  let url: URL;
  try { url = new URL(input); } catch { throw Error('Enter a public HTTPS endpoint.'); }
  if (!input.startsWith('https://') || !/^[\x21-\x7E]{9,160}$/.test(input) ||
      /[?#@\\]/.test(input) || url.username || url.password || url.protocol !== 'https:' ||
      !url.hostname || url.hostname === 'localhost' || url.hostname.endsWith('.localhost') ||
      /^(127\.|0\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(url.hostname))
    throw Error('Use a public HTTPS URL up to 160 characters without credentials, a query or a fragment.');
  return input;
}

// Read the same associated account the staking instruction will debit. The
// Token and Token-2022 account layouts share the first 165 bytes.
export function hurriBalance(bytes: Uint8Array, mint: Address, owner: Address) {
  if (bytes.length < 165 || decode.decode(bytes.subarray(0, 32)) !== mint ||
      decode.decode(bytes.subarray(32, 64)) !== owner || bytes[108] !== 1)
    throw Error('The HURRI token account is missing, frozen or belongs to a different wallet.');
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(64, true);
}

export async function checkRegistration(
  node: Pick<ReturnType<typeof createPoolRpc>, 'rpc'>,
  list: Directory, owner: Address, worker: Address, amount: bigint,
  action: 'Stake' | 'Unstake' | 'Update',
) {
  if (list.stakingMode !== 'required' || !list.mint || !list.tokenProgram ||
      list.decimals === null || !list.reserveLamports || list.requiredStake !== Number(minimumStakeTokens))
    throw Error('Public registration is not open on this network.');
  if (action !== 'Unstake' && (worker === owner || worker === system || isOffCurveAddress(worker)))
    throw Error('Choose a separate worker wallet that can sign transactions.');
  const mint = address(list.mint);
  const source = await tokenAccount(mint, owner, address(list.tokenProgram));
  const result = await node.rpc.getMultipleAccounts([source, worker], {
    commitment: 'finalized', encoding: 'base64', dataSlice: { offset: 0, length: 165 },
  }).send({ abortSignal: AbortSignal.timeout(15000) });
  const [ata, operating] = result.value;
  if (action !== 'Unstake') {
    const funding = BigInt(list.reserveLamports) + signatureFeeLamports;
    if (!operating || operating.executable || operating.owner !== system ||
        operating.space !== 0n || operating.lamports < funding)
      throw Error('Fund the worker wallet with at least ' + formatUnits(funding, 9) + ' SOL for the reserve and one signature.');
  }
  if (action === 'Update') return;
  if (!ata || ata.executable || ata.owner !== list.tokenProgram)
    throw Error('Open the associated HURRI token account in your operator wallet first.');
  const held = hurriBalance(Uint8Array.from(getBase64Encoder().encode(ata.data[0])), mint, owner);
  if (action === 'Stake' && held < amount)
    throw Error('Your operator wallet has ' + formatUnits(held, list.decimals) + ' HURRI available. Reduce the amount or fund this wallet.');
}
