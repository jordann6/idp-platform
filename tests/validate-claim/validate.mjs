// The checker behind scripts/validate-claim. It holds no platform rule of its
// own beyond the caller's context. Every other judgement comes from what the
// platform already enforces:
//
//   schema           crossplane resource validate on the committed XRDs
//   pairing          scripts/check-claim-entities.sh
//   context          the namespace is the folder's team and --team, and
//                    scripts/check-team-clouds.sh agrees that the catalog and
//                    admission still name the same clouds
//   policy           kyverno apply on every ValidatingPolicy in policies/
//   image-signature  kyverno apply on every ImageValidatingPolicy
//
// Policies see the claim with the XRD's defaults filled in, as admission
// does. Without that, an AWS claim that leaves visibility out would pass here
// and be refused by the cluster, where it defaults to internal.
//
// Exit codes are private to the wrapper: 10 valid, 11 refused, 12 error.
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NAMES = ["parse", "schema", "context", "pairing", "policy", "image-signature"];
const GROUP = "platform.jordandesigns.io";
const KINDS = { Database: "databases", WebService: "webservices" };
const TIMEOUT = Number(process.env.VALIDATE_CLAIM_TIMEOUT_MS ?? 90000);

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

function finish() {
  const states = Object.values(status);
  const result = states.includes("error") ? "error" : states.includes("fail") ? "refused" : "valid";
  if (output === "json") {
    console.log(JSON.stringify({
      apiVersion: "validate.platform.jordandesigns.io/v1", kind: "ClaimValidation", result,
      files: files.length ? files : ["(none given)"],
      checks: NAMES.map((name) => ({ name, status: status[name] })), findings,
    }, null, 2));
  } else {
    for (const n of NAMES) console.log(`${status[n].padEnd(7)} ${n}`);
    for (const f of findings) console.log(`${f.file}: ${f.check}/${f.rule}${f.field ? ` (${f.field})` : ""}: ${f.message}`);
    console.log(`${result}: ${files.join(" ")}`);
  }
  process.exitCode = { valid: 10, refused: 11, error: 12 }[result];
}

// run never throws. code is null when the tool is missing, was killed or
// timed out.
const run = (cmd, args, env = {}) => new Promise((done) => {
  execFile(cmd, args, { cwd: root, timeout: TIMEOUT, maxBuffer: 64 << 20, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
    const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
    const why = err?.code === "ENOENT" ? `${cmd} is not installed` : err?.killed ? `${cmd} timed out` : short(stderr) || `${cmd} failed`;
    done({ code, stdout, stderr, why });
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
  let bad = null;
  while (args.length) {
    let a = args.shift(), v;
    const eq = /^(--[a-z]+)=(.*)$/s.exec(a);
    if (eq) [, a, v] = eq;
    if (a === "--offline" && v === undefined) offline = true;
    else if (a === "--team" || a === "--output") {
      v ??= args.shift();
      if (!v) bad ??= `${a} needs a value`;
      else if (a === "--team") team = v;
      else if (v === "text" || v === "json") output = v;
      else bad ??= `--output is text or json, not ${v}`;
    } else if (a.startsWith("-")) bad ??= `unknown option ${a}`;
    else files.push(a);
  }
  if (bad) return usage(bad);
  if (!files.length) return usage("no claim file given");

  const work = mkdtempSync(join(tmpdir(), "validate-claim-"));
  process.on("exit", () => rmSync(work, { recursive: true, force: true }));

  // parse. A claim file holds exactly one document, because the pairing check
  // and the deploy template read one, and a second would go unjudged.
  const claims = [];
  for (const file of new Set(files)) {
    let docs, text;
    try { text = readFileSync(file, "utf8"); } catch (e) { broken(file, "parse", "unreadable-file", e.message); continue; }
    try {
      docs = parseAllDocuments(text);
      const error = docs.flatMap((d) => d.errors)[0];
      if (error) throw error;
    } catch (e) { refuse(file, "parse", "invalid-yaml", e.message); continue; }
    if (docs.length !== 1) { refuse(file, "parse", "one-document", `a claim file holds exactly one document, this one holds ${docs.length}`); continue; }
    const claim = docs[0].toJS();
    if (claim === null || typeof claim !== "object" || Array.isArray(claim)) { refuse(file, "parse", "not-an-object", "the document is not a claim"); continue; }
    mark("parse", "pass");
    if (claim.apiVersion !== `${GROUP}/v1alpha1` || !Object.hasOwn(KINDS, claim.kind)) {
      refuse(file, "schema", "supported-kind", `only Database and WebService of ${GROUP}/v1alpha1 are accepted, not ${claim.kind} of ${claim.apiVersion}`, "kind");
      continue;
    }
    claims.push({ file, claim, dir: join(work, String(claims.length)) });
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

  async function schema({ file, claim }) {
    const r = await run("crossplane", ["resource", "validate", join(work, "schemas"), resolve(file), `--cache-dir=${cache}`,
      "--error-on-missing-schemas", `--crossplane-image=xpkg.crossplane.io/crossplane/crossplane:v${version}`, "-o", "json"]);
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
      // the home folder and refuse signed images, so each gets its own.
      { TUF_ROOT: join(dir, "tuf") });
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

  async function context({ file, claim }) {
    const ns = claim.metadata?.namespace;
    const folder = basename(dirname(resolve(file)));
    mark("context", "pass");
    if (ns !== folder) refuse(file, "context", "namespace-matches-folder", `the claim is in folder ${folder} but names namespace ${ns}`, "metadata.namespace");
    if (team !== null && ns !== team) refuse(file, "context", "namespace-matches-team", `the caller's team is ${team}, the claim is for ${ns}`, "metadata.namespace");
  }

  // The script judges a whole tree, so it gets one holding only this claim
  // and its entity. Another team's broken pair cannot refuse this claim.
  async function pairing({ file, dir }) {
    const m = /^(.*)\/claims\/([^/]+)\/([^/]+\.yaml)$/.exec(resolve(file));
    if (!m) return refuse(file, "pairing", "claim-path", "a claim lives at claims/<team>/<name>.yaml, next to backstage/catalog/resources/<team>/<name>.yaml");
    const [, tree, folder, name] = m;
    const entity = join("backstage/catalog/resources", folder, name);
    cpSync(resolve(file), join(dir, "tree/claims", folder, name));
    mkdirSync(join(dir, "tree", dirname(entity)), { recursive: true });
    if (existsSync(join(tree, entity))) cpSync(join(tree, entity), join(dir, "tree", entity));
    const r = await run("sh", ["scripts/check-claim-entities.sh", join(dir, "tree")]);
    const lines = r.stdout.split("\n").filter(Boolean);
    if (r.code === 0 && !lines.length) return mark("pairing", "pass");
    if (r.code !== 1 || !lines.length) return broken(file, "pairing", "could-not-check", r.why);
    for (const l of lines) refuse(file, "pairing", "check-claim-entities", l);
  }

  async function clouds() {
    if (!claims.length) return;
    const r = await run("sh", ["scripts/check-team-clouds.sh"]);
    if (r.code !== 0) broken(claims[0].file, "context", "check-team-clouds", short(r.stdout) || r.why);
  }

  const validating = policies.filter((p) => p.kind === "ValidatingPolicy");
  const image = policies.filter((p) => p.kind === "ImageValidatingPolicy");
  const known = validating.length + image.length;
  if (known !== policies.length || !validating.length || !image.length) throw new Error("policies/ holds a kind this checker does not run, or none");

  const one = async (c) => {
    mkdirSync(c.dir);
    writeFileSync(join(c.dir, "claim.json"), JSON.stringify(withDefaults(xrds[c.claim.kind], c.claim)));
    await Promise.all([
      schema(c), context(c), pairing(c),
      kyverno(c, "policy", validating, ["-u", "policies/tests/require-review-source/argocd/userinfo.yaml"]),
      offline ? null : kyverno(c, "image-signature", image, ["-v", "2", "--crd-paths", "policies/tests/verify-image-signatures/crd.yaml"]),
    ]);
  };
  const queue = [...claims];
  await Promise.all([clouds(), ...[1, 2, 3].map(async () => { while (queue.length) await one(queue.shift()); })]);
  finish();
}

main().catch((e) => {
  broken(files[0] ?? "(none given)", "parse", "checker-crashed", e?.message ?? e);
  finish();
});
