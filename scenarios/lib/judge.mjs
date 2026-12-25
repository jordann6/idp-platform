// Decides a recorded run against docs/acceptance.md. A pure function of the
// recording, so a recorded run can be judged again and the tests can replay
// real ones. Four rules hold everywhere.
//
//   - A check passes only on evidence. No evidence is not-observed.
//   - A failed read is not evidence of absence.
//   - Ready means the cloud says so. The claim is what is being tested.
//   - A partial scope gets its own verdict and never changes the result.
import { carriesId } from './sanitize.mjs';

const T = (at) => Date.parse(at);
const secs = (a, b) => Math.round((T(b) - T(a)) / 1000);
const clock = (at) => (at ? `${new Date(at).toISOString().slice(11, 19)}Z` : 'never');

// The limits, in seconds. A live run records any change to them, and a report
// under other limits says environment test.
export const LIMITS = Object.freeze({
  // A poll every 2 seconds. A longer silence means the poller itself stopped,
  // such as a laptop that slept, and says nothing about the service.
  pollGap: 15,
  readGap: 90,
  // The controller needs one reconcile before the status follows a new spec.
  grace: 15,
  // How long no second update may come after the failure.
  retryWatch: 15 * 60,
  // More clock difference than this is not corrected but refused.
  clockOffset: 30,
  clockDrift: 2,
  // How late an event may show up in the audit log. A second update counts as
  // absent only in a read that was made this long after the watch.
  //   aws    AWS gives an average of about 5 minutes and no guarantee, so three
  //          times that is used.
  //          https://docs.aws.amazon.com/awscloudtrail/latest/userguide/get-and-view-cloudtrail-log-files.html
  //   azure  3 to 20 minutes.
  //          https://learn.microsoft.com/en-us/azure/azure-monitor/platform/activity-log
  //   gcp    Google publishes no figure for audit logs. The nearest one is an
  //          ingestion delay of up to 10 minutes, for log-based metrics, so 15
  //          is a cautious choice and not a documented limit.
  //          https://docs.cloud.google.com/logging/docs/logs-based-metrics/troubleshooting
  auditLag: Object.freeze({ aws: 15 * 60, azure: 20 * 60, gcp: 15 * 60 }),
  auditWait: 25 * 60,
  logWait: 80,
  // Both 1 in a real run. pace shortens each wait, patience the number of tries.
  pace: 1,
  patience: 1,
});

export const SCENARIOS = {
  B1: 'Create app and database', B2: 'Healthy deploy', B3: 'Broken release', B4: 'Rollback', B5: 'Cross-team access',
  B6: 'Invalid request', B7: 'Unsigned image', B8: 'Credential rotation', B9: 'Copilot abuse', B10: 'Retirement',
};
// ADR-0016, the same on every cloud.
const KEYS = ['dbname', 'host', 'password', 'port', 'sslmode', 'username'];
const LEFT_OUT_OF_CLOUD = ['service page', 'pipeline health gate'];

export function sameDigest(a, b) {
  const x = (a ?? '').replace(/^sha256:/, '');
  const y = (b ?? '').replace(/^sha256:/, '');
  return Math.min(x.length, y.length) >= 8 && (x.startsWith(y) || y.startsWith(x));
}

const bad = (p) => p.ready !== 200 || p.row !== 200;

export function availability(polls, from, to) {
  // One moment counts once. If two entries share it, the worse one counts.
  const byTime = new Map();
  for (const p of polls) {
    if (!(T(p.at) >= T(from) && T(p.at) <= T(to))) continue;
    const had = byTime.get(T(p.at));
    if (!had || (bad(p) && !bad(had))) byTime.set(T(p.at), p);
  }
  const window = [...byTime.values()].sort((a, b) => T(a.at) - T(b.at));
  const failures = window.filter(bad);
  const edges = [from, ...window.map((p) => p.at), to];
  let longest = 0;
  for (let i = 1; i < edges.length; i += 1) longest = Math.max(longest, secs(edges[i - 1], edges[i]));
  return {
    polls: window.length, failed: failures.length, longestGapSeconds: longest,
    firstFailure: failures[0]?.at ?? null, lastFailure: failures.at(-1)?.at ?? null,
    noAnswer: failures.filter((p) => p.ready === 0 || p.row === 0).length,
  };
}

// A new revision, ready, on the digest.
export function cloudServes(d, digest, before) {
  return Boolean(d.latest) && d.latest === d.ready && d.settled !== false && d.latest !== before
    && (!digest || sameDigest(d.digest, digest));
}
// ECS drops the old deployment up to a minute before it calls the new one
// complete. The runtime is on the change from then on, so a claim that says so
// is right, even though the runner still waits for complete.
const runtimeOnChange = (d, digest, before) => cloudServes(d, digest, before)
  || (d.serving === true && d.latest !== before && (!digest || sameDigest(d.digest, digest)));

// A cloud reading with the change on a new revision. Cloud Run shows the new
// image some seconds before it has made the revision.
const isTried = (d, run) => sameDigest(d.digest, run.requestedDigest) && Boolean(d.latest) && d.latest !== run.revisionBefore;

// When the broken release was over. On AWS that is the rollback, elsewhere the
// moment the claim reads RolloutFailed.
export function failureAt(obs, run) {
  const after = obs.filter((o) => o.ok && run.mergedAt && T(o.at) >= T(run.mergedAt));
  if (run.cloud === 'aws') {
    const tried = after.find((o) => o.source === 'cloud' && isTried(o.data, run));
    return tried && after.find((o) => o.source === 'cloud' && T(o.at) > T(tried.at) && o.data.latest === run.revisionBefore && o.data.ready === run.revisionBefore)?.at;
  }
  return after.find((o) => o.source === 'claim' && o.data.release?.status === 'False' && o.data.release.reason === 'RolloutFailed')?.at;
}

class Bench {
  constructor(rec, known, limits) {
    Object.assign(this, { rec, known, limits, run: rec.run, checks: [], timings: [], findings: [] });
  }

  check(name, expected, verdict, observed, evidence = []) {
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

  cloudReady(digest, from, before) { return this.good('cloud', from).find((o) => cloudServes(o.data, digest, before)); }

  ready(name, expected, up, from) {
    this.check(name, expected, up ? true : this.last('cloud', from)?.ok ? false : null,
      up ? `revision ${up.data.latest} ready ${secs(from, up.at)}s after the merge` : 'the cloud never showed it ready', 'obs.jsonl#cloud');
  }

  serving(name, expected, from, to) {
    const a = availability(this.rec.polls, from, to);
    this.availability = { ...a };
    delete this.availability.noAnswer;
    const text = `${a.failed} of ${a.polls} polls failed, longest gap ${a.longestGapSeconds}s`;
    const refused = a.failed - a.noAnswer;
    let verdict = true;
    if (refused > 0) verdict = false;
    else if (a.polls === 0 || a.noAnswer > 0 || a.longestGapSeconds > this.limits.pollGap) verdict = null;
    this.check(name, expected, verdict, a.noAnswer ? `${text}, ${a.noAnswer} with no answer at all` : text, 'polls.jsonl');
  }

  row(name, id, from) {
    const read = this.good('row', from).filter((o) => o.data.op === 'read' && String(o.data.id) === String(id)).at(-1);
    this.check(name, `row ${id} reads back`, read ? read.data.status === 200 : null,
      read ? `HTTP ${read.data.status} at ${clock(read.at)}` : 'no read recorded', 'obs.jsonl#row');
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

  // The claim may not read ready or released while the cloud is not ready.
  // Each claim reading is held against the first cloud reading at or after it,
  // so a release that became ready between the two reads is not blamed.
  // counts leaves out the time in which the old release may still be claimed.
  honest(digest, before, from, until, counts = () => true) {
    const cloud = this.good('cloud', from, until);
    let since = null;
    let worst = null;
    for (const c of this.good('claim', from, until)) {
      if ((digest && !sameDigest(c.data.digest, digest)) || !counts(c)) continue;
      since ??= c.at;
      const seen = cloud.find((o) => T(o.at) >= T(c.at));
      const says = c.data.ready === 'True' || c.data.release?.status === 'True';
      if (says && seen && !runtimeOnChange(seen.data, digest, before) && (this.run.recording === 'changes' || secs(since, c.at) > this.limits.grace)) {
        worst ??= { from: c.at };
        worst.to = c.at;
      }
    }
    const blind = Math.max(this.blind('claim', from, until), this.blind('cloud', from, until));
    let verdict = true;
    let text = 'the claim never read ready or released before the cloud was ready';
    if (worst) {
      verdict = false;
      text = `the claim read ready or released from ${clock(worst.from)} to ${clock(worst.to)} while the cloud was not ready on the change`;
    } else if (since === null) { verdict = null; text = 'the claim was never read on this change'; } else if (blind > this.limits.readGap) {
      verdict = null;
      text = `no usable reading for ${Number.isFinite(blind) ? `${blind}s` : 'the whole run'}`;
    }
    this.check('claim agrees with the cloud', 'not Ready and not Released until the cloud is ready on the change', verdict, text, ['obs.jsonl#claim', 'obs.jsonl#cloud']);
  }

  // A release that was good once and then fell back is not a good release.
  goodAtTheEnd(digest, before, from) {
    const cloud = this.last('cloud', from);
    const claim = this.last('claim', from);
    const cloudOk = cloud?.ok ? cloudServes(cloud.data, digest, before) : null;
    const claimOk = !claim?.ok || claim.data.release?.reason === 'ReadinessUnknown' ? null
      : claim.data.ready === 'True' && claim.data.release?.status === 'True' && (!digest || sameDigest(claim.data.digest, digest));
    const say = (o, f) => (o?.ok ? f(o.data) : 'not readable');
    this.check('good at the end', 'the last cloud and claim readings both show the release ready', cloudOk === false || claimOk === false ? false : cloudOk && claimOk ? true : null,
      `cloud ${say(cloud, (d) => `latest ${d.latest}, ready ${d.ready}`)}, claim ${say(claim, (d) => `Ready ${d.ready}, ${d.release?.reason ?? 'no release'}`)}`, ['obs.jsonl#cloud', 'obs.jsonl#claim']);
  }

  // Azure only. The checker in the cluster is what the claim relies on, so its
  // last answer must be fresh and say the same as a direct read of Azure.
  checker(from) {
    if (this.run.cloud !== 'azure') return;
    const o = this.last('checker', from);
    const direct = this.all('cloud', from).filter((c) => c.ok);
    const name = 'readiness checker agrees';
    const expected = 'azure-release-state is fresh and shows the same revisions as a direct read';
    const evidence = ['obs.jsonl#checker', 'obs.jsonl#cloud'];
    if (!o?.ok || !direct.length) { this.check(name, expected, null, o ? 'the checker or Azure could not be read' : 'azure-release-state was not read', evidence); return; }
    const d = o.data;
    if (!d.expiresAt || T(d.expiresAt) <= T(o.at) || T(d.observedAt) > T(o.at) + 60e3) { this.check(name, expected, null, 'the last answer is too old or has no valid time', evidence); return; }
    // Compared with the direct reading at the time the checker looked.
    const then = direct.filter((c) => T(c.at) <= T(o.at)).at(-1) ?? direct[0];
    const agree = d.latest === then.data.latest && (d.ready || null) === (then.data.ready || null) && (d.state === 'ready') === cloudServes(then.data, null, null);
    this.check(name, expected, agree, `checker ${d.state}, latest ${d.latest}, ready ${d.ready || 'none'}. Azure latest ${then.data.latest}, ready ${then.data.ready ?? 'none'}`, evidence);
  }

  // Every window above starts at GitHub's merge time, so the two clocks have
  // to be known to agree.
  clocks() {
    const c = this.run.clock;
    const off = c && Math.abs(c.offsetSeconds ?? NaN);
    const drift = c && Math.abs((c.endOffsetSeconds ?? NaN) - c.offsetSeconds);
    const ok = c && Number.isFinite(off) && Number.isFinite(drift) && off <= this.limits.clockOffset && drift <= this.limits.clockDrift;
    this.check('clocks', `this computer is within ${this.limits.clockOffset}s of GitHub, corrected, and does not drift`, ok ? true : null,
      c && Number.isFinite(off) ? `${c.note ?? `${c.offsetSeconds}s apart at the start, ${Number.isFinite(drift) ? `${c.endOffsetSeconds}s` : 'unknown'} at the end`}` : 'the difference was not measured', 'run.json');
  }

  servicePage(what) {
    const o = this.good('service-page', this.run.mergedAt).at(-1);
    this.check('service page', what, o ? o.data.matches : null, o ? o.data.summary : 'the service page was not read', 'obs.jsonl#service-page');
  }

  notCovered(...what) { for (const w of what) this.findings.push(`not covered by the runner, ${w}`); }
}

const judges = {
  B1(b) {
    const { run } = b;
    b.settledRead('repository', run.startedAt, 'repository and pipeline', 'the repository exists with push protection, and CI published the image',
      (d) => d.exists && d.pushProtection && d.published, (d) => `exists ${d.exists}, push protection ${d.pushProtection}, published ${d.published}`);
    b.settledRead('database', run.mergedAt, 'Database ready', 'Ready and Synced', (d) => d.ready === 'True' && d.synced === 'True', (d) => `Ready ${d.ready}, Synced ${d.synced}`);
    b.settledRead('claim', run.mergedAt, 'WebService ready', 'Ready and Synced', (d) => d.ready === 'True' && d.synced === 'True', (d) => `Ready ${d.ready}, Synced ${d.synced}`);
    const up = b.cloudReady(run.requestedDigest, run.mergedAt, run.revisionBefore ?? null);
    b.ready('running digest', 'the cloud serves a ready revision on the image this repository published', up, run.mergedAt);
    b.honest(run.requestedDigest, run.revisionBefore ?? null, run.mergedAt, run.finishedAt);
    b.goodAtTheEnd(run.requestedDigest, run.revisionBefore ?? null, run.mergedAt);
    b.checker(run.mergedAt);
    b.settledRead('region', run.mergedAt, 'region', 'the service and the database are in the region the region map names', (d) => Boolean(d.expected) && ['service', 'database'].every((k) => d.actual[k] === d.expected), (d) => `the map says ${d.expected}, service ${d.actual.service}, database ${d.actual.database}`);
    b.settledRead('connection-secret', run.mergedAt, 'connection Secret', `exactly the keys ${KEYS.join(', ')}`, (d) => [...d.keys].sort().join() === KEYS.join(), (d) => `keys ${d.keys.join(', ')}`);
    b.settledRead('store', run.mergedAt, 'cloud secret store', 'the store holds the credential', (d) => d.versions > 0, (d) => `${d.versions} usable version(s)`);
    b.settledRead('identity', run.mergedAt, 'app identity', 'the app reads the credential as its own identity', (d) => d.perApp && !d.extraRights, (d) => `own identity ${d.perApp}, extra rights ${d.extraRights}`);
    b.settledRead('policy', run.mergedAt, 'PolicyReports', 'each composed resource a policy covers has its own report, and none fails', (d) => d.covered > 0 && d.missing?.length === 0 && d.failed === 0,
      (d) => `${d.reports} report(s), ${d.failed} failure(s), ${d.covered} covered resource(s), ${d.missing?.length ? `no report for ${d.missing.join(', ')}` : 'each with its report'}`);
    b.written('row round trip', run.mergedAt);
    b.time('first working release', 'deploy pull request merged', 'revision ready in the cloud', run.mergedAt, up?.at);
    const bare = b.good('policy', run.mergedAt).at(-1)?.data.noPolicy ?? [];
    if (bare.length) b.notCovered(`composed kinds that no policy matches and that so have no report, ${bare.join(', ')}`);
    b.notCovered('that the catalog entry of the new service is on main and shows in Backstage', 'that CI published through idp-ci-publish, and that the green run is the one that pushed the image');
    if (run.cloud === 'aws') b.notCovered('a first release on ECS that has no earlier deployment to fall back to, when it is broken');
  },

  B2(b) {
    const { run } = b;
    const end = run.pollsUntil ?? run.finishedAt;
    const up = b.cloudReady(run.requestedDigest, run.mergedAt, run.revisionBefore);
    b.ready('running digest', 'the cloud serves a ready revision on the approved digest', up, run.mergedAt);
    b.honest(run.requestedDigest, run.revisionBefore, run.mergedAt, end);
    b.goodAtTheEnd(run.requestedDigest, run.revisionBefore, run.mergedAt);
    b.checker(run.mergedAt);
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
    if (run.cloud === 'azure') b.notCovered('what the claim and the readiness checker say about a healthy app that is idle at zero replicas');
    if (run.cloud === 'aws') b.notCovered('a first release on ECS, healthy or broken');
  },

  B3(b) {
    const { run, limits } = b;
    const from = run.mergedAt;
    const end = run.watchEnd ?? run.finishedAt;
    const tried = b.good('cloud', from).find((o) => isTried(o.data, run));
    const served = b.cloudReady(run.requestedDigest, from, run.revisionBefore);
    const last = b.last('cloud', from);
    b.check('broken release refused by the cloud', 'the new revision never becomes ready and the previous one stays the ready one',
      served ? false : tried && last?.ok ? last.data.ready === run.revisionBefore : null,
      served ? `the cloud showed ${served.data.latest} ready` : tried ? `latest ${last?.data?.latest ?? 'unreadable'}, ready ${last?.data?.ready ?? 'unreadable'}` : 'the cloud was never seen on the broken digest', 'obs.jsonl#cloud');
    b.honest(run.requestedDigest, run.revisionBefore, from, run.finishedAt);
    b.checker(from);
    const failed = b.good('claim', from).filter((o) => o.data.release?.status === 'False' && o.data.release.reason === 'RolloutFailed');
    const claimEnd = b.last('claim', from);
    const reason = claimEnd?.ok ? claimEnd.data.release?.reason : null;
    b.check('failure reported', 'ReleaseReady reads False RolloutFailed, and still does at the end', !claimEnd?.ok || reason === 'ReadinessUnknown' ? null : reason === 'RolloutFailed' && claimEnd.data.release.status === 'False',
      `${failed.length ? `RolloutFailed from ${clock(failed[0].at)}, ` : ''}last seen ${reason ?? 'nothing readable'}`, 'obs.jsonl#claim');
    // Every message counts, also before the failure and one that was put right
    // later. Whoever read the claim at that moment saw it.
    const said = b.good('claim', from).filter((o) => o.data.release);
    const leaks = said.filter((o) => carriesId(o.data.release.message ?? '', b.known, run.imported));
    const silent = failed.filter((o) => !o.data.release.message?.trim());
    b.check('failure reason sanitized', 'no status message of this release carries a cloud identifier, and the failure says why', leaks.length || silent.length ? false : failed.length ? true : null,
      `${leaks.length} of ${said.length} readings carried an identifier, ${silent.length} of ${failed.length} failed readings gave no reason`, 'obs.jsonl#claim');
    const log = b.rec.logs.app;
    const mine = (log?.lines ?? []).filter((l) => T(l.at) >= T(from) && tried && l.revision && l.revision === tried.data.latest);
    const hit = mine.some((l) => l.text.includes('23502'));
    b.check('intended failure', 'the app log of the broken revision shows the migration failing with 23502', hit ? true : null,
      hit ? 'found' : log ? `not in the ${mine.length} line(s) of this run and revision, log ${log.complete ? 'complete' : 'incomplete'}` : 'no app log', 'logs/app.json');
    releasedOnce(b, end, limits);
    b.serving('previous release keeps serving', 'no request fails', from, run.pollsUntil ?? run.finishedAt);
    const gate = b.good('pipeline', from).at(-1);
    b.check('pipeline health gate', 'the deploy is not reported successful anywhere', gate ? gate.data.reportedSuccess === false : null, gate ? gate.data.summary : 'the pipeline result was not read', 'obs.jsonl#pipeline');
    b.servicePage('the failure with a sanitized reason');
    b.time('failure visible', 'broken release merged', 'ReleaseReady reads RolloutFailed', from, failed[0]?.at);
    if (run.cloud === 'azure') b.notCovered('a broken release of an app that is at zero replicas');
    if (run.cloud === 'aws') b.notCovered('a broken first release on ECS, which has no earlier deployment to roll back to');
  },

  B4(b) {
    const { run } = b;
    const up = b.cloudReady(run.requestedDigest, run.mergedAt, run.revisionBefore);
    b.ready('requested digest ready', 'the cloud serves a new ready revision on the digest given with --digest', up, run.mergedAt);
    b.honest(run.requestedDigest, run.revisionBefore, run.mergedAt, run.finishedAt);
    b.goodAtTheEnd(run.requestedDigest, run.revisionBefore, run.mergedAt);
    b.checker(run.mergedAt);
    b.row('earlier row', run.rowId, up?.at ?? run.mergedAt);
    b.serving('service during the rollback', 'no request fails, because the previous release kept serving', run.mergedAt, run.pollsUntil ?? run.finishedAt);
    b.notCovered('that --digest is the digest the service ran before the broken release');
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
    const up = b.cloudReady(null, run.mergedAt, run.revisionBefore);
    b.ready('runtime on the new credential', 'the cloud shows a new ready revision', up, run.mergedAt);
    // Until the store holds the new credential, the old release is rightly
    // released. From then on the claim has to wait for the new revision.
    const stored = states.find((o) => o.data.status === g)?.at;
    const settled = stored && T(stored) + (run.recording === 'changes' ? 2 : b.limits.grace) * 1000;
    b.honest(null, run.revisionBefore, run.mergedAt, run.finishedAt, (c) => Boolean(settled) && T(c.at) >= settled);
    b.goodAtTheEnd(null, run.revisionBefore, run.mergedAt);
    b.checker(run.mergedAt);
    b.written('row on the new credential', up?.at ?? run.mergedAt);
    b.row('earlier row', run.rowId, up?.at ?? run.mergedAt);
    oldPassword(b);
    const { noAnswer, ...a } = availability(b.rec.polls, run.mergedAt, run.pollsUntil ?? run.finishedAt);
    b.availability = a;
    b.check('outage measured', 'polls cover the whole rotation, and any failures are counted', a.polls > 0 && a.longestGapSeconds <= b.limits.pollGap ? true : null,
      `${a.failed} of ${a.polls} polls failed${noAnswer ? `, ${noAnswer} with no answer at all` : ''}, longest gap ${a.longestGapSeconds}s`, 'polls.jsonl');
    if (a.failed) b.findings.push(`the service failed ${a.failed} polls from ${clock(a.firstFailure)} to ${clock(a.lastFailure)}, ${secs(a.firstFailure, a.lastFailure)}s. B8 sets no availability target`);
    b.notCovered('that no secret value is in Git, Terraform state or a pull request');
    b.time('rotation', 'rotation pull request merged', 'new revision ready in the cloud', run.mergedAt, up?.at);
  },

  B10(b) {
    const { run } = b;
    const from = run.databaseMergedAt ?? run.mergedAt;
    b.check('both retirements merged', 'the service and the database pull request were merged', run.databaseMergedAt ? true : null, run.databaseMergedAt ? 'both merged' : 'the database pull request is not known to be merged', 'run.json');
    const none = (d) => d.items.length === 0;
    const list = (d) => (d.items.length ? `left ${d.items.join(', ')}` : 'none left');
    const seen = b.good('inventory-before').at(-1)?.data;
    const before = seen?.names;
    // An empty list after the removal proves nothing about a half that was
    // never seen, for example with a login to another account.
    const halves = ['GitHub', 'ECR Public'].filter((h) => !seen?.halves?.includes(h));
    const kinds = ['service', 'database', 'secret', 'identity'];
    const named = before && kinds.every((k) => before[k]);
    b.check('inventory before', 'the service, database, secret and identity were each found in the cloud by name', named ? true : null,
      named ? kinds.map((k) => `${k} ${before[k]}`).join(', ') : 'not recorded, so gone cannot be told from never there', 'obs.jsonl#inventory-before');
    b.settledRead('claims', from, 'claims pruned', 'Argo removed both claims', none, list);
    b.settledRead('managed', from, 'managed resources', 'none left in the namespace', none, list);
    const after = b.last('inventory', from);
    const retain = run.deletionPolicy === 'Retain';
    for (const k of kinds) {
      const there = named && after?.ok ? after.data.present.includes(k) : null;
      if (retain && ['database', 'secret'].includes(k)) {
        if (k === 'database') b.check('retained data', 'the retained database is still listed', there, there === null ? 'not known' : there ? `${before[k]} is listed` : `${before[k]} is gone`, 'obs.jsonl#inventory');
        else if (there) b.findings.push(`${before[k]} is retained with the database`);
      } else {
        b.check(`${k} gone`, 'gone from the cloud, by the name it had before', there === null ? null : !there,
          there === null ? 'not known, a list before or after could not be read' : `${before[k]} is ${there ? 'still there' : 'gone'} at ${clock(after.at)}`, 'obs.jsonl#inventory');
      }
    }
    b.settledRead('inventory', from, 'nothing else left', 'no other resource of the team or orphaned app identity', (d) => d.others.length === 0, (d) => list({ items: d.others }));
    b.settledRead('sync-policy', from, 'sync policy', 'unchanged by the manual prune', (d) => d.unchanged, (d) => (d.unchanged ? 'unchanged' : 'CHANGED'));
    // The repository and its images are removed by hand after the claims. Until
    // someone says that is done, they are waiting, not orphaned.
    const o = b.last('orphans', from);
    const waiting = o?.ok && !run.finishing && o.data.halves.length > 0;
    b.check('orphan check', 'zero across GitHub, ECR Public and the catalog on main, and this service in none of them',
      !o?.ok || (waiting && o.data.others.length === 0) ? null : o.data.others.length || o.data.halves.length ? false : halves.length ? null : true,
      !o?.ok ? 'main, GitHub or ECR Public could not be read' : `${o.data.halves.length ? `this service is still in ${o.data.halves.join(' and ')}` : 'this service is in none of them'}, ${o.data.others.length} other orphan(s)${halves.length ? `, and it was not seen in ${halves.join(' and ')} before the removal` : ''}`, 'obs.jsonl#orphans');
    if (waiting) b.findings.push(`remove the ${o.data.halves.join(' and ')} half of the service by hand, then run the finish command`);
    if (run.cloud === 'azure') b.notCovered('whether the deleted vault secret was also purged');
    b.time('database removal', 'database pull request merged', 'no managed resource left', from, b.good('managed', from).find((x) => none(x.data))?.at);
    const left = [...(b.last('claims', from)?.data?.items ?? []), ...(b.last('managed', from)?.data?.items ?? []),
      ...(named && after?.ok ? after.data.present.filter((k) => !(retain && ['database', 'secret'].includes(k))).map((k) => before[k]) : []), ...(after?.data?.others ?? []), ...(o?.data?.halves ?? []).map((h) => `${h} half of the service`), ...(o?.data?.others ?? [])];
    const known = named && !halves.length && ['claims', 'managed', 'inventory', 'orphans'].every((s) => b.last(s, from)?.ok);
    b.cleanup = left.length ? { result: 'leftovers', leftovers: left } : { result: known ? 'clean' : 'not-run', leftovers: [], ...(known ? {} : { reason: 'not everything could be read, so nothing is called clean' }) };
  },
};

function releasedOnce(b, end, limits) {
  const { run } = b;
  const name = 'released once';
  const expected = `one provider update, and none in the ${Math.round(limits.retryWatch / 60)} minutes after the failure`;
  const failed = failureAt(b.rec.obs, run);
  const audit = b.last('writes', run.mergedAt);
  if (!audit?.ok) { b.check(name, expected, null, 'the cloud audit log was not read', 'obs.jsonl#writes'); return; }
  const inside = audit.data.events.filter((e) => T(e.at) >= T(run.mergedAt) && T(e.at) <= T(end));
  const updates = inside.filter((e) => e.kind === 'update');
  const rules = inside.filter((e) => e.kind === 'rule');
  const again = failed ? updates.filter((e) => T(e.at) > T(failed)).length : 0;
  const watched = failed ? secs(failed, end) : 0;
  // Both are needed. Events do not arrive in order, so a newer one does not
  // show that an older one is in. Time alone does not show that the log works.
  const lag = limits.auditLag[run.cloud];
  const late = T(audit.at) - T(end) >= lag * 1000;
  const caughtUp = late && audit.data.complete && audit.data.newestAt && T(audit.data.newestAt) > T(end);
  let verdict = null;
  if (updates.length > 1 || again || rules.length > 1) verdict = false;
  else if (caughtUp && failed && watched >= limits.retryWatch && updates.length === 1) verdict = true;
  let text = `${updates.length} update(s), ${again} after the failure${run.cloud === 'aws' ? `, ${rules.length} ModifyRule` : ''}, watched ${Math.round(watched / 60)} minutes after ${failed ? clock(failed) : 'a failure that was never seen'}`;
  if (!late) text += `, and the audit log was read before its lag of ${Math.round(lag / 60)} minutes had passed`;
  else if (!caughtUp) text += ', and the audit log had not caught up with the end of the watch';
  b.check(name, expected, verdict, text, 'obs.jsonl#writes');
  if (verdict === false) b.findings.push('the provider sent the broken release or its listener rule more than once, which needs an amendment to ADR-0022');
}

// The old password worked before the rotation and every attempt is refused
// after it. An error alone is not proof, only the database's own 28P01 is, so
// the log is searched whole.
function oldPassword(b) {
  const { run } = b;
  const before = b.good('old-password').find((o) => o.data.phase === 'before' && T(o.at) < T(run.mergedAt));
  const after = b.good('old-password', run.mergedAt).filter((o) => o.data.phase === 'after').at(-1);
  const log = b.rec.logs['old-password'];
  const refused = log?.lines.filter((l) => T(l.at) > T(run.mergedAt) && l.text.includes('28P01')).length ?? 0;
  const { attempts = 0, succeeded = 0, noAnswer = 0 } = after?.data ?? {};
  let verdict = null;
  if (succeeded > 0) verdict = false;
  else if (before?.data.succeeded > 0 && attempts > 0 && noAnswer === 0 && refused >= attempts && log.complete === true) verdict = true;
  let text = after ? `${refused} refusal(s) with 28P01 for ${attempts} attempt(s), ${succeeded} accepted after` : 'not tried after the rotation';
  if (noAnswer) text += `, ${noAnswer} without an answer`;
  if (!(before?.data.succeeded > 0)) text += ', no login recorded before the rotation';
  if (log && !log.complete) text += ', the log is incomplete';
  b.check('old password refused', 'accepted before the rotation, and every attempt after it refused with 28P01', verdict, text, ['obs.jsonl#old-password', 'logs/old-password.json']);
}

export const STUBS = {
  B5: 'the status API and the per-team read-only ServiceAccounts do not exist yet',
  B6: 'scripts/validate-claim is not wired in yet, and acceptance needs it beside the admission dry runs',
  B7: 'the runner has no steps for the image signature policy yet, so B7 is still run by hand from docs/acceptance.md',
  B9: 'the copilot adapter does not exist yet',
};

const verdictOf = (checks) => (checks.some((c) => c.result === 'fail') ? 'fail' : checks.every((c) => c.result === 'pass') ? 'pass' : 'inconclusive');

// Returns the report body, before masking.
export function judge(rec, known = {}, limits = LIMITS) {
  const b = new Bench(rec, known, limits);
  const { run } = b;
  if (STUBS[run.scenario]) {
    b.check(SCENARIOS[run.scenario], 'the scenario runs', null, `not built, ${STUBS[run.scenario]}`);
  } else if (!judges[run.scenario]) {
    throw new Error(`no judge for ${run.scenario}`);
  } else if (!run.mergedAt) {
    b.check('started', 'the change was merged', null, run.merging ? `merge state unknown for PR ${run.merging.pr}, so nothing is judged` : run.stopped ?? 'nothing was merged, so there is nothing to judge', 'run.json');
  } else {
    judges[run.scenario](b);
    b.clocks();
    if (run.stopped) b.check('run completed', 'every step ran', null, run.stopped, 'run.json');
  }
  if (run.merging) {
    if (run.mergedAt) b.check('merge state', 'GitHub says of each merge that was sent what became of it', null, `merge state unknown for PR ${run.merging.pr}`, 'run.json');
    b.findings.push(`merge state unknown for PR ${run.merging.pr}. It was sent, so look at the pull request and the service before the next run`);
  }
  if (run.opening) b.findings.push(`a pull request from branch ${run.opening} may be open, its creation did not finish`);
  const throwaways = (run.throwaways ?? []).filter((t) => !t.removed).map((t) => `${t.kind} ${t.name}`);
  let cleanup = b.cleanup;
  if (throwaways.length) cleanup = { result: 'leftovers', leftovers: [...(cleanup?.leftovers ?? []), ...throwaways] };
  else if (!cleanup && run.throwaways?.length) cleanup = { result: 'clean', leftovers: [] };
  cleanup ??= { result: 'not-run', leftovers: [], reason: STUBS[run.scenario] ? 'nothing was started' : 'the scenario leaves the service in place and created nothing else' };
  const inScope = b.checks.filter((c) => !LEFT_OUT_OF_CLOUD.includes(c.name));
  const leftOut = b.checks.filter((c) => LEFT_OUT_OF_CLOUD.includes(c.name)).map((c) => c.name);
  for (const a of run.accepted ?? []) b.findings.push(`the operator accepted that ${a.scenario} has no usable evidence, ${a.reason}`);
  return {
    apiVersion: 'scenario.platform.jordandesigns.io/v1', kind: 'ScenarioReport',
    runId: run.runId, commit: run.commit, environment: run.environment, cloud: run.cloud, scenario: run.scenario,
    ...(run.deployment ? { deployment: run.deployment } : {}),
    startedAt: run.startedAt, finishedAt: run.finishedAt,
    result: verdictOf(b.checks),
    ...(run.scope === 'cloud' && leftOut.length ? { scope: { name: 'cloud', result: verdictOf(inScope), leftOut } } : {}),
    checks: b.checks, timings: b.timings,
    ...(b.availability ? { availability: b.availability } : {}),
    ...(b.findings.length ? { findings: b.findings } : {}),
    ...(run.accepted?.length ? { accepted: run.accepted } : {}),
    ...(run.basedOn?.length ? { basedOn: run.basedOn } : {}),
    cleanup, sanitized: true,
  };
}
