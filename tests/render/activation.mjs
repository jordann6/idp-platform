// Checks that every managed resource a Composition composed would actually be
// reconciled: its type must be activated by a ManagedResourceActivationPolicy
// in crossplane/providers, the policies make applies. An inactive type has no
// CRD in the cluster, so the claim would sit unready with no error on any
// resource a developer can see. Found when the Database sub-providers on AWS
// and Azure were left out of bootstrap (docs/capabilities.md).
//
// usage: node activation.mjs <rendered.yaml> <mrap.yaml>...
import { readFileSync } from "node:fs";
import { parseAllDocuments } from "yaml";

const [renderedPath, ...mrapPaths] = process.argv.slice(2);
const load = (p) => parseAllDocuments(readFileSync(p, "utf8")).map((d) => d.toJS()).filter(Boolean);

const active = mrapPaths
  .flatMap(load)
  .filter((d) => d.kind === "ManagedResourceActivationPolicy")
  .flatMap((d) => d.spec?.activate ?? []);
const matches = (pattern, name) =>
  pattern === name || (pattern.startsWith("*.") && name.endsWith(pattern.slice(1)));

// Types Crossplane itself serves need no activation.
const core = new Set(["", "protection.crossplane.io", "apiextensions.crossplane.io", "platform.jordandesigns.io"]);
const plural = (kind) => {
  const k = kind.toLowerCase();
  if (/(s|x|ch|sh)$/.test(k)) return `${k}es`;
  if (/[^aeiou]y$/.test(k)) return `${k.slice(0, -1)}ies`;
  return `${k}s`;
};

const failures = [];
for (const doc of load(renderedPath).slice(1)) {
  if (doc.kind === "Result" || doc.kind === "Context") continue;
  const group = doc.apiVersion.includes("/") ? doc.apiVersion.split("/")[0] : "";
  if (core.has(group)) continue;
  const type = `${plural(doc.kind)}.${group}`;
  if (!active.some((p) => matches(p, type))) failures.push(type);
}

for (const type of [...new Set(failures)]) {
  console.log(`  FAIL ${type} is composed but no ManagedResourceActivationPolicy in crossplane/providers activates it`);
}
process.exit(failures.length ? 1 : 0);
