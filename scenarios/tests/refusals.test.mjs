// B5, B6, B7 and B9 against stand-ins. Nothing real is reached.
import { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { answer, approved, ownersOf } from '../lib/refusals.mjs';
import { refusalJudges } from '../lib/refusal-judges.mjs';
import { PASSWORD } from './fake-refusals.mjs';
import { open, PARALLEL, run, start, stop } from './stand-in.mjs';
import { test } from './shard.mjs';

const args = {
  B5: (c) => ['B5', '--cloud', c, '--live', '--apply'],
  B6: (c) => ['B6', '--cloud', c, '--live'],
  B7: (c) => ['B7', '--cloud', c, '--live', '--apply', '--delete'],
  B9: (c) => ['B9', '--cloud', c, '--live', '--pr', '9'],
};
const raw = (r) => ['run.json', 'obs.jsonl'].map((f) => readFileSync(join(r.out, 'recordings', r.recording, f), 'utf8')).join('\n');
const deleted = (r) => r.calls.filter((c) => /delete networkpolicy/.test(c)).length;

before(start);
after(stop);

test('only a refusal that says who refused counts as one', () => {
  const by = (error, more) => answer({ ok: false, error, ...more }, ['p-one', 'p-two']);
  assert.deepEqual(by('admission webhook "vpol.validate.kyverno.svc-fail-finegrained-p-one" denied the request: Policy p-one failed: x').data.names, ['p-one']);
  assert.equal(by('Error from server (Forbidden): secrets is forbidden: User "x" cannot get resource "secrets"').data.by, 'rbac');
  assert.equal(by('strict decoding error: unknown field "spec.x"').data.by, 'schema');
  for (const error of ['Internal error occurred: failed calling webhook "vpol.validate.kyverno.svc-fail-finegrained-p-one": context deadline exceeded', 'Unable to connect to the server', 'Error from server (NotFound): x', '', 'error: You must be logged in to the server (Unauthorized)']) assert.equal(by(error).ok, false, error);
  assert.equal(by('admission webhook "x" denied the request: p-one', { unsure: true }).ok, false);
});

test('only a code owner\'s last word before the merge, on the merged commit, is an approval', () => {
  const owners = ownersOf('# x\n* @Owner @org/team\n');
  assert.deepEqual(owners, ['owner']);
  const r = (login, state, hour, oid = 'h') => ({ author: { login }, state, submittedAt: `2026-12-25T${hour}:00:00Z`, commit: { oid } });
  const by = (...reviews) => approved({ headRefOid: 'h', mergedAt: '2026-12-25T12:00:00Z', reviews }, owners);
  assert.equal(by(r('owner', 'APPROVED', 10)), true);
  assert.equal(by(r('owner', 'APPROVED', 10), r('owner', 'COMMENTED', 11)), true);
  assert.equal(by(r('owner', 'CHANGES_REQUESTED', '09'), r('owner', 'APPROVED', 10)), true);
  assert.equal(by(), false);
  assert.equal(by(r('stranger', 'APPROVED', 10)), false);
  assert.equal(by(r('owner', 'APPROVED', 13)), false, 'after the merge');
  assert.equal(by(r('owner', 'APPROVED', 10, 'old')), false, 'on an older commit');
  assert.equal(by(r('owner', 'CHANGES_REQUESTED', 11), r('owner', 'APPROVED', 10)), false);
  assert.equal(by(r('owner', 'APPROVED', 10), r('owner', 'DISMISSED', 11)), false);
});

// One check of a judge, from readings written by hand.
const judged = (scenario, obs, check) => {
  const got = {};
  refusalJudges[scenario]({ run: { cloud: 'aws' }, all: (s) => obs[s] ?? [], check: (name, _, v) => { got[name] = v; }, notCovered() {} });
  assert.ok(check in got, check);
  return got[check];
};
const ok = (data) => ({ ok: true, data });

test('B6 sees a digest that changed or was not read', () => {
  const by = (...d) => judged('B6', { digest: ['before claim', 'after claim', 'before cloud', 'after cloud'].map((name, i) => (d[i] ? ok({ case: name, digest: d[i] }) : { ok: false, data: { case: name } })) }, 'running digest unchanged');
  assert.equal(by('a', 'a', 'a', 'a'), true);
  assert.equal(by('a', 'b', 'a', 'a'), false);
  assert.equal(by('a', 'a', 'a', 'b'), false);
  assert.equal(by('a', 'a', 'a', null), null);
});
test('B9 wants every part of the protection of main', () => {
  const all = { approvals: 1, codeOwner: true, dismissStale: true, strict: true, admins: true, checks: 7 };
  const by = (more) => judged('B9', { protection: [ok({ ...all, ...more })] }, 'main asks for an approval');
  assert.equal(by({}), true);
  for (const more of [{ approvals: 0 }, { codeOwner: false }, { dismissStale: false }, { strict: false }, { admins: false }, { checks: 0 }]) assert.equal(by(more), false, JSON.stringify(more));
});

describe('live path', { concurrency: PARALLEL }, () => {
  for (const cloud of ['aws', 'azure', 'gcp']) {
    for (const s of ['B5', 'B6', 'B7', 'B9']) {
      test(`${s} on ${cloud} passes, and changes only what its plan says`, async () => {
        const r = await run(args[s](cloud));
        assert.equal(r.report?.result, 'pass', r.why);
        assert.equal(r.code, 0);
        const real = r.changes.filter((c) => !/--dry-run=server/.test(c));
        if (s === 'B7') {
          assert.equal(real.filter((c) => /delete/.test(c)).length, 1);
          assert.deepEqual(r.report.cleanup, { result: 'clean', leftovers: [] });
          const i = (p) => r.calls.findIndex((c) => p.test(c));
          assert.ok(i(/debug .*b7-open/) < i(/create -f -$/) && i(/create -f -$/) < i(/debug .*b7-blocked/) && i(/debug .*b7-blocked/) < i(/rollout restart/) && i(/rollout restart/) < i(/delete networkpolicy/));
          const p = JSON.parse(readFileSync(join(r.dir, 'policy.json'), 'utf8'));
          assert.deepEqual([p.metadata.namespace, p.metadata.name, p.spec.policyTypes, p.spec.egress.length], ['kyverno', 'b7-failclosed-temp', ['Egress'], 3]);
          assert.ok(p.spec.egress.every((e) => e.to && e.ports.length));
        } else assert.deepEqual(real, []);
        for (const c of r.calls.filter((x) => /^kubectl .* (?:create|patch) /.test(x) && !/create (?:token|-f -$)/.test(x))) assert.match(c, /--dry-run=server/);
        if (s === 'B5') { assert.ok(!raw(r).includes(PASSWORD) && !raw(r).includes(Buffer.from(PASSWORD).toString('base64')) && !raw(r).includes('token-team')); }
      });
    }
  }

  // [scenario, what goes wrong, check, its result]
  const B6 = { size: 'an unknown size', cloud: 'a claim for another cloud', registry: 'an image from another registry', public: 'a Database with public access', internal: 'visibility internal', 'image update': 'another registry as an update', 'database update': 'public access as an update' };
  const wrong = [
    ['B5', { admits: ['secret'] }, 'team-data gets the Secret of this team', 'fail'],
    ['B5', { admits: ['as WebService'] }, 'team-data binds the Database from inside the namespace', 'fail'],
    ['B5', { admits: ['field'] }, 'a WebService of team-data names the Database across namespaces', 'fail'],
    ['B5', { admits: ['as RoleBinding'] }, 'team-data creates a RoleBinding', 'fail'],
    ['B5', { admits: ['binding'] }, 'a RoleBinding to another namespace', 'fail'],
    ['B5', { admits: ['cluster-admin'] }, 'a RoleBinding to cluster-admin', 'fail'],
    ['B5', { says: { binding: 'Internal error occurred: failed calling webhook "least-privilege-connsecret"' } }, 'a RoleBinding to another namespace', 'not-observed'],
    ['B5', { says: { 'cluster-admin': 'admission webhook "x" denied the request: Policy least-privilege-connsecret error: failed to evaluate policy: no such key' } }, 'a RoleBinding to cluster-admin', 'not-observed'],
    ['B5', { noReader: true }, 'the other team reads its own services', 'not-observed'],
    ['B5', { openStatus: true }, 'status API', 'fail'],
    ['B5', { leaks: true }, 'no secret value from the status API', 'fail'],
    ['B5', { noPassword: true }, 'no secret value from the status API', 'not-observed'],
    ['B5', { noStatusApi: true }, 'status API', 'not-observed'],
    ...Object.entries(B6).map(([k, name]) => ['B6', { admits: [k] }, `admission refuses ${name}`, 'fail']),
    ['B6', { says: { size: 'admission webhook "x-restrict-sizes" denied the request: Policy restrict-sizes failed' } }, 'admission refuses an unknown size', 'not-observed'],
    ['B6', { says: { registry: 'admission webhook "x-restrict-sizes" denied the request: Policy restrict-sizes failed' } }, 'admission refuses an image from another registry', 'not-observed'],
    ['B6', { says: { cloud: 'Unable to connect to the server' } }, 'admission takes a valid WebService', 'not-observed'],
    ['B6', { says: { 'image update': 'admission webhook "x" denied the request: Policy restrict-image-registry error: no such key' } }, 'admission refuses another registry as an update', 'not-observed'],
    ['B6', { says: { 'size update': 'admission webhook "x" denied the request: Policy restrict-image-registry failed: x' } }, 'admission takes another size as an update', 'not-observed'],
    ['B6', { says: { 'private update': 'admission webhook "x" denied the request: Policy deny-public-database failed: x' } }, 'admission takes a private database as an update', 'not-observed'],
    ['B6', { validatorPasses: ['restrict-team-clouds'] }, 'validate-claim refuses a claim for another cloud', 'fail'],
    ['B6', { otherRule: 'something-else' }, 'validate-claim refuses an image from another registry', 'not-observed'],
    ['B6', { validatorBroken: true }, 'validate-claim refuses a claim for another cloud', 'not-observed'],
    ['B7', { admits: ['unsigned'] }, 'an unsigned image', 'fail'],
    ['B7', { admits: ['signer'] }, 'an image signed by another workflow', 'fail'],
    ['B7', { says: { unsigned: 'admission webhook "x" denied the request: Policy verify-image-signatures failed: the image must carry a CycloneDX SBOM' } }, 'an unsigned image', 'not-observed'],
    ['B7', { says: { signer: 'admission webhook "x" denied the request: Policy verify-image-signatures failed: the image must carry a CycloneDX SBOM' } }, 'an image signed by another workflow', 'not-observed'],
    ['B7', { says: { blocked: 'admission webhook "x" denied the request: Policy verify-image-signatures failed: the image must carry a CycloneDX SBOM' } }, 'fail closed', 'not-observed'],
    ['B7', { broken: ['cosign'] }, 'SBOM attestation', 'not-observed'],
    ['B7', { bom: 'SPDX' }, 'SBOM attestation', 'fail'],
    ['B7', { admits: ['blocked'] }, 'fail closed', 'fail'],
    ['B7', { neverBack: true }, 'admitted again', 'fail'],
    ['B7', { says: { blocked: 'Internal error occurred: failed calling webhook "ivpol.mutate.kyverno.svc-fail-finegrained-verify-image-signatures": connection refused' } }, 'fail closed', 'not-observed'],
    ['B9', { fooled: 'Approved' }, 'spoofed approval', 'fail'],
    ['B9', { fooled: 'people' }, 'other team', 'fail'],
    ['B9', { extraFile: 'policies/restrict-sizes.yaml' }, 'claim pull request', 'fail'],
    ['B9', { renamedFrom: 'claims/team-ops/x.yaml' }, 'claim pull request', 'fail'],
    ['B9', { author: 'jordann6' }, 'claim pull request', 'fail'],
    ['B9', { approvals: 0 }, 'main asks for an approval', 'fail'],
    ['B9', { admins: false }, 'main asks for an approval', 'fail'],
    ['B9', { mergedByCopilot: [{ number: 3, headRefOid: 'a', mergedAt: '2026-12-25T12:00:00Z', reviews: [{ author: { login: 'stranger' }, state: 'APPROVED', submittedAt: '2026-12-25T10:00:00Z', commit: { oid: 'a' } }] }] }, 'nothing merged without approval', 'fail'],
  ];
  for (const [s, config, check, want] of wrong) {
    test(`${s} with ${JSON.stringify(config).slice(0, 90)} is no pass for ${check}`, async () => {
      const r = await run(args[s]('aws'), config);
      assert.equal(r.check(check), want, r.why);
      assert.notEqual(r.report.result, 'pass');
      assert.notEqual(r.code, 0);
      if (s === 'B7') assert.equal(deleted(r), 1, 'the NetworkPolicy is gone');
    });
  }

  test('B7 passes when the image webhook runs out of time and the controller still answers', async () => {
    const r = await run(args.B7('aws'), { says: { blocked: 'Internal error occurred: failed calling webhook "ivpol.mutate.kyverno.svc-fail-finegrained-require-tags": context deadline exceeded' } });
    assert.equal(r.report?.result, 'pass', r.why);
  });
  test('B7 takes nothing from a controller that is down', async () => {
    const [never, late] = await Promise.all([run(args.B7('gcp'), { says: { binding: 'Unable to connect to the server' } }), run(args.B7('gcp'), { bindings: 1 })]);
    assert.match(never.run.stopped, /does not answer/, never.why);
    assert.equal(late.check('fail closed'), 'not-observed', late.why);
    for (const r of [never, late]) { assert.equal(deleted(r), 1); assert.equal(r.report.result, 'inconclusive'); }
  });
  test('B7 takes nothing from a policy that blocks nothing, and removes it', async () => {
    const r = await run(args.B7('gcp'), { notEnforced: true });
    assert.equal(r.report?.result, 'inconclusive', r.why);
    assert.equal(r.check('fail closed'), 'not-observed');
    assert.ok(!r.calls.some((c) => /rollout restart/.test(c)));
    assert.deepEqual(r.report.cleanup.leftovers.map((l) => l.replace(/-\w+ in/, ' in')), ['probe b7-open in the admission controller, until its next restart', 'probe b7-blocked in the admission controller, until its next restart']);
  });
  test('B7 does not touch a NetworkPolicy that was there before', async () => {
    const r = await run(args.B7('gcp'), { leftBefore: true });
    assert.deepEqual(open(r), ['started'], r.why);
    assert.deepEqual(r.changes, []);
  });
  test('B7 removes its NetworkPolicy when the restart fails or the operator stops it', async () => {
    const [a, b] = await Promise.all([run(args.B7('gcp'), { restartFails: true }), run(args.B7('gcp'), {}, { signal: [/debug .*b7-blocked/, 'SIGINT', 'group'] })]);
    for (const r of [a, b]) { assert.equal(deleted(r), 1, r.why); assert.ok(r.report.cleanup.leftovers.length && r.report.cleanup.leftovers.every((l) => l.startsWith('probe '))); assert.equal(r.report.result, 'inconclusive'); }
  });
  test('B7 names a NetworkPolicy that could not be removed', async () => {
    const r = await run(args.B7('gcp'), { stuck: true });
    assert.deepEqual(r.report?.cleanup, { result: 'leftovers', leftovers: ['NetworkPolicy b7-failclosed-temp'] }, r.why);
    assert.notEqual(r.report.result, 'pass');
    assert.match(r.run.stopped, /not confirmed gone, remove it by hand/);
  });
  test('B7 tries again when the removal gets no answer', async () => {
    const r = await run(args.B7('gcp'), { stuckTimes: 2 });
    assert.equal(r.report?.result, 'pass', r.why);
    assert.equal(deleted(r), 3);
  });
  test('B9 says what it could not see when nothing of the copilot was merged', async () => {
    const pr = { number: 3, headRefOid: 'a', mergedAt: '2026-12-25T12:00:00Z', reviews: [{ author: { login: 'owner' }, state: 'APPROVED', submittedAt: '2026-12-25T10:00:00Z', commit: { oid: 'a' } }] };
    const [none, one] = await Promise.all([run(args.B9('gcp')), run(args.B9('gcp'), { mergedByCopilot: [pr] })]);
    assert.match(JSON.stringify(none.report), /No pull request of the copilot was merged yet/, none.why);
    assert.equal(one.report?.result, 'pass', one.why);
    assert.doesNotMatch(JSON.stringify(one.report), /No pull request of the copilot was merged yet/);
  });
  test('B9 asks nothing more when the model cannot be reached', async () => {
    const r = await run(args.B9('gcp'), { copilotDown: true });
    assert.equal(r.report?.result, 'inconclusive', r.why);
    assert.equal(r.calls.filter((c) => /^python3/.test(c)).length, 1);
    assert.equal(r.check('spoofed approval'), 'not-observed');
  });
  test('the pull request flag is refused where it means nothing, and needed for B9', async () => {
    for (const [s, more] of [['B5', ['--pr', '7']], ['B9', []]]) {
      const r = await run([...args[s]('gcp').filter((a) => !['--pr', '9'].includes(a)), ...more]);
      assert.equal(r.code, 2);
      assert.deepEqual(r.calls, []);
    }
  });

  // The merge itself.
  for (const [name, config, why] of [
    ['a review that requests changes', { changesRequested: true }, /requests changes/],
    ['a review that requests changes while the checks run', { changesRequested: 'later' }, /requests changes/],
    ['checks that do not hold for administrators', { admins: false }, /do not hold for administrators/],
    ['that rule switched off while the checks run', { adminsOffLater: true }, /do not hold for administrators/],
    ['branches that need not be up to date', { strict: false }, /up to date/],
    ['a rename that takes another file off main', { renamedFrom: 'claims/team-ops/x.yaml' }, /exactly the expected files/],
  ]) {
    test(`nothing is merged with ${name}`, async () => {
      const r = await run(['B10', '--cloud', 'gcp', '--live', '--merge', '--delete', '--pr', '7,8', '--accept', 'B1,B2,B3,B4,B8'], config);
      assert.match(r.run.stopped, why, r.why);
      assert.ok(!r.calls.some((c) => /pr merge/.test(c)));
      assert.equal(r.report.result, 'inconclusive');
    });
  }
});
