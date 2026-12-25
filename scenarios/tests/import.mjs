// Turns the evidence recorded by hand on 2026-12-23 and 2026-12-24 into the
// runner's recording format, so the judge can be tested on what really
// happened. What a log does not show stays unread. Two things are rebuilt from
// a summary, not copied. The GCP old-password proof kept a count of 40 log
// entries and one full entry, so that entry is repeated 40 times. A step with
// no time of its own, such as the login before the rotation, gets a time
// inside the window the session order puts it in. The clock difference was not
// measured then and is taken as zero. The audit.txt files were read from the
// clouds' own logs on 2026-12-24, after the runs.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Recording } from '../lib/record.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const text = (p) => readFileSync(join(dir, p), 'utf8');
const lines = (p) => text(p).split('\n').filter((l) => l.trim());
const code = (s) => (s === '000' || !s ? 0 : Number(s));
const at = (day, time) => `${day}T${time}Z`;
const COMMIT = '0'.repeat(40);

function start(out, run) {
  return Recording.create(out, { runId: `replay-${run.scenario}-${run.cloud}`.toLowerCase(), commit: COMMIT, environment: 'dev', scope: 'cloud', recording: 'changes', imported: true, clock: { offsetSeconds: 0, endOffsetSeconds: 0, note: 'not measured on that day, taken as equal' }, ...run });
}

// 01:06:51 claim[<digest> Ready=... ReleaseReady=.../<reason> (<message>)] google[<latest> <ready> <digest>]
function gcpRelease(rec, path, day) {
  for (const l of lines(path)) {
    const m = l.match(/^(\S+) claim\[(.*)\] google\[(.*)\]$/);
    if (!m) continue;
    const when = at(day, m[1]);
    const c = m[2].match(/^(\w{12}) Ready=(\w+)\/\w+ \(.*?\) ReleaseReady=(\w+)\/(\w+) \((.*)\)$/);
    rec.observe('claim', c ? { ok: true, data: { digest: c[1], ready: c[2], release: { status: c[3], reason: c[4], message: c[5] } } } : { ok: false, error: 'empty' }, when);
    const g = m[3].split(' ');
    rec.observe('cloud', g.length === 3 ? { ok: true, data: { latest: g[0], ready: g[1], digest: g[2] } } : { ok: false, error: 'empty' }, when);
  }
}

function polls(rec, path, day) {
  for (const l of lines(path)) {
    let m;
    if ((m = l.match(/^(\S+Z) ready=(\d+) row=(\d+)/))) rec.poll({ at: m[1], ready: code(m[2]), row: code(m[3]) });
    else if ((m = l.match(/^(\d\d:\d\d:\d\d) (\d{3}) (\d{3})$/))) rec.poll({ at: at(day, m[1]), ready: code(m[2]), row: code(m[3]) });
    else if ((m = l.match(/^(\d\d:\d\d:\d\d) ready:.*?(\d{3}) row:.*?(\d{3})$/))) rec.poll({ at: at(day, m[1]), ready: code(m[2]), row: code(m[3]) });
    else throw new Error(`unread poll line in ${path}: ${l.slice(0, 80)}`);
  }
}

const DAY = '2026-12-24';
const V1 = '1a2d829ea2b4';
const BROKEN = 'bacd967c90c8';

function audit(path, name) {
  const all = lines(path).map((l) => l.split(' '));
  return { ok: true, data: { complete: true, newestAt: all.at(-1)[0], events: all.filter((e) => e[1] === name && !e[2].includes('throwaway')).map((e) => ({ at: e[0], kind: 'update' })) } };
}

export function gcpB3(out, { fix = true, scope = 'cloud' } = {}) {
  const rec = start(out, { scenario: 'B3', cloud: 'gcp', scope, requestedDigest: BROKEN, revisionBefore: '00002-j5w', rowId: 1, startedAt: at(DAY, '01:03:17'), mergedAt: at(DAY, '01:06:43'), finishedAt: at(DAY, '01:23:48') });
  gcpRelease(rec, 'gcp-b3/release.log', DAY);
  polls(rec, 'gcp-b3/avail.log', DAY);
  const ev = lines('gcp-b3/evidence.txt');
  rec.log('app', { complete: false, lines: ev.filter((l) => /^\S+Z\t.*(Migration|STARTUP)/.test(l)).map((l) => ({ at: l.split('\t')[0], text: l, revision: l.split('\t')[1].slice(-9) })) });
  rec.run.pollsUntil = at(DAY, '01:23:48');
  if (fix) {
    // PR 64 merged after the watch, and the same failed release was read again.
    const m = lines('gcp-b3/message-fix.txt')[0].match(/^(\S+) ok=1 live message: (\w+) (.*)$/);
    rec.run.finishedAt = at(DAY, m[1]);
    rec.observe('claim', { ok: true, data: { digest: BROKEN, ready: 'False', release: { status: 'False', reason: m[2], message: m[3] } } }, at(DAY, m[1]));
  }
  // The audit log was read after the runs. Its newest entry is the earliest that
  // can have been. The watch ends with the last look at the failed release.
  const writes = audit('gcp-b3/audit.txt', 'UpdateService');
  Object.assign(rec.run, { watchEnd: rec.run.finishedAt, finishedAt: writes.data.newestAt });
  rec.observe('writes', writes, writes.data.newestAt);
  rec.save();
  return out;
}

export function gcpB4(out) {
  const rec = start(out, { scenario: 'B4', cloud: 'gcp', requestedDigest: V1, revisionBefore: '00003-hqm', rowId: 1, startedAt: at(DAY, '01:30:06'), mergedAt: at(DAY, '01:35:31'), finishedAt: at(DAY, '01:36:02') });
  gcpRelease(rec, 'gcp-b4/release.log', DAY);
  polls(rec, 'gcp-b4/avail.log', DAY);
  const row = lines('gcp-b4/release.log').find((l) => l.startsWith('row 1:'));
  rec.observe('row', { ok: true, data: { op: 'read', id: 1, name: JSON.parse(row.slice(7, row.lastIndexOf(' '))).name, status: Number(row.split(' ').at(-1)) } }, at(DAY, '01:36:01'));
  rec.run.finishedAt = lastPoll('gcp-b4/avail.log', '01:36:02');
  rec.save();
  return out;
}

function lastPoll(path, latest) {
  const t = lines(path).at(-1).split(' ')[0];
  return at(DAY, t > latest ? t : latest);
}

export function gcpB8(out, { truncated = false } = {}) {
  const rec = start(out, { scenario: 'B8', cloud: 'gcp', generation: 2, revisionBefore: '00004-btp', rowId: 1, startedAt: at(DAY, '01:36:02'), mergedAt: at(DAY, '01:40:56'), finishedAt: at(DAY, '01:48:09') });
  gcpRelease(rec, 'gcp-b8/release.log', DAY);
  polls(rec, 'gcp-b8/avail.log', DAY);
  for (const l of lines('gcp-b8/order.log')) {
    const m = l.match(/^(\S+) sqluser=(\d) applied=(\w+) userAnn=(\d) status\(gen,ver\)=(\d),(\d) .*sqlop=(\w+),(\w+),.*versions=(.*?) run\(latest,ready\)=(\S+),(\S+)/);
    const usable = m[9].split(' ').filter((v) => v.endsWith(':enabled')).map((v) => Number(v.split(':')[0]));
    rec.observe('rotation', { ok: true, data: { password: Number(m[2]), databaseUser: m[7] === 'UPDATE_USER' && m[8] === 'DONE' ? 2 : 1, store: Math.max(...usable), status: Number(m[5]) } }, m[1]);
    rec.observe('cloud', { ok: true, data: { latest: m[10], ready: m[11], digest: V1 } }, m[1]);
  }
  for (const l of lines('gcp-b8/row.txt')) {
    const m = l.match(/^(write|row \d): (\{.*\}) (\d+)$/);
    const row = JSON.parse(m[2]);
    rec.observe('row', { ok: true, data: { op: m[1] === 'write' ? 'write' : 'read', id: row.id, name: row.name, status: Number(m[3]) } }, at(DAY, '01:48:05'));
  }
  const old = text('gcp-b8/oldpw.txt');
  rec.observe('old-password', { ok: true, data: { phase: 'before', succeeded: /before rotation: 200/.test(old) ? 1 : 0 } }, at(DAY, '01:36:40'));
  rec.observe('old-password', { ok: true, data: { phase: 'after', attempts: Number(old.match(/^ +(\d+) 500$/m)[1]), succeeded: Number(old.match(/^ +(\d+) 200$/m)?.[1] ?? 0), noAnswer: 0 } }, at(DAY, '01:48:08'));
  // The first proof kept 220 characters of each line, which cut the code off.
  const short = old.split('\n').filter((l) => /^\S+Z\tfail/.test(l)).map((l) => ({ at: l.split('\t')[0], text: l }));
  const first = old.match(/\n(2026-\S+Z)\n(2026-\S+Z)\nentries with 28P01: (\d+), before the rotation: 0\n(28P01: [^\n]*)/);
  rec.log('old-password', truncated ? { complete: false, lines: short }
    : { complete: true, lines: Array.from({ length: Number(first[3]) }, () => ({ at: first[1], text: first[4] })) });
  return out;
}

export function azureB3(out) {
  const rec = start(out, { scenario: 'B3', cloud: 'azure', requestedDigest: '60dfe0e0e4df', revisionBefore: '0000001', rowId: 1, startedAt: '2026-12-23T23:43:38Z', mergedAt: '2026-12-23T23:57:40Z', finishedAt: '2026-12-24T00:18:10Z' });
  for (const l of lines('azure-b3/release-watch.log')) {
    const [when] = l.split(' ');
    const c = l.match(/claim=(\w+) Synced=\S+ Ready=(\w+)\/\w+ ReleaseReady=(\w+)\/(\w+)/);
    rec.observe('claim', c ? { ok: true, data: { digest: c[1], ready: c[2], release: { status: c[3], reason: c[4], message: '' } } } : { ok: false, error: 'empty' }, when);
    const az = JSON.parse(l.slice(l.indexOf('| az ') + 5));
    rec.observe('cloud', { ok: true, data: { latest: az.latest, ready: az.ready, digest: az.image } }, when);
  }
  const end = lines('azure-b3/end.txt');
  const cond = (t) => end.find((l) => l.trim().startsWith(`${t}=`)).trim().match(/=(\w+) (\w+) @\S+ \|\s*(.*)$/);
  const az = JSON.parse(end.find((l) => l.startsWith('{"image"')));
  const release = cond('ReleaseReady');
  rec.observe('claim', { ok: true, data: { digest: az.image, ready: cond('Ready')[1], release: { status: release[1], reason: release[2], message: release[3] } } }, '2026-12-24T00:18:10Z');
  rec.observe('cloud', { ok: true, data: { latest: az.latest.split('--')[1], ready: az.ready.split('--')[1], digest: az.image } }, '2026-12-24T00:18:10Z');
rec.observe('writes', audit('azure-b3/audit.txt', 'Started'), '2026-12-24T00:18:10Z');
  polls(rec, 'azure-b3/avail.log');
  return out;
}

// Not imported, because it was not kept. The throwaway's log, the login before
// the rotation, the write and read of row 2, and the claim's Ready condition.
// The refusals the running app got with the old password are on file, they are
// the 503 answers with 28P01 in avail.log.
export function awsB8(out) {
  const day = '2026-12-23';
  const rec = start(out, { scenario: 'B8', cloud: 'aws', generation: 2, revisionBefore: '9', rowId: 1, startedAt: at(day, '22:15:49'), mergedAt: at(day, '22:17:25'), finishedAt: at(day, '22:24:09') });
  polls(rec, 'aws-b8/avail.log', day);
  const s = { password: 0, databaseUser: 0, store: 0, status: 0 };
  const groups = new Map();
  for (const l of lines('aws-b8/rotation.log')) groups.set(l.slice(0, 8), [...(groups.get(l.slice(0, 8)) ?? []), l.slice(9)]);
  for (const [time, entries] of groups) {
    for (const e of entries) {
      const body = e.slice(e.indexOf(' ') + 1);
      if (e.startsWith('master ')) s.password = Number(e.match(/credential-generation":"(\d)/)[1]);
      if (e.startsWith('rds ')) { const [state, tag, pending] = JSON.parse(body); if (state === 'available' && pending.length === 0) s.databaseUser = Number(tag); }
      if (e.startsWith('sm ')) s.store = JSON.parse(body).length;
      if (e.startsWith('xr ')) s.status = JSON.parse(body).stGen ?? s.status;
      const w = e.match(/^ws .*ReleaseReady=(\w+) (\w+) .*PRIMARY\t(\w+)\tidp-team-demo-orders-api:(\d+)\t(\d+)/);
      if (w) rec.observe('cloud', { ok: true, data: { latest: w[4], ready: w[3] === 'COMPLETED' && Number(w[5]) > 0 ? w[4] : null, digest: null } }, at(day, time));
    }
    rec.observe('rotation', { ok: true, data: { ...s } }, at(day, time));
  }
  return out;
}
