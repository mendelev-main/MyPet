import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const required = [
  'AGENTS.md',
  'docs/DOMAIN-MODEL.md',
  'docs/DESIGN-SYSTEM.md',
  'docs/DECISIONS.md',
  'docs/DEVELOPMENT-WORKFLOW.md',
  'harness/build-log.md',
];
const log = 'harness/build-log.md';

function checkChange(label, diff) {
  const files = git('diff', '--name-only', ...diff).trim().split('\n').filter(Boolean);
  if (!files.length) return;
  const patch = git('diff', '--unified=0', ...diff, '--', log);
  const addedEntry = patch.split('\n').some(line => line.startsWith('+## '));
  if (!addedEntry) throw new Error(label + ' — добавьте раздел в ' + log);
  if (files.includes('server.mjs') && !files.includes('docs/DOMAIN-MODEL.md')) {
    throw new Error(label + ' — обновите docs/DOMAIN-MODEL.md для серверного изменения.');
  }
  if (files.some(file => /^public\/(index\.html|style\.css)$/.test(file)) && !files.includes('docs/DESIGN-SYSTEM.md')) {
    throw new Error(label + ' — обновите docs/DESIGN-SYSTEM.md для изменения интерфейса.');
  }
}

function checkRange(base, head) {
  const commits = git('rev-list', '--reverse', '--topo-order', base + '..' + head).trim().split('\n').filter(Boolean);
  for (const commit of commits) checkChange(commit.slice(0, 8), [commit + '^1', commit]);
}

try {
  for (const file of required) {
    if (!existsSync(file)) throw new Error('Отсутствует ' + file);
  }
  const [mode, base, head] = process.argv.slice(2);
  if (mode === '--staged') checkChange('Индекс Git', ['--cached']);
  else if (mode === '--range' && base && head) checkRange(base, head);
  else if (mode) throw new Error('Использование: node scripts/harness.mjs [--staged | --range BASE HEAD]');
  console.log('Harness: проверки пройдены.');
} catch (error) {
  console.error('Harness: ' + error.message);
  process.exitCode = 1;
}
