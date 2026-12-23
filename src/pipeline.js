// One post in -> zero or more applications out.
const fs = require('fs');
const path = require('path');
const { paths, rules, gmail, whatsapp } = require('./config');
const { extractJobs } = require('./extract');
const { keywordScore, cvToText } = require('./ats');
const { tailorCv } = require('./tailor');
const { ruleTailor } = require('./tailor-rules');
const { parseJobPost } = require('./parse');
const { ruleScore } = require('./match');
const { renderPdf } = require('./pdf');
const { sendApplication, signature, domainCanReceive } = require('./mailer');
const store = require('./store');
const { findCompanyEmail, findEmailOnJobPage, siteOf } = require('./company-email');

const masterCv = () => JSON.parse(fs.readFileSync(paths.masterCv, 'utf8'));

// Where a job is: the parsed location, or the "Location:" / 📍 line of the post.
const INDIA = /\bindia\b|bengaluru|bangalore|mumbai|pune|hyderabad|chennai|delhi|ncr|noida|gurgaon|gurugram|ahmedabad|gandhinagar|vadodara|baroda|surat|rajkot|kolkata|jaipur|indore|nagpur|kochi|cochin|trivandrum|thiruvananthapuram|coimbatore|chandigarh|mohali|bhubaneswar|lucknow|thane|nashik|mysore|mysuru|visakhapatnam|vizag|goa|bhopal/i;
const ABROAD = /\b(?:usa|u\.s\.a?|united states|america|canada|uk|u\.k|united kingdom|england|london|ireland|germany|netherlands|france|europe|australia|new zealand|singapore|malaysia|dubai|uae|abu dhabi|saudi|qatar|doha|kuwait|bahrain|oman|japan|washington,?\s*d\.?c|new york|california|texas|chicago|atlanta|seattle|boston|dallas|toronto|vancouver|ontario)\b/i;
// US state codes after a comma, upper case only ("Tempe, AZ"), so lower-case words never match.
const US_STATE = /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/;
function whereText(job) {
  const raw = String(job.raw || '');
  const line = (raw.match(/(?:📍|location[s]?\s*[:\-–])[^\n]{0,120}/i) || [''])[0];
  return `${job.location || ''} ${line}`;
}
/** The foreign place a job is based in, or '' (India, or unknown). */
function abroad(job) {
  const w = whereText(job);
  if (!w.trim() || INDIA.test(w)) return '';
  const m = w.match(ABROAD) || w.match(US_STATE);
  return m ? m[0].replace(/^,\s*/, '').trim() : '';
}
const isRemote = (job) => job.work_mode === 'remote' || /\bremote\b|work from home|\bwfh\b/i.test(whereText(job));
const slug = (s) => String(s || '').replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '').slice(0, 40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randomDelayMs = () => 1000 * (rules.minDelaySec + Math.random() * (rules.maxDelaySec - rules.minDelaySec));

/**
 * @param {{text:string, image?:{mimetype:string,data:string}}} post
 * @param {{sendWhatsApp?:(number:string, message:string, pdfPath:string, pdfName:string)=>Promise<void>,
 *          notify?:(text:string)=>Promise<void>, log?:(s:string)=>void}} io
 */
async function processPost(post, io = {}) {
  const log = io.log || console.log;
  const notify = io.notify || (async () => {});
  const cv = masterCv();
  const cvText = cvToText(cv);
  // Posts written in "bold" Unicode letters (𝗛𝗶𝗿𝗶𝗻𝗴) -> plain letters, so rules and keywords can read them.
  post = { ...post, text: String(post.text || '').normalize('NFKC') };

  const lower = String(post.text || '').toLowerCase();
  if (!post.image && !whatsapp.roleKeywords.some((k) => lower.includes(k))) {
    log('  not your role (no Angular/frontend keywords), skipped - no AI used');
    return [];
  }

  // Text posts are read with rules (free). AI only for image posters or posts the rules can't read.
  let jobs = [];
  const parsed = post.image ? null : parseJobPost(post.text);
  if (parsed) {
    jobs = [parsed];
  } else if (post.image || /hiring|opening|vacanc|looking for/i.test(lower)) {
    log(`  reading ${post.image ? 'image poster' : 'post'} with AI...`);
    jobs = await extractJobs(post.text, post.image);
  }
  if (!jobs.length) {
    log('  no job found in post, skipped');
    return [];
  }
  log(`Job post: ${jobs.map((j) => j.title).join(' / ')}${parsed ? ' (read without AI)' : ''}`);

  const results = [];
  for (const job of jobs) {
    const r = await processJob(job, { cv, cvText, io, log, notify });
    results.push(r);
    store.logRow(r);
    log(`  [${r.status}] ${job.title} @ ${job.company || '?'} score=${r.score ?? '-'} ${r.reason ? `(${r.reason})` : ''}`);
    if (r.status === 'skipped' && whatsapp.notifySkipped && !io.quietSkips) {
      await notify(`⏭ Skipped: ${job.title} @ ${job.company || '?'}${r.score != null ? ` (${r.score}/100)` : ''}
${String(r.reason).slice(0, 160)}`);
    }
  }
  return results;
}

async function processJob(job, { cv, cvText, io, log, notify }) {
  const exp = job.experience_min != null ? `${job.experience_min}${job.experience_max != null ? `-${job.experience_max}` : '+'} yrs` : '';
  const base = {
    title: job.title, company: job.company, contact: job.apply_email || job.apply_whatsapp || job.apply_link || '',
    experience: exp, email: job.apply_email || '', link: job.apply_link || '',
  };
  const skip = (reason, extra = {}) => ({ ...base, status: 'skipped', reason, ...extra });

  if (store.alreadyApplied(job)) return skip('already applied recently');

  // Jobs based outside India only when they are remote: on-site roles abroad want local candidates with work rights.
  if (abroad(job) && !isRemote(job)) return skip(`outside India and not remote (${abroad(job)})`);

  if (job.experience_min != null && job.experience_min > cv.totalExperienceYears + rules.experienceTolerance) {
    return skip(`needs ${job.experience_min}+ yrs`);
  }

  const rs = ruleScore(job, cvText);
  const before = rs.kw;
  if (rs.fit.mismatch) return skip(rs.fit.why, { score: rs.score, keywordScore: before.score, atsBefore: before.score, missing: before.missing.join('; ') });
  if (rs.score < rules.minScore) {
    return skip(`score below ${rules.minScore} (${rs.fit.why}, skills ${before.matched.length}/${before.matched.length + before.missing.length})`,
      { score: rs.score, keywordScore: before.score, atsBefore: before.score, missing: before.missing.join('; ') });
  }

  // The CV keeps the candidate's own bullets word for word (reordered, skills matched to the job).
  // AI rewriting is off by default: it kept inventing work (microservices, Jest, lazy loading...) to fit the job.
  let t;
  if (rules.aiTailoring) {
    try {
      t = await tailorCv(cv, job);
      if (!t.roleMatch) return skip(`AI says different role: ${t.fitReason}`, { score: rs.score, keywordScore: before.score });
    } catch (e) {
      log(`  AI not available (${e.message.slice(0, 60)}), tailoring CV without AI`);
    }
  }
  t ??= ruleTailor(cv, job);

  // ATS as a recruiter's system sees it: only what is printed on the PDF (original CV vs tailored CV).
  const printedText = (c) => cvToText({ ...c, extraKnownSkills: [] });
  const original = keywordScore(job.keywords, printedText(cv));
  const after = keywordScore(job.keywords, printedText(t.cv));
  const score = rs.score;
  const scores = {
    score, keywordScore: before.score, fitScore: t.fitScore ?? '',
    atsBefore: original.score, atsAfter: after.score, missing: after.missing.join('; '),
  };
  const atsLine = `ATS keywords: ${original.score}% (original CV) → ${after.score}% (tailored CV)`
    + `\nMissing from CV: ${after.missing.join(', ') || 'none'}`;

  // Only a portal link? Look for the company's own recruitment email on its website and apply there instead.
  // First the job's own page (company careers page / ATS), then the company website.
  if (!job.apply_email && !job.apply_whatsapp && gmail.user && (job.apply_link || job.company_website)) {
    const companyDomain = (siteOf(job.company_website || '') || {}).domain || '';
    let found = job.apply_link ? await findEmailOnJobPage(job.apply_link, companyDomain).catch(() => null) : null;
    let source = 'job page';
    if (!found && job.company_website) {
      found = await findCompanyEmail(job.company_website, log).catch(() => null);
      source = 'company website';
    }
    if (found) {
      if (store.alreadyApplied({ ...job, apply_email: found })) return skip(`already applied to ${found} recently`, { score: rs.score });
      log(`  found ${found} on the ${source}`);
      job.apply_email = found;
      Object.assign(base, { email: found, contact: found, emailSource: source });
    }
  }

  const channel = job.apply_email && gmail.user ? 'email' : job.apply_whatsapp && io.sendWhatsApp ? 'whatsapp' : 'manual';

  const pdfName = `${slug(cv.name)}_${slug(job.title)}_Resume.pdf`;
  const pdfPath = path.join(paths.out, `${new Date().toISOString().slice(0, 10)}_${slug(job.company) || 'company'}_${slug(job.title)}.pdf`);
  await renderPdf(t.cv, pdfPath);
  // Keep the email/message next to the PDF so every application can be reviewed later.
  fs.writeFileSync(pdfPath.replace(/\.pdf$/, '.txt'),
    `JOB\n${JSON.stringify(job, null, 2)}\n\nSCORES\n${JSON.stringify(scores, null, 2)}\nFit: ${t.fitReason}\n\n` +
    `EMAIL SUBJECT\n${t.emailSubject}\n\nEMAIL BODY\n${t.emailBody}${signature(cv)}\n\nWHATSAPP\n${t.whatsappMessage}\n`);

  const result = { ...base, ...scores, channel, pdf: pdfPath, reason: t.fitReason };

  if (channel === 'manual') {
    const how = job.apply_email ? `${job.apply_email} (set GMAIL_USER in .env to auto-send)` : job.apply_link || 'No contact found in the post';
    await notify(`📝 *Apply manually* (${score}/100)\n${job.title} @ ${job.company || '?'}\n${how}\nTailored CV: ${pdfPath}`);
    return { ...result, status: 'manual' };
  }

  if (store.appliedToday() >= rules.maxPerDay) {
    await notify(`⏸ Daily limit (${rules.maxPerDay}) reached, not sent: ${job.title} @ ${job.company || '?'} (${score}/100). CV: ${pdfPath}`);
    return { ...result, status: 'daily-limit' };
  }

  if (rules.dryRun) {
    store.recordApplication(job, true);
    await notify(`🧪 *DRY RUN* would apply via ${channel} to ${base.contact}\n${job.title} @ ${job.company || '?'}\nScore ${score}/100\n${atsLine}`);
    return { ...result, status: 'dry-run' };
  }

  if (channel === 'email' && !(await domainCanReceive(job.apply_email))) {
    await notify(`❌ Not sent: ${job.apply_email} looks wrong (that domain does not exist) for ${job.title} @ ${job.company || '?'}. Check the post and apply by hand. CV: ${pdfPath}`);
    return { ...result, status: 'error', reason: `email domain does not exist: ${job.apply_email}` };
  }

  const wait = randomDelayMs();
  log(`  waiting ${Math.round(wait / 1000)}s before sending...`);
  await sleep(wait);

  let sent = {};
  try {
    if (channel === 'email') {
      const info = await sendApplication({ to: job.apply_email, subject: t.emailSubject, body: t.emailBody, cv, pdfPath, pdfName });
      sent = { title: job.title, company: job.company || '', email: job.apply_email, subject: t.emailSubject, messageId: info && info.messageId, pdf: pdfPath, pdfName };
    } else {
      await io.sendWhatsApp(job.apply_whatsapp, t.whatsappMessage, pdfPath, pdfName);
    }
  } catch (e) {
    if (e.network) throw e; // no internet: the post is re-checked by the next re-scan instead of being lost
    await notify(`❌ Failed to apply to ${job.title} @ ${job.company || '?'}: ${e.message}`);
    return { ...result, status: 'error', reason: e.message };
  }

  store.recordApplication(job, false, sent);
  await notify(`✅ *Applied* via ${channel} to ${base.contact}${base.emailSource ? ` (found on the ${base.emailSource})` : ''}\n${job.title} @ ${job.company || '?'}\nScore ${score}/100\n${atsLine}`);
  return { ...result, status: 'applied' };
}

module.exports = { processPost };
