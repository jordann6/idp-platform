import { refusedMerge } from '../lib/github.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, read, Stop } from '../lib/exec.mjs';
import { deploy, digestOf, field, rotate } from '../lib/change.mjs';
import { awsState, azureWrites, ruleIsMine } from '../lib/clouds.mjs';
import { checksVerdict } from '../lib/github.mjs';
import { judge } from '../lib/judge.mjs';
import { Recording } from '../lib/record.mjs';
import { validate, write } from '../lib/report.mjs';
import { carriesId, mask, scan } from '../lib/sanitize.mjs';
import { evidence } from '../lib/steps.mjs';
import { test } from './shard.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'scenario-unit-'));
// Built here, so that this file does not trip the repository's own ID hooks.
const GUID = ['12345678', '1234', '1234', '1234', '123456789abc'].join('-');
const ACCOUNT = '1234'.repeat(3);
const IP = ['203', '0', '113', '9'].join('.');

test('identifiers are masked, and a report that still has one is not written', () => {
  const raw = `arn:aws:ecs:us-east-1:${ACCOUNT}:service/x /subscriptions/${GUID}/y idp-platform-${'ab12'} projects/${'9'.repeat(12)}/z from ${IP} SECRET-HOST`;
  assert.equal(scan(raw).length, 5);
  const clean = mask(raw, { PROJECT_ID: 'secret-host' });
  assert.deepEqual(scan(clean, { PROJECT_ID: 'secret-host' }), []);
  assert.match(clean, /ACCOUNT_ID.*SUBSCRIPTION_ID.*PROJECT_ID/);
  assert.deepEqual(scan('sha256:1a2d829ea2b4 28P01 at 2026-12-24T01:06:43.123456Z version 10.0.1'), []);
  assert.ok(carriesId('image in projects/<project>/x failed', {}, true), 'an earlier tool masked it');
  assert.ok(!carriesId('image in projects/<project>/x failed'), 'the platform masked it');
  assert.ok(carriesId('image in projects/real-one/x failed'));
  assert.ok(!carriesId('Cloud Run serves idp-team-data-orders-api-00002-j5w'));
  const r = judge(Recording.create(tmp(), { runId: 'r1', commit: '0'.repeat(40), environment: 'dev', cloud: 'gcp', scenario: 'B4', startedAt: '2026-12-24T00:00:00Z', finishedAt: '2026-12-24T00:00:01Z' }));
  assert.throws(() => write({ ...r, runId: ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ') }, tmp()), /not written/);
});

// Every sample is built here, for the same reason as above.
test('none of the forms the review found gets through', () => {
  const word = 'real' + 'name';
  const samples = {
    email: [`ERROR: user ${word}.x@example.com lacks permission`, [word]],
    url: [`postgres://app_admin:${'Sup3r'}Pw@db.example.internal:5432/app`, ['Sup3r', 'app_admin']],
    'url without a user': [`redis://:${'Sup3r'}Pw@cache:6379`, ['Sup3r']],
    'cloud run': [`https://orders-api-${'9'.repeat(12)}.us-east1.run.app/items/1`, ['9'.repeat(12), 'run.app']],
    'container apps': ['orders.happyfield-1a2b3c4d.eastus2.azurecontainerapps.io', ['happyfield']],
    'after a hyphen': [`bucket idp-tfstate-${ACCOUNT}`, [ACCOUNT]],
    ipv6: [`dial tcp [${['2600', '1f18', 'abcd', '12', '', '1'].join(':')}]:443 refused`, ['1f18']],
    'role session': [`arn:aws:sts::${ACCOUNT}:assumed-role/Admin/${word} is not authorized`, [ACCOUNT, word]],
    'iam user': [`arn:aws:iam::${ACCOUNT}:user/${word}`, [ACCOUNT, word]],
    'short password': [`password=${'abc12'} and "password": "${'xy9'}"`, ['abc12', 'xy9']],
    'secret key': [`aws_secret_access_key = ${'wJalrXUtn'}FEMI`, ['wJalrXUtn']],
    'access key': [`key ${'AKIA'}${'A1B2C3D4'.repeat(2)}`, ['A1B2C3D4']],
    'home path': [`/Users/${word}/.kube/x and /home/${word}/x`, [word]],
  };
  for (const [name, [text, secrets]] of Object.entries(samples)) {
    assert.notDeepEqual(scan(text), [], `${name} is seen`);
    const clean = mask(text);
    for (const x of secrets) assert.ok(!clean.includes(x), `${name} still says ${x} in ${clean}`);
    assert.deepEqual(scan(clean), [], `${name} is clean after masking`);
    assert.equal(mask(clean), clean, `${name} is stable`);
  }
  for (const text of ['at 07:05:30Z sync 10:20:30', 'Namespace::Type', '20261224T070530Z-963e', 'f'.repeat(40)]) assert.equal(mask(text), text);
});

test('a read for absence fails on any word but No resources found', async () => {
  const say = (text) => read('sh', ['-c', `echo "${text}" >&2`], { strict: true });
  assert.ok((await say('No resources found in team-data namespace.')).ok);
  assert.ok((await say('No resources found')).ok);
  for (const text of ['error: the server is currently unable to handle the request', 'WARNING: some regions were unreachable', 'No resources found in team-data namespace.\nE1224 memcache.go couldnt get resource list']) assert.equal((await say(text)).ok, false, text);
  assert.ok((await read('sh', ['-c', 'echo warning >&2'])).ok, 'other reads allow a warning');
});

test('after a stop only this run\'s own throwaway may be removed', async () => {
  const ctx = { live: true, allow: { openPr: true, merge: true, apply: true, delete: true }, aborted: true };
  for (const f of ['openPr', 'merge', 'apply', 'delete']) await assert.rejects(act(ctx, f, 'true', []), /stopped/);
  for (const f of ['openPr', 'merge', 'apply']) await assert.rejects(act(ctx, f, 'true', [], { removesOwnThrowaway: true }), /stopped/);
  await act(ctx, 'delete', 'true', [], { removesOwnThrowaway: true });
});

test('a failed change is reported with a fixed sentence, and the raw text stays apart', async () => {
  const e = await act({ live: true, allow: { merge: true } }, 'merge', 'sh', ['-c', 'echo raw-secret-text >&2; exit 1']).catch((x) => x);
  assert.ok(e instanceof Stop);
  assert.ok(!e.message.includes('raw-secret-text'));
  assert.match(e.detail, /raw-secret-text/);
});

test('a change needs a live run and its own flag', async () => {
  const flags = { openPr: true, merge: true, apply: true, delete: true };
  await assert.rejects(act({ live: false, allow: flags }, 'merge', 'true', ['x']), /refused/);
  for (const f of Object.keys(flags)) await assert.rejects(act({ live: true, allow: { ...flags, [f]: false } }, f, 'true', ['x']), /refused/);
  await act({ live: true, allow: { merge: true } }, 'merge', 'true', ['x']);
});

test('checks that GitHub has not registered yet are waited for', () => {
  const need = ['templates', 'compositions'];
  assert.equal(checksVerdict([], need), 'waiting');
  assert.equal(checksVerdict([{ name: 'templates', bucket: 'pass' }], need), 'waiting');
  assert.equal(checksVerdict([{ name: 'templates', bucket: 'pass' }, { name: 'compositions', bucket: 'pending' }], need), 'waiting');
  assert.equal(checksVerdict([{ name: 'templates', bucket: 'pass' }, { name: 'compositions', bucket: 'pass' }, { name: 'x', bucket: 'skipping' }], need), 'pass');
  assert.equal(checksVerdict([{ name: 'templates', bucket: 'fail' }], need), 'fail');
  assert.equal(checksVerdict([{ name: 'templates', bucket: 'pass' }], []), 'waiting');
});

test('the claim edits change only what they should', () => {
  const claim = 'spec:\n  image: r/idp-platform-apps/t.x@sha256:old\n  size: small\n  databaseRef:\n    name: orders\n';
  const entity = 'metadata:\n  annotations:\n    platform.jordandesigns.io/repository: idp-platform-apps/t.x\n    platform.jordandesigns.io/image: "r/idp-platform-apps/t.x@sha256:old"\n    platform.jordandesigns.io/size: small\n';
  const d = `sha256:${'a'.repeat(64)}`;
  const out = deploy(claim, entity, d, 'medium');
  assert.equal(digestOf(out.claim), d);
  assert.equal(field(out.claim, 'size'), 'medium');
  assert.match(out.entity, new RegExp(`image: "r/idp-platform-apps/t.x@${d}"\n.*size: medium`));
  assert.throws(() => deploy(claim, entity, 'sha256:short'));
  assert.equal(rotate('spec:\n  size: small\n').claim, 'spec:\n  size: small\n  credentialGeneration: 2\n');
  assert.equal(rotate('spec:\n  credentialGeneration: 2\n').generation, 3);
});

// The two files of the first deploy on Azure, before and after pull request 102,
// which the deploy template rendered.
test('the first deploy moves from the reference app to the repository of the service', () => {
  const registry = 'public.ecr.aws/l1l7k5g9';
  const first = `${registry}/idp-platform-apps/platform.reference-app@sha256:f4ec80e0c797bcd2448f9a845744a6754be6c14c553655648433ac2a6b31e59a`;
  const digest = 'sha256:61226af8f61ab989f8b62fb662bf52144250c7163282e7349c83caefdfe9ade3';
  const own = `${registry}/idp-platform-apps/team-ops.orders-api@${digest}`;
  const claim = (image) => `spec:\n  image: ${image}\n  port: 8080\n  size: small\n`;
  const repository = '    platform.jordandesigns.io/repository: idp-platform-apps/team-ops.orders-api\n';
  const entity = (image) => `metadata:\n  annotations:\n${repository}    platform.jordandesigns.io/image: "${image}"\n    platform.jordandesigns.io/size: small\n`;
  assert.deepEqual(deploy(claim(first), entity(first), digest), { claim: claim(own), entity: entity(own) });
  // No guess when the repository cannot be read for sure.
  for (const other of ['', repository.repeat(2), repository.replace('idp-platform-apps/', 'someone-else/')]) {
    assert.throws(() => deploy(claim(first), entity(first).replace(repository, other), digest), /does not name one repository/);
  }
  assert.throws(() => deploy(claim('nginx@sha256:old'), entity(first), digest), /not from idp-platform-apps/);
});

test('ECS is not ready while an old deployment is left', () => {
  const td = (n) => `arn:x:task-definition/a:${n}`;
  const old = { status: 'ACTIVE', rolloutState: 'COMPLETED', taskDefinition: td(7), runningCount: 1 };
  assert.deepEqual(awsState([{ status: 'PRIMARY', rolloutState: 'IN_PROGRESS', taskDefinition: td(8), runningCount: 1 }, old], 'd'), { latest: '8', ready: '7', digest: 'd', settled: false, serving: false });
  const late = awsState([{ status: 'PRIMARY', rolloutState: 'IN_PROGRESS', taskDefinition: td(8), runningCount: 1 }], 'd');
  assert.deepEqual([late.settled, late.serving], [false, true], 'the old one is gone and only the state is late');
  assert.equal(awsState([{ status: 'PRIMARY', rolloutState: 'FAILED', taskDefinition: td(8), runningCount: 1 }], 'd').serving, false);
  assert.equal(awsState([{ ...old, status: 'PRIMARY' }], 'd').ready, '7');
});

test('Azure updates under one correlation ID are still counted one by one', () => {
  const event = (status, service = 'idp-team-ops-orders-api') => ({ eventTimestamp: '2026-12-24T00:00:00Z', operationName: { value: 'Microsoft.App/containerApps/write' }, status: { value: status }, correlationId: 'same', resourceId: `/x/containerApps/${service}` });
  assert.equal(azureWrites([event('Started'), event('Accepted'), event('Succeeded'), event('Started'), event('Started', 'other')], 'idp-team-ops-orders-api').length, 2);
});

const NAMES = { service: 'idp-team-data-orders-api', database: 'idp-team-data-orders-b', secret: 'idp-team-data-orders-b', identity: 'idp-app-1a2b3c' };
function b10(change = {}, run = {}) {
  const at = (s) => `2026-12-24T02:0${s}:00Z`;
  const rec = Recording.create(tmp(), { runId: 'b10', commit: '0'.repeat(40), environment: 'dev', cloud: 'gcp', scenario: 'B10', scope: 'full', deletionPolicy: 'Delete', clock: { offsetSeconds: 0, endOffsetSeconds: 0 }, startedAt: at(0), mergedAt: at(1), databaseMergedAt: at(2), finishedAt: at(9), ...run });
  const none = ok({ items: [] });
  const all = { 'inventory-before': ok({ names: NAMES, halves: ['GitHub', 'ECR Public'] }), claims: none, managed: none, inventory: ok({ present: [], others: [] }), 'sync-policy': ok({ unchanged: true }), orphans: ok({ halves: [], others: [] }), ...change };
  for (const [source, reading] of Object.entries(all)) if (reading) rec.observe(source, reading, at(source === 'inventory-before' ? 0 : 5));
  const r = judge(rec);
  assert.deepEqual(validate(r), []);
  return r;
}
const ok = (data) => ({ ok: true, data });
const verdict = (r, name) => r.checks.find((c) => c.name === name)?.result;

test('B10 passes only on readable, empty lists and four names seen before', () => {
  assert.equal(b10().result, 'pass');
  assert.equal(b10().cleanup.result, 'clean');
  assert.equal(b10({ managed: { ok: false, error: 'connection refused' } }).result, 'inconclusive');
  const unread = b10({ inventory: { ok: false, error: 'token expired' } });
  assert.equal(unread.result, 'inconclusive');
  assert.equal(unread.cleanup.result, 'not-run');
  assert.ok(unread.cleanup.reason);
  assert.equal(b10({ 'inventory-before': null }).result, 'inconclusive');
  assert.equal(b10({ 'inventory-before': ok({ names: { ...NAMES, identity: undefined } }) }).result, 'inconclusive');
  assert.equal(b10({ 'sync-policy': ok({ unchanged: false }) }).result, 'fail');
});

test('B10 fails on a claim or a managed resource that is left', () => {
  for (const [source, name, left] of [['claims', 'claims pruned', 'database/orders'], ['managed', 'managed resources', 'instance/orders']]) {
    const r = b10({ [source]: ok({ items: [left] }) });
    assert.equal(verdict(r, name), 'fail');
    assert.equal(r.result, 'fail');
    assert.deepEqual(r.cleanup, { result: 'leftovers', leftovers: [left] });
    assert.equal(verdict(b10({ [source]: null }), name), 'not-observed');
  }
});

test('B10 is no pass when a half of the repository was not seen before the removal', () => {
  for (const halves of [undefined, [], ['GitHub'], ['ECR Public']]) {
    const r = b10({ 'inventory-before': ok({ names: NAMES, halves }) });
    assert.equal(verdict(r, 'orphan check'), 'not-observed');
    assert.notEqual(r.cleanup.result, 'clean');
  }
});

test('a merge nobody knows the end of is never judged as done or as not done', () => {
  const merging = { pr: 8, head: 'c'.repeat(40), as: 'databaseMergedAt' };
  const second = b10({}, { databaseMergedAt: undefined, merging });
  assert.equal(second.result, 'inconclusive');
  assert.equal(verdict(second, 'merge state'), 'not-observed');
  assert.equal(verdict(second, 'both retirements merged'), 'not-observed');
  const first = b10({}, { mergedAt: undefined, databaseMergedAt: undefined, merging: { ...merging, pr: 7 } });
  assert.match(first.checks[0].observed, /merge state unknown for PR 7/);
  assert.ok(first.findings.some((f) => /merge state unknown for PR 7/.test(f)));
});

test('a ModifyRule counts unless it names only the target group of another service', () => {
  const own = 'arn:x:targetgroup/idp-a-1/1a2b';
  const event = (...names) => JSON.stringify({ requestParameters: { actions: names.map((n) => ({ targetGroupArn: `arn:x:targetgroup/${n}` })) } });
  assert.equal(ruleIsMine(event('idp-a-1/1a2b'), own), true);
  assert.equal(ruleIsMine(event('idp-b-1/9f', 'idp-a-1/1a2b'), own), true);
  assert.equal(ruleIsMine(event('idp-b-1/9f'), own), false);
  assert.equal(ruleIsMine(event(), own), true, 'an event that names no group');
  assert.equal(ruleIsMine(event('idp-b-1/9f'), undefined), true, 'our own group could not be read');
});

test('each scenario names the acceptance lines it does not check', () => {
  const lines = (scenario, cloud = 'gcp') => judge(Recording.create(tmp(), { runId: 'r1', commit: '0'.repeat(40), environment: 'dev', cloud, scenario, startedAt: '2026-12-24T00:00:00Z', mergedAt: '2026-12-24T00:00:01Z', finishedAt: '2026-12-24T00:00:02Z' })).findings.join('\n');
  assert.match(lines('B1'), /catalog entry/);
  assert.match(lines('B1'), /idp-ci-publish/);
  assert.match(lines('B4'), /--digest is the digest the service ran before/);
  assert.match(lines('B8'), /no secret value is in Git, Terraform state or a pull request/);
  assert.match(lines('B10', 'azure'), /purged/);
});

const KEYS = ['dbname', 'host', 'password', 'port', 'sslmode', 'username'];
test('B1 wants the real key names, the mapped region for both, and a report for each covered resource', () => {
  const at = '2026-12-24T00:00:05Z';
  const b1 = (source, data) => {
    const rec = Recording.create(tmp(), { runId: 'r1', commit: '0'.repeat(40), environment: 'dev', cloud: 'gcp', scenario: 'B1', startedAt: '2026-12-24T00:00:00Z', mergedAt: '2026-12-24T00:00:01Z', finishedAt: '2026-12-24T00:00:09Z' });
    rec.observe(source, ok(data), at);
    return verdict(judge(rec), { 'connection-secret': 'connection Secret', region: 'region', policy: 'PolicyReports' }[source]);
  };
  assert.equal(b1('connection-secret', { keys: KEYS }), 'pass');
  assert.equal(b1('connection-secret', { keys: [...'abcdef'] }), 'fail');
  assert.equal(b1('connection-secret', { keys: KEYS.slice(1) }), 'fail');
  assert.equal(b1('connection-secret', { keys: [...KEYS, 'admin'] }), 'fail');
  assert.equal(b1('region', { expected: 'us-east1', actual: { service: 'us-east1', database: 'us-east1' } }), 'pass');
  assert.equal(b1('region', { expected: 'us-east1', actual: { service: 'us-east1', database: 'us-west1' } }), 'fail');
  assert.equal(b1('region', { actual: {} }), 'fail');
  const policy = { reports: 3, failed: 0, covered: 2, missing: [], noPolicy: [] };
  assert.equal(b1('policy', policy), 'pass');
  assert.equal(b1('policy', { ...policy, missing: ['V2Service x'] }), 'fail');
  assert.equal(b1('policy', { ...policy, failed: 1 }), 'fail');
  assert.equal(b1('policy', { ...policy, covered: 0 }), 'fail');
});

test('a child has a process group of its own, and one that is cut off is unsure', async () => {
  const r = await read('sh', ['-c', 'ps -o pgid= -p $$; echo $$']);
  const [group, pid] = r.out.trim().split(/\s+/);
  assert.equal(group, pid);
  const ctx = { live: true, allow: { merge: true } };
  const late = await act(ctx, 'merge', 'sh', ['-c', 'sleep 30'], { timeout: 0.2 }).catch((e) => e);
  assert.equal(late.unsure, true);
  const refused = await act(ctx, 'merge', 'sh', ['-c', 'exit 1']).catch((e) => e);
  assert.equal(refused.unsure, false);
});

test('B10 fails on each thing that is left', () => {
  for (const kind of Object.keys(NAMES)) {
    const r = b10({ inventory: ok({ present: [kind], others: [] }) });
    assert.equal(verdict(r, `${kind} gone`), 'fail');
    assert.deepEqual(r.cleanup, { result: 'leftovers', leftovers: [NAMES[kind]] });
  }
  const other = b10({ inventory: ok({ present: [], others: ['idp-app-9f9f9f'] }) });
  assert.equal(verdict(other, 'nothing else left'), 'fail');
  assert.deepEqual(other.cleanup.leftovers, ['idp-app-9f9f9f']);
});

test('B10 with Retain wants the database still there', () => {
  const run = { deletionPolicy: 'Retain' };
  assert.equal(b10({ inventory: ok({ present: ['database', 'secret'], others: [] }) }, run).result, 'pass');
  assert.equal(b10({}, run).result, 'fail');
});

test('a repository that is left waits for the operator, and after that it is a fail', () => {
  const left = { orphans: ok({ halves: ['GitHub', 'ECR Public'], others: [] }) };
  assert.equal(verdict(b10(left), 'orphan check'), 'not-observed');
  assert.notEqual(b10(left).cleanup.result, 'clean');
  assert.equal(verdict(b10(left, { finishing: 1 }), 'orphan check'), 'fail');
  assert.equal(verdict(b10({ orphans: ok({ halves: [], others: ['team-ops.x'] }) }), 'orphan check'), 'fail');
  assert.equal(verdict(b10({ orphans: { ok: false, error: 'x' } }), 'orphan check'), 'not-observed');
});

test('removal waits for evidence about this deployment, and says what was accepted', () => {
  const dir = tmp();
  const run = { cloud: 'gcp', environment: 'dev', deployment: 'aaaaaaaaaaaa' };
  const put = (s, result, n, more) => writeFileSync(join(dir, `${s}${n}.json`), JSON.stringify({ scenario: s, runId: `${s}-${n}`, ...run, result, finishedAt: `2026-12-24T0${n}:00:00Z`, ...more }));
  for (const s of ['B1', 'B2', 'B4', 'B8']) put(s, 'pass', 1);
  put('B3', 'fail', 1);
  const all = evidence(dir, run);
  assert.deepEqual(all.missing, []);
  assert.deepEqual(all.basedOn.find((x) => x.scenario === 'B3'), { scenario: 'B3', runId: 'B3-1', result: 'fail' });
  put('B8', 'inconclusive', 2);
  assert.deepEqual(evidence(dir, run).missing, ['B8']);
  const accepted = evidence(dir, run, ['B8', 'B2']);
  assert.deepEqual(accepted.missing, []);
  assert.deepEqual(accepted.accepted, [{ scenario: 'B8', reason: 'its last report, run B8-2, is inconclusive' }]);
  assert.equal(evidence(dir, { ...run, cloud: 'aws' }).missing.length, 5);
  assert.equal(evidence(dir, { ...run, environment: 'test' }).missing.length, 5);
  assert.equal(evidence(dir, { ...run, deployment: 'bbbbbbbbbbbb' }).missing.length, 5);
  assert.match(evidence(dir, { ...run, deployment: 'bbbbbbbbbbbb' }, ['B1']).accepted[0].reason, /another deployment/);
});

test('a scenario that never started is inconclusive', () => {
  for (const scenario of ['B4', 'B5', 'B6', 'B7', 'B9']) {
    const r = judge(Recording.create(tmp(), { runId: 'r1', commit: '0'.repeat(40), environment: 'dev', cloud: 'gcp', scenario, startedAt: '2026-12-24T00:00:00Z', finishedAt: '2026-12-24T00:00:01Z' }));
    assert.deepEqual(validate(r), []);
    assert.equal(r.result, 'inconclusive');
    assert.equal(r.checks[0].name, 'started');
  }
});

test('a recording says it is not safe to publish, and only its owner can open it', () => {
  const dir = join(tmp(), 'rec');
  Recording.create(dir, { runId: 'r1', startedAt: '2026-12-24T00:00:00Z' });
  assert.ok(readdirSync(dir).includes('NOT-SAFE-TO-PUBLISH.txt'));
  assert.equal(statSync(dir).mode & 0o077, 0);
});

test('the fixtures carry no cloud identifier or address', () => {
  const root = join(here, 'fixtures');
  for (const d of readdirSync(root)) for (const f of readdirSync(join(root, d))) {
    const text = readFileSync(join(root, d, f), 'utf8');
    assert.deepEqual(scan(text), [], `${d}/${f}`);
    assert.ok(!/\d{17,}|\.run\.app|azurecontainerapps\.io|\.azurecr\.io|\.vault\.azure\.net/.test(text), `${d}/${f}`);
  }
});

test('only a refusal in the words of GitHub means that a merge did not happen', () => {
  for (const said of ['GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)', 'HTTP 403: Resource not accessible', 'GraphQL: API rate limit exceeded', 'GraphQL: Repository rule violations found\n\n6 of 6 required status checks have not succeeded: 1 expected.\n', 'X Pull request #7 is not mergeable: the base branch policy prohibits the merge.']) assert.ok(refusedMerge(said), said);
  for (const said of ['HTTP 502: Bad Gateway', 'HTTP 408: Request Timeout', 'Post "https://api.github.com/graphql": EOF', 'read: connection reset by peer', 'GraphQL: Something went wrong while executing your query.', 'X Pull request #7 is not mergeable, HTTP 503', 'GraphQL: Merge already in progress (mergePullRequest)', 'HTTP 405: Merge already in progress', 'GraphQL: timeout', 'GraphQL: Internal server error', 'GraphQL: Base branch was modified, Something went wrong', '']) assert.ok(!refusedMerge(said), said);
});
