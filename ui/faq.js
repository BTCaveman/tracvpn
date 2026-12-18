// FAQ: static questions and answers for buyers and exit operators. No API calls; text only.
// In answers, `backticks` become <code>. Keep every answer true to README.md and THREAT_MODEL.md.
import { h, put } from './dom.js';

const BUYER = [
  ['What is TracVPN?',
    'A peer-to-peer VPN. You buy a plan from an exit operator, or use a free exit, and your traffic reaches the internet through their connection. There are no company servers and no accounts: your wallet pays and receives refunds. TracVPN is a community app, not made by or affiliated with Trac Systems.'],
  ['What do I need to start?',
    'For a paid plan on Ethereum: some TAP for the plan and a little ETH for network fees, sent to your wallet address (the wallet button shows it). On real networks, buying is off until you set a spending limit in Settings. A free exit needs no money at all.'],
  ['What does a plan cost?',
    'Each operator sets their own price for a day pass (about 24 hours) and a month (about 30 days). The price is signed by the exit and written into your payment, so it cannot change after you pay. On Ethereum you also pay network fees in ETH, about 300,000 gas for a day pass. The quote shows the full total before you confirm. TracVPN takes no fee.'],
  ['How is my money protected?',
    'Your payment waits in escrow, not with the operator. TracVPN tests two HTTPS sites through the exit before releasing the secret that lets the exit collect it; if the test fails, the secret stays with you. A month is paid as four parts of 7.5 days, each tested first, so an exit that stops working costs you at most one part.'],
  ['Can I get a refund?',
    'Yes, for any part the exit never activated, once its refund time passes: about 1 hour after the first part starts, about 1 day after a later one. Activated parts and network fees are not refundable. Your wallet can refund even if this computer lost its plan records.'],
  ['Something went wrong while paying. What now?',
    'If paying was interrupted (a crash, sleep, a lost connection), buying stays blocked until you choose Recover, or run `tracvpn plans --recover`, so you never pay twice. If only the first part of a month was paid, choose "Pay the remaining parts" on the Plans page once it is active.'],
  ['How do free exits work?',
    'An open free exit lets in anyone with its key. An invite-only one lets in only devices the operator added, so send them your device key first (`tracvpn address`, or ask your agent). Access renews by itself while you are connected. Most free exits have a daily data cap, 1 GB by default.'],
  ['How do I choose an exit?',
    'The Exits page shows each exit\'s load, response time and, on Ethereum, a 90-day record of payments to its operator. Labels are the operators\' own words, and a record is evidence, not a guarantee. Prefer operators you trust, as with any VPN.'],
  ['Which of my traffic goes through TracVPN?',
    'By default, only apps you point at the proxy (SOCKS5 on `127.0.0.1:1080`); everything else uses your normal connection, and browsers can leak your address through WebRTC unless you turn it off (see the README). Everything mode sends all of your computer\'s traffic through the exit instead, except your local network and ping. It needs a small system helper, installed once with an administrator prompt, and an exit that carries UDP. It is tested on Windows and Linux; macOS testing is still pending.'],
  ['What happens if the exit stops answering?',
    'TracVPN retries for about 15 seconds, then brings back your normal, unprotected internet and reconnects when the exit returns. To block all traffic instead, set "If the exit stops answering" to "Keep blocking" in Settings. If TracVPN itself stops, your normal connection returns within about 20 seconds.'],
  ['How do I turn it off in a hurry?',
    'Choose "Only chosen apps" in the Protect row, or Disconnect. In a terminal: `tracvpn disconnect`, or `tracvpn-helper down` if nothing else works (no administrator password needed). Quitting TracVPN or restarting also restores your network.'],
  ['Who can see what?',
    'The exit operator sees your IP address, the sites you visit and anything not encrypted, so use HTTPS. Websites see the exit\'s address instead of yours. Anyone can see on chain that your wallet paid an operator, when and how much. Relays see who connects but cannot read the traffic. TracVPN is not an anonymity network like Tor.'],
  ['Can I use one plan on several devices?',
    'Yes, this device plus up to 2 more, chosen when you pay. Run `tracvpn plans share <planId>` here and `tracvpn plans add <token>` on the other device, or ask your agent.'],
  ['Why do some sites or apps not work?',
    'Exits block mail ports (25, 465, 587), Windows file sharing and common file-sharing ports, and many are IPv4 only. The exit may also be full, or you may have used its daily data cap. Some streaming and banking sites block VPN addresses.'],
  ['What should I back up?',
    'Your wallets and plan store: AgentHub\'s Keys page backs them up. Without the plan store, later parts of a month cannot be activated, though unactivated parts can still be refunded.'],
  ['Can my agent buy plans for me?',
    'Yes, but only for the exact total you approved and within your spending limit, which it changes only to a value you name. Passwords and your own RPC are set in AgentHub, never in chat.'],
];

const PROVIDER = [
  ['What does running an exit mean?',
    'Other people\'s traffic reaches the internet from your connection. Websites, abuse desks and authorities see your IP address, and you are responsible for what you relay. Check your host\'s terms and your local law first, and avoid your home connection.'],
  ['What is a suggested way to provide?', [
    'A setup that keeps the risk off your home and gives buyers a reason to come back:',
    'Rent a VPS whose host allows VPN or proxy exits (ask support first; many allow relays but not exits). Choose plenty of included traffic, your main cost, in a country buyers want.',
    'Install TracVPN, run `tracvpn init` and set a wallet password. Use the server for the exit only, never for your own accounts or browsing.',
    'Send earnings to a payout address in a wallet that is not on the server. Keep only a little ETH there for claims.',
    'Start with free, invite-only access for people you know, to check it works and what traffic it carries.',
    'Add day and month prices that cover the server, the ETH for claims and your time. Monthly plans give steadier income.',
    'Keep the default blocks, and set data and device caps to match the server.',
    'Give the address a reverse DNS name and a short web page saying it is a VPN exit, with an abuse contact, and answer reports quickly.',
    'List it with a clear label, such as city and speed. Several small exits in different countries reach more buyers than one big one.',
    'Keep it running as a background service, and back up `exit-key.json` and `exit-ledger.json`.',
  ]],
  ['Does a VPS make the host responsible instead of me?',
    'No. It moves the traffic and the complaints off your home address, but you remain the customer running the service. The host forwards complaints to you, can suspend the server, and knows who rents it.'],
  ['How else can I lower my risk?',
    'You cannot remove it, because the traffic leaves from your address. Invite-only access, so you know every device, and staying unlisted help most. Some countries protect services that only pass traffic along, but rules vary, so ask a local lawyer before running an open exit. This is not legal advice.'],
  ['Is there a lower-risk way to help?',
    'Run a blind relay. It helps users reach exits they cannot connect to directly, passing along encrypted traffic it cannot read. It never contacts websites, so they see the exit\'s address, not yours. The relay sees only which peers connect, when and how much. Turn on "Run a relay on this computer" in Settings, or run `tracvpn relay`.'],
  ['How do I start an exit?',
    'Choose "Run an exit" in Settings or AgentHub, or ask your agent, and you get an exit key for clients. Offer paid plans, free access or both. Free access is invite-only (devices you add; removing one cuts it off within a minute) or open (anyone with your key, after you confirm). Changes apply without a restart.'],
  ['How do I get paid?',
    'Set day and month prices (TAP on Ethereum). Each sale keeps the price it was sold at. When a buyer\'s test passes, they release that part\'s secret and your exit claims the escrow, paying a little ETH per claim; without ETH it cannot claim, and the buyer can get a refund. Earnings go to your payout address. TracVPN takes no fee. Buyers can also tip you.'],
  ['Why did a buyer not pay me?',
    'Buyers test two HTTPS sites through your exit before releasing each part, with up to three tries. If the tests fail, they keep the secret and can take a refund. Monthly plans are paid in four parts, so staying reliable is how you collect the whole month.'],
  ['What does my exit carry?',
    'Traffic to public internet addresses. It never connects to private or local addresses, or to your own machine, and it blocks the ports Tor exits block by default: mail (25, 465, 587), Windows file sharing and common file-sharing ports. UDP is on for paid plans by default, which Everything-mode clients need; you can extend it to free devices or turn it off. IPv6 is off unless you turn it on.'],
  ['What does my exit log?',
    'No sites, secrets or content, only data used per device and a ledger of admitted plans so restarts do not cut clients off. You can see which devices were connected, but not what they visited. TracVPN has no site filtering.'],
  ['How do I limit use?',
    'Set a daily data cap per paid plan and per free device (1 GB by default), and the most free (50 by default) and paid devices at once. When paid slots are full, your exit stops selling, but existing plans keep working.'],
  ['How do buyers find me?',
    'Turn on listing and add a label. There is no directory server: your exit announces itself on the peer-to-peer network. Buyers see your label, prices, load, response time and, on Ethereum, a 90-day record of payments to your payout address. A new payout address starts an empty record.'],
];

let root;

const rich = (t) => t.split('`').map((x, i) => (i % 2 ? h('code', { text: x }) : x));

// An answer is a string, or [intro, step, step, ...] for a numbered list.
function qa([q, a]) {
  const body = Array.isArray(a)
    ? h('div', { class: 'faq-a' }, h('p', {}, rich(a[0])), h('ol', { class: 'faq-steps' }, a.slice(1).map((x) => h('li', {}, rich(x)))))
    : h('p', { class: 'faq-a' }, rich(a));
  return h('details', { class: 'faq-q' }, h('summary', { text: q }), body);
}

function group(id, title, lead, items) {
  return h('section', { class: 'sgroup faq-group', id: 'faq-' + id, 'aria-labelledby': 'faq-h-' + id },
    h('h2', { class: 'sgroup-h', id: 'faq-h-' + id, text: title }),
    h('p', { class: 'faq-lead', text: lead }),
    h('div', { class: 'faq-list' }, items.map(qa)));
}

export function mountFaq(el) {
  root = el;
  const page = h('div', { class: 'page page-narrow' },
    h('h1', { class: 'page-title', text: 'FAQ' }),
    h('nav', { class: 'faq-jump', 'aria-label': 'FAQ sections' },
      h('a', { href: '#faq/buyer', text: 'Buying' }), h('a', { href: '#faq/provider', text: 'Running an exit' })),
    group('buyer', 'Buying', 'For people who use exits, paid or free.', BUYER),
    group('provider', 'Running an exit', 'For operators who share their connection.', PROVIDER));
  put(el, page);
}

export function showFaq(sub) {
  if (sub !== 'buyer' && sub !== 'provider') return;
  setTimeout(() => root.querySelector('#faq-' + sub)?.scrollIntoView({ block: 'start' }), 30);
}
