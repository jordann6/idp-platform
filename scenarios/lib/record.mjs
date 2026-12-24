// The recording of one run. Every reading is kept, a failed read included,
// because a read that failed must never look like an empty answer.
//
//   run.json        what was run and when
//   obs.jsonl       { at, source, ok, data | error }
//   polls.jsonl     { at, ready, row }, HTTP codes, 0 for no answer
//   logs/<n>.json   { complete, lines: [{ at, text }] }, never shortened
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const lines = (path) => (existsSync(path)
  ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const byTime = (a, b) => Date.parse(a.at) - Date.parse(b.at);

export class Recording {
  constructor(dir) { Object.assign(this, { dir, obs: [], polls: [], logs: {} }); }

  static create(dir, run) {
    mkdirSync(join(dir, 'logs'), { recursive: true });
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
    r.logs = {};
    if (existsSync(join(dir, 'logs'))) {
      for (const f of readdirSync(join(dir, 'logs'))) {
        r.logs[f.replace(/\.json$/, '')] = JSON.parse(readFileSync(join(dir, 'logs', f), 'utf8'));
      }
    }
    return r;
  }

  save() { writeFileSync(join(this.dir, 'run.json'), `${JSON.stringify(this.run, null, 2)}\n`); }

  observe(source, reading, at = new Date().toISOString()) {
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
