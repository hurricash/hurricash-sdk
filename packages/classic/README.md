# Hurricash Classic SDK

Classic v2 uses the Semaphore v4 circuit for Groth16 membership proofs on BN254. The client derives a fresh Semaphore identity from each withdrawal note. The public verification key has four inputs, in the order Merkle root, nullifier, withdrawal message and pool scope.

## Build and verify

Run these commands from the workspace root.

```sh
npm ci --ignore-scripts
npm run check:artifacts --workspace @hurricash/classic
npm run test:classic
```

The artifact check hashes both production files and exports the verification key directly from the proving key. It compares the result to the version used by the SDK. The circuit, proving key, upstream release and checksums are pinned in [the manifest](artifacts/manifest.json). Semaphore shipped these keys with its [v4.13.0 release](https://github.com/semaphore-protocol/semaphore/releases/tag/v4.13.0).

## Create a note and prove a withdrawal

```ts
import { makeClassicNote } from '@hurricash/classic';
import { classicContext } from '@hurricash/classic/chain';
import { loadProverArtifacts, proveWithdrawal, verifyWithdrawal } from '@hurricash/classic/prover';

const context = await classicContext(genesis, '1');
const note = await makeClassicNote(context);
// Back up note.text privately, then deposit note.commitment into context.pool.

const artifacts = await loadProverArtifacts({ wasm: wasmUrl, zkey: zkeyUrl });
const payout = { recipient, feeRecipient, feeLamports: 3_000_000n, expirySlot };
const withdrawal = await proveWithdrawal(note.text, finalizedLeaves, payout, artifacts);
const valid = await verifyWithdrawal(context, payout, withdrawal);
```

Read `finalizedLeaves` from the commitment pages of that pool in insertion order. In Node, pass the two local files as `Uint8Array` values instead of calling the URL loader. Proving checks both file digests before using the note. The proving operation runs locally after the files and leaves have been loaded. The relayer receives the public payout, root, nullifier and proof.

## Wire format

The pool uses a fixed tree of 65,536 leaves. An empty leaf is field zero. All 16 levels use Poseidon over two ordered children. The circuit witness carries all 16 siblings. Its nullifier is Poseidon over the pool scope followed by the identity secret scalar.

The pool context concatenates the decoded genesis hash, program address, pool PDA and denomination in lamports. Each address is 32 bytes. All amounts and slots use unsigned 64-bit little-endian encoding. SHA-256 digests used as public inputs take the first 31 bytes interpreted as an unsigned big-endian integer.

| Public input | Source |
| --- | --- |
| Merkle root | Fixed-depth Poseidon tree |
| Nullifier | Pool scope and note secret scalar |
| Message | ASCII `HURRICASH/CLASSIC/WITHDRAW/V2`, context, recipient, fee recipient, fee and expiry slot |
| Scope | ASCII `HURRICASH/CLASSIC/SCOPE/V2` and context |

The proof contains eight 32-byte big-endian base-field elements. Their order is A.x, −A.y, B.x.c1, B.x.c0, B.y.c1, B.y.c0, C.x, C.y. Negation uses the BN254 base-field modulus. Public inputs use the scalar modulus.

## Third-party sources

The browser and CLI releases include the notices and source archive in `third-party/`. Rebuild that archive with `python3 packages/classic/scripts/third-party-sources.py`. The script verifies each upstream source digest, retains the original license texts and emits a reproducible archive. Generated test vectors and dependency caches are excluded. Immutable references to the complete upstream repositories and package releases appear in [sources.json](third-party/sources.json).
