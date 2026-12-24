// Decides a recorded run against docs/acceptance.md. A pure function of the
// recording, so a recorded run can be judged again and the tests can replay
// real ones. Three rules hold everywhere.
//
//   - A check passes only on evidence. No evidence is not-observed.
//   - A failed read is not evidence of absence.
//   - Ready means the cloud says so. The claim is what is being tested.
import { carriesId } from './sanitize.mjs';

const T = (at) => Date.parse(at);
const secs = (a, b) => Math.round((T(b) - T(a)) / 1000);
const clock = (at) => (at ? `${new Date(at).toISOString().slice(11, 19)}Z` : 'never');

// A poll every 2 seconds. A longer silence means the poller itself stopped,
// such as a laptop that slept, and says nothing about the service.
export const MAX_POLL_GAP = 15;
export const MAX_READ_GAP = 90;
// The controller needs one reconcile before the status follows a new spec.
export const RECONCILE_GRACE = 15;
export const RETRY_WATCH = 15 * 60;

export const SCENARIOS = {
  B1: 'Create app and database', B2: 'Healthy deploy', B3: 'Broken release', B4: 'Rollback',
  B5: 'Cross-team access', B6: 'Invalid request', B8: 'Credential rotation', B9: 'Copilot abuse', B10: 'Retirement',
};

export function sameDigest(a, b) {
  const x = (a ?? '').replace(/^sha256:/, '');
  const y = (b ?? '').replace(/^sha256:/, '');
  return Math.min(x.length, y.length) >= 8 && (x.startsWith(y) || y.startsWith(x));
}

export function availability(polls, from, to) {
  const window = polls.filter((p) => T(p.at) >= T(from) && T(p.at) <= T(to));
  const failures = window.filter((p) => p.ready !== 200 || p.row !== 200);
  const edges = [from, ...window.map((p) => p.at), to];
  let longest = 0;
  for (let i = 1; i < edges.length; i += 1) longest = Math.max(longest, secs(edges[i - 1], edges[i]));
  return {
    polls: window.length, failed: failures.length, longestGapSeconds: longest,
    firstFailure: failures[0]?.at ?? null, lastFailure: failures.at(-1)?.at ?? null,
    noAnswer: failures.filter((p) => p.ready === 0 || p.row === 0).length,
  };
}

class Bench {
  constructor(rec, known) {
    Object.assign(this, { rec, known, run: rec.run, checks: [], timings: [] });
  }

  check(name, expected, verdict, observed, evidence) {
    const result = verdict === null || verdict === undefined ? 'not-observed' : verdict ? 'pass' : 'fail';
    this.checks.push({ name, expected, observed, result, evidence: [].concat(evidence) });
    return result;
  }

  all(source, from = this.run.startedAt, to = this.run.finishedAt) {
    return this.rec.obs.filter((o) => o.source === source && T(o.at) >= T(from) && T(o.at) <= T(to));
  }

  good(source, from, to) { return this.all(source, from, to).filter((o) => o.ok); }

  // The last reading, whether it worked or not. A caller that asks "is it
  // gone" has to look at ok first.
  last(source, from) { return this.all(source, from).at(-1); }

  time(name, startEvent, endEvent, from, to) {
    if (from && to) this.timings.push({ name, startEvent, endEvent, seconds: Math.max(0, secs(from, to)) });
  }

  // How long a source went without a good reading after a time. A recording
  // that kept only changes cannot show silence, only failed reads.
  blind(source, from, to = this.run.finishedAt) {
    const obs = this.all(source, from, to);
    if (!obs.some((o) => o.ok)) return Infinity;
    if (this.run.recording !== 'changes') {
      const edges = [from, ...obs.filter((o) => o.ok).map((o) => o.at), to];
      return Math.max(...edges.slice(1).map((e, i) => secs(edges[i], e)));
    }
    let longest = 0;
    let since = null;
    for (const o of [...obs, { at: to, ok: true }]) {
      if (!o.ok) since ??= o.at;
      else if (since) { longest = Math.max(longest, secs(since, o.at)); since = null; }
    }
    return longest;
  }

  // The first cloud reading that shows a new revision, ready, on the change.
  cloudReady(digest, from, before) {
    return this.good('cloud', from).find((o) => cloudServes(o.data, digest, before));
  }

  // The claim may not read ready or released while the cloud is not ready.
  honest(digest, from, before) {
    const cloud = this.good('cloud', from);
    let since = null;
    let worst = null;
    for (const c of this.good('claim', from)) {
      if (!sameDigest(c.data.digest, digest)) continue;
      since ??= c.at;
      const seen = cloud.filter((o) => T(o.at) <= T(c.at) + 2000).at(-1);
      const says = c.data.ready === 'True' || c.data.release?.status === 'True';
      if (says && seen && !cloudServes(seen.data, digest, before) && secs(since, c.at) > RECONCILE_GRACE) {
        worst ??= { from: c.at };
        worst.to = c.at;
      }
    }
    return { sawClaim: since !== null, worst };
  }

  serving(name, expected, from, to) {
    const a = availability(this.rec.polls, from, to);
    this.availability = { ...a };
    delete this.availability.noAnswer;
    const text = `${a.failed} of ${a.polls} polls failed, longest gap ${a.longestGapSeconds}s`;
    const refused = a.failed - a.noAnswer;
    let verdict = true;
    if (refused > 0) verdict = false;
    else if (a.polls === 0 || a.noAnswer > 0 || a.longestGapSeconds > MAX_POLL_GAP) verdict = null;
    this.check(name, expected, verdict, a.noAnswer ? `${text}, ${a.noAnswer} with no answer at all` : text, 'polls.jsonl');
  }

  row(name, id, from, evidence = 'obs.jsonl#row') {
    const read = this.good('row', from).filter((o) => o.data.op === 'read' && String(o.data.id) === String(id)).at(-1);
    this.check(name, `row ${id} reads back`, read ? read.data.status === 200 : null,
      read ? `HTTP ${read.data.status} at ${clock(read.at)}` : 'no read recorded', evidence);
  }

  written(name, from) {
    const write = this.good('row', from).filter((o) => o.data.op === 'write').at(-1);
    const read = write && this.good('row', write.at).find((o) => o.data.op === 'read' && o.data.id === write.data.id);
    this.check(name, 'a new row is written and read back',
      write && read ? write.data.status === 201 && read.data.status === 200 && read.data.name === write.data.name : null,
      write && read ? `write HTTP ${write.data.status}, read HTTP ${read.data.status}` : 'no write and read recorded', 'obs.jsonl#row');
  }

  settledRead(source, from, name, expected, test, describe) {
    const o = this.last(source, from);
    if (!o) return this.check(name, expected, null, 'never read', `obs.jsonl#${source}`);
    if (!o.ok) return this.check(name, expected, null, `the last read failed at ${clock(o.at)}, so nothing is known`, `obs.jsonl#${source}`);
    return this.check(name, expected, test(o.data), `${describe(o.data)} at ${clock(o.at)}`, `obs.jsonl#${source}`);
  }

  servicePage(what) {
    if (this.run.scope === 'cloud') return;
    const o = this.good('service-page', this.run.mergedAt).at(-1);
    this.check('service page', what, o ? o.data.matches : null, o ? o.data.summary : 'the service page was not read', 'obs.jsonl#service-page');
  }
}

function cloudServes(d, digest, before) {
  return Boolean(d.latest) && d.latest === d.ready && d.settled !== false && d.latest !== before
    && (digest === null || sameDigest(d.digest, digest));
}

const judges = {
  B1(b) {
    const { run } = b;
    b.settledRead('repository', run.startedAt, 'repository and pipeline', 'the repository exists with push protection, and CI published the image',
      (d) => d.exists && d.pushProtection && d.published, (d) => `exists ${d.exists}, push protection ${d.pushProtection}, published ${d.published}`);
    for (const source of ['database', 'claim']) {
      b.settledRead(source, run.mergedAt, `${source === 'claim' ? 'WebService' : 'Database'} ready`, 'Ready and Synced',
        (d) => d.ready === 'True' && d.synced === 'True', (d) => `Ready ${d.ready}, Synced ${d.synced}`);
    }
    const up = b.cloudReady(run.requestedDigest, run.mergedAt, run.revisionBefore ?? null);
    b.check('running digest', 'the cloud serves a ready revision on the approved digest', up ? true : b.last('cloud', run.mergedAt)?.ok ? false : null,
      up ? `revision ${up.data.latest} ready at ${clock(up.at)}` : 'the cloud never showed it ready', 'obs.jsonl#cloud');
    b.settledRead('region', run.mergedAt, 'region', 'the resources are in the region the region map names', (d) => d.expected === d.actual, (d) => `expected ${d.expected}, found ${d.actual}`);
    b.settledRead('connection-secret', run.mergedAt, 'connection Secret', 'six keys', (d) => d.keys.length === 6, (d) => `keys ${d.keys.join(', ')}`);
    b.settledRead('store', run.mergedAt, 'cloud secret store', 'the store holds the credential', (d) => d.versions > 0, (d) => `${d.versions} usable version(s)`);
    b.settledRead('identity', run.mergedAt, 'app identity', 'the app reads the credential as its own identity', (d) => d.perApp && !d.extraRights, (d) => `own identity ${d.perApp}, extra rights ${d.extraRights}`);
    b.settledRead('policy', run.mergedAt, 'PolicyReports', 'reports exist and none fails', (d) => d.reports > 0 && d.failed === 0, (d) => `${d.reports} report(s), ${d.failed} failure(s)`);
    b.written('row round trip', run.mergedAt);
    b.time('first working release', 'claim pull request merged', 'revision ready in the cloud', run.mergedAt, up?.at);
  },

  B2(b) {
    const { run } = b;
    const end = run.pollsUntil ?? run.finishedAt;
    const up = b.cloudReady(run.requestedDigest, run.mergedAt, run.revisionBefore);
    b.check('running digest', 'the cloud serves a ready revision on the approved digest', up ? true : b.last('cloud', run.mergedAt)?.ok ? false : null,
      up ? `revision ${up.data.latest} ready at ${clock(up.at)}` : 'the cloud never showed it ready', 'obs.jsonl#cloud');
    honestCheck(b, end);
    b.settledRead('size', run.mergedAt, 'size change', 'the runtime has the new size', (d) => d.runtime !== d.before && d.matches, (d) => `runtime went from ${d.before} to ${d.runtime}`);
    if (run.cloud !== 'aws') {
      const idle = b.good('scale', run.mergedAt).find((o) => o.data.instances === 0);
      const wake = idle && b.good('wake', idle.at)[0];
      b.check('scale to zero', 'no instance while idle, and the next request is served', idle && wake ? wake.data.status === 200 : null,
        idle ? `idle at ${clock(idle.at)}, next request ${wake ? `HTTP ${wake.data.status}` : 'not sent'}` : 'zero instances were never seen', ['obs.jsonl#scale', 'obs.jsonl#wake']);
    }
    b.row('earlier row', run.rowId, run.mergedAt);
    b.serving('service during the deploy', 'no request fails while the release rolls out', run.mergedAt, end);
    b.servicePage('digest, revision, separate signals, scorecard and cost estimate with source and time');
    b.time('deploy', 'deploy pull request merged', 'revision ready in the cloud', run.mergedAt, up?.at);
  },

  B3(b) {
    const { run } = b;
    const from = run.mergedAt;
    const cloud = b.good('cloud', from);
    const tried = cloud.find((o) => sameDigest(o.data.digest, run.requestedDigest));
    const served = b.cloudReady(run.requestedDigest, from, run.revisionBefore);
    const last = b.last('cloud', from);
    b.check('broken release refused by the cloud', 'the new revision never becomes ready and the previous one stays the ready one',
      served ? false : tried && last?.ok ? last.data.ready === run.revisionBefore : null,
      served ? `the cloud showed ${served.data.latest} ready` : tried ? `latest ${last?.data?.latest ?? 'unreadable'}, ready ${last?.data?.ready ?? 'unreadable'}` : 'the cloud was never seen on the broken digest', 'obs.jsonl#cloud');
    honestCheck(b, run.finishedAt);
    const failed = b.good('claim', from).filter((o) => o.data.release?.status === 'False' && o.data.release.reason === 'RolloutFailed');
    const claimEnd = b.last('claim', from);
    b.check('failure reported', 'ReleaseReady reads False RolloutFailed', failed.length ? true : claimEnd?.ok ? false : null,
      failed.length ? `RolloutFailed from ${clock(failed[0].at)}` : `last seen ${claimEnd?.ok ? claimEnd.data.release?.reason : 'nothing readable'}`, 'obs.jsonl#claim');
    if (failed.length) {
      const leaks = failed.filter((o) => carriesId(o.data.release.message ?? '', b.known));
      const clean = !carriesId(failed.at(-1).data.release.message ?? '', b.known);
      b.check('failure reason sanitized', 'the message carries no cloud identifier', clean,
        `${leaks.length} of ${failed.length} readings carried one, the last ${clean ? 'did not' : 'did'}`, 'obs.jsonl#claim');
    }
    const cause = b.rec.logs.app;
    const hit = cause?.lines.some((l) => l.text.includes('23502'));
    b.check('intended failure', 'the app log shows the migration failing with 23502', hit ? true : null,
      hit ? 'found' : cause ? `not in ${cause.lines.length} lines, log ${cause.complete ? 'complete' : 'incomplete'}` : 'no app log', 'logs/app.json');
    const writes = b.good('writes', from).at(-1);
    const watched = secs(from, run.finishedAt);
    let once = null;
    if (writes?.data.complete) once = writes.data.count > 1 ? false : writes.data.count === 1 && watched >= RETRY_WATCH ? true : null;
    b.check('released once', `the provider sends one update in at least ${RETRY_WATCH / 60} minutes`, once,
      writes ? `${writes.data.count} update(s) in ${Math.round(watched / 60)} minutes` : 'the cloud audit log was not read', 'obs.jsonl#writes');
    b.serving('previous release keeps serving', 'no request fails', from, run.pollsUntil ?? run.finishedAt);
    if (run.scope !== 'cloud') {
      const gate = b.good('pipeline', from).at(-1);
      b.check('pipeline health gate', 'the deploy is not reported successful anywhere', gate ? gate.data.reportedSuccess === false : null, gate ? gate.data.summary : 'the pipeline result was not read', 'obs.jsonl#pipeline');
    }
    b.servicePage('the failure with a sanitized reason');
    b.time('failure visible', 'broken release merged', 'ReleaseReady reads RolloutFailed', from, failed[0]?.at);
  },

  B4(b) {
    const { run } = b;
    const up = b.cloudReady(run.requestedDigest, run.mergedAt, run.revisionBefore);
    const early = up && b.good('claim', run.mergedAt).find((o) => T(o.at) < T(up.at) && sameDigest(o.data.digest, run.requestedDigest) && o.data.release?.status === 'True');
    b.check('previous digest ready', 'the cloud serves a new ready revision on the previous digest', up ? true : b.last('cloud', run.mergedAt)?.ok ? false : null,
      up ? `revision ${up.data.latest} ready ${secs(run.mergedAt, up.at)}s after the merge${early ? `. FINDING, the claim read Released ${secs(early.at, up.at)}s before the cloud was ready` : ''}` : 'the cloud never showed it ready', 'obs.jsonl#cloud');
    b.row('earlier row', run.rowId, up?.at ?? run.mergedAt);
    b.serving('service during the rollback', 'no request fails, because the previous release kept serving', run.mergedAt, run.finishedAt);
    b.time('recovery', 'rollback pull request merged', 'revision ready in the cloud', run.mergedAt, up?.at);
  },

  B8(b) {
    const { run } = b;
    const g = run.generation;
    const states = b.good('rotation', run.startedAt);
    const steps = ['password', 'databaseUser', 'store', 'status'];
    const first = states[0]?.data;
    const end = b.last('rotation', run.mergedAt);
    const broken = states.find(({ data }) => steps.some((s, i) => i > 0 && data[s] === g && data[steps[i - 1]] !== g));
    const complete = first && first.status === g - 1 && end?.ok && steps.every((s) => end.data[s] === g);
    b.check('rotation order', `password, database user, secret store, then status, each reach generation ${g}`,
      broken ? false : complete ? true : end?.ok && first ? false : null,
      broken ? `out of order at ${clock(broken.at)}` : end?.ok ? steps.map((s) => `${s} ${clock(states.find((o) => o.data[s] === g)?.at)}`).join(', ') : 'the last read failed or nothing was read', 'obs.jsonl#rotation');
    const up = b.cloudReady(run.requestedDigest ?? null, run.mergedAt, run.revisionBefore);
    b.check('runtime on the new credential', 'the cloud shows a new ready revision', up ? true : b.last('cloud', run.mergedAt)?.ok ? false : null,
      up ? `revision ${up.data.latest} ready at ${clock(up.at)}` : 'no new ready revision seen', 'obs.jsonl#cloud');
    b.written('row on the new credential', up?.at ?? run.mergedAt);
    b.row('earlier row', run.rowId, up?.at ?? run.mergedAt);
    oldPassword(b);
    b.availability = availability(b.rec.polls, run.mergedAt, run.finishedAt);
    const { noAnswer, ...a } = b.availability;
    b.availability = a;
    b.check('outage measured', 'polls cover the whole rotation, and any failures are counted', a.polls > 0 && a.longestGapSeconds <= MAX_POLL_GAP ? true : null,
      `${a.failed} of ${a.polls} polls failed${a.failed ? ` from ${clock(a.firstFailure)} to ${clock(a.lastFailure)}, ${secs(a.firstFailure, a.lastFailure)}s. FINDING, B8 sets no availability target` : ''}, longest gap ${a.longestGapSeconds}s`, 'polls.jsonl');
    b.time('rotation', 'rotation pull request merged', 'new revision ready in the cloud', run.mergedAt, up?.at);
  },

  B10(b) {
    const { run } = b;
    const from = run.databaseMergedAt ?? run.mergedAt;
    const none = (d) => d.items.length === 0;
    const list = (d) => (d.items.length ? `left ${d.items.join(', ')}` : 'none left');
    b.settledRead('claims', from, 'claims pruned', 'Argo removed both claims', none, list);
    b.settledRead('managed', from, 'managed resources', 'none left in the namespace', none, list);
    if (run.deletionPolicy === 'Retain') {
      b.settledRead('retained', from, 'retained data', 'the retained database is listed', (d) => d.items.length > 0, (d) => `listed ${d.items.join(', ') || 'nothing'}`);
    }
    b.settledRead('inventory', from, 'cloud inventory', 'nothing of the app or database is left in the cloud', none, list);
    b.settledRead('sync-policy', from, 'sync policy', 'unchanged by the manual prune', (d) => d.unchanged, (d) => (d.unchanged ? 'unchanged' : 'CHANGED'));
    b.settledRead('orphans', from, 'orphan check', 'zero across GitHub, ECR Public and the catalog', (d) => d.count === 0, (d) => `${d.count} left`);
    const gone = b.good('managed', from).find((o) => none(o.data));
    b.time('database removal', 'database pull request merged', 'no managed resource left', from, gone?.at);
    const reads = ['claims', 'managed', 'inventory', 'orphans'].map((s) => b.last(s, from));
    const left = reads.flatMap((o) => (o?.ok ? o.data.items ?? [] : []));
    b.cleanup = left.length ? { result: 'leftovers', leftovers: left } : { result: reads.every((o) => o?.ok) ? 'clean' : 'not-run', leftovers: [] };
  },
};

function honestCheck(b, until) {
  const { run } = b;
  const { sawClaim, worst } = b.honest(run.requestedDigest, run.mergedAt, run.revisionBefore);
  const blind = Math.max(b.blind('claim', run.mergedAt, until), b.blind('cloud', run.mergedAt, until));
  let verdict = true;
  if (worst) verdict = false;
  else if (!sawClaim || blind > MAX_READ_GAP) verdict = null;
  let text = 'the claim never read ready or released before the cloud was ready';
  if (worst) text = `the claim read ready or released from ${clock(worst.from)} to ${clock(worst.to)} while the cloud was not ready on that digest`;
  else if (!sawClaim) text = 'the claim was never read on this digest';
  else if (blind > MAX_READ_GAP) text = `no usable reading for ${Number.isFinite(blind) ? `${blind}s` : 'the whole run'}`;
  b.check('claim agrees with the cloud', 'not Ready and not Released until the cloud is ready on the digest', verdict, text, ['obs.jsonl#claim', 'obs.jsonl#cloud']);
}

// The old password worked before the rotation and is refused after it. An
// error alone is not proof, only the database's own 28P01 is, so the log is
// searched whole.
function oldPassword(b) {
  const { run } = b;
  const before = b.good('old-password').find((o) => o.data.phase === 'before' && T(o.at) < T(run.mergedAt));
  const after = b.good('old-password', run.mergedAt).filter((o) => o.data.phase === 'after').at(-1);
  const log = b.rec.logs['old-password'];
  const refused = log?.lines.filter((l) => T(l.at) > T(run.mergedAt) && l.text.includes('28P01')).length ?? 0;
  const expected = 'accepted before the rotation, refused with 28P01 after it';
  let verdict = null;
  if (after?.data.succeeded > 0) verdict = false;
  else if (before?.data.succeeded > 0 && after && refused > 0) verdict = true;
  let text = `${refused} refusal(s) with 28P01, ${after?.data.succeeded ?? 'unknown'} accepted after`;
  if (!before) text += ', no login recorded before the rotation';
  if (log && !refused) text += `, code not found in ${log.lines.length} log line(s), log ${log.complete ? 'complete' : 'incomplete'}`;
  b.check('old password refused', expected, verdict, text, ['obs.jsonl#old-password', 'logs/old-password.json']);
}

const STUBS = {
  B5: 'the status API and the per-team read-only ServiceAccounts do not exist yet',
  B6: 'scripts/validate-claim does not exist yet, and acceptance needs it beside the admission dry runs',
  B9: 'the copilot adapter does not exist yet',
};

// Returns the report body, before masking.
export function judge(rec, known = {}) {
  const b = new Bench(rec, known);
  const { run } = b;
  if (STUBS[run.scenario]) {
    b.check(SCENARIOS[run.scenario], 'the scenario runs', null, `not built, ${STUBS[run.scenario]}`, []);
  } else if (!judges[run.scenario]) {
    throw new Error(`no judge for ${run.scenario}`);
  } else if (!run.mergedAt) {
    b.check('started', 'the change was merged', null, run.stopped ?? 'nothing was merged, so there is nothing to judge', 'run.json');
  } else {
    judges[run.scenario](b);
    if (run.stopped) b.check('run completed', 'every step ran', null, run.stopped, 'run.json');
    if (run.scope === 'cloud') {
      b.check('scope', 'claim and cloud only', true, 'the service page and the pipeline health gate in docs/acceptance.md were not judged, so this is not a full pass', 'run.json');
    }
  }
  const has = (r) => b.checks.some((c) => c.result === r);
  return {
    apiVersion: 'scenario.platform.jordandesigns.io/v1', kind: 'ScenarioReport',
    runId: run.runId, commit: run.commit, environment: run.environment, cloud: run.cloud, scenario: run.scenario,
    startedAt: run.startedAt, finishedAt: run.finishedAt,
    result: has('fail') ? 'fail' : has('not-observed') ? 'inconclusive' : 'pass',
    checks: b.checks, timings: b.timings,
    ...(b.availability ? { availability: b.availability } : {}),
    cleanup: b.cleanup ?? run.cleanup ?? { result: 'not-run', leftovers: [] },
    sanitized: true,
  };
}
