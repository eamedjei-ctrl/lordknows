// Connects your Telegram bot to the live site. Run once:  node orders/setup.mjs
// The token goes straight to Telegram and to your Netlify settings; it isn't written to any file here.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { telegram } from './shop.mjs';

const SITE = 'https://lordknowss.netlify.app';
const env = { ...process.env, NETLIFY_SITE_ID: 'df0019a8-42ba-4000-a825-2d3f97d9605e' };
const netlify = (...args) => execFileSync('npx', ['-y', 'netlify-cli', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function askHidden(question) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    stdout.write(question);
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let value = '';
    stdin.on('data', function read(chunk) {
      if (chunk.includes('\u0003')) { stdout.write('\n'); process.exit(1); }
      if (chunk === '\u007f') { value = value.slice(0, -1); return; }
      // only a lone Enter finishes: a pasted message may contain line breaks
      if (chunk === '\r' || chunk === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', read); stdout.write('\n'); resolve(value); return; }
      value += chunk;
    });
  });
}

async function main() {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal window.');
  let token;
  while (!token) {
    const pasted = await askHidden('Paste the token from BotFather (it stays hidden), then press Enter: ');
    token = pasted.match(/\d{6,}:[\w-]{30,}/)?.[0]; // the whole BotFather message works too
    if (!token) console.log(pasted.trim() ? 'There’s no bot token in that. It’s numbers, a colon, then about 35 letters and numbers. Copy it again and try once more.\n' : 'Nothing was pasted. Copy the token, click this window, and press Cmd+V.\n');
  }
  const tg = telegram(token);
  const bot = await tg('getMe', {});
  await tg('deleteWebhook', { drop_pending_updates: true });

  const code = String(randomInt(100000, 1000000));
  console.log(`\nFound @${bot.username}. Telegram is opening: press Start in the bot's chat.\nIf nothing happens, send the bot this code: ${code}`);
  try { execFileSync('open', [`tg://resolve?domain=${bot.username}&start=${code}`], { stdio: 'ignore' }); } catch { /* not a Mac, or no Telegram app: the code still works */ }
  let owner; let offset;
  for (const end = Date.now() + 60 * 60_000; !owner && Date.now() < end;) {
    for (const u of await tg('getUpdates', { offset, timeout: 5 })) {
      offset = u.update_id + 1;
      if (u.message?.chat.type === 'private' && u.message.text?.replace('/start', '').trim() === code) owner = u.message.from.id;
    }
  }
  if (!owner) throw new Error('I didn’t get the code within an hour. Run this again.');
  await tg('getUpdates', { offset, timeout: 0 });
  console.log('Got it. Saving the settings on Netlify…');

  const secret = randomBytes(32).toString('hex');
  for (const [k, v, hidden] of [['TELEGRAM_BOT_TOKEN', token, true], ['TELEGRAM_WEBHOOK_SECRET', secret, true], ['TELEGRAM_OWNER_ID', String(owner)], ['TELEGRAM_BOT_NAME', bot.username]]) {
    try { netlify('env:set', k, v, '--context', 'production', ...(hidden ? ['--secret'] : []), '--force'); }
    catch { throw new Error(`Netlify didn’t accept ${k}. Run "npx netlify-cli login" and try again.`); } // the original error would print the value
  }
  await tg('setMyCommands', { commands: [{ command: 'sales', description: 'Sales summary' }, { command: 'orders', description: 'Open orders' }, { command: 'all', description: 'Latest orders' }], scope: { type: 'chat', chat_id: owner } });
  await tg('setWebhook', { url: `${SITE}/api/telegram`, secret_token: secret, allowed_updates: ['message', 'callback_query'] });
  netlify('api', 'createSiteBuild', '--data', JSON.stringify({ site_id: env.NETLIFY_SITE_ID }));

  console.log('Publishing the site with ordering on (a minute or two)…');
  for (let i = 0; i < 60; i++) {
    await sleep(5000);
    const r = await fetch(`${SITE}/api/order`).then((x) => x.json()).catch(() => ({}));
    if (r.open) {
      await tg('sendMessage', { chat_id: owner, text: 'Connected. New orders from the Lord Knows site will arrive here.\n\n/sales: sales summary\n/orders: open orders\n/all: latest orders' });
      console.log(`Done. Place a test order at ${SITE}`);
      return;
    }
  }
  throw new Error('The settings are saved, but the site hasn’t finished publishing. Check the Deploys page on Netlify.');
}
main().catch((e) => { console.error(`\n${e.message}`); process.exit(1); });
