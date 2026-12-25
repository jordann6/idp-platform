// The recording of one run. Every reading is kept, a failed read included,
// because a read that failed must never look like an empty answer.
//
//   run.json        what was run and when, the clock difference, the throwaways
//   obs.jsonl       { at, source, ok, data | error }
//   polls.jsonl     { at, ready, row }, HTTP codes, 0 for no answer
//   logs/<n>.json   { complete, lines: [{ at, text, revision? }] }, never shortened
//
// A recording holds raw errors and real identifiers. It is not safe to publish.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NOTICE = 'This folder is a raw recording. It holds account, project and subscription IDs, host names, user names and full error texts.\nIt is NOT safe to publish. The files in reports/ are masked and scanned.\n';
const lines = (path) => (existsSync(path)
  ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const byTime = (a, b) => Date.parse(a.at) - Date.parse(b.at);

// All times in a recording are GitHub's. offsetMs is GitHub minus this Mac.
export const clock = { offsetMs: 0 };
export const now = () => new Date(Date.now() + clock.offsetMs).toISOString();

export class Recording {
  constructor(dir) { Object.assign(this, { dir, obs: [], polls: [], logs: {} }); }

  static create(dir, run) {
    mkdirSync(join(dir, 'logs'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'NOT-SAFE-TO-PUBLISH.txt'), NOTICE);
    const r = new Recording(dir);
    r.run = run;
    r.save();
    return r;
  }

  static load(dir) {
    const r = new Recording(dir);
    r.run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    r.obs = lines(join(dir, 'obs.jsonl')).sort(byTime);
    r.polls = lines(join(dir, 'polls.jsonl')).sort(byTime);
    if (existsSync(join(dir, 'logs'))) {
      for (const f of readdirSync(join(dir, 'logs'))) {
        r.logs[f.replace(/\.json$/, '')] = JSON.parse(readFileSync(join(dir, 'logs', f), 'utf8'));
      }
    }
    // A run that was killed has no end. Its last entry is the end, and it did
    // not get through its steps.
    if (!r.run.finishedAt) r.run.stopped ??= 'the run was killed before it ended';
    r.run.finishedAt ??= [r.run.startedAt, r.obs.at(-1)?.at, r.polls.at(-1)?.at].filter(Boolean).sort().at(-1);
    return r;
  }

  // Written aside and renamed, so a kill in between leaves the old file.
  save() {
    writeFileSync(join(this.dir, 'run.json.new'), `${JSON.stringify(this.run, null, 2)}\n`);
    renameSync(join(this.dir, 'run.json.new'), join(this.dir, 'run.json'));
  }

  observe(source, reading, at = now()) {
    this.obs.push({ at, source, ...reading });
    appendFileSync(join(this.dir, 'obs.jsonl'), `${JSON.stringify({ at, source, ...reading })}\n`);
    return reading;
  }

  poll(entry) {
    this.polls.push(entry);
    appendFileSync(join(this.dir, 'polls.jsonl'), `${JSON.stringify(entry)}\n`);
  }

  log(name, log) {
    this.logs[name] = log;
    writeFileSync(join(this.dir, 'logs', `${name}.json`), `${JSON.stringify(log)}\n`);
  }
}
