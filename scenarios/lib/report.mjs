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

export function readable(r) {
  const cell = (s) => String(s).replaceAll('|', '\\|').replaceAll('\n', ' ');
  return [
    `# ${r.scenario} ${SCENARIOS[r.scenario] ?? ''} on ${r.cloud}, ${r.result.toUpperCase()}`, '',
    `Run ${r.runId}, commit ${r.commit.slice(0, 7)}, environment ${r.environment}, ${r.startedAt} to ${r.finishedAt}.`, '',
    '| Check | Expected | Observed | Result |', '|---|---|---|---|',
    ...r.checks.map((c) => `| ${cell(c.name)} | ${cell(c.expected)} | ${cell(c.observed)} | ${c.result} |`), '',
    ...r.timings.map((t) => `- ${t.name}, ${t.seconds}s, from ${t.startEvent} to ${t.endEvent}`),
    ...(r.availability ? [`- availability, ${r.availability.failed} of ${r.availability.polls} polls failed, longest gap ${r.availability.longestGapSeconds}s`] : []),
    `- cleanup, ${r.cleanup.result}${r.cleanup.leftovers.length ? `, ${r.cleanup.leftovers.join(', ')}` : ''}`, '',
  ].join('\n');
}

export function write(report, dir, known = {}) {
  const text = mask(JSON.stringify(report, null, 2), known);
  const left = scan(text, known);
  if (left.length) throw new Error(`report not written, it still carries ${left.join(' and ')}`);
  const clean = JSON.parse(text);
  const errors = validate(clean);
  if (errors.length) throw new Error(`report not written, it breaks the contract. ${errors.join('; ')}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${clean.scenario}-${clean.cloud}-${clean.runId}.json`);
  if (existsSync(path)) throw new Error(`${path} exists, and a run is never overwritten`);
  writeFileSync(path, `${text}\n`);
  writeFileSync(path.replace(/\.json$/, '.md'), readable(clean));
  return path;
}
