// Prints a rendered case the way admission sees it, for the policies. The claim
// is the one from Git, because crossplane render adds what Crossplane writes on
// it later, and only Crossplane may write that (restrict-claim-metadata).
//
// usage: node as-applied.mjs <xr.yaml> <rendered.yaml>
import { readFileSync } from "node:fs";
import { parseAllDocuments, stringify } from "yaml";

const read = (path) => parseAllDocuments(readFileSync(path, "utf8")).map((d) => d.toJS()).filter(Boolean);
const [claim, ...more] = read(process.argv[2]);
const rendered = read(process.argv[3]);
const isClaim = (d) => d.apiVersion === claim.apiVersion && d.kind === claim.kind && d.metadata?.name === claim.metadata.name;
if (more.length || rendered.filter(isClaim).length !== 1) {
  console.error("expected one claim, and the same one in the rendered output");
  process.exit(1);
}
process.stdout.write(rendered.map((d) => stringify(isClaim(d) ? claim : d)).join("---\n"));
