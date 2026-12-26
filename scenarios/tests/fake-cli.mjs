// Stands in for gh, git, kubectl, terraform and the three cloud CLIs in the
// live-path tests. It keeps a small state on disk and logs every call.
// config.json says what goes wrong.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploy, rotate } from '../lib/change.mjs';
import { sizeOf } from '../lib/clouds.mjs';
import { refusals } from './fake-refusals.mjs';

const [tool, ...args] = process.argv.slice(2);
const dir = process.env.FAKE_STATE;
const c = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
const all = args.join(' ');
appendFileSync(join(dir, 'calls.log'), `${tool} ${all.replaceAll('\n', ' ')}\n`);
const file = (n) => join(dir, n);
// A slow merge or create is written with the time it lands.
const has = (n) => existsSync(file(n)) && !(Number(readFileSync(file(n), 'utf8')) > Date.now());
const when = (n) => (has(n) ? Number(readFileSync(file(n), 'utf8')) : null);
const age = (n) => (has(n) ? (Date.now() - when(n)) / 1000 : -1);
const mark = (n, late = 0) => writeFileSync(file(n), String(Date.now() + late));
// Counts calls, for what goes wrong a number of times.
const count = (n) => { appendFileSync(file(n), '1'); return readFileSync(file(n), 'utf8').length; };
const slow = (ms) => new Promise((r) => { setTimeout(r, ms); });
// Written in one go. An exit while a pipe still drains cuts the answer short.
const out = (x, err = '') => { if (err) writeFileSync(2, err); writeFileSync(1, typeof x === 'string' ? x : JSON.stringify(x)); process.exit(0); };
const die = (m) => { process.stderr.write(`${m}\n`); process.exit(1); };
const is = (...parts) => parts.every((p) => all.includes(p));
const time = (ms) => new Date(ms + (c.skew ?? 0) * 1000).toISOString();
if (c.unreadable?.includes(tool)) die('connection refused for someone.real@example.com');
for (const [pattern, text] of Object.entries(c.stderr ?? {})) if (`${tool} ${all}`.includes(pattern)) out('', text);
for (const pattern of c.broken ?? []) if (`${tool} ${all}`.includes(pattern)) die('denied for someone.real@example.com');

const { cloud, scenario } = c;
const team = { aws: 'team-demo', azure: 'team-ops', gcp: 'team-data' }[cloud];
const svc = `idp-${team}-orders-api`;
const V1 = `sha256:${'a'.repeat(64)}`;
const V2 = `sha256:${'b'.repeat(64)}`;
const repo = `idp-platform-apps/${team}.orders-api`;
const image = (d) => `public.ecr.aws/x/${repo}@${d}`;
// A new service runs the reference app until its first deploy.
const startImage = (d) => (scenario === 'B1' ? image(d).replace(repo, 'idp-platform-apps/platform.reference-app') : image(d));
const paths = [`claims/${team}/orders-api.webservice.yaml`, `backstage/catalog/resources/${team}/orders-api.webservice.yaml`, `claims/${team}/orders.yaml`, `backstage/catalog/resources/${team}/orders.yaml`];

// B4 goes from V2 back to V1, B3 from V1 to V2. PR 7 is the change. In B10,
// PR 7 retires the service and PR 8 the database. In B1, PR 5 has the claims.
const [from, to] = { B4: [V2, V1], B3: [V1, V2], B1: [V1, V2], B2: [V1, V2] }[scenario] ?? [V1, V1];
const t = scenario === 'B10' ? -1 : age('merged-7');
const b8 = scenario === 'B8';
const b10 = scenario === 'B10';
const bad = scenario === 'B3';
const moved = t > 0.8;
// A broken release is over only after the runner has read it. A fixed time
// would pass unseen on a busy machine.
const ended = t > 2.6 && (!bad || has('shown'));
const show = () => { if (bad && moved && !has('shown')) mark('shown'); };
const oldRev = { aws: '7', azure: '0000001', gcp: '00004-old' }[cloud];
const newRev = { aws: '8', azure: '0000002', gcp: '00005-new' }[cloud];
const latest = !moved || (bad && ended && cloud === 'aws') ? oldRev : newRev;
const good = ended && !bad;
const readyRev = good ? newRev : oldRev;
const running = latest === newRev ? to : from;
const serviceGone = b10 && age('merged-7') > 0.5;
const pruned = c.prunedByHand || age('pruned') > 0.3;
const dbGone = b10 && pruned;
// The repository is there until the prune. c.repos is what is left after it.
const own = `${team}.orders-api`;
const repos = b10 && !pruned ? [...new Set([own, ...(c.repos ?? [])])].filter((r) => !(c.neverIn === tool && r === own)) : c.repos ?? [];

const meta = (name) => `metadata:\n  name: ${name}\n  namespace: ${team}\n`;
const select = `  crossplane:\n    compositionSelector:\n      matchLabels:\n        platform.jordandesigns.io/cloud: ${cloud}\n`;
const main = {
  [paths[0]]: `kind: WebService\n${meta('orders-api')}spec:\n${select}  region: us-east\n  image: ${startImage(from)}\n  size: small\n  databaseRef:\n    name: orders\n`,
  [paths[1]]: `metadata:\n  annotations:\n    platform.jordandesigns.io/repository: ${repo}\n    platform.jordandesigns.io/image: "${startImage(from)}"\n    platform.jordandesigns.io/size: small\n`,
  [paths[2]]: `kind: Database\n${meta('orders')}spec:\n${select}  size: small\n  deletionPolicy: ${c.deletionPolicy ?? 'Delete'}\n`,
  [paths[3]]: 'kind: Resource\n',
  'crossplane/environment/platform-regions.yaml': readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'crossplane', 'environment', 'platform-regions.yaml'), 'utf8').replaceAll(/^( {4}region: ).*$/gm, (l, p) => (c.mapSays ? `${p}${c.mapSays}` : l)),
};
function head() {
  if (has('head.json')) return JSON.parse(readFileSync(file('head.json'), 'utf8'));
  if (b8) return { ...main, [paths[2]]: rotate(main[paths[2]]).claim, ...c.head };
  if (b10 || c.first) return main;
  const d = deploy(main[paths[0]], main[paths[1]], to, scenario === 'B2' ? 'medium' : undefined);
  return { ...main, [paths[0]]: d.claim, [paths[1]]: d.entity, ...(c.extra ? { [paths[0]]: `${d.claim}${c.extra}` } : {}) };
}

if (tool === 'terraform') out({ provider_role_arn: `arn:aws:iam::${'1'.repeat(12)}:role/x`, subscription_id: 'sub-real-1', tenant_id: 'tenant-real-1', project_id: 'example-project-1', key_vault_id: '/x/vaults/kv' }[args.at(-1)] ?? die('no output'));

if (tool === 'git') {
  if (is('rev-parse HEAD')) out(`${'f'.repeat(40)}\n`);
  if (is('worktree add')) {
    const to2 = args.includes('--detach') ? args.at(-2) : args.at(-2);
    mkdirSync(join(to2, 'scripts'), { recursive: true });
    copyFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'check-scaffolded-repos.sh'), join(to2, 'scripts', 'check-scaffolded-repos.sh'));
    writeFileSync(join(to2, 'scripts', 'check-claim-entities.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    if (c.orphansSilent) writeFileSync(join(to2, 'scripts', 'check-scaffolded-repos.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const keep = args.includes('--detach') ? (c.staleMain ? paths.slice(0, 2) : []) : paths;
    for (const p of keep) { mkdirSync(dirname(join(to2, p)), { recursive: true }); writeFileSync(join(to2, p), p === paths[1] && c.staleMain ? `    platform.jordandesigns.io/repository: ${repo}\n` : main[p]); }
    process.exit(0);
  }
  if (is('commit -q')) { writeFileSync(file('head.json'), JSON.stringify(Object.fromEntries(paths.filter((p) => existsSync(join(args[1], p))).map((p) => [p, readFileSync(join(args[1], p), 'utf8')])))); process.exit(0); }
  if (is('merge-base') && c.notMerged) process.exit(1);
  process.exit(0);
}

if (tool === 'gh') {
  const n = args[2];
  const second = n === '8' || /[bc]{39}8/.test(all);
  const files = n === '5' || /[bc]{39}5/.test(all) ? paths : b10 ? (!second ? paths.slice(0, 2) : paths.slice(2)) : b8 ? [paths[2]] : paths.slice(0, 2);
  const sha = c.headMoves && has('checked') ? '9'.repeat(40) : (has(`updated-${n}`) ? 'b' : 'c').repeat(39) + (['5', '8'].includes(n) ? n : '7');
  if (is('api -i user')) out(`HTTP/2.0 200 OK${c.scopes === null ? '' : `\r\nX-Oauth-Scopes: ${c.scopes ?? 'repo, read:org'}`}\r\n\r\n{"login":"${c.login ?? 'operator'}","id":1}`);
  if (is('api -i')) out(c.noDate ? 'HTTP/2.0 200 OK\r\n\r\n{}' : `HTTP/2.0 200 OK\r\nDate: ${new Date(Date.now() + ((c.skew ?? 0) + (c.drift && has(`merged-${b10 ? 8 : 7}`) ? c.drift : 0)) * 1000).toUTCString()}\r\n\r\n{}`);
  const listed = all.match(/pulls\/(\d+)\/files/);
  if (listed) {
    const mine = scenario === 'B9' ? [`claims/${team}/b9.yaml`, `backstage/catalog/resources/${team}/b9.yaml`] : listed[1] === '5' ? paths : b10 ? (listed[1] !== '8' ? paths.slice(0, 2) : paths.slice(2)) : b8 ? [paths[2]] : paths.slice(0, 2);
    out([...mine, ...(c.extraFile ? [c.extraFile] : [])].map((filename, i) => ({ filename, status: c.renamedFrom && !i ? 'renamed' : 'modified', ...(c.renamedFrom && !i ? { previous_filename: c.renamedFrom } : {}) })));
  }
  if (is('pr view', 'author')) out({ state: 'OPEN', baseRefName: 'main', author: { login: c.author ?? 'app/idp-platform-copilot', is_bot: true }, reviewDecision: 'REVIEW_REQUIRED' });
  if (is('pr view')) {
    if (c.landsOnView && has('refused') && count('later') === c.landsOnView) mark(`merged-${n}`);
    const m = has(`merged-${n}`);
    if (m && (c.viewFails ?? 0) >= count('views')) die('HTTP 502');
    out({ state: m ? 'MERGED' : 'OPEN', baseRefName: c.base ?? 'main', headRefOid: sha, reviewDecision: c.changesRequested === true || (c.changesRequested === 'later' && has('checked')) ? 'CHANGES_REQUESTED' : 'REVIEW_REQUIRED', mergeStateStatus: c.behind && !has(`updated-${n}`) ? 'BEHIND' : 'CLEAN',
      mergedAt: m ? time(when(`merged-${n}`)) : null, mergeCommit: m ? { oid: 'd'.repeat(40) } : null });
  }
  if (is('pr update-branch')) { mark(`updated-${n}`); process.exit(0); }
  if (is('pr checks')) {
    const pending = !has('asked') || age('asked') < (c.pendingFor ?? 0);
    if (!has('asked')) mark('asked');
    if (!pending || !c.pendingFor) mark('checked');
    // As CI does, an image of another repository than the service's own is refused.
    const foreign = scenario === 'B1' && n === '7' && !head()[paths[0]].includes(`  image: ${image(to)}\n`);
    out(pending && c.pendingFor ? [] : [{ name: 'templates', bucket: foreign ? 'fail' : 'pass' }, { name: 'other', bucket: 'skipping' }]);
  }
  if (is('pr merge')) { if (!is(' --admin')) die('GraphQL: Repository rule violations found\n\nAt least 1 approving review is required by reviewers with write access.\n (mergePullRequest)'); if (!is(`--match-head-commit ${sha}`)) die('GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)'); if (c.mergeSays && (c.mergeSaysTimes ?? 1e6) >= count('refusals')) { mark('refused'); if (c.landsAfter) mark(`merged-${n}`, c.landsAfter); die(c.mergeSays); } mark(`merged-${n}`, c.slowMerge); await slow(c.slowMerge ?? 0); mark('merge-client-ended'); process.exit(0); }
  if (is('pr create')) out('https://github.com/x/y/pull/7\n');
  if (is('branches/main/protection')) out({ required_status_checks: { contexts: ['templates'], strict: c.strict ?? true }, enforce_admins: { enabled: !(c.admins === false || (c.adminsOffLater && has('checked'))) } });
  if (is('rules/branches/main')) out([{ type: 'pull_request', parameters: { required_approving_review_count: c.approvals ?? 1, require_code_owner_review: true, dismiss_stale_reviews_on_push: true } }]);
  if (is('pr list')) out(c.mergedByCopilot ?? []);
  if (is('commits/main')) out({ sha: 'e'.repeat(40) });
  if (is('git/trees')) out({ truncated: false, tree: ['README.md', ...paths.filter((p) => !files.includes(p) || c.notDeleted)].map((path) => ({ path })) });
  if (is('/contents/')) {
    const [, path, ref] = all.match(/contents\/(\S+)\?ref=(\S+)/);
    if (path === '.github/CODEOWNERS') out('# owners\n* @Owner\n');
    out((ref === 'main' || ref === 'e'.repeat(40) || /5$/.test(ref) ? main : head())[path]);
  }
  if (is('run list')) out([{ conclusion: 'success' }]);
  if (is('/idp-platform-apps/') || is('api repos/idp-platform-apps')) out({ security_and_analysis: { secret_scanning_push_protection: { status: 'enabled' } } });
  if (is('repo list')) out(all.includes('--jq') ? `${repos.join('\n')}\n` : [...(c.shortList ? [] : ['platform.reference-app']), ...repos].map((name) => ({ name })));
}

if (['B5', 'B6', 'B7', 'B9'].includes(scenario)) await refusals({ tool, args, all, is, out, die, has, mark, c, team, cloud, file, count });

const moving = t >= 0 && !ended;
const ref = (group, kind) => ({ apiVersion: `${group}.${cloud}.m.upbound.io/v1beta1`, kind, name: `orders-${kind.toLowerCase()}` });
const secret = { apiVersion: 'v1', kind: 'Secret', name: 'orders-conn' };
const composed = {
  aws: { webservice: [ref('ecs', 'TaskDefinition'), ref('iam', 'RolePolicy')], database: [ref('rds', 'Instance'), secret] },
  azure: { webservice: [ref('containerapp', 'ContainerApp')], database: [ref('dbforpostgresql', 'FlexibleServer'), secret] },
  gcp: { webservice: [ref('cloudrun', 'V2Service'), ref('cloudplatform', 'ServiceAccount')], database: [ref('sql', 'DatabaseInstance'), ref('sql', 'User'), secret] },
}[cloud];
if (tool === 'kubectl') {
  if (is('get namespace')) out(c.noNamespace ? '' : `namespace/${team}\n`);
  if (is('get application')) out({ spec: { syncPolicy: { automated: { prune: !(c.syncChanged && has('pruned')) } } }, status: { sync: { status: age('merged-8') > (c.outOfSyncAfter ?? 0) && has('merged-8') ? 'OutOfSync' : 'Synced' } } });
  if (is('patch application')) { if (is('"prune":true')) mark('pruned'); process.exit(0); }
  if (is('annotate application')) process.exit(0);
  if (is('get managed')) out(dbGone && !c.managedStuck ? '' : 'instance/orders\n', dbGone ? `No resources found in ${team} namespace.\n` : '');
  if (is('get webservice,database')) out(dbGone ? '' : 'database/orders\n');
  if (is('get webservice orders-api')) {
    const wrong = c.claimLies && moved;
    const s = bad && ended ? ['False', 'RolloutFailed', c.message ?? 'the release failed'] : moving && !(b8 && t < 2) ? ['False', 'RollingOut', ''] : ['True', 'Released', ''];
    const end = c.claimEnds && ended ? ['False', c.claimEnds, ''] : wrong ? ['True', 'Released', ''] : s;
    out({ metadata: { uid: c.uid ?? 'uid-ws' }, spec: { region: 'us-east', crossplane: { resourceRefs: composed.webservice }, image: image(t >= 0 ? to : from) }, status: { url: c.url, conditions: [{ type: 'Ready', status: end[0] }, { type: 'Synced', status: 'True' }, { type: 'ReleaseReady', status: end[0], reason: end[1], message: end[2] }] } });
  }
  if (is('get webservice')) out(serviceGone ? '' : 'webservice/orders-api\n');
  if (is('get policyreports')) out({ items: [...composed.webservice, ...composed.database].filter((r) => /Instance$|FlexibleServer$|V2Service|ContainerApp|TaskDefinition/.test(r.kind) && r.kind !== c.noReport).map((scope) => ({ scope, summary: { pass: 3 } })) });
  if (is('go-template={{range')) out(c.keys ?? 'dbname host password port sslmode username ');
  if (is('get database orders')) out({ metadata: { uid: 'uid-db' }, spec: { crossplane: { resourceRefs: composed.database } }, status: { conditions: [{ type: 'Ready', status: 'True' }, { type: 'Synced', status: 'True' }], connectionSecret: 'orders-connection', credentialGeneration: t > (c.statusEarly ? 0.1 : 1.6) ? 2 : 1 } });
  if (is('get secret orders-')) out(t > 0.4 ? '2' : '1');
  if (is('secrets.keyvault')) out({ items: [{ metadata: { labels: { 'crossplane.io/composite': 'orders' } }, status: { atProvider: { version: t > 1.2 ? 'v2' : 'v1' } } }] });
  if (is('azure-release-state')) {
    const seen = c.checkerStale ? Date.now() - 3600e3 : Date.now();
    out({ data: { azureReleases: { observedAt: time(seen), expiresAt: time(seen + 300e3), apps: { [svc]: { state: c.checkerWrong || latest === readyRev ? 'ready' : bad && ended ? 'not-ready' : 'pending', latestRevision: `${svc}--${latest}`, readyRevision: `${svc}--${c.checkerWrong ? latest : readyRev}` } } } } });
  }
}

// The provider's updates, and an audit log that lags or not.
const m7 = when('merged-7');
// With retryLate the second update is in the log only five seconds after the first look,
// although a newer event is there at once.
const updates = () => { if (!has('audited')) writeFileSync(file('audited'), String(Date.now())); const late = c.retryLate && Date.now() - Number(readFileSync(file('audited'), 'utf8')) < 5000; return [m7 + 900, ...(c.retry && !late ? [m7 + 4200] : [])].filter((x) => m7 && x < Date.now()); };
const newest = c.auditLag ? m7 + 3000 : Date.now();
const names = { aws: { service: svc, database: `idp-${team}-orders`, secret: `idp/${team}/orders`, identity: `${svc}-1a2b` }, azure: { service: svc, database: `idp-${team}-orders-9f`, secret: `idp-${team}-orders`, identity: `id-${svc}` }, gcp: { service: svc, database: `idp-${team}-orders`, secret: `idp-${team}-orders`, identity: 'idp-app-1a2b3c' } }[cloud];
const left = (k) => [...((k === 'service' ? serviceGone : k === 'identity' ? serviceGone : dbGone) && !c.left?.includes(k) || c.missing === k ? [] : [names[k]]), ...(c.others?.[k] ?? [])];
const throwaways = [...new Set(readFileSync(join(dir, 'calls.log'), 'utf8').match(/idp-throwaway-b8-[0-9a-f]{4}(?:-before|-after)?/g))];
const others = b8 ? ['idp-throwaway-b8-other'] : [];
const migrate = (line) => (c.quiet ? 'nothing' : line);
const refused = `fail: ${'x'.repeat(400)} 28P01: password authentication failed`;
const loginText = () => migrate(t > 1 && !c.oldWorks ? refused : 'schema is current');

if (tool === 'aws') {
  // Only the profile the platform uses reaches its account.
  const elsewhere = c.wrongAccount || process.env.AWS_PROFILE !== 'mgmt';
  const taskNames = c.tasks ?? [];
  const td = (rev) => `arn:aws:ecs:us-east-1:${'1'.repeat(12)}:task-definition/${svc}:${rev}`;
  if (is('sts get-caller-identity')) out({ Account: elsewhere ? '2'.repeat(12) : '1'.repeat(12) });
  if (is('ecs describe-services')) {
    if (serviceGone) die('gone');
    const d = [{ status: 'PRIMARY', taskDefinition: td(latest), runningCount: latest === readyRev ? 1 : 0, rolloutState: latest === readyRev && !(good && t < 3.4) ? 'COMPLETED' : 'IN_PROGRESS' }];
    if (latest !== readyRev) d.push({ status: 'ACTIVE', taskDefinition: td(readyRev), runningCount: 1, rolloutState: 'COMPLETED' });
    show();
    out({ failures: [], services: [{ serviceArn: `arn:aws:ecs:us-east-1:1:service/c/${svc}`, loadBalancers: [{ targetGroupArn: 'arn:x:targetgroup/own/1a' }], taskDefinition: td(latest), deployments: d, networkConfiguration: {} }] });
  }
  if (is('describe-task-definition')) {
    out({ taskDefinition: { cpu: '256', memory: '512', executionRoleArn: `arn:aws:iam::${'1'.repeat(12)}:role/idp-apps/${names.identity}`, containerDefinitions: [{ image: image(all.includes(`:${newRev} `) ? to : from), environment: [],
      secrets: [{ name: 'DB_PASSWORD', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:x' }], logConfiguration: { options: { 'awslogs-group': '/g' } } }] } });
  }
  if (is('ecs register-task-definition')) out({ taskDefinition: { taskDefinitionArn: `arn:x:task-definition/${JSON.parse(args[3]).family}:1` } });
  if (is('ecs run-task')) { mark('task'); out({ tasks: [{ taskArn: `arn:x:task/c/${args[args.indexOf('--started-by') + 1]}` }] }); }
  if (is('ecs list-tasks')) out({ taskArns: taskNames.map((n) => `arn:x:task/c/${n}`) });
  if (is('ecs describe-tasks')) out({ tasks: args.slice(args.indexOf('--tasks') + 1, args.indexOf('--region')).map((a) => ({ taskArn: a, startedBy: a.split('/').at(-1), lastStatus: c.taskHangs ? 'RUNNING' : 'STOPPED', taskDefinitionArn: td(c.otherRevision ? '3' : newRev) })) });
  if (is('logs get-log-events')) out({ events: [{ timestamp: Date.now(), message: loginText() }] });
  if (is('filter-log-events')) out({ events: ended ? [{ timestamp: Date.now(), message: 'Migration failed: 23502 null', logStreamName: `${team}/orders-api/app/abc` }] : [] });
  if (is('cloudtrail', 'UpdateService')) out({ Events: updates().map((x) => ({ EventTime: time(x), CloudTrailEvent: svc })) });
  if (is('cloudtrail', 'ModifyRule')) out({ Events: c.ruleLoop ? [1000, 1500, 2000].map((x) => ({ EventTime: time(m7 + x), CloudTrailEvent: c.ruleOf ? `{"targetGroupArn":"arn:x:targetgroup/${c.ruleOf}"}` : 'rule' })) : [] });
  if (is('cloudtrail')) out({ Events: [{ EventTime: time(newest) }] });
  if (is('rds describe-db-instances')) out({ DBInstances: left('database').map((n) => ({ DBInstanceIdentifier: n, DBInstanceArn: 'arn:aws:rds:us-east-1:1:db:x', DBInstanceStatus: 'available', TagList: [{ Key: 'CredentialGeneration', Value: t > 0.8 ? '2' : '1' }] })) });
  if (is('list-secret-version-ids')) out({ Versions: [{ VersionId: t > 1.2 ? 'v2' : 'v1', VersionStages: ['AWSCURRENT'] }] });
  if (is('ecs list-services')) out({ serviceArns: left('service').map((n) => `arn:x/${n}`) });
  if (is('list-secrets')) out({ SecretList: left('secret').map((Name) => ({ Name })) });
  if (is('iam list-roles')) out({ Roles: left('identity').map((RoleName) => ({ RoleName })) });
  if (is('ecr-public describe-images')) out({ imageDetails: [{ imageDigest: V2, imageTags: ['main'], imagePushedAt: '2026-12-24T01:00:00Z' }, { imageDigest: V1, imageTags: ['sha256-abc.sig'], imagePushedAt: '2026-12-24T02:00:00Z' }] });
  if (is('ecr-public describe-repositories', '--output text')) out((elsewhere ? [] : repos).map((r) => `idp-platform-apps/${r}`).join('\t'));
  if (is('ecr-public describe-repositories')) out({ repositories: (elsewhere ? [] : repos).map((r) => ({ repositoryName: `idp-platform-apps/${r}` })) });
  if (is('stop-task') || is('deregister-task-definition') || is('delete-task-definitions')) out({});
}

if (tool === 'az') {
  const size = (x) => { const [cpu, , memory] = sizeOf('azure', x).split(' '); return { cpu, memory }; };
  if (is('containerapp replica list')) out([]);
  const list = (k) => out(left(k).map((name) => ({ name })));
  if (is('account show')) out({ id: c.wrongAccount ? 'sub-other-1' : 'sub-real-1', tenantId: 'tenant-real-1' });
  if (is('containerapp show')) {
    show();
    out({ location: 'East US 2', identity: { userAssignedIdentities: { [`/x/id-${svc}`]: {} } }, properties: { provisioningState: 'Succeeded', latestRevisionName: `${svc}--${latest}`, latestReadyRevisionName: `${svc}--${readyRev}`,
      configuration: { registries: [], secrets: [{ name: 'db-password', identity: 'i', keyVaultUrl: 'https://kv.example/secrets/x/v1' }] }, template: { containers: [{ image: image(running), env: [], resources: size(latest === newRev && scenario === 'B2' ? 'medium' : 'small') }] } } });
  }
  if (is('containerapp list')) out([...left('service'), ...throwaways, ...others].map((name) => ({ name })));
  if (is('containerapp create')) { writeFileSync(file('spec-path'), args[args.indexOf('--yaml') + 1]); process.exit(0); }
  if (is('containerapp delete')) process.exit(0);
  if (is('containerapp logs show', 'throwaway')) out(`${JSON.stringify({ TimeStamp: time(Date.now()), Log: loginText() })}\n`);
  if (is('containerapp logs show')) out(ended ? `${JSON.stringify({ TimeStamp: time(Date.now()), Log: 'Migration failed: 23502 null' })}\n` : '');
  if (is('flexible-server list')) out(left('database').map((name) => ({ name, location: c.databaseIn ?? 'East US 2', state: 'Ready', tags: { CredentialGeneration: t > 0.8 ? '2' : '1' } })));
  if (is('identity list')) list('identity');
  if (is('rest --method get')) out({ value: left('secret').map((name) => ({ name })) });
  if (is('activity-log list')) out([...updates().map((x) => ({ eventTimestamp: time(x), operationName: { value: 'Microsoft.App/containerApps/write' }, status: { value: 'Started' }, resourceId: `/x/containerApps/${svc}` })), { eventTimestamp: time(newest), operationName: { value: 'other' }, status: { value: 'x' }, resourceId: '/y' }]);
}

if (tool === 'gcloud') {
  if (is('projects describe')) out({ projectId: 'example-project-1', projectNumber: 999999999 });
  if (is('describe idp-throwaway')) out({ status: { url: `${c.url}/throwaway` } });
  if (is('run services describe')) {
    if (serviceGone) die('Cannot find service');
    show();
    out({ metadata: { labels: { 'cloud.googleapis.com/location': 'us-east1' } }, status: { latestCreatedRevisionName: `${svc}-${latest}`, latestReadyRevisionName: `${svc}-${readyRev}` }, spec: { template: { spec: { serviceAccountName: `${names.identity}@p`, containers: [{ image: image(running), env: [{ name: 'DB_HOST', value: 'h' }, { name: 'DB_PASSWORD', valueFrom: {} }] }] } } } });
  }
  // With slowCreate the server goes on when the client dies. With createLate the
  // client gives up and the service is listed only from the third look on.
  if (is('run deploy idp-throwaway')) { mark('throwaway', c.slowCreate); await slow(c.slowCreate ?? 0); if (c.createLate) die('deadline exceeded'); process.exit(0); }
  if (is('run services delete')) process.exit(0);
  if (is('get-iam-policy')) out({ bindings: [] });
  if (is('run services list')) out([...left('service'), ...(!has('throwaway') || (c.createLate && count('looks') < 3) ? [] : throwaways), ...others].map((name) => ({ metadata: { name }, spec: { template: { spec: { serviceAccountName: `${name === svc ? names.identity : c.owned ?? 'x'}@p` } } } })));
  if (is('secrets versions list')) out([{ name: `x/${t > 1.2 ? 2 : 1}`, state: 'ENABLED' }]);
  if (is('secrets list')) out(left('secret').map((name) => ({ name: `projects/p/secrets/${name}` })));
  if (is('sql operations list')) out(t > 0.8 ? [{ operationType: 'UPDATE_USER', status: 'DONE', endTime: time(Date.now()) }] : []);
  if (is('sql instances list')) out(left('database').map((name) => ({ name, region: c.databaseIn ?? 'us-east1' })));
  if (is('service-accounts list')) out(left('identity').map((n) => ({ email: `${n}@p.iam` })));
  if (is('logging read', 'throwaway')) out(Array.from({ length: c.quiet ? 0 : c.refusals ?? 40 }, () => ({ timestamp: time(Date.now()), textPayload: refused })));
  if (is('logging read', 'Migration failed')) out(ended ? [{ timestamp: time(c.oldLog ? m7 - 86400e3 : Date.now()), textPayload: 'Migration failed: 23502 null', resource: { labels: { revision_name: `${svc}-${c.otherRevision ? oldRev : newRev}` } } }] : []);
  if (is('logging read', 'run.googleapis.com')) out(updates().map((x) => ({ timestamp: time(x), protoPayload: { methodName: 'x.UpdateService', resourceName: `x/${svc}` } })));
  if (is('logging read')) out([{ timestamp: time(newest) }]);
  if (is('print-identity-token')) out('token');
}
die(`fake ${tool} does not know: ${all}`);
