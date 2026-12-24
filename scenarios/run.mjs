#!/usr/bin/env node
// Runs one acceptance scenario on one cloud. Without --live it prints the
// plan and changes nothing. See scenarios/README.md.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { Recording } from './lib/record.mjs';
import { judge, SCENARIOS } from './lib/judge.mjs';
import { write } from './lib/report.mjs';
import { mask } from './lib/sanitize.mjs';
import { flagName, FLAGS, read } from './lib/exec.mjs';
import { ROOT } from './lib/github.mjs';
import * as cluster from './lib/cluster.mjs';
import { CLOUDS, databaseName, flagsFor, needsOf, runSteps, STEPS } from './lib/steps.mjs';

const usage = `usage: node scenarios/run.mjs <${Object.keys(SCENARIOS).join('|')}> --cloud <aws|azure|gcp> [options]
       node scenarios/run.mjs judge <recording directory>

  --live            run it. Without this the plan is printed and nothing changes
  --open-pr         may open the pull request
  --merge           may merge the pull request and ask Argo to look now
  --apply           may start the throwaway proof and write a row
  --delete          may retire claims and remove the throwaway proof
  --pr <n[,n]>      use pull requests that are already open
  --digest <sha256> the image digest to deploy (B2, B3, B4)
  --size <size>     the new size (B2)
  --row <id>        the row that must survive, default 1
  --scope cloud     leave out the service page and pipeline checks, and say so
  --accept <B2,..>  scenarios whose missing evidence B10 may ignore
  --database <name> the Database, when no claim file names it
  --out <dir>       default ~/.idp-scenarios, outside the repository`;

const options = {
  cloud: { type: 'string' }, live: { type: 'boolean' }, 'open-pr': { type: 'boolean' }, merge: { type: 'boolean' }, apply: { type: 'boolean' }, delete: { type: 'boolean' },
  pr: { type: 'string' }, digest: { type: 'string' }, size: { type: 'string' }, row: { type: 'string', default: '1' }, scope: { type: 'string', default: 'full' },
  accept: { type: 'string', default: '' }, database: { type: 'string' }, out: { type: 'string', default: join(homedir(), '.idp-scenarios') }, help: { type: 'boolean' },
};

function fail(message) { console.error(message); process.exit(2); }

let parsed;
try { parsed = parseArgs({ options, allowPositionals: true }); } catch (e) { fail(`${e.message}\n\n${usage}`); }
const { values: v, positionals: [scenario, path, ...rest] } = parsed;
if (v.help) { console.log(usage); process.exit(0); }

async function identifiers(clouds) {
  const known = {};
  for (const c of clouds) {
    const r = await CLOUDS[c].ids();
    if (!r.ok) throw new Error(`the identifiers of ${c} cannot be read, so a report could not be masked. ${r.error.split('\n').at(-1)}`);
    Object.assign(known, r.data);
  }
  return known;
}

if (scenario === 'judge') {
  if (!path) fail(usage);
  const rec = Recording.load(path);
  console.log(write(judge(rec, rec.run.known), join(v.out, 'reports'), rec.run.known));
  process.exit(0);
}

if (!STEPS[scenario]) fail(`${scenario ? `unknown scenario ${scenario}` : 'name a scenario'}\n\n${usage}`);
if (path || rest.length) fail(`unexpected argument ${path}\n\n${usage}`);
if (!Object.hasOwn(CLOUDS, v.cloud ?? '')) fail(`name the cloud with --cloud aws, azure or gcp\n\n${usage}`);
if (!['full', 'cloud'].includes(v.scope)) fail('--scope is full or cloud');
const prs = (v.pr ?? '').split(',').filter(Boolean).map(Number);
if (prs.some((n) => !Number.isInteger(n) || n < 1)) fail('--pr takes pull request numbers');
const steps = STEPS[scenario];
const flags = flagsFor(scenario, prs);

if (!v.live) {
  console.log(`PLAN ${scenario} ${SCENARIOS[scenario]} on ${v.cloud}. Nothing is changed.\n`);
  steps.forEach((s, i) => {
    const skip = needsOf(s).includes('openPr') && prs.length > 0;
    console.log(`${String(i + 1).padStart(2)}. [${needsOf(s).map(flagName).join(' ') || 'read only'}] ${skip ? 'Skipped, --pr is given. ' : ''}${s.text}`);
  });
  console.log(`\nTo run it: node scenarios/run.mjs ${scenario} --cloud ${v.cloud} --live${flags.map((f) => ` ${flagName(f)}`).join('')}`);
  console.log('Final teardown is not part of any scenario.');
  process.exit(0);
}

const given = { openPr: v['open-pr'] === true, merge: v.merge === true, apply: v.apply === true, delete: v.delete === true };
const missing = flags.filter((f) => !given[f]);
if (missing.length) fail(`${scenario} also needs ${missing.map(flagName).join(' and ')}, nothing was started`);
if (scenario === 'B1' && prs.length !== 1) fail('B1 starts from the pull request the Backstage templates opened, give it with --pr');
if (scenario === 'B10' && ![0, 2].includes(prs.length)) fail('B10 takes two pull requests, the service first, or none with --open-pr');
if (['B2', 'B3', 'B4', 'B8'].includes(scenario) && prs.length > 1) fail(`${scenario} takes one pull request`);
if (['B2', 'B3', 'B4'].includes(scenario) && prs.length === 0 && !/^sha256:[0-9a-f]{64}$/.test(v.digest ?? '')) fail(`${scenario} needs --digest sha256:<64 hex characters>`);
if (scenario === 'B2' && prs.length === 0 && !['small', 'medium', 'large'].includes(v.size ?? '')) fail('B2 includes a size change, give --size');

let known;
let commit;
const target = await cluster.target(v.cloud);
try {
  known = STEPS[scenario].length === 1 ? {} : await identifiers([v.cloud]);
  const head = await read('git', ['-C', ROOT, 'rev-parse', 'HEAD']);
  if (!head.ok) throw new Error('the commit cannot be read');
  commit = head.out.trim();
  if (STEPS[scenario].length > 1) target.database = v.database ?? await databaseName(target);
  if (STEPS[scenario].length > 1 && !/^[a-z0-9-]+$/.test(target.database ?? '')) throw new Error('the database name is not known, give --database');
} catch (e) { fail(mask(`not started, ${e.message}`, known)); }

const startedAt = new Date().toISOString();
const runId = `${startedAt.replace(/[-:]|\.\d+/g, '')}-${randomBytes(2).toString('hex')}`;
const dir = join(v.out, 'recordings', `${scenario}-${v.cloud}-${runId}`);
const rec = Recording.create(dir, { runId, commit, environment: 'dev', cloud: v.cloud, scenario, scope: v.scope, startedAt, rowId: Number(v.row), known });
const say = (s) => console.log(mask(`${new Date().toISOString().slice(11, 19)}Z ${s}`, known));
const ctx = {
  live: true, allow: Object.fromEntries(FLAGS.map((f) => [f, given[f]])), rec, target, cloud: CLOUDS[v.cloud], prs, digest: v.digest, size: v.size, rowId: Number(v.row),
  accept: v.accept.split(',').filter(Boolean), reports: join(v.out, 'reports'), leftovers: new Set(), loops: [], say, aborted: false,
};
process.on('SIGINT', () => { if (ctx.aborted) process.exit(130); ctx.aborted = true; say('stopping after this step, press again to quit without a report'); });

await runSteps(ctx, steps);
rec.run.finishedAt = new Date().toISOString();
if (ctx.leftovers.size) rec.run.cleanup = { result: 'leftovers', leftovers: [...ctx.leftovers] };
else if (scenario === 'B8' && rec.run.mergedAt) rec.run.cleanup = { result: 'clean', leftovers: [] };
rec.save();
const report = judge(rec, known);
say(`${scenario} on ${v.cloud} is ${report.result.toUpperCase()}`);
try { say(`report ${write(report, ctx.reports, known)}`); } catch (e) { say(e.message); process.exitCode = 1; }
if (report.result !== 'pass') process.exitCode = 1;
