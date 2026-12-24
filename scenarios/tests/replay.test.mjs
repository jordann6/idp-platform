import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Recording } from '../lib/record.mjs';
import { judge } from '../lib/judge.mjs';
import { validate, write } from '../lib/report.mjs';
import * as runs from './import.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'scenario-'));
const report = (path) => {
  const r = judge(Recording.load(path));
  assert.deepEqual(validate(r), []);
  return r;
};
const check = (r, name) => r.checks.find((c) => c.name === name);

test('Azure B3 fails, because the claim read released on a revision that was never ready', () => {
  const r = report(runs.azureB3(dir()));
  assert.equal(r.result, 'fail');
  assert.equal(check(r, 'claim agrees with the cloud').result, 'fail');
  assert.equal(check(r, 'failure reported').result, 'fail');
  assert.equal(check(r, 'broken release refused by the cloud').result, 'pass');
  assert.equal(check(r, 'released once').result, 'pass');
  assert.equal(check(r, 'previous release keeps serving').result, 'not-observed');
  assert.ok(r.availability.longestGapSeconds >= 200, 'the Mac slept, and the report says so');
});

test('GCP B3 passes on claim and cloud, with 437 polls after the merge', () => {
  const r = report(runs.gcpB3(dir()));
  assert.deepEqual(r.checks.filter((c) => c.result !== 'pass'), []);
  assert.equal(r.result, 'pass');
  assert.equal(r.availability.polls, 437);
  assert.equal(r.availability.failed, 0);
  assert.match(check(r, 'scope').observed, /not a full pass/);
});

test('GCP B3 in full scope is inconclusive, because nobody opened the service page', () => {
  const r = report(runs.gcpB3(dir(), { scope: 'full' }));
  assert.equal(r.result, 'inconclusive');
  assert.equal(check(r, 'service page').result, 'not-observed');
});

test('GCP B3 before PR 64 fails on the project ID in the message', () => {
  const r = report(runs.gcpB3(dir(), { fix: false }));
  assert.equal(r.result, 'fail');
  assert.equal(check(r, 'failure reason sanitized').result, 'fail');
});

test('GCP B4 recovers in 21 seconds', () => {
  const r = report(runs.gcpB4(dir()));
  assert.equal(r.result, 'pass');
  assert.equal(r.timings.find((t) => t.name === 'recovery').seconds, 21);
});

test('GCP B8 passes with 0 of 184 polls failed', () => {
  const r = report(runs.gcpB8(dir()));
  assert.equal(r.result, 'pass');
  assert.equal(r.availability.polls, 184);
  assert.equal(r.availability.failed, 0);
  assert.match(check(r, 'old password refused').observed, /^40 refusal/);
});

test('GCP B8 with the log lines cut short is inconclusive, never a pass', () => {
  const r = report(runs.gcpB8(dir(), { truncated: true }));
  assert.equal(r.result, 'inconclusive');
  assert.equal(check(r, 'old password refused').result, 'not-observed');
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
  const d = runs.gcpB4(dir());
  const p = join(d, 'polls.jsonl');
  writeFileSync(p, readFileSync(p, 'utf8').split('\n').filter((l) => !/T01:35:(3[5-9]|4|5)/.test(l)).join('\n'));
  const r = report(d);
  assert.equal(r.result, 'inconclusive');
  assert.ok(r.availability.longestGapSeconds > 15);
});

test('an unreadable cluster is never a pass, in B3 or B4', () => {
  for (const make of [runs.gcpB3, runs.gcpB4]) {
    const d = make(dir());
    const p = join(d, 'obs.jsonl');
    writeFileSync(p, readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => {
      const o = JSON.parse(l);
      return JSON.stringify(['claim', 'cloud'].includes(o.source) ? { at: o.at, source: o.source, ok: false, error: 'connection refused' } : o);
    }).join('\n'));
    const r = report(d);
    assert.equal(r.result, 'inconclusive');
  }
});

test('a replayed report is written masked, valid and once', () => {
  const r = report(runs.gcpB3(dir()));
  const out = dir();
  const path = write(r, out);
  assert.match(readFileSync(path.replace('.json', '.md'), 'utf8'), /PASS/);
  assert.throws(() => write(r, out), /never overwritten/);
});
