const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const path = require("node:path");
const test = require("node:test");
const {loadTypeScript} = require("./helpers/load-typescript.cjs");

const {parseLearningBackup, serializeLearningBackup} = loadTypeScript(path.join(
  __dirname, "..", "src", "app", "_components", "tasks", "learningData", "learningDataTransfer.ts",
));

function customTask(id, fields = {}) {
  return {
    id, title: `Practice ${id}`, description: "An inert fixture.", entryPoint: "echo",
    starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }",
    tests: [{args: ["🐈"], expected: "🐈"}], ...fields,
  };
}

function payload(entries = [], tasks = []) {
  return {customTasks: {version: 1, tasks}, entries};
}

function checksum(value) {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function document(value, fields = {}) {
  return JSON.stringify({format: "cattasks-learning", version: 1, checksum: checksum(value), payload: value, ...fields});
}

async function parseExactly(value) {
  assert.deepEqual(await parseLearningBackup(document(value)), value, "the independent known-valid file parses without normalizing its contents");
}

test("learning v1 preserves portable branches, exact JS text, empty saved copies and UTF-8 checksum", async () => {
  const first = 'function echo() { return "\\\\\\n"; }\r\n// 🐈';
  const second = 'function echo(value) { return `${value}\\t"`; }\n';
  const value = payload([{
    taskId: "custom-a",
    drafts: [{id: "a", code: first, legacy: true}, {id: "b", code: second}],
    effectiveDraftId: "b",
    savedSolution: "",
  }], [customTask("custom-a", {description: '猫 "quote" \\ backslash\nnew line'})]);
  value.lastTaskId = "custom-a";
  await parseExactly(value);
  const encoded = JSON.parse(await serializeLearningBackup(value));
  assert.equal(encoded.format, "cattasks-learning");
  assert.equal(encoded.version, 1);
  assert.match(encoded.checksum, /^[a-f0-9]{64}$/);
  assert.equal(encoded.checksum, checksum(encoded.payload));
  assert.deepEqual(encoded.payload, value);
  assert.deepEqual(await parseLearningBackup(JSON.stringify(encoded)), value);
});

test("learning v1 rejects corrupt and incompatible envelopes before returning any entries", async () => {
  const value = payload([{taskId: "race", drafts: [{id: "a", code: "// inert"}], effectiveDraftId: "a"}]);
  await parseExactly(value);
  const examples = [
    ["malformed JSON", "{", /json|parse|file/i],
    ["other format", document(value, {format: "cattasks-custom"}), /format|learning|version/i],
    ["future version", document(value, {version: 2}), /format|learning|version/i],
    ["corrupt content", document(value, {payload: payload([{taskId: "race", drafts: []}])}), /checksum/i],
    ["wrong checksum", document(value, {checksum: "0".repeat(64)}), /checksum/i],
    ["bad shape", document({...value, entries: null}), /entries|schema|payload/i],
  ];
  for (const [label, input, reason] of examples) {
    await assert.rejects(() => parseLearningBackup(input), error => error instanceof Error && reason.test(error.message), label);
  }
});

test("learning v1 transfer bounds distinguish bytes, UTF-16 units, distinct entries and legacy fallback", async () => {
  const tasks = count => Array.from({length: count}, (_, index) => ({taskId: `practice-${index}`, drafts: [], savedSolution: ""}));
  await parseExactly(payload(tasks(500)));
  await assert.rejects(() => parseLearningBackup(document(payload(tasks(501)))), /500|entries|task limit/i);

  const drafted = (characters, count, legacy = true) => payload([{
    taskId: "race",
    drafts: Array.from({length: count}, (_, index) => ({id: `draft-${index}`, code: `${"x".repeat(characters)}${index}`}))
      .concat(legacy ? [{id: "legacy", code: "// legacy fallback", legacy: true}] : []),
    effectiveDraftId: "draft-0",
  }]);
  const atUnits = drafted(0, 1);
  atUnits.entries[0].drafts[0].code = "🐈".repeat(100_000);
  await parseExactly(atUnits);
  atUnits.entries[0].drafts[0].code += "x";
  await assert.rejects(() => parseLearningBackup(document(atUnits)), /200[ ,]?000|code|draft/i);
  await parseExactly(drafted(8, 16));
  await assert.rejects(() => parseLearningBackup(document(drafted(8, 17, false))), /16|branches|draft/i);

  const file = payload([{taskId: "race", drafts: [], savedSolution: "🐈"}]);
  const cap = 16_777_216;
  file.entries[0].savedSolution += "x".repeat(cap - Buffer.byteLength(document(file)));
  const atCap = document(file);
  assert.equal(Buffer.byteLength(atCap), cap);
  assert.equal((await parseLearningBackup(atCap)).entries[0].savedSolution, file.entries[0].savedSolution);
  await assert.rejects(() => parseLearningBackup(`${atCap} `), /16|size|large|bytes/i);
});

test("learning v1 validates task identities, draft references and the canonical custom v1 intake", async () => {
  const one = {taskId: "race", drafts: [{id: "a", code: "// inert"}], effectiveDraftId: "a"};
  await parseExactly(payload([one]));
  for (const [value, reason] of [
    [payload([one, one]), /duplicate|entries|task.?id/i],
    [payload([{...one, taskId: ""}]), /task.?id|id|entries/i],
    [payload([{...one, drafts: [one.drafts[0], one.drafts[0]]}]), /duplicate|id|draft/i],
    [payload([{...one, effectiveDraftId: "missing"}]), /effective|reference|draft/i],
    [payload([{...one, savedSolution: 9}]), /saved|solution|snapshot/i],
    [payload([{...one, progress: {lastPracticeAt: 1.5}}]), /progress|practice|integer/i],
    [{...payload([one]), lastTaskId: 1}, /last.?task|pointer|id/i],
  ]) await assert.rejects(() => parseLearningBackup(document(value)), reason);

  const count = number => Array.from({length: number}, (_, index) => customTask(`lesson-${index}`));
  await parseExactly(payload([], count(100)));
  await assert.rejects(() => parseLearningBackup(document(payload([], count(101)))), /100|custom.*tasks/i);
  const records = n => [customTask("suite", {tests: Array.from({length: n}, (_, index) => ({args: [index], expected: index}))})];
  await parseExactly(payload([], records(32)));
  await assert.rejects(() => parseLearningBackup(document(payload([], records(33)))), /32|tests/i);
  const fixture = size => [customTask("bounded-fixture", {tests: [{args: Array(size).fill(0), expected: 0}]})];
  await parseExactly(payload([], fixture(100)));
  await assert.rejects(() => parseLearningBackup(document(payload([], fixture(101)))), /100|args|fixture/i);

  const sized = payload([], [customTask("sized", {description: "🐈"})]);
  const task = sized.customTasks.tasks[0];
  task.description += "x".repeat(1_048_576 - Buffer.byteLength(JSON.stringify(sized.customTasks)));
  assert.equal(Buffer.byteLength(JSON.stringify(sized.customTasks)), 1_048_576);
  await parseExactly(sized);
  task.description += "x";
  await assert.rejects(() => parseLearningBackup(document(sized)), /1[ ,]?048[ ,]?576|1 MiB|size|large|bytes/i);
});

test("learning v1 retains readable excess when explicitly marked Archive only", async () => {
  const value = payload(Array.from({length: 501}, (_, index) => ({taskId: `archive-${index}`, drafts: [], savedSolution: ""})));
  await assert.rejects(() => parseLearningBackup(document(value)), /500|entries|task limit/i);
  await parseExactly({...value, archiveOnly: true});
});
