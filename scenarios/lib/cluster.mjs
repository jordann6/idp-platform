// The control plane. Its answers are what the scenarios test, so nothing here
// decides that a release is ready.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { act, read, readJson } from './exec.mjs';
import { mainFile, ROOT } from './github.mjs';

const K = () => ['--kubeconfig', process.env.IDP_KUBECONFIG ?? join(homedir(), '.kube', 'idp-k3s.yaml'), '--context', 'idp-k3s', '--request-timeout=10s'];
export const kube = (args, map) => readJson('kubectl', [...K(), ...args, '-o', 'json'], map);
const condition = (d, type) => d.status?.conditions?.find((c) => c.type === type);
const G = 'platform.jordandesigns.io/credential-generation';

export async function names(args) {
  const r = await read('kubectl', [...K(), 'get', ...args, '-o', 'name']);
  return r.ok ? { ok: true, data: { items: r.out.split('\n').filter(Boolean) } } : { ok: false, error: r.error };
}

export const claim = (t) => kube(['-n', t.team, 'get', 'webservice', t.app], (d) => {
  const r = condition(d, 'ReleaseReady');
  return {
    digest: d.spec.image.split('@')[1], url: d.status?.url,
    ready: condition(d, 'Ready')?.status ?? 'Unknown', synced: condition(d, 'Synced')?.status ?? 'Unknown',
    release: r ? { status: r.status, reason: r.reason, message: r.message ?? '' } : null,
  };
});

export const database = (t) => kube(['-n', t.team, 'get', 'database', t.database], (d) => ({
  ready: condition(d, 'Ready')?.status ?? 'Unknown', synced: condition(d, 'Synced')?.status ?? 'Unknown',
  generation: d.status?.credentialGeneration ?? 0, connectionSecret: d.status?.connectionSecret,
}));

// Key names only. The template never prints a value.
export async function connectionKeys(t) {
  const db = await database(t);
  if (!db.ok) return db;
  const r = await read('kubectl', [...K(), '-n', t.team, 'get', 'secret', db.data.connectionSecret, '-o', 'go-template={{range $k, $v := .data}}{{$k}} {{end}}']);
  return r.ok ? { ok: true, data: { keys: r.out.trim().split(' ').filter(Boolean) } } : { ok: false, error: r.error };
}

// The generation the platform last wrote a password for, from the annotation.
export async function passwordGeneration(t) {
  const secret = `${t.database}-${{ aws: 'master', azure: 'pgadmin', gcp: 'sqluser' }[t.cloud]}`;
  const r = await read('kubectl', [...K(), '-n', t.team, 'get', 'secret', secret, '-o', `go-template={{index .metadata.annotations "${G}"}}`]);
  const n = Number(r.out);
  return r.ok && n > 0 ? { ok: true, data: n } : { ok: false, error: r.error ?? 'no generation on the password Secret' };
}

export const vaultVersion = (t) => kube(['-n', t.team, 'get', 'secrets.keyvault.azure.m.upbound.io'], (d) => {
  const mine = d.items.filter((i) => i.metadata.labels?.['crossplane.io/composite'] === t.database);
  if (mine.length !== 1) throw new Error(`${mine.length} vault secrets for ${t.database}`);
  if (!mine[0].status.atProvider.version) throw new Error('no version');
  return mine[0].status.atProvider.version;
});

export const policy = (t) => kube(['-n', t.team, 'get', 'policyreports'], (d) => ({
  reports: d.items.length, failed: d.items.reduce((n, i) => n + (i.summary?.fail ?? 0) + (i.summary?.error ?? 0), 0),
}));

export const syncPolicy = (t) => kube(['-n', 'argocd', 'get', 'application', t.team], (d) => ({ policy: JSON.stringify(d.spec.syncPolicy), status: d.status?.sync?.status }));

export const refresh = (ctx) => act(ctx, 'merge', 'kubectl', [...K(), '-n', 'argocd', 'annotate', 'application', ctx.target.team, 'argocd.argoproj.io/refresh=hard', '--overwrite']);
// One sync. The application's own sync policy is not touched.
export const pruneOnce = (ctx) => act(ctx, 'delete', 'kubectl', [...K(), '-n', 'argocd', 'patch', 'application', ctx.target.team, '--type', 'merge', '-p',
  '{"operation":{"initiatedBy":{"username":"scenario-runner"},"sync":{"prune":true}}}']);

export async function repository(t, digest) {
  const name = `idp-platform-apps/${t.team}.${t.app}`;
  const repo = await readJson('gh', ['api', `repos/${name}`], (d) => d.security_and_analysis?.secret_scanning_push_protection?.status === 'enabled');
  if (!repo.ok) return repo;
  const image = await readJson('aws', ['ecr-public', 'describe-images', '--region', 'us-east-1', '--repository-name', name, '--output', 'json'], (d) => d.imageDetails.some((i) => i.imageDigest === digest));
  if (!image.ok) return image;
  const ci = await readJson('gh', ['run', 'list', '-R', name, '--branch', 'main', '--limit', '20', '--json', 'conclusion'], (d) => d.some((r) => r.conclusion === 'success'));
  return ci.ok ? { ok: true, data: { exists: true, pushProtection: repo.data, published: image.data && ci.data } } : ci;
}

// The script exits 1 both for orphans and for a failed listing, so the lines
// decide which one it was.
export async function orphans() {
  const r = await read(join(ROOT, 'scripts', 'check-scaffolded-repos.sh'), [], { cwd: ROOT, timeout: 120 });
  const items = (r.out ?? '').split('\n').filter((l) => /: missing /.test(l));
  if (items.length) return { ok: true, data: { count: items.length, items } };
  return r.ok && /every service has all three halves/.test(r.out) ? { ok: true, data: { count: 0, items: [] } } : { ok: false, error: r.error ?? 'the orphan check said nothing' };
}

export async function target(cloud) {
  const team = { aws: 'team-demo', azure: 'team-ops', gcp: 'team-data' }[cloud];
  return { cloud, team, app: 'orders-api', service: `idp-${team}-orders-api` };
}
export const claimPath = (t) => `claims/${t.team}/${t.app}.webservice.yaml`;
export const entityPath = (t) => `backstage/catalog/resources/${t.team}/${t.app}.webservice.yaml`;
export const databasePaths = (t) => [`claims/${t.team}/${t.database}.yaml`, `backstage/catalog/resources/${t.team}/${t.database}.yaml`];
export { mainFile };
