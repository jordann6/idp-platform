// What each cloud says about the running service. One adapter per cloud, the
// same questions. Readiness is decided here and nowhere else.
//
// "Is it gone" is always asked with a list, never with a describe that fails,
// so an expired login cannot look like an empty account.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, awsEnv, read, readJson, Stop } from './exec.mjs';
import * as cluster from './cluster.mjs';
import { ROOT } from './github.mjs';
import { now } from './record.mjs';

// { service: read, ... } to one answer, and one failed read fails them all.
const join4 = (rs) => Object.values(rs).find((r) => !r.ok) ?? { ok: true, data: Object.fromEntries(Object.entries(rs).map(([k, r]) => [k, r.data])) };
const GONE = { strict: true };

// The account that is logged in has to be the platform's own, as Terraform
// recorded it. Reading an empty wrong account would look like a clean one.
const outputs = new Map();
async function terraform(cloud, name) {
  const root = process.env.IDP_TERRAFORM_ROOT ?? ROOT;
  const key = `${cloud}/${name}`;
  if (!outputs.has(key)) outputs.set(key, await read('terraform', [`-chdir=${join(root, 'bootstrap', cloud, 'crossplane-auth')}`, 'output', '-raw', name], { env: awsEnv(), timeout: 60 }));
  const r = outputs.get(key);
  return r.ok && r.out.trim() ? { ok: true, data: r.out.trim() } : { ok: false, error: r.error ?? 'empty' };
}
const short = (s) => s?.split(/--|\//).at(-1);

// The size table lives in the Composition only, so it is read from there.
export function sizeOf(cloud, size) {
  const text = readFileSync(join(ROOT, 'crossplane', 'compositions', `xwebservice-${cloud}.yaml`), 'utf8');
  const pick = (name) => text.match(new RegExp(`\\$${name} := dict (.*?) \\}\\}`))[1].match(new RegExp(`"${size}" "?([^" ]+)"?`))[1];
  return `${pick('cpu')} cpu ${pick('mem')} memory`;
}

// What a B8 run starts beside the service. Its names all begin with this.
export const THROWAWAY = 'idp-throwaway-b8-';

// A ModifyRule event names the target groups the rule sends to. It belongs to
// another service only if it names some and none is this service's. An event
// that names none, or an unknown group of our own, counts.
export function ruleIsMine(text, group) {
  const named = text.match(/targetgroup\/[\w-]+\/[0-9a-f]+/g) ?? [];
  const mine = group?.match(/targetgroup\/[\w-]+\/[0-9a-f]+/)?.[0];
  return !mine || !named.length || named.includes(mine);
}

const aws = {
  a: (args, map, o) => readJson('aws', [...args, '--region', 'us-east-1', '--output', 'json'], map, { env: awsEnv(), ...o }),
  do: (ctx, flag, args, o) => act(ctx, flag, 'aws', [...args, '--region', 'us-east-1', '--output', 'json'], { env: awsEnv(), ...o }),
  cluster: 'idp-platform-us-east',
  async ids() {
    const want = await terraform('aws', 'provider_role_arn');
    if (!want.ok) return want;
    const have = await this.a(['sts', 'get-caller-identity'], (d) => d.Account);
    if (!have.ok) return have;
    return have.data === want.data.split(':')[4] ? { ok: true, data: { ACCOUNT_ID: have.data } } : { ok: false, error: 'the AWS login is another account than the platform uses' };
  },
  async service(t) {
    return this.a(['ecs', 'describe-services', '--cluster', this.cluster, '--services', t.service], (d) => {
      if (d.failures?.length || d.services.length !== 1) throw new Error('the service is not there');
      return d.services[0];
    });
  },
  taskDefinition(arn) { return this.a(['ecs', 'describe-task-definition', '--task-definition', arn], (d) => d.taskDefinition); },
  async state(t) {
    const s = await this.service(t);
    if (!s.ok) return s;
    const primary = s.data.deployments.find((d) => d.status === 'PRIMARY');
    const td = await this.taskDefinition(primary.taskDefinition);
    if (!td.ok) return td;
    return { ok: true, data: awsState(s.data.deployments, td.data.containerDefinitions[0].image.split('@')[1]) };
  },
  async runtimeSize(t) {
    const s = await this.service(t);
    const td = s.ok ? await this.taskDefinition(s.data.taskDefinition) : s;
    return td.ok ? { ok: true, data: `${td.data.cpu} cpu ${td.data.memory} memory` } : td;
  },
  // newestAt is the newest event of any kind. Events do not arrive in order, so
  // the judge also wants the read to be later than the log's known lag.
  async audit(t, since) {
    const events = (name, kind) => this.a(['cloudtrail', 'lookup-events', '--lookup-attributes', `AttributeKey=EventName,AttributeValue=${name}`, '--start-time', since],
      (d) => d.Events.map((e) => ({ at: new Date(e.EventTime).toISOString(), kind, text: e.CloudTrailEvent })), { timeout: 60 });
    const newest = await this.a(['cloudtrail', 'lookup-events', '--start-time', since, '--max-items', '1'], (d) => (d.Events[0] ? new Date(d.Events[0].EventTime).toISOString() : null), { timeout: 60 });
    const updates = await events('UpdateService', 'update');
    const rules = await events('ModifyRule', 'rule');
    const bad = [newest, updates, rules].find((r) => !r.ok);
    const own = await this.service(t);
    const group = own.data?.loadBalancers?.[0]?.targetGroupArn;
    const mine = bad ? [] : [...updates.data.filter((e) => new RegExp(`${t.service}(?![\\w-])`).test(e.text)), ...rules.data.filter((e) => ruleIsMine(e.text, group))];
    return bad ?? { ok: true, data: { complete: true, newestAt: newest.data, events: mine.map(({ at, kind }) => ({ at, kind })) } };
  },
  // A log stream names the task, and the task names its revision.
  async appLog(t, since) {
    const r = await this.a(['logs', 'filter-log-events', '--log-group-name', '/idp-platform/webservices/us-east', '--log-stream-name-prefix', `${t.team}/${t.app}`, '--start-time', String(Date.parse(since)), '--filter-pattern', '"Migration failed"'],
      (d) => ({ complete: !d.nextToken, lines: d.events.map((e) => ({ at: new Date(e.timestamp).toISOString(), text: e.message, task: short(e.logStreamName) })) }));
    if (!r.ok || !r.data.lines.length) return r;
    const ids = [...new Set(r.data.lines.map((l) => l.task))].slice(-100);
    const tasks = await this.a(['ecs', 'describe-tasks', '--cluster', this.cluster, '--tasks', ...ids], (d) => new Map(d.tasks.map((x) => [short(x.taskArn), x.taskDefinitionArn.split(':').at(-1)])));
    if (!tasks.ok) return tasks;
    r.data.lines = r.data.lines.map(({ task, ...l }) => ({ ...l, revision: tasks.data.get(task) }));
    return r;
  },
  databaseGeneration(t) {
    return this.a(['rds', 'describe-db-instances', '--db-instance-identifier', `idp-${t.team}-${t.database}`], (d) => {
      const i = d.DBInstances[0];
      const tag = Number(i.TagList.find((x) => x.Key === 'CredentialGeneration')?.Value);
      const settled = i.DBInstanceStatus === 'available' && Object.keys(i.PendingModifiedValues ?? {}).length === 0;
      return settled ? tag : tag - 1;
    });
  },
  storeVersion(t) {
    return this.a(['secretsmanager', 'list-secret-version-ids', '--secret-id', `idp/${t.team}/${t.database}`], (d) => d.Versions.find((v) => v.VersionStages?.includes('AWSCURRENT')).VersionId);
  },
  async identity(t) {
    const s = await this.service(t);
    const td = s.ok ? await this.taskDefinition(s.data.taskDefinition) : s;
    if (!td.ok) return td;
    return { ok: true, data: { perApp: /:role\/idp-apps\//.test(td.data.executionRoleArn), extraRights: Boolean(td.data.taskRoleArn) } };
  },
  async regionsOf(t) {
    const s = await this.service(t);
    const db = await this.a(['rds', 'describe-db-instances', '--db-instance-identifier', `idp-${t.team}-${t.database}`], (d) => d.DBInstances[0].DBInstanceArn.split(':')[3]);
    return join4({ service: s.ok ? { ok: true, data: s.data.serviceArn.split(':')[3] } : s, database: db });
  },
  async named(t) {
    const s = await this.service(t);
    const td = s.ok ? await this.taskDefinition(s.data.taskDefinition) : s;
    if (!td.ok) return td;
    return { ok: true, data: { service: t.service, database: `idp-${t.team}-${t.database}`, secret: `idp/${t.team}/${t.database}`, identity: td.data.executionRoleArn.split('/').at(-1) } };
  },
  async lists() {
    return join4({
      service: await this.a(['ecs', 'list-services', '--cluster', this.cluster], (d) => d.serviceArns.map(short), GONE),
      database: await this.a(['rds', 'describe-db-instances'], (d) => d.DBInstances.map((i) => i.DBInstanceIdentifier), GONE),
      secret: await this.a(['secretsmanager', 'list-secrets', '--include-planned-deletion'], (d) => d.SecretList.map((x) => x.Name), GONE),
      identity: await this.a(['iam', 'list-roles', '--path-prefix', '/idp-apps/'], (d) => d.Roles.map((r) => r.RoleName), GONE),
      orphans: await this.throwawayTasks(),
    });
  },
  // Tasks that run or are about to, started by a B8 run. ECS lists tasks by ARN
  // only, and filters on an exact starter, so each one is described.
  async throwawayTasks() {
    const all = await this.a(['ecs', 'list-tasks', '--cluster', this.cluster], (d) => d.taskArns, GONE);
    if (!all.ok) return all;
    const found = [];
    for (let i = 0; i < all.data.length; i += 100) {
      const r = await this.a(['ecs', 'describe-tasks', '--cluster', this.cluster, '--tasks', ...all.data.slice(i, i + 100)], (d) => {
        if (d.failures?.length) throw new Error('a task went away while it was read');
        return d.tasks.map((x) => x.startedBy ?? '').filter((x) => x.startsWith(THROWAWAY));
      }, GONE);
      if (!r.ok) return r;
      found.push(...r.data);
    }
    return { ok: true, data: found };
  },
  // A one-off task that runs the app's own migrate command, pinned to one
  // secret version. It logs in, prints "schema is current" and exits.
  proof: {
    pin: (t) => aws.storeVersion(t),
    async login(ctx, version, phase) {
      const s = await aws.service(ctx.target);
      if (!s.ok) return s;
      const td = await aws.taskDefinition(s.data.taskDefinition);
      if (!td.ok) return td;
      const c = td.data.containerDefinitions[0];
      const secret = c.secrets.find((x) => x.name === 'DB_PASSWORD').valueFrom.split(':').slice(0, 7).join(':');
      const group = c.logConfiguration.options['awslogs-group'];
      const family = `${ctx.throwaway}-${phase}`;
      const definition = {
        family, executionRoleArn: td.data.executionRoleArn, networkMode: 'awsvpc', requiresCompatibilities: ['FARGATE'],
        cpu: td.data.cpu, memory: td.data.memory, runtimePlatform: td.data.runtimePlatform,
        containerDefinitions: [{ name: 'app', image: c.image, essential: true, command: ['migrate'], environment: c.environment,
          secrets: [{ name: 'DB_PASSWORD', valueFrom: `${secret}:::${version}` }],
          logConfiguration: { logDriver: 'awslogs', options: { ...c.logConfiguration.options, 'awslogs-stream-prefix': family } } }],
      };
      const def = ctx.plan('task definition', family);
      const reg = JSON.parse(await aws.do(ctx, 'apply', ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(definition)]));
      def.set({ arn: reg.taskDefinition.taskDefinitionArn });
      // startedBy finds the task again if this process dies before it can save
      // the ARN it gets back.
      const run = ctx.plan('ECS task', family);
      const started = JSON.parse(await aws.do(ctx, 'apply', ['ecs', 'run-task', '--cluster', aws.cluster, '--launch-type', 'FARGATE', '--task-definition', def.arn, '--started-by', family, '--network-configuration', JSON.stringify(s.data.networkConfiguration)]));
      const task = started.tasks[0]?.taskArn;
      if (!task) return { ok: false, error: 'the throwaway task did not start' };
      run.set({ arn: task });
      let stopped = false;
      for (let i = 0; i < 60 * ctx.limits.patience && !stopped; i += 1) {
        await ctx.pause(5);
        const d = await aws.a(['ecs', 'describe-tasks', '--cluster', aws.cluster, '--tasks', task], (x) => x.tasks[0].lastStatus);
        stopped = d.ok && d.data === 'STOPPED';
      }
      if (stopped) run.set({ removed: true });
      await ctx.pause(5);
      const log = await aws.a(['logs', 'get-log-events', '--log-group-name', group, '--log-stream-name', `${family}/app/${short(task)}`, '--start-from-head'], (d) => d.events.map((e) => ({ at: new Date(e.timestamp).toISOString(), text: e.message })));
      return loginResult(log, phase, stopped);
    },
    async find(t) {
      if (t.arn) return { ok: true, data: [t.arn] };
      return t.kind === 'ECS task' ? aws.a(['ecs', 'list-tasks', '--cluster', aws.cluster, '--started-by', t.name], (d) => d.taskArns, GONE)
        : aws.a(['ecs', 'list-task-definitions', '--family-prefix', t.name], (d) => d.taskDefinitionArns.filter((x) => x.split('/').at(-1).split(':')[0] === t.name), GONE);
    },
    async drop(ctx, t, arn) {
      if (t.kind === 'ECS task') { await aws.do(ctx, 'delete', ['ecs', 'stop-task', '--cluster', aws.cluster, '--task', arn], { removesOwnThrowaway: true }); return; }
      await aws.do(ctx, 'delete', ['ecs', 'deregister-task-definition', '--task-definition', arn], { removesOwnThrowaway: true });
      await aws.do(ctx, 'delete', ['ecs', 'delete-task-definitions', '--task-definitions', arn], { removesOwnThrowaway: true });
    },
  },
};

// ECS is ready on a task definition when its deployment is complete, at least
// one task runs, and no older deployment is still there. serving is the moment
// before that, when the old deployment has drained away and only the rollout
// state is late.
export function awsState(deployments, digest) {
  const rev = (d) => d?.taskDefinition.split(':').at(-1) ?? null;
  const primary = deployments.find((d) => d.status === 'PRIMARY');
  const old = deployments.find((d) => d.status === 'ACTIVE' && d.runningCount > 0);
  const alone = primary.runningCount > 0 && deployments.length === 1;
  const done = primary.rolloutState === 'COMPLETED' && alone;
  return { latest: rev(primary), ready: done ? rev(primary) : rev(old), digest, settled: done, serving: alone && primary.rolloutState !== 'FAILED' };
}

function loginResult(log, phase, ended = true) {
  if (!log.ok) return log;
  const said = (s) => log.data.filter((l) => l.text.includes(s)).length;
  if (!said('schema is current') && !said('28P01')) return { ok: false, error: 'the throwaway login ended without an answer', lines: log.data };
  return { ok: true, data: { phase, attempts: 1, succeeded: said('schema is current') ? 1 : 0, noAnswer: 0 }, lines: log.data, complete: ended };
}

// One Started event per update. The correlation ID does not tell updates
// apart, because Crossplane sent three real ones under the same ID.
export const azureWrites = (events, service) => events.filter((e) => /^microsoft\.app\/containerapps\/write$/i.test(e.operationName.value)
  && e.status.value === 'Started' && e.resourceId.toLowerCase().endsWith(`/${service}`)).map((e) => ({ at: new Date(e.eventTimestamp).toISOString(), kind: 'update' }));

const APPS = 'rg-idp-platform-us-east-apps';
const DATA = 'rg-idp-platform-us-east-data';
const azure = {
  a: (args, map, o) => readJson('az', [...args, '-o', 'json'], map, o),
  async ids() {
    const [sub, tenant] = [await terraform('azure', 'subscription_id'), await terraform('azure', 'tenant_id')];
    if (!sub.ok || !tenant.ok) return sub.ok ? tenant : sub;
    const have = await this.a(['account', 'show'], (d) => ({ SUBSCRIPTION_ID: d.id, TENANT_ID: d.tenantId }));
    if (!have.ok) return have;
    return have.data.SUBSCRIPTION_ID === sub.data && have.data.TENANT_ID === tenant.data ? have : { ok: false, error: 'the Azure login is another subscription or tenant than the platform uses' };
  },
  show(t) { return this.a(['containerapp', 'show', '-n', t.service, '-g', APPS]); },
  async state(t) {
    const r = await this.show(t);
    if (!r.ok) return r;
    const p = r.data.properties;
    if (!p.latestRevisionName) return { ok: false, error: 'no revision yet' };
    return { ok: true, data: { latest: short(p.latestRevisionName), ready: short(p.latestReadyRevisionName) ?? null, digest: p.template.containers[0].image.split('@')[1], settled: p.provisioningState === 'Succeeded' } };
  },
  async runtimeSize(t) {
    const r = await this.show(t);
    const c = r.data?.properties.template.containers[0].resources;
    return r.ok ? { ok: true, data: `${c.cpu} cpu ${c.memory} memory` } : r;
  },
  // The whole subscription, so that newestAt can move on when this app is quiet.
  audit(t, since) {
    return this.a(['monitor', 'activity-log', 'list', '--start-time', since, '--max-events', '5000'], (d) => ({
      complete: d.length < 5000,
      newestAt: d.map((e) => new Date(e.eventTimestamp).toISOString()).sort().at(-1) ?? null,
      events: azureWrites(d, t.service),
    }), { timeout: 90 });
  },
  // The console log of a revision that fails is only there while a replica
  // runs, so the runner asks again and again during the watch.
  async appLog(t) {
    const s = await this.state(t);
    if (!s.ok) return s;
    const r = await this.console(t.service, `${t.service}--${s.data.latest}`);
    if (r.ok) r.data.lines = r.data.lines.map((l) => ({ ...l, revision: s.data.latest }));
    return r;
  },
  async console(name, revision) {
    const r = await read('az', ['containerapp', 'logs', 'show', '-n', name, '-g', APPS, ...(revision ? ['--revision', revision] : []), '--type', 'console', '--tail', '300', '--format', 'json'], { timeout: 40 });
    if (!r.ok) return { ok: false, error: r.error };
    const lines = r.out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).map((l) => {
      const at = new Date(/Z|[+-]\d\d:\d\d$/.test(l.TimeStamp) ? l.TimeStamp : `${l.TimeStamp}Z`);
      return { at: (Number.isNaN(at.getTime()) ? new Date() : at).toISOString(), text: l.Log };
    });
    return { ok: true, data: { complete: lines.length < 300, lines } };
  },
  databaseGeneration(t) {
    return this.a(['postgres', 'flexible-server', 'list', '-g', DATA], (d) => {
      const [s, ...more] = d.filter((x) => x.name.startsWith(`idp-${t.team}-${t.database}-`));
      if (!s || more.length) throw new Error('expected one server');
      return s.state === 'Ready' ? Number(s.tags.CredentialGeneration) : Number(s.tags.CredentialGeneration) - 1;
    });
  },
  // Crossplane reports the version Key Vault gave back. Reading it from the
  // vault needs data plane rights the runner should not have.
  storeVersion: (t) => cluster.vaultVersion(t),
  async instances(t) {
    const s = await this.state(t);
    return s.ok ? this.a(['containerapp', 'replica', 'list', '-n', t.service, '-g', APPS, '--revision', `${t.service}--${s.data.ready}`], (d) => ({ instances: d.length })) : s;
  },
  async identity(t) {
    const r = await this.show(t);
    if (!r.ok) return r;
    const mine = Object.entries(r.data.identity.userAssignedIdentities).find(([k]) => k.endsWith(`/id-${t.service}`));
    if (!mine) return { ok: true, data: { perApp: false, extraRights: false } };
    return this.a(['role', 'assignment', 'list', '--assignee', mine[1].principalId, '--all'], (d) => ({ perApp: true, extraRights: d.length !== 1 || !/\/secrets\//.test(d[0].scope) }));
  },
  async regionsOf(t) {
    const plain = (x) => x.toLowerCase().replaceAll(' ', '');
    const app = await this.show(t);
    const db = await this.a(['postgres', 'flexible-server', 'list', '-g', DATA], (d) => plain(d.find((x) => x.name.startsWith(`idp-${t.team}-${t.database}-`)).location));
    return join4({ service: app.ok ? { ok: true, data: plain(app.data.location) } : app, database: db });
  },
  async named(t) {
    const db = await this.a(['postgres', 'flexible-server', 'list', '-g', DATA], (d) => {
      const [x, ...more] = d.map((i) => i.name).filter((n) => n.startsWith(`idp-${t.team}-${t.database}-`));
      if (!x || more.length) throw new Error('expected one server');
      return x;
    });
    return db.ok ? { ok: true, data: { service: t.service, database: db.data, secret: `idp-${t.team}-${t.database}`, identity: `id-${t.service}` } } : db;
  },
  // Secrets are listed through Resource Manager, which gives names and never
  // values, so the runner needs no right on the vault's own data.
  async lists() {
    const names = (d) => d.map((x) => x.name);
    const vault = await terraform('azure', 'key_vault_id');
    return join4({
      service: await this.a(['containerapp', 'list', '-g', APPS], names, GONE),
      database: await this.a(['postgres', 'flexible-server', 'list', '-g', DATA], names, GONE),
      secret: vault.ok ? await this.a(['rest', '--method', 'get', '--url', `${vault.data}/secrets?api-version=2023-07-01`], (d) => {
        if (d.nextLink) throw new Error('more than one page');
        return names(d.value);
      }, GONE) : vault,
      identity: await this.a(['identity', 'list', '-g', 'rg-idp-platform-app-identities'], names, GONE),
    });
  },
  // A throwaway app without ingress that runs the migrate command against one
  // vault version. It restarts until it is removed, and logs each login.
  proof: {
    pin: (t) => cluster.vaultVersion(t),
    async login(ctx, version, phase) {
      const r = await azure.show(ctx.target);
      if (!r.ok) return r;
      const p = r.data.properties;
      const c = p.template.containers[0];
      const spec = {
        location: r.data.location, type: 'Microsoft.App/containerApps', tags: { Project: 'idp-platform', Purpose: 'throwaway-b8-old-password-proof' },
        identity: { type: 'UserAssigned', userAssignedIdentities: Object.fromEntries(Object.keys(r.data.identity.userAssignedIdentities).map((k) => [k, {}])) },
        properties: {
          managedEnvironmentId: p.managedEnvironmentId ?? p.environmentId, workloadProfileName: p.workloadProfileName,
          configuration: {
            activeRevisionsMode: 'Single', registries: p.configuration.registries,
            secrets: p.configuration.secrets.map((s) => ({ name: s.name, identity: s.identity, keyVaultUrl: `${s.keyVaultUrl.split('/').slice(0, 5).join('/')}/${version}` })),
          },
          template: { containers: [{ name: 'app', image: c.image, args: ['migrate'], env: c.env, resources: { cpu: c.resources.cpu, memory: c.resources.memory } }], scale: { minReplicas: 1, maxReplicas: 1 } },
        },
      };
      const name = `${ctx.throwaway}-${phase}`;
      const plan = ctx.plan('container app', name);
      // The spec names the subscription, so it does not stay behind.
      const dir = mkdtempSync(join(tmpdir(), 'scenario-'));
      try {
        writeFileSync(join(dir, 'throwaway.yaml'), JSON.stringify(spec), { mode: 0o600 });
        await act(ctx, 'apply', 'az', ['containerapp', 'create', '-n', name, '-g', APPS, '--yaml', join(dir, 'throwaway.yaml'), '-o', 'none'], { timeout: 300 });
        plan.set({ made: true });
      } finally { rmSync(dir, { recursive: true, force: true }); }
      let result = { ok: false, error: 'no log yet' };
      for (let i = 0; i < 20 && !result.ok; i += 1) {
        await ctx.pause(5);
        const log = await azure.console(name);
        result = loginResult(log.ok ? { ok: true, data: log.data.lines } : log, phase);
      }
      return result;
    },
    async find(t) {
      return azure.a(['containerapp', 'list', '-g', APPS], (d) => d.map((x) => x.name).filter((n) => n === t.name), GONE);
    },
    drop: (ctx, t, name) => act(ctx, 'delete', 'az', ['containerapp', 'delete', '-n', name, '-g', APPS, '-y', '-o', 'none'], { timeout: 300, removesOwnThrowaway: true }),
  },
};

const gcp = {
  async project() { const r = await terraform('gcp', 'project_id'); return r.ok && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(r.data) ? r.data : undefined; },
  async g(args, map, o) {
    const p = await this.project();
    return p ? readJson('gcloud', [...args, '--project', p, '--format=json'], map, o) : { ok: false, error: 'the project ID is not known from Terraform' };
  },
  async do(ctx, flag, args, o) { return act(ctx, flag, 'gcloud', [...args, '--quiet', '--project', await this.project()], { timeout: 300, ...o }); },
  async ids() {
    const p = await this.project();
    const seen = await this.g(['projects', 'describe', p ?? 'unknown'], (d) => ({ PROJECT_ID: d.projectId, PROJECT_NUMBER: String(d.projectNumber) }));
    if (!seen.ok) return seen;
    return seen.data.PROJECT_ID === p ? seen : { ok: false, error: 'the GCP login does not reach the project the platform uses' };
  },
  show(name) { return this.g(['run', 'services', 'describe', name, '--region', 'us-east1']); },
  async state(t) {
    const r = await this.show(t.service);
    if (!r.ok) return r;
    const s = r.data.status;
    if (!s.latestCreatedRevisionName) return { ok: false, error: 'no revision yet' };
    const rev = (n) => n?.replace(`${t.service}-`, '') ?? null;
    return { ok: true, data: { latest: rev(s.latestCreatedRevisionName), ready: rev(s.latestReadyRevisionName), digest: r.data.spec.template.spec.containers[0].image.split('@')[1] } };
  },
  async runtimeSize(t) {
    const r = await this.show(t.service);
    const l = r.data?.spec.template.spec.containers[0].resources.limits;
    return r.ok ? { ok: true, data: `${l.cpu} cpu ${l.memory} memory` } : r;
  },
  async audit(t, since) {
    const p = await this.project();
    const events = await this.g(['logging', 'read', `logName="projects/${p}/logs/cloudaudit.googleapis.com%2Factivity" AND protoPayload.serviceName="run.googleapis.com" AND timestamp>="${since}"`, '--limit', '1000'], (d) => ({
      complete: d.length < 1000,
      events: d.filter((e) => /UpdateService|ReplaceService/.test(e.protoPayload.methodName) && e.protoPayload.resourceName.endsWith(`/${t.service}`) && e.operation?.last !== true).map((e) => ({ at: new Date(e.timestamp).toISOString(), kind: 'update' })),
    }), { timeout: 60 });
    const newest = await this.g(['logging', 'read', `logName:"cloudaudit.googleapis.com" AND timestamp>="${since}"`, '--limit', '1', '--order', 'desc'], (d) => (d[0] ? new Date(d[0].timestamp).toISOString() : null), { timeout: 60 });
    return !events.ok ? events : !newest.ok ? newest : { ok: true, data: { ...events.data, newestAt: newest.data } };
  },
  logs(service, since, extra = '') {
    return this.g(['logging', 'read', `resource.type="cloud_run_revision" AND resource.labels.service_name="${service}" AND timestamp>="${since}"${extra}`, '--limit', '1000'], (d) => ({
      complete: d.length < 1000, lines: d.map((e) => ({ at: e.timestamp, text: e.textPayload ?? JSON.stringify(e.jsonPayload ?? e.protoPayload ?? {}), revision: e.resource?.labels?.revision_name?.replace(`${service}-`, '') })),
    }), { timeout: 60 });
  },
  appLog(t, since) { return this.logs(t.service, since, ' AND textPayload:"Migration failed"'); },
  databaseGeneration(t, was, since) {
    return this.g(['sql', 'operations', 'list', '--instance', `idp-${t.team}-${t.database}`, '--limit', '20'], (d) => (
      d.some((o) => o.operationType === 'UPDATE_USER' && o.status === 'DONE' && !o.error && Date.parse(o.endTime) > Date.parse(since)) ? was + 1 : was));
  },
  storeVersion(t) {
    return this.g(['secrets', 'versions', 'list', `idp-${t.team}-${t.database}`], (d) => {
      const on = d.filter((v) => v.state === 'ENABLED').map((v) => Number(v.name.split('/').at(-1)));
      if (!on.length) throw new Error('no enabled version');
      return String(Math.max(...on));
    });
  },
  async instances(t) {
    const token = await read('gcloud', ['auth', 'print-access-token']);
    if (!token.ok) return { ok: false, error: token.error };
    const end = new Date();
    const q = new URLSearchParams({ filter: `metric.type="run.googleapis.com/container/instance_count" AND resource.labels.service_name="${t.service}"`, 'interval.startTime': new Date(end - 5 * 60e3).toISOString(), 'interval.endTime': end.toISOString() });
    try {
      const r = await fetch(`https://monitoring.googleapis.com/v3/projects/${await this.project()}/timeSeries?${q}`, { headers: { Authorization: `Bearer ${token.out.trim()}` }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) return { ok: false, error: `Monitoring answered ${r.status}` };
      const { timeSeries = [] } = await r.json();
      // No series at all is no evidence, so it is not read as zero.
      if (!timeSeries.length) return { ok: false, error: 'Monitoring has no points for the service' };
      const newest = Math.max(...timeSeries.map((s) => Date.parse(s.points[0].interval.endTime)));
      return { ok: true, data: { instances: timeSeries.filter((s) => Date.parse(s.points[0].interval.endTime) === newest).reduce((n, s) => n + Number(s.points[0].value.int64Value), 0) } };
    } catch (e) { return { ok: false, error: e.message }; }
  },
  async identity(t) {
    const r = await this.show(t.service);
    if (!r.ok) return r;
    const account = r.data.spec.template.spec.serviceAccountName;
    return readJson('gcloud', ['projects', 'get-iam-policy', await this.project(), '--format=json'], (d) => ({
      perApp: /^idp-app-/.test(account), extraRights: d.bindings.some((b) => b.members.includes(`serviceAccount:${account}`)),
    }));
  },
  async regionsOf(t) {
    const r = await this.show(t.service);
    const db = await this.g(['sql', 'instances', 'list'], (d) => d.find((i) => i.name === `idp-${t.team}-${t.database}`).region);
    return join4({ service: r.ok ? { ok: true, data: r.data.metadata.labels['cloud.googleapis.com/location'] } : r, database: db });
  },
  async named(t) {
    const r = await this.show(t.service);
    if (!r.ok) return r;
    return { ok: true, data: { service: t.service, database: `idp-${t.team}-${t.database}`, secret: `idp-${t.team}-${t.database}`, identity: r.data.spec.template.spec.serviceAccountName.split('@')[0] } };
  },
  // Accounts in use by a service that is still there are not orphans. Every
  // other idp-app- account is.
  async lists() {
    const run = await this.g(['run', 'services', 'list'], (d) => d.map((x) => ({ name: x.metadata.name, account: x.spec?.template?.spec?.serviceAccountName?.split('@')[0] })), GONE);
    const r = join4({
      service: run.ok ? { ok: true, data: run.data.map((x) => x.name) } : run,
      database: await this.g(['sql', 'instances', 'list'], (d) => d.map((i) => i.name), GONE),
      secret: await this.g(['secrets', 'list'], (d) => d.map((x) => x.name.split('/').at(-1)), GONE),
      identity: await this.g(['iam', 'service-accounts', 'list'], (d) => d.map((a) => a.email.split('@')[0]).filter((n) => n.startsWith('idp-app-')), GONE),
    });
    if (r.ok) r.data.orphans = r.data.identity.filter((n) => !run.data.some((x) => x.account === n));
    return r;
  },
  // The platform destroys the old secret version once the new one is in, so
  // the throwaway has to be running before the rotation. It keeps the old
  // password it started with. Only an identity token can call it.
  proof: {
    pin: (t) => gcp.storeVersion(t),
    async login(ctx, version, phase) {
      if (phase === 'before') {
        const r = await gcp.show(ctx.target.service);
        if (!r.ok) return r;
        const s = r.data.spec.template.spec;
        const env = s.containers[0].env.filter((e) => e.value !== undefined).map((e) => `${e.name}=${e.value}`).join(',');
        const plan = ctx.plan('Cloud Run service', ctx.throwaway);
        await gcp.do(ctx, 'apply', ['run', 'deploy', ctx.throwaway, '--region', 'us-east1', '--image', s.containers[0].image, '--service-account', s.serviceAccountName, '--no-allow-unauthenticated', '--port', '8080',
          '--min-instances', '1', '--max-instances', '1', '--no-cpu-throttling', '--network', 'idp-platform-us-east', '--subnet', 'idp-platform-us-east', '--vpc-egress', 'private-ranges-only',
          '--set-env-vars', env, '--set-secrets', `DB_PASSWORD=idp-${ctx.target.team}-${ctx.target.database}:${version}`]);
        plan.set({ made: true });
      }
      const svc = await gcp.show(ctx.throwaway);
      const token = await read('gcloud', ['auth', 'print-identity-token']);
      if (!svc.ok || !token.ok) return { ok: false, error: svc.error ?? token.error };
      const since = now();
      const attempts = phase === 'before' ? 1 : 40;
      const ask = () => fetch(`${svc.data.status.url}/items/${ctx.rowId}`, { headers: { Authorization: `Bearer ${token.out.trim()}` }, signal: AbortSignal.timeout(20000) }).then((r) => r.status, () => 0);
      const codes = await Promise.all(Array.from({ length: attempts }, ask));
      const result = { ok: true, data: { phase, attempts, succeeded: codes.filter((c) => c === 200).length, noAnswer: codes.filter((c) => c === 0).length }, lines: [], complete: phase === 'before' };
      // One refusal per attempt has to be in the log, and logs arrive late.
      for (let i = 0; phase === 'after' && i < ctx.limits.logWait / 10; i += 1) {
        await ctx.pause(10);
        const log = await gcp.logs(ctx.throwaway, since);
        if (!log.ok) continue;
        Object.assign(result, log.data);
        if (result.lines.filter((l) => l.text.includes('28P01')).length >= attempts) break;
      }
      return result;
    },
    async find(t) {
      return gcp.g(['run', 'services', 'list'], (d) => d.map((x) => x.metadata.name).filter((n) => n === t.name), GONE);
    },
    drop: (ctx, t, name) => gcp.do(ctx, 'delete', ['run', 'services', 'delete', name, '--region', 'us-east1'], { removesOwnThrowaway: true }),
  },
};

export const CLOUDS = { aws, azure, gcp };

// The four things a retirement has to remove, by name, and each one seen in
// the cloud. Without this there is nothing to compare "gone" with.
export async function before(t) {
  const names = await CLOUDS[t.cloud].named(t);
  if (!names.ok) return names;
  const lists = await CLOUDS[t.cloud].lists();
  if (!lists.ok) return lists;
  const missing = Object.keys(names.data).filter((k) => !lists.data[k].includes(names.data[k]));
  return missing.length ? { ok: false, error: `not found in the cloud by name, ${missing.join(', ')}` } : { ok: true, data: { names: names.data } };
}

export async function after(t, names) {
  const lists = await CLOUDS[t.cloud].lists();
  if (!lists.ok) return lists;
  // orphans are left behind whatever their name. A B8 throwaway is too, of any
  // run, because it can hold an old password and costs money.
  const { orphans = [], ...kinds } = lists.data;
  const mine = (n) => [`idp-${t.team}-`, `id-idp-${t.team}-`, `idp/${t.team}/`, THROWAWAY].some((p) => n.startsWith(p));
  const known = Object.values(names);
  return { ok: true, data: {
    present: Object.keys(names).filter((k) => kinds[k].includes(names[k])),
    others: [...new Set([...Object.values(kinds).flat().filter(mine), ...orphans])].filter((n) => !known.includes(n)),
  } };
}
