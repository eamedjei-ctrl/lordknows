// Connects your Moolre wallet to the live site. Run once:  node orders/moolre-setup.mjs
// Keys go to your Netlify settings only; nothing is written to a file here.
import { execFileSync } from 'node:child_process';
import { askHidden } from './prompt.mjs';
import { moolre } from './moolre.mjs';

const SITE = 'https://lordknowss.netlify.app';
const env = { ...process.env, NETLIFY_SITE_ID: 'df0019a8-42ba-4000-a825-2d3f97d9605e' };
const netlify = (...args) => execFileSync('npx', ['-y', 'netlify-cli', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const ask = async (q, test, problem) => {
  for (;;) {
    const v = (await askHidden(q)).trim();
    if (test.test(v)) return v;
    console.log(problem);
  }
};

async function main() {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal window.');
  console.log('From app.moolre.com: your wallet’s API Service › Security. Each answer stays hidden.\n');
  const keys = {
    MOOLRE_USER: await ask('API username: ', /^\S{2,100}$/, 'That’s empty or has spaces. Try again.'),
    MOOLRE_PUBKEY: await ask('Public key: ', /^\S{10,}$/, 'That doesn’t look like a key. Copy the Public Key again.'),
    MOOLRE_ACCOUNT: await ask('Wallet account number: ', /^\d{6,20}$/, 'Account numbers are digits only. Try again.'),
  };
  // A status check for an order that doesn't exist: proves the keys work without moving money.
  const r = await fetch('https://api.moolre.com/open/transact/status', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-USER': keys.MOOLRE_USER, 'X-API-PUBKEY': keys.MOOLRE_PUBKEY },
    body: JSON.stringify({ type: 1, idtype: 1, id: 'LK-SETUP-CHECK', accountnumber: keys.MOOLRE_ACCOUNT }),
  }).then((x) => x.json()).catch(() => null);
  console.log(`Moolre answered: ${r?.code || 'nothing'} ${r?.message || ''}`.trim());
  if (!r || /auth|key|user|permission|unauthori/i.test(`${r.message}`)) throw new Error('Moolre didn’t accept those details. Check them and run this again.');
  if (!moolre(keys)) throw new Error('Something is missing. Run this again.');
  for (const [k, v] of Object.entries(keys)) {
    try { netlify('env:set', k, v, '--context', 'production', ...(k === 'MOOLRE_PUBKEY' ? ['--secret'] : []), '--force'); }
    catch { throw new Error(`Netlify didn’t accept ${k}. Run "npx netlify-cli login" and try again.`); }
  }
  netlify('api', 'createSiteBuild', '--data', JSON.stringify({ site_id: env.NETLIFY_SITE_ID }));
  console.log('Publishing the site with payment on (a minute or two)…');
  for (let i = 0; i < 60; i++) {
    await new Promise((ok) => setTimeout(ok, 5000));
    const s = await fetch(`${SITE}/api/order`).then((x) => x.json()).catch(() => ({}));
    if (s.pay) return console.log(`Done. Priced bags at ${SITE}/checkout now pay through Moolre.`);
    if (i === 30 && !s.open) console.log('Note: payment turns on once the Telegram bot is connected too (node orders/setup.mjs).');
  }
  console.log('Settings saved. Payment turns on when the site finishes publishing and the Telegram bot is connected.');
}
main().catch((e) => { console.error(`\n${e.message}`); process.exit(1); });
