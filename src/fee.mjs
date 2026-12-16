// Platform fee. Since 0.4.0 TracVPN takes no fee on plans (FEE_BPS 0): the platform is supported by tips only
// (tracvpn tip --platform). Exits from 0.3 still quote the old 5% (LEGACY_FEE_BPS) to the published recipient, and the
// client still accepts that, so plans can be bought from exits that have not updated yet. The rest of this note
// describes how a fee works when one is charged.
//
// It rides on Trac's native HTLC escrow: the lock carries the fee (`fa`) and its recipient (`fr`) next to the
// operator's price (`am`). On claim the operator gets the full price and the fee goes to the recipient in the same
// operation; on refund the client gets both back. So the fee is paid only when a plan activates.
//
// Unlike a job board, enforcement here is by the paid party: an honest exit refuses to activate a lock whose fee is
// missing or short (see subscription.mjs verifyLock), so a client cannot skip the fee and still get service.

import tracCrypto from 'trac-crypto-api';

export const FEE_BPS = 0n;          // basis points charged by this release's exits: none
export const LEGACY_FEE_BPS = 500n; // what 0.3 exits charge (5%); still accepted from them
const BPS = 10_000n;

// Fee recipient per Trac address prefix (one per network). Both are the same fee key: its trac1… address on mainnet
// (set by the owner) and the same public key re-encoded as testtrac1… on testnet. A null entry disables the fee on
// that network.
export const FEE_RECIPIENTS = Object.freeze({
  testtrac: 'testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt',
  trac: 'trac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gs5h25m7',
});

export const feePercent = (bps = FEE_BPS) => `${Number(bps) / 100}%`;

/** Network prefix of a Trac address ("trac", "testtrac"), or null. */
export const prefixOf = address => /^([a-z]{1,16})1/.exec(address ?? '')?.[1] ?? null;

/** Is this a well-formed Trac address (bech32m checksum, 32-byte key), optionally with the given prefix? */
export function isAddress(address, prefix = null) {
  if (typeof address !== 'string' || address.length > 120) return false;
  if (prefix !== null && prefixOf(address) !== prefix) return false;
  return tracCrypto.address.isValid(address) && tracCrypto.address.canDecode(address);
}

/** Fee recipient for the network an address belongs to, or null when there is none. */
export function feeRecipientFor(address, recipients = FEE_RECIPIENTS) {
  const prefix = prefixOf(address);
  return (prefix && recipients[prefix]) ?? null;
}

/** Fee in base units for a price in base units: FEE_BPS, rounded down, at least 1 unit for a positive price. */
export function feeUnits(priceUnits, bps = FEE_BPS) {
  if (typeof priceUnits !== 'bigint' || priceUnits <= 0n) return 0n;
  if (bps <= 0n) return 0n;
  const fee = priceUnits * bps / BPS;
  return fee > 0n ? fee : 1n;
}
