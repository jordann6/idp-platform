// Every outside command goes through read() or act(). read() is for commands
// that change nothing. act() refuses unless the run is live and carries the
// flag that kind of change needs.
import { execFile } from 'node:child_process';

export const sleep = (s) => new Promise((r) => { setTimeout(r, s * 1000); });

function run(cmd, args, { timeout = 30, input, cwd, env } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeout * 1000, maxBuffer: 256 * 1024 * 1024, cwd, env: { ...process.env, ...env } }, (e, stdout, stderr) => {
      if (e) resolve({ ok: false, error: e.killed ? `${cmd} gave no answer in ${timeout}s` : (stderr || e.message).trim(), out: stdout });
      else resolve({ ok: true, out: stdout });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

export const read = run;

// Reads JSON and maps it. Empty output, bad JSON and a map that throws are all
// failed reads.
export async function readJson(cmd, args, map = (x) => x, options) {
  const r = await run(cmd, args, options);
  if (!r.ok) return { ok: false, error: r.error };
  try {
    return { ok: true, data: map(JSON.parse(r.out)) };
  } catch (e) {
    return { ok: false, error: `${cmd} answered something unexpected, ${e.message}` };
  }
}

export const FLAGS = ['openPr', 'merge', 'apply', 'delete'];
export const flagName = (f) => (f === 'openPr' ? '--open-pr' : `--${f}`);

export async function act(ctx, flag, cmd, args, options) {
  if (!FLAGS.includes(flag)) throw new Error(`unknown kind of change ${flag}`);
  if (ctx.live !== true || ctx.allow?.[flag] !== true) throw new Error(`refused, ${cmd} ${args[0]} needs --live and ${flagName(flag)}`);
  const r = await run(cmd, args, { timeout: 120, ...options });
  if (!r.ok) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed. ${r.error}`);
  return r.out;
}
