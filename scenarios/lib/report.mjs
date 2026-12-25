// Masks, scans, validates against the contract, then writes. Any of the three
// failing means no file.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mask, scan } from './sanitize.mjs';
import { SCENARIOS } from './judge.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(join(root, 'tests', 'package.json'));
let compiled;
export function validate(report) {
  if (!compiled) {
    const Ajv = require('ajv/dist/2020.js');
    const ajv = new (Ajv.default ?? Ajv)({ allErrors: true, strict: false });
    const formats = require('ajv-formats');
    (formats.default ?? formats)(ajv);
    compiled = { ajv, check: ajv.compile(JSON.parse(readFileSync(join(root, 'contracts', 'scenario-report.schema.json'), 'utf8'))) };
  }
  return compiled.check(report) ? [] : [compiled.ajv.errorsText(compiled.check.errors)];
}

// The partial verdict never stands alone. The full result comes first.
export function headline(r) {
  return `${r.result.toUpperCase()}${r.scope ? `. The ${r.scope.name} part alone is ${r.scope.result}, which does not count for the release` : ''}`;
}

export function readable(r) {
  const cell = (s) => String(s).replaceAll('|', '\\|').replaceAll('\n', ' ');
  return [
    `# ${r.scenario} ${SCENARIOS[r.scenario] ?? ''} on ${r.cloud}, ${headline(r)}`, '',
    `Run ${r.runId}, commit ${r.commit.slice(0, 7)}, environment ${r.environment}, ${r.startedAt} to ${r.finishedAt}.`, '',
    ...(r.scope ? [`Left out of the ${r.scope.name} part, ${r.scope.leftOut.join(', ')}.`, ''] : []),
    '| Check | Expected | Observed | Result |', '|---|---|---|---|',
    ...r.checks.map((c) => `| ${cell(c.name)} | ${cell(c.expected)} | ${cell(c.observed)} | ${c.result} |`), '',
    ...(r.findings ?? []).map((f) => `- finding, ${f}`),
    ...(r.accepted ?? []).map((a) => `- accepted without evidence, ${a.scenario}, ${a.reason}`),
    ...(r.basedOn ?? []).map((a) => `- relied on ${a.scenario} run ${a.runId}, ${a.result}`),
    ...r.timings.map((t) => `- ${t.name}, ${t.seconds}s, from ${t.startEvent} to ${t.endEvent}`),
    ...(r.availability ? [`- availability, ${r.availability.failed} of ${r.availability.polls} polls failed, longest gap ${r.availability.longestGapSeconds}s`] : []),
    `- cleanup, ${r.cleanup.result}${r.cleanup.leftovers.length ? `, ${r.cleanup.leftovers.join(', ')}` : ''}${r.cleanup.reason ? `, ${r.cleanup.reason}` : ''}`, '',
  ].join('\n');
}

// A report is never overwritten. Judging a recording again writes the next one.
export function write(report, dir, known = {}) {
  const text = mask(JSON.stringify(report, null, 2), known);
  const left = scan(text, known);
  if (left.length) throw new Error(`report not written, it still carries ${left.join(' and ')}`);
  const clean = JSON.parse(text);
  const errors = validate(clean);
  if (errors.length) throw new Error(`report not written, it breaks the contract. ${errors.join('; ')}`);
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `${clean.scenario}-${clean.cloud}-${clean.scope ? `${clean.scope.name}-part-only-` : ''}${clean.runId}`);
  let path = `${base}.json`;
  for (let n = 2; existsSync(path); n += 1) path = `${base}-judged-${n}.json`;
  writeFileSync(path, `${text}\n`, { flag: 'wx' });
  writeFileSync(path.replace(/\.json$/, '.md'), readable(clean));
  return path;
}
