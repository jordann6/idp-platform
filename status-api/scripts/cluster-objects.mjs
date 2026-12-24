// Prints recorded fixtures as objects for check-cluster.sh, with a fresh Argo
// Application per team and a fresh Azure reading.
//   node scripts/cluster-objects.mjs <recording>...
import { readFileSync } from 'node:fs';

const stamp = (minutes) => new Date(Date.now() + minutes * 60000).toISOString().replace(/\.\d+Z/, 'Z');
const items = [];
for (const name of process.argv.slice(2)) {
  const { service, managed, azureState } = JSON.parse(readFileSync(`tests/StatusApi.Tests/Fixtures/${name}.json`, 'utf8'));
  const team = service.metadata.namespace;
  const read = /^(ecs|cloudrun|containerapp)\./;
  items.push(service, ...managed.filter((m) => read.test(m.apiVersion)).map((m) => ({
    ...m,
    metadata: { ...m.metadata, namespace: team, labels: { ...m.metadata.labels, 'crossplane.io/composite': service.metadata.name } },
  })));
  if (azureState) {
    Object.assign(azureState.data.azureReleases, { observedAt: stamp(0), expiresAt: stamp(5) });
    items.push(azureState);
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
