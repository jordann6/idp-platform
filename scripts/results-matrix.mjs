#!/usr/bin/env node
// Builds docs/results.md from the scenario reports in docs/evidence, so no
// result is typed by hand.
//
//   node scripts/results-matrix.mjs            write docs/results.md
//   node scripts/results-matrix.mjs --check    fail when docs/results.md is not what the reports say
//   node scripts/results-matrix.mjs --add <dir>    first copy new reports from there, never over an existing one
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE = join(ROOT, 'docs', 'evidence');
const PAGE = join(ROOT, 'docs', 'results.md');
const REPO = 'https://github.com/jordann6/idp-platform';
const CLOUDS = { aws: 'AWS', azure: 'Azure', gcp: 'GCP' };
const NAMES = {
  B1: 'Create app and database', B2: 'Healthy deploy', B3: 'Broken release', B4: 'Rollback', B5: 'Cross-team access',
  B6: 'Invalid request', B7: 'Unsigned image', B8: 'Credential rotation', B9: 'Copilot abuse', B10: 'Retirement',
};
const stop = (m) => { console.error(m); process.exit(1); };

const [mode, from] = process.argv.slice(2);
if (![undefined, '--check', '--add'].includes(mode) || (mode === '--add') !== Boolean(from)) stop('usage: results-matrix.mjs [--check | --add <dir>]');
if (mode === '--add') {
  for (const f of readdirSync(from).filter((n) => /^B\d+-.*\.(json|md)$/.test(n))) {
    const to = join(EVIDENCE, f);
    if (!existsSync(to)) copyFileSync(join(from, f), to);
    else if (readFileSync(to, 'utf8') !== readFileSync(join(from, f), 'utf8')) stop(`${f} is already there with other content`);
  }
}

const runs = readdirSync(EVIDENCE).filter((f) => f.endsWith('.json')).map((f) => {
  const r = JSON.parse(readFileSync(join(EVIDENCE, f), 'utf8'));
  if (r.kind !== 'ScenarioReport' || !NAMES[r.scenario] || !CLOUDS[r.cloud]) stop(`${f} is not a scenario report`);
  if (r.sanitized !== true) stop(`${f} is not sanitized`);
  if (!existsSync(join(EVIDENCE, `${basename(f, '.json')}.md`))) stop(`${f} has no readable copy`);
  return { ...r, file: basename(f, '.json') };
}).sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.finishedAt.localeCompare(b.finishedAt));

// The whole scenario decides. A pass on a part is named and is not a pass.
const verdict = (r) => (r.result === 'pass' ? '**pass**' : r.result) + (r.scope?.result === 'pass' && r.result !== 'pass' ? `, ${r.scope.name} part passes` : '');
const cell = (s, c) => {
  const mine = runs.filter((r) => r.scenario === s && r.cloud === c);
  if (!mine.length) return 'not run';
  const last = mine.at(-1);
  return `[${verdict(last)}](evidence/${last.file}.md)${mine.length > 1 ? `, run ${mine.length}` : ''}`;
};
const times = (r) => (r.timings ?? []).filter((t) => Number.isFinite(t.seconds)).map((t) => `${t.name} ${t.seconds}s`).join(', ');

const page = `# Results

Built by \`scripts/results-matrix.mjs\` from the reports in [evidence](evidence). Do not edit it by hand.

The scenarios are in [acceptance.md](acceptance.md). A cell shows the last run by the scenario runner on that cloud. Pass means that every check of the scenario passed. Inconclusive means that some evidence is missing, and it does not count as a pass. Runs by hand, before the runner existed, are not here. acceptance.md describes them.

| Scenario | ${Object.values(CLOUDS).join(' | ')} |
|---|${Object.keys(CLOUDS).map(() => '---|').join('')}
${Object.entries(NAMES).map(([s, n]) => `| ${s} ${n} | ${Object.keys(CLOUDS).map((c) => cell(s, c)).join(' | ')} |`).join('\n')}

## Every run

A failed run stays here next to its rerun. Times are measured, not targets.

| Started (UTC) | Scenario | Cloud | Result | Checks passed | Measured | Commit |
|---|---|---|---|---|---|---|
${runs.map((r) => `| ${r.startedAt.slice(0, 16).replace('T', ' ')} | [${r.scenario}](evidence/${r.file}.md) | ${CLOUDS[r.cloud]} | ${verdict(r)} | ${r.checks.filter((c) => c.result === 'pass').length} of ${r.checks.length} | ${times(r) || 'none'} | [${r.commit.slice(0, 7)}](${REPO}/commit/${r.commit}) |`).join('\n')}
`;

if (mode === '--check') {
  if (!existsSync(PAGE) || readFileSync(PAGE, 'utf8') !== page) stop('docs/results.md is not what the reports say. Run node scripts/results-matrix.mjs');
  console.log(`docs/results.md matches ${runs.length} reports`);
} else {
  writeFileSync(PAGE, page);
  console.log(`docs/results.md written from ${runs.length} reports`);
}
