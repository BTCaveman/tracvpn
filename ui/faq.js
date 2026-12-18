// FAQ: static questions and answers for buyers and exit operators. No API calls; text only.
// In answers, `backticks` become <code>. Keep every answer true to README.md and THREAT_MODEL.md.
import { h, put } from './dom.js';

const BUYER = [
  ['What is TracVPN?',
    'A peer-to-peer VPN. You buy a plan from an exit operator, or use a free exit, and your traffic reaches the internet through their connection. There are no company servers and no accounts: your wallet pays and receives refunds. TracVPN is a community app. It is not made by, or affiliated with, Trac Systems.'],
  ['What do I need to start?',
    'For a paid plan on Ethereum: some TAP for the plan and a little ETH for network fees, sent to the address shown under the wallet button. On real networks the spending limit starts at 0, so nothing can be bought until you raise it in Settings. A free exit needs no money at all.'],
  ['What does a plan cost?',
    'Each operator sets their own day pass (about 24 hours) and monthly (about 30 days) price. The price comes as a quote signed by the exit and is written into your payment, so it cannot change after you pay. On Ethereum you also pay network fees in ETH, about 300,000 gas for a day pass. The quote shows the full total before you confirm. TracVPN itself takes no fee. On Trac networks the fee is 0.03 TNK per lock.'],
  ['How is my money protected?',
    'Your payment goes into an escrow lock, not straight to the operator. Before handing over the secret that lets the exit collect it, TracVPN tests two HTTPS sites through the exit. If the test fails, the secret stays with you. A monthly plan is four locks of 7.5 days each, and each one is tested before it is released, so an exit that stops working costs you at most one part.'],
  ['Can I get a refund?',
    'A lock the exit never activated can be refunded after its refund time: about 1 hour after the first part starts, or about 1 day after a later part starts. Parts the exit already activated are not refundable, even if the exit goes offline later. Network fees are never returned. Your wallet can refund your locks even if this computer lost its plan records.'],
  ['What if a purchase gets interrupted?',
    'If paying stops halfway (a crash, sleep, a lost connection), TracVPN blocks buying again until it has checked what reached the chain. Choose Recover when the dashboard offers it, or run `tracvpn plans --recover`. This is so you never pay twice by accident.'],
  ['The first part worked but later parts were not paid. What now?',
    'If a test failed during purchase, only the first part was locked. Once the first part is active, choose "Pay the remaining parts" on the Plans page. Withheld parts show when they can be refunded.'],
  ['How do free exits work?',
    'Some operators share their exit for free. An open exit lets in anyone with its key. An invite-only exit lets in only device keys the operator added, so send them your device key first (`tracvpn address`, or ask your agent). A free admission lasts an hour and renews by itself while you are connected. Operators usually set a daily data cap, 1 GB by default.'],
  ['How do I choose an exit?',
    'The Exits page lists exits with their load, response time and, on Ethereum, a track record of escrow payments to the operator over the last 90 days. Labels are the operators\' own words. A track record is evidence, not a guarantee: operators can buy from themselves, and a new payout address starts with an empty record. Prefer exits whose operators you trust, as with any VPN.'],
  ['Which of my traffic goes through TracVPN?',
    'By default, only apps you point at the proxy (SOCKS5 on `127.0.0.1:1080`). Other apps, and DNS lookups in apps without remote DNS, use your normal connection. Browsers can also reveal your real address through WebRTC unless you turn that off (see the README). Everything mode sends all of your computer\'s TCP and UDP traffic through the exit instead.'],
  ['What is Everything mode?',
    'It routes the whole computer through the exit. It needs a small system helper, installed once with your system\'s administrator prompt, and an exit that carries UDP. Your local network (printers, the router) stays direct. Ping (ICMP) is not carried. End-to-end checks passed on Windows and Linux; live checks on macOS are still pending.'],
  ['What happens if the exit stops answering?',
    'TracVPN tries to reconnect for about 15 seconds. By default it then brings your normal, unprotected internet back and switches Everything mode on again when the exit answers. To keep blocking instead, set "If the exit stops answering" to "Keep blocking" in Settings. If TracVPN itself stops, your normal connection comes back within about 20 seconds.'],
  ['How do I turn it off in a hurry?',
    'Choose "Only chosen apps" in the Protect row, or Disconnect. From a terminal: `tracvpn everything off` or `tracvpn disconnect`. If nothing else works, `tracvpn-helper down` takes the tunnel down at once without an administrator password. Quitting TracVPN or restarting also restores the network.'],
  ['Who can see what?',
    'The exit operator sees your IP address, the sites you visit and anything you do not encrypt yourself, so use HTTPS. Websites see the exit\'s address instead of yours. On the chain, anyone can see that your wallet paid an operator\'s address, when, and how much (your device keys are not on chain). Blind relays see who connects to whom but cannot read the traffic. TracVPN is not an anonymity network like Tor.'],
  ['Can I use one plan on several devices?',
    'Yes, this device plus up to 2 more, chosen when you pay. Run `tracvpn plans share <planId>` here and `tracvpn plans add <token>` on the other device, or ask your agent. The token carries no secrets.'],
  ['Why do some sites or apps not work?',
    'Exits refuse mail ports (25, 465, 587), Windows file sharing and common file-sharing ports, and never connect to private or local addresses. Many exits are IPv4 only. An exit can also be full, or have used up a daily data cap.'],
  ['What should I back up?',
    'Your wallets and your plan store. AgentHub\'s Keys page backs them up. Without the plan store, later parts of a monthly plan cannot be activated, though your wallet can still refund unactivated locks.'],
  ['Can my agent buy plans for me?',
    'Only with the exact total you approved, and only within your spending limit. An agent changes that limit only to a value you name. Wallet passwords and your own RPC are set in AgentHub, never in chat.'],
];

const PROVIDER = [
  ['What does running an exit mean?',
    'Other people\'s traffic leaves the internet from your connection. Websites, abuse desks and authorities see your IP address, and you are responsible for what you relay. Check your ISP\'s or host\'s terms and your local law first, and consider a VPS rented for the purpose rather than your home connection.'],
  ['What is the best way to earn from an exit?',
    'Rent a VPS for it rather than using your home connection. Choose a host whose terms allow VPN or proxy exits (ask their support before buying, since many allow relays but not exits) and whose plan includes plenty of traffic, because data is your main cost. Then set prices that cover the server, the ETH for each claim and your time, offer monthly plans for steadier income, stay online so buyers\' tests pass, list the exit with a clear label, and keep your track record clean. A few exits in different countries reach more buyers than one large one.'],
  ['Does a VPS make the host responsible instead of me?',
    'No. Renting a VPS moves the traffic, and the complaints, off your home address, but you remain the customer running the service. The host forwards abuse reports to you, can suspend the server if they go unanswered, and knows who rents it. What you gain is that your household, your home IP and your own accounts stay out of it, and an exit-friendly host is used to handling these reports.'],
  ['How does a TracVPN exit compare with a big VPN company?',
    'A big VPN company is one business with thousands of servers, its own apps and audits of its no-logging promises. TracVPN is many independent operators. You need no account, your payment waits in escrow until the exit passes a test, and every operator\'s payment record is public. Both usually run on datacenter servers, so streaming and banking sites that block VPNs can block either one. Operators stand out by where their exits are, how reliably they run, their price and their record, not by getting past those blocks: that would mean running from a home connection, which is the risk this FAQ advises against.'],
  ['Is there a lower-risk way to help?',
    'Run a blind relay. It helps users reach exits they cannot connect to directly by passing along encrypted traffic it cannot read. It never connects to websites, so they see the exit\'s IP address, not yours. The relay does see which peers connect through it, when, and how much data passes. Turn on "Run a relay on this computer" in Settings, use "Run a blind relay" in AgentHub, or run `tracvpn relay`.'],
  ['How can I protect myself from what clients do?',
    'You cannot fully, because the traffic leaves from your address. You can lower the risk. Prefer invite-only access, so you know every device, and stay unlisted unless you want strangers. Paid plans also leave a public payment from a wallet. Run the exit on a VPS whose terms allow VPN or proxy exits, not on your home connection, and do not use that address for your own browsing. Keep the default blocks on mail and file-sharing ports, set data and device caps, and limit UDP if you want less exposure. Give the address a reverse DNS name and a short web page saying it is a VPN exit with a contact, and answer abuse reports quickly. Laws in many places treat services that only pass traffic along differently from the people who send it, but this varies, so ask a local lawyer before running an open exit. This is not legal advice.'],
  ['Can I find out which client did something?',
    'Only partly. Your exit logs no destinations, so you can see which device keys were connected and how much data each used, but not which sites they visited. This protects your clients and means you hold no browsing records to hand over. You can remove any device key at any time. TracVPN does not filter sites by category or block list.'],
  ['How do I start an exit?',
    'In Settings choose "Run an exit", use AgentHub\'s "Run an exit" switch, or ask your agent. Choose paid plans, free access, or both. You get an exit key to give to clients. Changes apply at once without a restart. Listing in the public directory is optional.'],
  ['Paid, free, or both?',
    'Paid exits sell day and monthly plans. Free exits need no payment and no chain. Invite-only access, the recommended setting, admits only the device keys you add. Open access admits anyone who has your exit key and asks you to confirm before turning on. You can offer both at once.'],
  ['How do I set prices?',
    'Set a day and a monthly price in the network\'s token (TAP on Ethereum; on Trac, TNK with a minimum of 0.6). Each sale carries your signed quote, so a later price change never affects plans already sold.'],
  ['How do I get paid?',
    'When a buyer\'s test passes, their device hands over the secret for that part, and your exit claims the escrow on chain. On Ethereum each claim costs a little ETH from the exit\'s wallet, so keep some there; status warns when it runs low. Without ETH the exit cannot activate plans: the TAP stays in escrow and goes back to the buyer after the claim window. Earnings go to your payout address (this wallet unless you set another). TracVPN takes no platform fee from current exits.'],
  ['Why did a buyer not pay me?',
    'Buyers test two HTTPS sites through your exit before releasing each part. If the test fails, they keep the secret and can refund the lock after its refund time. A buyer gets up to three tests per payment, so a short outage can be retried. Monthly plans are paid in four parts, so staying reliable is how you collect the whole month.'],
  ['What does my exit refuse to carry?',
    'Private, loopback, link-local, CGNAT, multicast, reserved and cloud-metadata addresses, and every address of your own machine. The exit resolves names itself, so DNS tricks cannot get round this. It also refuses the ports Tor exits refuse by default: mail (25, 465, 587), NNTP, Windows file sharing and common file-sharing ports. IPv6 is off unless you turn it on.'],
  ['What does my exit log?',
    'No destinations, secrets or payloads. It keeps byte counts per device and a ledger of the plans it admitted, so a restart does not cut off paying clients. Because destinations are not logged, TracVPN cannot tell you later which client visited a given site.'],
  ['How do I limit use?',
    'Set a daily data cap per paid plan, a daily cap per free device (1 GB by default), the most free devices at once (50 by default) and the most paid devices at once (uncapped by default). Your capacity in Mbps only affects the load you report. Load shows as medium at 50% and high at 80%. A paid-full exit stops offering quotes, but devices already admitted keep their plans.'],
  ['Should I carry UDP?',
    'By default paid clients get UDP. Clients in Everything mode need UDP for DNS, calls, games and peer-to-peer apps. You can extend it to free devices too or turn it off; without UDP, Everything-mode clients fall back to the proxy.'],
  ['How do I appear in the directory?',
    'Turn on listing and add a short label. The directory has no server: your exit announces its key on the peer-to-peer network every 10 minutes, and clients ask your exit for its signed terms. Anyone who finds an open listing can try to join, which is another reason to start with invite-only access.'],
  ['What do buyers see about me?',
    'Your label, prices, load, response time and, on Ethereum, a 90-day record of escrow payments to your payout address: parts claimed and refunded, open locks, buyers and returning buyers. A new payout address starts a new, empty record.'],
  ['How do I remove a free device?',
    'Remove its key from your invites. It is cut off at the next sweep, within a minute.'],
  ['Can people tip me?',
    'Yes. A tip is a plain transfer to your exit\'s address. Buyers can send one with "Tip the operator" in the dashboard or with `tracvpn tip`. Tips cannot be refunded.'],
];

let root;

function qa([q, a]) {
  const parts = a.split('`').map((s, i) => (i % 2 ? h('code', { text: s }) : s));
  return h('details', { class: 'faq-q' }, h('summary', { text: q }), h('p', { class: 'faq-a' }, parts));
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
