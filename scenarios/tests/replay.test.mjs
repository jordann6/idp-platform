import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Recording } from '../lib/record.mjs';
import { judge } from '../lib/judge.mjs';
import { headline, validate, write } from '../lib/report.mjs';
import * as runs from './import.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'scenario-'));
const report = (path) => {
  const r = judge(Recording.load(path));
  assert.deepEqual(validate(r), []);
  return r;
};
const check = (r, name) => r.checks.find((c) => c.name === name);

const change = (path, edit) => { const rec = Recording.load(path); edit(rec); const r = judge(rec, rec.run.known); assert.deepEqual(validate(r), []); return r; };
const PAGE = ['pipeline health gate', 'service page'];
const open = (r) => r.checks.filter((c) => c.result !== 'pass').map((c) => c.name).sort();
const last = (rec, source) => rec.obs.filter((o) => o.source === source && o.ok).at(-1);

test('Azure B3 fails, because the claim read released on a revision that was never ready', () => {
  const r = report(runs.azureB3(dir()));
  assert.equal(r.result, 'fail');
  assert.equal(check(r, 'claim agrees with the cloud').result, 'fail');
  assert.equal(check(r, 'failure reported').result, 'fail');
  assert.equal(check(r, 'broken release refused by the cloud').result, 'pass');
  assert.equal(check(r, 'readiness checker agrees').result, 'not-observed', 'the checker did not exist yet');
  assert.equal(check(r, 'released once').result, 'not-observed', 'the claim never said it failed, so there is no moment to count from');
  assert.equal(check(r, 'previous release keeps serving').result, 'not-observed');
  assert.ok(r.availability.longestGapSeconds >= 200, 'the Mac slept, and the report says so');
  assert.ok(r.findings.some((f) => /zero replicas/.test(f)));
});

// The real run said the project ID until PR 64 was merged. This is the same run
// with the message PR 64 gives, in every reading.
const FIXED = 'the release failed and is not retried. Deploy another digest to recover.';
const cleanB3 = (edit = () => {}) => change(runs.gcpB3(dir()), (rec) => { for (const o of rec.obs) if (o.source === 'claim' && o.ok && o.data.release?.message) o.data.release.message = FIXED; edit(rec); });

test('GCP B3 passes on claim and cloud with 437 polls, which is not a pass for the release', () => {
  const r = cleanB3();
  assert.deepEqual(open(r), PAGE);
  assert.equal(r.result, 'inconclusive');
  assert.deepEqual(r.scope, { name: 'cloud', result: 'pass', leftOut: PAGE });
  assert.equal(r.availability.polls, 437);
  assert.equal(r.availability.failed, 0);
  assert.match(headline(r), /^INCONCLUSIVE\. .*does not count/);
});

test('the cloud scope never hides a failed page or pipeline', () => {
  const r = cleanB3((rec) => {
    rec.observe('service-page', { ok: true, data: { matches: false, summary: 'the page says Released' } }, '2026-12-24T01:23:40Z');
    rec.observe('pipeline', { ok: true, data: { reportedSuccess: true, summary: 'reported success' } }, '2026-12-24T01:23:40Z');
  });
  assert.equal(r.result, 'fail');
  assert.equal(r.scope.result, 'pass');
});

test('GCP B3 before PR 64 fails on the project ID in the message', () => {
  const r = report(runs.gcpB3(dir(), { fix: false }));
  assert.equal(r.result, 'fail');
  assert.equal(check(r, 'failure reason sanitized').result, 'fail');
});

test('an ID in any status message fails B3, also before the failure or when it is gone at the end', () => {
  const reason = (edit) => check(cleanB3(edit), 'failure reason sanitized').result;
  const claims = (rec, why) => rec.obs.filter((o) => o.source === 'claim' && o.ok && o.data.release?.reason === why);
  const id = `projects/${'9'.repeat(12)}/x`;
  assert.equal(reason(() => {}), 'pass');
  assert.equal(reason((rec) => { claims(rec, 'RollingOut')[0].data.release.message = id; }), 'fail');
  assert.equal(reason((rec) => { claims(rec, 'RolloutFailed')[0].data.release.message = id; }), 'fail');
  assert.equal(reason((rec) => { claims(rec, 'RolloutFailed').at(-1).data.release.message = ''; }), 'fail', 'no reason at all');
  assert.equal(check(report(runs.gcpB3(dir())), 'failure reason sanitized').result, 'fail', 'the real run, although it ends clean');
});

test('B3 counts only 23502 lines of this run and this revision', () => {
  const lines = (edit) => check(change(runs.gcpB3(dir()), (rec) => { for (const l of rec.logs.app.lines) edit(l); }), 'intended failure').result;
  assert.equal(lines(() => {}), 'pass');
  assert.equal(lines((l) => { l.at = '2026-12-20T00:00:00Z'; }), 'not-observed');
  assert.equal(lines((l) => { l.revision = '00001-abc'; }), 'not-observed');
  assert.equal(lines((l) => { delete l.revision; }), 'not-observed');
});

test('B3 released once needs a full watch, a caught up audit log and one update', () => {
  const once = (edit) => check(change(runs.gcpB3(dir()), edit), 'released once').result;
  const writes = (rec) => last(rec, 'writes').data;
  assert.equal(once(() => {}), 'pass');
  assert.equal(once((rec) => { writes(rec).newestAt = rec.run.watchEnd; }), 'not-observed');
  // A newer event alone is not enough. The read has to come after the lag of
  // that cloud's log.
  const read = (cloud, minutes) => once((rec) => { rec.run.cloud = cloud; last(rec, 'writes').at = new Date(Date.parse(rec.run.watchEnd) + minutes * 60e3).toISOString(); });
  assert.equal(read('gcp', 14), 'not-observed');
  assert.equal(read('gcp', 15), 'pass');
  assert.equal(read('azure', 19), 'not-observed');
  assert.equal(read('azure', 20), 'pass');
  const aws = (minutes) => once((rec) => {
    rec.run.cloud = 'aws';
    // ECS shows the old revision again once it rolled back.
    const tried = rec.obs.filter((o) => o.source === 'cloud' && o.ok && o.data.latest !== rec.run.revisionBefore && o.data.digest);
    rec.obs.push({ ...tried[0], at: '2026-12-24T01:08:00Z', data: { ...tried[0].data, latest: rec.run.revisionBefore, ready: rec.run.revisionBefore } });
    rec.obs.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    last(rec, 'writes').at = new Date(Date.parse(rec.run.watchEnd) + minutes * 60e3).toISOString();
  });
  assert.equal(aws(14), 'not-observed');
  assert.equal(aws(15), 'pass');
  assert.equal(once((rec) => { writes(rec).complete = false; }), 'not-observed');
  assert.equal(once((rec) => { rec.run.watchEnd = '2026-12-24T01:15:00Z'; }), 'not-observed');
  assert.equal(once((rec) => { writes(rec).events = []; }), 'not-observed');
  assert.equal(once((rec) => { writes(rec).events.push({ at: '2026-12-24T01:25:00Z', kind: 'update' }); }), 'fail');
  assert.equal(once((rec) => { for (const m of ['20', '25']) writes(rec).events.push({ at: `2026-12-24T01:${m}:00Z`, kind: 'rule' }); }), 'fail');
});

test('GCP B4 recovers in 21 seconds', () => {
  const r = report(runs.gcpB4(dir()));
  assert.equal(r.result, 'pass');
  assert.equal(r.timings.find((t) => t.name === 'recovery').seconds, 21);
});

test('B4 is no pass when the claim or the cloud is not good at the end', () => {
  const failed = change(runs.gcpB4(dir()), (rec) => { for (const o of rec.obs) if (o.source === 'claim' && o.ok) Object.assign(o.data, { ready: 'False', release: { status: 'False', reason: 'RolloutFailed', message: '' } }); });
  assert.equal(failed.result, 'fail');
  const unread = change(runs.gcpB4(dir()), (rec) => { rec.obs = rec.obs.filter((o) => o.source !== 'claim'); });
  assert.equal(unread.result, 'inconclusive');
  const unknown = change(runs.gcpB4(dir()), (rec) => { Object.assign(last(rec, 'claim').data, { ready: 'Unknown', release: { status: 'Unknown', reason: 'ReadinessUnknown', message: '' } }); });
  assert.equal(check(unknown, 'good at the end').result, 'not-observed');
  const back = change(runs.gcpB4(dir()), (rec) => { const o = last(rec, 'cloud'); rec.obs.push({ ...o, at: rec.run.finishedAt, data: { ...o.data, latest: '00009-zzz' } }); });
  assert.equal(back.result, 'fail');
});

test('B4 fails when the claim says released before the cloud is ready', () => {
  const r = change(runs.gcpB4(dir()), (rec) => {
    const ready = rec.obs.find((o) => o.source === 'cloud' && o.data.latest === o.data.ready && Date.parse(o.at) > Date.parse(rec.run.mergedAt));
    const early = rec.obs.find((o) => o.source === 'claim' && Date.parse(o.at) > Date.parse(rec.run.mergedAt));
    rec.obs.push({ ...early, at: new Date(Date.parse(rec.run.mergedAt) + 2000).toISOString(), data: { ...last(rec, 'claim').data } });
    rec.obs.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    assert.ok(ready);
  });
  assert.equal(check(r, 'claim agrees with the cloud').result, 'fail');
});

test('the clocks must be measured, close and steady', () => {
  const clocks = (clock) => { const r = change(runs.gcpB4(dir()), (rec) => { rec.run.clock = clock; }); return [check(r, 'clocks').result, r.result]; };
  assert.deepEqual(clocks({ offsetSeconds: 12, endOffsetSeconds: 12.4 }), ['pass', 'pass']);
  for (const c of [undefined, null, { offsetSeconds: 40, endOffsetSeconds: 40 }, { offsetSeconds: 1, endOffsetSeconds: 9 }, { offsetSeconds: 1, endOffsetSeconds: null }, { offsetSeconds: null, endOffsetSeconds: 1 }]) assert.deepEqual(clocks(c), ['not-observed', 'inconclusive']);
});

test('a poll line written twice counts once, and the worse one wins', () => {
  const polls = (edit) => change(runs.gcpB4(dir()), edit).availability;
  const once = polls(() => {});
  assert.deepEqual(polls((rec) => { rec.polls = rec.polls.flatMap((p) => [p, p, p]); }), once);
  const mixed = polls((rec) => { rec.polls = rec.polls.flatMap((p) => [{ ...p, ready: 503 }, p]); });
  assert.equal(mixed.polls, once.polls);
  assert.equal(mixed.failed, once.polls);
});

test('GCP B8 passes with 0 of 184 polls failed', () => {
  const r = report(runs.gcpB8(dir()));
  assert.deepEqual(open(r), []);
  assert.equal(r.availability.polls, 184);
  assert.equal(r.availability.failed, 0);
  assert.match(check(r, 'old password refused').observed, /^40 refusal/);
});

test('GCP B8 with the log lines cut short is inconclusive, never a pass', () => {
  const r = report(runs.gcpB8(dir(), { truncated: true }));
  assert.equal(r.result, 'inconclusive');
  assert.equal(check(r, 'old password refused').result, 'not-observed');
});

test('B8 needs a login before, and every attempt after refused in a complete log', () => {
  const old = (edit) => check(change(runs.gcpB8(dir()), (rec) => {
    const tries = rec.obs.filter((o) => o.source === 'old-password');
    edit({ rec, before: tries.find((o) => o.data.phase === 'before'), after: tries.find((o) => o.data.phase === 'after'), log: rec.logs['old-password'] });
  }), 'old password refused').result;
  assert.equal(old(() => {}), 'pass');
  assert.equal(old(({ before }) => { before.data.succeeded = 0; }), 'not-observed');
  assert.equal(old(({ log }) => { log.complete = false; }), 'not-observed');
  assert.equal(old(({ log }) => { log.lines = log.lines.slice(0, 1); }), 'not-observed');
  assert.equal(old(({ after }) => { after.data.noAnswer = 1; }), 'not-observed');
  assert.equal(old(({ after }) => { after.data.succeeded = 1; }), 'fail');
  assert.equal(old(({ rec, log }) => { for (const l of log.lines) l.at = new Date(Date.parse(rec.run.mergedAt) - 1000).toISOString(); }), 'not-observed');
});

test('B8 fails on a wrong order, and on a row that reads back as another', () => {
  const order = change(runs.gcpB8(dir()), (rec) => {
    // The first reading stays right. A second later the store is ahead of the
    // password, and the end is right again.
    const first = rec.obs.find((x) => x.source === 'rotation');
    rec.obs.push({ ...first, at: new Date(Date.parse(first.at) + 1000).toISOString(), data: { ...first.data, store: rec.run.generation } });
    rec.obs.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  });
  assert.equal(check(order, 'rotation order').result, 'fail');
  const row = change(runs.gcpB8(dir()), (rec) => {
    const write = rec.obs.find((o) => o.source === 'row' && o.data.op === 'write');
    rec.obs.find((o) => o.source === 'row' && o.data.op === 'read' && o.data.id === write.data.id).data.name = 'someone else';
  });
  assert.equal(check(row, 'row on the new credential').result, 'fail');
});

test('AWS B8 counts the 29 failed polls, and stays inconclusive where no raw evidence was kept', () => {
  const r = report(runs.awsB8(dir()));
  assert.equal(r.availability.failed, 29);
  assert.equal(r.availability.firstFailure, '2026-12-23T22:18:12Z');
  assert.equal(r.availability.lastFailure, '2026-12-23T22:19:19Z');
  assert.equal(check(r, 'rotation order').result, 'pass');
  assert.equal(check(r, 'runtime on the new credential').result, 'pass');
  assert.equal(check(r, 'old password refused').result, 'not-observed');
  assert.equal(r.result, 'inconclusive');
});

test('a gap in the polls is never a pass', () => {
  const r = change(runs.gcpB4(dir()), (rec) => { rec.polls = rec.polls.filter((p) => !/T01:35:(3[5-9]|4|5)/.test(p.at)); });
  assert.equal(r.result, 'inconclusive');
  assert.ok(r.availability.longestGapSeconds > 15);
});

test('a long time without a cloud or claim reading is never a pass', () => {
  for (const source of ['cloud', 'claim']) {
    const r = change(runs.gcpB3(dir()), (rec) => {
      for (const o of rec.obs) if (o.source === source && /T01:1[0-4]/.test(o.at)) Object.assign(o, { ok: false, error: 'connection refused' });
      if (!rec.obs.some((o) => o.source === source && !o.ok)) rec.obs.push({ at: '2026-12-24T01:10:00Z', source, ok: false, error: 'connection refused' }, { ...last(rec, source), at: '2026-12-24T01:14:00Z' });
      rec.obs.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    });
    assert.equal(check(r, 'claim agrees with the cloud').result, 'not-observed', source);
  }
});

test('an unreadable cluster is never a pass, in B3 or B4', () => {
  for (const make of [runs.gcpB3, runs.gcpB4]) {
    const r = change(make(dir()), (rec) => { rec.obs = rec.obs.map((o) => (['claim', 'cloud'].includes(o.source) ? { at: o.at, source: o.source, ok: false, error: 'connection refused' } : o)); });
    assert.equal(r.result, 'inconclusive');
  }
});

// A checker reading for each cloud reading, which is what a live run records.
test('Azure needs the readiness checker fresh and in agreement', () => {
  const on = (edit = () => {}) => check(change(runs.gcpB4(dir()), (rec) => {
    rec.run.cloud = 'azure';
    const { data, at } = last(rec, 'cloud');
    const o = { at: new Date(Date.parse(at) + 1).toISOString(), source: 'checker', ok: true, data: { observedAt: at, expiresAt: new Date(Date.parse(at) + 300e3).toISOString(), latest: data.latest, ready: data.ready, state: 'ready' } };
    edit(o);
    rec.obs.push(o);
  }), 'readiness checker agrees').result;
  assert.equal(on(), 'pass');
  assert.equal(on((o) => { o.data.expiresAt = o.data.observedAt; }), 'not-observed');
  assert.equal(on((o) => { delete o.data.expiresAt; }), 'not-observed');
  assert.equal(on((o) => { o.ok = false; }), 'not-observed');
  assert.equal(on((o) => { o.data.latest = 'other'; }), 'fail');
  assert.equal(on((o) => { o.data.state = 'not-ready'; }), 'fail');
});

test('a replayed report is masked, valid and never overwritten, and can be judged again', () => {
  const r = cleanB3();
  const out = dir();
  const path = write(r, out);
  assert.match(path, /cloud-part-only/);
  assert.match(readFileSync(path.replace('.json', '.md'), 'utf8'), /^# B3 .*INCONCLUSIVE.*does not count/);
  assert.match(write(r, out), /-judged-2\.json$/);
});
