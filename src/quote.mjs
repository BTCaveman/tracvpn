// Signed quotes: the terms an exit offers, signed with the exit's key so they bind later.
//
// A client buys against a quote, and the quote travels inside every tranche lock's signed metadata. Exits then check
// a lock against the quote it carries (verified with their own key, or a key of another exit of the same operator),
// never against the operator's current prices or settings. So a price change, a dropped plan, a new payout address
// or a new release can never lock out a plan that was already paid for, and an underpaid lock still fails because
// the signed price is fixed.
//
// The signed message is fixed-order JSON with a domain tag, so a quote signature can never be mistaken for anything
// else the exit key signs (HyperDHT handshakes sign different, binary payloads).
import sodium from 'sodium-native';

export const QUOTE_TAG = 'tracvpn/quote/1';
const SIG_HEX = /^[0-9a-f]{128}$/;

/** The exact bytes a quote signature covers. All fields are required; fr may be null (no platform fee). */
export function quoteBytes({ net, ca, plan, price, bps, fr, n, p, exp }) {
  return Buffer.from(JSON.stringify([QUOTE_TAG, String(net), String(ca), String(plan), String(price), Number(bps), fr ?? null, Number(n), Number(p), String(exp)]));
}

/** Sign quote terms with a HyperDHT/ed25519 secret key (64 bytes). Returns the signature as hex. */
export function signQuote(terms, secretKey) {
  const sig = Buffer.alloc(sodium.crypto_sign_BYTES);
  sodium.crypto_sign_detached(sig, quoteBytes(terms), Buffer.from(secretKey));
  return sig.toString('hex');
}

/** Does `sigHex` sign these terms under one of `publicKeys` (Buffers or hex)? */
export function verifyQuote(terms, sigHex, publicKeys) {
  if (typeof sigHex !== 'string' || !SIG_HEX.test(sigHex)) return false;
  const msg = quoteBytes(terms);
  const sig = Buffer.from(sigHex, 'hex');
  for (const key of publicKeys ?? []) {
    const pk = Buffer.isBuffer(key) ? key : Buffer.from(String(key), 'hex');
    if (pk.length !== sodium.crypto_sign_PUBLICKEYBYTES) continue;
    try { if (sodium.crypto_sign_verify_detached(sig, msg, pk)) return true; } catch {}
  }
  return false;
}
