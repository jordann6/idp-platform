// The control plane. Its answers are what the scenarios test, so nothing here
// decides that a release is ready.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { act, awsEnv, read, readJson } from './exec.mjs';
import { mainFile, ROOT, withMain, yaml } from './github.mjs';

const K = () => ['--kubeconfig', process.env.IDP_KUBECONFIG ?? join(homedir(), '.kube', 'idp-k3s.yaml'), '--context', 'idp-k3s', '--request-timeout=10s'];
export const args = (a) => [...K(), ...a];
export const kubectl = (a, options) => read('kubectl', args(a), options);
export const kube = (a, map) => readJson('kubectl', args([...a, '-o', 'json']), map);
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

// The kinds a policy with a background scan matches, as group/plural. Only
// those can ever have a PolicyReport.
export function reportedKinds() {
  const dir = join(ROOT, 'policies');
  const rules = readdirSync(dir).filter((f) => f.endsWith('.yaml')).map((f) => yaml().parse(readFileSync(join(dir, f), 'utf8')))
    .filter((d) => d.spec.evaluation?.background?.enabled === true).flatMap((d) => d.spec.matchConstraints?.resourceRules ?? []);
  return new Set(rules.flatMap((r) => r.apiGroups.flatMap((g) => r.resources.map((x) => `${g}/${x}`))));
}
const group = (r) => (r.apiVersion.includes('/') ? r.apiVersion.split('/')[0] : '');
const plural = (kind) => kind.toLowerCase().replace(/([^aeiou])y$/, '$1ie').replace(/(s|x|ch|sh)$/, '$1e').concat('s');
const id = (r) => `${group(r)}/${r.kind}/${r.name}`;

// Each composed resource is held against its own report. A kind that no policy
// matches never gets one, so those kinds are named instead.
export async function policy(t) {
  const reports = await kube(['-n', t.team, 'get', 'policyreports'], (d) => d.items.map((i) => ({ scope: i.scope && id(i.scope), pass: i.summary?.pass ?? 0, failed: (i.summary?.fail ?? 0) + (i.summary?.error ?? 0) })));
  const refs = (kind, name) => kube(['-n', t.team, 'get', kind, name], (d) => {
    const all = d.spec.crossplane?.resourceRefs;
    if (!all?.length) throw new Error(`${kind} ${name} lists no composed resource`);
    return all;
  });
  const [web, db] = [await refs('webservice', t.app), await refs('database', t.database)];
  const failed = [reports, web, db].find((r) => !r.ok);
  if (failed) return { ok: false, error: failed.error };
  const kinds = reportedKinds();
  const [covered, bare] = [[], []];
  for (const r of [...web.data, ...db.data]) (kinds.has(`${group(r)}/${plural(r.kind)}`) ? covered : bare).push(r);
  return { ok: true, data: {
    reports: reports.data.length, failed: reports.data.reduce((n, r) => n + r.failed, 0), covered: covered.length,
    missing: covered.filter((r) => !reports.data.some((x) => x.scope === id(r) && x.pass + x.failed > 0)).map((r) => `${r.kind} ${r.name}`),
    noPolicy: [...new Set(bare.map((r) => r.kind))].sort(),
  } };
}

// The cloud region the platform's own map on main gives for the region the
// claim asks for.
export async function mappedRegion(t) {
  const asked = await kube(['-n', t.team, 'get', 'webservice', t.app], (d) => d.spec.region);
  if (!asked.ok) return asked;
  const text = await mainFile('crossplane/environment/platform-regions.yaml').catch(() => null);
  if (text === null) return { ok: false, error: 'the region map on main cannot be read' };
  const map = yaml().parseAllDocuments(text).map((d) => d.toJS());
  const region = map.find((d) => d?.metadata?.labels?.['platform.jordandesigns.io/region'] === asked.data)?.data?.[t.cloud]?.region;
  return region ? { ok: true, data: region } : { ok: false, error: 'the region map does not name the region of the claim' };
}

export const syncPolicy = (t) => kube(['-n', 'argocd', 'get', 'application', t.team], (d) => ({ policy: JSON.stringify(d.spec.syncPolicy), status: d.status?.sync?.status }));

export const refresh = (ctx) => act(ctx, 'merge', 'kubectl', [...K(), '-n', 'argocd', 'annotate', 'application', ctx.target.team, 'argocd.argoproj.io/refresh=hard', '--overwrite']);
// One sync. The application's own sync policy is not touched.
const pruneArgs = (t) => ['-n', 'argocd', 'patch', 'application', t.team, '--type', 'merge', '-p', '{"operation":{"initiatedBy":{"username":"scenario-runner"},"sync":{"prune":true}}}'];
export const pruneOnce = (ctx) => act(ctx, 'delete', 'kubectl', [...K(), ...pruneArgs(ctx.target)]);
export const pruneByHand = (t) => `kubectl ${pruneArgs(t).map((a) => (a.startsWith('{') ? `'${a}'` : a)).join(' ')}`;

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

// Who gh speaks for. A token that cannot see a private repository gets an empty
// list, not an error, so only a classic token with the whole repo scope will
// do. A fine-grained token names no scopes at all, and nothing says which
// repositories it leaves out.
export async function githubLogin() {
  const r = await read('gh', ['api', '-i', 'user']);
  if (!r.ok) return { ok: false, error: r.error };
  const login = r.out.match(/"login":\s*"([A-Za-z0-9-]+)"/)?.[1];
  if (!login) return { ok: false, error: 'gh does not say who is logged in' };
  const scopes = (r.out.match(/^x-oauth-scopes:(.*)$/im)?.[1] ?? '').split(',').map((s) => s.trim());
  return scopes.includes('repo') ? { ok: true, data: login } : { ok: false, error: 'the GitHub token does not name the repo scope, so a private repository could look gone' };
}

// This one is never retired, so a list without it is not the whole list.
const ALWAYS = 'platform.reference-app';

// Which of the two halves outside the catalog are there. An empty answer means
// something only when the right account is asked. So the runner checks the AWS
// account first, notes that both halves were seen before the removal, and
// afterwards takes only the GitHub login it had then.
export async function halves(t, login) {
  const name = `${t.team}.${t.app}`;
  const who = await githubLogin();
  if (!who.ok) return who;
  if (who.data !== login) return { ok: false, error: 'gh is not logged in as it was before the removal' };
  const github = await readJson('gh', ['repo', 'list', ORG, '--limit', '1000', '--json', 'name'], (d) => {
    if (!d.some((x) => x.name === ALWAYS)) throw new Error(`the list lacks ${ALWAYS}`);
    return d.some((x) => x.name === name);
  }, { strict: true });
  const images = await ecr(['describe-repositories'], (d) => d.repositories.some((x) => x.repositoryName === `${ORG}/${name}`), { strict: true });
  if (!github.ok || !images.ok) return github.ok ? images : github;
  return { ok: true, data: [github.data && 'GitHub', images.data && 'ECR Public'].filter(Boolean) };
}

// Read from a fresh checkout of main that holds the last merge. An old
// checkout still has the catalog entry, and then nothing looks orphaned.
export const orphans = (t, commit, login) => withMain(commit, async (dir) => {
  const name = `${t.team}.${t.app}`;
  // The script exits 1 both for orphans and for a failed listing, so the lines
  // decide which one it was.
  const r = await read(join(dir, 'scripts', 'check-scaffolded-repos.sh'), [], { cwd: dir, timeout: 120, env: awsEnv() });
  const lines = (r.out ?? '').split('\n').filter((l) => /: missing /.test(l));
  if (!lines.length && !(r.ok && /every service has all three halves/.test(r.out))) return { ok: false, error: r.error ?? 'the orphan check said nothing' };
  // The script accepts a service that has all three halves. A retired one has
  // to be in none of them.
  const outside = await halves(t, login);
  if (!outside.ok) return outside;
  const left = [...outside.data, ...(existsSync(join(dir, entityPath(t))) || existsSync(join(dir, claimPath(t))) ? ['catalog'] : [])];
  return { ok: true, data: { halves: left, others: lines.map((l) => l.split(':')[0]).filter((n) => n !== name) } };
});

export async function target(cloud) {
  const team = { aws: 'team-demo', azure: 'team-ops', gcp: 'team-data' }[cloud];
  return { cloud, team, app: 'orders-api', service: `idp-${team}-orders-api` };
}
export const claimPath = (t) => `claims/${t.team}/${t.app}.webservice.yaml`;
export const entityPath = (t) => `backstage/catalog/resources/${t.team}/${t.app}.webservice.yaml`;
export const databasePaths = (t) => [`claims/${t.team}/${t.database}.yaml`, `backstage/catalog/resources/${t.team}/${t.database}.yaml`];
