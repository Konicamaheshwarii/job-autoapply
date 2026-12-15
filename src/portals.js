// Jobs from company career portals (the MNC list in config/companies.json), filtered to your cities.
// Read-only: it uses the public job feeds that Workday, Greenhouse, Lever and SmartRecruiters serve to their own
// career pages. Nothing is submitted: good matches get a tailored CV and come to you on WhatsApp with the Apply link.
// Workday limits how fast its feed may be read, so its companies are read one at a time with a pause in between,
// and a company that answers "too many requests" is simply left for the next round.
const fs = require('fs');
const path = require('path');
const { ROOT, portals, whatsapp } = require('./config');

const FILE = path.join(ROOT, 'config', 'companies.json');
const TOO_SENIOR = /\b(?:lead|principal|architect|manager|head|director|staff|vp|intern|internship)\b/i;
// Titles worth opening the description for. Angular often appears only in the description of a "Software Engineer" job.
const TECH_TITLE = /\b(?:software|developer|engineer|front[\s-]?end|ui|web|full[\s-]?stack|javascript|typescript|angular|sde|programmer)\b/i;
const NOT_DEV = /\b(?:test|qa|quality|sdet|data|ml|machine learning|devops|sre|site reliability|network|hardware|firmware|embedded|security|sales|support|mechanical|electrical|analyst)\b/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 86400000;

function loadCompanies() {
  const { companies = [] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return companies.filter((c) => c && c.name && c.ats && !c.off);
}

function htmlToText(html) {
  return String(html || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/<\s*(br|\/p|\/div|\/li|\/h\d)\s*\/?>/gi, '\n').replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

const inCity = (loc) => portals.cities.some((c) => String(loc || '').toLowerCase().includes(c));
const worthOpening = (title) => TECH_TITLE.test(title) && !TOO_SENIOR.test(title) && !NOT_DEV.test(title);
const mentionsRole = (text) => whatsapp.roleKeywords.some((k) => text.toLowerCase().includes(k));

async function getJson(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { accept: 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Each adapter returns jobs as {id, title, location, url, postedAt (ms or null), description (text or null)}
// and, when the list has no description, a `details()` that fetches it (only called for jobs worth opening).

const adapters = {
  async workday(c) {
    const base = `https://${c.tenant}.${c.wd}.myworkdayjobs.com`;
    const api = `${base}/wday/cxs/${c.tenant}/${c.site}`;
    const out = new Map();
    for (const searchText of portals.workdaySearches) {
      for (let offset = 0; offset < 60; offset += 20) {
        const body = await getJson(`${api}/jobs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText }),
        });
        const list = body.jobPostings || [];
        for (const p of list) {
          if (!p.externalPath || out.has(p.externalPath)) continue;
          // "Posted Today", "Posted Yesterday", "Posted 5 Days Ago", "Posted 30+ Days Ago"
          const m = /(\d+)\+?\s*Days?/i.exec(p.postedOn || '');
          const days = /today/i.test(p.postedOn || '') ? 0 : /yesterday/i.test(p.postedOn || '') ? 1 : m ? Number(m[1]) + (/\+/.test(p.postedOn) ? 1 : 0) : null;
          out.set(p.externalPath, {
            id: p.externalPath,
            title: p.title,
            // "2 Locations" hides the cities: the details have them
            location: /\d+\s+Locations?/i.test(p.locationsText || '') ? '' : p.locationsText || '',
            multiLocation: /\d+\s+Locations?/i.test(p.locationsText || ''),
            url: `${base}/${c.site}${p.externalPath}`,
            postedAt: days === null ? null : Date.now() - days * DAY,
            description: null,
            details: async () => {
              await sleep(portals.workdayDelayMs);
              const d = (await getJson(`${api}${p.externalPath}`)).jobPostingInfo || {};
              return {
                description: htmlToText(d.jobDescription),
                location: [d.location, ...(d.additionalLocations || [])].filter(Boolean).join('; '),
                url: d.externalUrl || undefined,
              };
            },
          });
        }
        if (list.length < 20) break;
        await sleep(portals.workdayDelayMs);
      }
      await sleep(portals.workdayDelayMs);
    }
    return [...out.values()];
  },

  async greenhouse(c) {
    const body = await getJson(`https://boards-api.greenhouse.io/v1/boards/${c.board}/jobs?content=true`);
    return (body.jobs || []).map((j) => ({
      id: String(j.id),
      title: j.title,
      location: (j.location && j.location.name) || '',
      url: j.absolute_url,
      postedAt: Date.parse(j.first_published || j.updated_at) || null,
      description: htmlToText(j.content),
    }));
  },

  async lever(c) {
    const body = await getJson(`https://api.lever.co/v0/postings/${c.board}?mode=json`);
    return (body || []).map((j) => ({
      id: j.id,
      title: j.text,
      location: [(j.categories && j.categories.location), ...((j.categories && j.categories.allLocations) || [])].filter(Boolean).join('; '),
      url: j.hostedUrl,
      postedAt: j.createdAt || null,
      description: [j.descriptionPlain, ...(j.lists || []).map((l) => `${l.text}\n${htmlToText(l.content)}`), j.additionalPlain].filter(Boolean).join('\n'),
    }));
  },

  async smartrecruiters(c) {
    const api = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(c.id)}/postings`;
    const out = [];
    for (let offset = 0; offset < 500; offset += 100) {
      const body = await getJson(`${api}?country=in&limit=100&offset=${offset}`);
      for (const j of body.content || []) {
        out.push({
          id: j.id,
          title: j.name,
          location: [j.location && j.location.city, j.location && j.location.region].filter(Boolean).join(', '),
          url: `https://jobs.smartrecruiters.com/${c.id}/${j.id}`,
          postedAt: Date.parse(j.releasedDate) || null,
          description: null,
          details: async () => {
            const d = await getJson(`${api}/${j.id}`);
            const s = (d.jobAd && d.jobAd.sections) || {};
            return {
              description: ['jobDescription', 'qualifications', 'additionalInformation'].map((k) => s[k] && htmlToText(s[k].text)).filter(Boolean).join('\n'),
              url: d.applyUrl || d.postingUrl || undefined,
            };
          },
        });
      }
      if (offset + 100 >= (body.totalFound || 0)) break;
    }
    return out;
  },
};

/** The text handed to the pipeline: same shape as the other job sources, with the apply link first. */
function postText(c, j) {
  return [
    `Hiring: ${j.title}`,
    `Apply: ${j.url}`,
    `Company: ${c.name}`,
    j.location && `Location: ${j.location}`,
    '',
    String(j.description || '').slice(0, 3500),
    '',
    `(${c.name} careers portal)`,
  ].filter((l) => l !== null && l !== undefined && l !== false).join('\n');
}

/**
 * Jobs at one company that are in your cities, recent, the right kind of role and not seen before.
 * Returns {jobs: [{text, source, key}], total, error}.
 */
async function checkCompany(c, { isSeen = () => false } = {}) {
  const adapter = adapters[c.ats];
  if (!adapter) return { jobs: [], total: 0, error: `unknown ats "${c.ats}"` };
  let list;
  try {
    list = await adapter(c);
  } catch (e) {
    const why = e.status === 429 ? 'busy (too many requests), next round' : e.status === 404 || e.status === 422 ? `not found (${e.message}): check its entry in config/companies.json` : e.message;
    return { jobs: [], total: 0, error: why };
  }
  const minTs = Date.now() - portals.maxAgeDays * DAY;
  const jobs = [];
  for (const j of list) {
    if (!j.title || !worthOpening(j.title)) continue;
    if (j.postedAt && j.postedAt < minTs) continue;
    if (!j.multiLocation && !inCity(j.location)) continue;
    const key = `portal:${c.name}:${j.id}`.toLowerCase();
    if (isSeen(key)) continue;
    if (j.details) {
      try {
        Object.assign(j, Object.fromEntries(Object.entries(await j.details()).filter(([, v]) => v)));
      } catch (e) {
        if (e.status === 429) break; // rest of this company next round
        continue;
      }
      if (!inCity(j.location)) continue;
    }
    const text = postText(c, j);
    if (!mentionsRole(text)) continue;
    jobs.push({ text, source: `${c.name} careers`, key });
  }
  return { jobs, total: list.length, error: null };
}

/** One round over all companies. Workday companies are read one after another with a pause. */
async function collectJobs({ log, isSeen }) {
  const out = [];
  let found = 0;
  let failed = 0;
  for (const c of loadCompanies()) {
    const { jobs, error } = await checkCompany(c, { isSeen });
    if (error) {
      failed++;
      log(`Portals: ${c.name}: ${error}`);
    }
    if (jobs.length) log(`Portals: ${c.name}: ${jobs.length} new job(s) in your cities`);
    found += jobs.length;
    out.push(...jobs);
    if (c.ats === 'workday') await sleep(portals.workdayDelayMs);
  }
  log(`Portals: round done, ${found} new job(s)${failed ? `, ${failed} portal(s) skipped` : ''}`);
  return out;
}

/** Runs a round every few hours during the day; the time of the last round survives restarts. */
function startPortals({ onPost, log, isSeen }) {
  if (!portals.enabled) return;
  const stamp = path.join(ROOT, 'data', 'portals-last-run.txt');
  let lastRun = 0;
  try { lastRun = Number(fs.readFileSync(stamp, 'utf8')) || 0; } catch {}
  let running = false;
  async function tick() {
    const hour = new Date().getHours();
    if (!running && hour >= portals.fromHour && hour < portals.toHour && Date.now() - lastRun >= portals.everyHours * 3600000) {
      running = true;
      lastRun = Date.now();
      try { fs.writeFileSync(stamp, String(lastRun)); } catch {}
      try {
        for (const p of await collectJobs({ log, isSeen })) await onPost(p);
      } catch (e) {
        log(`Portals: ${e.message}`);
      } finally {
        running = false;
      }
    }
    setTimeout(tick, 10 * 60 * 1000);
  }
  setTimeout(tick, 2 * 60 * 1000);
  log(`Company portals: ${loadCompanies().length} companies, every ${portals.everyHours} h, cities: ${portals.cities.join(', ')}`);
}

module.exports = { startPortals, collectJobs, checkCompany, loadCompanies, htmlToText };
