import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from '../lib/exec.mjs';
import { deploy, digestOf, field, rotate } from '../lib/change.mjs';
import { awsState, azureWrites } from '../lib/clouds.mjs';
import { checksVerdict } from '../lib/github.mjs';
import { judge } from '../lib/judge.mjs';
import { Recording } from '../lib/record.mjs';
import { validate, write } from '../lib/report.mjs';
import { carriesId, mask, scan } from '../lib/sanitize.mjs';
import { missingEvidence } from '../lib/steps.mjs';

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
  assert.ok(carriesId('image in projects/<project>/x failed'));
  assert.ok(!carriesId('Cloud Run serves idp-team-data-orders-api-00002-j5w'));
  const r = judge(Recording.create(tmp(), { runId: 'r1', commit: '0'.repeat(40), environment: 'dev', cloud: 'gcp', scenario: 'B5', startedAt: '2026-12-24T00:00:00Z', finishedAt: '2026-12-24T00:00:01Z' }));
  assert.throws(() => write({ ...r, runId: ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ') }, tmp()), /not written/);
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
  const claim = 'spec:\n  image: r/x@sha256:old\n  size: small\n  databaseRef:\n    name: orders\n';
  const entity = 'metadata:\n  annotations:\n    platform.jordandesigns.io/image: "r/x@sha256:old"\n    platform.jordandesigns.io/size: small\n';
  const d = `sha256:${'a'.repeat(64)}`;
  const out = deploy(claim, entity, d, 'medium');
  assert.equal(digestOf(out.claim), d);
  assert.equal(field(out.claim, 'size'), 'medium');
  assert.match(out.entity, new RegExp(`image: "r/x@${d}"\n.*size: medium`));
  assert.throws(() => deploy(claim, entity, 'sha256:short'));
  assert.equal(rotate('spec:\n  size: small\n').claim, 'spec:\n  size: small\n  credentialGeneration: 2\n');
  assert.equal(rotate('spec:\n  credentialGeneration: 2\n').generation, 3);
});

test('ECS is not ready while an old deployment is left', () => {
  const td = (n) => `arn:x:task-definition/a:${n}`;
  const old = { status: 'ACTIVE', rolloutState: 'COMPLETED', taskDefinition: td(7), runningCount: 1 };
  assert.deepEqual(awsState([{ status: 'PRIMARY', rolloutState: 'IN_PROGRESS', taskDefinition: td(8), runningCount: 1 }, old], 'd'), { latest: '8', ready: '7', digest: 'd', settled: false });
  assert.equal(awsState([{ ...old, status: 'PRIMARY' }], 'd').ready, '7');
});

test('Azure updates under one correlation ID are still counted one by one', () => {
  const event = (status, service = 'idp-team-ops-orders-api') => ({ operationName: { value: 'Microsoft.App/containerApps/write' }, status: { value: status }, correlationId: 'same', resourceId: `/x/containerApps/${service}` });
  assert.equal(azureWrites([event('Started'), event('Accepted'), event('Succeeded'), event('Started'), event('Started', 'other')], 'idp-team-ops-orders-api'), 2);
});

function b10(change = {}) {
  const at = (s) => `2026-12-24T02:0${s}:00Z`;
  const rec = Recording.create(tmp(), { runId: 'b10', commit: '0'.repeat(40), environment: 'dev', cloud: 'gcp', scenario: 'B10', scope: 'full', deletionPolicy: 'Delete', startedAt: at(0), mergedAt: at(1), databaseMergedAt: at(2), finishedAt: at(9) });
  const none = { ok: true, data: { items: [] } };
  const all = { claims: none, managed: none, inventory: none, 'sync-policy': { ok: true, data: { unchanged: true } }, orphans: { ok: true, data: { count: 0, items: [] } }, ...change };
  for (const [source, reading] of Object.entries(all)) rec.observe(source, reading, at(5));
  const r = judge(rec);
  assert.deepEqual(validate(r), []);
  return r;
}

test('B10 passes only on readable, empty lists', () => {
  assert.equal(b10().result, 'pass');
  assert.equal(b10().cleanup.result, 'clean');
  assert.equal(b10({ managed: { ok: false, error: 'connection refused' } }).result, 'inconclusive');
  assert.equal(b10({ inventory: { ok: false, error: 'token expired' } }).cleanup.result, 'not-run');
  const left = b10({ inventory: { ok: true, data: { items: ['idp-team-data-orders-b'] } } });
  assert.equal(left.result, 'fail');
  assert.deepEqual(left.cleanup, { result: 'leftovers', leftovers: ['idp-team-data-orders-b'] });
});

test('removal waits for evidence, and an inconclusive run is not evidence', () => {
  const dir = tmp();
  const put = (s, result, n) => writeFileSync(join(dir, `${s}${n}.json`), JSON.stringify({ scenario: s, cloud: 'gcp', result, finishedAt: `2026-12-24T0${n}:00:00Z` }));
  for (const s of ['B1', 'B2', 'B4', 'B8']) put(s, 'pass', 1);
  put('B3', 'fail', 1);
  assert.deepEqual(missingEvidence(dir, 'gcp'), []);
  put('B8', 'inconclusive', 2);
  assert.deepEqual(missingEvidence(dir, 'gcp'), ['B8']);
  assert.deepEqual(missingEvidence(dir, 'gcp', ['B8']), []);
  assert.equal(missingEvidence(dir, 'aws').length, 5);
});

test('the fixtures carry no cloud identifier or address', () => {
  const root = join(here, 'fixtures');
  for (const d of readdirSync(root)) for (const f of readdirSync(join(root, d))) {
    const text = readFileSync(join(root, d, f), 'utf8');
    assert.deepEqual(scan(text), [], `${d}/${f}`);
    assert.ok(!/\d{17,}|\.run\.app|azurecontainerapps\.io|\.azurecr\.io|\.vault\.azure\.net/.test(text), `${d}/${f}`);
  }
});
