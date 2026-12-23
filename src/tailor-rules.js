// No-AI CV tailoring: reorders what is already in the CV so the job's keywords come first,
// and fills a simple cover email. Used when AI is not needed or not available.
const { keywordScore, canonical, mentions } = require('./ats');
const { candidate } = require('./config');

// "Immediate joiner" is a strong point for recruiters, so the application email says it when it is true.
const immediate = /immediate/i.test(candidate.notice || '');

function hits(text, jobKeywords) {
  return keywordScore(jobKeywords, text).matched.length;
}

// Stable sort by keyword hits, highest first.
function byRelevance(items, toText, jobKeywords) {
  return items
    .map((item, i) => ({ item, i, h: hits(toText(item), jobKeywords) }))
    .sort((a, b) => b.h - a.h || a.i - b.i)
    .map((x) => x.item);
}

// "Angular 16+", "Angular 19 and above"... -> show Signals / Standalone Components experience.
function wantsModernAngular(job) {
  const text = [job.title, job.summary, ...(job.responsibilities || []), job.raw || ''].join(' ');
  return /angular\s*v?(1[6-9]|[2-9]\d)\b/i.test(text);
}

// Job-matched skills the email's two fixed lines don't already name (those cover Angular, RxJS, NgRx, Node.js, SSR, CI/CD...).
const IN_EMAIL = /^(?:html5?|css3?|scss|javascript|angular|angular signals|signals|standalone components|rxjs|ngrx|node\.?js|nestjs|rest apis?|ssr|server-side rendering.*|ci\/cd.*|github actions|azure devops.*|github|git)$/i;
const extraMatch = (top) => top.filter((s) => !IN_EMAIL.test(String(s).replace(/\s*\(.*\)$/, '').trim())).slice(0, 4);

/** The job asks for backend work too (Node.js, NestJS, Express, APIs, full stack, MEAN). */
function isFullStackJob(job) {
  const t = [job.title, ...(job.keywords || []), ...(job.responsibilities || []), job.raw || job.summary || ''].join(' ');
  return /full[\s-]?stack|\bmean\b|node\.?js|nestjs|express(?:\.js)?\b|back[\s-]?end|api development|microservices/i.test(t);
}

const listJoin =(a) => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

// Offer an in-person interview only when the job is in the candidate's own city.
// Remote jobs, jobs in other cities and jobs with no location get phone/video only.
function interviewOffer(cv, job) {
  const home = String(cv.location || '').split(',')[0].trim().toLowerCase();
  const where = String(job.location || '').toLowerCase();
  const local = home && where.includes(home) && job.work_mode !== 'remote';
  return local ? 'a call or in-person interview' : 'a call or video interview';
}

function ruleTailor(cv, job) {
  const kw = job.keywords || [];
  const cvSkills = [...Object.values(cv.skills).flat(), ...(cv.extraKnownSkills || [])];
  // Skills the job asks for that the CV really has, in the CV's own spelling.
  // Checked as "does the job mention this skill", so "Angular Material" doesn't match a plain "Angular" job.
  const jobText = [job.title, ...kw, ...(job.responsibilities || [])].join('\n');
  const jobWants = (skill) => mentions(jobText, skill) || (wantsModernAngular(job) && /signals|standalone/i.test(skill));
  const matchedSkills = cvSkills.filter((s) => !(cv.skills.Languages || []).includes(s) && jobWants(s));
  const top = [...new Set(matchedSkills)].slice(0, 5);

  const skills = {};
  for (const [cat, list] of Object.entries(cv.skills)) skills[cat] = byRelevance(list, (s) => s, kw);
  // Surface matching extra skills (e.g. SSR) in the first category.
  const firstCat = Object.keys(skills)[0];
  const listed = new Set(Object.values(skills).flat().map((s) => canonical(s)));
  const cats = Object.keys(skills);
  const catFor = (s) => {
    const want = /mongo|express|sql|docker|aws|node|api/i.test(s) ? /back|cloud|server/i
      : /test|jest|karma|jasmine|git|ci\/cd/i.test(s) ? /devops|tool|test/i : null;
    return (want && cats.find((c) => want.test(c))) || firstCat;
  };
  for (const s of cv.extraKnownSkills || []) if (jobWants(s) && !listed.has(canonical(s))) skills[catFor(s)].push(s);

  // Full-stack or Angular positioning, from the job description: Node/NestJS/backend/full stack/MEAN -> full stack.
  const fullStack = isFullStackJob(job);
  const titleOk = job.title && job.title.length <= 50
    && /angular|front[\s-]?end|\bui\b|web|javascript|typescript|software|full[\s-]?stack/i.test(job.title)
    && !/lead|architect|manager|principal|java(?!script)|\.net|react|php|python|mean|mern/i.test(job.title);
  const fallbackTitle = fullStack ? cv.title : cv.titleAngular || cv.title;
  const title = titleOk ? job.title.replace(/\s+/g, ' ').trim() : fallbackTitle;

  // The skills list already carries the job's keywords; the summary only switches between the two versions.
  const summary = fullStack ? cv.summary : cv.summaryAngular || cv.summary;

  const exp = cv.experience.map((e) => ({ ...e, bullets: byRelevance(e.bullets, (b) => b, kw) }));
  const projects = byRelevance(cv.projects, (p) => [p.name, ...p.bullets].join(' '), kw)
    .map((p) => ({ ...p, bullets: byRelevance(p.bullets, (b) => b, kw) }));

  const at = job.company ? ` at ${job.company}` : '';
  const role = job.title || 'the open';
  const strengths = top.length ? listJoin(top.slice(0, 4)) : 'Angular, TypeScript and REST API integration';
  // Current job for the intro line ("MOBMAXIME" in the CV data reads better as "MobMaxime").
  const job0 = cv.experience[0] || {};
  const current = {
    role: job0.role || cv.title,
    company: /^[A-Z0-9 .&-]+$/.test(job0.company || '') ? job0.company.charAt(0) + job0.company.slice(1).toLowerCase().replace(/maxime/, 'Maxime') : job0.company || '',
  };

  return {
    fitScore: null,
    fitReason: 'rule-based match (no AI used)',
    roleMatch: true,
    cv: { ...cv, title, summary, skills, experience: exp, projects },
    // Recruiters filter on the subject: role, name and experience up front.
    emailSubject: `Application: ${role} | ${cv.name} | ${cv.totalExperienceYears} yrs`,
    // Short and senior: who I am, what I have delivered (only facts from the CV), the job-specific match, next step.
    emailBody: [
      'Dear Hiring Team,',
      '',
      `I would like to be considered for the ${role} role${at}. I am a ${current.role} at ${current.company} with ${cv.totalExperienceYears} years of experience ${fullStack ? 'building full-stack web applications with Angular and Node.js/NestJS' : 'building and shipping production Angular applications'}.`,
      '',
      'What I would bring:',
      '- Modern Angular (v17-21: Signals, standalone components, RxJS, NgRx) on client platforms including ThriveHealth, Proveera Exports and Sketchplay',
      '- Ownership beyond the UI: REST API design in Node.js/NestJS, server-side rendering for performance and SEO, and CI/CD with GitHub Actions and Azure DevOps',
      ...(extraMatch(top).length ? [`- Hands-on experience with ${listJoin(extraMatch(top))}, as listed in your requirements`] : []),
      '',
      `My CV is attached. ${immediate ? 'I can join immediately and would' : 'I would'} welcome ${interviewOffer(cv, job)} at a time that suits you.`,
    ].join('\n'),
    whatsappMessage:
`Hello, I'm ${cv.name}, a ${current.role} with ${cv.totalExperienceYears} years of experience (${strengths})${immediate ? ', available to join immediately' : ''}. I'd like to apply for the ${role} role${at}. My CV is attached${cv.portfolio ? ` and my work is at ${cv.portfolio}` : ''}. Thank you!`,
  };
}

module.exports = { isFullStackJob, ruleTailor, wantsModernAngular, interviewOffer };
