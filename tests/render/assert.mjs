// Checks one rendered Composition case against its expect file.
//
// usage: node assert.mjs <rendered.yaml> <expect> [<kyverno-report.json>]
//
// expect holds one assertion per line; blank lines and # comments are ignored:
//
//   count <Kind> <n>                 exactly n composed resources of Kind
//   resource <name> present|absent   a composed resource with this
//                                    crossplane.io/composition-resource-name
//   field <name> <path> <value>      a dotted path on that composed resource
//                                    equals value (compared as text; "absent"
//                                    means the path is not set)
//   differs <name> <path> <value>    the path is set and does not equal value,
//                                    for generated values such as a rotated
//                                    password
//   xr ready True|False              the XR's Ready condition
//   xr condition <Type> <Status> [<Reason>]
//   xr url present|absent            status.url
//   xr field <path> <value>          a dotted path on the XR equals value
//                                    ("absent" means not set)
//   annotation <name> <key> <value>  a composed resource's annotation, for keys
//                                    with dots such as crossplane.io/external-name
//   policy <name> fail               this Kyverno policy must fail; every
//                                    other result in the report must pass
//
// A case whose render must fail has a "render fail <text>" line, which the
// shell runner checks. It then calls this script on the XR alone, so the
// case can also say which admission policy refuses it first.
import { readFileSync } from "node:fs";
import { parseAllDocuments } from "yaml";

const [renderedPath, expectPath, reportPath] = process.argv.slice(2);
const docs = parseAllDocuments(readFileSync(renderedPath, "utf8"))
  .map((d) => d.toJS())
  .filter(Boolean);
const xr = docs[0];
const composed = docs.slice(1).filter((d) => d.kind !== "Result" && d.kind !== "Context");
const byName = new Map(
  composed.map((d) => [d.metadata?.annotations?.["crossplane.io/composition-resource-name"], d]),
);

const failures = [];
const fail = (line, msg) => failures.push(`${line}: ${msg}`);
const dig = (obj, path) =>
  path.split(".").reduce((o, k) => (o == null ? undefined : o[/^\d+$/.test(k) ? Number(k) : k]), obj);
const condition = (type) => (xr.status?.conditions ?? []).find((c) => c.type === type);

const expectedPolicyFailures = new Set();
for (const raw of readFileSync(expectPath, "utf8").split("\n")) {
  const line = raw.trim();
  if (!line || line.startsWith("#")) continue;
  const [verb, ...a] = line.split(/\s+/);
  if (verb === "count") {
    const n = composed.filter((d) => d.kind === a[0]).length;
    if (n !== Number(a[1])) fail(line, `found ${n}`);
  } else if (verb === "resource") {
    const has = byName.has(a[0]);
    if (has !== (a[1] === "present")) fail(line, has ? "is composed" : "is not composed");
  } else if (verb === "field") {
    const r = byName.get(a[0]);
    if (!r) { fail(line, "resource is not composed"); continue; }
    const v = dig(r, a[1]);
    const want = a.slice(2).join(" ");
    const got = v === undefined ? "absent" : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (got !== want) fail(line, `got ${got}`);
  } else if (verb === "differs") {
    const r = byName.get(a[0]);
    if (!r) { fail(line, "resource is not composed"); continue; }
    const v = dig(r, a[1]);
    if (v === undefined) fail(line, "is not set");
    else if ((typeof v === "object" ? JSON.stringify(v) : String(v)) === a.slice(2).join(" ")) fail(line, "is unchanged");
  } else if (verb === "xr" && a[0] === "ready") {
    const got = condition("Ready")?.status;
    if (got !== a[1]) fail(line, `got ${got}`);
  } else if (verb === "xr" && a[0] === "condition") {
    const c = condition(a[1]);
    if (!c) fail(line, "condition missing");
    else if (c.status !== a[2] || (a[3] && c.reason !== a[3])) fail(line, `got ${c.status} ${c.reason}`);
  } else if (verb === "xr" && a[0] === "message") {
    // xr message <Type> <text>: the condition's message contains the text.
    const c = condition(a[1]);
    const want = a.slice(2).join(" ");
    if (!c) fail(line, "condition missing");
    else if (!(c.message ?? "").includes(want)) fail(line, `got ${c.message}`);
  } else if (verb === "xr" && a[0] === "field") {
    const v = dig(xr, a[1]);
    const got = v === undefined ? "absent" : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (got !== a.slice(2).join(" ")) fail(line, `got ${got}`);
  } else if (verb === "xr" && a[0] === "url") {
    const has = Boolean(xr.status?.url);
    if (has !== (a[1] === "present")) fail(line, has ? `is ${xr.status.url}` : "is not set");
  } else if (verb === "annotation") {
    const r = byName.get(a[0]);
    const got = r?.metadata?.annotations?.[a[1]];
    if (!r) fail(line, "not composed");
    else if (String(got) !== a[2]) fail(line, `got ${got}`);
  } else if (verb === "policy" && a[1] === "fail") {
    expectedPolicyFailures.add(a[0]);
  } else if (verb === "render" && a[0] === "fail") {
    // checked by scripts/check-compositions.sh
  } else {
    fail(line, "unknown assertion");
  }
}

if (reportPath) {
  const text = readFileSync(reportPath, "utf8");
  const report = JSON.parse(text.slice(text.indexOf("{")));
  const results = report.results ?? [];
  if (results.length === 0) fail("kyverno", "no policy results; were the policies loaded?");
  for (const r of results) {
    const subject = (r.resources ?? []).map((x) => `${x.kind}/${x.name}`).join(",");
    const wantFail = expectedPolicyFailures.has(r.policy);
    if (wantFail && r.result !== "fail") fail(`policy ${r.policy}`, `expected fail, got ${r.result} on ${subject}`);
    if (!wantFail && r.result !== "pass") fail(`policy ${r.policy}`, `${r.result} on ${subject}: ${r.message ?? ""}`);
  }
  for (const p of expectedPolicyFailures) {
    if (!results.some((r) => r.policy === p)) fail(`policy ${p} fail`, "policy produced no result");
  }
}

if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f}`);
  process.exit(1);
}
