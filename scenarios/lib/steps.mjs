// The steps of each scenario. The plan prints this list and a live run walks
// the same list, so the plan cannot promise something else.
//
// A step is { needs, text, run }. needs names the flags that allow it, or is
// null for a step that only reads.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { flagName, gate, Stop } from './exec.mjs';
import * as cluster from './cluster.mjs';
import * as github from './github.mjs';
import { after, before, CLOUDS, sizeOf } from './clouds.mjs';
import { deploy, field, rotate } from './change.mjs';
import { cloudServes, failureAt, judge } from './judge.mjs';
import { REFUSAL_STEPS } from './refusal-steps.mjs';
import { egress } from './refusals.mjs';
import { now } from './record.mjs';

const parse = (text) => github.yaml().parse(text);
const code = (url, options) => fetch(url, { signal: AbortSignal.timeout(5000), ...options }).then(async (r) => ({ status: r.status, body: await r.text() }), () => ({ status: 0, body: '' }));
// A service at zero answers only once it runs again, 9.2s on Azure on
// 2026-12-26. So the first request after a quiet time gets longer. The polls
// keep their 5s, because a slow answer there is a finding.
const asleep = () => ({ signal: AbortSignal.timeout(90000) });
const tries = (ctx, n) => Math.ceil(n * ctx.limits.patience);
const seen = (ctx, what, r) => { if (!r.ok) throw new Stop(what, r.error); return r.data; };

// Runs until the returned stop is awaited, or the run is stopped. An error is
// a failed reading, never silence.
function loop(ctx, seconds, body) {
  let on = true;
  const done = (async () => {
    while (on && !ctx.aborted) {
      try { await body(); } catch (e) { ctx.rec.observe('runner', { ok: false, error: e.message }); }
      try { await ctx.pause(seconds); } catch { break; }
    }
  })();
  const stop = async () => { on = false; await done; };
  ctx.loops.push(stop);
  return stop;
}

// pause throws once the run is stopped, so no wait outlives a stop.
async function until(ctx, minutes, test) {
  for (let left = minutes * 60 * ctx.limits.patience; left > 0; left -= 2) {
    if (test()) return true;
    await ctx.pause(2);
  }
  return false;
}

const newest = (ctx, source) => ctx.rec.obs.filter((o) => o.source === source).at(-1);
const ready = (ctx, digest) => {
  const c = newest(ctx, 'cloud');
  return c?.ok && Date.parse(c.at) > Date.parse(ctx.rec.run.mergedAt) && cloudServes(c.data, digest, ctx.rec.run.revisionBefore);
};
const released = (ctx) => { const c = newest(ctx, 'claim'); return c?.ok && c.data.ready === 'True' && c.data.release?.status === 'True'; };
// The checker writes up to a minute after Azure changed.
const checked = (ctx) => ctx.target.cloud !== 'azure' || (newest(ctx, 'checker')?.data?.state === 'ready' && newest(ctx, 'checker').data.latest === newest(ctx, 'cloud')?.data?.latest);

async function readAll(ctx) {
  // The cloud first, then the claim. The judge holds a claim reading against
  // the next cloud reading, so the order cannot blame an honest claim.
  ctx.rec.observe('cloud', await ctx.cloud.state(ctx.target));
  ctx.rec.observe('claim', await cluster.claim(ctx.target));
  if (ctx.target.cloud === 'azure') ctx.rec.observe('checker', await cluster.releaseState(ctx.target));
}

const baseline = (healthy) => ({
  needs: null, text: `Read the claim, the cloud and the earlier row. Stop if ${healthy ? 'the release is not healthy or ' : ''}anything cannot be read`,
  async run(ctx) {
    const c = seen(ctx, 'the claim cannot be read', await cluster.claim(ctx.target));
    const s = seen(ctx, 'the cloud cannot be read', await ctx.cloud.state(ctx.target));
    if (healthy && (!s.ready || s.latest !== s.ready)) throw new Stop('the cloud does not show a settled, ready revision');
    ctx.url = c.url;
    ctx.rec.run.known.APP_HOST = new URL(c.url).hostname;
    ctx.rec.run.revisionBefore = healthy ? s.ready : s.latest;
    ctx.rec.run.deployment = seen(ctx, 'the claims have no readable UID', await cluster.deployment(ctx.target));
    const row = await code(`${ctx.url}/items/${ctx.rowId}`, asleep());
    if (row.status !== 200) throw new Stop(`row ${ctx.rowId} does not read back, HTTP ${row.status}`);
    ctx.rec.save();
  },
});

const watch = {
  needs: null, text: 'Poll the service and the earlier row every 2 seconds, and read the claim and the cloud every 3 seconds, until the scenario ends',
  async run(ctx) {
    ctx.stopPolls = loop(ctx, 2, async () => {
      const at = now();
      const [a, b] = await Promise.all([code(`${ctx.url}/healthz/ready`), code(`${ctx.url}/items/${ctx.rowId}`)]);
      ctx.rec.poll({ at, ready: a.status, row: b.status });
    });
    loop(ctx, 3, () => readAll(ctx));
  },
};

const openPr = (text, what) => ({
  needs: 'openPr', text, skip: (ctx) => ctx.prs.length > 0,
  async run(ctx) {
    const { title, slug, expect } = what(ctx);
    ctx.prs.push(await github.openPr(ctx, { title, body: `Scenario run ${ctx.rec.run.runId}.`, branch: `scenario-${ctx.rec.run.runId}-${slug}`.toLowerCase(), expect }));
    ctx.say(`opened PR ${ctx.prs.at(-1)}`);
  },
});

async function mergeNext(ctx, expect, keys) {
  const { mergedAt, commit } = await github.merge(ctx, ctx.prs.shift(), expect, keys.at);
  Object.assign(ctx.rec.run, { [keys.at]: mergedAt, [keys.commit]: commit });
  delete ctx.rec.run.merging;
  ctx.rec.save();
  await cluster.refresh(ctx);
}

// The exact content each pull request has to have, computed from main.
const deployment = (ctx) => async (main) => {
  const [c, e] = [cluster.claimPath(ctx.target), cluster.entityPath(ctx.target)];
  const out = deploy(await main(c), await main(e), ctx.digest, ctx.size);
  return { [c]: out.claim, [e]: out.entity };
};
const rotation = (ctx) => async (main) => { const [p] = cluster.databasePaths(ctx.target); return { [p]: rotate(await main(p)).claim }; };
const removal = (paths) => async () => Object.fromEntries(paths.map((p) => [p, null]));

// The first claims come from the Backstage templates, so there is nothing on
// main to compute them from. Their files, team, cloud and names are checked.
const firstClaims = (ctx) => async (main, head, files) => {
  const t = ctx.target;
  const allowed = { [cluster.claimPath(t)]: ['WebService', t.app], [cluster.databasePaths(t)[0]]: ['Database', t.database], [cluster.entityPath(t)]: null, [cluster.databasePaths(t)[1]]: null };
  const out = {};
  for (const p of files) {
    if (!(p in allowed)) throw new Stop(`the pull request also changes ${p}`);
    out[p] = await head(p);
    if (allowed[p] === null) continue;
    const d = parse(out[p]);
    const [kind, name] = allowed[p];
    if (d.kind !== kind || d.metadata.name !== name || d.metadata.namespace !== t.team || d.spec.crossplane?.compositionSelector?.matchLabels?.['platform.jordandesigns.io/cloud'] !== t.cloud) throw new Stop(`${p} is not the expected ${kind} claim`);
    if (kind === 'WebService' && d.spec.databaseRef?.name !== t.database) throw new Stop(`${p} does not name the database`);
  }
  return out;
};

const deployPr = (label) => openPr(`Open the two-file pull request for --digest (${label})`, (ctx) => ({
  title: `Deploy ${ctx.target.app} for ${ctx.target.team} at ${ctx.digest.slice(0, 19)} (${label})`, slug: 'deploy', expect: deployment(ctx) }));

const mergeDeploy = (what) => ({
  needs: 'merge', text: `Wait for the required checks, merge the ${what}, which must hold exactly the --digest change, and ask Argo to look now`,
  async run(ctx) {
    ctx.rec.run.requestedDigest = ctx.digest;
    await mergeNext(ctx, deployment(ctx), { at: 'mergedAt', commit: 'commit' });
  },
});

const waitReady = {
  needs: null, text: 'Wait up to 20 minutes for the cloud to show a new ready revision on the digest, and for the claim to agree',
  async run(ctx) { await until(ctx, 20, () => ready(ctx, ctx.rec.run.requestedDigest) && released(ctx) && checked(ctx)); },
};

const readRow = {
  needs: null, text: 'Read the earlier row back',
  async run(ctx) {
    const r = await code(`${ctx.url}/items/${ctx.rowId}`);
    ctx.rec.observe('row', r.status ? { ok: true, data: { op: 'read', id: ctx.rowId, status: r.status } } : { ok: false, error: 'no answer' });
  },
};

const writeRow = {
  needs: 'apply', text: 'Write one new row and read it back',
  async run(ctx) {
    const name = `${ctx.rec.run.scenario}-${ctx.target.cloud}`.toLowerCase();
    gate(ctx, 'apply');
    // In B1 nothing has asked the service for minutes. A read wakes it, because
    // a write that ran out of time may still have been stored.
    await code(`${ctx.url}/healthz/ready`, asleep());
    const w = await code(`${ctx.url}/items`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    if (w.status !== 201) { ctx.rec.observe('row', { ok: w.status > 0, data: { op: 'write', status: w.status, name }, error: 'no answer' }); return; }
    const { id } = JSON.parse(w.body);
    ctx.rec.observe('row', { ok: true, data: { op: 'write', id, name, status: 201 } });
    const r = await code(`${ctx.url}/items/${id}`);
    ctx.rec.observe('row', { ok: r.status > 0, data: { op: 'read', id, status: r.status, name: r.status === 200 ? JSON.parse(r.body).name : null }, error: 'no answer' });
  },
};

const settle = async (ctx, source, ask, times = 1) => {
  let r;
  for (let i = 0; i < times; i += 1) { r = await ask(); if (r.ok) break; await ctx.pause(5); }
  return ctx.rec.observe(source, r);
};

// Only a report of this same deployment counts, and an inconclusive one is no
// evidence. What the operator accepts is written into the report.
export function evidence(dir, run, accept = []) {
  const reports = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))) : [];
  const out = { missing: [], accepted: [], basedOn: [] };
  for (const s of ['B1', 'B2', 'B3', 'B4', 'B8']) {
    const mine = reports.filter((r) => r.cloud === run.cloud && r.scenario === s && r.environment === run.environment);
    const last = mine.filter((r) => run.deployment && r.deployment === run.deployment).sort((a, b) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt)).at(-1);
    if (last && last.result !== 'inconclusive') out.basedOn.push({ scenario: s, runId: last.runId, result: last.result });
    else if (accept.includes(s)) out.accepted.push({ scenario: s, reason: last ? `its last report, run ${last.runId}, is inconclusive` : mine.length ? 'its reports are about another deployment of the service' : 'there is no report' });
    else out.missing.push(s);
  }
  return out;
}

const gone = (r) => r.ok && r.data.items.length === 0;

export async function waitGone(ctx) {
  for (let i = 0; i < tries(ctx, 300); i += 1) {
    const c = await cluster.names(ctx.target.team, 'webservice,database');
    const m = ctx.rec.observe('managed', await cluster.names(ctx.target.team, 'managed'));
    if (gone(c) && gone(m)) break;
    await ctx.pause(5);
  }
}

// Reads only. Also what the finish command runs again.
export async function lastLook(ctx) {
  const t = ctx.target;
  ctx.rec.observe('claims', await cluster.names(t.team, 'webservice,database'));
  ctx.rec.observe('managed', await cluster.names(t.team, 'managed'));
  const names = ctx.rec.obs.find((o) => o.source === 'inventory-before' && o.ok).data.names;
  await settle(ctx, 'inventory', () => after(t, names), 3);
  await settle(ctx, 'sync-policy', async () => { const s = await cluster.syncPolicy(t); return s.ok ? { ok: true, data: { unchanged: s.data.policy === ctx.rec.run.syncPolicy } } : s; }, 3);
  await settle(ctx, 'orphans', () => cluster.orphans(t, ctx.rec.run.commit, ctx.rec.run.githubLogin), 3);
}

const proofComplete = (ctx) => {
  ctx.rec.run.finishedAt = now();
  return judge(ctx.rec, ctx.rec.run.known, ctx.limits).checks.some((c) => c.name === 'old password refused' && c.result !== 'not-observed');
};

// Removes what this run wrote down before creating it, by exact name, and
// nothing else. Allowed after a stop too.
export async function removeThrowaways(ctx) {
  for (const t of (ctx.rec.run.throwaways ?? []).filter((x) => !x.removed)) {
    try {
      const kind = t.kind === 'NetworkPolicy' ? egress : ctx.cloud.proof;
      const find = async () => { const r = await kind.find(t); if (!r.ok) throw new Stop(`the ${t.kind} list cannot be read`, r.error); return r.data; };
      let found = await find();
      // A create that failed or was cut off can still show up. Not ctx.pause,
      // which ends at a stop.
      if (!found.length && !t.made && !t.arn) ctx.say(`the create of ${t.kind} ${t.name} did not finish, looking for it for two minutes`);
      for (let i = 0; i < tries(ctx, 24) && !found.length && !t.made && !t.arn; i += 1) {
        await new Promise((r) => { setTimeout(r, 5000 * ctx.limits.pace); });
        found = await find();
      }
      for (const x of new Set(found)) {
        // While the NetworkPolicy is there no WebService can change, so one
        // lost connection must not leave it. A minute of tries.
        for (let i = 1; ; i += 1) {
          try { await kind.drop(ctx, t, x); break; } catch (e) {
            if (kind !== egress || i >= 6) throw e;
            // It went, and only the answer was lost.
            if (!(await find().catch(() => [x])).length) break;
          }
          await new Promise((r) => { setTimeout(r, 10000 * ctx.limits.pace); });
        }
      }
      t.removed = true;
      ctx.rec.save();
    } catch (e) {
      ctx.rec.observe('runner', { ok: false, error: `${e.message}. ${e.detail ?? ''}` });
      ctx.say(`${t.kind} ${t.name} may still be there, remove it by hand${t.kind === 'NetworkPolicy' ? `, kubectl -n kyverno delete networkpolicy ${t.name}` : ''}`);
    }
  }
}

const retire = (what, paths) => openPr(`Open the pull request that deletes the ${what} claim and its catalog entry`, (ctx) => ({
  title: `Retire the ${what} for ${ctx.target.team} (B10)`, slug: `retire-${what}`, expect: removal(paths(ctx.target)) }));
const webserviceFiles = (t) => [cluster.claimPath(t), cluster.entityPath(t)];

export const STEPS = {
  ...REFUSAL_STEPS,
  B1: [
    {
      needs: 'merge', text: 'Merge the claim pull requests the Backstage templates opened, after checking their files, team, cloud and names',
      async run(ctx) { while (ctx.prs.length) await mergeNext(ctx, firstClaims(ctx), { at: 'claimsMergedAt', commit: 'claimsCommit' }); },
    },
    {
      needs: null, text: 'Wait up to 40 minutes for the database and the first release, and up to 30 more for CI to publish the service\'s own image',
      async run(ctx) {
        let c;
        for (let i = 0; i < tries(ctx, 480); i += 1) { c = await cluster.claim(ctx.target); if (c.ok && c.data.release?.status === 'True') break; await ctx.pause(5); }
        const s = seen(ctx, 'the cloud cannot be read after the first release', await ctx.cloud.state(ctx.target));
        if (!c.ok || c.data.release?.status !== 'True') throw new Stop('the first release did not finish in 40 minutes');
        ctx.url = c.data.url;
        ctx.rec.run.known.APP_HOST = new URL(c.data.url).hostname;
        ctx.rec.run.revisionBefore = s.latest;
        ctx.rec.run.deployment = seen(ctx, 'the claims have no readable UID', await cluster.deployment(ctx.target));
        let d;
        for (let i = 0; i < tries(ctx, 180); i += 1) { d = await cluster.publishedDigest(ctx.target); if (d.ok) break; await ctx.pause(10); }
        ctx.digest = seen(ctx, 'CI published no image', d);
      },
    },
    openPr('Open the two-file pull request that deploys the published image', (ctx) => ({ title: `Deploy ${ctx.target.app} for ${ctx.target.team} at ${ctx.digest.slice(0, 19)} (B1)`, slug: 'deploy', expect: deployment(ctx) })),
    { ...mergeDeploy('deploy pull request'), text: 'Wait for the required checks, merge that deploy, and ask Argo to look now' },
    {
      needs: null, text: 'Wait up to 20 minutes for the cloud to show a new ready revision on that image, and for the claim to agree',
      async run(ctx) {
        loop(ctx, 5, async () => { await readAll(ctx); ctx.rec.observe('database', await cluster.database(ctx.target)); });
        await until(ctx, 20, () => ready(ctx, ctx.digest) && released(ctx) && checked(ctx));
      },
    },
    {
      needs: null, text: 'Read the repository, region, connection Secret key names, secret store, app identity and PolicyReports',
      async run(ctx) {
        const t = ctx.target;
        await settle(ctx, 'repository', () => cluster.repository(t, ctx.digest));
        await settle(ctx, 'region', async () => {
          const [want, have] = [await cluster.mappedRegion(t), await ctx.cloud.regionsOf(t)];
          return want.ok && have.ok ? { ok: true, data: { expected: want.data, actual: have.data } } : want.ok ? have : want;
        });
        await settle(ctx, 'connection-secret', () => cluster.connectionKeys(t));
        await settle(ctx, 'store', async () => { const r = await ctx.cloud.storeVersion(t); return r.ok ? { ok: true, data: { versions: r.data ? 1 : 0 } } : r; });
        await settle(ctx, 'identity', () => ctx.cloud.identity(t));
        // The reports controller writes a report some time after the resource.
        for (let i = 0; i < tries(ctx, 30); i += 1) {
          const r = await settle(ctx, 'policy', () => cluster.policy(t));
          if (r.ok && !r.data.missing.length) break;
          await ctx.pause(10);
        }
      },
    },
    writeRow,
  ],
  B2: [
    deployPr('B2 healthy deploy'), baseline(true),
    { needs: null, text: 'Read the running size', async run(ctx) { ctx.sizeBefore = await ctx.cloud.runtimeSize(ctx.target); } },
    watch, mergeDeploy('deploy and size change'), waitReady, readRow,
    {
      needs: null, text: 'Read the running size again and compare it with the size table in the Composition',
      async run(ctx) {
        const r = await ctx.cloud.runtimeSize(ctx.target);
        ctx.rec.observe('size', r.ok && ctx.sizeBefore.ok ? { ok: true, data: { before: ctx.sizeBefore.data, runtime: r.data, matches: r.data === sizeOf(ctx.target.cloud, ctx.size) } } : { ok: false, error: 'size not readable' });
      },
    },
    {
      needs: null, text: 'On Azure and GCP, stop polling, wait up to 30 minutes for zero instances, then send one request',
      async run(ctx) {
        await ctx.stopPolls();
        ctx.rec.run.pollsUntil = ctx.rec.polls.at(-1).at;
        if (ctx.target.cloud === 'aws') return;
        for (let i = 0; i < tries(ctx, 60); i += 1) {
          const r = ctx.rec.observe('scale', await ctx.cloud.instances(ctx.target));
          if (r.ok && r.data.instances === 0) break;
          await ctx.pause(30);
        }
        const r = await code(`${ctx.url}/healthz/ready`, asleep());
        ctx.rec.observe('wake', { ok: r.status > 0, data: { status: r.status }, error: 'no answer' });
      },
    },
  ],
  B3: [
    deployPr('B3 broken release'), baseline(true), watch, mergeDeploy('broken release'),
    {
      needs: null, text: 'Watch until the release has failed, up to 25 minutes, and then 15 minutes more for a second provider update. Save the app log in full as soon as it shows the failure',
      async run(ctx) {
        let found = false;
        let failed;
        for (let waited = 0; ; waited += 10) {
          if (!found) {
            const log = await ctx.cloud.appLog(ctx.target, ctx.rec.run.mergedAt);
            if (log.ok && log.data.lines.length) { ctx.rec.log('app', log.data); found = log.data.lines.some((l) => l.text.includes('23502')); }
          }
          failed ??= failureAt(ctx.rec.obs, ctx.rec.run);
          if (failed ? Date.parse(now()) - Date.parse(failed) > (ctx.limits.retryWatch + 5 * ctx.limits.pace) * 1000 : waited > 25 * 60 * ctx.limits.patience) break;
          await ctx.pause(10);
        }
        ctx.rec.run.watchEnd = now();
        await ctx.stopPolls();
        ctx.rec.run.pollsUntil = ctx.rec.polls.at(-1).at;
        ctx.rec.save();
      },
    },
    {
      needs: null, text: 'Read the cloud audit log until its newest entry is later than the end of the watch and its known lag has passed, up to 25 minutes',
      async run(ctx) {
        for (let waited = 0; waited <= ctx.limits.auditWait; waited += 30) {
          const [at, end] = [now(), Date.parse(ctx.rec.run.watchEnd)];
          const r = ctx.rec.observe('writes', await ctx.cloud.audit(ctx.target, ctx.rec.run.mergedAt), at);
          if (r.ok && Date.parse(r.data.newestAt) > end && Date.parse(at) - end >= ctx.limits.auditLag[ctx.target.cloud] * 1000) break;
          await ctx.pause(30);
        }
      },
    },
  ],
  B4: [deployPr('B4 rollback'), baseline(false), watch, mergeDeploy('rollback'), waitReady, readRow],
  B8: [
    openPr('Open the pull request that raises credentialGeneration by one', (ctx) => ({ title: `Rotate the ${ctx.target.database} credential for ${ctx.target.team} (B8)`, slug: 'rotate', expect: rotation(ctx) })),
    baseline(true),
    {
      needs: null, text: 'Read the current generation and secret version',
      async run(ctx) {
        ctx.rec.run.generation = rotate(await github.mainFile(cluster.databasePaths(ctx.target)[0])).generation;
        ctx.oldVersion = seen(ctx, 'the current secret version cannot be read', await ctx.cloud.proof.pin(ctx.target));
        ctx.rec.save();
      },
    },
    {
      needs: 'apply', text: 'Start the old-password proof on the current secret version. Stop here unless it logs in',
      async run(ctx) {
        const r = await ctx.cloud.proof.login(ctx, ctx.oldVersion, 'before');
        ctx.rec.observe('old-password', { ok: r.ok, data: r.data, error: r.error });
        if (!r.ok || r.data.succeeded < 1) throw new Stop('the old password did not log in before the rotation, so nothing was merged', r.error);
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
          const failed = [db, store, user, password].find((r) => !r.ok);
          ctx.rec.observe('rotation', failed ? { ok: false, error: failed.error } : { ok: true, data: { password: password.data, databaseUser: user.data, store: store.data === ctx.oldVersion ? g - 1 : g, status: db.data.generation } });
        };
        await once();
        if (!newest(ctx, 'rotation').ok) throw new Stop('the rotation state cannot be read, so nothing was merged');
        loop(ctx, 1, once);
      },
    },
    {
      needs: 'merge', text: 'Wait for the required checks, merge the rotation, which must change only credentialGeneration, and ask Argo to look now',
      run: (ctx) => mergeNext(ctx, rotation(ctx), { at: 'mergedAt', commit: 'commit' }),
    },
    {
      needs: null, text: 'Wait up to 25 minutes for the new generation and a new ready revision',
      async run(ctx) { await until(ctx, 25, () => ready(ctx, null) && released(ctx) && checked(ctx) && newest(ctx, 'rotation')?.data?.status === ctx.rec.run.generation); },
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
      needs: 'delete', text: 'Remove the throwaway proof by the names this run saved, only if the old-password evidence is complete',
      async run(ctx) {
        if (!proofComplete(ctx)) throw new Stop('the old-password evidence is not complete, so the throwaway stays');
        await removeThrowaways(ctx);
      },
    },
  ],
  B10: [
    {
      needs: null, text: 'Find the service, database, secret and identity in the cloud by name, and the repository in GitHub and ECR Public, and read the sync and retention policy. Stop if one is missing or cannot be read',
      async run(ctx) {
        const t = ctx.target;
        const { run } = ctx.rec;
        run.deployment = seen(ctx, 'the claims cannot be read, so nothing was removed', await cluster.deployment(t));
        run.syncPolicy = seen(ctx, 'the Argo application cannot be read, so nothing was removed', await cluster.syncPolicy(t)).policy;
        seen(ctx, 'the managed resources cannot be read, so nothing was removed', await cluster.names(t.team, 'managed'));
        run.deletionPolicy = field(await github.mainFile(cluster.databasePaths(t)[0]), 'deletionPolicy');
        if (!['Delete', 'Retain'].includes(run.deletionPolicy)) throw new Stop('the claim on main names no deletionPolicy');
        run.githubLogin = seen(ctx, 'the GitHub login cannot be used, so nothing was removed', await cluster.githubLogin());
        const halves = seen(ctx, 'GitHub or ECR Public cannot be read, so nothing was removed', await cluster.halves(t, run.githubLogin));
        if (halves.length < 2) throw new Stop(`the repository was not found in ${['GitHub', 'ECR Public'].filter((h) => !halves.includes(h)).join(' and ')}, so its removal could not be shown and nothing was removed`);
        const names = await before(t);
        seen(ctx, 'the service, database, secret or identity was not found in the cloud, so nothing was removed', ctx.rec.observe('inventory-before', names.ok ? { ok: true, data: { ...names.data, halves } } : names));
        ctx.rec.save();
      },
    },
    {
      needs: null, text: 'Stop unless B1, B2, B3, B4 and B8 have a report about this deployment that is not inconclusive, or --accept names the scenario, which the report then says',
      async run(ctx) {
        const e = evidence(ctx.reports, ctx.rec.run, ctx.accept);
        if (e.missing.length) throw new Stop(`no removal, the evidence is not complete for ${e.missing.join(', ')}`);
        Object.assign(ctx.rec.run, { accepted: e.accepted, basedOn: e.basedOn });
        ctx.rec.save();
      },
    },
    retire('service', webserviceFiles),
    {
      needs: ['merge', 'delete'], text: 'Merge the service retirement, which must delete exactly its two files',
      run: (ctx) => { gate(ctx, 'delete'); return mergeNext(ctx, removal(webserviceFiles(ctx.target)), { at: 'mergedAt', commit: 'commit' }); },
    },
    {
      needs: null, text: 'Wait up to 15 minutes until the WebService is gone. A read that fails is not gone',
      async run(ctx) {
        let r = { ok: false };
        for (let i = 0; i < tries(ctx, 180) && !gone(r); i += 1) { await ctx.pause(5); r = await cluster.names(ctx.target.team, 'webservice'); }
        if (!gone(r)) throw new Stop('the service is not confirmed gone, so the database stays');
      },
    },
    retire('database', cluster.databasePaths),
    {
      needs: ['merge', 'delete'], text: 'Merge the database retirement, which must delete exactly its two files',
      run: (ctx) => { gate(ctx, 'delete'); return mergeNext(ctx, removal(cluster.databasePaths(ctx.target)), { at: 'databaseMergedAt', commit: 'commit' }); },
    },
    {
      needs: 'delete', text: 'Wait for Argo to read OutOfSync, then run one sync with prune',
      async run(ctx) {
        let s;
        for (let i = 0; i < tries(ctx, 60); i += 1) { s = await cluster.syncPolicy(ctx.target); if (s.ok && s.data.status === 'OutOfSync') break; await ctx.pause(4); }
        if (!s.ok || s.data.status !== 'OutOfSync') throw new Stop('Argo never read OutOfSync');
        await cluster.pruneOnce(ctx);
      },
    },
    {
      needs: null, text: 'Wait up to 25 minutes until no claim and no managed resource is left, then look for each of the four by name and run the orphan check on a fresh checkout of main',
      async run(ctx) {
        await waitGone(ctx);
        await lastLook(ctx);
      },
    },
    {
      needs: null, text: 'Say which halves of the service are left in GitHub and ECR Public. The runner never deletes them. After you did, the finish command judges the retirement',
      async run(ctx) {
        const o = newest(ctx, 'orphans');
        if (!o?.ok || !o.data.halves.length) return;
        const name = `${ctx.target.team}.${ctx.target.app}`;
        ctx.say(`PAUSE. ${name} is still in ${o.data.halves.join(' and ')}. By hand, gh repo delete idp-platform-apps/${name}, and make -C bootstrap/k3s ecr-public-clean SERVICE=${name}`);
        ctx.say(`then node scenarios/run.mjs finish ${ctx.rec.dir.split('/').at(-1)}`);
      },
    },
  ],
};

export const needsOf = (step) => (step.needs === null ? [] : [].concat(step.needs));

// Every flag the run will need, checked before the first step, so a run never
// stops half way for a missing one. B1 always opens its deploy itself.
export function flagsFor(scenario, prs) {
  const open = prs.length === 0 || scenario === 'B1';
  return [...new Set(STEPS[scenario].flatMap(needsOf))].filter((f) => f !== 'openPr' || open);
}

// Walks the steps. A step whose flag was not given stops the run, whatever the
// command line already checked.
export async function runSteps(ctx, steps) {
  ctx.removeThrowaways = () => removeThrowaways(ctx);
  for (const [i, step] of steps.entries()) {
    if (needsOf(step).includes('openPr') && step.skip?.(ctx)) continue;
    ctx.say(`${i + 1}/${steps.length} ${step.text}`);
    try {
      if (ctx.aborted) throw new Stop('stopped by the operator');
      const refused = needsOf(step).filter((f) => ctx.live !== true || ctx.allow[f] !== true);
      if (refused.length) throw new Stop(`refused, this step needs --live and ${refused.map(flagName).join(' and ')}`);
      await step.run(ctx);
    } catch (e) {
      // Only a Stop has a text that is safe to repeat. The rest stays here.
      ctx.rec.run.stopped = `stopped at step ${i + 1}, ${e instanceof Stop ? e.message : 'an unexpected error, the details are in the local recording'}`;
      ctx.rec.observe('runner', { ok: false, error: `${e.stack}\n${e.detail ?? ''}` });
      ctx.rec.save();
      ctx.say(ctx.rec.run.stopped);
      break;
    }
  }
  for (const stop of ctx.loops) await stop();
  // With nothing merged, or the proof done, the throwaway has no more use. It
  // stays while nobody knows whether the rotation was merged.
  const { run } = ctx.rec;
  if (run.merging) ctx.say(`look at PR ${run.merging.pr} on GitHub${run.scenario === 'B10' ? `, then node scenarios/run.mjs finish ${ctx.rec.dir.split('/').at(-1)}` : ''}`);
  if (!ctx.allow.delete || !run.throwaways?.some((t) => !t.removed)) return;
  if (run.merging) ctx.say('the throwaway stays, it may be needed to prove the rotation. The report names it');
  else if (!run.mergedAt || proofComplete(ctx)) await removeThrowaways(ctx);
}
export { CLOUDS };
