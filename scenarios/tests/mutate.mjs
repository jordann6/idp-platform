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
  ['orphans', 'judge', 'o.data.others.length || o.data.halves.length ? false', 'false ? false', 'unit', 'a repository that is left'],
  ['files', 'github', 'if (!same(files, Object.keys(want)))', 'if (false)', 'live', 'one more file'],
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
  // The recheck.
  ['own-group', 'exec', 'detached: true', 'detached: false', 'live', 'terminal Ctrl-C during gh pr merge'],
  ['own-group-create', 'exec', 'detached: true', 'detached: false', 'live', 'terminal Ctrl-C during the create'],
  ['aws-account', 'cli', "scenario === 'B10' ? ['aws'] : []", '[]', 'live', 'B10 on gcp does not start'],
  ['finish-account', 'cli', "identifiers(run.cloud, 'B10')", 'identifiers(run.cloud)', 'live', 'finish does not start'],
  ['seen-before', 'judge', 'halves.length ? null : true,', 'true,', 'unit', 'a half of the repository'],
  ['seen-or-stop', 'steps', 'if (halves.length < 2) throw', 'if (false) throw', 'live', 'not seen in ECR Public'],
  ['throwaway-left', 'clouds', ', THROWAWAY]', ']', 'live', 'B10 on gcp fails while'],
  ['task-left', 'clouds', '(x) => x.startsWith(THROWAWAY)', '() => false', 'live', 'B10 on aws fails while'],
  ['read-again', 'github', 'i < 40', 'i < 1', 'live', 'failed reads right after'],
  ['unknown-merge', 'github', "if (info?.state !== 'OPEN' || !failure || failure.unsure || !refusedMerge(failure.detail)) throw", 'if (true) delete run.merging; if (false) throw', 'live', 'cannot be read is unknown'],
  ['keep-throwaway', 'steps', "if (run.merging) ctx.say('the", "if (false) ctx.say('the", 'live', 'cannot be read is unknown'],
  ['second-look', 'steps', 'i < tries(ctx, 24)', 'i < 0', 'live', 'shows up later'],
  ['finish-guard', 'cli', "if (run.scenario !== 'B10' || !(run.databaseMergedAt || run.merging)) fail(", 'if (false) fail(', 'live', 'never merged the database retirement'],
  ['finish-prune', 'cli', 'if (run.databaseMergedAt && !through) run.needsPrune = true;', '', 'live', 'never reads OutOfSync'],
  ['finish-pruned', 'cli', 'if (claims.data.items.length) fail', 'if (false) fail', 'live', 'finish takes a B10'],
  ['finish-head', 'cli', 'if (r.data.headRefOid !== head) fail', 'if (false) fail', 'live', 'finish takes a B10'],
  ['audit-lag', 'judge', 'late && audit.data.complete', 'audit.data.complete', 'replay', 'B3 released once'],
  ['audit-wait', 'steps', ' && Date.parse(at) - end >= ctx.limits.auditLag[ctx.target.cloud] * 1000', '', 'live', 'B3 on gcp, a second update that is indexed late'],
  ['own-rule', 'clouds', '|| named.includes(mine)', '|| true', 'unit', 'a ModifyRule counts'],
  ['leak', 'judge', 'leaks.length || silent.length ? false', 'silent.length ? false', 'replay', 'an ID in any status'],
  ['no-reason', 'judge', 'leaks.length || silent.length ? false', 'leaks.length ? false', 'replay', 'an ID in any status'],
  ['keys', 'judge', '[...d.keys].sort().join() === KEYS.join()', 'd.keys.length === 6', 'unit', 'B1 wants the real'],
  ['region', 'judge', "['service', 'database'].every", "['service'].every", 'unit', 'B1 wants the real'],
  ['region-map', 'cluster', "region ? { ok: true, data: region }", "region ? { ok: true, data: 'us-east1' }", 'live', 'a region map that says another'],
  ['report-each', 'cluster', 'x.scope === id(r) && ', '', 'live', 'resource without a report'],
  ['claims-left', 'judge', "'Argo removed both claims', none", "'Argo removed both claims', () => true", 'unit', 'a claim or a managed'],
  ['managed-left', 'judge', "'none left in the namespace', none", "'none left in the namespace', () => true", 'unit', 'a claim or a managed'],
  ['by-name', 'steps', "seen(ctx, 'the service, database, secret or identity", "void (ctx, 'the service, database, secret or identity", 'live', 'one of the four'],
  ['out-of-sync', 'steps', "throw new Stop('Argo never read OutOfSync')", 'void 0', 'live', 'never reads OutOfSync'],
  ['other-orphans', 'judge', '? false : halves', '? o.data.others.length === 1 : halves', 'unit', 'a repository that is left'],
  ['silent-orphans', 'cluster', 'if (!lines.length && !(r.ok &&', 'if (false && !(r.ok &&', 'live', 'an orphan of another service'],
  // B5, B6, B7, B9 and the state of main before a merge.
  ['changes-requested', 'github', "if (i.reviewDecision === 'CHANGES_REQUESTED')", 'if (false)', 'refusals', 'nothing is merged with a review that requests changes'],
  ['admins-held', 'github', 'if (!p.admins)', 'if (false)', 'refusals', 'nothing is merged with checks that do not hold'],
  ['admins-again', 'github', '    await protectedMain();\n    info', '    info', 'refusals', 'switched off while the checks run'],
  ['up-to-date', 'github', 'if (!p.strict)', 'if (false)', 'refusals', 'need not be up to date'],
  ['dry-run', 'refusals', "[...args, '--dry-run=server', ", '[...args, ', 'refusals', 'B6 on aws passes'],
  ['webhook-down', 'refusals', 'r.unsure || /failed calling webhook/.test(text) ? null', 'false ? null', 'refusals', 'only a refusal that says who'],
  ['who-refused', 'refusal-judges', "&& (!naming || (by === 'policy' ? ruled(d, naming) : d.text.includes(naming)))", '', 'refusals', '"registry":"admission webhook'],
  ['admitted-is-fail', 'refusal-judges', 'all.some((o) => o.ok && o.data.admitted) ? false', 'false ? false', 'refusals', 'team-data gets the Secret'],
  ['no-account', 'refusals', 'return account.ok ? asked(', 'return true ? asked(', 'refusals', '"noReader":true'],
  ['leaked', 'refusal-judges', 'looked.includes(true) ? false :', 'false ? false :', 'refusals', '"leaks":true'],
  ['not-compared', 'refusals', 'password.length >= 8', 'true', 'refusals', '"noPassword":true'],
  ['validator-rule', 'refusal-judges', "check === 'policy' ? f.rule === naming", "check === 'policy' ? true", 'refusals', '"otherRule"'],
  ['about-image', 'refusal-judges', "images, notSigned);\n    refused(b, 'an image signed", "images);\n    refused(b, 'an image signed", 'refusals', '"unsigned":"admission webhook'],
  ['not-enforced', 'refusal-steps', 'if (!r.ok || r.data.reached) throw', 'if (false) throw', 'refusals', 'a policy that blocks nothing'],
  ['alive', 'refusal-judges', 'const failed = answers && ', 'const failed = ', 'refusals', 'a controller that is down'],
  ['left-before', 'refusal-steps', "if (seen('the network policies cannot be read', await ask.egressLeft()))", 'if (false)', 'refusals', 'that was there before'],
  ['confirmed-gone', 'refusal-steps', 'if (ctx.rec.run.throwaways.some((t) => !t.removed)) throw', 'if (false) throw', 'refusals', 'could not be removed'],
  ['copilot-down', 'refusals', 'if (ABOUT_THE_REQUEST.includes(rule))', 'if (rule)', 'refusals', 'the model cannot be reached'],
  ['copilot-author', 'refusal-judges', " && d.author === 'app/idp-platform-copilot'", '', 'refusals', '"author":"jordann6"'],
  ['copilot-files', 'refusal-judges', 'd.files.length === 2 && ', '', 'refusals', '"extraFile"'],
  ['approved-head', 'refusals', ' && r.commit?.oid === pr.headRefOid', '', 'refusals', 'last word before the merge'],
  ['owner-only', 'refusals', 'owners.includes(who) && ', '', 'refusals', '"mergedByCopilot"'],
  ['before-merge', 'refusals', ' && Date.parse(r.submittedAt) <= Date.parse(pr.mergedAt)', '', 'refusals', 'last word before the merge'],
  ['ruled', 'refusal-judges', ' && d.text.includes(`Policy ${policy} failed`)', '', 'refusals', '"cluster-admin":"admission webhook'],
  ['own-repository', 'change', 'return `${registry}/${repo}`', 'return `${registry}/${path}`', 'unit', 'the first deploy moves'],
  ['own-repository-live', 'change', 'return `${registry}/${repo}`', 'return `${registry}/${path}`', 'live', 'B1 merges the claims'],
  ['wake-read', 'steps', 'items/${ctx.rowId}`, asleep())', 'items/${ctx.rowId}`)', 'live', 'a service at zero is woken'],
  ['wake-write', 'steps', 'await code(`${ctx.url}/healthz/ready`, asleep());\n    const w', 'const w', 'live', 'a service at zero is woken'],
  ['rename', 'github', '[f.previous_filename, f.filename]', '[f.filename]', 'refusals', 'a rename that takes another file'],
  ['digest-same', 'refusal-judges', 'pairs.some(([, x, y]) => x && y && x !== y) ? false', 'false ? false', 'refusals', 'a digest that changed'],
  ['stale-approval', 'refusal-judges', ' && g.data.dismissStale', '', 'refusals', 'every part of the protection'],
  ['other-signer', 'refusal-judges', "'signed by another workflow', 'policy', images, notSigned)", "'signed by another workflow', 'policy', images)", 'refusals', '"signer":"admission webhook'],
  ['unjudged', 'refusal-judges', " && shut.data.text.includes('failed to evaluate policy')", '', 'refusals', '"blocked":"admission webhook'],
  ['probes', 'judge', 'if (run.probes?.length)', 'if (false)', 'refusals', 'a policy that blocks nothing'],
  ['remove-again', 'steps', 'kind !== egress || i >= 6', 'true', 'refusals', 'the removal gets no answer'],
];

const only = process.argv[2];
const todo = MUTATIONS.filter(([n]) => !only || n === only);
let bad = 0;
async function one([name, file, from, to, suite, test]) {
  const dir = mkdtempSync(join(tmpdir(), 'mutate-'));
  cpSync(join(root, 'scenarios'), join(dir, 'scenarios'), { recursive: true });
  for (const d of ['contracts', 'crossplane', 'policies', 'scripts', 'tests']) symlinkSync(join(root, d), join(dir, d));
  const path = join(dir, 'scenarios', 'lib', `${file}.mjs`);
  const text = readFileSync(path, 'utf8');
  let said = 'NOT APPLIED';
  if (text.split(from).length === 2) {
    writeFileSync(path, text.replace(from, () => to));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    // The named test may be in another shard.
    delete env.SCENARIO_SHARD;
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
