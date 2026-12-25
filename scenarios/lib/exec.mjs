// Every outside command goes through read() or act(). read() is for commands
// that change nothing. act() refuses unless the run is live, carries the flag
// that kind of change needs, and has not been stopped.
import { spawn } from 'node:child_process';

// message is a fixed sentence that may go into a report. detail may hold raw
// output, so it stays in the local recording.
export class Stop extends Error {
  constructor(message, detail) { super(message); this.detail = detail; }
}

// The script and the adapters must read the same account.
export const awsEnv = () => ({ AWS_PROFILE: process.env.AWS_PROFILE ?? 'mgmt' });

// Every child gets a process group of its own. A Ctrl-C in the terminal goes to
// the whole group of the runner, and must not cut a change in half. unsure
// means the child was ended before it could say what happened.
function run(cmd, args, { timeout = 30, input, cwd, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, detached: true, env: { ...process.env, ...env } });
    const [out, err] = [[], []];
    let late = false;
    let hard;
    const kill = (signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
    const timer = setTimeout(() => { late = true; kill('SIGTERM'); hard = setTimeout(kill, 5000, 'SIGKILL'); }, timeout * 1000);
    const end = (r) => { clearTimeout(timer); clearTimeout(hard); resolve(r); };
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.stdin.on('error', () => {});
    child.on('error', (e) => end({ ok: false, error: e.message, out: '' }));
    child.on('close', (code, signal) => {
      const [stdout, stderr] = [out, err].map((x) => Buffer.concat(x).toString());
      if (code === 0 && !late) end({ ok: true, code, out: stdout, err: stderr.trim() });
      else end({ ok: false, code: late ? null : code, unsure: late || signal !== null, error: late ? `${cmd} gave no answer in ${timeout}s` : stderr.trim() || `${cmd} ended with ${signal ?? code}`, out: stdout });
    });
    child.stdin.end(input ?? '');
  });
}

// strict is for "is it gone". kubectl and gcloud can print an error or a
// warning about a partial list and still exit 0, so then any word on stderr
// other than kubectl's own "No resources found" makes the read a failed one.
const NOTHING = /^No resources found(?: in [a-z0-9-]+ namespace)?\.?$/;
export async function read(cmd, args, { strict, ...options } = {}) {
  const r = await run(cmd, args, options);
  if (r.ok && strict && r.err && !NOTHING.test(r.err)) return { ok: false, error: `${cmd} ended well but said ${r.err}` };
  return r;
}

// Reads JSON and maps it. Empty output, bad JSON and a map that throws are all
// failed reads.
export async function readJson(cmd, args, map = (x) => x, options) {
  const r = await read(cmd, args, options);
  if (!r.ok) return { ok: false, error: r.error };
  try {
    return { ok: true, data: map(JSON.parse(r.out)) };
  } catch (e) {
    return { ok: false, error: `${cmd} answered something unexpected, ${e.message}` };
  }
}

export const FLAGS = ['openPr', 'merge', 'apply', 'delete'];
export const flagName = (f) => (f === 'openPr' ? '--open-pr' : `--${f}`);

// The last thing before any change. After a stop, only the removal of a
// throwaway this run created may still go on.
export function gate(ctx, flag, { removesOwnThrowaway = false } = {}) {
  if (!FLAGS.includes(flag)) throw new Error(`unknown kind of change ${flag}`);
  if (ctx.live !== true || ctx.allow?.[flag] !== true) throw new Stop(`refused, this change needs --live and ${flagName(flag)}`);
  if (ctx.aborted && !(removesOwnThrowaway && flag === 'delete')) throw new Stop('stopped by the operator');
}

// unsure on the Stop means the change may still have gone through.
export async function act(ctx, flag, cmd, args, { removesOwnThrowaway, ...options } = {}) {
  gate(ctx, flag, { removesOwnThrowaway });
  const r = await run(cmd, args, { timeout: 120, ...options });
  if (!r.ok) throw Object.assign(new Stop(`${cmd} refused or failed a change, the details are in the local recording`, `${cmd} ${args.slice(0, 4).join(' ')}. ${r.error}`), { unsure: r.unsure === true });
  return r.out;
}
