// Every outside command goes through read() or act(). read() is for commands
// that change nothing. act() refuses unless the run is live, carries the flag
// that kind of change needs, and has not been stopped.
import { execFile } from 'node:child_process';

// message is a fixed sentence that may go into a report. detail may hold raw
// output, so it stays in the local recording.
export class Stop extends Error {
  constructor(message, detail) { super(message); this.detail = detail; }
}

// The script and the adapters must read the same account.
export const awsEnv = () => ({ AWS_PROFILE: process.env.AWS_PROFILE ?? 'mgmt' });

function run(cmd, args, { timeout = 30, input, cwd, env, detached } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeout * 1000, maxBuffer: 256 * 1024 * 1024, cwd, detached, env: { ...process.env, ...env } }, (e, stdout, stderr) => {
      if (e) resolve({ ok: false, error: e.killed ? `${cmd} gave no answer in ${timeout}s` : (stderr || e.message).trim(), out: stdout });
      else resolve({ ok: true, out: stdout, err: stderr.trim() });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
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

// Detached, so a Ctrl-C in the terminal does not cut a change in half.
export async function act(ctx, flag, cmd, args, { removesOwnThrowaway, ...options } = {}) {
  gate(ctx, flag, { removesOwnThrowaway });
  const r = await run(cmd, args, { timeout: 120, detached: true, ...options });
  if (!r.ok) throw new Stop(`${cmd} refused or failed a change, the details are in the local recording`, `${cmd} ${args.slice(0, 4).join(' ')}. ${r.error}`);
  return r.out;
}
