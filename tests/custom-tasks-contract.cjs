const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const {loadTypeScript} = require("./helpers/load-typescript.cjs");

const appRoot = path.join(__dirname, "..", "src", "app", "_components", "tasks");
const catalog = loadTypeScript(path.join(appRoot, "catalog", "taskCatalog.ts"));
const transfer = loadTypeScript(path.join(appRoot, "customTasks", "customTaskTransfer.ts"));
const {parseTaskRunArguments, runIsolatedTask} = loadTypeScript(path.join(appRoot, "lib", "IsolatedTaskRunner.ts"));
const builtInIds = new Set(["ct-js-01", "ct-js-02"]);
const importByteLimit = 1_048_576;

function task(id = "valid-task", overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    description: "An inert custom task fixture.",
    entryPoint: "echo",
    starterCode: "function echo(value) { return value; }",
    solution: "function echo(value) { return value; }",
    tests: [{args: [id], expected: id}],
    ...overrides,
  };
}

function document(tasks) {
  return JSON.stringify({version: 1, tasks});
}

function fixtureBoundaries() {
  return [
    ["array entries", [99, 100, 101], count => Array(count).fill(0)],
    ["object entries", [99, 100, 101], count => Object.fromEntries(Array.from({length: count}, (_, index) => [`key${index}`, 0]))],
    ["depth from root zero", [11, 12, 13], depth => {
      let value = 0;
      for (let index = 0; index < depth; index++) value = [value];
      return value;
    }],
    // One root array, five child arrays, and the remaining nodes as scalar leaves.
    ["value nodes including root", [499, 500, 501], count => [100, 100, 100, 100, count - 406].map(size => Array(size).fill(0))],
    ["compact UTF-16 units", [11_999, 12_000, 12_001], units => {
      const contentUnits = units - 4; // [""]
      const value = [`${"🐈".repeat(Math.floor(contentUnits / 2))}${"x".repeat(contentUnits % 2)}`];
      const text = JSON.stringify(value);
      assert.equal(text.length, units);
      assert.ok(Buffer.byteLength(text, "utf8") > 12_000, "UTF-8 size must differ from compact UTF-16 length");
      return value;
    }],
  ];
}

test("custom records use the canonical definition validator and retain legacy omitted topics", () => {
  const legacy = task("legacy");
  assert.deepEqual(transfer.parseCustomTask(legacy), legacy);
  assert.deepEqual(catalog.parseTaskDefinition(legacy, "control"), legacy);
  assert.deepEqual(transfer.parseCustomTask(task("legacy-hints", {hints: []})).hints, [], "legacy explicit empty hints remain a no-hint record");
  assert.deepEqual(transfer.parseCustomTask(task("legacy-scalar", {hint: "Read the input shape."})).hints, ["Read the input shape."], "legacy scalar hints remain parseable when plural hints is absent");
  assert.equal(transfer.parseCustomTask(legacy).difficulty, undefined, "omitted legacy difficulty is not invented or persisted");
  assert.throws(() => transfer.parseCustomTask(task("bad-topic", {topic: "Geometry"})), /topic/i);
  assert.throws(() => transfer.parseCustomTask(task("null-topic", {topic: null})), /topic/i);
  assert.throws(() => transfer.parseCustomTask(task("bad-tests", {tests: []})), /tests/i);
  assert.throws(() => transfer.parseCustomTask(task("bad-json", {tests: [{args: [Infinity], expected: null}]})), /JSON|finite/i);
});

test("custom records reject every missing, blank, or wrong-typed required canonical field", () => {
  const invalidFields = [
    ["id", {id: "   "}],
    ["title", {title: "   "}],
    ["description", {description: "   "}],
    ["entry point", {entryPoint: "not-valid"}],
    ["starter code", {starterCode: "   "}],
    ["reference solution", {solution: "   "}],
    ["tests", {tests: []}],
    ["wrong field type", {title: 42}],
  ];
  for (const [label, overrides] of invalidFields) {
    assert.throws(() => transfer.parseCustomTask(task("valid-control", overrides)), `${label} must reject before storage`);
  }
  for (const field of ["id", "title", "description", "entryPoint", "starterCode", "solution", "tests"]) {
    const missing = task("valid-control");
    delete missing[field];
    assert.throws(() => transfer.parseCustomTask(missing), `${field} must reject when omitted`);
  }
  assert.doesNotThrow(() => transfer.parseCustomTask(task("valid-control")), "the valid control distinguishes canonical rejection");
});

test("export is custom-only and import accepts legacy and approved topics without changing escapes", () => {
  const legacy = task("legacy", {starterCode: "function echo(value) { return `\\${value}\\n`; }"});
  const tagged = task("tagged", {topic: "Arrays", description: "slashes \\\\ and quote \\\" stay exact"});
  const exported = transfer.exportCustomTasks([legacy, tagged]);
  assert.deepEqual(JSON.parse(exported), {version: 1, tasks: [legacy, tagged]});
  assert.deepEqual(transfer.preflightCustomTaskImport(exported, builtInIds, new Set()), {ok: true, tasks: [legacy, tagged]});

  const unicode = task("utf8-byte-boundary", {description: `An inert ${"🐈".repeat(12)} fixture.`});
  const compact = document([unicode]);
  const compactBytes = Buffer.byteLength(compact, "utf8");
  for (const bytes of [importByteLimit - 1, importByteLimit, importByteLimit + 1]) {
    const text = compact + " ".repeat(bytes - compactBytes);
    assert.equal(Buffer.byteLength(text, "utf8"), bytes);
    assert.ok(text.length < importByteLimit, "a code-unit ceiling would admit the oversized fixture");
    const result = transfer.preflightCustomTaskImport(text, builtInIds, new Set());
    if (bytes <= importByteLimit) assert.deepEqual(result, {ok: true, tasks: [unicode]});
    else {
      assert.equal(result.ok, false, `${bytes} UTF-8 bytes must exceed direct intake`);
      assert.match(result.message, /1[ ,.]?048[ ,.]?576\s*bytes|1\s*MiB/i);
      // Invalid JSON with the same byte size must still report the byte ceiling first.
      assert.deepEqual(transfer.preflightCustomTaskImport("!" + text.slice(1), builtInIds, new Set()), result);
    }
  }
});

test("custom v1 keeps its legacy shape and cannot author built-in input preservation", () => {
  const legacy = task("legacy-collection", {
    starterCode: "function echo(values) { return values.pop(); }",
    solution: "function echo(values) { return values.pop(); }",
    tests: [{args: [["first", "last"]], expected: "last"}],
  });
  assert.deepEqual(transfer.parseCustomTask(legacy), legacy);
  assert.deepEqual(JSON.parse(transfer.exportCustomTasks([legacy])), {version: 1, tasks: [legacy]});
  assert.deepEqual(transfer.preflightCustomTaskImport(document([legacy]), builtInIds, new Set()), {ok: true, tasks: [legacy]});

  const extraField = {...legacy, preserveInput: true};
  assert.deepEqual(transfer.parseCustomTask(extraField), legacy, "an unknown custom field does not turn into built-in metadata");
  assert.deepEqual(transfer.preflightCustomTaskImport(document([extraField]), builtInIds, new Set()), {ok: true, tasks: [legacy]});
});

test("preflight rejects complete invalid documents without yielding an appendable prefix", async t => {
  const savedIds = new Set(["saved"]);
  const cases = [
    ["malformed JSON", "{"],
    ["wrong schema", JSON.stringify({version: 2, tasks: []})],
    ["unknown topic", document([task("unknown", {topic: "Geometry"})])],
    ["duplicate file IDs", document([task("twice"), task("twice")])],
    ["built-in collision", document([task("ct-js-01")])],
    ["saved collision", document([task("saved")])],
    ["valid prefix then invalid topic", document([task("valid-prefix"), task("invalid-suffix", {topic: "Geometry"})])],
    ["valid prefix then built-in collision", document([task("valid-prefix-two"), task("ct-js-01")])],
  ];
  for (const [label, input] of cases) {
    const result = transfer.preflightCustomTaskImport(input, builtInIds, savedIds);
    assert.equal(result.ok, false, `${label} must reject before a repository transaction starts`);
    assert.match(result.message, /\S/, `${label} must explain recoverable rejection`);
  }
  assert.deepEqual(transfer.preflightCustomTaskImport(document([]), builtInIds, savedIds), {ok: true, tasks: []}, "an empty document is a valid no-op input");

  function assertRejected(tasks, path, detail) {
    const result = transfer.preflightCustomTaskImport(document(tasks), builtInIds, savedIds);
    assert.equal(result.ok, false, `${detail} must reject the complete import`);
    assert.equal(Object.hasOwn(result, "tasks"), false, `${detail} must not return an appendable prefix`);
    assert.match(result.message, path, `${detail} must identify the precise rejected field`);
  }

  for (const count of [99, 100, 101]) {
    const records = Array.from({length: count}, (_, index) => task(`batch-${index}`));
    if (count <= 100) assert.deepEqual(transfer.preflightCustomTaskImport(document(records), builtInIds, savedIds), {ok: true, tasks: records});
    else assertRejected(records, /^custom tasks\.tasks:.*\b100\b/i, "101 tasks");
  }
  for (const count of [31, 32, 33]) {
    const records = [task("valid-prefix"), task("suite", {tests: Array.from({length: count}, (_, index) => ({args: [index], expected: index}))})];
    if (count <= 32) assert.deepEqual(transfer.preflightCustomTaskImport(document(records), builtInIds, savedIds), {ok: true, tasks: records});
    else assertRejected(records, /^custom tasks\.tasks\[1\]\.tests:.*\b32\b/i, "33 tests in the second task");
  }

  const invalidRunArguments = [];
  for (const [label, limits, makeValue] of fixtureBoundaries()) {
    for (const [index, limit] of limits.entries()) {
      const value = makeValue(limit);
      // An object uses one extra level in args but is itself the expected root.
      const args = Array.isArray(value) ? value : [value];
      const records = field => [task("valid-prefix"), task("suite", {tests: [
        {args: [0], expected: 0},
        field === "args" ? {args, expected: null} : {args: [], expected: value},
      ]})];
      const rawArgs = JSON.stringify(args);
      if (index < 2) {
        for (const field of ["args", "expected"]) {
          const valid = records(field);
          assert.deepEqual(transfer.preflightCustomTaskImport(document(valid), builtInIds, savedIds), {ok: true, tasks: valid}, `${field} accepts ${limit} ${label}`);
        }
        assert.deepEqual(parseTaskRunArguments(rawArgs), {ok: true, args}, `manual Run accepts ${limit} ${label}`);
      } else {
        assertRejected(records("args"), /^custom tasks\.tasks\[1\]\.tests\[1\]\.args:/, `args with ${limit} ${label}`);
        assertRejected(records("expected"), /^custom tasks\.tasks\[1\]\.tests\[1\]\.expected:/, `expected with ${limit} ${label}`);
        assert.deepEqual(parseTaskRunArguments(rawArgs), {
          ok: false,
          message: rawArgs.length > 12_000 ? "Arguments must be a smaller JSON array." : "Arguments must be a bounded JSON array.",
        }, `manual Run rejects ${limit} ${label}`);
        invalidRunArguments.push([label, args]);
      }
    }
  }

  for (const [fixture, path] of [
    [{args: 42, expected: 42}, /^custom tasks\.tasks\[1\]\.tests\[1\]\.args:/],
    [{args: []}, /^custom tasks\.tasks\[1\]\.tests\[1\]\.expected:/],
  ]) {
    assertRejected([task("valid-prefix"), task("invalid-later", {tests: [{args: [], expected: null}, fixture]})], path, "invalid later fixture shape");
  }
  const paddedManualInput = "[]" + " ".repeat(11_999);
  assert.deepEqual(parseTaskRunArguments(paddedManualInput.slice(0, -1)), {ok: true, args: []}, "manual Run accepts its exact raw text limit");
  assert.deepEqual(parseTaskRunArguments(paddedManualInput), {ok: false, message: "Arguments must be a smaller JSON array."});

  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const createElement = t.mock.fn(() => assert.fail("invalid positional Run must not create a frame"));
  Object.defineProperty(globalThis, "document", {value: {createElement}, configurable: true});
  try {
    for (const [label, args] of [...invalidRunArguments, ["non-finite", [Infinity]], ["not positional", "not an array"]]) {
      const requestId = `invalid-${label}`;
      assert.deepEqual(await runIsolatedTask({requestId, mode: "run", entryPoint: "echo", code: "function echo(value) { return value; }", args, tests: []}), {
        requestId, status: "runtime-error", message: "Invalid run arguments.", logs: [],
      }, `direct Run rejects ${label} before frame creation`);
    }
    assert.equal(createElement.mock.callCount(), 0, "the direct Run rejection never reaches document.createElement");
  } finally {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else delete globalThis.document;
  }
});
