// The steps of each scenario. The plan prints this list and a live run walks
// the same list, so the plan cannot promise something else.
//
// A step is { needs, text, run }. needs names the flag that allows it, or is
// null for a step that only reads.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { flagName, sleep } from './exec.mjs';
import * as cluster from './cluster.mjs';
import * as github from './github.mjs';
import { CLOUDS, inventory, retained, sizeOf } from './clouds.mjs';
import { databaseOf, deploy, digestOf, field, rotate } from './change.mjs';
import { judge, RETRY_WATCH, sameDigest } from './judge.mjs';

const now = () => new Date().toISOString();
const code = (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(5000) }).then(async (r) => ({ status: r.status, body: await r.text() }), () => ({ status: 0, body: '' }));

// Runs until the returned stop is awaited. An error ends the loop with a
// failed reading, never in silence.
function loop(ctx, seconds, body) {
  let on = true;
  const done = (async () => {
    while (on && !ctx.aborted) {
      try { await body(); } catch (e) { ctx.rec.observe('runner', { ok: false, error: e.message }); }
      await sleep(seconds);
    }
  })();
  const stop = async () => { on = false; await done; };
  ctx.loops.push(stop);
  return stop;
}

async function until(ctx, minutes, test) {
  const end = Date.now() + minutes * 60e3;
  while (Date.now() < end) {
    if (ctx.aborted) throw new Error('stopped by the operator');
    if (test()) return true;
    await sleep(2);
  }
  return false;
}

const newest = (ctx, source) => ctx.rec.obs.filter((o) => o.source === source).at(-1);
const ready = (ctx, digest) => {
  const c = newest(ctx, 'cloud');
  return c?.ok && Date.parse(c.at) > Date.parse(ctx.rec.run.mergedAt) && c.data.latest === c.data.ready && c.data.settled !== false
    && c.data.latest !== ctx.rec.run.revisionBefore && (!digest || sameDigest(c.data.digest, digest));
};
const released = (ctx) => { const c = newest(ctx, 'claim'); return c?.ok && c.data.ready === 'True' && c.data.release?.status === 'True'; };

const baseline = {
  needs: null, text: 'Read the claim, the cloud and row 1. Stop if the service is not healthy or cannot be read',
  async run(ctx) {
    const [c, s] = await Promise.all([cluster.claim(ctx.target), ctx.cloud.state(ctx.target)]);
    if (!c.ok) throw new Error('the claim cannot be read');
    if (!s.ok) throw new Error('the cloud cannot be read');
    if (!s.data.ready || s.data.latest !== s.data.ready) throw new Error('the cloud does not show a settled, ready revision');
    ctx.url = c.data.url;
    ctx.rec.run.revisionBefore = s.data.ready;
    const row = await code(`${ctx.url}/items/${ctx.rowId}`);
    if (row.status !== 200) throw new Error(`row ${ctx.rowId} does not read back, HTTP ${row.status}`);
    ctx.rec.save();
  },
};

const watch = {
  needs: null, text: 'Poll the service and row 1 every 2 seconds, and read the claim and the cloud every 3 seconds, until the scenario ends',
  async run(ctx) {
    ctx.stopPolls = loop(ctx, 2, async () => {
      const at = now();
      const [a, b] = await Promise.all([code(`${ctx.url}/healthz/ready`), code(`${ctx.url}/items/${ctx.rowId}`)]);
      ctx.rec.poll({ at, ready: a.status, row: b.status });
    });
    loop(ctx, 3, async () => {
      // The cloud first. If it is read after the claim, a release that ends
      // between the two reads would hide a claim that spoke too early.
      ctx.rec.observe('cloud', await ctx.cloud.state(ctx.target));
      ctx.rec.observe('claim', await cluster.claim(ctx.target));
    });
  },
};

const openPr = (text, make) => ({
  needs: 'openPr', text, skip: (ctx) => ctx.prs.length > 0,
  async run(ctx) { ctx.prs.push(await github.openPr(ctx, make(ctx))); ctx.say(`opened PR ${ctx.prs.at(-1)}`); },
});

const mergeStep = (text, files, flags = 'merge') => ({
  needs: flags, text,
  async run(ctx) {
    const { mergedAt, commit } = await github.merge(ctx, ctx.prs.shift(), files(ctx.target));
    ctx.rec.run.commit = commit;
    ctx.rec.run.mergedAt ??= mergedAt;
    ctx.lastMerge = mergedAt;
    ctx.rec.save();
    await cluster.refresh(ctx);
  },
});
const webserviceFiles = (t) => [cluster.claimPath(t), cluster.entityPath(t)];

const digestFromPr = {
  needs: null, text: 'Read the digest the pull request asks for, and compare it with --digest',
  async run(ctx) {
    const text = await github.prFile(ctx.prs[0], cluster.claimPath(ctx.target));
    ctx.rec.run.requestedDigest = digestOf(text);
    if (ctx.digest && ctx.digest !== ctx.rec.run.requestedDigest) throw new Error('the pull request asks for another digest than --digest');
    ctx.rec.run.sizeRequested = field(text, 'size');
    ctx.rec.save();
  },
};

const deployPr = (label) => openPr(`Open the two-file pull request for --digest (${label})`, (ctx) => ({
  title: `Deploy ${ctx.target.app} for ${ctx.target.team} at ${ctx.digest.slice(0, 19)} (${label})`, body: `Scenario run ${ctx.rec.run.runId}. The same two-file change the Backstage deploy template makes.`,
  branch: `scenario-${ctx.rec.run.runId}`.toLowerCase(),
  edit(f) {
    const out = deploy(f.get(cluster.claimPath(ctx.target)), f.get(cluster.entityPath(ctx.target)), ctx.digest, ctx.size);
    f.set(cluster.claimPath(ctx.target), out.claim);
    f.set(cluster.entityPath(ctx.target), out.entity);
  },
}));

const waitReady = {
  needs: null, text: 'Wait up to 20 minutes for the cloud to show a new ready revision on the digest, then for the claim to agree',
  async run(ctx) {
    await until(ctx, 20, () => ready(ctx, ctx.rec.run.requestedDigest) && released(ctx));
  },
};

const readRow = {
  needs: null, text: 'Read row 1 back',
  async run(ctx) {
    const r = await code(`${ctx.url}/items/${ctx.rowId}`);
    ctx.rec.observe('row', r.status ? { ok: true, data: { op: 'read', id: ctx.rowId, status: r.status } } : { ok: false, error: 'no answer' });
  },
};

const writeRow = {
  needs: 'apply', text: 'Write one new row and read it back',
  async run(ctx) {
    if (ctx.live !== true || !ctx.allow.apply) throw new Error('refused, writing a row needs --live and --apply');
    const name = `${ctx.rec.run.scenario}-${ctx.target.cloud}`.toLowerCase();
    const w = await code(`${ctx.url}/items`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    if (w.status !== 201) { ctx.rec.observe('row', { ok: w.status > 0, data: { op: 'write', status: w.status, name }, error: 'no answer' }); return; }
    const { id } = JSON.parse(w.body);
    ctx.rec.observe('row', { ok: true, data: { op: 'write', id, name, status: 201 } });
    const r = await code(`${ctx.url}/items/${id}`);
    ctx.rec.observe('row', { ok: r.status > 0, data: { op: 'read', id, status: r.status, name: r.status === 200 ? JSON.parse(r.body).name : null }, error: 'no answer' });
  },
};

const settle = async (ctx, source, ask, tries = 1) => {
  let r;
  for (let i = 0; i < tries; i += 1) { r = await ask(); if (r.ok) break; await sleep(5); }
  ctx.rec.observe(source, r);
  return r;
};

const evidenceGate = {
  needs: null, text: 'Stop unless B1, B2, B3, B4 and B8 have a report for this cloud that is not inconclusive, or --accept names the scenario',
  async run(ctx) { const gaps = missingEvidence(ctx.reports, ctx.target.cloud, ctx.accept); if (gaps.length) throw new Error(`no removal, the evidence is not complete for ${gaps.join(', ')}`); },
};
export function missingEvidence(dir, cloud, accept = []) {
  const reports = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))) : [];
  return ['B1', 'B2', 'B3', 'B4', 'B8'].filter((s) => {
    const last = reports.filter((r) => r.cloud === cloud && r.scenario === s).sort((a, b) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt)).at(-1);
    return !accept.includes(s) && (!last || last.result === 'inconclusive');
  });
}

const goneTest = (o) => o.ok && o.data.items.length === 0;
const managed = (t) => cluster.names(['managed', '-n', t.team]);

const retire = (what, files) => openPr(`Open the pull request that removes the ${what} claim and its catalog entry`, (ctx) => ({
  title: `Retire the ${what} for ${ctx.target.team} (B10)`, body: `Scenario run ${ctx.rec.run.runId}.`, branch: `scenario-${ctx.rec.run.runId}-${what}`.toLowerCase(),
  edit(f) { files(ctx.target).forEach((p) => f.remove(p)); },
}));

export const STEPS = {
  B1: [
    { needs: null, text: 'Read the digest and size from the claim in the pull request the Backstage templates opened', run: digestFromPr.run },
    mergeStep('Wait for the required checks, merge the pull request, and ask Argo to look now', (t) => [...webserviceFiles(t), ...cluster.databasePaths(t)]),
    {
      needs: null, text: 'Wait up to 40 minutes for the cloud to show the first ready revision',
      async run(ctx) {
        loop(ctx, 5, async () => {
          ctx.rec.observe('cloud', await ctx.cloud.state(ctx.target));
          ctx.rec.observe('claim', await cluster.claim(ctx.target));
          ctx.rec.observe('database', await cluster.database(ctx.target));
        });
        await until(ctx, 40, () => ready(ctx, ctx.rec.run.requestedDigest) && released(ctx));
        ctx.url = newest(ctx, 'claim')?.data?.url;
      },
    },
    {
      needs: null, text: 'Read the repository, region, connection Secret key names, secret store, app identity and PolicyReports',
      async run(ctx) {
        const t = ctx.target;
        await settle(ctx, 'repository', () => cluster.repository(t, ctx.rec.run.requestedDigest));
        await settle(ctx, 'region', async () => { const r = await ctx.cloud.regionOf(t); return r.ok ? { ok: true, data: { expected: ctx.cloud.region, actual: r.data } } : r; });
        await settle(ctx, 'connection-secret', () => cluster.connectionKeys(t));
        await settle(ctx, 'store', async () => { const r = await ctx.cloud.storeVersion(t); return r.ok ? { ok: true, data: { versions: r.data ? 1 : 0 } } : r; });
        await settle(ctx, 'identity', () => ctx.cloud.identity(t));
        await settle(ctx, 'policy', () => cluster.policy(t));
      },
    },
    writeRow,
  ],
  B2: [
    deployPr('B2 healthy deploy'), digestFromPr, baseline,
    { needs: null, text: 'Read the running size', async run(ctx) { ctx.sizeBefore = await ctx.cloud.runtimeSize(ctx.target); } },
    watch,
    mergeStep('Wait for the required checks, merge the pull request, and ask Argo to look now', webserviceFiles),
    waitReady, readRow,
    {
      needs: null, text: 'Read the running size again and compare it with the size table in the Composition',
      async run(ctx) {
        const r = await ctx.cloud.runtimeSize(ctx.target);
        ctx.rec.observe('size', r.ok && ctx.sizeBefore.ok ? { ok: true, data: { before: ctx.sizeBefore.data, runtime: r.data, matches: r.data === sizeOf(ctx.target.cloud, ctx.rec.run.sizeRequested) } } : { ok: false, error: 'size not readable' });
      },
    },
    {
      needs: null, text: 'On Azure and GCP, stop polling, wait up to 30 minutes for zero instances, then send one request',
      async run(ctx) {
        await ctx.stopPolls();
        ctx.rec.run.pollsUntil = ctx.rec.polls.at(-1).at;
        if (ctx.target.cloud === 'aws') return;
        const end = Date.now() + 30 * 60e3;
        while (Date.now() < end && !ctx.aborted) {
          const r = ctx.rec.observe('scale', await ctx.cloud.instances(ctx.target));
          if (r.ok && r.data.instances === 0) break;
          await sleep(30);
        }
        const r = await fetch(`${ctx.url}/healthz/ready`, { signal: AbortSignal.timeout(90000) }).then((x) => x.status, () => 0);
        ctx.rec.observe('wake', { ok: r > 0, data: { status: r }, error: 'no answer' });
      },
    },
  ],
  B3: [
    deployPr('B3 broken release'), digestFromPr, baseline, watch,
    mergeStep('Wait for the required checks, merge the broken release, and ask Argo to look now', webserviceFiles),
    {
      needs: null, text: `Watch for ${RETRY_WATCH / 60 + 1} minutes after the merge, longer than one provider retry, and save the app log in full as soon as it shows the failure`,
      async run(ctx) {
        const end = Date.parse(ctx.rec.run.mergedAt) + (RETRY_WATCH + 60) * 1000;
        let found = false;
        while (Date.now() < end) {
          if (ctx.aborted) throw new Error('stopped by the operator');
          if (!found) {
            const log = await ctx.cloud.appLog(ctx.target, ctx.rec.run.mergedAt);
            const data = log.ok ? log.data ?? { complete: log.complete, lines: log.lines } : null;
            if (data?.lines.length) { ctx.rec.log('app', data); found = data.lines.some((l) => l.text.includes('23502')); }
          }
          await sleep(20);
        }
      },
    },
    { needs: null, text: 'Count the provider updates in the cloud audit log', async run(ctx) { await settle(ctx, 'writes', () => ctx.cloud.writes(ctx.target, ctx.rec.run.mergedAt), 3); } },
  ],
  B4: [
    deployPr('B4 rollback'), digestFromPr,
    {
      needs: null, text: 'Read the claim and the cloud. The previous release must still answer row 1',
      async run(ctx) {
        const [c, s] = await Promise.all([cluster.claim(ctx.target), ctx.cloud.state(ctx.target)]);
        if (!c.ok || !s.ok) throw new Error('the claim or the cloud cannot be read');
        ctx.url = c.data.url;
        ctx.rec.run.revisionBefore = s.data.latest;
        ctx.rec.save();
      },
    },
    watch,
    mergeStep('Wait for the required checks, merge the rollback, and ask Argo to look now', webserviceFiles),
    waitReady, readRow,
  ],
  B8: [
    openPr('Open the pull request that raises credentialGeneration by one', (ctx) => ({
      title: `Rotate the ${ctx.target.database} credential for ${ctx.target.team} (B8)`, body: `Scenario run ${ctx.rec.run.runId}. No manual step follows the merge.`,
      branch: `scenario-${ctx.rec.run.runId}`.toLowerCase(),
      edit(f) { const [p] = cluster.databasePaths(ctx.target); f.set(p, rotate(f.get(p)).claim); },
    })),
    baseline,
    {
      needs: null, text: 'Read the current generation and secret version, and check that the pull request raises it by one',
      async run(ctx) {
        const [p] = cluster.databasePaths(ctx.target);
        const want = Number(field(await github.prFile(ctx.prs[0], p), 'credentialGeneration'));
        const have = Number(field(await github.mainFile(p), 'credentialGeneration') ?? 1);
        if (want !== have + 1) throw new Error('the pull request does not raise credentialGeneration by one');
        ctx.rec.run.generation = want;
        const v = await ctx.cloud.proof.pin(ctx.target);
        if (!v.ok) throw new Error('the current secret version cannot be read');
        ctx.oldVersion = v.data;
        ctx.rec.save();
      },
    },
    {
      needs: 'apply', text: 'Start the old-password proof on the current secret version. Stop here unless it logs in',
      async run(ctx) {
        const r = await ctx.cloud.proof.login(ctx, ctx.oldVersion, 'before');
        ctx.rec.observe('old-password', { ok: r.ok, data: r.data, error: r.error });
        if (!r.ok || r.data.succeeded < 1) throw new Error('the old password did not log in before the rotation, so nothing was merged');
      },
    },
    watch,
    {
      needs: null, text: 'Record the password, database user, secret store and status generations until the end',
      async run(ctx) {
        const g = ctx.rec.run.generation;
        const once = async () => {
          // Last step first. A step seen as done was then done before the
          // earlier steps were read, so parallel progress cannot look like a
          // wrong order.
          const db = await cluster.database(ctx.target);
          const store = await ctx.cloud.storeVersion(ctx.target);
          const user = await ctx.cloud.databaseGeneration(ctx.target, g - 1, ctx.rec.run.startedAt);
          const password = await cluster.passwordGeneration(ctx.target);
          const bad = [db, store, user, password].find((r) => !r.ok);
          ctx.rec.observe('rotation', bad ? { ok: false, error: bad.error } : { ok: true, data: { password: password.data, databaseUser: user.data, store: store.data === ctx.oldVersion ? g - 1 : g, status: db.data.generation } });
        };
        await once();
        if (!newest(ctx, 'rotation').ok) throw new Error('the rotation state cannot be read, so nothing was merged');
        loop(ctx, 1, once);
      },
    },
    mergeStep('Wait for the required checks, merge the rotation, and ask Argo to look now', (t) => cluster.databasePaths(t)),
    {
      needs: null, text: 'Wait up to 25 minutes for the new generation and a new ready revision',
      async run(ctx) { await until(ctx, 25, () => ready(ctx, null) && released(ctx) && newest(ctx, 'rotation')?.data?.status === ctx.rec.run.generation); },
    },
    readRow, writeRow,
    {
      needs: 'apply', text: 'Try the old password again and save the full log before searching it',
      async run(ctx) {
        const r = await ctx.cloud.proof.login(ctx, ctx.oldVersion, 'after');
        ctx.rec.log('old-password', { complete: r.complete ?? false, lines: r.lines ?? [] });
        ctx.rec.observe('old-password', { ok: r.ok, data: r.data, error: r.error });
      },
    },
    {
      needs: 'delete', text: 'Remove the throwaway proof, only if the old-password evidence is complete',
      async run(ctx) {
        ctx.rec.run.finishedAt = now();
        const proof = judge(ctx.rec).checks.find((c) => c.name === 'old password refused');
        if (proof?.result === 'not-observed') throw new Error('the old-password evidence is not complete, so the throwaway stays');
        await ctx.cloud.proof.remove(ctx);
      },
    },
  ],
  B10: [
    evidenceGate,
    {
      needs: null, text: 'Record the sync policy, the retention policy and what exists now',
      async run(ctx) {
        const s = await cluster.syncPolicy(ctx.target);
        const before = await managed(ctx.target);
        if (!s.ok || !before.ok) throw new Error('the cluster cannot be read, so nothing was removed');
        ctx.policy = s.data.policy;
        ctx.rec.run.deletionPolicy = field(await github.mainFile(cluster.databasePaths(ctx.target)[0]), 'deletionPolicy');
        if (ctx.cloud.accountOf) ctx.target.account = await ctx.cloud.accountOf(ctx.target);
        ctx.rec.save();
      },
    },
    retire('service', webserviceFiles),
    mergeStep('Merge the service retirement', webserviceFiles, ['merge', 'delete']),
    {
      needs: null, text: 'Wait up to 15 minutes until the WebService is gone. A read that fails is not gone',
      async run(ctx) {
        let r = { ok: false };
        for (let i = 0; i < 180 && !goneTest(r) && !ctx.aborted; i += 1) { await sleep(5); r = await cluster.names(['webservice', '-n', ctx.target.team]); }
        if (!goneTest(r)) throw new Error('the service is not confirmed gone, so the database stays');
      },
    },
    retire('database', cluster.databasePaths),
    mergeStep('Merge the database retirement', cluster.databasePaths, ['merge', 'delete']),
    {
      needs: 'delete', text: 'Wait for Argo to read OutOfSync, then run one sync with prune',
      async run(ctx) {
        ctx.rec.run.databaseMergedAt = ctx.lastMerge;
        ctx.rec.save();
        let s;
        for (let i = 0; i < 60; i += 1) { s = await cluster.syncPolicy(ctx.target); if (s.ok && s.data.status === 'OutOfSync') break; await sleep(4); }
        if (!s.ok || s.data.status !== 'OutOfSync') throw new Error('Argo never read OutOfSync');
        await cluster.pruneOnce(ctx);
      },
    },
    {
      needs: null, text: 'Wait up to 25 minutes until no claim and no managed resource is left, then list the cloud and run the orphan check',
      async run(ctx) {
        const t = ctx.target;
        for (let i = 0; i < 300 && !ctx.aborted; i += 1) {
          const c = ctx.rec.observe('claims', await cluster.names(['webservice,database', '-n', t.team]));
          const m = ctx.rec.observe('managed', await managed(t));
          if (goneTest(c) && goneTest(m)) break;
          await sleep(5);
        }
        await settle(ctx, 'inventory', () => inventory(t), 3);
        if (ctx.rec.run.deletionPolicy === 'Retain') await settle(ctx, 'retained', () => retained(t), 3);
        await settle(ctx, 'sync-policy', async () => { const s = await cluster.syncPolicy(t); return s.ok ? { ok: true, data: { unchanged: s.data.policy === ctx.policy } } : s; }, 3);
        await settle(ctx, 'orphans', () => cluster.orphans(), 2);
      },
    },
  ],
};

const stub = { needs: null, text: 'Nothing to run yet. The report says inconclusive and why', async run() {} };
for (const s of ['B5', 'B6', 'B9']) STEPS[s] = [stub];

// Walks the steps. A step whose flag was not given stops the run, whatever the
// command line already checked.
export async function runSteps(ctx, steps) {
  for (const [i, step] of steps.entries()) {
    if (needsOf(step).includes('openPr') && step.skip?.(ctx)) continue;
    ctx.say(`${i + 1}/${steps.length} ${step.text}`);
    try {
      if (ctx.aborted) throw new Error('stopped by the operator');
      const refused = needsOf(step).filter((f) => ctx.live !== true || ctx.allow[f] !== true);
      if (refused.length) throw new Error(`refused, this step needs --live and ${refused.map(flagName).join(' and ')}`);
      await step.run(ctx);
    } catch (e) {
      ctx.rec.run.stopped = `stopped at step ${i + 1}, ${e.message}`;
      ctx.say(ctx.rec.run.stopped);
      break;
    }
  }
  for (const stop of ctx.loops) await stop();
}

export const needsOf = (step) => (step.needs === null ? [] : [].concat(step.needs));

// Every flag the run will need, checked before the first step, so a run never
// stops half way for a missing one.
export function flagsFor(scenario, prs) {
  const open = prs.length === 0;
  return [...new Set(STEPS[scenario].flatMap(needsOf))].filter((f) => f !== 'openPr' || open);
}

export async function databaseName(t) {
  const { readFile } = await import('node:fs/promises');
  const local = await readFile(join(github.ROOT, cluster.claimPath(t)), 'utf8').catch(() => null);
  return databaseOf(local ?? await github.mainFile(cluster.claimPath(t)));
}
export { CLOUDS };
