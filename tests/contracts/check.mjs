// Compiles every schema in contracts/, validates each example against the
// schema its file name starts with, and proves the rules that matter refuse a
// broken variant, so a loosened schema fails here.
import { readFileSync, readdirSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const load = (p) => JSON.parse(readFileSync(p, 'utf8'));
const files = readdirSync('contracts').filter((f) => f.endsWith('.schema.json'));
// Added first, so one schema can refer to another by its file name.
for (const f of files) ajv.addSchema(load(`contracts/${f}`), f);
const schemas = Object.fromEntries(files.map((f) => [f.replace('.schema.json', ''), ajv.getSchema(f)]));
let failed = 0;
const say = (ok, text) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failed = 1; };

const examples = {};
for (const f of readdirSync('contracts/examples')) {
  const name = f.split('.')[0];
  const doc = load(`contracts/examples/${f}`);
  examples[name] = doc;
  const ok = schemas[name]?.(doc) ?? false;
  say(ok, `${f}${ok ? '' : `: ${ajv.errorsText(schemas[name]?.errors)}`}`);
}
for (const name of Object.keys(schemas)) if (!examples[name]) say(false, `${name} has no example`);

const refuse = (name, text, change) => {
  const doc = structuredClone(examples[name]);
  change(doc);
  say(!schemas[name](doc), `${name} refuses ${text}`);
};
refuse('status-service', 'released on an accepted change', (d) => { d.release.state = 'released'; d.release.confirmation = 'accepted'; });
refuse('status-service', 'an extra field, such as a password', (d) => { d.password = 'x'; });
refuse('status-service', 'a missing health signal', (d) => { delete d.signals.health; });
refuse('status-service', 'a tag in place of a digest', (d) => { d.release.runningDigest = 'v1'; });
refuse('status-service', 'an observedAt that is not a time', (d) => { d.signals.health.observedAt = 'now'; });
refuse('status-list', 'an answer that does not say whether it is whole', (d) => { delete d.truncated; });
refuse('status-list', 'more than 50 services', (d) => { d.items = Array(51).fill(d.items[0]); });
refuse('status-list', 'a service that breaks its own schema', (d) => { d.items[0].release.runningDigest = 'v1'; });
refuse('status-error', 'an error with anything beside its text', (d) => { d.detail = 'x'; });
refuse('status-error', 'an error with no text', (d) => { d.error = ''; });
refuse('validate-claim', 'an unknown result', (d) => { d.result = 'warning'; });
refuse('validate-claim', 'a result with no checks', (d) => { d.checks = []; });
refuse('validate-claim', 'valid with a failed check', (d) => { d.result = 'valid'; });
refuse('validate-claim', 'refused with a check that could not run', (d) => { d.checks[4].status = 'error'; });
refuse('scenario-report', 'an unsanitized report', (d) => { d.sanitized = false; });
refuse('scenario-report', 'a pass with a check not observed', (d) => { d.checks[0].result = 'not-observed'; });
process.exit(failed);
