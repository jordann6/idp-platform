import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, read, readJson, sleep } from './exec.mjs';
import * as change from './change.mjs';

export const REPO = 'jordann6/idp-platform';
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const must = (r, what) => { if (!r.ok) throw new Error(`${what}. ${r.error}`); return r.data ?? r.out; };

// GitHub needs some seconds to register checks after a push. A required check
// that is not there yet is waited for, never judged.
export function checksVerdict(checks, required) {
  const named = (n) => checks.filter((c) => c.name === n);
  if (checks.some((c) => ['fail', 'cancel'].includes(c.bucket))) return 'fail';
  if (required.length === 0 || required.some((n) => named(n).length === 0)) return 'waiting';
  if (checks.some((c) => c.bucket === 'pending')) return 'waiting';
  return required.every((n) => named(n).every((c) => c.bucket === 'pass')) ? 'pass' : 'fail';
}

export async function mainFile(path) {
  const r = await read('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${REPO}/contents/${path}?ref=main`]);
  return must(r, `cannot read ${path} on main`);
}

export async function prInfo(n) {
  return must(await readJson('gh', ['pr', 'view', String(n), '-R', REPO, '--json', 'state,headRefOid,mergeStateStatus,files,mergedAt,mergeCommit']), `cannot read PR ${n}`);
}

export async function prFile(n, path) {
  const { headRefOid } = await prInfo(n);
  return must(await read('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${REPO}/contents/${path}?ref=${headRefOid}`]), `cannot read ${path} in PR ${n}`);
}

async function patchId(n) {
  const diff = must(await read('gh', ['pr', 'diff', String(n), '-R', REPO]), `cannot read the diff of PR ${n}`);
  const id = must(await read('git', ['patch-id', '--stable'], { input: diff }), 'git patch-id failed').split(' ')[0];
  if (!id) throw new Error(`PR ${n} has no diff`);
  return id;
}

// Merges one pull request that touches nothing but the expected files. It
// stops if the change itself differs after an update from main.
export async function merge(ctx, n, allowed) {
  const first = await prInfo(n);
  if (first.state !== 'OPEN') throw new Error(`PR ${n} is ${first.state}, expected OPEN`);
  const extra = first.files.map((f) => f.path).filter((p) => !allowed.includes(p));
  if (extra.length) throw new Error(`PR ${n} also changes ${extra.join(', ')}`);
  const required = must(await readJson('gh', ['api', `repos/${REPO}/branches/main/protection/required_status_checks`], (d) => d.contexts), 'cannot read the required checks');
  const want = await patchId(n);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if ((await prInfo(n)).mergeStateStatus === 'BEHIND') {
      await act(ctx, 'merge', 'gh', ['pr', 'update-branch', String(n), '-R', REPO]);
      await sleep(10);
    }
    const { headRefOid } = await prInfo(n);
    let verdict = 'waiting';
    for (let i = 0; i < 180 && verdict === 'waiting'; i += 1) {
      const r = await read('gh', ['pr', 'checks', String(n), '-R', REPO, '--json', 'name,bucket']);
      // gh exits non-zero while checks are pending or failed, with the list on
      // stdout. No list means not registered yet, or unreadable.
      let checks = [];
      try { checks = JSON.parse(r.out || '[]'); } catch { /* read again */ }
      verdict = checksVerdict(checks, required);
      if (verdict === 'waiting') await sleep(10);
    }
    if (verdict !== 'pass') throw new Error(`PR ${n} not merged, its checks ended as ${verdict}`);
    if (await patchId(n) !== want) throw new Error(`PR ${n} not merged, its diff changed`);
    try {
      await act(ctx, 'merge', 'gh', ['pr', 'merge', String(n), '-R', REPO, '--squash', '--match-head-commit', headRefOid]);
    } catch (e) {
      if (/refused/.test(e.message)) throw e;
      ctx.say(`PR ${n} attempt ${attempt + 1} not accepted`);
    }
    await sleep(4);
    const after = await prInfo(n);
    if (after.state === 'MERGED') return { mergedAt: after.mergedAt, commit: after.mergeCommit.oid };
  }
  throw new Error(`PR ${n} not merged after 5 attempts`);
}

// Writes the change on a new branch from main and opens the pull request.
export async function openPr(ctx, { title, body, branch, edit }) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-pr-'));
  const git = (...args) => act(ctx, 'openPr', 'git', ['-C', dir, ...args]);
  await act(ctx, 'openPr', 'git', ['-C', ROOT, 'fetch', '-q', 'origin', 'main']);
  await act(ctx, 'openPr', 'git', ['-C', ROOT, 'worktree', 'add', '-q', '-b', branch, dir, 'origin/main']);
  try {
    edit({
      get: (p) => readFileSync(join(dir, p), 'utf8'),
      set: (p, text) => writeFileSync(join(dir, p), text),
      remove: (p) => rmSync(join(dir, p)),
    });
    must(await read(join(dir, 'scripts', 'check-claim-entities.sh'), [], { cwd: dir }), 'the claim and catalog files do not match');
    await git('add', '-A', 'claims', 'backstage/catalog/resources');
    await git('commit', '-q', '-m', title);
    await git('push', '-q', '-u', 'origin', branch);
    const out = await act(ctx, 'openPr', 'gh', ['pr', 'create', '-R', REPO, '--base', 'main', '--head', branch, '--title', title, '--body', body]);
    return Number(out.match(/\/pull\/(\d+)/)[1]);
  } finally {
    await read('git', ['-C', ROOT, 'worktree', 'remove', '--force', dir]);
  }
}
export { change };
