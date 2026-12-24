// Prints recorded fixtures as objects for check-cluster.sh, with a fresh Argo
// Application per team and fresh readings. The AWS one is what the real checker
// writes (tests/make-aws-readings.py).
//   node scripts/cluster-objects.mjs <recording>...
import { readFileSync } from 'node:fs';

const stamp = (minutes) => new Date(Date.now() + minutes * 60000).toISOString().replace(/\.\d+Z/, 'Z');
const fresh = (releases) => ({ ...releases, observedAt: stamp(0), expiresAt: stamp(5) });
const items = [];
for (const name of process.argv.slice(2)) {
  const { service, managed, azureState, awsState } = JSON.parse(readFileSync(`tests/StatusApi.Tests/Fixtures/${name}.json`, 'utf8'));
  const team = service.metadata.namespace;
  const read = /^(ecs|elbv2|cloudrun|containerapp)\./;
  items.push(service, ...managed.filter((m) => read.test(m.apiVersion)).map((m) => ({
    ...m,
    metadata: { ...m.metadata, namespace: team, labels: { ...m.metadata.labels, 'crossplane.io/composite': service.metadata.name } },
  })));
  if (azureState) {
    items.push({ ...azureState, data: { azureReleases: fresh(azureState.data.azureReleases) } });
  }
  if (awsState) {
    const readings = JSON.parse(readFileSync('tests/StatusApi.Tests/Readings/aws.json', 'utf8'));
    items.push({ ...awsState, data: { awsReleases: fresh(readings['ready-2']) } });
  }
  items.push({
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: { name: team, namespace: 'argocd' },
    spec: { source: { repoURL: 'https://github.com/jordann6/idp-platform.git', path: `claims/${team}`, targetRevision: 'main' } },
    status: {
      reconciledAt: stamp(0),
      resources: [{ group: 'platform.jordandesigns.io', kind: 'WebService', name: service.metadata.name, status: 'Synced' }],
    },
  });
}
console.log(JSON.stringify({ apiVersion: 'v1', kind: 'List', items }));
