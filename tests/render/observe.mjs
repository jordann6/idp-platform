// Builds an observed-resources fixture from a render, for cases that need
// the provider to have reported back (an ARN, a running revision).
//
// usage: node observe.mjs <rendered.yaml> <patches.yaml> [<earlier observed.yaml>] > observed.yaml
//
// patches.yaml maps composition resource names to the fields the provider
// would report, merged under the composed resource, for example:
//
//   target-group:
//     status: { atProvider: { arn: arn:aws:elasticloadbalancing:... } }
//
// Every patched resource is also marked Ready and Synced. Resources from an
// earlier observed file are kept unless the render patches them again, so a
// case can be built up one reconcile at a time. Only used to write fixtures;
// the checks read the committed observed.yaml files.
import { readFileSync } from "node:fs";
import { parseAllDocuments, stringify } from "yaml";

const [renderedPath, patchesPath, earlierPath] = process.argv.slice(2);
const load = (p) => parseAllDocuments(readFileSync(p, "utf8")).map((d) => d.toJS()).filter(Boolean);
const nameOf = (d) => d.metadata?.annotations?.["crossplane.io/composition-resource-name"];
const merge = (a, b) => {
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(b)) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = merge(a[k], v);
  return out;
};

const rendered = new Map(load(renderedPath).slice(1).filter(nameOf).map((d) => [nameOf(d), d]));
const observed = new Map(earlierPath ? load(earlierPath).map((d) => [nameOf(d), d]) : []);
const patches = load(patchesPath)[0] ?? {};
const ready = [
  { type: "Ready", status: "True", reason: "Available", lastTransitionTime: "2024-01-01T00:00:00Z" },
  { type: "Synced", status: "True", reason: "ReconcileSuccess", lastTransitionTime: "2024-01-01T00:00:00Z" },
];

for (const [name, patch] of Object.entries(patches)) {
  const base = rendered.get(name);
  if (!base) {
    console.error(`${name} is not in ${renderedPath}`);
    process.exit(1);
  }
  // Render stamps an owner reference with a generated UID; observed state
  // does not need it, and the no-azure-ids hook rejects any GUID.
  const { status: _desiredStatus, ...desired } = base;
  delete desired.metadata.ownerReferences;
  observed.set(name, merge({ ...desired, status: { conditions: ready } }, patch));
}

process.stdout.write([...observed.values()].map((d) => `---\n${stringify(d)}`).join(""));
