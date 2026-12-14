/** Wallet Standard labels for the genesis hashes returned by public Solana RPCs. */
export function walletChainForGenesis(genesis: string) {
  switch (genesis) {
    case '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d':
      return 'solana:mainnet';
    case 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG':
      return 'solana:devnet';
    case '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY':
      return 'solana:testnet';
    default:
      return 'solana:localnet';
  }
}
