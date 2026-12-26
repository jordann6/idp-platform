// Runs the harness in a folder of its own, with only stand-ins on PATH for the
// tools that could reach anything real.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { validate } from '../lib/report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const V1 = `sha256:${'a'.repeat(64)}`;
export const V2 = `sha256:${'b'.repeat(64)}`;
export const MUTATING = /pr merge|pr create|update-branch|annotate|patch|run deploy|delete|register|run-task|stop-task|containerapp create|push|worktree add -q -b/;
// How many runs at once. Too many, and slow processes look like poll gaps.
export const PARALLEL = Math.max(4, Math.min(12, Math.round(cpus().length * 1.5)));

const states = new Map();
let server;
let url;
export async function start() {
  server = createServer(async (req, res) => {
    const [, key, ...path] = req.url.split('/');
    const s = states.get(key);
    // At zero until the first request, which every request then waits for.
    if (s.config.wakesIn) { s.awakeAt ??= Date.now() + s.config.wakesIn; await new Promise((r) => { setTimeout(r, s.awakeAt - Date.now()); }); }
    const p = path.join('/');
    const merged = existsSync(join(s.dir, 'merged-7')) ? (Date.now() - Number(readFileSync(join(s.dir, 'merged-7'), 'utf8'))) / 1000 : -1;
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (p.startsWith('throwaway/')) {
      if (merged < 0) return send(200, {});
      s.old = (s.old ?? 0) + 1;
      return send(s.old <= (s.config.oldWorks ?? 0) ? 200 : 500, {});
    }
    // Down for a number of answers, not for a time a slow poller could miss.
    if (merged > 0.5 && (s.down ??= s.config.down ?? 0) > 0) { s.down -= 1; return send(503, {}); }
    if (req.method === 'POST') { s.rows.push(s.config.wrongRow ? 'other' : `${s.config.scenario}-${s.config.cloud}`.toLowerCase()); return send(201, { id: s.rows.length }); }
    if (p.startsWith('items/')) return send(200, { id: Number(p.slice(6)), name: s.rows[Number(p.slice(6)) - 1] });
    return send(200, { status: 'ready' });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  url = `http://127.0.0.1:${server.address().port}`;
}
export function stop() { server.closeAllConnections(); server.close(); }

// signal is [pattern in the calls, signal name, 'group']. With group it goes to
// the whole process group of the runner, as a Ctrl-C in a terminal does. env is
// added to the runner's otherwise empty environment. change is [pattern, more
// config], for something that goes wrong from one call on.
export async function run(args, config = {}, { signal, prepare, then, change, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-live-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  mkdirSync(join(dir, 'tmp'));
  mkdirSync(join(dir, 'aws-golden-path-copilot'));
  for (const tool of ['gh', 'git', 'kubectl', 'gcloud', 'aws', 'az', 'terraform', 'cosign', 'python3', 'node']) {
    writeFileSync(join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${join(here, 'fake-cli.mjs')}" ${tool} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const cloud = args[args.indexOf('--cloud') + 1];
  const full = { url: `${url}/${basename(dir)}`, scenario: args[0], cloud, ...config };
  states.set(basename(dir), { dir, rows: ['v1'], config: full });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(full));
  const out = join(dir, 'out');
  prepare?.(out);
  const calls = () => (existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean) : []);
  let r;
  const setConfig = (more) => { writeFileSync(join(dir, 'config.new'), JSON.stringify({ ...full, ...more })); renameSync(join(dir, 'config.new'), join(dir, 'config.json')); };
  const go = (argv, more = env, stopAt = r ? undefined : signal, turn = r ? undefined : change) => new Promise((resolve) => {
    const first = calls().length;
    let watch;
    const child = spawn(process.execPath, [join(here, 'harness.mjs'), ...argv, '--out', out],
      { detached: true, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, TMPDIR: join(dir, 'tmp'), FAKE_STATE: dir, ...more }, timeout: 240000, killSignal: 'SIGKILL' });
    const said = { stdout: '', stderr: '' };
    for (const s of ['stdout', 'stderr']) child[s].on('data', (d) => { said[s] += d; });
    child.on('close', (code, by) => { clearInterval(watch); resolve({ code: code ?? by, ...said }); });
    // Looked for only among the calls of this run.
    const [pattern, then] = stopAt ? [stopAt[0], () => process.kill(stopAt[2] === 'group' ? -child.pid : child.pid, stopAt[1])] : turn ? [turn[0], () => setConfig(turn[1])] : [];
    if (pattern) watch = setInterval(() => { if (calls().slice(first).some((c) => pattern.test(c))) { clearInterval(watch); then(); } }, 15);
  });
  r = await go(args);
  const read = () => {
    r.calls = calls();
    const reports = join(out, 'reports');
    r.files = existsSync(reports) ? readdirSync(reports).filter((f) => f.includes(cloud) && /\d{8}T/.test(f)) : [];
    // By when the file was written. The clock in a report is measured again by
    // every process, so two quick runs can carry their times in the wrong order.
    const mine = r.files.filter((f) => f.endsWith('.json')).sort((a, b) => statSync(join(reports, a)).mtimeMs - statSync(join(reports, b)).mtimeMs).map((f) => JSON.parse(readFileSync(join(reports, f), 'utf8')));
    r.report = mine.at(-1);
    for (const x of mine) assert.deepEqual(validate(x), []);
    r.markdown = r.files.filter((f) => f.endsWith('.md')).map((f) => readFileSync(join(reports, f), 'utf8')).join('\n');
    const rec = join(out, 'recordings');
    [r.recording] = existsSync(rec) ? readdirSync(rec) : [];
    if (r.recording) r.run = JSON.parse(readFileSync(join(rec, r.recording, 'run.json'), 'utf8'));
  };
  read();
  Object.assign(r, { dir, out, again: async (argv, more, extra, stopAt) => { if (more) setConfig(more); const x = await go(argv, extra, stopAt); Object.assign(r, x); read(); return r; } });
  r.changes = r.calls.filter((c) => MUTATING.test(c));
  r.check = (name) => r.report?.checks.find((c) => c.name === name)?.result;
  r.why = `${r.stdout}\n${r.stderr}\n${JSON.stringify(r.report?.checks.filter((c) => c.result !== 'pass'), null, 1)}`;
  await then?.(r);
  return r;
}

export const ONLY_PAGE = ['pipeline health gate', 'service page'];
export const open = (r) => r.report.checks.filter((c) => c.result !== 'pass').map((c) => c.name).sort();
