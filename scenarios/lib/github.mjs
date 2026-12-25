import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { act, gate, read, readJson, Stop } from './exec.mjs';

export const REPO = 'jordann6/idp-platform';
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const yaml = () => createRequire(join(ROOT, 'tests', 'package.json'))('yaml');
const must = (r, what) => { if (!r.ok) throw new Stop(what, r.error); return r.data ?? r.out; };

// GitHub needs some seconds to register checks after a push. A required check
// that is not there yet is waited for, never judged.
export function checksVerdict(checks, required) {
  const named = (n) => checks.filter((c) => c.name === n);
  if (checks.some((c) => ['fail', 'cancel'].includes(c.bucket))) return 'fail';
  if (required.length === 0 || required.some((n) => named(n).length === 0)) return 'waiting';
  if (checks.some((c) => c.bucket === 'pending')) return 'waiting';
  return required.every((n) => named(n).every((c) => c.bucket === 'pass')) ? 'pass' : 'fail';
}

// GitHub's clock minus this one, from the Date header. The header has whole
// seconds, so half a second is added and half a second stays uncertain.
export async function clockOffset() {
  let best = null;
  for (let i = 0; i < 3; i += 1) {
    const before = Date.now();
    const r = await read('gh', ['api', '-i', 'rate_limit']);
    const after = Date.now();
    const at = r.ok ? Date.parse(r.out.match(/^date: (.+?)\r?$/im)?.[1]) : NaN;
    if (Number.isNaN(at)) continue;
    const sample = { offsetMs: Math.round(at + 500 - (before + after) / 2), uncertainMs: Math.round((after - before) / 2 + 500) };
    if (!best || sample.uncertainMs < best.uncertainMs) best = sample;
  }
  return best;
}

export const mainSha = async () => must(await readJson('gh', ['api', `repos/${REPO}/commits/main`], (d) => d.sha), 'main cannot be read');
export async function fileAt(path, ref) {
  return must(await read('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${REPO}/contents/${path}?ref=${ref}`]), `${path} cannot be read`);
}
export const mainFile = async (path) => fileAt(path, 'main');

export const readPr = (n) => readJson('gh', ['pr', 'view', String(n), '-R', REPO, '--json', 'state,baseRefName,headRefOid,mergeStateStatus,reviewDecision,mergedAt,mergeCommit']);
// The files as GitHub's REST answer gives them. gh pr view shows only the new
// path of a renamed file, so the old one, which leaves main, would go unseen.
export const prFiles = async (n) => readJson('gh', ['api', `repos/${REPO}/pulls/${n}/files?per_page=100`], (d) => {
  if (d.length >= 100) throw new Error('100 files or more, the list may be cut off');
  return d.flatMap((f) => (f.previous_filename ? [f.previous_filename, f.filename] : [f.filename]));
});
export const prInfo = async (n) => must(await readPr(n), `PR ${n} cannot be read`);

// How main is protected. The runner merges with administrator rights, so these
// two are what makes GitHub itself hold the merge to checks that ran on the
// newest main. A rule that was switched off for a moment stops the merge.
export const protection = () => readJson('gh', ['api', `repos/${REPO}/branches/main/protection`], (d) => ({
  required: d.required_status_checks.contexts, strict: d.required_status_checks.strict === true, admins: d.enforce_admins.enabled === true }));
async function protectedMain() {
  const p = must(await protection(), 'the protection of main cannot be read');
  if (!p.required.length) throw new Stop('main has no required checks, so nothing is merged');
  if (!p.admins) throw new Stop('the required checks of main do not hold for administrators, so nothing is merged');
  if (!p.strict) throw new Stop('main does not require a branch to be up to date, so nothing is merged');
  return p.required;
}

// gh exits non-zero while checks are pending or failed, with the list on
// stdout. No list means not registered yet, or unreadable.
export async function checksOf(n, required) {
  const r = await read('gh', ['pr', 'checks', String(n), '-R', REPO, '--json', 'name,bucket']);
  let checks = [];
  try { checks = JSON.parse(r.out || '[]'); } catch { /* read again */ }
  return checksVerdict(checks, required);
}

const wait = (ctx, seconds) => new Promise((r) => { setTimeout(r, seconds * 1000 * ctx.limits.pace); });

// The refusals GitHub and gh are known to give. Anything else, such as a 502, a
// dropped connection or a merge already in progress, can come back for a merge
// that still lands, and so can one of these next to such a message.
export const refusedMerge = (detail = '') => /(?:Base|Head) branch was modified|is not mergeable|Repository rule violations found|rate limit|\bHTTP 4(?:01|03|04|09|22|29)\b/i.test(detail)
  && !/in progress|time[d -]?out|went wrong|server error|\bHTTP 5\d\d\b/i.test(detail);

// What became of a merge that was sent. Not ctx.pause, which ends at a stop,
// because this is followed up after a stop too. A failed read is tried again
// for two minutes, and open counts only after ten readings, half a minute.
async function outcome(ctx, n) {
  for (let i = 0, open = 0; i < 40; i += 1) {
    const r = await readPr(n);
    if (r.ok && r.data.state === 'MERGED' && r.data.mergedAt && r.data.mergeCommit?.oid) return r.data;
    if (r.ok && r.data.state === 'OPEN') open += 1;
    if (open === 10) return r.data;
    await wait(ctx, 3);
  }
  return null;
}


const same = (a, b) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

// expect(get) returns { path: content }, null for a file that must be gone,
// computed from main as it is now. The pull request must hold exactly that.
async function verify(n, head, expect) {
  const files = must(await prFiles(n), `the files of PR ${n} cannot be read`);
  const sha = await mainSha();
  const want = await expect((path) => fileAt(path, sha), (path) => fileAt(path, head), files);
  if (!same(files, Object.keys(want))) throw new Stop(`PR ${n} does not change exactly the expected files`);
  const gone = Object.keys(want).filter((p) => want[p] === null);
  if (gone.length) {
    const tree = must(await readJson('gh', ['api', `repos/${REPO}/git/trees/${head}?recursive=1`], (d) => {
      if (d.truncated || !d.tree.some((f) => f.path === 'README.md')) throw new Error('not the whole tree');
      return d.tree.map((f) => f.path);
    }), `the files of PR ${n} cannot be listed`);
    if (gone.some((p) => tree.includes(p))) throw new Stop(`PR ${n} does not delete the file it should`);
  }
  for (const p of Object.keys(want)) if (want[p] !== null && await fileAt(p, head) !== want[p]) throw new Stop(`PR ${n} changes ${p} in another way than expected`);
}

// Merges one pull request into main, pinned to one head commit from the first
// read to the merge. Only this run's own update from main may move the head,
// and then everything is read and checked again.
//
// run.merging is saved before the merge is sent and stays until GitHub said
// what became of it. as names the field the merge time belongs in.
export async function merge(ctx, n, expect, as) {
  const { run } = ctx.rec;
  let sent = null;
  const required = await protectedMain();
  let pinned = null;
  for (let round = 0; round < 5; round += 1) {
    let info = await prInfo(n);
    // Refused before, and merged since, at any point of this round.
    const landed = (i) => sent && i.state === 'MERGED' && i.headRefOid === sent && { mergedAt: i.mergedAt, commit: i.mergeCommit.oid };
    if (landed(info)) return landed(info);
    const check = (i) => {
      if (i.state !== 'OPEN') throw new Stop(`PR ${n} is ${i.state}, expected OPEN`);
      if (i.baseRefName !== 'main') throw new Stop(`PR ${n} does not target main`);
      // --admin would go over the head of a reviewer who said no.
      if (i.reviewDecision === 'CHANGES_REQUESTED') throw new Stop(`PR ${n} has a review that requests changes`);
      if (pinned && i.headRefOid !== pinned) throw new Stop(`PR ${n} got a new commit during the run`);
    };
    check(info);
    pinned = info.headRefOid;
    if (info.mergeStateStatus === 'BEHIND') {
      await verify(n, pinned, expect);
      await act(ctx, 'merge', 'gh', ['pr', 'update-branch', String(n), '-R', REPO]);
      for (let i = 0; i < 30 && info.headRefOid === pinned; i += 1) { await ctx.pause(4); info = await prInfo(n); }
      if (info.headRefOid === pinned) throw new Stop(`PR ${n} was not updated from main`);
      pinned = null;
      continue;
    }
    await verify(n, pinned, expect);
    let verdict = 'waiting';
    for (let i = 0; i < 180 * ctx.limits.patience && verdict === 'waiting'; i += 1) {
      verdict = await checksOf(n, required);
      if (verdict === 'waiting') await ctx.pause(10);
    }
    if (verdict !== 'pass') throw new Stop(`PR ${n} not merged, its checks ended as ${verdict}`);
    // The checks can take half an hour, so both are read again.
    await protectedMain();
    info = await prInfo(n);
    if (landed(info)) return landed(info);
    check(info);
    if (info.mergeStateStatus === 'BEHIND') continue;
    gate(ctx, 'merge');
    run.merging = { pr: n, head: pinned, as };
    ctx.rec.save();
    sent = pinned;
    let failure = null;
    try {
      // Main needs an approval, and nobody can approve a pull request of their
      // own. --admin stands for the operator's, who gave --merge. The required
      // checks hold for administrators too, and were read above.
      await act(ctx, 'merge', 'gh', ['pr', 'merge', String(n), '-R', REPO, '--squash', '--admin', '--match-head-commit', pinned]);
    } catch (e) { failure = e; }
    info = await outcome(ctx, n);
    if (info?.state === 'MERGED' && info.headRefOid === pinned) return { mergedAt: info.mergedAt, commit: info.mergeCommit.oid };
    // Only a merge that GitHub refused, on a pull request that stays open, is
    // known not to have happened.
    if (info?.state !== 'OPEN' || !failure || failure.unsure || !refusedMerge(failure.detail)) throw new Stop(`merge state unknown for PR ${n}, it was sent and GitHub did not say what became of it`, failure?.detail);
    delete run.merging;
    ctx.rec.save();
    if (ctx.aborted) throw failure;
    ctx.say(`PR ${n} round ${round + 1} not accepted`);
  }
  throw new Stop(`PR ${n} not merged after 5 rounds`);
}

// Writes the change on a new branch from main and opens the pull request.
export async function openPr(ctx, { title, body, branch, expect }) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-pr-'));
  const git = (...args) => act(ctx, 'openPr', 'git', ['-C', dir, ...args]);
  await act(ctx, 'openPr', 'git', ['-C', ROOT, 'fetch', '-q', 'origin', 'main']);
  await act(ctx, 'openPr', 'git', ['-C', ROOT, 'worktree', 'add', '-q', '-b', branch, dir, 'origin/main']);
  try {
    const want = await expect((p) => readFileSync(join(dir, p), 'utf8'));
    for (const [p, text] of Object.entries(want)) if (text === null) rmSync(join(dir, p)); else writeFileSync(join(dir, p), text);
    must(await read(join(dir, 'scripts', 'check-claim-entities.sh'), [], { cwd: dir }), 'the claim and catalog files do not match');
    await git('add', '-A', 'claims', 'backstage/catalog/resources');
    await git('commit', '-q', '-m', title);
    // Saved first, so a push or a create that dies half way is not forgotten.
    ctx.rec.run.opening = branch;
    ctx.rec.save();
    await git('push', '-q', '-u', 'origin', branch);
    const out = await act(ctx, 'openPr', 'gh', ['pr', 'create', '-R', REPO, '--base', 'main', '--head', branch, '--title', title, '--body', body]);
    const n = Number(out.match(/\/pull\/(\d+)/)[1]);
    delete ctx.rec.run.opening;
    ctx.rec.save();
    return n;
  } finally {
    await read('git', ['-C', ROOT, 'worktree', 'remove', '--force', dir]);
  }
}

// A fresh checkout of main that holds the given merge, for one read-only use.
export async function withMain(commit, use) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-main-'));
  const git = async (...args) => must(await read('git', ['-C', ROOT, ...args]), 'a fresh checkout of main cannot be made');
  try {
    await git('fetch', '-q', 'origin', 'main');
    await git('worktree', 'add', '-q', '--detach', dir, 'origin/main');
    must(await read('git', ['-C', dir, 'merge-base', '--is-ancestor', commit, 'HEAD']), 'the fresh checkout does not hold the merge yet');
    return await use(dir);
  } catch (e) {
    return { ok: false, error: `${e.message}. ${e.detail ?? ''}` };
  } finally {
    await read('git', ['-C', ROOT, 'worktree', 'remove', '--force', dir]);
  }
}
