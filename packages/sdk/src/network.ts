export const mainnetGenesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

export function walletChainForGenesis(genesis: string) {
  if (genesis !== mainnetGenesis) throw Error('This client requires the Solana Mainnet genesis.');
  return 'solana:mainnet' as const;
}
