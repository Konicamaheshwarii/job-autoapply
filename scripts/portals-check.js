// Checks every company in config/companies.json once and lists the jobs it would pass to the bot.
// Nothing is applied to or remembered, so it can be run any time.
//   npm run portals-check                 all companies
//   npm run portals-check -- okta stripe  only these (name contains the word)
const { loadCompanies, checkCompany } = require('../src/portals');
const { portals } = require('../src/config');

const filter = process.argv.slice(2).map((s) => s.toLowerCase());

(async () => {
  const companies = loadCompanies().filter((c) => !filter.length || filter.some((f) => c.name.toLowerCase().includes(f)));
  console.log(`Checking ${companies.length} companies for jobs in: ${portals.cities.join(', ')}\n`);
  let total = 0;
  for (const c of companies) {
    const { jobs, total: listed, error } = await checkCompany(c);
    if (error) console.log(`✗ ${c.name} (${c.ats}): ${error}`);
    else console.log(`✓ ${c.name} (${c.ats}): ${listed} job(s) listed, ${jobs.length} match`);
    for (const j of jobs) {
      const [title, apply, , location] = j.text.split('\n');
      console.log(`    • ${title.replace(/^Hiring: /, '')} | ${(location || '').replace(/^Location: /, '')}\n      ${apply.replace(/^Apply: /, '')}`);
    }
    total += jobs.length;
    if (c.ats === 'workday') await new Promise((r) => setTimeout(r, portals.workdayDelayMs));
  }
  console.log(`\n${total} job(s) would go to the bot.`);
})();
