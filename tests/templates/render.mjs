// Renders the Backstage templates offline, the way the scaffolder would,
// for scripts/check-templates.sh (v2 Phase 1).
//
// usage: node render.mjs <output dir>
//
// Each case in tests/templates/cases/<case>.yaml names a template, the form
// values, and the signed-in user. The renderer:
//
//   - applies the template's parameter defaults and checks every value against
//     the field's type, enum, pattern, and bounds, as the form would;
//   - runs the steps in order with nunjitsu 0.6.1, the engine Backstage 1.55's
//     scaffolder uses, and the same filters (parseEntityRef, pick);
//   - answers catalog:fetch from the real catalog files (backstage/catalog),
//     with the relations the catalog would add, plus any entities an earlier
//     case rendered (catalogFrom), so the deploy template reads the entity the
//     service template wrote;
//   - renders every fetch:template skeleton into <output dir>/<case>/, file
//     names included, copying copyWithoutTemplating paths as they are;
//   - renders every other step's input too, so a broken expression in a pull
//     request title fails here rather than in the portal.
//
// It fails on anything the scaffolder would let through silently: a value
// that resolves to nothing, or template syntax left in any rendered output
// (Backstage keeps the raw string when an expression throws).
import { cpSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTemplateRenderer } from "nunjitsu";
import { parse, parseAllDocuments } from "yaml";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const outRoot = resolve(process.argv[2] ?? "");
if (!process.argv[2]) {
  console.error("usage: node render.mjs <output dir>");
  process.exit(2);
}

const errors = [];
const error = (where, msg) => errors.push(`${where}: ${msg}`);

// Backstage's parseEntityRef (catalog-model): [<kind>:][<namespace>/]<name>.
function parseEntityRef(ref, ctx = {}) {
  if (typeof ref === "object" && ref !== null) {
    return { kind: ref.kind ?? ctx.defaultKind, namespace: ref.namespace ?? ctx.defaultNamespace ?? "default", name: ref.name };
  }
  const m = /^(?:([^:/]+):)?(?:([^:/]+)\/)?([^:/]+)$/.exec(String(ref));
  if (!m) throw new Error(`invalid entity reference ${ref}`);
  const kind = m[1] ?? ctx.defaultKind;
  if (!kind) throw new Error(`entity reference ${ref} has no kind`);
  return { kind, namespace: m[2] ?? ctx.defaultNamespace ?? "default", name: m[3] };
}
const pick = (obj, path) => String(path).split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
const renderer = createTemplateRenderer({ allowRegexExecution: true, filters: { parseEntityRef, pick } });

// The catalog as catalog:fetch sees it: every committed entity, with the
// relations the catalog derives (a User's memberOf becomes the Group's
// hasMember), keyed by kind:namespace/name in lower case.
const catalog = new Map();
const refOf = (e) => `${e.kind}:${e.metadata.namespace ?? "default"}/${e.metadata.name}`.toLowerCase();
function addEntities(entities) {
  for (const e of entities) {
    e.metadata.namespace ??= "default";
    e.relations ??= [];
    catalog.set(refOf(e), e);
  }
}
function loadYamlFiles(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) found.push(...loadYamlFiles(p));
    else if (name.endsWith(".yaml")) found.push(...parseAllDocuments(readFileSync(p, "utf8")).map((d) => d.toJS()).filter(Boolean));
  }
  return found;
}
addEntities(loadYamlFiles(join(repo, "backstage/catalog")).filter((e) => e.kind === "User" || e.kind === "Group"));
for (const user of [...catalog.values()].filter((e) => e.kind === "User")) {
  for (const group of user.spec?.memberOf ?? []) {
    const g = catalog.get(refOf({ kind: "Group", metadata: { name: group, namespace: "default" } }));
    if (!g) continue;
    g.relations.push({ type: "hasMember", targetRef: refOf(user) });
    user.relations.push({ type: "memberOf", targetRef: refOf(g) });
  }
}

// Render a step input like NunjucksWorkflowRunner.render: every string is
// rendered as a value, so a whole expression keeps its type. A value that
// resolves to nothing fails, except the bare expression for an optional field
// the form left empty (unset): Backstage passes undefined, and the skeleton
// gates on it with {% if %}.
function renderInput(input, ctx, where, unset = new Set()) {
  return JSON.parse(JSON.stringify(input), (key, value) => {
    if (typeof value !== "string") return value;
    let out;
    try {
      out = renderer.renderValue(value, ctx);
    } catch (e) {
      error(where, `${key}: ${e.message}`);
      return value;
    }
    const bare = /^\$\{\{ *parameters\.([A-Za-z0-9_]+) *\}\}$/.exec(value);
    if (out === undefined && bare && unset.has(bare[1])) return out;
    if (out === undefined || out === null || out === "") error(where, `${key} resolved to nothing from ${value}`);
    return out;
  });
}

// The form: defaults, then type, enum, pattern, and bounds per field.
// Optional fields left empty are recorded in unset.
function formValues(template, given, where, unset) {
  const values = { ...given };
  for (const page of [].concat(template.spec.parameters ?? [])) {
    for (const [name, field] of Object.entries(page.properties ?? {})) {
      if (values[name] === undefined && field.default !== undefined) values[name] = field.default;
      const v = values[name];
      if (v === undefined) {
        if ((page.required ?? []).includes(name)) error(where, `required parameter ${name} missing`);
        else unset.add(name);
        continue;
      }
      if (field.type === "integer" && !Number.isInteger(v)) error(where, `${name} must be an integer`);
      if (field.type === "string" && typeof v !== "string") error(where, `${name} must be a string`);
      if (field.enum && !field.enum.includes(v)) error(where, `${name} ${v} is not one of ${field.enum}`);
      if (field.pattern && !new RegExp(field.pattern).test(String(v))) error(where, `${name} ${v} does not match ${field.pattern}`);
      if (field.minimum !== undefined && v < field.minimum) error(where, `${name} below ${field.minimum}`);
      if (field.maximum !== undefined && v > field.maximum) error(where, `${name} above ${field.maximum}`);
    }
  }
  return values;
}

// copyWithoutTemplating globs here are exact paths, directory/* (files
// directly in it), and directory/** (everything under it).
const copiedAsIs = (rel, patterns) =>
  (patterns ?? []).some((p) =>
    p.endsWith("/**") ? rel.startsWith(p.slice(0, -2)) : p.endsWith("/*") ? dirname(rel) === p.slice(0, -2) : rel === p);

function renderSkeleton(src, dest, values, copyOnly, where) {
  const ctx = renderer.prepareContext({ values });
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      const rel = relative(src, p);
      const asIs = copiedAsIs(rel, copyOnly);
      let target;
      let body = readFileSync(p, "utf8");
      try {
        target = asIs ? rel : renderer.render(rel, ctx);
        if (!asIs) body = renderer.render(body, ctx);
      } catch (e) {
        error(`${where} ${rel}`, e.message);
        continue;
      }
      if (!asIs && /\$\{\{|\{%|\{\{/.test(body + target)) error(`${where} ${rel}`, "template syntax left after rendering");
      mkdirSync(dirname(join(dest, target)), { recursive: true });
      if (asIs) cpSync(p, join(dest, target));
      else writeFileSync(join(dest, target), body);
    }
  };
  walk(src);
}

const casesDir = join(repo, "tests/templates/cases");
const cases = readdirSync(casesDir).filter((f) => f.endsWith(".yaml")).sort();
const rendered = new Map();
const pending = cases.map((f) => ({ name: f.replace(/\.yaml$/, ""), spec: parse(readFileSync(join(casesDir, f), "utf8")) }));

// Cases that read another case's output run after it.
while (pending.length) {
  const i = pending.findIndex((c) => !c.spec.catalogFrom || rendered.has(c.spec.catalogFrom));
  if (i < 0) {
    error("cases", `catalogFrom names a case that does not exist: ${pending.map((c) => c.spec.catalogFrom)}`);
    break;
  }
  const { name, spec } = pending.splice(i, 1)[0];
  const workspace = join(outRoot, name);
  const templateDir = join(repo, "backstage/templates", spec.template);
  const template = parse(readFileSync(join(templateDir, "template.yaml"), "utf8"));
  if (spec.catalogFrom) {
    addEntities(loadYamlFiles(join(outRoot, spec.catalogFrom, "out/backstage/catalog/resources")));
  }
  const unset = new Set();
  const context = {
    parameters: formValues(template, spec.parameters ?? {}, name, unset),
    user: { ref: spec.user, entity: catalog.get(String(spec.user).toLowerCase()) },
    steps: {},
  };
  for (const step of template.spec.steps) {
    const where = `${name} step ${step.id}`;
    // A step whose if renders falsy is skipped and leaves no output, as in
    // the scaffolder. Only the bare optional-field form is allowed to be empty.
    if (step.if !== undefined) {
      const cond = renderInput({ if: step.if }, renderer.prepareContext(context), where, unset).if;
      if (!cond) continue;
    }
    const input = renderInput(step.input ?? {}, renderer.prepareContext(context), where, unset);
    if (step.action === "catalog:fetch") {
      const ref = parseEntityRef(input.entityRef, { defaultKind: "Component" });
      const entity = catalog.get(`${ref.kind}:${ref.namespace}/${ref.name}`.toLowerCase());
      if (!entity) error(where, `catalog has no ${input.entityRef}`);
      context.steps[step.id] = { output: { entity } };
    } else if (step.action === "fetch:template") {
      renderSkeleton(join(templateDir, input.url), join(workspace, input.targetPath), input.values, input.copyWithoutTemplating, where);
      context.steps[step.id] = { output: {} };
    } else {
      // publish and pull request steps: inputs rendered above; outputs stubbed.
      context.steps[step.id] = { output: { remoteUrl: `https://example.invalid/${name}/${step.id}`, repoContentsUrl: "https://example.invalid" } };
    }
  }
  renderInput(template.spec.output ?? {}, renderer.prepareContext(context), `${name} output`);
  rendered.set(name, workspace);
  console.log(`rendered ${name} (${spec.template})`);
}

if (errors.length) {
  for (const e of errors) console.log(`  FAIL ${e}`);
  process.exit(1);
}
