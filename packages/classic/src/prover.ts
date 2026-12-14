import { bn254 } from '@noble/curves/bn254.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { join } from '@hurricash/sdk';
import { poseidon2 } from 'poseidon-lite/poseidon2';
import { groth16, type Groth16Proof } from 'snarkjs';
import manifest from '../artifacts/manifest.json' with { type: 'json' };
import key from '../artifacts/verification-key.json' with { type: 'json' };
import {
  classicDepth, classicMerklePath, fieldBytes, noteIdentity, openClassicNote, readField,
  withdrawalFields, type ClassicContext, type ClassicTerms,
} from './index.ts';

export type ProverArtifacts = { wasm: Uint8Array; zkey: Uint8Array };
export type ClassicProof = { root: Uint8Array; nullifier: Uint8Array; proof: Uint8Array };

function checkArtifact(name: keyof ProverArtifacts, bytes: Uint8Array) {
  const pin = manifest[name];
  if (!(bytes instanceof Uint8Array) || bytes.length !== pin.bytes || bytesToHex(sha256(bytes)) !== pin.sha256)
    throw Error('Invalid Classic proving artifact: ' + pin.file);
}

export async function loadProverArtifacts(urls: { wasm: string | URL; zkey: string | URL }): Promise<ProverArtifacts> {
  const load = async (name: keyof ProverArtifacts) => {
    const response = await fetch(urls[name], { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw Error('Failed to load ' + manifest[name].file);
    const bytes = new Uint8Array(await response.arrayBuffer());
    checkArtifact(name, bytes);
    return bytes;
  };
  const [wasm, zkey] = await Promise.all([load('wasm'), load('zkey')]);
  return { wasm, zkey };
}

const baseModulus = bn254.fields.Fp.ORDER;

function canonicalBase(n: bigint) {
  if (n < 0n || n >= baseModulus) throw Error('Noncanonical BN254 base field coordinate.');
  return n;
}

function encodeProof({ pi_a, pi_b, pi_c }: Groth16Proof) {
  const ay = canonicalBase(BigInt(pi_a[1]));
  const coordinates = [
    BigInt(pi_a[0]), (baseModulus - ay) % baseModulus,
    BigInt(pi_b[0][1]), BigInt(pi_b[0][0]), BigInt(pi_b[1][1]), BigInt(pi_b[1][0]),
    BigInt(pi_c[0]), BigInt(pi_c[1]),
  ];
  return join(...coordinates.map(n => hexToBytes(canonicalBase(n).toString(16).padStart(64, '0'))));
}

export async function proveWithdrawal(text: string, leaves: readonly Uint8Array[], terms: ClassicTerms,
  artifacts: ProverArtifacts): Promise<ClassicProof> {
  checkArtifact('wasm', artifacts.wasm);
  checkArtifact('zkey', artifacts.zkey);
  const { context, secret, commitment } = await openClassicNote(text);
  try {
    const path = classicMerklePath(leaves, commitment);
    const { scope, message } = withdrawalFields(context, terms);
    const scalar = noteIdentity(context, secret).secretScalar;
    const nullifier = poseidon2([scope, scalar]);
    const { publicSignals, proof } = await groth16.fullProve({
      secret: scalar, merkleProofLength: classicDepth, merkleProofIndex: path.index,
      merkleProofSiblings: path.siblings, scope, message,
    }, artifacts.wasm, artifacts.zkey, undefined, undefined, { singleThread: true });
    const expected = [path.root, nullifier, message, scope];
    if (publicSignals.length !== expected.length || !publicSignals.every((n, i) => BigInt(n) === expected[i]))
      throw Error('Classic prover returned inconsistent public signals.');
    return { root: fieldBytes(path.root), nullifier: fieldBytes(nullifier), proof: encodeProof(proof) };
  } finally {
    secret.fill(0);
  }
}

function vkG1(point: string[]) {
  return bn254.G1.Point.fromAffine({ x: BigInt(point[0]), y: BigInt(point[1]) });
}

function vkG2(point: string[][]) {
  const fp2 = (n: string[]) => ({ c0: BigInt(n[0]), c1: BigInt(n[1]) });
  return bn254.G2.Point.fromAffine({ x: fp2(point[0]), y: fp2(point[1]) });
}

const ic = key.IC.map(vkG1);
const alpha = vkG1(key.vk_alpha_1);
const beta = vkG2(key.vk_beta_2);
const gamma = vkG2(key.vk_gamma_2);
const delta = vkG2(key.vk_delta_2);

export async function verifyWithdrawal(context: ClassicContext, terms: ClassicTerms, withdrawal: ClassicProof): Promise<boolean> {
  try {
    const { proof } = withdrawal;
    if (!(proof instanceof Uint8Array) || proof.length !== 256) return false;
    const { scope, message } = withdrawalFields(context, terms);
    const inputs = [readField(withdrawal.root), readField(withdrawal.nullifier), message, scope];
    let vkInputs = ic[0];
    for (const [i, scalar] of inputs.entries())
      if (scalar !== 0n) vkInputs = vkInputs.add(ic[i + 1].multiplyUnsafe(scalar));
    const word = (i: number) => canonicalBase(BigInt('0x' + bytesToHex(proof.subarray(i * 32, (i + 1) * 32))));
    const aNeg = bn254.G1.Point.fromAffine({ x: word(0), y: word(1) });
    const b = bn254.G2.Point.fromAffine({ x: { c0: word(3), c1: word(2) }, y: { c0: word(5), c1: word(4) } });
    const c = bn254.G1.Point.fromAffine({ x: word(6), y: word(7) });
    const product = bn254.pairingBatch([{ g1: aNeg, g2: b }, { g1: vkInputs, g2: gamma },
      { g1: c, g2: delta }, { g1: alpha, g2: beta }]);
    return bn254.fields.Fp12.eql(product, bn254.fields.Fp12.ONE);
  } catch {
    return false;
  }
}
