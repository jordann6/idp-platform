// What each cloud says about the running service. One adapter per cloud, the
// same questions. Readiness is decided here and nowhere else.
//
// "Is it gone" is always asked with a list, never with a describe that fails,
// so an expired login cannot look like an empty account.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, read, readJson, sleep } from './exec.mjs';
import * as cluster from './cluster.mjs';
import { ROOT } from './github.mjs';

const list = (r) => (r.ok ? { ok: true, data: { items: r.data } } : r);
const all = (...rs) => rs.find((r) => !r.ok) ?? { ok: true, data: { items: rs.flatMap((r) => r.data) } };
const THROWAWAY = 'idp-throwaway-b8-proof';
const short = (s) => s?.split(/--|\//).at(-1);

// The size table lives in the Composition only, so it is read from there.
export function sizeOf(cloud, size) {
  const text = readFileSync(join(ROOT, 'crossplane', 'compositions', `xwebservice-${cloud}.yaml`), 'utf8');
  const pick = (name) => text.match(new RegExp(`\\$${name} := dict (.*?) \\}\\}`))[1].match(new RegExp(`"${size}" "?([^" ]+)"?`))[1];
  return `${pick('cpu')} cpu ${pick('mem')} memory`;
}

const aws = {
  region: 'us-east-1',
  a: (args, map, o) => readJson('aws', [...args, '--region', 'us-east-1', '--output', 'json'], map, { env: { AWS_PROFILE: process.env.AWS_PROFILE ?? 'mgmt' }, ...o }),
  do: (ctx, flag, args) => act(ctx, flag, 'aws', [...args, '--region', 'us-east-1', '--output', 'json'], { env: { AWS_PROFILE: process.env.AWS_PROFILE ?? 'mgmt' } }),
  cluster: 'idp-platform-us-east',
  async ids() { return this.a(['sts', 'get-caller-identity'], (d) => ({ ACCOUNT_ID: d.Account })); },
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
  // CloudTrail can lag 15 minutes, so an update in the last minutes may be missing.
  writes(t, since) {
    return this.a(['cloudtrail', 'lookup-events', '--lookup-attributes', 'AttributeKey=EventName,AttributeValue=UpdateService', '--start-time', since],
      (d) => ({ complete: true, count: d.Events.filter((e) => e.CloudTrailEvent.includes(t.service)).length }), { timeout: 60 });
  },
  async appLog(t, since) {
    return this.a(['logs', 'filter-log-events', '--log-group-name', '/idp-platform/webservices/us-east', '--log-stream-name-prefix', `${t.team}/${t.app}`, '--start-time', String(Date.parse(since)), '--filter-pattern', '"Migration failed"'],
      (d) => ({ complete: !d.nextToken, lines: d.events.map((e) => ({ at: new Date(e.timestamp).toISOString(), text: e.message })) }));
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
  regionOf(t) { return this.a(['rds', 'describe-db-instances', '--db-instance-identifier', `idp-${t.team}-${t.database}`], (d) => d.DBInstances[0].DBInstanceArn.split(':')[3]); },
  async inventory(t) {
    const mine = `idp-${t.team}-`;
    return all(
      await this.a(['ecs', 'list-services', '--cluster', this.cluster], (d) => d.serviceArns.map(short).filter((n) => n.startsWith(mine))),
      await this.a(['rds', 'describe-db-instances'], (d) => d.DBInstances.map((i) => i.DBInstanceIdentifier).filter((n) => n.startsWith(mine))),
      await this.a(['secretsmanager', 'list-secrets'], (d) => d.SecretList.map((s) => s.Name).filter((n) => n.startsWith(`idp/${t.team}/`))),
      await this.a(['iam', 'list-roles', '--path-prefix', '/idp-apps/'], (d) => d.Roles.map((r) => r.RoleName).filter((n) => n.startsWith(mine))),
    );
  },
  retained(t) {
    return this.a(['rds', 'describe-db-snapshots', '--snapshot-type', 'manual'], (d) => d.DBSnapshots.map((s) => s.DBSnapshotIdentifier).filter((n) => n.includes(`${t.team}-${t.database}`)));
  },
  // A one-off task that runs the app's own migrate command, pinned to one
  // secret version. It logs in, prints "schema is current" and exits.
  proof: {
    async pin(t) { return aws.storeVersion(t); },
    async login(ctx, version, phase) {
      const s = await aws.service(ctx.target);
      if (!s.ok) return s;
      const td = await aws.taskDefinition(s.data.taskDefinition);
      if (!td.ok) return td;
      const c = td.data.containerDefinitions[0];
      const secret = c.secrets.find((x) => x.name === 'DB_PASSWORD').valueFrom.split(':').slice(0, 7).join(':');
      const group = c.logConfiguration.options['awslogs-group'];
      const definition = {
        family: THROWAWAY, executionRoleArn: td.data.executionRoleArn, networkMode: 'awsvpc', requiresCompatibilities: ['FARGATE'],
        cpu: td.data.cpu, memory: td.data.memory, runtimePlatform: td.data.runtimePlatform,
        containerDefinitions: [{ name: 'app', image: c.image, essential: true, command: ['migrate'], environment: c.environment,
          secrets: [{ name: 'DB_PASSWORD', valueFrom: `${secret}:::${version}` }],
          logConfiguration: { logDriver: 'awslogs', options: { ...c.logConfiguration.options, 'awslogs-stream-prefix': THROWAWAY } } }],
      };
      const reg = JSON.parse(await aws.do(ctx, 'apply', ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(definition)]));
      const arn = reg.taskDefinition.taskDefinitionArn;
      ctx.leftovers.add(`task definition ${short(arn)}`);
      const started = JSON.parse(await aws.do(ctx, 'apply', ['ecs', 'run-task', '--cluster', aws.cluster, '--launch-type', 'FARGATE', '--task-definition', arn, '--network-configuration', JSON.stringify(s.data.networkConfiguration)]));
      const task = started.tasks[0]?.taskArn;
      if (!task) return { ok: false, error: 'the throwaway task did not start' };
      for (let i = 0; i < 60; i += 1) {
        await sleep(5);
        const d = await aws.a(['ecs', 'describe-tasks', '--cluster', aws.cluster, '--tasks', task], (x) => x.tasks[0].lastStatus);
        if (d.ok && d.data === 'STOPPED') break;
      }
      await sleep(5);
      const log = await aws.a(['logs', 'get-log-events', '--log-group-name', group, '--log-stream-name', `${THROWAWAY}/app/${short(task)}`, '--start-from-head'], (d) => d.events.map((e) => ({ at: new Date(e.timestamp).toISOString(), text: e.message })));
      return loginResult(log, phase);
    },
    async remove(ctx) {
      const defs = await aws.a(['ecs', 'list-task-definitions', '--family-prefix', THROWAWAY], (d) => d.taskDefinitionArns);
      if (!defs.ok) throw new Error('cannot list the throwaway task definitions');
      for (const arn of defs.data) {
        await aws.do(ctx, 'delete', ['ecs', 'deregister-task-definition', '--task-definition', arn]);
        await aws.do(ctx, 'delete', ['ecs', 'delete-task-definitions', '--task-definitions', arn]);
        ctx.leftovers.delete(`task definition ${short(arn)}`);
      }
    },
  },
};

// ECS is ready on a task definition when its deployment is complete, at least
// one task runs, and no older deployment is still there.
export function awsState(deployments, digest) {
  const rev = (d) => d?.taskDefinition.split(':').at(-1) ?? null;
  const primary = deployments.find((d) => d.status === 'PRIMARY');
  const old = deployments.find((d) => d.status === 'ACTIVE' && d.runningCount > 0);
  const done = primary.rolloutState === 'COMPLETED' && primary.runningCount > 0 && deployments.length === 1;
  return { latest: rev(primary), ready: done ? rev(primary) : rev(old), digest, settled: done };
}

function loginResult(log, phase) {
  if (!log.ok) return log;
  const said = (s) => log.data.some((l) => l.text.includes(s));
  if (!said('schema is current') && !said('28P01')) return { ok: false, error: 'the throwaway login ended without an answer', lines: log.data };
  return { ok: true, data: { phase, attempts: 1, succeeded: said('schema is current') ? 1 : 0 }, lines: log.data, complete: true };
}

// One Started event per update. The correlation ID does not tell updates
// apart, because Crossplane sent three real ones under the same ID.
export const azureWrites = (events, service) => events.filter((e) => /^microsoft\.app\/containerapps\/write$/i.test(e.operationName.value)
  && e.status.value === 'Started' && e.resourceId.toLowerCase().endsWith(`/${service}`)).length;

const APPS = 'rg-idp-platform-us-east-apps';
const DATA = 'rg-idp-platform-us-east-data';
const azure = {
  region: 'eastus2',
  a: (args, map, o) => readJson('az', [...args, '-o', 'json'], map, o),
  async ids() { return this.a(['account', 'show'], (d) => ({ SUBSCRIPTION_ID: d.id, TENANT_ID: d.tenantId })); },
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
  writes(t, since) {
    return this.a(['monitor', 'activity-log', 'list', '-g', APPS, '--start-time', since, '--max-events', '1000'], (d) => ({
      complete: d.length < 1000,
      count: azureWrites(d, t.service),
    }), { timeout: 60 });
  },
  // The console log of a revision that fails is only there while a replica
  // runs, so the runner asks again and again during the watch.
  async appLog(t) {
    const s = await this.state(t);
    return s.ok ? this.console(t.service, `${t.service}--${s.data.latest}`) : s;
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
  async regionOf(t) { const r = await this.show(t); return r.ok ? { ok: true, data: r.data.location.toLowerCase().replaceAll(' ', '') } : r; },
  async inventory(t) {
    const mine = (d) => d.map((x) => x.name).filter((n) => n.startsWith(`idp-${t.team}-`) || n.startsWith(`id-idp-${t.team}-`));
    return all(await this.a(['containerapp', 'list', '-g', APPS], mine), await this.a(['postgres', 'flexible-server', 'list', '-g', DATA], mine), await this.a(['identity', 'list', '-g', 'rg-idp-platform-app-identities'], mine));
  },
  retained(t) { return this.a(['postgres', 'flexible-server', 'list', '-g', DATA], (d) => d.map((x) => x.name).filter((n) => n.startsWith(`idp-${t.team}-${t.database}`))); },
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
      const file = join(mkdtempSync(join(tmpdir(), 'scenario-')), 'throwaway.yaml');
      writeFileSync(file, JSON.stringify(spec));
      const name = `${THROWAWAY}-${phase}`;
      ctx.leftovers.add(`container app ${name}`);
      await act(ctx, 'apply', 'az', ['containerapp', 'create', '-n', name, '-g', APPS, '--yaml', file, '-o', 'none'], { timeout: 300 });
      let result = { ok: false, error: 'no log yet' };
      for (let i = 0; i < 20 && !result.ok; i += 1) {
        await sleep(5);
        const log = await azure.console(name);
        result = loginResult(log.ok ? { ok: true, data: log.data.lines } : log, phase);
      }
      return result;
    },
    async remove(ctx) {
      const r = await azure.a(['containerapp', 'list', '-g', APPS], (d) => d.map((x) => x.name).filter((n) => n.startsWith(THROWAWAY)));
      if (!r.ok) throw new Error('cannot list the throwaway apps');
      for (const name of r.data) {
        await act(ctx, 'delete', 'az', ['containerapp', 'delete', '-n', name, '-g', APPS, '-y', '-o', 'none'], { timeout: 300 });
        ctx.leftovers.delete(`container app ${name}`);
      }
    },
  },
};

let project;
const gcp = {
  region: 'us-east1',
  async project() {
    project ??= process.env.IDP_GCP_PROJECT || (await read('terraform', [`-chdir=${join(ROOT, 'bootstrap/gcp/crossplane-auth')}`, 'output', '-raw', 'project_id'], { env: { AWS_PROFILE: process.env.AWS_PROFILE ?? 'mgmt' } })).out?.trim();
    return /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project ?? '') ? project : (project = undefined);
  },
  async g(args, map, o) {
    const p = await this.project();
    return p ? readJson('gcloud', [...args, '--project', p, '--format=json'], map, o) : { ok: false, error: 'the project ID is not known, set IDP_GCP_PROJECT' };
  },
  async do(ctx, flag, args, o) { return act(ctx, flag, 'gcloud', [...args, '--quiet', '--project', await this.project()], { timeout: 300, ...o }); },
  async ids() { const p = await this.project(); return p ? { ok: true, data: { PROJECT_ID: p } } : { ok: false, error: 'the project ID is not known, set IDP_GCP_PROJECT' }; },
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
  async writes(t, since) {
    const p = await this.project();
    return this.g(['logging', 'read', `logName="projects/${p}/logs/cloudaudit.googleapis.com%2Factivity" AND protoPayload.serviceName="run.googleapis.com" AND timestamp>="${since}"`, '--limit', '1000'], (d) => ({
      complete: d.length < 1000,
      count: d.filter((e) => /UpdateService|ReplaceService/.test(e.protoPayload.methodName) && e.protoPayload.resourceName.endsWith(`/${t.service}`) && e.operation?.last !== true).length,
    }), { timeout: 60 });
  },
  logs(service, since, extra = '') {
    return this.g(['logging', 'read', `resource.type="cloud_run_revision" AND resource.labels.service_name="${service}" AND timestamp>="${since}"${extra}`, '--limit', '1000'], (d) => ({
      complete: d.length < 1000, lines: d.map((e) => ({ at: e.timestamp, text: e.textPayload ?? JSON.stringify(e.jsonPayload ?? e.protoPayload ?? {}) })),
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
  async regionOf(t) { const r = await this.show(t.service); return r.ok ? { ok: true, data: r.data.metadata.labels['cloud.googleapis.com/location'] } : r; },
  async inventory(t) {
    const mine = (d) => d.map((x) => (x.metadata?.name ?? x.name).split('/').at(-1)).filter((n) => n.startsWith(`idp-${t.team}-`));
    return all(
      await this.g(['run', 'services', 'list'], mine), await this.g(['sql', 'instances', 'list'], mine), await this.g(['secrets', 'list'], mine),
      await this.g(['iam', 'service-accounts', 'list'], (d) => d.map((a) => a.email.split('@')[0]).filter((n) => n === t.account)),
    );
  },
  retained(t) { return this.g(['sql', 'instances', 'list'], (d) => d.map((i) => i.name).filter((n) => n.startsWith(`idp-${t.team}-${t.database}`))); },
  async accountOf(t) { const r = await this.show(t.service); return r.ok ? r.data.spec.template.spec.serviceAccountName.split('@')[0] : undefined; },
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
        ctx.leftovers.add(`Cloud Run service ${THROWAWAY}`);
        await gcp.do(ctx, 'apply', ['run', 'deploy', THROWAWAY, '--region', 'us-east1', '--image', s.containers[0].image, '--service-account', s.serviceAccountName, '--no-allow-unauthenticated', '--port', '8080',
          '--min-instances', '1', '--max-instances', '1', '--no-cpu-throttling', '--network', 'idp-platform-us-east', '--subnet', 'idp-platform-us-east', '--vpc-egress', 'private-ranges-only',
          '--set-env-vars', env, '--set-secrets', `DB_PASSWORD=idp-${ctx.target.team}-${ctx.target.database}:${version}`]);
      }
      const svc = await gcp.show(THROWAWAY);
      const token = await read('gcloud', ['auth', 'print-identity-token']);
      if (!svc.ok || !token.ok) return { ok: false, error: svc.error ?? token.error };
      const since = new Date().toISOString();
      const attempts = phase === 'before' ? 1 : 40;
      const ask = () => fetch(`${svc.data.status.url}/items/${ctx.rowId}`, { headers: { Authorization: `Bearer ${token.out.trim()}` }, signal: AbortSignal.timeout(20000) }).then((r) => r.status, () => 0);
      const codes = await Promise.all(Array.from({ length: attempts }, ask));
      const result = { ok: true, data: { phase, attempts, succeeded: codes.filter((c) => c === 200).length }, lines: [], complete: true };
      for (let i = 0; phase === 'after' && i < 8; i += 1) {
        await sleep(10);
        const log = await gcp.logs(THROWAWAY, since);
        if (!log.ok) continue;
        Object.assign(result, log.data);
        if (result.lines.some((l) => l.text.includes('28P01'))) break;
      }
      return result;
    },
    async remove(ctx) {
      const r = await gcp.g(['run', 'services', 'list'], (d) => d.map((x) => x.metadata.name).includes(THROWAWAY));
      if (!r.ok) throw new Error('cannot list the Cloud Run services');
      if (r.data) await gcp.do(ctx, 'delete', ['run', 'services', 'delete', THROWAWAY, '--region', 'us-east1']);
      ctx.leftovers.delete(`Cloud Run service ${THROWAWAY}`);
    },
  },
};

export const CLOUDS = { aws, azure, gcp };
export const inventory = async (t) => CLOUDS[t.cloud].inventory(t);
export const retained = async (t) => list(await CLOUDS[t.cloud].retained(t));
