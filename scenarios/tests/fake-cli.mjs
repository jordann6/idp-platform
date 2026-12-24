// Stands in for gh, kubectl, gcloud, aws, az and terraform in the live-path
// tests. It keeps a small state on disk and logs every call.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [tool, ...args] = process.argv.slice(2);
const dir = process.env.FAKE_STATE;
const { url, unreadable = [], scenario } = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
const all = args.join(' ');
appendFileSync(join(dir, 'calls.log'), `${tool} ${all.replaceAll('\n', ' ')}\n`);
const file = (n) => join(dir, n);
const has = (n) => existsSync(file(n));
const age = (n) => (has(n) ? (Date.now() - Number(readFileSync(file(n), 'utf8'))) / 1000 : -1);
const mark = (n) => writeFileSync(file(n), String(Date.now()));
const json = (x) => { process.stdout.write(JSON.stringify(x)); process.exit(0); };
const text = (x) => { process.stdout.write(x); process.exit(0); };
const die = (m) => { process.stderr.write(`${m}\n`); process.exit(1); };
if (unreadable.includes(tool)) die('connection refused');

const V1 = `sha256:${'a'.repeat(64)}`;
const V2 = `sha256:${'b'.repeat(64)}`;
const t = age('merged');
const done = t > 6;
const moving = t >= 0 && !done;
const b8 = scenario === 'B8';
const image = (d) => `public.ecr.aws/x/idp-platform-apps/team-data.orders-api@${d}`;
const was = b8 ? V1 : V2;
const name = (n) => `idp-team-data-orders-api-${n}`;
const claimText = (d) => `spec:\n  image: ${image(d)}\n  size: small\n  environment: dev\n  databaseRef:\n    name: orders-b\n`;
const dbText = (g) => `spec:\n  size: small\n  deletionPolicy: Delete\n${g > 1 ? `  credentialGeneration: ${g}\n` : ''}`;

if (tool === 'gh') {
  if (all.startsWith('pr view')) {
    json({ state: has('merged') ? 'MERGED' : 'OPEN', headRefOid: 'c'.repeat(40), mergeStateStatus: 'CLEAN',
      files: b8 ? [{ path: 'claims/team-data/orders-b.yaml' }] : [{ path: 'claims/team-data/orders-api.webservice.yaml' }, { path: 'backstage/catalog/resources/team-data/orders-api.webservice.yaml' }],
      mergedAt: has('merged') ? new Date(Number(readFileSync(file('merged'), 'utf8'))).toISOString() : null, mergeCommit: has('merged') ? { oid: 'd'.repeat(40) } : null });
  }
  if (all.startsWith('pr diff')) text('diff --git a/x b/x\nindex 1111111..2222222 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n');
  if (all.startsWith('pr checks')) json([{ name: 'templates', bucket: 'pass' }, { name: 'other', bucket: 'skipping' }]);
  if (all.startsWith('pr merge')) { mark('merged'); process.exit(0); }
  if (all.includes('required_status_checks')) json({ contexts: ['templates'] });
  if (all.includes('orders-b.yaml')) text(dbText(all.includes('ref=main') ? 1 : 2));
  if (all.includes('orders-api.webservice.yaml')) text(claimText(V1));
}
if (tool === 'kubectl') {
  if (all.includes('get webservice orders-api')) {
    json({ spec: { image: image(t >= 0 ? V1 : was) }, status: { url, conditions: [{ type: 'Ready', status: moving ? 'False' : 'True' }, { type: 'Synced', status: 'True' },
      { type: 'ReleaseReady', status: moving ? 'False' : 'True', reason: moving ? 'RollingOut' : 'Released', message: '' }] } });
  }
  if (all.includes('get database orders-b')) json({ status: { conditions: [], credentialGeneration: t > 4 ? 2 : 1 } });
  if (all.includes('orders-b-sqluser')) text(t > 1 ? '2' : '1');
  if (all.includes('annotate application')) process.exit(0);
}
if (tool === 'gcloud') {
  if (all.includes('describe idp-throwaway')) json({ status: { url: `${url}/throwaway` } });
  if (all.includes('run services describe')) {
    json({ status: { latestCreatedRevisionName: name(t > 3 ? '00005-new' : '00004-old'), latestReadyRevisionName: name(done ? '00005-new' : '00004-old') },
      spec: { template: { spec: { serviceAccountName: 'idp-app-x@p', containers: [{ image: image(t > 3 ? V1 : was), env: [{ name: 'DB_HOST', value: 'h' }, { name: 'DB_PASSWORD', valueFrom: {} }] }] } } } });
  }
  if (all.startsWith('run deploy idp-throwaway')) { mark('throwaway'); process.exit(0); }
  if (all.startsWith('run services delete idp-throwaway')) { mark('deleted'); process.exit(0); }
  if (all.startsWith('run services list')) json([{ metadata: { name: 'idp-throwaway-b8-proof' } }]);
  if (all.includes('secrets versions list')) json([{ name: `x/${t > 3 ? 2 : 1}`, state: 'ENABLED' }]);
  if (all.includes('sql operations list')) json(t > 2 ? [{ operationType: 'UPDATE_USER', status: 'DONE', endTime: new Date().toISOString() }] : []);
  if (all.startsWith('logging read')) json(has('nolog') ? [] : [{ timestamp: new Date().toISOString(), textPayload: `fail: ${'x'.repeat(400)} 28P01: password authentication failed` }]);
  if (all.includes('print-identity-token')) text('token');
}
die(`fake ${tool} does not know: ${all}`);
