// Validates every answer the tests saved against the status-service contract.
//   node status-api/scripts/validate-responses.mjs <dir>
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(`${process.cwd()}/tests/package.json`);
const Ajv2020 = require('ajv/dist/2020.js').default;
const ajv = new Ajv2020({ allErrors: true, strict: false });
require('ajv-formats').default(ajv);
const valid = ajv.compile(JSON.parse(readFileSync('contracts/status-service.schema.json', 'utf8')));

let services = 0;
let bad = 0;
const files = readdirSync(process.argv[2]).filter((f) => f.endsWith('.json'));
for (const f of files) {
  const body = JSON.parse(readFileSync(`${process.argv[2]}/${f}`, 'utf8'));
  for (const s of body.items ?? [body]) {
    services += 1;
    if (!valid(s)) { bad += 1; console.log(`FAIL ${f}: ${ajv.errorsText(valid.errors)}\n${JSON.stringify(s)}`); }
  }
}
console.log(`${files.length} answers, ${services} services, ${bad} invalid`);
process.exit(bad || !services ? 1 : 0);
