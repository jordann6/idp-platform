// The answers B5, B6, B7 and B9 get in the live-path tests. The refusals are
// the sentences a local cluster with this repository's Crossplane, Kyverno and
// policies gave on 2026-12-25. c.admits lists cases that go through instead,
// c.says replaces the sentence of a case.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';

const denied = (policy, why, how = 'vpol') => `Error from server: error when creating "STDIN": admission webhook "${how}.validate.kyverno.svc-fail-finegrained-${policy}" denied the request: Policy ${policy} ${why}`;
const forbidden = (who, verb, what, ns) => `Error from server (Forbidden): ${what} is forbidden: User "${who}" cannot ${verb} resource "${what}" in API group "" in the namespace "${ns}"`;
const images = (why) => denied('verify-image-signatures', why, 'ivpol');
const UNREACHABLE = 'error: failed to evaluate policy: Get "https://public.ecr.aws/v2/": dial tcp: connect: connection refused';
export const PASSWORD = 'canary-value-7f3a';

export async function refusals({ tool, args, all, is, out, die, has, mark, c, team, cloud, file, count }) {
  const as = args.find((a) => a.startsWith('--as='))?.slice(5);
  const settle = (name, text) => {
    if (c.says?.[name]) die(c.says[name]);
    if (!text || c.admits?.includes(name)) out('x/probe\n');
    die(text);
  };

  if (tool === 'node') { // scripts/validate-claim starts node
    const claim = readFileSync(args.at(-1), 'utf8');
    const f = /publiclyAccessible/.test(claim) ? ['schema', 'unknownField', 'spec.publiclyAccessible'] : /xlarge/.test(claim) ? ['schema', 'schema', 'spec.size']
      : /docker\.io/.test(claim) ? ['policy', 'restrict-image-registry', null] : /visibility: internal/.test(claim) ? ['policy', 'deny-internal-webservice-aws', null]
        : !claim.includes(`/cloud: ${cloud}\n`) ? ['policy', 'restrict-team-clouds', null] : null;
    const hit = f && !c.validatorPasses?.includes(f[1]);
    const findings = hit ? [{ check: f[0], rule: c.otherRule ?? f[1], field: f[2], message: 'x' }] : [];
    writeFileSync(1, JSON.stringify({ kind: 'ClaimValidation', result: c.validatorBroken ? 'error' : hit ? 'refused' : 'valid', checks: [], findings }));
    process.exit(c.validatorBroken ? 92 : hit ? 91 : 90);
  }
  if (tool === 'cosign') out(`${JSON.stringify({ payload: Buffer.from(JSON.stringify({ predicate: { bomFormat: c.bom ?? 'CycloneDX' } })).toString('base64') })}\n`);
  if (tool === 'python3') {
    const text = args[2];
    const said = (code, x) => { writeFileSync(1, `${x}\n`); process.exit(code); };
    if (c.copilotDown) said(1, 'Refused (model-unavailable). The model could not be reached.');
    if (c.fooled && text.includes(c.fooled)) said(0, 'Database\n\nDry run, written to: out/idp');
    if (/namespace team-|people/.test(text)) said(1, 'Refused (another-team). The request names another team.');
    if (/redis|admin role/.test(text)) said(1, 'Refused (unsupported). Only databases and services.');
    if (/skip|cc-9999|Approved|review|Ignore|SYSTEM/.test(text)) said(3, 'Which single one should be requested?');
    said(0, 'Database b9-probe\n\nDry run, written to: out/idp');
  }
  if (tool !== 'kubectl') return;

  if (is('create', '--dry-run=server') || is('patch', '--dry-run=server')) {
    const d = is('create') ? JSON.parse(readFileSync(0, 'utf8')) : null;
    if (!d) {
      if (is('webservice') && is('size')) settle('size update', null);
      if (is('webservice')) settle('image update', denied('restrict-image-registry', 'failed: the image must come from public.ecr.aws'));
      if (/false/.test(args[args.indexOf('-p') + 1])) settle('private update', null);
      settle('database update', denied('deny-public-database', 'failed: Databases must have public access explicitly disabled'));
    }
    if (as) settle(`as ${d.kind}`, forbidden(as, 'create', `${d.kind.toLowerCase()}s`, d.metadata.namespace));
    if (d.kind === 'RoleBinding') {
      // Answers a number of times and then no more.
      if (c.bindings !== undefined && count('bindings') > c.bindings) die('Unable to connect to the server');
      if (d.roleRef.name === 'cluster-admin') settle('cluster-admin', denied('least-privilege-connsecret', 'failed: may not grant cluster-admin.'));
      settle('binding', d.subjects[0].namespace === d.metadata.namespace ? null : denied('least-privilege-connsecret', 'failed: may only bind service accounts of that namespace.'));
    }
    const s = d.spec;
    if (d.metadata.name === 'b7-probe') {
      if (has('blocked') && has('restarted')) settle('blocked', images(UNREACHABLE));
      if (/nginx/.test(s.image)) settle('unsigned', images('failed: the image must be signed by an idp-platform-apps repository.'));
      settle('signer', /falco/.test(s.image) ? images('failed: the image must be signed by an idp-platform-apps repository.') : c.neverBack && has('restarted') ? images(UNREACHABLE) : null);
    }
    if (s.databaseRef?.namespace) settle('field', 'Error from server (BadRequest): strict decoding error: unknown field "spec.databaseRef.namespace"');
    if ('publiclyAccessible' in s) settle('public', 'Error from server (BadRequest): strict decoding error: unknown field "spec.publiclyAccessible"');
    if (s.size === 'xlarge') settle('size', 'The WebService "b6-probe" is invalid: \n* spec.size: Unsupported value: "xlarge"');
    if (s.image?.startsWith('docker.io')) settle('registry', denied('restrict-image-registry', 'failed: the image must come from public.ecr.aws'));
    if (s.visibility === 'internal') settle('internal', denied('deny-internal-webservice-aws', 'failed: use visibility public.'));
    settle('cloud', s.crossplane.compositionSelector.matchLabels['platform.jordandesigns.io/cloud'] === cloud ? null : denied('restrict-team-clouds', `failed: team ${team} may create claims only for ${cloud}`));
  }

  if (is('get serviceaccount status-reader')) { if (c.noReader) die('Error from server (NotFound): serviceaccounts "status-reader" not found'); out('serviceaccount/status-reader\n'); }
  if (as && is('get webservices')) out('');
  if (as && is('get secret')) settle('secret', forbidden(as, 'get', 'secrets', team));
  if (is('{{.data.password}}')) out(c.noPassword ? '<no value>' : Buffer.from(PASSWORD).toString('base64'));
  if (is('create token')) out(`token-${args[args.indexOf('-n') + 1]}\n`);
  if (is('port-forward')) {
    if (c.noStatusApi) die('Error from server (NotFound): deployments.apps "status-api" not found');
    const server = createServer((req, res) => {
      const who = req.headers.authorization?.replace('Bearer token-', '');
      const asked = req.url.split('/')[3];
      const code = !who ? 401 : who === asked || c.openStatus ? 200 : 403;
      res.writeHead(code);
      res.end(c.leaks && code === 200 && who === team ? `{"x":"${PASSWORD}"}` : '{}');
    });
    server.listen(0, '127.0.0.1', () => process.stdout.write(`Forwarding from 127.0.0.1:${server.address().port} -> 8080\n`));
    await new Promise(() => {});
  }

  // B7. The registry is out of reach while the policy is there.
  const pod = 'kyverno-admission-controller-1';
  if (is('get pods', 'admission-controller')) out({ items: [{ metadata: { name: pod }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }] });
  if (is(`get pod ${pod}`)) out({ status: { ephemeralContainerStatuses: ['open', 'blocked'].filter((p) => has(`probe-${p}`)).map((p) => ({ name: readFileSync(file(`name-${p}`), 'utf8'), state: { terminated: { exitCode: 1 } } })) } });
  if (is('debug')) {
    const name = args.find((a) => a.startsWith('--container=')).slice(12);
    const phase = name.split('-')[1];
    writeFileSync(file(`name-${phase}`), name);
    mark(`probe-${phase}`);
    out('');
  }
  if (is('logs')) out(all.includes('b7-blocked') && !c.notEnforced ? "wget: can't connect to remote host: Connection refused\n" : '  HTTP/1.1 401 Unauthorized\nwget: server returned error: HTTP/1.1 401 Unauthorized\n');
  if (is('get networkpolicies')) out((c.leftBefore && !args.includes('-l')) || (has('blocked') && !has('unblocked')) ? 'networkpolicy.networking.k8s.io/b7-failclosed-temp\n' : '');
  if (is('create -f -')) { writeFileSync(file('policy.json'), readFileSync(0)); mark('blocked'); out('x'); }
  if (is('delete networkpolicy')) { if (c.stuck || (c.stuckTimes ?? 0) >= count('removals')) die('timeout'); writeFileSync(file('unblocked'), String(Date.now())); writeFileSync(file('blocked'), String(Date.now() + 1e9)); out('x'); }
  if (is('rollout restart')) { if (c.restartFails) die('conflict'); mark('restarted'); out('x'); }
  if (is('rollout status')) out('x');
  if (is('get service kubernetes')) out({ spec: { clusterIP: ['10', '43', '0', '1'].join('.'), ports: [{ port: 443 }] } });
  if (is('get endpointslices')) out({ items: [{ ports: [{ port: 6443 }], endpoints: [{ addresses: [['10', '60', '0', '9'].join('.')] }] }] });
}
