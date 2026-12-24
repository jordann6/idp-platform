// The live path, end to end, against stand-ins. No cloud, cluster or GitHub.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from '../lib/report.mjs';
import { STEPS } from '../lib/steps.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MUTATING = /pr merge|pr create|update-branch|annotate|patch|run deploy|delete|register|run-task|containerapp create|push|worktree add/;
let server;
let url;
const states = new Map();

before(async () => {
  server = createServer((req, res) => {
    const [, key, ...path] = req.url.split('/');
    const s = states.get(key);
    const p = path.join('/');
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (p.startsWith('throwaway/')) return send(existsSync(join(s.dir, 'merged')) ? 500 : 200, {});
    if (req.method === 'POST') { s.rows.push('b8-gcp'); return send(201, { id: s.rows.length }); }
    if (p.startsWith('items/')) return send(200, { id: Number(p.slice(6)), name: s.rows[Number(p.slice(6)) - 1] });
    return send(200, { status: 'ready' });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

async function run(args, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-live-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const tool of ['gh', 'kubectl', 'gcloud', 'aws', 'az', 'terraform']) {
    writeFileSync(join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${join(here, 'fake-cli.mjs')}" ${tool} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const key = dir.split('/').at(-1);
  states.set(key, { dir, rows: ['v1'] });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ url: `${url}/${key}`, scenario: args[0], ...config }));
  if (config.nolog) writeFileSync(join(dir, 'nolog'), '');
  const out = join(dir, 'out');
  const r = await new Promise((resolve) => {
    execFile(process.execPath, [join(here, '..', 'run.mjs'), ...args, ...(args.includes('--live') ? ['--out', out] : [])],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_STATE: dir, IDP_GCP_PROJECT: 'example-project-1' }, timeout: 170000 },
      (e, stdout, stderr) => resolve({ code: e?.code ?? 0, stdout, stderr }));
  });
  r.calls = existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean) : [];
  const reports = join(out, 'reports');
  const [file] = existsSync(reports) ? readdirSync(reports).filter((f) => f.endsWith('.json')) : [];
  if (file) { r.report = JSON.parse(readFileSync(join(reports, file), 'utf8')); assert.deepEqual(validate(r.report), []); }
  return r;
}

test('the plan is the default for every scenario and cloud, and calls nothing', async () => {
  const runs = Object.keys(STEPS).flatMap((s) => ['aws', 'azure', 'gcp'].map((c) => run([s, '--cloud', c, '--merge', '--apply', '--delete', '--open-pr']).then((r) => ({ s, r }))));
  for (const { s, r } of await Promise.all(runs)) {
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^PLAN .*Nothing is changed/);
    for (const step of STEPS[s]) assert.ok(r.stdout.includes(step.text));
    assert.deepEqual(r.calls, []);
  }
});

test('a live run with a missing flag, cloud or scenario starts nothing', async () => {
  const cases = [['B8', '--cloud', 'gcp', '--live', '--merge'], ['B10', '--cloud', 'aws', '--live', '--merge', '--pr', '1,2'], ['B4', '--live', '--merge'], ['--live', '--cloud', 'gcp'], ['B7', '--cloud', 'gcp', '--live']];
  for (const args of cases) {
    const r = await run(args);
    assert.equal(r.code, 2);
    assert.deepEqual(r.calls, []);
  }
});

test('B5, B6 and B9 report inconclusive', async () => {
  for (const s of ['B5', 'B6', 'B9']) assert.equal((await run([s, '--cloud', 'aws', '--live'])).report.result, 'inconclusive');
});

test('B4 runs from merge to report', async () => {
  const r = await run(['B4', '--cloud', 'gcp', '--live', '--merge', '--pr', '7']);
  assert.equal(r.report?.result, 'pass', r.stdout + r.stderr);
  assert.ok(r.report.timings[0].seconds >= 4);
  assert.equal(r.report.commit, 'd'.repeat(40));
  assert.deepEqual(r.calls.filter((c) => MUTATING.test(c)).map((c) => c.split(' ')[0]), ['gh', 'kubectl']);
});

test('B8 proves the old password before the merge and removes the throwaway last', async () => {
  const r = await run(['B8', '--cloud', 'gcp', '--live', '--merge', '--apply', '--delete', '--pr', '8']);
  assert.equal(r.report?.result, 'pass', r.stdout + r.stderr + JSON.stringify(r.report?.checks, null, 1));
  assert.equal(r.report.cleanup.result, 'clean');
  const order = ['run deploy', 'pr merge', 'logging read', 'services delete'].map((s) => r.calls.findIndex((c) => c.includes(s)));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order[0] >= 0);
});

test('B8 without the 28P01 log keeps the throwaway and is inconclusive', async () => {
  const r = await run(['B8', '--cloud', 'gcp', '--live', '--merge', '--apply', '--delete', '--pr', '8'], { nolog: true });
  assert.equal(r.report?.result, 'inconclusive', r.stdout + r.stderr);
  assert.equal(r.report.cleanup.result, 'leftovers');
  assert.ok(!r.calls.some((c) => c.includes('services delete')));
});

test('an unreadable cluster stops the run before anything changes', async () => {
  for (const [s, ...extra] of [['B4', '--pr', '7'], ['B8', '--pr', '8', '--apply', '--delete'], ['B10', '--pr', '7,8', '--delete', '--accept', 'B1,B2,B3,B4,B8']]) {
    const r = await run([s, '--cloud', 'gcp', '--live', '--merge', ...extra], { unreadable: ['kubectl'] });
    assert.equal(r.report?.result, 'inconclusive', r.stdout + r.stderr);
    assert.ok(!r.calls.some((c) => MUTATING.test(c)), r.calls.join('\n'));
  }
});

test('B10 does not start without the evidence of the other scenarios', async () => {
  const r = await run(['B10', '--cloud', 'gcp', '--live', '--merge', '--delete', '--pr', '7,8']);
  assert.match(r.stdout, /evidence is not complete for B1, B2, B3, B4, B8/);
  assert.ok(!r.calls.some((c) => MUTATING.test(c)));
});
