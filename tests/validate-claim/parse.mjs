// Reads one claim, as a strict subset of YAML that every parser reads the
// same way. Argo CD, Kyverno and Crossplane parse with Go, this checker with
// JavaScript, and the two disagree on more than they should. A carriage
// return or U+2028 inside a comment ends the comment in Go and not here, so
// one file could hold two different claims. Merge keys, tags, YAML 1.1
// booleans and octal numbers differ too.
//
// The subset is the first of two layers. The second is the same-reading rule
// in validate.mjs, where Go compares its own reading with this one.
//
// Messages name a line and never quote the file, because the output of this
// checker is shown to people who may not be able to read the file itself.
//
// Run as a worker it answers its parent and exits, so that a file built to
// make the parser slow can be stopped (readInWorker).
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { Lexer, isScalar, parseAllDocuments, visit } from "yaml";

const refusal = (rule, message) => ({ refused: { rule, message } });
const lineAt = (text, offset) => text.slice(0, offset).split("\n").length;

// Plain scalars that YAML 1.1 or 1.2 reads as something other than the text.
const ambiguous = new RegExp("^(?:" + [
  "[yYnN]|yes|no|on|off|true|false|null|~|=|<<",
  "[-+]?0[xXoObB][0-9a-fA-F_]*",
  "[-+]?[0-9][0-9_]*(?:\\.[0-9_]*)?(?:[eE][-+]?[0-9]+)?",
  "[-+]?\\.[0-9_]+(?:[eE][-+]?[0-9]+)?",
  "[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\\.[0-9_]*)?",
  "[-+]?\\.(?:inf|nan)",
  "[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}.*",
].join("|") + ")$", "i");
const plainAllowed = /^(?:true|false|0|-?[1-9][0-9]{0,14})$/;

const tokens = { "!": "an explicit tag", "&": "an anchor", "*": "an alias", "%": "a directive", "?": "an explicit key" };

export function readClaim(bytes) {
  const at = bytes.findIndex((b) => b !== 10 && (b < 32 || b > 126));
  if (at !== -1) return refusal("plain-ascii", `line ${bytes.subarray(0, at).filter((b) => b === 10).length + 1} holds a character other than printable ASCII, and a claim may hold no other (write an env value that needs one as a double-quoted \\u escape)`);
  const text = bytes.toString("latin1");
  if (text.includes("+argocd:skip-file-rendering")) return refusal("argocd-skip", "Argo CD ignores a file holding this marker, so the claim would never apply, or would be deleted if it is live");
  const marker = /^(?:---|\.\.\.)/m.exec(text);
  if (marker) return refusal("one-document", `line ${lineAt(text, marker.index)} is a document marker, and a claim file holds exactly one document with none`);

  let body = false, offset = 0;
  for (const token of new Lexer().lex(text)) {
    // \x1f and \x02 mark what follows and are not in the file.
    if (token === "\x1f") { body = true; continue; }
    if (token === "\x02" || token === "\x18") continue;
    const line = lineAt(text, offset);
    offset += token.length;
    if (!body && Object.hasOwn(tokens, token[0])) return refusal("plain-yaml", `line ${line} holds ${tokens[token[0]]}, and a claim is plain YAML with none`);
    body = false;
  }

  const docs = parseAllDocuments(text);
  const error = docs.flatMap((d) => [...d.errors, ...d.warnings])[0];
  if (error) return refusal("invalid-yaml", `${error.code ?? "not valid YAML"}${error.linePos ? ` at line ${error.linePos[0].line}` : ""}`);
  if (docs.length !== 1) return refusal("one-document", `a claim file holds exactly one document, this one holds ${docs.length}`);

  let odd = null;
  const note = (node, what) => { odd ??= `${node?.range ? `line ${lineAt(text, node.range[0])} holds ` : ""}${what}`; };
  visit(docs[0], {
    Alias: (_, n) => note(n, "an alias"),
    Node: (_, n) => { if (n.anchor || n.tag) note(n, "an anchor or a tag"); },
    Pair: (_, p) => {
      if (!isScalar(p.key) || typeof p.key.value !== "string") note(p.key, "a key that is not a string");
      else if (p.key.value === "<<") note(p.key, "a merge key");
      if (p.value === null) note(p.key, "a key with no value (remove the key to use its default)");
    },
    Scalar: (_, s) => {
      if (s.type?.startsWith("BLOCK") || text.slice(s.range[0], s.range[1]).includes("\n")) note(s, "a value over more than one line (write a line break as \\n in double quotes)");
      else if (s.type === "QUOTE_DOUBLE" && /^(?:[^\\]|\\[^/])*\\\//.test(text.slice(s.range[0], s.range[1]))) note(s, "the escape \\/, which Go does not know");
      else if (s.value === null) note(s, "a null value (remove the key to use its default)");
      else if (s.type === "PLAIN" && ambiguous.test(s.source) && !plainAllowed.test(s.source))
        note(s, "a value that YAML parsers read differently, such as yes, 010 or 1.0 (quote it if it is text)");
    },
  });
  if (odd) return refusal("plain-yaml", odd);

  const claim = docs[0].toJS();
  if (claim === null || typeof claim !== "object" || Array.isArray(claim)) return refusal("not-an-object", "the document is not a claim");
  return { claim };
}

// The catalog entity is only compared, never applied, and Backstage reads it
// with this same library, so it needs no subset. Only its annotations and what it
// depends on count.
export function readEntity(bytes) {
  const docs = parseAllDocuments(bytes.toString("utf8"));
  if (docs.length !== 1 || docs[0].errors.length) return refusal("entity-yaml", "the catalog entity is not one valid YAML document");
  const entity = docs[0].toJS(), dependsOn = entity?.spec?.dependsOn;
  return { claim: { annotations: entity?.metadata?.annotations ?? {}, dependsOn: Array.isArray(dependsOn) ? dependsOn : [] } };
}

export const readInWorker = (kind, bytes, timeout) => new Promise((done) => {
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { kind, bytes }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
  // Running out of time says as much about the machine as about the file, so
  // it is a check that could not run and not a refusal.
  const timer = setTimeout(() => { done({ failed: "the file takes too long to parse" }); worker.terminate(); }, timeout);
  const end = (answer) => { clearTimeout(timer); done(answer); };
  worker.once("message", end);
  worker.once("error", (e) => end(e.code === "ERR_WORKER_OUT_OF_MEMORY" ? refusal("too-complex", "the file takes too much memory to parse") : { failed: String(e.code ?? e.name) }));
  worker.once("exit", () => end({ failed: "the parser stopped without an answer" }));
});

if (!isMainThread && workerData?.kind) {
  const read = workerData.kind === "entity" ? readEntity : readClaim;
  let answer;
  try { answer = read(Buffer.from(workerData.bytes)); } catch (e) {
    // Deep nesting overflows the stack, an alias bomb in an entity is refused
    // by the library. Both are the file's doing.
    answer = refusal(e instanceof RangeError || e instanceof ReferenceError ? "too-complex" : "invalid-yaml", "the file cannot be parsed");
  }
  parentPort.postMessage(answer);
}
