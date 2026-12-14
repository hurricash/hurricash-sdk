# Hurricash SDK

TypeScript clients for Hurricash SOL pools on Solana. Use [Classic](packages/classic) for v2 notes. The [base SDK](packages/sdk) provides RPC routing, account codecs, relayer registry support and the original v1 note format.

## Verify the checkout

Use Node.js 24 or later and npm. The two packages resolve to local workspaces. This checkout does not require a private npm registry or a wallet.

```sh
git clone https://github.com/hurricash/hurricash-sdk.git
cd hurricash-sdk
npm ci --ignore-scripts
npm run typecheck
npm run check:artifacts
npm test
```

The artifact check compares SHA-256 digests and exports the verification key from the proving key. The Classic tests generate and verify a proof locally. The v1 fixtures under `verification/` use deterministic test data.

## Derive a pool address offline

Run this example from the repository root. It derives the Devnet address of the 1 SOL pool without contacting a node.

```sh
node --import tsx --input-type=module <<'JS'
import { classicContext, classicDevnetGenesis } from '@hurricash/classic/chain';
const pool = await classicContext(classicDevnetGenesis, '1');
console.log(pool.pool, pool.amount.toString(), 'lamports');
JS
```

## Integration

| Module | Purpose |
| --- | --- |
| [Classic](packages/classic/README.md) | Note creation, membership proofs, verification and wire format |
| [Chain](packages/classic/src/chain.ts) | Program verification, account reads and instructions |
| [Registration](packages/classic/src/registration.ts) | Operator registration and stake management |
| [Availability](packages/classic/src/availability.ts) | Signed worker challenges |
| [Wallet guards](packages/classic/src/wallet-guards.ts) | Validation of wallet transaction changes |
| [RPC](packages/sdk/src/rpc.ts) | Genesis checks and endpoint selection |

The [release files](releases) identify the expected Classic and registry program deployments on each network. Validate the selected file with `parseClassicPin` and check the deployed program accounts with `assertClassicRelease` before signing. A program upgrade requires a new verified pin.

Keep note contents on the client. Anyone who obtains a funded note can use it. Use the matching network and note version throughout the withdrawal.

[User guides](https://github.com/hurricash/hurricash-docs) · [Interface](https://github.com/hurricash/hurricash-interface) · [Relayer](https://github.com/hurricash/hurricash-relayer)
