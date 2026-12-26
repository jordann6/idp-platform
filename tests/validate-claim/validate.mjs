// The checker behind scripts/validate-claim. It holds no platform rule of its
// own beyond the caller's context. Every other judgement comes from what the
// platform already enforces:
//
//   parse            the strict subset in parse.mjs, then Kyverno's own Go
//                    reading of the raw file must equal ours (same-reading)
//   schema           crossplane resource validate on the committed XRDs, and
//                    only the metadata and Crossplane fields the templates
//                    write
//   pairing          the file is named after the claim, and
//                    scripts/check-claim-entities.sh
//   context          the namespace is the folder's team and --team, and
//                    scripts/check-team-clouds.sh agrees that the catalog and
//                    admission still name the same clouds
//   policy           kyverno apply on every ValidatingPolicy in policies/
//   image-signature  kyverno apply on every ImageValidatingPolicy
//
// Each file is opened once and copied, and every tool judges that copy.
// Policies see the claim with the XRD's defaults filled in, as admission
// does. Without that, an AWS claim that leaves visibility out would pass here
// and be refused by the cluster, where it defaults to internal.
//
// Exit codes are private to the wrapper: 90 valid, 91 refused, 92 error,
// 93 valid-offline.
import { execFile } from "node:child_process";
import { closeSync, constants, cpSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readInWorker } from "./parse.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NAMES = ["parse", "schema", "context", "pairing", "policy", "image-signature"];
const GROUP = "platform.jordandesigns.io";
const KINDS = { Database: "databases", WebService: "webservices" };
const MAX_BYTES = 64 * 1024;
const TIMEOUT = Number(process.env.VALIDATE_CLAIM_TIMEOUT_MS ?? 90000);
// Parsing takes milliseconds, but starting the worker can take seconds on a
// busy two-core runner.
const PARSE_TIMEOUT = Math.min(30000, TIMEOUT);

const findings = [];
const status = Object.fromEntries(NAMES.map((n) => [n, "skipped"]));
const rank = { skipped: 0, pass: 1, fail: 2, error: 3 };
const mark = (check, s) => { if (rank[s] > rank[status[check]]) status[check] = s; };
const short = (m) => String(m).replace(/\s+/g, " ").trim().slice(0, 500);
const add = (s) => (file, check, rule, message, field = null) => {
  mark(check, s);
  findings.push({ file, check, rule, field, message: short(message) });
};
const refuse = add("fail");
const broken = add("error");

let output = "text", team = null, offline = false;
const files = [];

// JSON with every other character escaped. The files below are read by Go,
// where a raw U+2028 would be a line break, the very thing being checked for.
const asciiJson = (v, ...a) => JSON.stringify(v, ...a).replace(/[\x7f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// A CI log reads ::error:: at the start of a line and ##[error] anywhere in
// one as a command, so neither may come out of a file name or a tool message.
const safe = (v) => String(v).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
  .replace(/::/g, ":\\u003a").replace(/##\[/g, "##\\u005b");

function finish() {
  const states = Object.values(status);
  const result = states.includes("error") ? "error" : states.includes("fail") ? "refused"
    : states.every((s) => s === "pass") ? "valid"
    : offline && NAMES.every((n) => status[n] === (n === "image-signature" ? "skipped" : "pass")) ? "valid-offline" : null;
  if (result === null) throw new Error("a check ended without an answer");
  if (output === "json") {
    // Escaped inside the strings only, so the parsed values are unchanged.
    console.log(asciiJson({
      apiVersion: "validate.platform.jordandesigns.io/v1", kind: "ClaimValidation", result,
      files: files.length ? files : ["(none given)"],
      checks: NAMES.map((name) => ({ name, status: status[name] })), findings,
    }, null, 2).replace(/::/g, ":\\u003a").replace(/##\[/g, "##\\u005b"));
  } else {
    for (const n of NAMES) console.log(`${status[n].padEnd(7)} ${n}`);
    for (const f of findings) console.log(`- ${safe(f.file)}: ${f.check}/${safe(f.rule)}${f.field ? ` (${safe(f.field)})` : ""}: ${safe(f.message)}`);
    if (result === "valid-offline") console.log("NOT A FULL VALIDATION: --offline skipped the image signature, so this claim can still be refused");
    console.log(`${result}: ${files.map(safe).join(" ")}`);
  }
  process.exitCode = { valid: 90, refused: 91, error: 92, "valid-offline": 93 }[result];
}

// run never throws. code is null when the tool is missing, was killed or
// timed out.
const run = (cmd, args, env = {}) => new Promise((done) => {
  execFile(cmd, args, { cwd: root, timeout: TIMEOUT, maxBuffer: 64 << 20, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
    const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
    const why = err?.code === "ENOENT" ? `${cmd} is not installed` : err?.killed ? `${cmd} timed out` : short(stderr) || `${cmd} failed`;
    done({ code, stdout, stderr, why, late: Boolean(err?.killed) });
  });
});
// The tools may print a progress line before the JSON.
const json = (text) => { try { return JSON.parse(text.slice(text.search(/^\{/m))); } catch { return null; } };

function usage(message) {
  broken(files[0] ?? "(none given)", "parse", "usage", message);
  finish();
}

async function main() {
  const { parseAllDocuments } = await import("yaml");
  const readYaml = (path) => parseAllDocuments(readFileSync(path, "utf8")).map((d) => d.toJS()).filter(Boolean);

  const args = process.argv.slice(2);
  const seen = new Set();
  let bad = null, only = false;
  while (args.length) {
    let a = args.shift(), v;
    if (only || !a.startsWith("-")) { files.push(a); continue; }
    if (files.length) { bad ??= `options come before the files, not after (use -- before a file whose name starts with a dash)`; continue; }
    if (a === "--") { only = true; continue; }
    const eq = /^(--[a-z]+)=(.*)$/s.exec(a);
    if (eq) [, a, v] = eq;
    if (seen.has(a)) bad ??= `${a} is given twice`;
    seen.add(a);
    if (a === "--offline" && v === undefined) offline = true;
    else if (a === "--team" || a === "--output") {
      v ??= args.shift();
      if (!v || (!eq && v.startsWith("-"))) bad ??= `${a} needs a value`;
      else if (a === "--team") team = v;
      else if (v === "text" || v === "json") output = v;
      else bad ??= "--output is text or json";
    } else bad ??= `unknown option ${a}`;
  }
  if (bad) return usage(bad);
  if (!files.length) return usage("no claim file given");
  if (files.some((f) => !f)) return usage("a file name is empty");

  const work = mkdtempSync(join(tmpdir(), "validate-claim-"));
  process.on("exit", () => rmSync(work, { recursive: true, force: true }));

  // Opened once, without following a link, and size-checked on the open file,
  // so what is judged is what was read. Null means refused or broken already.
  function readOnce(file, path) {
    let fd;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile()) return void refuse(file, "parse", "regular-file", "this is not a regular file");
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let size = 0, n;
      while (size <= MAX_BYTES && (n = readSync(fd, buffer, size, buffer.length - size, null))) size += n;
      if (size > MAX_BYTES) return void refuse(file, "parse", "too-large", `the file is over ${MAX_BYTES / 1024} KB`);
      return buffer.subarray(0, size);
    } catch (e) {
      if (e.code === "ELOOP") return void refuse(file, "parse", "regular-file", "this is a symbolic link");
      return void broken(file, "parse", "unreadable-file", `cannot read the file (${e.code ?? "unknown"})`);
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  const isLink = (path) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };

  // Only the fields the Backstage templates write. The rest of metadata and
  // spec.crossplane changes what the cluster does with a claim (pausing it,
  // hooks, finalizers, owners, choosing a revision), and admission does not
  // judge it yet (contracts/README.md).
  const unusual = {
    annotations: "claim-annotations", labels: "claim-labels", finalizers: "claim-finalizers", ownerReferences: "claim-owner-references",
  };
  function shape(file, claim) {
    const own = (v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? Object.keys(v) : null);
    let ok = true;
    const no = (rule, field, message) => { ok = false; refuse(file, "schema", rule, message, field); };
    if (!own(claim.metadata) || !own(claim.spec)) { no("claim-shape", null, "metadata and spec must be maps"); return false; }
    for (const k of ["name", "namespace"]) if (typeof claim.metadata[k] !== "string" || !claim.metadata[k]) no("claim-metadata", `metadata.${k}`, `metadata.${k} must be a string`);
    if (!ok) return false;
    for (const k of own(claim)) if (!["apiVersion", "kind", "metadata", "spec"].includes(k))
      no(k === "status" ? "claim-status" : "claim-shape", k, `a claim may not set ${k}`);
    for (const k of own(claim.metadata)) if (k !== "name" && k !== "namespace")
      no(unusual[k] ?? "claim-metadata", `metadata.${k}`, `a claim may set only name and namespace in metadata, remove ${k}`);
    const allow = (value, path, key) => {
      for (const k of own(value) ?? []) if (k !== key) no("claim-crossplane", `${path}.${k}`, `a claim may set only ${path}.${key}, remove ${k}`);
      return own(value) ? value[key] : undefined;
    };
    allow(allow(allow(claim.spec.crossplane, "spec.crossplane", "compositionSelector"), "spec.crossplane.compositionSelector", "matchLabels"),
      "spec.crossplane.compositionSelector.matchLabels", `${GROUP}/cloud`);
    return true;
  }

  const claims = [];
  for (const file of new Set(files)) {
    const m = /^(.*)\/claims\/([^/]+)\/([^/]+)$/s.exec(resolve(file));
    if (!m) { refuse(file, "parse", "claim-path", "a claim lives at claims/<team>/<name>.yaml, next to backstage/catalog/resources/<team>/<name>.yaml"); continue; }
    const [, tree, folder, name] = m;
    if (isLink(join(tree, "claims")) || isLink(join(tree, "claims", folder))) { refuse(file, "parse", "regular-file", "the claim's folder is a symbolic link"); continue; }
    const bytes = readOnce(file, resolve(file));
    if (!bytes) continue;
    const read = await readInWorker("claim", bytes, PARSE_TIMEOUT);
    if (read.failed) { broken(file, "parse", "could-not-check", read.failed); continue; }
    if (read.refused) { refuse(file, "parse", read.refused.rule, read.refused.message); continue; }
    const { claim } = read;
    mark("parse", "pass");
    if (claim.apiVersion !== `${GROUP}/v1alpha1` || typeof claim.kind !== "string" || !Object.hasOwn(KINDS, claim.kind)) {
      refuse(file, "schema", "supported-kind", `only Database and WebService of ${GROUP}/v1alpha1 are accepted`, "kind");
      continue;
    }
    if (!shape(file, claim)) continue;
    const dir = join(work, String(claims.length));
    mkdirSync(dir);
    writeFileSync(join(dir, "raw.yaml"), bytes);
    claims.push({ file, claim, dir, tree, folder, name });
  }

  const xrds = {};
  mkdirSync(join(work, "schemas"));
  for (const f of readdirSync(join(root, "crossplane/xrds")).filter((n) => n.endsWith(".yaml"))) {
    cpSync(join(root, "crossplane/xrds", f), join(work, "schemas", f));
    for (const d of readYaml(join(root, "crossplane/xrds", f)))
      if (d.kind === "CompositeResourceDefinition")
        xrds[d.spec.names.kind] = d.spec.versions.find((x) => x.name === "v1alpha1").schema.openAPIV3Schema;
  }
  const withDefaults = (schema, value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const out = { ...value };
    for (const [k, s] of Object.entries(schema.properties ?? {})) {
      if (out[k] === undefined && s.default !== undefined) out[k] = s.default;
      if (out[k] !== undefined) out[k] = withDefaults(s, out[k]);
    }
    return out;
  };

  // Every policy that names the claim's kind must report on it. One that
  // stays silent was not evaluated, which is an error and not a pass.
  const policies = readdirSync(join(root, "policies")).filter((n) => n.endsWith(".yaml"))
    .flatMap((n) => readYaml(join(root, "policies", n)).map((d) => ({
      path: join("policies", n), name: d.metadata.name, kind: d.kind,
      covers: (kind) => d.spec.matchConstraints.resourceRules.some((r) => r.apiGroups.includes(GROUP) && r.resources.includes(KINDS[kind])),
    })));
  const version = /^CROSSPLANE_VERSION *:= *(\S+)/m.exec(readFileSync(join(root, "bootstrap/k3s/Makefile"), "utf8"))[1];
  const cache = process.env.CROSSPLANE_SCHEMA_CACHE ?? join(homedir(), ".cache/idp-platform/crossplane-schemas");

  async function schema({ file, claim, dir }) {
    const ask = () => run("crossplane", ["resource", "validate", join(work, "schemas"), join(dir, "raw.yaml"), `--cache-dir=${cache}`,
      "--error-on-missing-schemas", `--crossplane-image=xpkg.crossplane.io/crossplane/crossplane:v${version}`, "-o", "json"]);
    // The first run on a machine downloads the schemas, and that can stall. A
    // run that was cut off judged nothing, so it is asked once more.
    let r = await ask();
    if (r.late) r = await ask();
    const report = r.code === null ? null : json(r.stdout);
    const one = report?.summary?.total === 1 ? report.resources?.[0] : null;
    if (one?.kind === claim.kind && one.status === "valid" && r.code === 0) return mark("schema", "pass");
    if (one?.kind !== claim.kind || one.status !== "invalid" || !one.errors?.length) return broken(file, "schema", "could-not-check", r.why);
    for (const e of one.errors) refuse(file, "schema", e.type, e.message.replace(/^<nil>: /, ""), e.field === "<nil>" ? null : e.field);
  }

  // Kyverno reports an unreachable trust root as a plain fail, the same as an
  // unsigned image. Only its log tells them apart, so a signature refusal
  // counts as one only when the log gives a reason about the image itself.
  // Anything else is a check that could not run.
  const aboutTheImage = /no signatures found|none of the expected identities matched|no matching attestations: ?"/;
  const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

  async function kyverno({ file, claim, dir }, check, list, extra) {
    const names = list.filter((p) => p.covers(claim.kind)).map((p) => p.name);
    if (!names.length) return mark(check, "pass");
    const apply = () => run("kyverno", ["apply", ...list.map((p) => p.path), "--resource", join(dir, "claim.json"), ...extra,
      "--policy-report", "--output-format", "json"],
      // Kyverno runs in parallel would race on the shared Sigstore cache in
      // the home folder and refuse signed images, so each gets its own. One
      // library reads TUF_ROOT and the other always uses the home folder. The
      // registry sign-in stays where it was.
      { TUF_ROOT: join(dir, "tuf"), HOME: join(dir, "home"), DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker") });
    let r = await apply();
    // ECR Public limits anonymous reads. Waiting changes the answer, so this
    // one failure is tried again. Every other one is reported at once.
    for (const wait of [3000, 8000]) {
      if (!/TOOMANYREQUESTS|Rate exceeded/.test(r.stdout + r.stderr)) break;
      await new Promise((go) => setTimeout(go, wait));
      r = await apply();
    }
    const report = r.code === null ? null : json(r.stdout);
    if (!Array.isArray(report?.results)) return broken(file, check, "could-not-check", r.why);
    let clean = r.code === 0;
    for (const x of report.results) {
      if (x.result === "fail" && check === "image-signature" && !aboutTheImage.test(plain(r.stderr))) {
        const reason = /image verification failed.*?error=(.*)/.exec(plain(r.stderr))?.[1];
        broken(file, check, "could-not-check", reason ?? x.message); clean = true;
      } else if (x.result === "fail") { refuse(file, check, x.policy, x.message); clean = true; }
      else if (x.result !== "pass") { broken(file, check, x.policy, x.message || `result ${x.result}`); clean = true; }
    }
    for (const n of names) if (!report.results.some((x) => x.policy === n)) { broken(file, check, n, "the policy did not report on this claim"); clean = true; }
    if (clean) mark(check, "pass");
    else broken(file, check, "could-not-check", r.why);
  }

  // Go reads the raw file and compares it with our reading. Only then is what
  // the policies judge below the same claim the cluster would get.
  async function sameReading({ file, claim, dir }) {
    const want = asciiJson({ apiVersion: claim.apiVersion, kind: claim.kind, name: claim.metadata.name, namespace: claim.metadata.namespace, spec: claim.spec });
    const equal = ["apiVersion", "kind", "metadata.name", "metadata.namespace", "spec"].map((p) => `object.${p} == variables.want.${p.split(".").pop()}`).join(" && ");
    writeFileSync(join(dir, "same-reading.yaml"), asciiJson({
      apiVersion: "policies.kyverno.io/v1beta1", kind: "ValidatingPolicy", metadata: { name: "same-reading" },
      spec: {
        validationActions: ["Deny"],
        matchConstraints: { resourceRules: [{ apiGroups: ["*"], apiVersions: ["*"], operations: ["CREATE", "UPDATE"], resources: ["*"] }] },
        variables: [{ name: "want", expression: `json.unmarshal(${JSON.stringify(want)})` }],
        validations: [{ expression: equal, message: "differs" }],
      },
    }));
    const r = await run("kyverno", ["apply", join(dir, "same-reading.yaml"), "--resource", join(dir, "raw.yaml"), "--policy-report", "--output-format", "json"]);
    const results = r.code === null ? null : json(r.stdout)?.results;
    if (r.code === 0 && results?.length === 1 && results[0].policy === "same-reading" && results[0].result === "pass") return mark("parse", "pass");
    if (results?.some((x) => x.result === "fail") || results?.length > 1 || (r.code !== null && /failed to load resources/.test(r.stderr)))
      return refuse(file, "parse", "same-reading", "Kubernetes would read this file differently from this checker, rewrite it as a template would");
    broken(file, "parse", "could-not-check", r.why);
  }

  async function context({ file, claim, folder }) {
    const ns = claim.metadata.namespace;
    mark("context", "pass");
    if (ns !== folder) refuse(file, "context", "namespace-matches-folder", `the claim is in folder ${folder} but names namespace ${ns}`, "metadata.namespace");
    if (team !== null && ns !== team) refuse(file, "context", "namespace-matches-team", `the caller's team is ${team}, the claim is for ${ns}`, "metadata.namespace");
  }

  // The script reads both files as text, one key per line at a fixed indent,
  // so it gets them rewritten that way. Otherwise a different indent, or a
  // second key inside a block of text, hides what the cluster would read. It
  // judges a whole tree, so the tree holds only this pair, and another team's
  // broken pair cannot refuse this claim.
  async function pairing({ file, claim, dir, tree, folder, name }) {
    const wanted = `${claim.metadata.name}${claim.kind === "WebService" ? ".webservice" : ""}.yaml`;
    if (name !== wanted) refuse(file, "pairing", "claim-file-name", `a ${claim.kind} named ${claim.metadata.name} lives in ${wanted}`, "metadata.name");
    const one = (v) => (typeof v === "object" || /[^\x20-\x7e]/.test(v) ? JSON.stringify(v) : String(v));
    const { databaseRef, crossplane, ...flat } = claim.spec;
    const lines = ["metadata:", `  name: ${one(claim.metadata.name)}`, `  namespace: ${one(claim.metadata.namespace)}`, "spec:",
      `      ${GROUP}/cloud: ${one(crossplane?.compositionSelector?.matchLabels?.[`${GROUP}/cloud`] ?? "")}`,
      ...Object.entries(flat).map(([k, v]) => `  ${one(k)}: ${one(v)}`), ...(databaseRef ? ["  databaseRef:", `    name: ${one(databaseRef.name ?? "")}`] : [])];
    mkdirSync(join(dir, "tree/claims", folder), { recursive: true });
    writeFileSync(join(dir, "tree/claims", folder, name), `${lines.join("\n")}\n`);

    const at = [tree, "backstage", "catalog", "resources", folder, name];
    const entity = join(dir, "tree", ...at.slice(1));
    let there = true;
    try { lstatSync(join(...at)); } catch (e) {
      if (e.code !== "ENOENT") return broken(file, "pairing", "could-not-check", `cannot read the catalog entity (${e.code})`);
      there = false;
    }
    if (there) {
      if (at.slice(2).some((_, i) => isLink(join(...at.slice(0, i + 2))))) return refuse(file, "pairing", "entity-file", "the catalog entity or its folder is a symbolic link");
      const bytes = readOnce(file, join(...at));
      if (!bytes) return mark("pairing", status.parse === "error" ? "error" : "fail");
      const read = await readInWorker("entity", bytes, PARSE_TIMEOUT);
      if (read.failed) return broken(file, "pairing", "could-not-check", read.failed);
      if (read.refused) return refuse(file, "pairing", read.refused.rule, "the catalog entity is not one valid YAML document");
      mkdirSync(dirname(entity), { recursive: true });
      writeFileSync(entity, ["metadata:", "  annotations:", ...Object.entries(read.claim.annotations).map(([k, v]) => `    ${one(k)}: "${one(v)}"`),
        "spec:", "  dependsOn:", ...read.claim.dependsOn.map((v) => `    - ${one(v ?? "")}`)].join("\n") + "\n");
    }
    const r = await run("sh", ["scripts/check-claim-entities.sh", join(dir, "tree")]);
    const out = r.stdout.split("\n").filter(Boolean);
    if (r.code === 0 && !out.length) return mark("pairing", "pass");
    if (r.code !== 1 || !out.length) return broken(file, "pairing", "could-not-check", r.why);
    for (const l of out) refuse(file, "pairing", "check-claim-entities", l);
  }

  async function clouds() {
    const r = await run("sh", ["scripts/check-team-clouds.sh"]);
    if (r.code !== 0) broken(claims[0].file, "context", "check-team-clouds", short(r.stdout) || r.why);
  }

  const validating = policies.filter((p) => p.kind === "ValidatingPolicy");
  const image = policies.filter((p) => p.kind === "ImageValidatingPolicy");
  const known = validating.length + image.length;
  if (known !== policies.length || !validating.length || !image.length) throw new Error("policies/ holds a kind this checker does not run, or none");

  const one = async (c) => {
    const { apiVersion, kind, metadata: { name, namespace }, spec } = c.claim;
    writeFileSync(join(c.dir, "claim.json"), asciiJson(withDefaults(xrds[kind], { apiVersion, kind, metadata: { name, namespace }, spec })));
    await Promise.all([
      sameReading(c), schema(c), context(c), pairing(c),
      kyverno(c, "policy", validating, ["-u", "policies/tests/require-review-source/argocd/userinfo.yaml"]),
      offline ? null : kyverno(c, "image-signature", image, ["-v", "2", "--crd-paths", "policies/tests/verify-image-signatures/crd.yaml"]),
    ]);
  };
  const queue = [...claims];
  if (!claims.length) return finish();
  await Promise.all([clouds(), ...[1, 2, 3].map(async () => { while (queue.length) await one(queue.shift()); })]);
  finish();
}

main().catch((e) => {
  broken(files[0] ?? "(none given)", "parse", "checker-crashed", e?.message ?? e);
  finish();
});
