import { address, type LegacyCompiledTransactionMessage, type ReadonlyUint8Array } from '@solana/kit';
import { classicProgram } from './chain.ts';

// Immutable Mainnet deployment, slot 294179293. Phantom adds these checks after preview.
export const lighthouseProgram = address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
const compute = 'ComputeBudget111111111111111111111111111111';
const system = '11111111111111111111111111111111';

// Lighthouse AssertAccountInfo (5) and AssertAccountInfoMulti (6). Only accept the
// native SOL fields. Each comparison must end on a field boundary, including the last.
function nativeAssertions(data: ReadonlyUint8Array) {
  const [kind, log] = data;
  // Exclude log modes that invoke the Noop program.
  if ((kind !== 5 && kind !== 6) || ![0, 1, 2, 4, 5].includes(log)) return false;
  let offset = 2;
  // A bounded batch has a single-byte compact length.
  const count = kind === 5 ? 1 : data[offset++];
  if (!count || count > 8) return false;
  for (let i = 0; i < count; i++) {
    switch (data[offset++]) {
      case 0: // Lamports
      case 1: // DataLength
        offset += 8;
        if (offset >= data.length || data[offset++] > 5) return false;
        break;
      case 2: // Owner
        offset += 32;
        if (offset >= data.length || data[offset++] > 1) return false;
        break;
      case 3: // KnownOwner, System Program
        if (data[offset++] !== 0 || offset >= data.length || data[offset++] > 1) return false;
        break;
      default:
        return false;
    }
  }
  return offset === data.length;
}

// Both the browser and the RPC must recognize the same narrow extension to a v2
// payment. The wallet's signed bytes, including every assertion, go to preflight.
export function hasValidWalletGuards(message: LegacyCompiledTransactionMessage) {
  const { staticAccounts: keys, header, instructions } = message;
  const firstReadOnly = keys.length - header.numReadonlyNonSignerAccounts;
  if (header.numSignerAccounts !== 1 || header.numReadonlySignerAccounts !== 0 ||
      firstReadOnly < 1 || new Set(keys).size !== keys.length) return false;
  const readonly = new Set<string>(keys.slice(firstReadOnly));
  if (readonly.size !== 4 || !readonly.has(lighthouseProgram) || !readonly.has(classicProgram) ||
      !readonly.has(compute) || !readonly.has(system)) return false;

  const payments = instructions.filter(ix => keys[ix.programAddressIndex] === classicProgram);
  if (payments.length !== 1) return false;
  const payment = payments[0];
  const accounts = payment.accountIndices ?? [];
  const data = payment.data;
  if (accounts[0] !== 0 || keys[accounts[accounts.length - 1]] !== system) return false;
  const deposit = data?.[0] === 1 && data.length === 33 && accounts.length === 5;
  // The self-submitted payout has one recipient, no relayer accounts and a zero u64 fee.
  const withdrawal = data?.[0] === 2 && data.length === 337 && accounts.length === 6 &&
    accounts[3] === accounts[4] && data.subarray(65, 73).every(v => v === 0);
  if (!deposit && !withdrawal) return false;

  const writable = new Set(accounts.slice(0, -1));
  if (writable.size !== firstReadOnly || [...writable].some(i => i >= firstReadOnly)) return false;

  let guards = 0;
  for (const ix of instructions) {
    const program = keys[ix.programAddressIndex];
    if (program === classicProgram) continue;
    if (program === compute && !ix.accountIndices?.length) continue;
    if (program !== lighthouseProgram || ix.accountIndices?.length !== 1 ||
        !writable.has(ix.accountIndices[0]) || !ix.data || !nativeAssertions(ix.data)) return false;
    guards++;
  }
  return guards > 0;
}
