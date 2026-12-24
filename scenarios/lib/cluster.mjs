// The control plane. Its answers are what the scenarios test, so nothing here
// decides that a release is ready.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { act, awsEnv, read, readJson } from './exec.mjs';
import { withMain } from './github.mjs';

const K = () => ['--kubeconfig', process.env.IDP_KUBECONFIG ?? join(homedir(), '.kube', 'idp-k3s.yaml'), '--context', 'idp-k3s', '--request-timeout=10s'];
export const kube = (args, map) => readJson('kubectl', [...K(), ...args, '-o', 'json'], map);
const condition = (d, type) => d.status?.conditions?.find((c) => c.type === type);
const G = 'platform.jordandesigns.io/credential-generation';

// Lists names in one namespace. The namespace is proven to exist first, since
// kubectl answers a wrong one with the same "No resources found".
export async function names(team, kinds) {
  const ns = await read('kubectl', [...K(), 'get', 'namespace', team, '-o', 'name'], { strict: true });
  if (!ns.ok) return { ok: false, error: ns.error };
  if (ns.out.trim() !== `namespace/${team}`) return { ok: false, error: `the namespace ${team} is not there` };
  const r = await read('kubectl', [...K(), '-n', team, 'get', kinds, '-o', 'name'], { strict: true });
  return r.ok ? { ok: true, data: { items: r.out.split('\n').filter(Boolean) } } : { ok: false, error: r.error };
}

// Ties reports to one deployment of the service. A claim that is deleted and
// made again gets another UID. It starts with a letter, since twelve digits
// would be masked as an account ID.
export async function deployment(t) {
  const uid = (kind, name) => kube(['-n', t.team, 'get', kind, name], (d) => { if (!d.metadata.uid) throw new Error('no UID'); return d.metadata.uid; });
  const [a, b] = [await uid('webservice', t.app), await uid('database', t.database)];
  if (!a.ok || !b.ok) return a.ok ? b : a;
  return { ok: true, data: createHash('sha256').update(`${a.data}/${b.data}`).digest('hex').slice(0, 12).replace(/^\d/, (d) => 'abcdef'[d % 6]) };
}

// What the Azure readiness checker last wrote, which the claim relies on.
export const releaseState = (t) => kube(['get', 'environmentconfig', 'azure-release-state'], (d) => {
  const all = d.data?.azureReleases;
  const mine = all?.apps?.[t.service];
  if (!mine) throw new Error('the checker does not list this app');
  return { state: mine.state, latest: mine.latestRevision.split('--').at(-1), ready: (mine.readyRevision ?? '').split('--').at(-1), observedAt: all.observedAt, expiresAt: all.expiresAt };
});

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

const ORG = 'idp-platform-apps';
const ecr = (args, map, o) => readJson('aws', ['ecr-public', ...args, '--region', 'us-east-1', '--output', 'json'], map, { env: awsEnv(), ...o });

// The digest of the newest image the service's own CI pushed. Signatures and
// attestations carry sha256- tags and are not images to run.
export const publishedDigest = (t) => ecr(['describe-images', '--repository-name', `${ORG}/${t.team}.${t.app}`], (d) => {
  const images = d.imageDetails.filter((i) => i.imageTags?.some((x) => !x.startsWith('sha256-')));
  if (!images.length) throw new Error('no image yet');
  return images.sort((a, b) => Date.parse(a.imagePushedAt) - Date.parse(b.imagePushedAt)).at(-1).imageDigest;
});

export async function repository(t, digest) {
  const name = `${ORG}/${t.team}.${t.app}`;
  const repo = await readJson('gh', ['api', `repos/${name}`], (d) => d.security_and_analysis?.secret_scanning_push_protection?.status === 'enabled');
  if (!repo.ok) return repo;
  const image = await ecr(['describe-images', '--repository-name', name], (d) => d.imageDetails.some((i) => i.imageDigest === digest));
  if (!image.ok) return image;
  const ci = await readJson('gh', ['run', 'list', '-R', name, '--branch', 'main', '--limit', '20', '--json', 'conclusion'], (d) => d.some((r) => r.conclusion === 'success'));
  return ci.ok ? { ok: true, data: { exists: true, pushProtection: repo.data, published: image.data && ci.data } } : ci;
}

// Read from a fresh checkout of main that holds the last merge. An old
// checkout still has the catalog entry, and then nothing looks orphaned.
export const orphans = (t, commit) => withMain(commit, async (dir) => {
  const name = `${t.team}.${t.app}`;
  // The script exits 1 both for orphans and for a failed listing, so the lines
  // decide which one it was.
  const r = await read(join(dir, 'scripts', 'check-scaffolded-repos.sh'), [], { cwd: dir, timeout: 120, env: awsEnv() });
  const lines = (r.out ?? '').split('\n').filter((l) => /: missing /.test(l));
  if (!lines.length && !(r.ok && /every service has all three halves/.test(r.out))) return { ok: false, error: r.error ?? 'the orphan check said nothing' };
  // The script accepts a service that has all three halves. A retired one has
  // to be in none of them.
  const github = await readJson('gh', ['repo', 'list', ORG, '--limit', '1000', '--json', 'name'], (d) => d.some((x) => x.name === name), { strict: true });
  const images = await ecr(['describe-repositories'], (d) => d.repositories.some((x) => x.repositoryName === `${ORG}/${name}`), { strict: true });
  if (!github.ok || !images.ok) return github.ok ? images : github;
  const halves = [github.data && 'GitHub', images.data && 'ECR Public', (existsSync(join(dir, entityPath(t))) || existsSync(join(dir, claimPath(t)))) && 'catalog'].filter(Boolean);
  return { ok: true, data: { halves, others: lines.map((l) => l.split(':')[0]).filter((n) => n !== name) } };
});

export async function target(cloud) {
  const team = { aws: 'team-demo', azure: 'team-ops', gcp: 'team-data' }[cloud];
  return { cloud, team, app: 'orders-api', service: `idp-${team}-orders-api` };
}
export const claimPath = (t) => `claims/${t.team}/${t.app}.webservice.yaml`;
export const entityPath = (t) => `backstage/catalog/resources/${t.team}/${t.app}.webservice.yaml`;
export const databasePaths = (t) => [`claims/${t.team}/${t.database}.yaml`, `backstage/catalog/resources/${t.team}/${t.database}.yaml`];
