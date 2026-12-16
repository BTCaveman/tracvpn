// TNK amounts. MSB stores balances in base units with 18 decimals; everything internal is a BigInt of base units.
import { decimalStringToBigInt, bigIntToDecimalString } from 'trac-msb/src/utils/amountSerialization.js';

export const DECIMALS = 18;

/** Base units for a decimal TNK string ("1.5" -> 1500000000000000000n). Throws on anything else. */
export function units(value) {
  if (typeof value !== 'string' || !/^\d{1,21}(\.\d{1,18})?$/.test(value)) {
    throw new Error(`Not a TNK amount: ${JSON.stringify(value)}`);
  }
  return decimalStringToBigInt(value, DECIMALS);
}

/** Decimal TNK string for base units, without trailing zeros (1500000000000000000n -> "1.5"). */
export function tnk(value) {
  if (typeof value !== 'bigint' || value < 0n) throw new Error('tnk() needs a non-negative BigInt.');
  const text = bigIntToDecimalString(value, DECIMALS);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

/** Base units from an RPC decimal-integer string ("30000000000000000"), or null when malformed. */
export function parseUnits(raw) {
  return typeof raw === 'string' && /^\d{1,40}$/.test(raw) ? BigInt(raw) : null;
}
