// Mutates valid claims with the characters, tags, markers, numbers and nulls
// that YAML parsers disagree on, and compares this checker's reading with the
// decoder Argo CD uses (goread/). No claim the two read differently may pass.
//
// usage: node fuzz.mjs [mutations] [seed]
//
// Every mutation goes through the subset in parse.mjs and through Go. One the
// subset accepts and Go reads differently must be stopped by the second
// layer, so those go through scripts/validate-claim, as does a sample of the
// rest. Needs go, and the module proxy the first time.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { readClaim } from "./parse.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const count = Number(process.argv[2] ?? 40000);
let state = Number(process.argv[3] ?? Date.now() % 2 ** 31);
console.log(`${count} mutations, seed ${state}`);
const next = (n) => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return Math.floor((state / 0x80000000) * n); };
const pick = (a) => a[next(a.length)];

const work = mkdtempSync(join(tmpdir(), "validate-claim-fuzz-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
execFileSync("go", ["build", "-o", join(work, "goread"), "."], { cwd: join(here, "goread"), stdio: "inherit" });

const claim = (kind) => `# Written by the Backstage ${kind} template.
apiVersion: platform.jordandesigns.io/v1alpha1
kind: ${kind}
metadata:
  name: web-a
  namespace: team-data
spec:
  crossplane:
    compositionSelector:
      matchLabels:
        platform.jordandesigns.io/cloud: gcp
${kind === "WebService" ? `  image: public.ecr.aws/x/y@sha256:${"a".repeat(64)}
  port: 8080
  healthPath: /
  visibility: public
  maxInstances: 1
  env:
    A: "text"
    B: 'text'
    C: text
` : "  deletionPolicy: Delete\n  engineVersion: \"17\"\n"}  size: small
  region: us-east
  owner: jordann6
  costCenter: cc-1001
  environment: dev
`;
const seeds = [claim("WebService"), claim("Database")];
const pieces = ["\r", "\u0085", "\u2028", "\u2029", "\ufeff", "\u00a0", "\t", "\0", "\x0b", "\x1f", "\x02", "\n", "\n\n", " ", "  ", "#", " #", "# ", ":", ": ", "- ", "? ", ",", "[", "]", "{", "}", "'", "\"", "\\", "\\\n", "|", "|-\n", ">\n", ">+2\n", "%YAML 1.1\n",
  "---\n", "\n---\n", "...\n", "\n--- x\n", "&a ", "*a", "!!binary ", "!!str ", "!!null ", "! ", "!x ", "<<: ", "<<: {size: large}\n  ", "~", "null", "Null", "yes", "No", "on", "y", "TRUE", "010", "0o10", "0x1F", "0b11", "1_000", "1:30", "1.0", "1e3", ".5", "+1", "-0", ".inf", ".NaN", "=", "2026-12-24", "9007199254740993",
  "\\u2028", "\\N", "\\x41", "\\/", "\\e", "visibility: internal\n  ", "namespace: team-ops\n  ", "a: b", "\n  size: large", "\n  # c\n", "@", "`"];
const values = pieces.concat(["", "\"\"", "''", "[]", "{}", "\"a\\\n  b\"", "'a\n\n    b'", "a\n    b", "|\n    a\n    b", ">\n    a\n    b", "\"\\x79es\"", "08", "0", "-1", "00", "1e", "0x", "1__0", "0.", "12:60", "1.2.3", "Off", "nUll", "tRue", "0777", "0b", "- a", "2026-1-1T00:00:00Z", "685_230.15"]);
function mutate(text) {
  let s = text;
  for (let i = 1 + next(3); i > 0; i -= 1) {
    const at = next(s.length + 1);
    const lines = s.split("\n");
    const n = next(lines.length);
    switch (next(8)) {
      case 0: case 1: s = s.slice(0, at) + pick(pieces) + s.slice(at); break;
      case 2: s = s.slice(0, at) + s.slice(at + 1 + next(3)); break;
      case 3: case 4: case 5: lines[n] = lines[n].replace(/: ?.*$/, () => `: ${pick(values)}`); s = lines.join("\n"); break;
      case 6: lines[n] = pick([" ", "  ", "\t", ""]) + (next(2) ? lines[n] : lines[n].trimStart()); s = lines.join("\n"); break;
      case 7: lines.splice(n, 0, pick([lines[next(lines.length)], `  #${pick(pieces)}  size: large`, `  "${pick(pieces)}": x`])); s = lines.join("\n"); break;
    }
  }
  return s;
}

const mutants = [...seeds, ...Array.from({ length: count }, () => mutate(pick(seeds)))];
const go = spawnSync(join(work, "goread"), { input: mutants.map((m) => Buffer.from(m).toString("base64")).join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30 });
const answers = go.stdout.trimEnd().split("\n");
if (go.status !== 0 || answers.length !== mutants.length) throw new Error(`goread answered ${answers.length} of ${mutants.length}: ${go.stderr}`);

let accepted = 0, naive = 0;
const differ = [], same = [];
mutants.forEach((text, i) => {
  const docs = JSON.parse(answers[i]);
  // How often the library alone would have been wrong, to show the mutations
  // reach the differences at all.
  try {
    const plain = parseAllDocuments(text, { logLevel: "silent" });
    if (plain.length === 1 && !plain[0].errors.length && !(docs?.length === 1 && isDeepStrictEqual(JSON.parse(JSON.stringify(plain[0].toJS())), docs[0]))) naive += 1;
  } catch { /* it refused */ }
  let read;
  try { read = readClaim(Buffer.from(text)); } catch { return; }
  if (read.refused) return;
  accepted += 1;
  const equal = docs?.length === 1 && isDeepStrictEqual(JSON.parse(JSON.stringify(read.claim)), docs[0]);
  (equal ? same : differ).push(i);
});
console.log(`${accepted} accepted by the subset, ${differ.length} of them read differently by Go (${naive} without the subset)`);
if (!accepted || !naive) { console.log("FAIL the mutations prove nothing"); process.exitCode = 1; }

// The whole script on every difference (the first 60, more would be a failure
// of the subset in itself) and on 60 others.
if (differ.length > 60) { console.log("FAIL the subset lets too much through"); process.exitCode = 1; }
const entity = "metadata:\n  name: x\n";
const chosen = [...differ.slice(0, 60).map((i) => [i, true]), ...Array.from({ length: Math.min(60, same.length) }, () => [pick(same), false])];
const tally = {};
await Promise.all([1, 2, 3, 4].map(async (w) => {
  for (let j = w - 1; j < chosen.length; j += 4) {
    const [i, differs] = chosen[j];
    const file = `${/^kind: WebService$/m.test(mutants[i]) ? "web-a.webservice" : "web-a"}.yaml`;
    for (const [d, text] of [["claims/team-data", mutants[i]], ["backstage/catalog/resources/team-data", entity]]) {
      mkdirSync(join(work, String(j), d), { recursive: true });
      writeFileSync(join(work, String(j), d, file), text);
    }
    const code = await new Promise((done) => execFile(join(here, "../../scripts/validate-claim"), ["--offline", join(work, String(j), "claims/team-data", file)], (e) => done(e ? e.code : 0)));
    const key = `${differs ? "different" : "same"} reading, exit ${code}`;
    tally[key] = (tally[key] ?? 0) + 1;
    if (differs) console.log(`     line-level: ${JSON.stringify(mutants[i].split("\n").filter((l) => !seeds.some((s) => s.split("\n").includes(l))))}`);
    // Anything but a refusal is a pass here, 3 (valid-offline) above all.
    if (differs && code !== 1 && code !== 2) { console.log(`FAIL passes although Go reads another claim: ${JSON.stringify(mutants[i])}`); process.exitCode = 1; }
  }
}));
console.log(tally);
if (!process.exitCode) console.log("ok   no claim passes that Go reads differently");
