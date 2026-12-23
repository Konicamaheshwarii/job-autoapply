const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const ROOT = path.join(__dirname, '..');

const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes)$/i.test(v));
const num = (v, d) => (v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));

// "provider:model" entries, tried in order. Free tiers: Groq is generous, Gemini 2.5-flash allows only 20/day.
const DEFAULT_CHAIN = 'groq:openai/gpt-oss-120b,groq:qwen/qwen3.8-27b,gemini:gemini-2.5-flash-lite,gemini:gemini-3.8-flash,gemini:gemini-2.5-flash';
const DEFAULT_VISION_CHAIN = 'groq:qwen/qwen3.8-27b,gemini:gemini-2.5-flash-lite,gemini:gemini-3.8-flash,gemini:gemini-2.5-flash';

const parseChain = (v) => v.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
  const i = s.indexOf(':');
  return { provider: s.slice(0, i).toLowerCase(), model: s.slice(i + 1) };
});

// Older .env files used AI_PROVIDER + AI_API_KEY for a single provider.
const legacyProvider = (process.env.AI_PROVIDER || '').toLowerCase();
const keyFor = (p) => process.env[`${p.toUpperCase()}_API_KEY`] || (legacyProvider === p ? process.env.AI_API_KEY : '') || '';

module.exports = {
  ROOT,
  paths: {
    masterCv: path.join(ROOT, 'cv', 'master-cv.json'),
    data: path.join(ROOT, 'data'),
    out: path.join(ROOT, 'out'),
    state: path.join(ROOT, 'data', 'state.json'),
    log: path.join(ROOT, 'data', 'applications.csv'),
  },
  ai: {
    keys: { groq: keyFor('groq'), gemini: keyFor('gemini'), openai: keyFor('openai'), anthropic: keyFor('anthropic') },
    chain: parseChain(process.env.AI_CHAIN || DEFAULT_CHAIN),
    visionChain: parseChain(process.env.AI_VISION_CHAIN || DEFAULT_VISION_CHAIN),
    get model() { return this.chain.filter((e) => this.keys[e.provider]).map((e) => `${e.provider}:${e.model}`).join(' > '); },
    baseUrl: process.env.AI_BASE_URL || 'https://api.openai.com/v1',
  },
  whatsapp: {
    // Comma-separated group names, matched case-insensitively
    groups: (process.env.WHATSAPP_GROUPS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    notifySelf: bool(process.env.NOTIFY_SELF, true),
    // Also message you about jobs that were skipped (wrong role, low score...)
    notifySkipped: bool(process.env.NOTIFY_SKIPPED, true),
    // Text posts must mention one of these to be sent to the AI (saves quota). Image posts always go to the AI.
    roleKeywords: (process.env.ROLE_KEYWORDS
      || 'angular,front end,frontend,front-end,typescript,javascript,ui developer,ui engineer,mean stack,full stack,fullstack,full-stack,node.js,nodejs,nestjs,web developer,rxjs,ngrx')
      .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    // On start, check posts from today (since midnight) that arrived while the bot was off
    backfillToday: bool(process.env.BACKFILL_TODAY, true),
    backfillLimit: num(process.env.BACKFILL_LIMIT, 500),
    // How many days of old posts to check on start: 1 = today, 2 = today + yesterday, ...
    backfillDays: Math.max(1, num(process.env.BACKFILL_DAYS, 1)),
    // Windows: don't let the PC fall asleep when idle while the bot runs
    keepAwake: bool(process.env.KEEP_AWAKE, true),
    // Your own "job inbox" group: paste LinkedIn (or any) job posts or screenshots there and the bot scores them,
    // applies by email when it can, and replies in the group. All bot messages also go there when it is set.
    inboxGroup: (process.env.WHATSAPP_INBOX_GROUP || '').trim().toLowerCase(),
  },
  // Read-only LinkedIn post search (needs a one-time `npm run linkedin-login`)
  linkedin: {
    enabled: bool(process.env.LINKEDIN_ENABLED, false),
    searches: (process.env.LINKEDIN_SEARCHES || 'hiring angular developer|angular developer send resume email').split('|').map((s) => s.trim()).filter(Boolean),
    intervalMin: num(process.env.LINKEDIN_INTERVAL_MIN, 90),
    fromHour: num(process.env.LINKEDIN_FROM_HOUR, 9),
    toHour: num(process.env.LINKEDIN_TO_HOUR, 20),
    maxPostsPerSearch: num(process.env.LINKEDIN_MAX_POSTS, 25),
    // Read LinkedIn job-alert emails from Gmail (no LinkedIn login needed)
    alerts: bool(process.env.LINKEDIN_ALERTS, true),
    alertsEveryMin: num(process.env.LINKEDIN_ALERTS_EVERY_MIN, 20),
    maxImagesPerRun: num(process.env.LINKEDIN_MAX_IMAGES, 5),
  },
  // Telegram job channels you have joined (needs API id/hash from my.telegram.org and `npm run telegram-login`)
  telegram: {
    apiId: num(process.env.TELEGRAM_API_ID, 0),
    apiHash: process.env.TELEGRAM_API_HASH || '',
    // Channel/group names or @usernames, comma-separated, matched case-insensitively
    channels: (process.env.TELEGRAM_CHANNELS || '').split(',').map((s) => s.trim().replace(/^@/, '').toLowerCase()).filter(Boolean),
  },
  // JSearch API on RapidAPI: jobs from LinkedIn, Indeed, Naukri, Glassdoor... via Google for Jobs (free key at rapidapi.com)
  jsearch: {
    key: process.env.JSEARCH_API_KEY || '',
    // '|'-separated searches. Free plan is ~200 requests/month: 2 searches x 3 rounds a day fits.
    queries: (process.env.JSEARCH_QUERIES || 'Angular developer in India|MEAN stack developer in India').split('|').map((s) => s.trim()).filter(Boolean),
    everyHours: num(process.env.JSEARCH_EVERY_HOURS, 4),
    fromHour: num(process.env.JSEARCH_FROM_HOUR, 9),
    toHour: num(process.env.JSEARCH_TO_HOUR, 21),
    datePosted: process.env.JSEARCH_DATE_POSTED || '3days',
    // Skip posts older than this, so only the latest jobs are applied to
    maxAgeHours: num(process.env.JSEARCH_MAX_AGE_HOURS, 48),
    country: process.env.JSEARCH_COUNTRY || 'in',
  },
  // Career portals of the companies in config/companies.json (Workday, Greenhouse, Lever, SmartRecruiters feeds)
  portals: {
    enabled: bool(process.env.PORTALS_ENABLED, true),
    // A job counts when its location contains one of these (lower case)
    cities: (process.env.PORTAL_CITIES || 'bengaluru,bangalore,mumbai,navi mumbai,thane,pune').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    // Workday search words (Workday searches the whole job text, so "angular" finds "Software Engineer" jobs that need Angular)
    workdaySearches: (process.env.PORTAL_WORKDAY_SEARCHES || 'angular|front end developer').split('|').map((s) => s.trim()).filter(Boolean),
    // Pause between Workday requests: Workday limits how fast its job feed may be read
    workdayDelayMs: num(process.env.PORTAL_WORKDAY_DELAY_MS, 4000),
    everyHours: num(process.env.PORTALS_EVERY_HOURS, 6),
    fromHour: num(process.env.PORTALS_FROM_HOUR, 9),
    toHour: num(process.env.PORTALS_TO_HOUR, 21),
    // Skip jobs posted longer ago than this
    maxAgeDays: num(process.env.PORTALS_MAX_AGE_DAYS, 14),
  },
  // Details recruiters always ask for. The auto-reply only runs when current CTC, expected CTC and notice period are set.
  candidate: {
    currentCtc: process.env.CANDIDATE_CURRENT_CTC || '',
    expectedCtc: process.env.CANDIDATE_EXPECTED_CTC || '',
    notice: process.env.CANDIDATE_NOTICE_PERIOD || '',
    preferredLocation: process.env.CANDIDATE_PREFERRED_LOCATION || '',
    lastWorkingDay: process.env.CANDIDATE_LAST_WORKING_DAY || 'Currently employed; can join after the notice period',
    availability: process.env.CANDIDATE_INTERVIEW_AVAILABILITY || 'Available for a call or interview at a time that suits you',
  },
  // Reply to recruiters who ask for CTC / notice / location details, in the same email thread, with the CV attached
  autoReply: bool(process.env.AUTO_REPLY_RECRUITERS, true),
  // One polite follow-up email when a company has not replied after this many days
  followUp: {
    enabled: bool(process.env.FOLLOW_UP, true),
    afterDays: num(process.env.FOLLOW_UP_AFTER_DAYS, 6),
    maxPerDay: num(process.env.FOLLOW_UP_MAX_PER_DAY, 8),
  },
  gmail: {
    user: process.env.GMAIL_USER || '',
    appPassword: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, ''),
  },
  rules: {
    minScore: num(process.env.MIN_SCORE, 70),
    maxPerDay: num(process.env.MAX_APPLICATIONS_PER_DAY, 12),
    // Skip jobs asking for more than (your years + this) experience
    experienceTolerance: num(process.env.EXPERIENCE_TOLERANCE_YEARS, 1),
    // Never apply to the same email / number again within this many days
    reapplyAfterDays: num(process.env.REAPPLY_AFTER_DAYS, 30),
    // Random wait before each send, in seconds
    minDelaySec: num(process.env.MIN_SEND_DELAY_SEC, 45),
    maxDelaySec: num(process.env.MAX_SEND_DELAY_SEC, 180),
    // true = do everything except actually sending
    dryRun: bool(process.env.DRY_RUN, true),
    // Let AI rewrite CV bullets. Off: it tends to invent experience to match the job.
    aiTailoring: bool(process.env.AI_TAILORING, false),
  },
};
