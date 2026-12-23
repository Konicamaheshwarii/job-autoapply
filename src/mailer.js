const nodemailer = require('nodemailer');
const { gmail } = require('./config');

let transporter;

function getTransporter() {
  if (!gmail.user || !gmail.appPassword) throw new Error('GMAIL_USER / GMAIL_APP_PASSWORD missing in .env');
  transporter ??= nodemailer.createTransport({ service: 'gmail', family: 4, auth: { user: gmail.user, pass: gmail.appPassword } });
  return transporter;
}

const url = (u) => (/^https?:\/\//i.test(u) ? u : `https://${u}`);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Short footer: name, title, one contact line. The email address is the sender already; GitHub is on the portfolio.
function signature(cv) {
  const contact = [cv.phone, cv.linkedin, cv.portfolio].filter(Boolean).join(' | ');
  return `\n\nBest regards,\n${[cv.name, cv.signatureTitle || cv.title, contact].filter(Boolean).join('\n')}`;
}

function signatureHtml(cv) {
  const links = [cv.linkedin && ['LinkedIn', cv.linkedin], cv.portfolio && ['Portfolio', cv.portfolio]]
    .filter(Boolean).map(([label, u]) => `<a href="${esc(url(u))}">${label}</a>`);
  const contact = [cv.phone && esc(cv.phone), ...links].filter(Boolean).join(' &middot; ');
  return `<p>Best regards,<br><strong>${esc(cv.name)}</strong><br>${esc(cv.signatureTitle || cv.title || '')}<br>${contact}</p>`;
}

/** Plain-text body -> simple HTML: blank lines split paragraphs, "- " lines become a list. Looks like a normal email. */
function bodyHtml(body) {
  return String(body).trim().split(/\n\s*\n/).map((block) => {
    const lines = block.split('\n');
    const items = lines.filter((l) => /^\s*[-•]\s+/.test(l));
    if (!items.length) return `<p>${lines.map(esc).join('<br>')}</p>`;
    const head = lines.filter((l) => !/^\s*[-•]\s+/.test(l));
    return `${head.length ? `<p>${head.map(esc).join('<br>')}</p>` : ''}<ul>${items.map((l) => `<li>${esc(l.replace(/^\s*[-•]\s+/, ''))}</li>`).join('')}</ul>`;
  }).join('');
}

const html = (body, cv) => `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">${bodyHtml(body)}${signatureHtml(cv)}</div>`;

const isNetworkError = (e) => /ENETUNREACH|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ESOCKET|Connection timeout/i.test(`${e && e.code} ${e && e.message}`);

// Wi-Fi often isn't back yet right after the PC wakes up, so retry a few times before giving up.
async function sendApplication(args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sendOnce(args);
    } catch (e) {
      if (!isNetworkError(e)) throw e;
      if (attempt === 3) { e.network = true; throw e; }
      await new Promise((r) => setTimeout(r, attempt * 30000));
    }
  }
}

async function sendOnce({ to, subject, body, cv, pdfPath, pdfName }) {
  return getTransporter().sendMail({
    from: `"${cv.name}" <${gmail.user}>`,
    replyTo: cv.email,
    to,
    subject,
    text: body + signature(cv),
    html: html(body, cv),
    attachments: [{ filename: pdfName, path: pdfPath, contentType: 'application/pdf' }],
  });
}

/**
 * Any other email from the candidate (recruiter replies, follow-ups). With inReplyTo it stays in the same thread.
 * Retries on network errors like sendApplication.
 */
async function sendEmail({ to, subject, body, cv, pdfPath, pdfName, inReplyTo }) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await getTransporter().sendMail({
        from: `"${cv.name}" <${gmail.user}>`,
        replyTo: cv.email,
        to,
        subject,
        text: body + signature(cv),
        html: html(body, cv),
        ...(inReplyTo ? { inReplyTo, references: inReplyTo } : {}),
        attachments: pdfPath ? [{ filename: pdfName || 'CV.pdf', path: pdfPath, contentType: 'application/pdf' }] : [],
      });
    } catch (e) {
      if (!isNetworkError(e) || attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, attempt * 30000));
    }
  }
}

async function verifyMailer() {
  await getTransporter().verify();
}

// Plain alert to yourself (e.g. WhatsApp needs a QR re-scan), because WhatsApp itself can't be used to tell you that.
async function alertSelf(subject, text) {
  await getTransporter().sendMail({ from: gmail.user, to: gmail.user, subject, text });
}

// A typo'd domain bounces back to the inbox and looks bad, so check that the domain can receive mail first.
// Only a definite "no such domain" blocks the send; DNS trouble on our side does not.
async function domainCanReceive(email) {
  const dns = require('dns').promises;
  const domain = String(email).split('@')[1];
  if (!domain) return false;
  try {
    return (await dns.resolveMx(domain)).length > 0;
  } catch (e) {
    if (e.code === 'ENOTFOUND' || e.code === 'ENODATA') {
      try { return (await dns.resolve4(domain)).length > 0; } catch (e2) { return !(e2.code === 'ENOTFOUND' || e2.code === 'ENODATA'); }
    }
    return true;
  }
}

module.exports = { sendApplication, sendEmail, verifyMailer, signature, alertSelf, domainCanReceive };
