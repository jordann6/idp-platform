// The whole runner against stand-ins, in parallel. Nothing real is reached.
import { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ONLY_PAGE, open, PARALLEL, run, start, stop, V1, V2 } from './stand-in.mjs';
import { test } from './shard.mjs';

const args = {
  B1: (c) => ['B1', '--cloud', c, '--live', '--open-pr', '--merge', '--apply', '--pr', '5', '--database', 'orders'],
  B2: (c) => ['B2', '--cloud', c, '--live', '--merge', '--pr', '7', '--digest', V2, '--size', 'medium'],
  B3: (c) => ['B3', '--cloud', c, '--live', '--merge', '--pr', '7', '--digest', V2, '--scope', 'cloud'],
  B4: (c) => ['B4', '--cloud', c, '--live', '--merge', '--pr', '7', '--digest', V1],
  B8: (c) => ['B8', '--cloud', c, '--live', '--merge', '--apply', '--delete', '--pr', '7'],
  B10: (c, accept = 'B1,B2,B3,B4,B8') => ['B10', '--cloud', c, '--live', '--merge', '--delete', '--pr', '7,8', ...(accept ? ['--accept', accept] : [])],
};
const merged = (r) => r.calls.filter((c) => /^gh pr merge/.test(c));
const nothing = (r) => assert.deepEqual(r.changes, [], r.why);
const CLOUDS = ['aws', 'azure', 'gcp'];
const down = { down: 3 };
const OTHER = { env: { AWS_PROFILE: 'other' } };
const has = (r, text) => assert.ok(JSON.stringify(r.report?.findings ?? []).includes(text), r.why);

before(start);
after(stop);

describe('live path', { concurrency: PARALLEL }, () => {
  for (const cloud of CLOUDS) {
    test(`B3 on ${cloud} holds on the claim and the cloud, and is no pass for the release`, async () => {
      const r = await run(args.B3(cloud), { cloud });
      assert.deepEqual(open(r), ONLY_PAGE, r.why);
      assert.equal(r.report.result, 'inconclusive');
      assert.equal(r.report.scope.result, 'pass');
      assert.notEqual(r.code, 0);
      assert.ok(r.files.every((f) => f.includes('cloud-part-only')));
      assert.match(r.stdout, /INCONCLUSIVE\. The cloud part alone is pass, which does not count/);
      assert.ok((r.report.findings ?? []).some((f) => /not covered/.test(f)) === (cloud !== 'gcp'));
      assert.equal(r.report.environment, 'test');
    });
    test(`B10 on ${cloud} passes when all four are gone by name and main is read fresh`, async () => {
      const r = await run(args.B10(cloud));
      assert.equal(r.report?.result, 'pass', r.why);
      assert.equal(r.code, 0);
      assert.deepEqual(r.report.cleanup, { result: 'clean', leftovers: [] });
      assert.deepEqual(r.report.accepted.map((a) => a.scenario), ['B1', 'B2', 'B3', 'B4', 'B8']);
      const i = (p) => r.calls.findIndex((c) => p.test(c));
      assert.ok(i(/^gh pr merge 7/) < i(/^gh pr merge 8/) && i(/^gh pr merge 8/) < i(/patch application.*"prune":true/));
      assert.ok(i(/worktree add -q --detach \S+ origin\/main$/) > i(/"prune":true/));
    });
    test(`B10 on ${cloud} fails when the identity stays`, async () => {
      const r = await run(args.B10(cloud), { left: ['identity'] });
      assert.equal(r.report?.result, 'fail', r.why);
      assert.equal(r.check('identity gone'), 'fail');
    });
    test(`B8 on ${cloud} rotates, and removes only its own throwaway`, async () => {
      const r = await run(args.B8(cloud));
      assert.equal(r.report?.result, 'pass', r.why);
      assert.equal(r.report.cleanup.result, 'clean');
      const mine = `idp-throwaway-b8-${r.run.runId.slice(-4)}`;
      const removals = r.calls.filter((c) => /containerapp delete|run services delete|deregister-task-definition|delete-task-definitions/.test(c));
      assert.ok(removals.length > 0);
      for (const c of removals) assert.ok(c.includes(mine), c);
      const i = (p) => r.calls.findIndex((c) => p.test(c));
      assert.ok(i(/run deploy|containerapp create|run-task/) < i(/^gh pr merge/));
      if (cloud === 'azure') assert.equal(existsSync(readFileSync(join(r.dir, 'spec-path'), 'utf8')), false, 'the spec file is gone');
    });
    test(`B4 on ${cloud} passes, and stops on another account`, async () => {
      const r = await run(args.B4(cloud));
      assert.equal(r.report?.result, 'pass', r.why);
      assert.equal(r.code, 0);
      const other = await run(args.B4(cloud), cloud === 'gcp' ? { broken: ['projects describe'] } : { wrongAccount: true });
      assert.equal(other.code, 2);
      assert.match(other.stderr, /not started/);
      assert.ok(!other.stderr.includes('someone.real'));
      nothing(other);
    });
  }

  test('B1 merges the claims, waits for the image, then opens and merges the deploy', async () => {
    const r = await run(args.B1('gcp'));
    assert.equal(merged(r).length, 2, r.why);
    assert.equal(r.run.requestedDigest, V2, 'the image, not the newer signature');
    assert.deepEqual(open(r), [], r.why);
    has(r, 'no policy matches');
  });
  for (const [name, config, check, want] of [
    ['six keys with other names', { keys: 'a b c d e f ' }, 'connection Secret', 'fail'],
    ['a composed resource without a report', { noReport: 'V2Service' }, 'PolicyReports', 'fail'],
    ['a region map that says another region', { mapSays: 'us-west1' }, 'region', 'fail'],
    ['a database in another region', { databaseIn: 'us-west1' }, 'region', 'fail'],
  ]) {
    test(`B1 with ${name} is no pass`, async () => {
      const r = await run(args.B1('gcp'), config);
      assert.equal(r.check(check), want, r.why);
      assert.equal(r.report.result, 'fail');
    });
  }
  test('a service at zero is woken before the first read and before the first write', async () => {
    const [b4, b1] = await Promise.all([run(args.B4('azure'), { wakesIn: 6000 }), run(args.B1('gcp'), { wakesIn: 6000 })]);
    assert.equal(b4.report.result, 'pass', b4.why);
    assert.deepEqual(open(b1), [], b1.why);
  });
  test('B2 changes digest and size, scales to zero and wakes', async () => {
    const r = await run(args.B2('azure'));
    assert.deepEqual(open(r), ['service page'], r.why);
  });
  test('without --live nothing runs at all', async () => {
    const r = await run(['B10', '--cloud', 'gcp']);
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls, []);
  });
  test('a missing flag stops the run before it starts', async () => {
    const r = await run(args.B8('gcp').filter((a) => a !== '--delete'));
    assert.equal(r.code, 2);
    assert.deepEqual(r.calls, []);
  });

  // B10 and the evidence.
  for (const [name, broken] of [['the identity list', 'service-accounts list'], ['the secret list', 'secrets list'], ['the service itself', 'run services describe']]) {
    test(`B10 removes nothing when ${name} cannot be read`, async () => {
      const r = await run(args.B10('gcp'), { broken: [broken] });
      nothing(r);
      assert.equal(r.report?.result, 'inconclusive', r.why);
      assert.ok(!r.markdown.includes('someone.real'));
      assert.match(readFileSync(join(r.out, 'recordings', r.recording, 'obs.jsonl'), 'utf8'), /someone\.real/, 'the raw text is kept locally');
    });
  }
  // The ECR half is in AWS whatever cloud is under test.
  for (const cloud of ['azure', 'gcp']) {
    test(`B10 on ${cloud} does not start with an AWS login to another account`, async () => {
      const r = await run(args.B10(cloud), {}, OTHER);
      assert.equal(r.code, 2, r.why);
      assert.match(r.stderr, /the aws account/);
      nothing(r);
    });
  }
  test('finish does not start with an AWS login to another account', async () => {
    const r = await run(args.B10('gcp'), { repos: ['team-data.orders-api'] });
    const files = r.files.length;
    await r.again(['finish', r.recording], {}, OTHER.env);
    assert.equal(r.code, 2, r.stdout);
    assert.match(r.stderr, /the aws account/);
    assert.equal(r.files.length, files, 'no new report');
  });
  for (const [half, tool] of [['ECR Public', 'aws'], ['GitHub', 'gh']]) {
    test(`B10 removes nothing when the repository is not seen in ${half}`, async () => {
      const r = await run(args.B10('gcp'), { neverIn: tool });
      nothing(r);
      assert.match(r.stdout, new RegExp(`not found in ${half}`));
      assert.equal(r.report.result, 'inconclusive');
    });
  }
  test('B10 removes nothing when one of the four is not found by name', async () => {
    const r = await run(args.B10('gcp'), { missing: 'secret' });
    nothing(r);
    assert.match(r.stdout, /was not found in the cloud, so nothing was removed/);
    assert.equal(r.report.result, 'inconclusive');
  });
  test('B10 fails on a managed resource that stays', async () => {
    const r = await run(args.B10('gcp'), { managedStuck: true }, { env: { PATIENCE: '0.03' } });
    assert.equal(r.check('managed resources'), 'fail', r.why);
    assert.deepEqual(r.report.cleanup.leftovers, ['instance/orders']);
  });
  test('B10 does not prune when Argo never reads OutOfSync', async () => {
    const r = await run(args.B10('gcp'), { outOfSyncAfter: 1e6 });
    assert.equal(merged(r).length, 2, r.why);
    assert.ok(!r.calls.some((c) => c.includes('"prune":true')));
    assert.match(r.stdout, /Argo never read OutOfSync/);
    const count = () => r.calls.filter((c) => /pr merge|patch|annotate|delete/.test(c)).length;
    const before = count();
    await r.again(['finish', r.recording]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /Argo has not pruned the claims[^]*"prune":true/);
    await r.again(['finish', r.recording], { prunedByHand: true });
    assert.equal(r.report.result, 'pass', r.stdout + r.stderr);
    assert.equal(count(), before, 'finish only reads');
  });
  test('finish is not for a B10 that never merged the database retirement', async () => {
    const r = await run(args.B10('gcp'), {}, { signal: [/pr merge 7/, 'SIGINT'] });
    await r.again(['finish', r.recording]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /finish is for a B10 run that merged both retirements/);
  });
  for (const [name, config] of [['another login', { login: 'somebody' }], ['a token without the repo scope', { scopes: 'read:org, public_repo' }], ['a token that names no scopes', { scopes: '' }], ['a fine-grained token', { scopes: null }]]) {
    test(`finish does not take ${name} for a repository that is gone`, async () => {
      const r = await run(args.B10('gcp'), { repos: ['team-data.orders-api'] });
      const files = r.files.length;
      await r.again(['finish', r.recording], { repos: [], ...config });
      assert.equal(r.code, 2, r.stdout);
      assert.match(r.stderr, /not logged in as it was|does not name the repo scope/);
      assert.equal(r.files.length, files, 'no new report');
    });
    test(`B10 is no pass when gh changes to ${name} during the run`, async () => {
      const r = await run(args.B10('gcp'), {}, { change: [/^gh pr merge 8/, config] });
      assert.equal(r.report.result, 'inconclusive', r.why);
      assert.equal(r.check('orphan check'), 'not-observed', r.why);
    });
  }
  test('B10 removes nothing with a token that names no scopes', async () => {
    const r = await run(args.B10('gcp'), { scopes: null });
    nothing(r);
    assert.match(r.stdout, /the GitHub login cannot be used, so nothing was removed/);
  });
  test('finish takes a token with one more scope, which deleting the repository needs', async () => {
    const r = await run(args.B10('gcp'), { repos: ['team-data.orders-api'] });
    await r.again(['finish', r.recording], { repos: [], scopes: 'delete_repo, repo, read:org' });
    assert.equal(r.report.result, 'pass', r.stdout + r.stderr);
  });
  test('finish on a B10 that was killed after the database merge asks for the prune first', async () => {
    const r = await run(args.B10('gcp'), { outOfSyncAfter: 1e6 });
    // What a kill leaves is the last save before it, without an end.
    const path = join(r.out, 'recordings', r.recording, 'run.json');
    const { finishedAt, stopped, ...killed } = r.run;
    assert.ok(finishedAt && stopped);
    writeFileSync(path, JSON.stringify(killed));
    await r.again(['finish', r.recording]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /Argo has not pruned the claims/);
  });
  test('a repository list without the one that always stays is no list', async () => {
    const r = await run(args.B10('gcp'), { repos: ['team-data.orders-api'] });
    await r.again(['finish', r.recording], { repos: [], shortList: true });
    assert.equal(r.report.result, 'inconclusive', r.stdout + r.stderr);
  });
  test('B10 fails on an orphan of another service, and does not trust an orphan check that says nothing', async () => {
    const other = await run(args.B10('gcp'), { repos: ['team-ops.old-api'] });
    assert.equal(other.check('orphan check'), 'fail', other.why);
    assert.deepEqual(other.report.cleanup.leftovers, ['team-ops.old-api']);
    const silent = await run(args.B10('gcp'), { orphansSilent: true });
    assert.equal(silent.check('orphan check'), 'not-observed', silent.why);
  });
  test('finish is not for another scenario', async () => {
    const r = await run(args.B4('gcp'));
    await r.again(['finish', r.recording]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /finish is for a B10 run/);
  });
  for (const [cloud, config, left] of [
    ['gcp', { others: { service: ['idp-throwaway-b8-9f9f'] } }, 'idp-throwaway-b8-9f9f'],
    ['azure', { others: { service: ['idp-throwaway-b8-9f9f-after'] } }, 'idp-throwaway-b8-9f9f-after'],
    ['aws', { tasks: ['ecs-svc-1', 'idp-throwaway-b8-9f9f-before'] }, 'idp-throwaway-b8-9f9f-before'],
  ]) {
    test(`B10 on ${cloud} fails while the throwaway of a B8 run is still there`, async () => {
      const r = await run(args.B10(cloud), config);
      assert.equal(r.check('nothing else left'), 'fail', r.why);
      assert.deepEqual(r.report.cleanup, { result: 'leftovers', leftovers: [left] });
    });
  }
  test('B10 removes nothing without evidence', async () => {
    const r = await run(args.B10('gcp', 'B1,B2,B3,B4'));
    nothing(r);
    assert.match(r.stdout, /not complete for B8/);
  });
  test('B10 does not take reports of an earlier deployment as evidence', async () => {
    const r = await run(args.B10('gcp', 'B1,B2,B3,B4'), {}, { prepare(out) {
      mkdirSync(join(out, 'reports'), { recursive: true });
      writeFileSync(join(out, 'reports', 'old.json'), JSON.stringify({ cloud: 'gcp', scenario: 'B8', environment: 'test', deployment: 'abcabcabcabc', result: 'pass', runId: 'old', finishedAt: '2026-12-24T00:00:00Z' }));
    } });
    nothing(r);
  });
  test('B10 fails on an app account of nobody, and leaves one in use alone', async () => {
    const orphan = await run(args.B10('gcp'), { others: { identity: ['idp-app-9f9f9f'] } });
    assert.equal(orphan.report?.result, 'fail', orphan.why);
    const used = await run(args.B10('gcp'), { others: { identity: ['idp-app-9f9f9f'], service: ['idp-other-app'] }, owned: 'idp-app-9f9f9f' });
    assert.equal(used.report?.result, 'pass', used.why);
  });
  test('B10 fails when another database of the team is left', async () => {
    const r = await run(args.B10('gcp'), { others: { database: ['idp-team-data-old'] } });
    assert.equal(r.check('nothing else left'), 'fail', r.why);
    assert.deepEqual(r.report.cleanup.leftovers, ['idp-team-data-old']);
  });
  test('B10 with an error on stderr and exit 0 is no pass', async () => {
    const r = await run(args.B10('gcp'), { stderr: { 'get webservice,database': 'E1224 the server is currently unable to handle the request\n' } });
    assert.notEqual(r.report?.result, 'pass', r.why);
    const gone = await run(args.B10('gcp'), { stderr: { 'get webservice -o name': 'error: unable to handle the request\n' } });
    assert.equal(merged(gone).length, 1, 'the database stays');
  });
  test('B10 with a namespace that is not there removes nothing', async () => nothing(await run(args.B10('gcp'), { noNamespace: true })));
  test('B10 with a checkout of main that lacks the merge is no pass', async () => {
    const r = await run(args.B10('gcp'), { notMerged: true });
    assert.equal(r.check('orphan check'), 'not-observed', r.why);
  });
  test('B10 with the catalog entry still on main is no pass', async () => {
    const r = await run(args.B10('gcp'), { staleMain: true });
    assert.notEqual(r.check('orphan check'), 'pass', r.why);
  });
  test('B10 fails when the manual prune changed the sync policy', async () => {
    const r = await run(args.B10('gcp'), { syncChanged: true });
    assert.equal(r.check('sync policy'), 'fail', r.why);
  });
  test('B10 pauses for the repository, and finish judges it later', async () => {
    const repos = ['team-data.orders-api'];
    const r = await run(args.B10('gcp'), { repos });
    assert.equal(r.report?.result, 'inconclusive', r.why);
    assert.match(r.stdout, /PAUSE.*still in GitHub and ECR Public/);
    assert.ok(!r.calls.some((c) => /repo delete|delete-repository|batch-delete/.test(c)));
    const count = r.changes.length;
    await r.again(['finish', r.recording]);
    assert.equal(r.report.result, 'fail', 'still there after the operator said it is done');
    await r.again(['finish', r.recording], { repos: [] });
    assert.equal(r.report.result, 'pass', r.stdout + r.stderr);
    assert.match(r.report.runId, /-finish-2$/);
    assert.equal(r.calls.filter((c) => /pr merge|patch|annotate|delete/.test(c)).length, count, 'finish only reads');
  });

  // A stop.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    test(`${signal} while waiting for checks merges nothing and removes the throwaway`, async () => {
      const r = await run(args.B8('gcp'), { pendingFor: 5 }, { signal: [/pr checks/, signal] });
      assert.deepEqual(merged(r), [], r.why);
      assert.ok(r.calls.some((c) => /run services delete idp-throwaway-b8-/.test(c)));
      assert.equal(r.report.result, 'inconclusive');
      assert.notEqual(r.code, 0);
    });
  }
  test('a stop after the database merge does not prune', async () => {
    const r = await run(args.B10('gcp'), { outOfSyncAfter: 30 }, { signal: [/pr merge 8/, 'SIGINT'] });
    assert.equal(merged(r).length, 2, r.why);
    assert.ok(!r.calls.some((c) => c.includes('"prune":true')));
    assert.equal(r.report.result, 'inconclusive');
  });
  test('a stop during the merge call still records the merge, and changes nothing more', async () => {
    const r = await run(args.B10('gcp'), {}, { signal: [/pr merge 7/, 'SIGINT'] });
    assert.equal(merged(r).length, 1, r.why);
    assert.ok(r.run.mergedAt);
  });
  // A Ctrl-C in a terminal goes to every process of the group. The stand-in
  // lands the change a while after the call, whether or not its client lives.
  test('a terminal Ctrl-C during gh pr merge still records the merge', async () => {
    const r = await run(args.B8('gcp'), { slowMerge: 1200 }, { signal: [/^gh pr merge/, 'SIGINT', 'group'] });
    assert.equal(merged(r).length, 1, r.why);
    assert.ok(existsSync(join(r.dir, 'merge-client-ended')), 'the signal did not reach gh');
    assert.ok(r.run.mergedAt, r.why);
    assert.equal(r.run.merging, undefined);
    assert.ok(!r.calls.some((c) => /run services delete/.test(c)), 'the proof of the rotation stays');
    assert.equal(r.report.cleanup.result, 'leftovers');
  });
  test('a terminal Ctrl-C during the create removes what it made', async () => {
    const r = await run(args.B8('gcp'), { slowCreate: 1200 }, { signal: [/^gcloud run deploy/, 'SIGINT', 'group'] });
    assert.deepEqual(merged(r), [], r.why);
    assert.equal(r.calls.filter((c) => /run services delete idp-throwaway-b8-/.test(c)).length, 1, r.why);
    assert.doesNotMatch(r.stdout, /did not finish/, 'the create itself went through');
    assert.equal(r.report.cleanup.result, 'clean');
  });
  test('a create that failed and shows up later is found and removed', async () => {
    const r = await run(args.B8('gcp'), { createLate: true });
    assert.deepEqual(merged(r), [], r.why);
    assert.equal(r.calls.filter((c) => /run services delete idp-throwaway-b8-/.test(c)).length, 1, r.why);
  });
  test('failed reads right after a good merge are tried again', async () => {
    const r = await run(args.B8('gcp'), { viewFails: 3 });
    assert.equal(r.report?.result, 'pass', r.why);
    const b10 = await run(args.B10('gcp'), { viewFails: 3 });
    assert.equal(b10.report?.result, 'pass', b10.why);
  });
  for (const mergeSays of ['GraphQL: Merge already in progress (mergePullRequest)', 'HTTP 502: Bad Gateway (https://api.github.com/graphql)', 'Post "https://api.github.com/graphql": EOF', 'GraphQL: Something went wrong while executing your query.']) {
    test(`a merge answered with ${mergeSays.slice(0, 24)} may still land, so its state is unknown`, async () => {
      const r = await run(args.B8('gcp'), { mergeSays, landsAfter: 6e5 });
      assert.equal(merged(r).length, 1, r.why);
      assert.equal(r.run.merging?.pr, 7, r.why);
      assert.match(r.report.checks[0].observed, /merge state unknown for PR 7/);
      assert.equal(r.report.cleanup.result, 'leftovers', 'the throwaway stays');
    });
  }
  // The answer to the first reading after the refusal is still open.
  for (const at of [11, 12]) {
    test(`a refused merge that landed after all is taken, seen on reading ${at}`, async () => {
      const r = await run(args.B10('gcp'), { mergeSays: 'GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)', mergeSaysTimes: 1, landsOnView: at });
      assert.ok(r.run.mergedAt && r.run.databaseMergedAt, r.why);
      assert.equal(r.report?.result, 'pass', r.why);
    });
  }
  test('a merge that GitHub refuses in so many words is tried again', async () => {
    const r = await run(args.B8('gcp'), { mergeSays: 'GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)', mergeSaysTimes: 1 });
    assert.equal(merged(r).length, 2, r.why);
    assert.equal(r.report?.result, 'pass', r.why);
  });
  test('a merge that cannot be read is unknown, and the throwaway stays', async () => {
    const r = await run(args.B8('gcp'), { viewFails: 1e6 });
    assert.equal(merged(r).length, 1, r.why);
    assert.equal(r.report.result, 'inconclusive');
    assert.match(r.report.checks[0].observed, /merge state unknown for PR 7/);
    has(r, 'merge state unknown for PR 7');
    assert.ok(!r.calls.some((c) => /run services delete/.test(c)));
    assert.equal(r.report.cleanup.result, 'leftovers');
    assert.match(r.stdout, /the throwaway stays/);
  });
  test('finish takes a B10 whose database merge was unknown, but only once it is merged and pruned', async () => {
    const lost = { viewFails: 1e6 };
    const r = await run(args.B10('gcp'), { slowMerge: 400 }, { change: [/^gh pr merge 8/, lost] });
    assert.equal(r.run.merging?.pr, 8, r.why);
    const count = () => r.calls.filter((c) => /pr merge|patch|annotate|delete/.test(c)).length;
    const before = count();
    await r.again(['finish', r.recording], lost);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /PR 8 cannot be read/);
    await r.again(['finish', r.recording], { viewFails: 0, headMoves: true });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /another commit/);
    await r.again(['finish', r.recording], { viewFails: 0 });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /Argo has not pruned the claims[^]*"prune":true/);
    assert.ok(r.run.databaseMergedAt);
    await r.again(['judge', r.recording]);
    assert.equal(r.report.result, 'inconclusive', 'no pass before the prune');
    await r.again(['finish', r.recording], { viewFails: 0, prunedByHand: true });
    assert.equal(r.report.result, 'pass', r.stdout + r.stderr);
    assert.equal(count(), before, 'finish only reads');
  });
  test('finish on an unknown service merge says that the database is still to retire', async () => {
    const r = await run(args.B10('gcp'), { viewFails: 1e6 });
    assert.equal(r.run.merging?.pr, 7, r.why);
    await r.again(['finish', r.recording], { viewFails: 0, skew: -2 });
    assert.equal(r.report.result, 'inconclusive');
    assert.match(JSON.stringify(r.report.checks), /database has to be retired by hand/);
  });
  test('a finish that was stopped can be run again', async () => {
    const r = await run(args.B10('gcp'), { repos: ['team-data.orders-api'] });
    await r.again(['finish', r.recording], { repos: [] }, {}, [/describe-repositories/, 'SIGINT', 'group']);
    await r.again(['finish', r.recording], { repos: [] });
    assert.equal(r.report?.result, 'pass', r.stdout + r.stderr);
  });
  test('a run that is killed during a create has already written down what it may leave', async () => {
    const r = await run(args.B8('gcp'), { slowCreate: 1200 }, { signal: [/run deploy/, 'SIGKILL'] });
    assert.equal(r.run.throwaways.length, 1);
    assert.equal(r.run.throwaways[0].removed, false);
    assert.match(r.run.throwaways[0].name, /^idp-throwaway-b8-[0-9a-f]{4}$/);
    await r.again(['judge', r.recording]);
    assert.equal(r.report.cleanup.result, 'leftovers');
    assert.notEqual(r.code, 0);
  });
  test('an AWS throwaway task that hangs is stopped', async () => {
    const r = await run(args.B8('aws'), { taskHangs: true, quiet: true });
    assert.deepEqual(merged(r), [], r.why);
    assert.ok(r.calls.some((c) => /ecs stop-task .*idp-throwaway-b8-/.test(c)));
    assert.equal(r.report.cleanup.result, 'clean');
  });

  // The pull request.
  for (const [name, config] of Object.entries({
    'another base branch': { base: 'release' }, 'one more file': { extraFile: 'README.md' }, 'one more field': { extra: '  replicas: 3\n' }, 'a head that moves while the checks run': { headMoves: true },
  })) {
    test(`a pull request with ${name} is not merged`, async () => {
      const r = await run(args.B4('gcp'), config);
      assert.deepEqual(merged(r), [], r.why);
      assert.equal(r.report.result, 'inconclusive');
    });
  }
  test('a retirement that keeps a file is not merged', async () => assert.deepEqual(merged(await run(args.B10('gcp'), { notDeleted: true })), []));
  test('a pull request behind main is updated, read again and merged at the new head', async () => {
    const r = await run(args.B4('gcp'), { behind: true });
    assert.equal(r.report?.result, 'pass', r.why);
    assert.match(merged(r)[0], /--match-head-commit b{39}7/);
  });
  test('checks that GitHub has not registered yet are waited for', async () => {
    const r = await run(args.B4('gcp'), { pendingFor: 1 });
    assert.ok(r.calls.filter((c) => /pr checks/.test(c)).length > 1);
    assert.equal(r.report?.result, 'pass', r.why);
  });

  // The clock.
  test('a clock 20 seconds off is corrected, and hides no outage', async () => {
    const fine = await run(args.B4('gcp'), { skew: 20 });
    assert.equal(fine.report?.result, 'pass', fine.why);
    assert.ok(Math.abs(fine.run.clock.offsetSeconds - 20) < 2);
    const r = await run(args.B4('gcp'), { skew: 20, ...down });
    assert.equal(r.check('service during the rollback'), 'fail', r.why);
  });
  for (const [name, config] of [['unknown', { noDate: true }], ['two minutes off', { skew: 120 }]]) {
    test(`with the clock ${name} the run does not start`, async () => { const r = await run(args.B4('gcp'), config); assert.equal(r.code, 2); nothing(r); });
  }
  test('a clock that jumps during the run is no pass', async () => {
    const r = await run(args.B4('gcp'), { drift: 10 });
    assert.equal(r.check('clocks'), 'not-observed', r.why);
  });

  // The verdicts.
  for (const [name, cloud, config, check, want] of [
    ...CLOUDS.map((c) => ['an audit log that lags is not a count', c, { auditLag: true }, 'released once', 'not-observed']),
    ['a second provider update fails', 'aws', { retry: true }, 'released once', 'fail'],
    ...CLOUDS.map((c) => ['a second update that is indexed late fails', c, { retry: true, retryLate: true }, 'released once', 'fail']),
    ['a listener rule loop fails', 'aws', { ruleLoop: true }, 'released once', 'fail'],
    ['a log line of an earlier run is not the failure', 'gcp', { oldLog: true }, 'intended failure', 'not-observed'],
    ['a log line of another revision is not the failure', 'gcp', { otherRevision: true }, 'intended failure', 'not-observed'],
    ['a log line of another revision is not the failure', 'aws', { otherRevision: true }, 'intended failure', 'not-observed'],
    ['a claim that is released too early fails', 'azure', { claimLies: true }, 'claim agrees with the cloud', 'fail'],
    ['a stale readiness checker is no evidence', 'azure', { checkerStale: true }, 'readiness checker agrees', 'not-observed'],
    ['a wrong readiness checker fails', 'azure', { checkerWrong: true }, 'readiness checker agrees', 'fail'],
  ]) {
    test(`B3 on ${cloud}, ${name}`, async () => {
      const r = await run(args.B3(cloud), config);
      assert.equal(r.check(check), want, r.why);
      assert.notEqual(r.report.scope.result, 'pass');
    });
  }
  test('B3 on aws leaves a rule of another service alone', async () => {
    const r = await run(args.B3('aws'), { ruleLoop: true, ruleOf: 'other/2b' });
    assert.equal(r.check('released once'), 'pass', r.why);
    const own = await run(args.B3('aws'), { ruleLoop: true, ruleOf: 'own/1a' });
    assert.equal(own.check('released once'), 'fail', own.why);
  });
  test('an ID in the status message fails, and the report does not repeat it', async () => {
    const secret = '7'.repeat(12);
    const r = await run(args.B3('gcp'), { message: `service projects/${secret}/x failed` });
    assert.equal(r.check('failure reason sanitized'), 'fail', r.why);
    assert.ok(!r.markdown.includes(secret) && !JSON.stringify(r.report).includes(secret) && !r.stdout.includes(secret));
  });
  test('a claim that ends failed is no pass in B4', async () => {
    const ends = await run(args.B4('gcp'), { claimEnds: 'RolloutFailed' });
    assert.notEqual(ends.report?.result, 'pass', ends.why);
  });
  test('B8 does not rotate without a login first', async () => {
    const r = await run(args.B8('azure'), { quiet: true });
    assert.deepEqual(merged(r), [], r.why);
    assert.equal(r.report.cleanup.result, 'clean');
  });
  test('B8 with fewer refusals than attempts keeps the throwaway', async () => {
    const r = await run(args.B8('gcp'), { refusals: 39 });
    assert.equal(r.check('old password refused'), 'not-observed', r.why);
    assert.equal(r.report.cleanup.result, 'leftovers');
    assert.ok(!r.calls.some((c) => /run services delete/.test(c)));
  });
  test('B8 with one old login still accepted fails', async () => {
    const r = await run(args.B8('gcp'), { oldWorks: 1 });
    assert.equal(r.check('old password refused'), 'fail', r.why);
  });
  test('judge writes the next report into the same folder', async () => {
    const r = await run(args.B4('gcp'));
    await r.again(['judge', r.recording]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.files.some((f) => f.endsWith('-judged-2.json')));
  });
});
