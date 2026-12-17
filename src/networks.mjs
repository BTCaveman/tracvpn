// Payment networks. A plan is paid on one of them; quotes, locks, the directory topic and the spending limit are per
// network, and an exit only honours locks on the network its quotes name.
//
//   ethereum  TAP (an ERC-20) on Ethereum mainnet, escrowed in the TapEthHTLC contract. The default: it works today.
//   sepolia   the same contract and a test TAP token on Ethereum's Sepolia test network (no value; for testing).
//   mainnet   TNK on Trac Network mainnet, native HTLC (needs an MSB 0.3 RPC; not served publicly yet).
//   testnet   TNK on Trac Network testnet, native HTLC.
//
// On Ethereum, time is counted in 15-block epochs (15 x 12 s = 180 s, the same length as an MSB epoch), so every plan
// length, claim window and grace period in plans.mjs means the same wall-clock time on every network. Missed slots
// make Ethereum epochs a little longer, never shorter: plans run long, not short.
//
// Contract and token addresses are pinned here, in code. A config file or an RPC can never change where money goes.

export const BLOCKS_PER_EPOCH = 15n;

export const NETWORKS = Object.freeze({
  ethereum: Object.freeze({
    id: 'ethereum', label: 'Ethereum', kind: 'evm', net: 'eth', real: true, chainId: 1n,
    token: Object.freeze({ symbol: 'TAP', decimals: 18, address: '0x5e7f6e008c6d9d7ad4c7eb75bd4ce62864cc7454' }),
    gasToken: 'ETH', htlc: '0xc6df985b9a20bc7e645c1abc847f732e53d6e815', explorer: 'https://etherscan.io', recordFromBlock: 26_648_000, // 17 Dec 2026, before TracVPN's first plan payment on Ethereum
    // Free public endpoints, used one at a time in this order (the person's own RPC, when set, always comes first).
    publicRpcs: Object.freeze(['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://rpc.mevblocker.io', 'https://cloudflare-eth.com']),
  }),
  sepolia: Object.freeze({
    id: 'sepolia', label: 'Sepolia (test)', kind: 'evm', net: 'sepolia', real: false, chainId: 11155111n,
    token: Object.freeze({ symbol: 'TAP', decimals: 18, address: '0xf271d75eb196b2600e186447723bc8862f0c1fb2' }),
    gasToken: 'ETH', htlc: '0x9046c72d262f97ddec5f33bdb749184791bc5ba8', explorer: 'https://sepolia.etherscan.io', recordFromBlock: 12_140_000,
    publicRpcs: Object.freeze(['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.drpc.org', 'https://sepolia.gateway.tenderly.co']),
  }),
  mainnet: Object.freeze({ id: 'mainnet', label: 'Trac mainnet', kind: 'trac', net: 'trac', real: true, token: Object.freeze({ symbol: 'TNK', decimals: 18 }), gasToken: 'TNK', explorer: null }),
  testnet: Object.freeze({ id: 'testnet', label: 'Trac testnet', kind: 'trac', net: 'testtrac', real: false, token: Object.freeze({ symbol: 'TNK', decimals: 18 }), gasToken: 'TNK', explorer: null }),
});

export const DEFAULT_NETWORK = 'ethereum';

/** The network record for an id ("ethereum", "sepolia", "mainnet", "testnet"). Throws on anything else. */
export function networkOf(id) {
  if (typeof id !== 'string' || !Object.hasOwn(NETWORKS, id)) throw new Error(`network must be one of ${Object.keys(NETWORKS).join(', ')} (got "${id}").`);
  return NETWORKS[id];
}

export const isEvm = network => networkOf(typeof network === 'string' ? network : network.id).kind === 'evm';

/** The network whose `net` tag (as signed into quotes) is `net`, or null. */
export const networkByNet = net => Object.values(NETWORKS).find(n => n.net === net) ?? null;

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const isEvmAddress = value => typeof value === 'string' && EVM_ADDRESS.test(value);
