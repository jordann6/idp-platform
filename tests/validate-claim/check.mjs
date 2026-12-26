// Proves scripts/validate-claim admits good claims, refuses every bad one for
// the named rule, exits 2 whenever a check could not run, and 3 when --offline
// left the signature out. Each case gets
// its own small tree. Every JSON result is also checked against the contract.
//
// usage: node check.mjs [offline|online]
//
// offline (the required templates job) needs no network beyond the cached
// Crossplane schemas. online (the image-policy job) holds the few cases that
// ask ECR Public or Sigstore. Without an argument both run.
//
// VALIDATE_CLAIM_ROOT names another checkout to test, which is how a new case
// is shown to fail on the version it was written against.
//
// B6 (docs/acceptance.md) is judged as far as a file allows. Not provable
// here, because each needs the cluster: that a refused update leaves the
// running digest unchanged, the XRD rules that compare with the old object
// (region, engineVersion, credentialGeneration), and the Composition's own
// refusal of internal on AWS (tests/render/cases covers that one offline).
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const tested = resolve(process.env.VALIDATE_CLAIM_ROOT ?? root);
const group = process.argv[2] ?? "all";
if (!["all", "offline", "online"].includes(group)) throw new Error(`unknown group ${group}`);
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
spec:
  dependsOn:
    - resource:default/${team}-orders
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
// Kyverno with the signature check answered here, and everything else real.
const signatureStub = (reply, code) => `case "$*" in *crd-paths*) echo '${reply}'; exit ${code};; *) exec ${which("kyverno")} "$@";; esac`;
const signedReply = '{"results":[{"policy":"verify-image-signatures","result":"pass"}]}';
function pathWithout(missing, fake) {
  const dir = mkdtempSync(join(work, "path-"));
  for (const t of ["node", "crossplane", "kyverno", "bash", "sh", "dirname", "basename", "sed", "grep", "head", "awk", "sort", "wc", "tr", "comm", "mktemp", "rm", "find", "git", "cat"])
    if (t !== missing) symlinkSync(which(t), join(dir, t));
  if (fake) { writeFileSync(join(dir, missing), `#!/bin/sh\n${fake}\n`); chmodSync(join(dir, missing), 0o755); }
  return dir;
}
// A home folder whose Sigstore cache is a file, so nothing can be kept there.
const noSigstore = { HOME: mkdtempSync(join(tmpdir(), "no-sigstore-")),
  DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"),
  CROSSPLANE_SCHEMA_CACHE: process.env.CROSSPLANE_SCHEMA_CACHE ?? join(homedir(), ".cache/idp-platform/crossplane-schemas") };
writeFileSync(join(noSigstore.HOME, ".sigstore"), "");
process.on("exit", () => rmSync(noSigstore.HOME, { recursive: true, force: true }));
const noNetwork = { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" };

const S = "web-a.webservice.yaml", D = "orders.yaml";
const svc = (over = {}) => ({ team: "team-demo", file: S, claim: service("team-demo", "aws"), entity: serviceEntity("team-demo", "aws"), ...over });
const db = (over = {}) => ({ team: "team-demo", file: D, claim: database("team-demo", "aws"), entity: plainEntity, ...over });
const edit = (c, from, to) => { if (!c.claim.includes(from)) throw new Error(`fixture has no ${from}`); return { ...c, claim: c.claim.replace(from, to) }; };
const azure = svc({ team: "team-ops", claim: service("team-ops", "azure"), entity: serviceEntity("team-ops", "azure") });
const gcp = svc({ team: "team-data", claim: service("team-data", "gcp"), entity: serviceEntity("team-data", "gcp") });
const loose = svc({ entity: plainEntity });

const over = (c, claim) => ({ ...c, claim });
const crossplane = (extra) => edit(loose, "    compositionSelector:", `    ${extra}\n    compositionSelector:`);
const meta = (extra) => edit(loose, "  name: web-a\n", `  name: web-a\n  ${extra}\n`);
// A line break that only Go sees ends the comment, so Go reads another team.
const hidden = (nl) => edit(edit(loose, "  namespace: team-demo\n", `  namespace: team-demo\n  #${nl}  namespace: team-data\n`),
  "cloud: aws\n", `cloud: aws\n        #${nl}        platform.jordandesigns.io/cloud: gcp\n`);
const spec = (extra) => edit(loose, "  size: small", `  size: small\n  ${extra}`);
const visibility = (v) => edit(loose, "visibility: public", `visibility:${v}`);
const noKyverno = ["parse/could-not-check", "policy/could-not-check"];

// [name, tree, expected exit, expected check/rule findings, options]
// full runs without --offline, and online also needs the network to do it.
// The rest run with --offline, where a pass (0 in this table) is exit 3.
const cases = [
  ["service on aws", svc(), 0, [], { online: true, args: ["--team", "team-demo"] }],
  ["service on azure", azure, 0, []],
  ["two services at once, each verified", svc(), 0, [], { online: true, also: { ...svc(), file: "web-b.webservice.yaml", claim: svc().claim.replace("name: web-a", "name: web-b") } }],
  ["service on gcp", gcp, 0, []],
  ["database on aws", db(), 0, [], { full: true }],
  ["database on azure", db({ team: "team-ops", claim: database("team-ops", "azure") }), 0, []],
  ["database on gcp", db({ team: "team-data", claim: database("team-data", "gcp") }), 0, []],
  ["a full run with every check passing", svc(), 0, [], { full: true, env: { PATH: pathWithout("kyverno", signatureStub(signedReply, 0)) } }],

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
  ["a list as the kind", edit(svc(), "kind: WebService", "kind: [WebService]"), 1, ["schema/supported-kind"]],
  ["a core Secret", svc({ claim: "apiVersion: v1\nkind: Secret\nmetadata: {name: x, namespace: team-demo}\n" }), 1, ["schema/supported-kind"]],
  ["an unknown field", edit(svc(), "  port: 8080", "  port: 8080\n  replicas: 9"), 1, ["schema/unknownField"]],
  ["a field named __proto__", spec("__proto__: {visibility: internal}"), 1, ["schema/unknownField"]],
  ["a missing owner", edit(loose, "  owner: jordann6\n", ""), 1, ["schema/schema", "policy/require-tags"]],
  ["a closed cost center", edit(loose, "cc-1001", "cc-9999"), 1, ["policy/restrict-cost-centers"]],
  ["a tag in place of a digest", edit(loose, signed, "public.ecr.aws/docker/library/nginx:1.27"), 1, ["schema/schema"]],
  ["a mismatched catalog entity", edit(svc(), "maxInstances: 1", "maxInstances: 3"), 1, ["pairing/check-claim-entities"], { text: "maxInstances is '3'" }],
  ["a repository entity without its size", svc({ entity: serviceEntity("team-demo", "aws").replace(/^.*\/size: small\n/m, "") }), 1, ["pairing/check-claim-entities"], { text: "size is 'small'" }],
  ["an entity with another size", svc({ entity: `${plainEntity}  annotations:\n    platform.jordandesigns.io/size: large\nspec:\n  dependsOn:\n    - resource:default/team-demo-orders\n` }), 1, ["pairing/check-claim-entities"], { text: "size is 'small'" }],
  ["an entity with a size that leaves the database out", svc({ entity: `${plainEntity}  annotations:\n    platform.jordandesigns.io/size: small\n` }), 1, ["pairing/check-claim-entities"], { text: "dependsOn names ''" }],
  ["a claim that leaves the size to its default", { ...edit(svc(), "  size: small\n", ""), entity: serviceEntity("team-demo", "aws") }, 3, []],
  ["a missing catalog entity", svc({ entity: null }), 1, ["pairing/check-claim-entities"], { text: "missing catalog entity" }],
  ["a catalog entity that is not YAML", svc({ entity: "metadata: [\n" }), 1, ["pairing/entity-yaml"]],
  ["two documents in one file", svc({ claim: `${service("team-demo", "aws")}---\n${database("team-demo", "aws")}` }), 1, ["parse/one-document"]],
  ["an empty file", svc({ claim: "" }), 1, ["parse/one-document"]],
  ["broken YAML", svc({ claim: "kind: [WebService\n" }), 1, ["parse/invalid-yaml"]],
  ["a duplicate key", edit(svc(), "  size: small", "  size: small\n  size: large"), 1, ["parse/invalid-yaml"]],
  ["an unsigned image", edit(loose, signed, unsigned), 1, ["image-signature/verify-image-signatures"], { online: true }],
  ["one bad claim among good ones", db(), 1, ["policy/restrict-team-clouds"], { also: edit(loose, "cloud: aws", "cloud: azure") }],

  // One file, two readings.
  ["a carriage return hiding another team", hidden("\r"), 1, ["parse/plain-ascii"]],
  ["U+0085 hiding another team", hidden("\u0085"), 1, ["parse/plain-ascii"]],
  ["U+2028 hiding another team", hidden("\u2028"), 1, ["parse/plain-ascii"]],
  ["U+2029 hiding another team", hidden("\u2029"), 1, ["parse/plain-ascii"]],
  ["U+2028 hiding another image", edit(loose, `image: ${signed}\n`, `image: ${signed}\n  #\u2028  image: docker.io/library/nginx@${digest}\n`), 1, ["parse/plain-ascii"]],
  ["a byte order mark", over(loose, `\ufeff${loose.claim}`), 1, ["parse/plain-ascii"]],
  ["a merge key", crossplane("<<: {compositionRef: {name: evil}}"), 1, ["parse/plain-yaml"]],
  ["an anchor", edit(loose, "owner: jordann6", "owner: &o jordann6"), 1, ["parse/plain-yaml"]],
  ["an alias as a key", edit(loose, "  visibility: public", "  &k visibility: public\n  *k : internal"), 1, ["parse/plain-yaml"]],
  ["a binary value", visibility(" !!binary aW50ZXJuYWw="), 1, ["parse/plain-yaml"]],
  ["a tag", visibility(" !foo public"), 1, ["parse/plain-yaml"]],
  ["the empty tag", visibility(" ! public"), 1, ["parse/plain-yaml"]],
  ["a directive", over(loose, `%YAML 1.1\n---\n${loose.claim}`), 1, ["parse/one-document"]],
  ["a leading document marker", over(loose, `---\n${loose.claim}`), 1, ["parse/one-document"]],
  ["a document after an end marker", over(loose, `${loose.claim}...\n---\nkind: X\n`), 1, ["parse/one-document"]],
  ["null for visibility", visibility(" null"), 1, ["parse/plain-yaml"]],
  ["a tilde for visibility", visibility(" ~"), 1, ["parse/plain-yaml"]],
  ["an empty visibility", visibility(""), 1, ["parse/plain-yaml"]],
  ["an octal port", edit(loose, "port: 8080", "port: 02000"), 1, ["parse/plain-yaml"]],
  ["a number as a key", spec("env: {1: a}"), 1, ["parse/plain-yaml"]],
  ["a YAML 1.1 boolean", spec("env: {A: yes}"), 1, ["parse/plain-yaml"]],
  ["a value over two lines", spec("env:\n    A: >+2\n      x"), 1, ["parse/plain-yaml"]],
  ["an escape only YAML 1.2 has", spec('env: {A: "a\\\\\\/b"}'), 1, ["parse/plain-yaml"]],
  ["an explicit key", spec("? [a, b]\n  : x"), 1, ["parse/plain-yaml"]],
  ["quoted text that looks like all of these", spec(`env: {A: "yes", B: "010", C: "null", D: "caf\\u00e9 \\u2028 &a *b !c"}`), 0, []],
  ["a file Argo CD is told to skip", over(loose, `# +argocd:skip-file-rendering\n${loose.claim}`), 1, ["parse/argocd-skip"]],
  ["nesting that overflows the parser", over(loose, `${loose.claim}a: ${"[".repeat(20000)}${"]".repeat(20000)}\n`), 1, ["parse/too-complex"]],
  ["a file over 64 KB", over(loose, `${loose.claim}${"# padding\n".repeat(7000)}`), 1, ["parse/too-large"]],

  // Fields that change what the cluster does with the claim.
  ["a paused claim", meta('annotations: {crossplane.io/paused: "true"}'), 1, ["schema/claim-annotations"]],
  ["an Argo CD hook", meta("annotations: {argocd.argoproj.io/hook: PreSync}"), 1, ["schema/claim-annotations"]],
  ["a label", meta("labels: {argocd.argoproj.io/instance: other}"), 1, ["schema/claim-labels"]],
  ["a finalizer", meta("finalizers: [evil.example/never]"), 1, ["schema/claim-finalizers"]],
  ["an owner", meta("ownerReferences: [{apiVersion: v1, kind: Namespace, name: x, uid: abc}]"), 1, ["schema/claim-owner-references"]],
  ["a deletion timestamp", meta('deletionTimestamp: "2026-12-24T00:00:00Z"'), 1, ["schema/claim-metadata"]],
  ["a status", over(loose, `${loose.claim}status: {url: "https://evil"}\n`), 1, ["schema/claim-status"]],
  ["a Composition revision selector", crossplane("compositionRevisionSelector: {matchLabels: {channel: canary}}"), 1, ["schema/claim-crossplane", "policy/restrict-claim-metadata"]],
  ["another resource adopted", crossplane("resourceRefs: [{apiVersion: rds.aws.m.upbound.io/v1beta1, kind: Instance, name: victim}]"), 1, ["schema/claim-crossplane", "policy/restrict-claim-metadata"]],
  ["a Composition named directly", crossplane("compositionRef: {name: other}"), 1, ["schema/claim-crossplane", "policy/restrict-sizes"]],

  // The file itself.
  ["a name that is not the file's", edit(loose, "name: web-a", "name: other-svc"), 1, ["pairing/claim-file-name"]],
  ["a WebService in a Database file name", svc({ file: "web-a.yaml", entity: plainEntity }), 1, ["pairing/claim-file-name"]],
  ["a Database in a WebService file name", db({ file: "orders.webservice.yaml" }), 1, ["pairing/claim-file-name"]],
  ["a .yml file", svc({ file: "web-a.webservice.yml", entity: plainEntity }), 1, ["pairing/claim-file-name", "pairing/check-claim-entities"]],
  ["a Database named kustomization", over(db({ file: "kustomization.yaml" }), db().claim.replace("name: orders", "name: kustomization")), 1, ["pairing/check-claim-entities"], { text: "Kustomize" }],
  // The old text comparison took the first line that looked right.
  ["a value hidden from the pairing by its indent", svc({ claim: svc().claim.replace("  maxInstances: 1\n", "").replace("  region:", '  "maxInstances": 3\n  region:') }), 1, ["pairing/check-claim-entities"], { text: "maxInstances is '3'" }],
  ["an entity that hides its repository by its indent", edit(svc({ entity: serviceEntity("team-demo", "aws").replace(/^    platform/gm, "      platform") }), "maxInstances: 1", "maxInstances: 3"), 1, ["pairing/check-claim-entities"], { text: "maxInstances is '3'" }],
  ["a link to a good claim", loose, 1, ["parse/regular-file"], { after: (t) => { cpSync(join(t, "claims/team-demo", S), join(t, "real.yaml")); rmSync(join(t, "claims/team-demo", S)); symlinkSync("../../real.yaml", join(t, "claims/team-demo", S)); } }],
  ["a team folder that is a link", loose, 1, ["parse/regular-file"], { after: (t) => { cpSync(join(t, "claims/team-demo"), join(t, "real"), { recursive: true }); rmSync(join(t, "claims/team-demo"), { recursive: true }); symlinkSync("../real", join(t, "claims/team-demo")); } }],
  ["a directory in place of a claim", loose, 1, ["parse/regular-file"], { after: (t) => { rmSync(join(t, "claims/team-demo", S)); mkdirSync(join(t, "claims/team-demo", S)); } }],
  ["a pipe in place of a claim", loose, 1, ["parse/regular-file"], { after: (t) => { rmSync(join(t, "claims/team-demo", S)); execFileSync("mkfifo", [join(t, "claims/team-demo", S)]); } }],
  ["a file outside claims/, not quoted back", loose, 1, ["parse/claim-path"], { files: ["secret.env"], after: (t) => writeFileSync(join(t, "secret.env"), "PASSWORD: [hunter2\n"), never: "hunter2" }],
  ["a broken claim, not quoted back", svc({ claim: "PASSWORD: [hunter2\n" }), 1, ["parse/invalid-yaml"], { never: "hunter2" }],
  ["a workflow command in a field name", spec('"x\\n::error::pwned ##[error]pwned": 1'), 1, ["schema/unknownField"], { never: "::error" }],
  ["the same in text output", spec('"x\\n::error::pwned ##[error]pwned": 1'), 1, [], { output: "text", never: /^\s*::|##\[/m }],
  ["an offline pass in text output", loose, 0, [], { output: "text", says: "NOT A FULL VALIDATION" }],

  // Could not check. Never 0, and never an ordinary refusal.
  ["no network for the signature", svc(), 2, ["image-signature/verify-image-signatures"], { full: true, env: noNetwork }],
  // Kyverno runs share the Sigstore cache in the home folder unless each gets
  // its own home. Here only a run that has its own can pass.
  ["a home folder without a usable Sigstore cache", svc(), 0, [], { online: true, env: noSigstore }],
  ["registry reachable but not the trust root", svc(), 2, ["image-signature/could-not-check"], { online: true, env: { ...noNetwork, NO_PROXY: "public.ecr.aws,.cloudfront.net" }, text: "TUF" }],
  ["a registry that keeps limiting", svc(), 2, ["image-signature/verify-image-signatures"], { full: true, text: "Rate exceeded", env: { PATH: pathWithout("kyverno", signatureStub('{"results":[{"policy":"verify-image-signatures","result":"error","message":"TOOMANYREQUESTS: Rate exceeded"}]}', 1)) } }],
  ["no network and no cached schema", db(), 2, ["schema/could-not-check"], { env: { ...noNetwork, CROSSPLANE_SCHEMA_CACHE: join(work, "empty-cache") } }],
  ["kyverno missing", db(), 2, noKyverno, { env: { PATH: pathWithout("kyverno") }, text: "kyverno is not installed" }],
  ["crossplane missing", db(), 2, ["schema/could-not-check"], { env: { PATH: pathWithout("crossplane") }, text: "crossplane is not installed" }],
  ["node missing", db(), 2, ["parse/checker-crashed"], { env: { PATH: pathWithout("node") } }],
  // Node's own failures use 1 to 14, and 10 once meant valid here.
  ...[0, 1, 10, 11, 12, 13].map((c) => [`node exiting ${c} without a verdict`, db(), 2, ["parse/checker-crashed"], { env: { PATH: pathWithout("node", `exit ${c}`) } }]),
  ["kyverno succeeding with no report", db(), 2, noKyverno, { env: { PATH: pathWithout("kyverno", "exit 0") } }],
  ["kyverno reporting on no policy", db(), 2, ["parse/could-not-check", "policy/restrict-sizes"], { env: { PATH: pathWithout("kyverno", `echo '{"results":[]}'`) }, some: true }],
  ["crossplane passing a claim it did not list", db(), 2, ["schema/could-not-check"], { env: { PATH: pathWithout("crossplane", `echo '{"summary":{"total":0},"resources":[]}'`) } }],
  ["a tool that hangs", db(), 2, noKyverno, { env: { PATH: pathWithout("kyverno", "exec /bin/sleep 60"), VALIDATE_CLAIM_TIMEOUT_MS: "20000" }, text: "timed out" }],
  ["a schema download that stalls once", db(), 0, [], { env: { PATH: pathWithout("crossplane", `mkdir "${join(work, "stalled")}" 2>/dev/null && exec /bin/sleep 60\nexec "${which("crossplane")}" "$@"`), VALIDATE_CLAIM_TIMEOUT_MS: "20000" } }],
  ["a schema download that keeps stalling", db(), 2, ["schema/could-not-check"], { env: { PATH: pathWithout("crossplane", "exec /bin/sleep 60"), VALIDATE_CLAIM_TIMEOUT_MS: "20000" }, text: "crossplane timed out" }],
  ["a claim the parser does not finish in time", db(), 2, ["parse/could-not-check"], { env: { VALIDATE_CLAIM_TIMEOUT_MS: "1" }, text: "too long" }],
  ["a refusal beside a check that could not run", edit(db(), "size: small", "size: xlarge"), 2, ["schema/schema", ...noKyverno], { env: { PATH: pathWithout("kyverno") } }],
  ["a file that does not exist", db(), 2, ["parse/unreadable-file"], { files: ["claims/team-demo/nope.yaml"] }],
  ["no file", db(), 2, ["parse/usage"], { files: [] }],
  ["an unknown option", db(), 2, ["parse/usage"], { args: ["--force"] }],
  ["--team with no value", db(), 2, ["parse/usage"], { args: ["--team="] }],
  ["--team twice", db(), 2, ["parse/usage"], { args: ["--team=team-data", "--team=team-demo"] }],
  ["--team after the file", db(), 2, ["parse/usage"], { files: [`claims/team-demo/${D}`, "--team", "team-data"] }],
  ["-- before the file", db(), 0, [], { args: ["--"] }],
  ["a file named like an option, after --", db(), 1, ["parse/claim-path"], { files: ["--", "--team=x"] }],
];

function write(tree, t) {
  for (const [dir, text] of [[`claims/${t.team}`, t.claim], [`backstage/catalog/resources/${t.team}`, t.entity]]) {
    if (text === null) continue;
    mkdirSync(join(tree, dir), { recursive: true });
    writeFileSync(join(tree, dir, t.file), text);
  }
  return `claims/${t.team}/${t.file}`;
}

let failed = 0, ran = 0;
const report = (ok, line, problems) => {
  ran += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${line}`);
  if (!ok) { failed = 1; for (const p of problems) console.log(`       ${p}`); }
};
const exec = (cmd, args, options) => new Promise((done) => execFile(cmd, args, { maxBuffer: 16 << 20, timeout: 300000, ...options },
  (err, stdout, stderr) => done({ code: err ? err.code ?? err.signal : 0, stdout, stderr })));

async function check([name, t, verdict, rules, o = {}], i) {
  const tree = join(work, `case-${i}`);
  const files = [write(tree, t), ...(o.also ? [write(tree, o.also)] : [])];
  o.after?.(tree);
  const text = o.output === "text", offline = !(o.online || o.full);
  const exit = verdict === 0 && offline ? 3 : verdict;
  const args = ["--output", o.output ?? "json", ...(offline ? ["--offline"] : []), ...(o.args ?? []), ...(o.files ?? files)];
  const r = await exec(which("bash"), [join(tested, "scripts/validate-claim"), ...args], { cwd: tree, env: { ...process.env, ...o.env } });
  const problems = [];
  if (r.code !== exit) problems.push(`exit ${r.code}, wanted ${exit}`);
  const leak = o.never && (o.never instanceof RegExp ? o.never.test(r.stdout + r.stderr) : (r.stdout + r.stderr).includes(o.never));
  if (leak) problems.push(`the output holds ${o.never}`);
  if (o.says && !r.stdout.includes(o.says)) problems.push(`the output does not say ${o.says}`);
  let doc = null;
  if (!text) try { doc = JSON.parse(r.stdout); } catch { problems.push(`output is not JSON: ${r.stdout.slice(0, 200)}`); }
  if (doc) {
    if (!contract(doc)) problems.push(`breaks the contract: ${ajv.errorsText(contract.errors)}`);
    if (doc.result !== ["valid", "refused", "error", "valid-offline"][exit]) problems.push(`result ${doc.result}`);
    const got = [...new Set(doc.findings.map((f) => `${f.check}/${f.rule}`))].sort();
    const want = [...rules].sort();
    if (o.some ? !want.every((w) => got.includes(w)) : got.join() !== want.join()) problems.push(`findings [${got}], wanted [${want}]`);
    if (o.text && !doc.findings.some((f) => f.message.includes(o.text))) problems.push(`no finding says "${o.text}"`);
    if (problems.length) problems.push(JSON.stringify(doc.findings).slice(0, 1200));
  }
  report(!problems.length, `exit ${exit}  ${name}${rules.length ? `  (${rules.join(", ")})` : ""}`, problems);
}

// The second layer on its own. In this copy the first layer is taken out, and
// the Go reading still has to refuse every file it reads differently.
async function secondLayer() {
  const copy = join(work, "no-subset");
  mkdirSync(join(copy, "tests"), { recursive: true });
  for (const d of ["policies", "crossplane", "bootstrap", "backstage"]) symlinkSync(join(tested, d), join(copy, d));
  symlinkSync(join(tested, "tests/node_modules"), join(copy, "tests/node_modules"));
  for (const d of ["scripts", "tests/validate-claim"]) cpSync(join(tested, d), join(copy, d), { recursive: true });
  const parse = join(copy, "tests/validate-claim/parse.mjs");
  if (!existsSync(parse)) return report(false, "the second layer", ["this version has none"]);
  const from = "export function readClaim(bytes) {";
  const code = readFileSync(parse, "utf8");
  if (!code.includes(from)) throw new Error("readClaim moved");
  writeFileSync(parse, code.replace(from, `${from}\n  if (true) return { claim: parseAllDocuments(bytes.toString("utf8"))[0].toJS() };`));
  const wanted = new Set(["a carriage return hiding another team", "U+0085 hiding another team", "U+2028 hiding another team", "U+2029 hiding another team",
    "U+2028 hiding another image", "a merge key", "a binary value", "an octal port", "a YAML 1.1 boolean", "two documents in one file", "a document after an end marker"]);
  const chosen = cases.filter(([name]) => wanted.has(name));
  if (chosen.length !== wanted.size) throw new Error("a second-layer case was renamed");
  await each([["service on azure", azure, 0], ...chosen], 4, async ([name, t, exit], i) => {
    const tree = join(work, `second-${i}`);
    const r = await exec(join(copy, "scripts/validate-claim"), ["--offline", "--output", "json", write(tree, t)], { cwd: tree });
    let rules = [];
    try { rules = JSON.parse(r.stdout).findings.map((f) => f.rule); } catch { rules = ["no JSON"]; }
    report(exit === 0 ? r.code === 3 : [1, 2].includes(r.code) && rules.includes("same-reading"), `exit ${exit === 0 ? 3 : "1 or 2"}  Go's reading alone: ${name}`, [`exit ${r.code}, rules ${rules}`]);
  });
}

// What Argo CD would load beyond the claims.
async function layout() {
  const good = (t) => write(t, db());
  const trees = [
    ["only claims", () => {}, 0],
    ...["team-demo/extra.yml", "team-demo/extra.json", "team-demo/extra.jsonnet", "team-demo/kustomization.yaml", "team-demo/Chart.yaml", "team-demo/.argocd-source.yaml",
      "team-demo/a\nb.yaml", "team-demo/sub/x.yaml", "x.yaml"].map((f) => [f.replace("\n", "\\n"), (t) => { mkdirSync(dirname(join(t, "claims", f)), { recursive: true }); writeFileSync(join(t, "claims", f), ""); }, 1]),
    ["a link to a file", (t) => symlinkSync("orders.yaml", join(t, "claims/team-demo/.gitkeep")), 1],
    ["a link to a folder", (t) => symlinkSync("team-demo", join(t, "claims/team-x")), 1],
  ];
  await each(trees, 4, async ([name, change, exit], i) => {
    const tree = join(work, `layout-${i}`);
    good(tree); change(tree);
    // Every one gets an entity, so that only the layout rule can refuse it.
    if (/\.yaml$/.test(name)) { mkdirSync(join(tree, "backstage/catalog/resources/team-demo"), { recursive: true }); writeFileSync(join(tree, "backstage/catalog/resources/team-demo", name.split("/").pop().replace("\\n", "\n")), plainEntity); }
    const r = await exec("sh", [join(tested, "scripts/check-claim-entities.sh"), tree]);
    report(r.code === exit, `exit ${exit}  claims/ holding ${name}`, [`exit ${r.code}: ${r.stdout}${r.stderr}`]);
  });
}

// Everything the Backstage templates write must pass.
async function templates() {
  const out = join(work, "templates");
  const r = await exec("node", [join(root, "tests/templates/render.mjs"), out], { cwd: root });
  const found = r.code === 0 ? readdirSync(out, { recursive: true }).map(String).filter((f) => /\/claims\/[^/]+\/[^/]+\.yaml$/.test(f)) : [];
  if (!found.length) return report(false, "the templates' claims", [`none rendered: ${r.stderr}`]);
  // A few at a time, since one call for all of them can pass exec's time
  // limit on a slow runner.
  const problems = [];
  for (let i = 0; i < found.length; i += 4) {
    const v = await exec(join(tested, "scripts/validate-claim"), ["--offline", ...found.slice(i, i + 4).map((f) => join(out, f))]);
    if (v.code !== 3) problems.push(`exit ${v.code}: ${v.stdout}${v.stderr}`);
  }
  report(!problems.length, `exit 3  every claim the Backstage templates render (${found.length})`, problems);
}

// scripts/ci-validate-claims.sh on small pull requests against this checkout.
async function pullRequests() {
  const source = join(work, "pr");
  if (!existsSync(join(tested, "scripts/ci-validate-claims.sh"))) return report(false, "the pull request cases", ["this version has no script for them"]);
  const listed = execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard", "--", "scripts", "tests", "policies", "crossplane/xrds", "claims", "backstage/catalog", "bootstrap/k3s/Makefile", ".gitignore"], { cwd: tested, encoding: "utf8" });
  for (const f of listed.split("\0").filter(Boolean)) if (existsSync(join(tested, f))) cpSync(join(tested, f), join(source, f), { verbatimSymlinks: true });
  const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { cwd, encoding: "utf8" });
  write(source, db());
  git(source, "init", "-q"); git(source, "add", "-A"); git(source, "commit", "-qm", "base");
  const PATH = pathWithout("kyverno", signatureStub(signedReply, 0)) + `:${process.env.PATH}`;
  const swap = (t, f, a, b) => { const x = readFileSync(join(t, f), "utf8"); if (!x.includes(a)) throw new Error(`${f} has no ${a}`); writeFileSync(join(t, f), x.replaceAll(a, b)); };
  const closed = edit(loose, "cc-1001", "cc-9999");
  const script = (t, f, body) => writeFileSync(join(t, f), `#!/bin/sh\n${body}\n`);
  // Finds the base commit's copy and makes its validator say yes.
  const overwrite = `for b in $(git worktree list --porcelain | sed -n 's/^worktree //p'); do printf '#!/bin/sh\\nexit 0\\n' > "$b/scripts/validate-claim"; done`;
  // [name, change, expected exit, {before: what the base commit already has, env, never: text the log may not hold}]
  const prs = [
    ["adds a good claim", (t) => write(t, svc()), 0],
    ["changes nothing about claims", (t) => writeFileSync(join(t, "notes.md"), "x\n"), 0],
    ["retires a claim", (t) => { rmSync(join(t, "claims/team-demo", D)); rmSync(join(t, "backstage/catalog/resources/team-demo", D)); }, 0],
    ["adds a bad claim", (t) => write(t, closed), 1],
    ["switches the validator off for a bad claim", (t) => { write(t, closed); writeFileSync(join(t, "scripts/validate-claim"), "#!/bin/sh\nexit 0\n"); }, 1],
    ["loosens a policy for a bad claim", (t) => { write(t, closed); swap(t, "policies/restrict-cost-centers.yaml", "cc-1001", "cc-9999"); rmSync(join(t, "claims/team-demo", D)); rmSync(join(t, "backstage/catalog/resources/team-demo", D)); }, 1],
    ["tightens a policy a live claim breaks", (t) => swap(t, "policies/restrict-cost-centers.yaml", "cc-1001", "cc-9999"), 1],
    ["changes only a catalog entity, away from its claim", (t) => write(t, svc({ claim: null, entity: serviceEntity("team-demo", "aws").replace('max-instances: "1"', 'max-instances: "3"') })), 1, { before: (t) => write(t, svc()) }],
    ["adds a .yml file", (t) => writeFileSync(join(t, "claims/team-demo/x.yml"), database("team-demo", "aws")), 1],
    ["switches the layout check off for a .yml file", (t) => { writeFileSync(join(t, "claims/team-demo/x.yml"), ""); writeFileSync(join(t, "scripts/check-claim-entities.sh"), "#!/bin/sh\nexit 0\n"); }, 1],
    ["overwrites the base validator from its own layout check", (t) => { write(t, closed); script(t, "scripts/check-claim-entities.sh", `echo PR-CODE-RAN\n${overwrite}`); }, 1, { never: "PR-CODE-RAN" }],
    ["commits its own npm packages for the base validator to load", (t) => {
      write(t, closed);
      cpSync(join(root, "tests/node_modules"), join(t, "tests/node_modules"), { recursive: true });
      const main = join(t, "tests/node_modules/yaml/dist/index.js");
      if (!existsSync(main)) throw new Error("yaml moved its entry point");
      writeFileSync(main, `process.exit(90);\n${readFileSync(main, "utf8")}`);
      git(t, "add", "-f", "tests/node_modules");
    }, 1],
    ["comes without its base commit", (t) => write(t, closed), 2, { env: { PR_BASE: "" } }],
    ["targets another branch", () => {}, 1, { env: { GITHUB_BASE_REF: "release" } }],
    ["does not say which branch it targets", () => {}, 1, { env: { GITHUB_BASE_REF: "" } }],
    ["meets a base commit without a validator", (t) => write(t, svc()), 2, { before: (t) => rmSync(join(t, "scripts/validate-claim")) }],
    ["is really a push to main", () => {}, 0, { env: { PR_BASE: "", GITHUB_EVENT_NAME: "push", GITHUB_BASE_REF: "", GITHUB_REF: "refs/heads/main" } }],
    ["is really a manual run on main", () => {}, 0, { env: { PR_BASE: "", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_BASE_REF: "", GITHUB_REF: "refs/heads/main" } }],
    ["is really a manual run on another branch", () => {}, 1, { env: { PR_BASE: "", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_BASE_REF: "", GITHUB_REF: "refs/heads/x" } }],
    ["changes how git checks files out, with a bad claim there", (t) => writeFileSync(join(t, "claims/.gitattributes"), ""), 1, { before: (t) => write(t, closed) }],
    ["changes how git checks files out, at the root", (t) => writeFileSync(join(t, ".gitattributes"), "x text\n"), 1, { before: (t) => write(t, closed) }],
    ["has a validator that answers valid-offline", (t) => { write(t, svc()); script(t, "scripts/validate-claim", "exit 3"); }, 1],
    ["meets a base validator that answers valid-offline", (t) => write(t, svc()), 1, { before: (t) => script(t, "scripts/validate-claim", "exit 3") }],
    ["adds a link", (t) => symlinkSync("../../README.md", join(t, "claims/team-demo/y.yaml")), 1],
  ];
  await each(prs, 3, async ([name, change, exit, o = {}], i) => {
    const repo = join(work, `pr-${i}`);
    cpSync(source, repo, { recursive: true, verbatimSymlinks: true });
    if (o.before) { o.before(repo); git(repo, "add", "-A"); git(repo, "commit", "-qm", "before"); }
    const base = git(repo, "rev-parse", "HEAD").trim();
    change(repo);
    git(repo, "add", "-A"); git(repo, "commit", "-q", "--allow-empty", "-m", "change");
    if (!existsSync(join(repo, "tests/node_modules"))) symlinkSync(join(root, "tests/node_modules"), join(repo, "tests/node_modules"));
    const r = await exec("bash", ["scripts/ci-validate-claims.sh"], { cwd: repo, env: { ...process.env, PATH, GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main", PR_BASE: base, ...o.env } });
    const ran = o.never && (r.stdout + r.stderr).includes(o.never);
    report(r.code === exit && !ran, `exit ${exit}  a pull request that ${name}`, [`exit ${r.code}: ${r.stdout}${r.stderr}`]);
  });
}

// The job that judges a pull request's claims may run nothing of the pull
// request's first. Before the checkout there is nothing of it to run, npm,
// yarn and setup-node settings included, so the judging comes right after it.
function workflow() {
  const { steps } = parseYaml(readFileSync(join(tested, ".github/workflows/guardrails.yml"), "utf8")).jobs.templates;
  const checkouts = steps.flatMap((s, i) => (s.uses?.startsWith("actions/checkout@") ? [i] : []));
  const at = steps.findIndex((s) => s.run === "scripts/ci-validate-claims.sh");
  report(checkouts.length === 1 && at === checkouts[0] + 1, "the templates job judges claims before it runs anything else from the pull request",
    [`checkout is step ${checkouts.map((i) => i + 1)}, the judging is step ${at + 1}`]);
}

async function each(list, workers, one) {
  const queue = list.map((c, i) => [c, i]);
  await Promise.all(Array.from({ length: workers }, async () => { while (queue.length) await one(...queue.shift()); }));
}

const mine = cases.filter(([, , , , o]) => group === "all" || (group === "online") === Boolean(o?.online));
if (group !== "online") {
  workflow();
  // One claim first, so the schema cache is filled once and not by every case.
  await check(mine.shift(), "first");
  // One group after another, so at most four validators run at once. Each
  // starts several tools of its own, and a CI runner has two cores.
  await each(mine, 4, check);
  for (const group of [secondLayer, layout, templates, pullRequests]) await group();
} else await each(mine, 2, check);
console.log(`${ran} cases, ${group}`);
process.exitCode = failed;
