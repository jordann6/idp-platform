// Validates every answer the tests saved, errors too, against the contract.
//   node status-api/scripts/validate-responses.mjs <dir>
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(`${process.cwd()}/tests/package.json`);
const Ajv2020 = require('ajv/dist/2020.js').default;
const ajv = new Ajv2020({ allErrors: true, strict: false });
require('ajv-formats').default(ajv);
const names = ['status-service', 'status-list', 'status-error'].map((n) => `${n}.schema.json`);
for (const n of names) ajv.addSchema(JSON.parse(readFileSync(`contracts/${n}`, 'utf8')), n);

const seen = {};
let bad = 0;
for (const f of readdirSync(process.argv[2]).filter((n) => n.endsWith('.json'))) {
  const body = JSON.parse(readFileSync(`${process.argv[2]}/${f}`, 'utf8'));
  const status = f.match(/-(\d+)\.json$/)[1];
  const name = status !== '200' ? names[2] : body.items ? names[1] : names[0];
  seen[`${status} ${name}`] = (seen[`${status} ${name}`] ?? 0) + 1;
  const valid = ajv.getSchema(name);
  if (!valid(body)) { bad += 1; console.log(`FAIL ${f}: ${ajv.errorsText(valid.errors)}\n${JSON.stringify(body).slice(0, 2000)}`); }
}
for (const k of Object.keys(seen).sort()) console.log(`     ${k}: ${seen[k]}`);
const missing = ['200 status-service', '200 status-list', '401', '403', '404', '429', '503'].filter((k) => !Object.keys(seen).some((s) => s.startsWith(k)));
console.log(`${bad} invalid answers${missing.length ? `, none of ${missing}` : ''}`);
process.exit(bad || missing.length ? 1 : 0);
