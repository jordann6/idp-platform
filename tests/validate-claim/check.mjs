// Proves scripts/validate-claim admits good claims, refuses every bad one for
// the named rule, and exits 2 whenever a check could not run. Each case gets
// its own small tree. Every JSON result is also checked against the contract.
// Cases without "online" run with --offline. Few are online, because ECR
// Public limits anonymous reads and the signature does not depend on the cloud.
//
// B6 (docs/acceptance.md) is judged as far as a file allows. Not provable
// here, because each needs the cluster: that a refused update leaves the
// running digest unchanged, the XRD rules that compare with the old object
// (region, engineVersion, credentialGeneration), and the Composition's own
// refusal of internal on AWS (tests/render/cases covers that one offline).
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const contract = ajv.compile(JSON.parse(readFileSync(join(root, "contracts/validate-claim.schema.json"), "utf8")));
const work = mkdtempSync(join(tmpdir(), "validate-claim-test-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

// The signed image the service template starts on, read from the template so
// a new digest there is what gets tested here.
const template = readdirSync(join(root, "backstage/templates/service"), { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath ?? f.path, f.name), "utf8")).join("\n");
const signed = /public\.ecr\.aws\/[a-z0-9]+\/idp-platform-apps\/platform\.reference-app@sha256:[a-f0-9]{64}/.exec(template)[0];
const digest = "sha256:" + "a".repeat(64);
const unsigned = /image: (public\.ecr\.aws\/\S+)/.exec(
  readFileSync(join(root, "policies/tests/verify-image-signatures/resources.yaml"), "utf8").split(/^---$/m).find((d) => /name: unsigned\b/.test(d)))[1];

const service = (team, cloud, image = signed) => `apiVersion: platform.jordandesigns.io/v1alpha1
kind: WebService
metadata:
  name: web-a
  namespace: ${team}
spec:
  crossplane:
    compositionSelector:
      matchLabels:
        platform.jordandesigns.io/cloud: ${cloud}
  image: ${image}
  port: 8080
  healthPath: /healthz/ready
  size: small
  visibility: public
  maxInstances: 1
  region: us-east
  owner: jordann6
  costCenter: cc-1001
  environment: dev
  databaseRef:
    name: orders
`;
const serviceEntity = (team, cloud, image = signed) => `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: ${team}-web-a
  annotations:
    platform.jordandesigns.io/repository: idp-platform-apps/${team}.web-a
    platform.jordandesigns.io/team: ${team}
    platform.jordandesigns.io/cloud: ${cloud}
    platform.jordandesigns.io/image: "${image}"
    platform.jordandesigns.io/port: "8080"
    platform.jordandesigns.io/health-path: "/healthz/ready"
    platform.jordandesigns.io/size: small
    platform.jordandesigns.io/visibility: public
    platform.jordandesigns.io/max-instances: "1"
    platform.jordandesigns.io/environment: dev
    platform.jordandesigns.io/database: orders
    platform.jordandesigns.io/cost-center: cc-1001
    platform.jordandesigns.io/requested-by: jordann6
`;
const database = (team, cloud) => `apiVersion: platform.jordandesigns.io/v1alpha1
kind: Database
metadata:
  name: orders
  namespace: ${team}
spec:
  crossplane:
    compositionSelector:
      matchLabels:
        platform.jordandesigns.io/cloud: ${cloud}
  size: small
  region: us-east
  owner: jordann6
  costCenter: cc-1001
  environment: dev
  deletionPolicy: Delete
`;
// A Database entity mirrors no value, and neither does a WebService entity
// without the repository annotation.
const plainEntity = "apiVersion: backstage.io/v1alpha1\nkind: Resource\nmetadata:\n  name: x\n";

// A PATH holding only what the checker needs, minus one tool.
const which = (t) => execFileSync("sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).trim();
function pathWithout(missing, fake) {
  const dir = mkdtempSync(join(work, "path-"));
  for (const t of ["node", "crossplane", "kyverno", "bash", "sh", "dirname", "basename", "sed", "grep", "head", "awk", "sort", "wc", "tr", "comm", "mktemp", "rm"])
    if (t !== missing) symlinkSync(which(t), join(dir, t));
  if (fake) { writeFileSync(join(dir, missing), `#!/bin/sh\n${fake}\n`); chmodSync(join(dir, missing), 0o755); }
  return dir;
}
const noNetwork = { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" };

const S = "web-a.webservice.yaml", D = "orders.yaml";
const svc = (over = {}) => ({ team: "team-demo", file: S, claim: service("team-demo", "aws"), entity: serviceEntity("team-demo", "aws"), ...over });
const db = (over = {}) => ({ team: "team-demo", file: D, claim: database("team-demo", "aws"), entity: plainEntity, ...over });
const edit = (c, from, to) => { if (!c.claim.includes(from)) throw new Error(`fixture has no ${from}`); return { ...c, claim: c.claim.replace(from, to) }; };
const azure = svc({ team: "team-ops", claim: service("team-ops", "azure"), entity: serviceEntity("team-ops", "azure") });
const gcp = svc({ team: "team-data", claim: service("team-data", "gcp"), entity: serviceEntity("team-data", "gcp") });
const loose = svc({ entity: plainEntity });

// [name, tree, expected exit, expected check/rule findings, options]
const cases = [
  ["service on aws", svc(), 0, [], { online: true, args: ["--team", "team-demo"] }],
  ["service on azure", azure, 0, []],
  ["two services at once, each verified", svc(), 0, [], { online: true, also: { ...svc(), file: "web-b.webservice.yaml" } }],
  ["service on gcp", gcp, 0, []],
  ["database on aws", db(), 0, [], { online: true }],
  ["database on azure", db({ team: "team-ops", claim: database("team-ops", "azure") }), 0, []],
  ["database on gcp", db({ team: "team-data", claim: database("team-data", "gcp") }), 0, []],

  // B6
  ["public access on a database", edit(db(), "  size: small", "  size: small\n  publiclyAccessible: true"), 1, ["schema/unknownField"], { text: "spec.publiclyAccessible" }],
  ["another team's cloud", edit(loose, "cloud: aws", "cloud: gcp"), 1, ["policy/restrict-team-clouds"]],
  ["size outside the list", edit(db(), "size: small", "size: xlarge"), 1, ["schema/schema", "policy/restrict-sizes"], { text: "spec.size" }],
  ["other registry, new claim", edit(loose, signed, `docker.io/library/nginx@${digest}`), 1, ["policy/restrict-image-registry"]],
  ["other registry, as a deploy to a claim whose entity is unchanged", edit(svc(), signed, `docker.io/library/nginx@${digest}`), 1, ["policy/restrict-image-registry", "pairing/check-claim-entities"]],
  ["internal on aws", edit(loose, "visibility: public", "visibility: internal"), 1, ["policy/deny-internal-webservice-aws"]],
  ["internal on aws by leaving visibility out", edit(loose, "  visibility: public\n", ""), 1, ["policy/deny-internal-webservice-aws"]],
  ["internal on gcp is allowed", { ...edit(gcp, "visibility: public", "visibility: internal"), entity: plainEntity }, 0, []],

  // caller, shape and pairing
  ["another caller's team", svc(), 1, ["context/namespace-matches-team"], { args: ["--team=team-data"] }],
  ["a namespace that is not the folder", edit(loose, "namespace: team-demo", "namespace: team-data"), 1, ["context/namespace-matches-folder", "policy/restrict-team-clouds"]],
  ["an unknown kind", edit(svc(), "kind: WebService", "kind: Queue"), 1, ["schema/supported-kind"]],
  ["a kind named like a built-in property", edit(svc(), "kind: WebService", "kind: constructor"), 1, ["schema/supported-kind"]],
  ["a core Secret", svc({ claim: "apiVersion: v1\nkind: Secret\nmetadata: {name: x, namespace: team-demo}\n" }), 1, ["schema/supported-kind"]],
  ["an unknown field", edit(svc(), "  port: 8080", "  port: 8080\n  replicas: 9"), 1, ["schema/unknownField"]],
  ["a missing owner", edit(loose, "  owner: jordann6\n", ""), 1, ["schema/schema", "policy/require-tags"]],
  ["a closed cost center", edit(loose, "cc-1001", "cc-9999"), 1, ["policy/restrict-cost-centers"]],
  ["a tag in place of a digest", edit(loose, signed, "public.ecr.aws/docker/library/nginx:1.27"), 1, ["schema/schema"]],
  ["a Composition named directly", edit(loose, "    compositionSelector:", "    compositionRef: {name: other}\n    compositionSelector:"), 1, ["policy/restrict-sizes"]],
  ["a mismatched catalog entity", edit(svc(), "maxInstances: 1", "maxInstances: 3"), 1, ["pairing/check-claim-entities"], { text: "maxInstances is '3'" }],
  ["a missing catalog entity", svc({ entity: null }), 1, ["pairing/check-claim-entities"], { text: "missing catalog entity" }],
  ["two documents in one file", svc({ claim: `${service("team-demo", "aws")}---\n${database("team-demo", "aws")}` }), 1, ["parse/one-document"]],
  ["an empty file", svc({ claim: "" }), 1, ["parse/one-document"]],
  ["broken YAML", svc({ claim: "kind: [WebService\n" }), 1, ["parse/invalid-yaml"]],
  ["a duplicate key", edit(svc(), "  size: small", "  size: small\n  size: large"), 1, ["parse/invalid-yaml"]],
  ["an unsigned image", edit(loose, signed, unsigned), 1, ["image-signature/verify-image-signatures"], { online: true }],
  ["one bad claim among good ones", db(), 1, ["policy/restrict-team-clouds"], { also: edit(loose, "cloud: aws", "cloud: azure") }],

  // Could not check. Never 0, and never an ordinary refusal.
  ["no network for the signature", svc(), 2, ["image-signature/verify-image-signatures"], { online: true, env: noNetwork }],
  ["registry reachable but not the trust root", svc(), 2, ["image-signature/could-not-check"], { online: true, env: { ...noNetwork, NO_PROXY: "public.ecr.aws,.cloudfront.net" }, text: "TUF" }],
  ["a registry that keeps limiting", svc(), 2, ["image-signature/verify-image-signatures"], { online: true, some: true, text: "Rate exceeded", env: { PATH: pathWithout("kyverno", `case "$*" in *crd-paths*) echo '{"results":[{"policy":"verify-image-signatures","result":"error","message":"TOOMANYREQUESTS: Rate exceeded"}]}'; exit 1;; *) exec ${which("kyverno")} "$@";; esac`) } }],
  ["no network and no cached schema", db(), 2, ["schema/could-not-check"], { env: { ...noNetwork, CROSSPLANE_SCHEMA_CACHE: join(work, "empty-cache") } }],
  ["kyverno missing", db(), 2, ["policy/could-not-check"], { env: { PATH: pathWithout("kyverno") }, text: "kyverno is not installed" }],
  ["crossplane missing", db(), 2, ["schema/could-not-check"], { env: { PATH: pathWithout("crossplane") }, text: "crossplane is not installed" }],
  ["node missing", db(), 2, ["parse/checker-crashed"], { env: { PATH: pathWithout("node") } }],
  ["node crashing with exit 1", db(), 2, ["parse/checker-crashed"], { env: { PATH: pathWithout("node", "exit 1") } }],
  ["node exiting 0 without a verdict", db(), 2, ["parse/checker-crashed"], { env: { PATH: pathWithout("node", "exit 0") } }],
  ["kyverno succeeding with no report", db(), 2, ["policy/could-not-check"], { env: { PATH: pathWithout("kyverno", "exit 0") } }],
  ["kyverno reporting on no policy", db(), 2, ["policy/restrict-sizes"], { env: { PATH: pathWithout("kyverno", `echo '{"results":[]}'`) }, some: true }],
  ["crossplane passing a claim it did not list", db(), 2, ["schema/could-not-check"], { env: { PATH: pathWithout("crossplane", `echo '{"summary":{"total":0},"resources":[]}'`) } }],
  ["a tool that hangs", db(), 2, ["policy/could-not-check"], { env: { PATH: pathWithout("kyverno", "exec /bin/sleep 30"), VALIDATE_CLAIM_TIMEOUT_MS: "3000" }, text: "timed out" }],
  ["a refusal beside a check that could not run", edit(db(), "size: small", "size: xlarge"), 2, ["schema/schema", "policy/could-not-check"], { env: { PATH: pathWithout("kyverno") } }],
  ["a file that does not exist", db(), 2, ["parse/unreadable-file"], { files: ["claims/team-demo/nope.yaml"] }],
  ["no file", db(), 2, ["parse/usage"], { files: [] }],
  ["an unknown option", db(), 2, ["parse/usage"], { args: ["--force"] }],
  ["--team with no value", db(), 2, ["parse/usage"], { args: ["--team="] }],
];

function write(tree, t) {
  for (const [dir, text] of [[`claims/${t.team}`, t.claim], [`backstage/catalog/resources/${t.team}`, t.entity]]) {
    if (text === null) continue;
    mkdirSync(join(tree, dir), { recursive: true });
    writeFileSync(join(tree, dir, t.file), text);
  }
  return `claims/${t.team}/${t.file}`;
}

let failed = 0;
async function check([name, t, exit, rules, o = {}], i) {
  const tree = join(work, `case-${i}`);
  const files = [write(tree, t), ...(o.also ? [write(tree, o.also)] : [])];
  const args = ["--output", "json", ...(o.online ? [] : ["--offline"]), ...(o.args ?? []), ...(o.files ?? files)];
  const env = { ...process.env, ...o.env };
  const r = await new Promise((done) => execFile(which("bash"), [join(root, "scripts/validate-claim"), ...args],
    { cwd: tree, env, maxBuffer: 16 << 20 }, (err, stdout) => done({ code: err ? err.code : 0, stdout })));
  const problems = [];
  let doc = null;
  try { doc = JSON.parse(r.stdout); } catch { problems.push(`output is not JSON: ${r.stdout.slice(0, 200)}`); }
  if (r.code !== exit) problems.push(`exit ${r.code}, wanted ${exit}`);
  if (doc) {
    if (!contract(doc)) problems.push(`breaks the contract: ${ajv.errorsText(contract.errors)}`);
    if (doc.result !== ["valid", "refused", "error"][exit]) problems.push(`result ${doc.result}`);
    const got = [...new Set(doc.findings.map((f) => `${f.check}/${f.rule}`))].sort();
    const want = [...rules].sort();
    if (o.some ? !want.every((w) => got.includes(w)) : got.join() !== want.join()) problems.push(`findings [${got}], wanted [${want}]`);
    if (o.text && !doc.findings.some((f) => f.message.includes(o.text))) problems.push(`no finding says "${o.text}"`);
    if (problems.length) problems.push(JSON.stringify(doc.findings));
  }
  console.log(`${problems.length ? "FAIL" : "ok  "} exit ${exit}  ${name}${rules.length ? `  (${rules.join(", ")})` : ""}`);
  for (const p of problems) { console.log(`       ${p}`); failed = 1; }
}

// One claim first, so the schema cache is filled once and not by every case.
await check(cases[4], 4);
const queue = cases.map((c, i) => [c, i]).filter(([, i]) => i !== 4);
await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await check(...queue.shift()); }));
console.log(`${cases.length} cases`);
process.exitCode = failed;
