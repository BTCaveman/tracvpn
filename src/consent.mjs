// The money check shared by the MCP tools and the owner dashboard: confirmTnk must equal what the call moves now.
import { units } from './units.mjs';

/** confirmTnk must equal what the call would move right now. The daemon checks it again when it pays. */
export async function checkConsent(call, method, args) {
  if (!['buy', 'renew', 'refund', 'tip'].includes(method)) return;
  if (args.confirmTnk === undefined) throw new Error('This tool moves TNK. Show the full cost to the user and pass the approved amount as confirmTnk.');
  let expected;
  if (method === 'tip') expected = (await call('tipQuote', { exit: args.exit, to: args.to ?? 'operator', amount: args.amount })).totalTnk;
  else if (method === 'buy') expected = (await call('quote', { exit: args.exit, plan: args.plan, devices: args.devices ?? [] })).totalTnk;
  else if (method === 'renew') {
    const { plans } = await call('plans', {});
    const p = plans.find(x => x.planId === args.planId);
    if (!p) throw new Error('That is not one of the user\'s plans.');
    expected = (await call('quote', { exit: p.exitKey, plan: p.plan })).totalTnk;
  } else expected = (await call('refundQuote', { target: args.target ?? 'all' })).refundTnk;
  let same = false;
  try { same = units(String(args.confirmTnk)) === units(String(expected)); } catch {}
  if (!same) throw new Error(`confirmTnk ${args.confirmTnk} does not match the ${expected} TNK this would move. Show the user the new amount and ask again.`);
}
