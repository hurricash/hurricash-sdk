export type PublicRpcCluster = 'devnet' | 'mainnet';

/** Credential-free endpoints checked in verification/results/public-rpc-endpoints.json. */
export const PUBLIC_SOLANA_RPC_ENDPOINTS = {
  devnet: [
    'https://api.devnet.solana.com',
    'https://solana-devnet.gateway.tatum.io',
  ],
  mainnet: [
    'https://solana-rpc.publicnode.com',
    'https://solana.api.pocket.network',
    'https://solana-mainnet.gateway.tatum.io',
  ],
} as const satisfies Readonly<Record<PublicRpcCluster, readonly string[]>>;

/** Pacing for published anonymous URLs, shared by reads and cluster checks. */
export function publicRpcRateLimit(
  url: URL,
): { bucket: string; minimumIntervalMs: number } | undefined {
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.pathname !== '/'
  )
    return;
  if (
    url.host === 'solana-devnet.gateway.tatum.io' ||
    url.host === 'solana-mainnet.gateway.tatum.io'
  )
    return { bucket: 'tatum-public', minimumIntervalMs: 12_100 };
  if (
    [
      'api.devnet.solana.com',
      'api.mainnet.solana.com',
      'api.mainnet-beta.solana.com',
    ].includes(url.host)
  )
    return { bucket: url.origin, minimumIntervalMs: 320 };
  if (url.host === 'solana.api.pocket.network')
    return { bucket: 'pocket-public', minimumIntervalMs: 32 };
}
