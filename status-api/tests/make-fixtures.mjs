// Writes tests/StatusApi.Tests/Fixtures/<case>.json from the Composition's own
// render cases, so the API is tested on the conditions the platform writes
// and the provider fields it reads. Each file holds the rendered WebService
// and the observed managed resources with the rendered spec laid over them,
// which is what the cluster holds once Crossplane has applied the render.
//
//   CHECK_OUT=<dir> scripts/check-compositions.sh
//   node status-api/tests/make-fixtures.mjs <dir>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { parseAllDocuments } = createRequire(`${process.cwd()}/tests/package.json`)('yaml');

const out = process.argv[2];
const docs = (p) => parseAllDocuments(readFileSync(p, 'utf8')).map((d) => d.toJS()).filter(Boolean);
const merge = (a, b) => (b && typeof b === 'object' && !Array.isArray(b) && a && typeof a === 'object'
  ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, k in b ? merge(a[k], b[k]) : a[k]]))
  : b);
const role = (d) => d.metadata?.annotations?.['crossplane.io/composition-resource-name'];
// azure-accepted is not made here. It records the Composition from before the
// readiness checker, whose Released meant only that Azure accepted the release.
const cases = {
  'aws-released': 'webservice-aws-release-done',
  'aws-failed': 'webservice-aws-release-failed',
  'aws-rolling': 'webservice-aws-release-inflight',
  'aws-first-failed': 'webservice-aws-first-failed',
  'aws-rolled-back': 'webservice-aws-release-rolled-back',
  'aws-other-reading': 'webservice-aws-release-other-reading',
  'aws-stale': 'webservice-aws-release-checker-stale',
  'aws-missing': 'webservice-aws-release-checker-missing',
  'azure-failed': 'webservice-azure-release-failed',
  'azure-rolling': 'webservice-azure-release-inflight',
  'azure-released': 'webservice-azure-release-done',
  'azure-pending': 'webservice-azure-release-accepted',
  'azure-never-ready': 'webservice-azure-release-never-ready',
  'azure-stale': 'webservice-azure-release-checker-stale',
  'azure-missing': 'webservice-azure-release-checker-missing',
  'azure-far-ahead': 'webservice-azure-release-checker-far-ahead',
  'azure-update-failed': 'webservice-azure-release-update-failed',
  'azure-no-revision-name': 'webservice-azure-release-no-revision-name',
  'azure-aba': 'webservice-azure-release-aba',
  'azure-behind': 'webservice-azure-release-checker-behind',
  'gcp-released': 'webservice-gcp-bound-steady',
  'gcp-failed': 'webservice-gcp-release-failed',
  'gcp-rolling': 'webservice-gcp-release-inflight',
};
// The render cases leave out most of what a provider reports. What is missing
// is filled in from the rendered spec, in the shape the provider gives it
// (provider-gcp-cloudrun v3.0.0 and provider-aws-elbv2 v2.8.1), so a settled
// resource looks settled. Whatever a case does record is kept.
const pick = (from, ...keys) => Object.fromEntries(keys.filter((k) => k in from).map((k) => [k, from[k]]));
const reported = {
  V2Service: ({ ingress, template: { containers: [app], ...template } }, at) => ({
    ingress,
    ...at,
    template: {
      ...pick(template, 'serviceAccount', 'vpcAccess'),
      // A zero is left out.
      scaling: pick(template.scaling, 'maxInstanceCount'),
      ...at.template,
      containers: at.template.containers.map((c) => ({
        ...pick(app, 'ports', 'startupProbe'),
        ...c,
        // The provider keeps these as a set, in an order of its own.
        env: (app.env ?? []).map((e) => c.env?.find((x) => x.name === e.name) ?? e).reverse(),
      })),
    },
  }),
  LBTargetGroup: ({ healthCheck }, at) => ({ healthCheck, ...at }),
  LBListenerRule: ({ listenerArn }, at) => ({ listenerArn, ...at }),
};
for (const [name, dir] of Object.entries(cases)) {
  const rendered = docs(`${out}/${dir}/rendered.yaml`);
  const service = rendered.find((d) => d.kind === 'WebService');
  const managed = docs(`tests/render/cases/${dir}/observed.yaml`).map((m) => {
    const want = rendered.find((d) => role(m) && role(d) === role(m));
    const spec = want ? merge(m.spec, want.spec) : m.spec;
    const at = m.status?.atProvider;
    return { ...m, spec, status: { ...m.status, ...(at && { atProvider: reported[m.kind]?.(spec.forProvider, at) ?? at }) } };
  });
  // The render has no API server, so it has no generations. Crossplane 2.4.2
  // sets observedGeneration on the conditions it writes itself, Synced and
  // Ready, and never on the ones a function writes, such as ReleaseReady.
  service.metadata.generation = 3;
  for (const c of service.status.conditions) if (['Synced', 'Ready'].includes(c.type)) c.observedGeneration = 3;
  const required = `tests/render/cases/${dir}/required.yaml`;
  const state = (cloud) => (existsSync(required) ? docs(required).find((d) => d.metadata?.name === `${cloud}-release-state`) : undefined);
  writeFileSync(`status-api/tests/StatusApi.Tests/Fixtures/${name}.json`, `${JSON.stringify({ service, managed, azureState: state('azure'), awsState: state('aws') }, null, 2)}\n`);
}
