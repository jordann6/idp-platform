// The command line. run.mjs calls main with no second argument. Only the tests
// pass one, to shorten the waits, and then every report says environment test.
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { clock, now, Recording } from './record.mjs';
import { judge, LIMITS, SCENARIOS } from './judge.mjs';
import { headline, write } from './report.mjs';
import { mask } from './sanitize.mjs';
import { flagName, FLAGS, read, Stop } from './exec.mjs';
import { clockOffset, mainFile, readPr, ROOT } from './github.mjs';
import { databaseOf } from './change.mjs';
import * as cluster from './cluster.mjs';
import { CLOUDS, flagsFor, lastLook, needsOf, runSteps, STEPS, waitGone } from './steps.mjs';

const usage = `usage: node scenarios/run.mjs <${Object.keys(SCENARIOS).join('|')}> --cloud <aws|azure|gcp> [options]
       node scenarios/run.mjs judge <recording>    judge a recording again
       node scenarios/run.mjs finish <recording>   B10 only, look again after the repository and images were removed by hand

  --live            run it. Without this the plan is printed and nothing changes
  --open-pr         may open the pull request
  --merge           may merge the pull request and ask Argo to look now
  --apply           may start the throwaway proof, write a row, ask for short tokens (B5), and block and
                    restart the admission controller (B7)
  --delete          may retire claims and remove this run's own throwaway
  --pr <n[,n]>      use pull requests that are already open. B9 only looks at it
  --digest <sha256> the image digest to deploy (B2, B3, B4)
  --size <size>     the new size (B2)
  --row <id>        the row that must survive, default 1
  --scope cloud     also say what the claim and the cloud alone would give. The result does not change
  --accept <B2,..>  scenarios whose missing evidence B10 may ignore. The report names them
  --database <name> the Database. Needed for B1, else read from the claim on main
  --out <dir>       default ~/.idp-scenarios, outside the repository`;

const options = {
  cloud: { type: 'string' }, live: { type: 'boolean' }, 'open-pr': { type: 'boolean' }, merge: { type: 'boolean' }, apply: { type: 'boolean' }, delete: { type: 'boolean' },
  pr: { type: 'string' }, digest: { type: 'string' }, size: { type: 'string' }, row: { type: 'string', default: '1' }, scope: { type: 'string', default: 'full' },
  accept: { type: 'string', default: '' }, database: { type: 'string' }, out: { type: 'string', default: join(homedir(), '.idp-scenarios') }, help: { type: 'boolean' },
};

function fail(message) { console.error(message); process.exit(2); }

// B10 reads ECR Public, which is in AWS whatever cloud is under test. Another
// account would show no repository there and look clean.
async function identifiers(cloud, scenario) {
  const known = {};
  for (const c of new Set([cloud, ...(scenario === 'B10' ? ['aws'] : [])])) {
    const r = await CLOUDS[c].ids();
    if (!r.ok) { console.error(mask(r.error)); throw new Stop(`the ${c} account could not be read or is not the one Terraform names`); }
    Object.assign(known, r.data);
  }
  return known;
}

// A run that lost track of a merge, or stopped after the last one. Reads what
// became of it, and lets finish go on only when both retirements are merged and Argo has pruned the claims.
// Nothing is changed here, and the recording keeps what was learned.
async function resolveMerge(rec, target) {
  const { run } = rec;
  if (run.merging) {
    const { pr, head, as } = run.merging;
    const r = await readPr(pr);
    if (!r.ok) fail(`not started, PR ${pr} cannot be read`);
    if (r.data.state !== 'MERGED' || !r.data.mergeCommit?.oid) fail(`not started, PR ${pr} is ${r.data.state}. Merge it by hand and run finish again`);
    if (r.data.headRefOid !== head) fail(`not started, PR ${pr} was merged at another commit than the one that was checked`);
    Object.assign(run, { [as]: r.data.mergedAt, commit: r.data.mergeCommit.oid });
    delete run.merging;
    if (as === 'databaseMergedAt') run.needsPrune = true;
    else run.stopped = 'the service retirement was merged and the database retirement was never started, so the database has to be retired by hand';
    rec.save();
  }
  if (!run.needsPrune) return;
  const claims = await cluster.names(target.team, 'webservice,database');
  if (!claims.ok) fail('not started, the claims cannot be read');
  if (claims.data.items.length) fail(`not started, both retirements are merged but Argo has not pruned the claims. When the application reads OutOfSync, run one sync by hand and then finish again\n\n  ${cluster.pruneByHand(target)}`);
  delete run.needsPrune;
  run.prunedByHand = true;
  delete run.stopped;
}

const seconds = (o) => (o ? { offsetSeconds: o.offsetMs / 1000, uncertainSeconds: o.uncertainMs / 1000 } : null);

// Everything a step gets. Nothing in it can be set from the environment.
function context(rec, v, given, cloud, target, limits) {
  const stopper = new AbortController();
  const stop = () => new Stop('stopped by the operator');
  const ctx = {
    live: true, allow: Object.fromEntries(FLAGS.map((f) => [f, given[f] === true])), rec, target, cloud, limits, digest: v.digest, size: v.size, rowId: Number(v.row),
    accept: v.accept.split(',').filter(Boolean), reports: join(v.out, 'reports'), loops: [], throwaway: `idp-throwaway-b8-${rec.run.runId.slice(-4)}`,
    get aborted() { return stopper.signal.aborted; },
    say: (s) => console.log(mask(`${now().slice(11, 19)}Z ${s}`, rec.run.known)),
    async pause(s) {
      if (stopper.signal.aborted) throw stop();
      try { await wait(s * 1000 * limits.pace, undefined, { signal: stopper.signal }); } catch { throw stop(); }
    },
    // Written to disk before the create, so a run that is killed in between
    // still says what it may have left.
    plan(kind, name) {
      const entry = { kind, name, removed: false };
      (rec.run.throwaways ??= []).push(entry);
      rec.save();
      return { get arn() { return entry.arn; }, set(x) { Object.assign(entry, x); rec.save(); } };
    },
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (ctx.aborted) return;
      stopper.abort();
      ctx.say(`${signal}, stopping. A change that was already sent is waited for. No further change is started, only this run's own throwaway may be removed`);
    });
  }
  return ctx;
}

async function finishRun(ctx, limits) {
  const { rec } = ctx;
  const end = await clockOffset();
  if (rec.run.clock) rec.run.clock.endOffsetSeconds = end ? end.offsetMs / 1000 : null;
  rec.run.finishedAt = now();
  rec.save();
  return publish(rec, ctx.reports, limits, ctx.say);
}

function publish(rec, dir, limits, say) {
  const report = judge(rec, rec.run.known, limits);
  say(`${report.scenario} on ${report.cloud} is ${headline(report)}`);
  try { say(`report ${basename(write(report, dir, rec.run.known))}`); } catch (e) { say(e.message); return 1; }
  return report.result === 'pass' ? 0 : 1;
}

export async function main(argv, { limits: changed } = {}) {
  const limits = { ...LIMITS, ...changed };
  let parsed;
  try { parsed = parseArgs({ args: argv, options, allowPositionals: true }); } catch (e) { fail(`${e.message}\n\n${usage}`); }
  const { values: v, positionals: [scenario, path, ...rest] } = parsed;
  if (v.help) { console.log(usage); return 0; }

  if (scenario === 'judge' || scenario === 'finish') {
    if (!path || rest.length) fail(usage);
    const rec = Recording.load(isAbsolute(path) ? path : join(v.out, 'recordings', path));
    if (scenario === 'judge') return publish(rec, join(v.out, 'reports'), limits, (s) => console.log(mask(s, rec.run.known)));
    const { run } = rec;
    const through = run.databaseMergedAt && (!run.stopped || run.finishStopped);
    if (run.scenario !== 'B10' || !(run.databaseMergedAt || run.merging)) fail('finish is for a B10 run that merged both retirements, or that lost track of a merge');
    // Stopped or killed somewhere after the database merge, so the prune may be missing.
    if (run.databaseMergedAt && !through) run.needsPrune = true;
    const who = await cluster.githubLogin();
    if (!who.ok) fail(`not started, ${who.error}`);
    if (!run.githubLogin) fail('not started, this recording does not say which GitHub login saw the repository, so it cannot be judged');
    if (who.data !== run.githubLogin) fail('not started, gh is not logged in as it was before the removal');
    try { run.known = { ...run.known, ...await identifiers(run.cloud, 'B10') }; } catch (e) { fail(`not started, ${e.message}`); }
    const target = { ...await cluster.target(rec.run.cloud), database: rec.run.database };
    await resolveMerge(rec, target);
    if (run.finishStopped) { delete run.stopped; delete run.finishStopped; }
    const offset = await clockOffset();
    clock.offsetMs = offset?.offsetMs ?? 0;
    rec.run.clock = seconds(offset);
    rec.run.finishing = (rec.run.finishing ?? 0) + 1;
    rec.run.runId = `${rec.run.runId.replace(/-finish-\d+$/, '')}-finish-${rec.run.finishing}`;
    const ctx = context(rec, v, {}, CLOUDS[rec.run.cloud], target, limits);
    // With only the service retired there is nothing to look at yet.
    if (run.databaseMergedAt) {
      try { if (run.prunedByHand) await waitGone(ctx); await lastLook(ctx); } catch (e) { Object.assign(run, { stopped: e instanceof Stop ? e.message : 'an unexpected error', finishStopped: true }); }
    }
    return finishRun(ctx, limits);
  }

  if (!STEPS[scenario]) fail(`${scenario ? `unknown scenario ${scenario}` : 'name a scenario'}\n\n${usage}`);
  if (path || rest.length) fail(`unexpected argument ${path}\n\n${usage}`);
  if (!Object.hasOwn(CLOUDS, v.cloud ?? '')) fail(`name the cloud with --cloud aws, azure or gcp\n\n${usage}`);
  if (!['full', 'cloud'].includes(v.scope)) fail('--scope is full or cloud');
  if (!/^\d+$/.test(v.row)) fail('--row takes a number');
  const prs = (v.pr ?? '').split(',').filter(Boolean).map(Number);
  if (prs.some((n) => !Number.isInteger(n) || n < 1)) fail('--pr takes pull request numbers');
  const steps = STEPS[scenario];
  const flags = flagsFor(scenario, prs);

  if (!v.live) {
    console.log(`PLAN ${scenario} ${SCENARIOS[scenario]} on ${v.cloud}. Nothing is changed.\n`);
    steps.forEach((s, i) => {
      const skip = needsOf(s).includes('openPr') && prs.length > 0 && scenario !== 'B1';
      console.log(`${String(i + 1).padStart(2)}. [${needsOf(s).map(flagName).join(' ') || 'read only'}] ${skip ? 'Skipped, --pr is given. ' : ''}${s.text}`);
    });
    console.log(`\nTo run it: node scenarios/run.mjs ${scenario} --cloud ${v.cloud} --live${flags.map((f) => ` ${flagName(f)}`).join('')}${scenario === 'B9' ? ' --pr <n>' : ''}`);
    console.log('Final teardown is not part of any scenario.');
    return 0;
  }

  const given = { openPr: v['open-pr'], merge: v.merge, apply: v.apply, delete: v.delete };
  const missing = flags.filter((f) => given[f] !== true);
  if (missing.length) fail(`${scenario} also needs ${missing.map(flagName).join(' and ')}, nothing was started`);
  if (scenario === 'B1' && (![1, 2].includes(prs.length) || !v.database)) fail('B1 starts from the claim pull requests the Backstage templates opened. Give one or two with --pr, the database first, and --database');
  if (scenario === 'B10' && ![0, 2].includes(prs.length)) fail('B10 takes two pull requests, the service first, or none with --open-pr');
  if (['B5', 'B6', 'B7'].includes(scenario) && prs.length) fail(`${scenario} takes no pull request`);
  if (scenario === 'B9' && prs.length !== 1) fail('B9 looks at a claim pull request that the copilot opened. Open one with the copilot\'s --open-pr and give it with --pr');
  if (['B2', 'B3', 'B4', 'B8'].includes(scenario) && prs.length > 1) fail(`${scenario} takes one pull request`);
  if (['B2', 'B3', 'B4'].includes(scenario) && !/^sha256:[0-9a-f]{64}$/.test(v.digest ?? '')) fail(`${scenario} needs --digest sha256:<64 hex characters>, which the pull request is checked against`);
  if (scenario === 'B2' ? !['small', 'medium', 'large'].includes(v.size ?? '') : v.size) fail(scenario === 'B2' ? 'B2 includes a size change, give --size' : '--size is for B2');

  let known = {};
  let commit;
  let offset = null;
  const target = await cluster.target(v.cloud);
  try {
    const head = await read('git', ['-C', ROOT, 'rev-parse', 'HEAD']);
    if (!head.ok) throw new Stop('the commit cannot be read');
    commit = head.out.trim();
    known = await identifiers(v.cloud, scenario);
    offset = await clockOffset();
    if (!offset || Math.abs(offset.offsetMs) > limits.clockOffset * 1000) throw new Stop(offset ? `this computer's clock is ${Math.round(offset.offsetMs / 1000)}s away from GitHub's` : 'the difference to GitHub\'s clock cannot be measured');
    // B7 and B9 need no running service.
    if (!['B7', 'B9'].includes(scenario)) {
      target.database = v.database ?? databaseOf(await mainFile(cluster.claimPath(target)));
      if (!/^[a-z0-9-]+$/.test(target.database ?? '')) throw new Stop('the database name is not known, give --database');
    }
  } catch (e) { fail(mask(`not started, ${e instanceof Stop ? e.message : 'an unexpected error'}`, known)); }

  clock.offsetMs = offset?.offsetMs ?? 0;
  const startedAt = now();
  const runId = `${startedAt.replace(/[-:]|\.\d+/g, '')}-${randomBytes(2).toString('hex')}`;
  const rec = Recording.create(join(v.out, 'recordings', `${scenario}-${v.cloud}-${runId}`), {
    runId, commit, environment: changed ? 'test' : 'dev', cloud: v.cloud, scenario, scope: v.scope, startedAt, rowId: Number(v.row), database: target.database, clock: seconds(offset), known, ...(changed ? { limits: changed } : {}),
  });
  const ctx = Object.assign(context(rec, v, given, CLOUDS[v.cloud], target, limits), { prs });
  ctx.say(`the raw recording is in ${rec.dir.split('/').at(-1)}. It is not safe to publish`);
  await runSteps(ctx, steps);
  return finishRun(ctx, limits);
}
