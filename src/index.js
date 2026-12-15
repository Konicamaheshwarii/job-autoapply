// WhatsApp bot: listens to the configured job groups and feeds every post into the pipeline.
const path = require('path');
const qrcode = require('qrcode-terminal');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const { ROOT, whatsapp, rules, gmail, ai, linkedin, telegram, jsearch } = require('./config');
const { processPost } = require('./pipeline');
const { markSeen, unmarkSeen, isSeen, touchActive, lastActive, startWork, endWork, retryUnfinished } = require('./store');
const { verifyMailer, alertSelf } = require('./mailer');
const { appliedEmails } = require('./store');
const { closePdf } = require('./pdf');

// Show output in the window and also keep it in data/bot.log.
{
  const util = require('util');
  const logFile = path.join(ROOT, 'data', 'bot.log');
  require('fs').mkdirSync(path.dirname(logFile), { recursive: true });
  for (const k of ['log', 'error']) {
    const orig = console[k].bind(console);
    console[k] = (...a) => {
      orig(...a);
      try { require('fs').appendFileSync(logFile, util.format(...a) + '\n'); } catch {}
    };
  }
}
const log = (...a) => console.log(new Date().toLocaleString(), ...a);

// Only one bot may use the WhatsApp session at a time.
const fs = require('fs');
const pidFile = path.join(ROOT, 'data', 'bot.pid');
try {
  const old = Number(fs.readFileSync(pidFile, 'utf8'));
  if (old && old !== process.pid) {
    process.kill(old, 0); // throws if that process is gone
    // After a reboot Windows can give the old pid to some other program, so it must really be node.
    const name = require('child_process').execSync(`tasklist /FI "PID eq ${old}" /NH`, { encoding: 'utf8' });
    if (!/node\.exe/i.test(name)) throw new Error('stale pid file');
    console.log(`Job bot is already running (pid ${old}). Stop it first: taskkill /PID ${old} /F`);
    process.exit(0);
  }
} catch {}
fs.mkdirSync(path.dirname(pidFile), { recursive: true });
fs.writeFileSync(pidFile, String(process.pid));
process.on('exit', () => { try { if (fs.readFileSync(pidFile, 'utf8') === String(process.pid)) fs.unlinkSync(pidFile); } catch {} });

const unfinished = retryUnfinished();
if (unfinished) log(`${unfinished} post(s) were interrupted last time, checking them again.`);

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(ROOT, '.wwebjs_auth') }),
  puppeteer: { headless: true, protocolTimeout: 180000, args: ['--no-sandbox', '--disable-setuid-sandbox'] },
});

// Every message the bot writes into the inbox group starts with this, so the bot never reads it back as a job post.
const BOT_MARK = '🤖';

/** Chat id of the job inbox group, once the chat list has been loaded. */
function inboxId() {
  if (!whatsapp.inboxGroup) return null;
  for (const [id, name] of groupNames) if (String(name).trim().toLowerCase() === whatsapp.inboxGroup) return id;
  return null;
}

async function notify(text) {
  if (!whatsapp.notifySelf || !client.info) return;
  const inbox = inboxId();
  const to = inbox || client.info.wid._serialized;
  const body = inbox && !text.startsWith(BOT_MARK) ? `${BOT_MARK} ${text}` : text;
  try {
    await withTimeout(client.sendMessage(to, body), 30000, 'Self-notification');
  } catch (e) {
    log('notify failed:', e.message);
    restartIfBroken(e);
  }
}

async function sendWhatsApp(number, message, pdfPath, pdfName) {
  const id = await client.getNumberId(number);
  if (!id) throw new Error(`${number} is not on WhatsApp`);
  const media = MessageMedia.fromFilePath(pdfPath);
  media.filename = pdfName;
  await client.sendMessage(id._serialized, message);
  await new Promise((r) => setTimeout(r, 3000 + Math.random() * 4000));
  await client.sendMessage(id._serialized, media, { sendMediaAsDocument: true });
}

// Process posts one at a time so send delays and daily limits stay accurate.
let queue = Promise.resolve();

const withTimeout = (p, ms, what) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms))]);

// group id -> group name, filled from the chat list or lazily per message
const groupNames = new Map();
const isInbox = (name) => Boolean(whatsapp.inboxGroup) && String(name || '').trim().toLowerCase() === whatsapp.inboxGroup;
const isWatched = (name) => whatsapp.groups.includes(String(name || '').trim().toLowerCase()) || isInbox(name);

async function groupNameOf(msg) {
  // Your own messages (in the inbox group) come "from" you and go "to" the group.
  const id = msg.fromMe ? msg.to : msg.from;
  if (!id || !id.endsWith('@g.us')) return null;
  if (!groupNames.has(id)) {
    const chat = await withTimeout(msg.getChat(), 30000, 'getChat');
    groupNames.set(id, chat.name || '');
  }
  return groupNames.get(id);
}

/** Replies under a post in the inbox group (marked so the bot never reads its own reply). */
async function reply(msg, text) {
  try {
    await withTimeout(msg.reply(`${BOT_MARK} ${text}`), 30000, 'Inbox reply');
  } catch (e) {
    log('inbox reply failed:', e.message);
    restartIfBroken(e);
  }
}

/** One message per inbox post: what was found and what the bot did with it. */
function inboxSummary(results) {
  if (!results.length) return 'No job found in this post (not an Angular / MEAN / frontend role, or not a hiring post).';
  return results.map((r) => {
    const head = `*${r.title}*${r.company ? ` @ ${r.company}` : ''}`;
    const facts = [
      r.score != null && r.score !== '' ? `Score: ${r.score}/100` : '',
      r.experience ? `Experience asked: ${r.experience}` : '',
      r.email ? `Email: ${r.email}${r.emailSource ? ` (found on the ${r.emailSource})` : ''}` : '',
      !r.email && r.link ? `Link: ${r.link}` : '',
    ].filter(Boolean).join('\n');
    const did = {
      applied: `✅ Applied by ${r.channel === 'whatsapp' ? 'WhatsApp' : 'email'} with a tailored CV.`,
      manual: `📝 No email in the post. Apply here yourself, your tailored CV is ready:\n${r.pdf || ''}`,
      skipped: `⏭ Skipped: ${r.reason}`,
      'daily-limit': `⏸ Daily limit reached, not sent today. CV: ${r.pdf || ''}`,
      'dry-run': '🧪 Dry run: would apply.',
      error: `❌ Could not apply: ${r.reason}`,
    }[r.status] || r.status;
    return [head, facts, did].filter(Boolean).join('\n');
  }).join('\n\n');
}

let received = 0;

async function handle(msg) {
  if (restarting) return; // not marked seen, so the backfill after the restart picks it up
  const name = await groupNameOf(msg);
  if (!isWatched(name)) return;
  const inbox = isInbox(name);
  if (msg.fromMe && !inbox) return; // only your own posts in the inbox group count, not what you write elsewhere
  if ((msg.body || '').startsWith(BOT_MARK)) return; // the bot's own replies and alerts
  received++;
  const chat = { name };

  const text = msg.body || '';
  // Media posts are remembered by message id, so the 20-min re-scan doesn't download them again.
  const mediaKey = msg.hasMedia ? `media:${msg.id?._serialized || msg.id?.id}` : null;
  if (mediaKey && isSeen(mediaKey)) return;

  let image;
  if (msg.hasMedia && msg.type === 'image') {
    try {
      const media = await withTimeout(msg.downloadMedia(), 60000, 'Image download');
      if (media) image = { mimetype: media.mimetype, data: media.data };
    } catch (e) {
      // WhatsApp Web sometimes can't fetch old/expired images ("t" errors). Use the caption if there is one.
      log(`Could not download image in "${name}" (${e.message || e})${text ? ', using its caption' : ', skipped'}`);
    }
  }
  if (mediaKey) markSeen(mediaKey);
  if (msg.hasMedia && !image && !text.trim()) return; // image we couldn't download and no caption: nothing to read

  // Skip "ok", "thanks", "interested"... but never a short post that mentions the role.
  const mentionsRole = whatsapp.roleKeywords.some((k) => text.toLowerCase().includes(k));
  if (!image && text.trim().length < 40 && !mentionsRole) return log(`Short message in "${name}" (no Angular/frontend words), ignored`);
  if (!image && !text.trim()) return;
  const seenKey = text + (image ? image.data.slice(0, 5000) : '');
  if (!markSeen(seenKey)) {
    if (inbox) await reply(msg, 'Already checked this post earlier, so I did not apply again.');
    return log('duplicate post, skipped');
  }

  log(`New post in "${chat.name}": ${text.slice(0, 80).replace(/\s+/g, ' ')}${image ? ' [image]' : ''}`);
  const keys = [seenKey, mediaKey].filter(Boolean);
  startWork(keys); // if the bot dies before endWork, the post is checked again on next start
  busy = true;
  try {
    // Inbox posts get one summary reply in the group instead of the usual separate alerts.
    const results = await processPost({ text, image }, { sendWhatsApp, notify: inbox ? async () => {} : notify, log });
    if (inbox) await reply(msg, inboxSummary(results));
  } catch (e) {
    for (const k of keys) unmarkSeen(k); // checked again by the next re-scan (image posts are remembered by media id too)
    throw e;
  } finally {
    busy = false;
    endWork(keys);
  }
}

// Close the browser first, otherwise a leftover Chrome keeps the WhatsApp session locked and the next start hangs.
// Never restart in the middle of a post (e.g. while waiting to send): email still works when WhatsApp is broken,
// so let it finish, up to 5 min. New messages that arrive meanwhile are left for the backfill after the restart.
let restarting = false;
let busy = false;
function restart(delayMs = 2000) {
  if (restarting) return;
  restarting = true;
  setTimeout(async () => {
    if (busy) log('  finishing the current post before restarting...');
    for (const end = Date.now() + 5 * 60 * 1000; busy && Date.now() < end;) await new Promise((r) => setTimeout(r, 2000));
    await Promise.race([client.destroy().catch(() => {}), new Promise((r) => setTimeout(r, 8000))]);
    process.exit(2);
  }, delayMs);
}

// The WhatsApp Web page inside the bot died; a clean restart is the only fix.
function restartIfBroken(e) {
  if (/detached Frame|Target closed|Session closed|Execution context was destroyed|Protocol error/i.test(String(e && e.message))) {
    log('WhatsApp connection broke. Restarting the bot in 5s...');
    restart(5000);
    return true;
  }
  return false;
}

// A QR means the WhatsApp login was lost: nothing is received until it is scanned, so tell the user by email.
let qrAlertedAt = 0;
client.on('qr', (qr) => {
  if (gmail.user && Date.now() - qrAlertedAt > 60 * 60 * 1000) {
    qrAlertedAt = Date.now();
    alertSelf('Job bot: scan the WhatsApp QR code', 'WhatsApp logged the job bot out, so it is not receiving any job posts. Open the job-bot window and scan the QR (WhatsApp > Linked devices > Link a device). Posts from the time it was off are checked automatically afterwards.')
      .catch((e) => log('QR alert email failed:', e.message));
  }
  console.log('\nScan this QR with WhatsApp > Linked devices > Link a device:\n');
  qrcode.generate(qr, { small: true });
});

client.on('authenticated', () => log('WhatsApp authenticated'));
client.on('auth_failure', (m) => log('Auth failure:', m));
client.on('disconnected', (r) => {
  log('Disconnected:', r, '- restarting...');
  restart(5000);
});

// WhatsApp Web can fire "ready" several times; run startup once.
let started = false;

client.on('ready', async () => {
  if (started) return;
  started = true;
  log('WhatsApp ready - listening for new messages. Checking group list (can take a minute)...');
  let groups = [];
  // The chat list is slow right after a login; try a few times, because the catch-up of missed posts needs it.
  for (let attempt = 1; attempt <= 3 && !groups.length; attempt++) {
    try {
      groups = (await withTimeout(client.getChats(), 90000, 'Loading chat list')).filter((c) => c.isGroup);
      for (const g of groups) groupNames.set(g.id._serialized, g.name || '');
    } catch (e) {
      log(`${e.message || e} (try ${attempt}/3). The bot still listens and checks each new message's group.`);
      if (restartIfBroken(e)) return;
    }
  }
  const watched = groups.filter((g) => isWatched(g.name));
  if (!groups.length) {
    log(`Watching (by name): ${whatsapp.groups.join(', ')}`);
  } else if (!watched.length) {
    log('No group is being watched yet. Copy your job group name from this list into WHATSAPP_GROUPS in .env, then restart:\n  '
      + groups.map((g) => g.name).join('\n  '));
  } else {
    log('Watching: ' + watched.map((g) => g.name).join(', '));
  }
  if (gmail.user && !rules.dryRun) {
    try {
      await verifyMailer();
      log('Gmail login OK');
    } catch (e) {
      log('Gmail login FAILED, email applications will error:', e.message);
    }
  }
  log(`AI: ${ai.model} | min score ${rules.minScore} | max ${rules.maxPerDay}/day | ${rules.dryRun ? 'DRY RUN (nothing is sent)' : 'LIVE'}`);
  watchedChats = watched;
  if (whatsapp.backfillToday && watched.length) setTimeout(() => backfillToday(watched), 2000);
  // Right after a login WhatsApp often returns a chat list without the job group. Ask again every 2 min
  // (up to 30 min) instead of waiting for the 20-min re-scan, then catch up on the missed posts.
  if (!watched.length) {
    let tries = 0;
    const retry = setInterval(async () => {
      if (watchedChats.length || ++tries > 15) return clearInterval(retry);
      try {
        const all = (await withTimeout(client.getChats(), 90000, 'Loading chat list')).filter((c) => c.isGroup);
        for (const g of all) groupNames.set(g.id._serialized, g.name || '');
        const found = all.filter((g) => isWatched(g.name));
        if (!found.length) return;
        clearInterval(retry);
        watchedChats = found;
        log('Chat list loaded now. Watching: ' + found.map((g) => g.name).join(', '));
        if (whatsapp.backfillToday) backfillToday(found).catch((e) => log('catch-up failed:', e.message));
      } catch (e) {
        if (restartIfBroken(e)) clearInterval(retry);
      }
    }, 2 * 60 * 1000);
  }
  await notify(`🤖 Job bot started (${rules.dryRun ? 'dry run' : 'LIVE'}). Watching: ${watched.map((g) => g.name).join(', ') || (groups.length ? 'nothing - check WHATSAPP_GROUPS' : whatsapp.groups.join(', '))}`);
});

let quotaWarnedOn = null;

// One post can never take this long (send delay + AI fallbacks are a few minutes). If it does, something hung
// (WhatsApp page, AI call...) and every later post would wait behind it forever. The post stays in "pending",
// so it is checked again after the restart.
const POST_TIMEOUT_MS = 15 * 60 * 1000;

function enqueue(msg, task = () => handle(msg)) {
  queue = queue.then(() => withTimeout(task(), POST_TIMEOUT_MS, 'Handling a post')).catch((e) => {
    log('Error handling message:', e.message);
    if (/^Handling a post timed out/.test(e.message)) {
      log('The bot got stuck on one post. Restarting...');
      busy = false;
      restart(2000);
      return;
    }
    if (restartIfBroken(e)) return;
    if (e.quotaExhausted) {
      const day = new Date().toDateString();
      if (quotaWarnedOn === day) return;
      quotaWarnedOn = day;
    }
    notify(`⚠️ Job bot error: ${e.message}`);
  });
  return queue;
}

client.on('message', (msg) => enqueue(msg));
// Your own messages only arrive as message_create; handle() keeps just the ones you post in the inbox group.
client.on('message_create', (msg) => { if (msg.fromMe) enqueue(msg); });

// Posts that arrived while the bot was off (or while WhatsApp silently stopped sending events).
let watchedChats = [];
let backfillRunning = false;

async function backfillToday(chats, { quiet = false } = {}) {
  if (backfillRunning) return;
  backfillRunning = true;
  const since = new Date();
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - (whatsapp.backfillDays - 1));
  // Also cover the whole time the PC was off (weekends, holidays), up to a week back.
  const offSince = lastActive() ? lastActive() - 30 * 60 * 1000 : Infinity;
  if (offSince < since.getTime()) since.setTime(Math.max(offSince, Date.now() - 7 * 86400000));
  const days = Math.max(1, Math.ceil((Date.now() - since.getTime()) / 86400000));
  const period = days === 1 ? 'today' : `the last ${days} days`;
  try {
    for (const chat of chats) {
      let msgs;
      try {
        msgs = await withTimeout(chat.fetchMessages({ limit: whatsapp.backfillLimit }), 180000, 'Loading earlier messages');
      } catch (e) {
        log(`Could not load earlier messages from "${chat.name}": ${e.message}`);
        if (restartIfBroken(e)) return;
        continue;
      }
      const recent = msgs.filter((m) => m.timestamp * 1000 >= since.getTime() && (!m.fromMe || isInbox(chat.name)) && !(m.body || '').startsWith(BOT_MARK));
      const roleWord = (t) => whatsapp.roleKeywords.some((k) => t.toLowerCase().includes(k));
      const fresh = recent.filter((m) => (m.hasMedia
        ? !isSeen(`media:${m.id?._serialized || m.id?.id}`)
        : (m.body || '').trim().length >= 40 || roleWord(m.body || '')) && !isSeen(m.body || ''));
      if (quiet && !fresh.length) continue;
      log(`Checking ${fresh.length} new message(s) from ${period} in "${chat.name}" (${recent.length - fresh.length} already checked)...`);
      if (!quiet) await notify(`🔎 Checking ${fresh.length} message(s) posted ${period} in "${chat.name}"...`);
      for (const m of fresh) {
        await enqueue(m);
        await new Promise((r) => setTimeout(r, 3000)); // stay under free AI rate limits
      }
      log(`Finished messages from ${period} in "${chat.name}". Now waiting for new posts.`);
      if (!quiet) await notify(`✅ Done checking posts from ${period} in "${chat.name}". Waiting for new ones.`);
    }
  } finally {
    backfillRunning = false;
  }
}

setInterval(touchActive, 60 * 1000);
setInterval(() => log(`alive - ${received} group message(s) received so far`), 15 * 60 * 1000);

// Safety net 1: re-scan the group every 20 min, in case WhatsApp stopped delivering live messages.
setInterval(async () => {
  if (!watchedChats.length && started) {
    // The chat list never loaded at start; without it nothing can be caught up, so keep trying.
    try {
      const groups = (await withTimeout(client.getChats(), 90000, 'Loading chat list')).filter((c) => c.isGroup);
      for (const g of groups) groupNames.set(g.id._serialized, g.name || '');
      watchedChats = groups.filter((g) => isWatched(g.name));
      if (watchedChats.length) log('Chat list loaded now. Watching: ' + watchedChats.map((g) => g.name).join(', '));
    } catch (e) {
      log(`Chat list still not available: ${e.message}`);
      restartIfBroken(e);
    }
  }
  if (watchedChats.length) backfillToday(watchedChats, { quiet: true }).catch((e) => log('re-scan failed:', e.message));
}, 20 * 60 * 1000);

// Safety net 2: after the PC sleeps, the WhatsApp Web connection goes stale without any error. Restart.
let lastTick = Date.now();
setInterval(() => {
  const gap = Date.now() - lastTick;
  lastTick = Date.now();
  if (gap > 3 * 60 * 1000) {
    log(`PC was asleep for ${Math.round(gap / 60000)} min. Restarting to reconnect WhatsApp...`);
    restart(2000);
  }
}, 60 * 1000);

// Safety net 3: WhatsApp says it's no longer connected -> restart.
setInterval(async () => {
  if (!started) return;
  try {
    const state = await withTimeout(client.getState(), 30000, 'Connection check');
    if (state !== 'CONNECTED') {
      // OPENING/PAIRING are often just a short reconnect; only restart if it's still not back a minute later.
      await new Promise((r) => setTimeout(r, 60 * 1000));
      const again = await withTimeout(client.getState(), 30000, 'Connection check').catch(() => null);
      if (again !== 'CONNECTED') {
        log(`WhatsApp state is ${again || state}. Restarting...`);
        restart(2000);
      }
    }
  } catch (e) {
    log(`Connection check failed (${e.message}). Restarting...`);
    restart(2000);
  }
}, 10 * 60 * 1000);

// Safety net 4: logged in but WhatsApp Web never finishes loading -> restart. (Not while waiting for a QR scan.)
let authenticatedAt = 0;
client.on('authenticated', () => { authenticatedAt = Date.now(); });
setInterval(() => {
  if (started || !authenticatedAt || Date.now() - authenticatedAt < 5 * 60 * 1000) return;
  log('WhatsApp logged in but never finished loading. Restarting...');
  restart(2000);
}, 60 * 1000);

async function shutdown() {
  log('Shutting down...');
  await closePdf().catch(() => {});
  await client.destroy().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
// One bad WhatsApp Web call must not kill the bot.
process.on('unhandledRejection', (e) => log('Unhandled error:', (e && e.message) || e));
process.on('SIGTERM', shutdown);

// If WhatsApp Web can't even load (e.g. net::ERR_NETWORK_CHANGED after wake/network switch), nothing else
// would ever recover it, so restart and let run-bot.cmd retry.
// After wake-up the Wi-Fi is often not back yet; wait for it instead of failing straight away.
async function waitForInternet() {
  const dns = require('dns').promises;
  for (let i = 0; i < 60; i++) {
    try { await dns.lookup('web.whatsapp.com'); return; } catch {}
    if (i === 0) log('No internet yet, waiting for it before starting WhatsApp...');
    await new Promise((r) => setTimeout(r, 5000));
  }
}
// A Chrome left over from a crashed run keeps the WhatsApp profile locked, and the new one then logs in
// but never finishes loading. Only one bot can run (pid file), so any Chrome on our profile is a leftover.
function killLeftoverChrome() {
  if (process.platform !== 'win32') return;
  const authDir = path.join(ROOT, '.wwebjs_auth').replace(/'/g, "''");
  const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${authDir}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; if ($_.CommandLine -notlike '*--type=*') { $_.ProcessId } }`;
  try {
    const out = require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 30000 });
    const n = out.split(/\s+/).filter(Boolean).length;
    if (n) log(`Closed ${n} leftover Chrome process(es) from an earlier run.`);
  } catch {}
}

// Stop Windows from putting the PC to sleep when idle while the bot runs (closing the lid still sleeps it,
// unless the lid action is set to "Do nothing"). The helper exits by itself when the bot exits.
function keepAwake() {
  if (process.platform !== 'win32' || !whatsapp.keepAwake) return;
  const ps = `Add-Type -Name P -Namespace W -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);';`
    + ` [W.P]::SetThreadExecutionState([uint32]'0x80000001') | Out-Null;`
    + ` while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 30 }`;
  try {
    require('child_process').spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { stdio: 'ignore', windowsHide: true }).unref();
  } catch {}
}

// A post read from LinkedIn goes through the same queue and pipeline as a WhatsApp post. It has no WhatsApp
// sender, so jobs that only list a phone number or a link are sent to you to apply manually.
async function handleLinkedIn(post) {
  const text = post.text || '';
  const mentionsRole = whatsapp.roleKeywords.some((k) => text.toLowerCase().includes(k));
  if (!post.image && !mentionsRole) return;
  const seenKey = post.key || text + (post.image ? post.image.data.slice(0, 5000) : '');
  if (!markSeen(seenKey)) return;
  log(`New post (${post.source}): ${text.slice(0, 80).replace(/\s+/g, ' ')}${post.image ? ' [image]' : ''}`);
  startWork([seenKey]);
  busy = true;
  try {
    await processPost({ text, image: post.image }, { notify, log, quietSkips: true }); // LinkedIn lists are long: only tell me about jobs worth applying to
  } catch (e) {
    unmarkSeen(seenKey);
    throw e;
  } finally {
    busy = false;
    endWork([seenKey]);
  }
}

if (gmail.user && gmail.appPassword && !rules.dryRun) {
  const { paths } = require('./config');
  const cvLoader = () => JSON.parse(fs.readFileSync(paths.masterCv, 'utf8'));
  // The general (untailored) CV, rebuilt from cv/master-cv.json whenever it is attached to a reply.
  const cvPdf = async (cv) => {
    const file = path.join(paths.out, `${cv.name.replace(/\s+/g, '_')}_CV.pdf`);
    await require('./pdf').renderPdf(cv, file);
    return file;
  };
  require('./replies').startReplyWatcher({ appliedEmails, isDone: isSeen, markDone: markSeen, notify, log, cvLoader, cvPdf });
  require('./followup').startFollowUps({ cvLoader, notify, log });
}

if (jsearch.key) {
  require('./jsearch').startJSearch({ log, onPost: (post) => enqueue(post, () => handleLinkedIn(post)) });
}

// Career portals of the MNCs in config/companies.json: jobs in your cities come to you with a tailored CV and the Apply link
require('./portals').startPortals({ log, isSeen, onPost: (post) => enqueue(post, () => handleLinkedIn(post)) });

if (telegram.apiId && telegram.channels.length) {
  require('./telegram').startTelegram({ log, onPost: (post) => enqueue(post, () => handleLinkedIn(post)) })
    .catch((e) => log(`Telegram failed: ${e.message}`));
}

if (linkedin.alerts) {
  require('./alerts').startAlerts({
    log,
    isDone: isSeen,
    markDone: markSeen,
    onPost: (post) => enqueue(post, () => handleLinkedIn(post)),
  });
}

if (linkedin.enabled) {
  require('./linkedin').startLinkedIn({
    log,
    onPost: (post) => enqueue(post, () => handleLinkedIn(post)),
    onLoginNeeded: () => notify('🔑 LinkedIn needs a login: a Chrome window opened on your PC. Log in there (it closes by itself).'),
    onBlocked: async (why) => {
      await notify(`⚠️ LinkedIn reader paused for 6 hours: ${why}. You didn't finish logging in. It tries again automatically later.`);
      if (gmail.user) await alertSelf('Job bot: LinkedIn needs a login', `LinkedIn reading paused for 6 hours (${why}). It will open the login window again by itself in a few hours.`);
    },
  });
}

killLeftoverChrome();
keepAwake();
waitForInternet().then(() => client.initialize()).catch((e) => {
  log(`WhatsApp failed to initialize (${(e && e.message) || e}). Restarting...`);
  restart(2000);
});
