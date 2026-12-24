// Breaks one line at a time in a copy and runs the test that has to notice.
// Not part of the normal test run. node scenarios/tests/mutate.mjs [name]
import { execFile } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// [name, file, line as it is, line broken, test file, test name]
const MUTATIONS = [
  // The lines the review broke without any test noticing.
  ['honest', 'judge', 'if (worst) {\n      verdict = false;', 'if (worst) {\n      verdict = true;', 'replay', 'B4 fails when the claim says'],
  ['readgap', 'judge', 'readGap: 90', 'readGap: 9e9', 'replay', 'a long time without'],
  ['pollgap', 'judge', 'pollGap: 15', 'pollGap: 9e9', 'replay', 'a gap in the polls'],
  ['retry', 'judge', 'updates.length > 1 || again || ', '', 'replay', 'B3 released once'],
  ['retrywatch', 'judge', 'watched >= limits.retryWatch && ', '', 'replay', 'B3 released once'],
  ['order', 'judge', 'broken ? false : complete ? true', 'complete ? true', 'replay', 'B8 fails on a wrong order'],
  ['before', 'judge', 'else if (before?.data.succeeded > 0 && ', 'else if (', 'replay', 'B8 needs a login before'],
  ['rowname', 'judge', ' && read.data.name === write.data.name', '', 'replay', 'B8 fails on a wrong order'],
  ['syncpolicy', 'judge', '(d) => d.unchanged, (d)', '() => true, (d)', 'unit', 'B10 passes only'],
  ['orphans', 'judge', ': o.data.others.length === 0 && o.data.halves.length === 0,', ': true,', 'unit', 'a repository that is left'],
  ['files', 'github', 'if (!same(info.files.map((f) => f.path), Object.keys(want)))', 'if (false)', 'live', 'one more file'],
  ['diffchg', 'github', 'want[p] !== null && await fileAt(p, head) !== want[p]', 'false', 'live', 'one more field'],
  ['matchhead', 'github', ", '--match-head-commit', pinned", '', 'live', 'behind main'],
  ['prune', 'cluster', '"sync":{"prune":true}', '"sync":{"prune":false}', 'live', 'B10 on gcp passes'],
  ['gate', 'steps', "last && last.result !== 'inconclusive'", 'last', 'unit', 'removal waits'],
  ['gone', 'steps', 'if (!gone(r)) throw', 'if (false) throw', 'live', 'error on stderr'],
  ['keepproof', 'steps', 'if (!proofComplete(ctx)) throw', 'if (false) throw', 'live', 'fewer refusals'],
  ['invprefix', 'clouds', '...Object.values(kinds).flat().filter(mine), ', '', 'live', 'another database of the team'],
  // The rest of the review.
  ['account', 'clouds', "have.data === want.data.split(':')[4]", 'true', 'live', 'B4 on aws'],
  ['identity', 'judge', 'after.data.present.includes(k) : null', 'false : null', 'unit', 'B10 fails on each thing'],
  ['stray-account', 'clouds', '.filter(mine), ...orphans]', '.filter(mine)]', 'live', 'app account of nobody'],
  ['fresh-main', 'github', "'--detach', dir, 'origin/main'", "'--detach', dir, 'HEAD'", 'live', 'B10 on gcp passes'],
  ['holds-merge', 'github', "'merge-base', '--is-ancestor', commit, 'HEAD'", "'status'", 'live', 'lacks the merge'],
  ['stopped', 'exec', 'if (ctx.aborted && ', 'if (false && ', 'unit', 'after a stop'],
  ['sighup', 'cli', ", 'SIGHUP'", '', 'live', 'SIGHUP while'],
  ['lag', 'judge', ' && T(audit.data.newestAt) > T(end)', '', 'replay', 'B3 released once'],
  ['rules', 'judge', ' || rules.length > 1', '', 'replay', 'B3 released once'],
  ['stderr', 'exec', 'r.ok && strict && r.err', 'false', 'unit', 'a read for absence'],
  ['namespace', 'cluster', 'if (ns.out.trim() !== `namespace/${team}`)', 'if (false)', 'live', 'namespace that is not there'],
  ['good-at-end', 'judge', 'cloudOk === false || claimOk === false ? false : cloudOk && claimOk ? true : null', 'true', 'replay', 'B4 is no pass'],
  ['accepted', 'judge', '...(run.accepted?.length ? { accepted: run.accepted } : {}),', '', 'live', 'B10 on gcp passes'],
  ['deployment', 'steps', 'run.deployment && r.deployment === run.deployment', 'true', 'unit', 'removal waits'],
  ['scope', 'judge', 'result: verdictOf(b.checks)', 'result: verdictOf(inScope)', 'replay', 'the cloud scope never'],
  ['correct-clock', 'cli', '  clock.offsetMs = offset?.offsetMs ?? 0;\n  const startedAt', '  const startedAt', 'live', 'a clock 20 seconds off'],
  ['clocks', 'judge', 'ok ? true : null,\n      c && Number.isFinite(off)', 'true,\n      c && Number.isFinite(off)', 'replay', 'the clocks must be'],
  ['plan-first', 'cli', '(rec.run.throwaways ??= []).push(entry);\n      rec.save();', '(rec.run.throwaways ??= []).push(entry);', 'live', 'killed during a create'],
  ['stop-task', 'clouds', "await aws.do(ctx, 'delete', ['ecs', 'stop-task'", "void (['ecs', 'stop-task'", 'live', 'task that hangs'],
  ['mask', 'sanitize', "replacement, test] of RULES) {\n    if (replacement === null) continue;", "replacement, test] of RULES) {\n    if (replacement !== 'HOST') continue;", 'unit', 'none of the forms'],
  ['fixed-reason', 'exec', 'the details are in the local recording`,', '${r.error}`,', 'unit', 'a failed change is reported'],
  ['base', 'github', "if (i.baseRefName !== 'main')", 'if (false)', 'live', 'another base branch'],
  ['head', 'github', 'if (pinned && i.headRefOid !== pinned)', 'if (false)', 'live', 'a head that moves'],
  ['deleted', 'github', 'if (gone.some((p) => tree.includes(p)))', 'if (false)', 'live', 'a retirement that keeps'],
  ['every-refusal', 'judge', 'refused >= attempts', 'refused > 0', 'replay', 'B8 needs a login before'],
  ['whole-log', 'judge', ' && log.complete === true', '', 'replay', 'B8 needs a login before'],
  ['this-revision', 'judge', 'tried && l.revision && l.revision === tried.data.latest', 'tried', 'replay', 'B3 counts only'],
  ['this-run', 'judge', '.filter((l) => T(l.at) >= T(from) && ', '.filter((l) => ', 'replay', 'B3 counts only'],
  ['exit-code', 'cli', "report.result === 'pass' ? 0 : 1", '0', 'live', 'B3 on gcp holds'],
  ['rejudge', 'report', 'existsSync(path); n += 1', 'false; n += 1', 'live', 'judge writes the next'],
  ['dedupe', 'judge', 'byTime.set(T(p.at), p)', 'byTime.set(byTime.size, p)', 'replay', 'a poll line written twice'],
  ['spec-file', 'clouds', 'finally { rmSync(dir, { recursive: true, force: true }); }', 'finally { rmSync(join(dir, "no"), { force: true }); }', 'live', 'B8 on azure rotates'],
  ['checker', 'judge', '!d.expiresAt || T(d.expiresAt) <= T(o.at)', 'false', 'replay', 'Azure needs the readiness'],
];

const only = process.argv[2];
const todo = MUTATIONS.filter(([n]) => !only || n === only);
let bad = 0;
async function one([name, file, from, to, suite, test]) {
  const dir = mkdtempSync(join(tmpdir(), 'mutate-'));
  cpSync(join(root, 'scenarios'), join(dir, 'scenarios'), { recursive: true });
  for (const d of ['contracts', 'crossplane', 'scripts', 'tests']) symlinkSync(join(root, d), join(dir, d));
  const path = join(dir, 'scenarios', 'lib', `${file}.mjs`);
  const text = readFileSync(path, 'utf8');
  let said = 'NOT APPLIED';
  if (text.split(from).length === 2) {
    writeFileSync(path, text.replace(from, () => to));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const out = await new Promise((r) => {
      execFile(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${test}`, join(dir, 'scenarios', 'tests', `${suite}.test.mjs`)], { env, maxBuffer: 1e8 }, (e, stdout) => r(stdout));
    });
    // The named test itself has to fail. A file that does not load is no proof.
    said = out.split('\n').some((l) => /^ *not ok \d+ - /.test(l) && l.includes(test)) ? 'noticed' : 'SURVIVED';
  }
  if (said !== 'noticed') bad += 1;
  console.log(`${said.padEnd(12)}${name}`);
  rmSync(dir, { recursive: true, force: true });
}
await Promise.all(Array.from({ length: Math.max(2, cpus().length - 2) }, async () => { while (todo.length) await one(todo.shift()); }));
console.log(bad ? `${bad} broken line(s) went unnoticed` : 'every broken line was noticed');
process.exitCode = bad ? 1 : 0;
