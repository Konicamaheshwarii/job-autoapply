// Re-applies local fixes to whatsapp-web.js after `npm install`.
// 1.34.8 already includes the upstream fixes for WhatsApp's July 2026 id rename (old patches 01/02).
// Patches are applied from the repo root with --directory: `git apply` run from a subfolder of a repo
// silently skips every file and reports success, which hid that the patches were never applied.
const { execSync } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');
const patches = [
  '03-login-page-retry.diff', // Dec 2026: WhatsApp's new /login/ page never loads the modules wwebjs needs
];

for (const file of patches) {
  const p = path.join('patches', file);
  const run = (args) => execSync(`git apply --directory=node_modules/whatsapp-web.js ${args} "${p}"`, { cwd: root, stdio: 'pipe' });
  try {
    run('--reverse --check');
    console.log(`patch ${file}: already applied`);
  } catch {
    try {
      run('');
      console.log(`patch ${file}: applied`);
    } catch (e) {
      console.error(`patch ${file}: FAILED - ${String(e.stderr || e.message).trim()}`);
      process.exitCode = 1;
    }
  }
}
