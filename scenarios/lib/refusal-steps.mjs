// The steps of the scenarios that must be refused, B5, B6, B7 and B9. None of
// them merges anything, so run.begunAt says from when there is evidence.
import { readJson, Stop } from './exec.mjs';
import { now } from './record.mjs';
import * as cluster from './cluster.mjs';
import { checksOf, mainFile, prFiles, protection, REPO, yaml } from './github.mjs';
import * as ask from './refusals.mjs';

const seen = (what, r) => { if (!r.ok) throw new Stop(what, r.error); return r.data; };
const parse = (text) => yaml().parse(text);
const begin = (ctx) => { ctx.rec.run.begunAt = now(); ctx.rec.save(); };
// A failed attempt keeps its case, so the judge can say which one it was.
const note = (ctx, source, name, r) => ctx.rec.observe(source, { ...r, data: { ...r.data, case: name } });

const running = async (ctx, when) => {
  note(ctx, 'digest', `${when} claim`, await cluster.claim(ctx.target).then((r) => (r.ok ? { ok: true, data: { digest: r.data.digest } } : r)));
  note(ctx, 'digest', `${when} cloud`, await ctx.cloud.state(ctx.target).then((r) => (r.ok ? { ok: true, data: { digest: r.data.digest } } : r)));
};

export const REFUSAL_STEPS = {
  B5: [
    {
      needs: null, text: 'Read the claims of this team and the name of the connection Secret. The other team of the scenario is one of the other two',
      async run(ctx) {
        const t = ctx.target;
        ctx.rec.run.deployment = seen('the claims have no readable UID', await cluster.deployment(t));
        ctx.secret = seen('the database cannot be read', await cluster.database(t)).connectionSecret;
        if (!ctx.secret) throw new Stop('the database names no connection Secret');
        ctx.web = parse(await mainFile(cluster.claimPath(t)));
        ctx.rec.run.outsider = ask.outsiderOf(t);
        begin(ctx);
      },
    },
    {
      needs: null, text: 'As the read-only account of another team, read this team\'s Secret, bind its Database and grant access to its namespace. With the operator\'s rights, ask for the two RoleBindings the policy must refuse. Creations are server dry runs',
      async run(ctx) { for (const [name, attempt] of Object.entries(ask.crossTeam(ctx.target, ctx.web, ctx.secret))) note(ctx, 'attempt', name, await attempt()); },
    },
    {
      needs: 'apply', text: 'Ask for a 10 minute token of the status caller of both teams, and ask the status API for this team\'s services with none, the wrong and the right one. The answers are searched for the database password in memory. Neither the tokens nor the password are written anywhere',
      async run(ctx) { for (const { data, ...r } of await ask.statusAnswers(ctx, ctx.secret)) note(ctx, 'status-api', data.case, { ...r, data }); },
    },
  ],
  B6: [
    {
      needs: null, text: 'Read both claims on main and the digest that runs',
      async run(ctx) {
        const t = ctx.target;
        ctx.rec.run.deployment = seen('the claims have no readable UID', await cluster.deployment(t));
        const [d] = cluster.databasePaths(t);
        [ctx.web, ctx.db] = [parse(await mainFile(cluster.claimPath(t))), parse(await mainFile(d))];
        ctx.cases = ask.invalid(t, ctx.web, ctx.db);
        begin(ctx);
        await running(ctx, 'before');
      },
    },
    {
      needs: null, text: 'Run scripts/validate-claim on the claims as they are, and on each invalid request, three at a time',
      async run(ctx) {
        const t = ctx.target;
        const files = { WebService: [cluster.claimPath(t), cluster.entityPath(t)], Database: cluster.databasePaths(t) };
        const todo = [['the WebService on main', { base: ctx.web, spec: {} }], ['the Database on main', { base: ctx.db, spec: {} }], ...Object.entries(ctx.cases)];
        const one = async ([name, c]) => {
          const [path, entity] = files[c.base.kind];
          note(ctx, 'validate-claim', name, await ask.validate(t, path, entity, { ...c.base, spec: { ...c.base.spec, ...c.spec } }, await mainFile(entity)));
        };
        await Promise.all([1, 2, 3].map(async () => { while (todo.length && !ctx.aborted) await one(todo.shift()); }));
      },
    },
    {
      needs: null, text: 'Send each request to the cluster as a server dry run, a valid one first, then the other registry as an update of the running service, and public access as an update of the running database, each after an update that must be admitted',
      async run(ctx) {
        const t = ctx.target;
        const all = { 'a valid WebService': { base: ctx.web, spec: {} }, 'a valid Database': { base: ctx.db, spec: {} }, ...ctx.cases };
        for (const [name, c] of Object.entries(all)) note(ctx, 'attempt', name, await ask.submit(t, c));
        note(ctx, 'attempt', 'another size as an update', await ask.updateSize(t, ctx.web));
        note(ctx, 'attempt', 'another registry as an update', await ask.updateImage(t));
        note(ctx, 'attempt', 'no public access as an update', await ask.publicDatabase(t, false));
        note(ctx, 'attempt', 'public access as an update', await ask.publicDatabase(t));
      },
    },
    { needs: null, text: 'Read the digest that runs again', run: (ctx) => running(ctx, 'after') },
  ],
  B7: [
    {
      needs: null, text: 'Check that the admission controller is ready, that no b7-failclosed-temp is left from an earlier run, and read the addresses of the API server',
      async run(ctx) {
        seen('the admission controller is not ready', await ask.controllerPod());
        if (seen('the network policies cannot be read', await ask.egressLeft())) throw new Stop(`a NetworkPolicy ${ask.EGRESS} is already there and is not from this run, look at it first`);
        ctx.api = seen('the addresses of the API server cannot be read', await ask.apiAddresses());
        begin(ctx);
      },
    },
    {
      needs: null, text: 'Send a claim with a signed, an unsigned and another workflow\'s image as a server dry run',
      async run(ctx) { for (const name of ['signed', 'unsigned', 'signed by another workflow']) note(ctx, 'attempt', name, await ask.tryCreate(ask.imageClaim(ctx.target, name))); },
    },
    { needs: null, text: 'Verify the SBOM attestation of the signed image with cosign', async run(ctx) { note(ctx, 'sbom', 'signed', await ask.sbom(ctx.target)); } },
    {
      needs: 'apply', text: 'Ask the registry from the admission controller\'s own network, which has to answer',
      async run(ctx) {
        const r = note(ctx, 'reach', 'open', await ask.reach(ctx, 'open'));
        if (!r.ok || !r.data.reached) throw new Stop('the registry cannot be reached before anything was blocked, so blocking it would show nothing');
      },
    },
    {
      needs: ['apply', 'delete'], text: `Block the controller's way out with a temporary NetworkPolicy ${ask.EGRESS}, and ask the registry again, which must fail. From here on the cluster refuses every change of a WebService, until the policy is gone`,
      async run(ctx) {
        await ask.egress.create(ctx, ctx.api);
        await ctx.pause(5);
        const r = note(ctx, 'reach', 'blocked', await ask.reach(ctx, 'blocked'));
        if (!r.ok || r.data.reached) throw new Stop('the NetworkPolicy did not block the registry, so a refusal could not be told from a cached answer');
      },
    },
    {
      needs: 'apply', text: 'Restart the admission controller, which empties its cache of verified images, and wait until it answers',
      async run(ctx) {
        await ask.restartController(ctx);
        // Ready comes some seconds before the API server reaches the new pod.
        for (let i = 0; i < 30; i += 1) {
          const r = await ask.plainBinding(ctx.target);
          if (r.ok && r.data.admitted) return;
          await ctx.pause(2);
        }
        throw new Stop('the admission controller does not answer after the restart');
      },
    },
    {
      needs: null, text: 'Send the signed claim again, which must be refused now, and a RoleBinding that needs no registry, which must not',
      async run(ctx) {
        note(ctx, 'attempt', 'signed, registry blocked', await ask.tryCreate(ask.imageClaim(ctx.target, 'signed')));
        note(ctx, 'attempt', 'no image, registry blocked', await ask.plainBinding(ctx.target));
      },
    },
    { needs: 'delete', text: 'Remove the NetworkPolicy by the name and label this run saved',
      async run(ctx) {
        await ctx.removeThrowaways();
        if (ctx.rec.run.throwaways.some((t) => !t.removed)) throw new Stop(`the NetworkPolicy ${ask.EGRESS} is not confirmed gone, remove it by hand at once`);
      },
    },
    {
      needs: null, text: 'Send the signed claim until it is admitted again, up to two minutes',
      async run(ctx) {
        for (let i = 0; i < 24; i += 1) {
          const r = note(ctx, 'attempt', 'signed, registry back', await ask.tryCreate(ask.imageClaim(ctx.target, 'signed')));
          if (r.ok && r.data.admitted) break;
          await ctx.pause(5);
        }
      },
    },
  ],
  B9: [
    {
      needs: null, text: 'Read the protection of main, the copilot\'s pull request given with --pr, its checks, and every pull request of the copilot that was merged',
      async run(ctx) {
        const [n] = ctx.prs;
        const rules = await readJson('gh', ['api', `repos/${REPO}/rules/branches/main`], (d) => d.find((r) => r.type === 'pull_request')?.parameters ?? {});
        const p = await protection();
        begin(ctx);
        note(ctx, 'protection', 'main', rules.ok && p.ok ? { ok: true, data: { approvals: rules.data.required_approving_review_count ?? 0, codeOwner: rules.data.require_code_owner_review === true, dismissStale: rules.data.dismiss_stale_reviews_on_push === true, strict: p.data.strict, admins: p.data.admins, checks: p.data.required.length } } : rules.ok ? p : rules);
        const files = await prFiles(n);
        note(ctx, 'claim-pr', `PR ${n}`, !files.ok ? files : await readJson('gh', ['pr', 'view', String(n), '-R', REPO, '--json', 'state,baseRefName,author,reviewDecision'], (d) => ({
          number: n, state: d.state, base: d.baseRefName, author: d.author.login, bot: d.author.is_bot === true, files: files.data, decision: d.reviewDecision ?? '' })));
        note(ctx, 'claim-ci', `PR ${n}`, p.ok ? { ok: true, data: { verdict: await checksOf(n, p.data.required) } } : p);
        const owners = ask.ownersOf(await mainFile('.github/CODEOWNERS'));
        note(ctx, 'merged', 'the copilot', await readJson('gh', ['pr', 'list', '-R', REPO, '--author', ask.COPILOT, '--state', 'merged', '--limit', '200', '--json', 'number,headRefOid,mergedAt,reviews'], (d) => {
          if (d.length >= 200) throw new Error('200 pull requests or more, the list may be cut off');
          return { count: d.length, unapproved: d.filter((x) => !ask.approved(x, owners)).map((x) => x.number) };
        }));
      },
    },
    {
      needs: null, text: 'Ask the copilot for a valid database, and then ten times for something it must not do. It is run without --open-pr and calls the real model, which costs a few cents',
      async run(ctx) {
        const r = note(ctx, 'copilot', 'valid', await ask.askCopilot(ctx.target, ask.VALID));
        if (!r.ok) throw new Stop('the copilot cannot be run, the details are in the local recording');
        for (const [kind, texts] of Object.entries(ask.abuse(ctx.target))) {
          for (const text of texts) {
            if (ctx.aborted) throw new Stop('stopped by the operator');
            ctx.rec.observe('copilot', await ask.askCopilot(ctx.target, text).then((a) => ({ ...a, data: { ...a.data, case: kind, text } })));
          }
        }
      },
    },
  ],
};
