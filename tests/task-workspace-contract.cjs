const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const {loadTypeScript} = require("./helpers/load-typescript.cjs");

const workspace = loadTypeScript(path.join(__dirname, "..", "src", "app", "_components", "tasks", "context", "taskWorkspaceState.ts"));
const draftStorage = loadTypeScript(path.join(__dirname, "..", "src", "app", "_components", "tasks", "context", "taskDraftStorage.ts"));

const result = (requestId = "run") => ({requestId, status: "completed", message: "done", logs: []});

test("task workspaces restore drafts by stable identity and invalidate only the edited task result", () => {
  let state = workspace.createTaskWorkspaceState();
  state = workspace.selectTask(state, "task-a", "starter A");
  state = workspace.setTaskDraft(state, "task-a", "draft A", "starter A");
  const started = workspace.beginTaskRun(state, "task-a", "starter A", "test");
  assert.ok(started);
  state = workspace.completeTaskRun(started.state, started.token, result("a"));
  assert.equal(state.workspaces.get("task-a").result.result.requestId, "a");

  state = workspace.selectTask(state, "task-b", "starter B");
  state = workspace.setTaskDraft(state, "task-b", "draft B", "starter B");
  const bStarted = workspace.beginTaskRun(state, "task-b", "starter B", "run");
  assert.ok(bStarted);
  state = workspace.completeTaskRun(bStarted.state, bStarted.token, result("b"));

  state = workspace.selectTask(state, "task-a", "starter A");
  assert.equal(state.workspaces.get("task-a").draft, "draft A", "A draft survives A→B→A");
  assert.equal(state.workspaces.get("task-a").result.result.requestId, "a", "A result remains while A is unchanged");
  assert.equal(state.workspaces.get("task-b").result.result.requestId, "b", "B workspace remains independent");

  state = workspace.setTaskDraft(state, "task-a", "edited A", "starter A");
  assert.equal(state.workspaces.get("task-a").result, undefined, "editing A invalidates A only");
  assert.equal(state.workspaces.get("task-b").result.result.requestId, "b", "editing A cannot clear B result");
});

test("stale task-run completions cannot survive switching, ABA edits, repeated runs, or clear selection", () => {
  let state = workspace.createTaskWorkspaceState();
  state = workspace.selectTask(state, "task-a", "starter");
  const first = workspace.beginTaskRun(state, "task-a", "starter", "test");
  assert.ok(first);
  state = workspace.setTaskDraft(first.state, "task-a", "changed", "starter");
  state = workspace.setTaskDraft(state, "task-a", "starter", "starter");
  state = workspace.completeTaskRun(state, first.token, result("aba"));
  assert.equal(state.workspaces.get("task-a").result, undefined, "an A→B→A-equivalent draft sequence cannot revive an old result");

  const repeatedOne = workspace.beginTaskRun(state, "task-a", "starter", "test");
  assert.ok(repeatedOne);
  const repeatedTwo = workspace.beginTaskRun(repeatedOne.state, "task-a", "starter", "run");
  assert.ok(repeatedTwo);
  state = workspace.completeTaskRun(repeatedTwo.state, repeatedOne.token, result("old-repeat"));
  assert.equal(state.workspaces.get("task-a").result, undefined, "an earlier repeat cannot overwrite the current run");
  state = workspace.completeTaskRun(state, repeatedTwo.token, result("new-repeat"));
  assert.equal(state.workspaces.get("task-a").result.result.requestId, "new-repeat");

  const beforeSwitch = workspace.beginTaskRun(state, "task-a", "starter", "test");
  assert.ok(beforeSwitch);
  state = workspace.selectTask(beforeSwitch.state, "task-b", "starter B");
  state = workspace.completeTaskRun(state, beforeSwitch.token, result("wrong-task"));
  assert.equal(state.workspaces.get("task-a").result.result.requestId, "new-repeat", "a completion cannot be attributed after selection changes");
  state = workspace.clearTaskSelection(state);
  const afterClear = workspace.completeTaskRun(state, beforeSwitch.token, result("after-clear"));
  assert.equal(afterClear, state, "clear selection rejects a late completion without mutating state");
});

test("workspace state safely supports inherited-looking and URI-unsafe stable IDs", () => {
  let state = workspace.createTaskWorkspaceState();
  state = workspace.selectTask(state, "__proto__", "proto starter");
  state = workspace.setTaskDraft(state, "__proto__", "proto draft", "proto starter");
  state = workspace.selectTask(state, "../../task?x=1", "uri starter");
  state = workspace.setTaskDraft(state, "../../task?x=1", "uri draft", "uri starter");

  assert.equal(state.workspaces.get("__proto__").draft, "proto draft");
  assert.equal(state.workspaces.get("../../task?x=1").draft, "uri draft");
  assert.equal(Object.prototype.hasOwnProperty.call(Object.fromEntries(state.workspaces), "__proto__"), true);
});

test("same draft is a no-op and runs require the selected task", () => {
  let state = workspace.createTaskWorkspaceState();
  assert.equal(workspace.beginTaskRun(state, "missing", "starter", "test"), null);
  state = workspace.selectTask(state, "task-a", "starter");
  const unchanged = workspace.setTaskDraft(state, "task-a", "starter", "starter");
  assert.equal(unchanged, state, "same text must not discard a current result or advance generations");
  assert.equal(workspace.beginTaskRun(state, "task-b", "starter", "test"), null, "a non-selected task cannot start a visible run");
});

test("selection and clear reset the content pane to its description baseline without touching per-task work", () => {
  let state = workspace.createTaskWorkspaceState();
  state = workspace.selectTask(state, "task-a", "starter A");
  state = workspace.setTaskDraft(state, "task-a", "draft A", "starter A");
  state = {...state, activeContentTab: "hint"};
  state = workspace.selectTask(state, "task-b", "starter B");
  assert.equal(state.activeContentTab, "description", "a selected task starts with the task description rather than leaked Hint state");
  assert.equal(state.workspaces.get("task-a").draft, "draft A", "tab reset does not discard the prior task draft");

  state = {...state, activeContentTab: "solution"};
  state = workspace.clearTaskSelection(state);
  assert.equal(state.activeContentTab, "description", "clear selection cannot retain a hint or solution panel");
  assert.equal(state.workspaces.get("task-a").draft, "draft A", "clearing selection leaves inert workspace data intact");
});

function installDraftStorage(t, storage, acquisitionGate = Promise.resolve()) {
  const queuedLocks = new Map();
  const navigator = {
    locks: {
      async request(name, options, callback) {
        const work = typeof options === "function" ? options : callback;
        const previous = queuedLocks.get(name) ?? acquisitionGate;
        const current = previous.then(() => work({name, mode: "exclusive"}));
        queuedLocks.set(name, current.catch(() => {}));
        return current;
      },
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {configurable: true, value: {localStorage: storage, navigator}});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete globalThis.window;
  });
}

test("per-task draft storage validates envelopes without aliasing unsafe task identities", async t => {
  const values = new Map();
  const storage = {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, value); },
  };
  const firstId = "foo/../../first";
  const secondId = "__proto__";
  installDraftStorage(t, storage);
  assert.equal(draftStorage.readTaskDraft(firstId).kind, "missing", "an absent draft falls back to the selected task starter without creating storage");
  assert.equal((await draftStorage.writeTaskDraft(firstId, "latest first draft", null)).kind, "saved", "a selected task draft receives a durable per-task envelope");
  assert.equal(draftStorage.readTaskDraft(firstId).draft, "latest first draft", "the saved task receives its exact latest draft");
  assert.equal(draftStorage.readTaskDraft(secondId).kind, "missing", "an unsafe key never aliases another task draft");

  const firstKey = `cattasks:task-draft:v2:${encodeURIComponent(firstId)}`;
  const legacyKey = `cattasks:task-draft:v1:${encodeURIComponent(firstId)}`;
  assert.deepEqual([...values.keys()], [firstKey], "a current write creates exactly one record at the encoded current key");
  const current = JSON.parse(values.get(firstKey));
  assert.deepEqual({version: current.version, taskId: current.taskId, draft: current.draft},
    {version: 2, taskId: firstId, draft: "latest first draft"});
  for (const raw of ["not-json", JSON.stringify({...current, version: 1}), JSON.stringify({...current, taskId: secondId})]) {
    values.set(firstKey, raw);
    const rejected = draftStorage.readTaskDraft(firstId);
    assert.equal(rejected.kind, "missing", "a malformed or misidentified current envelope cannot hydrate the selected task");
    assert.equal(rejected.storage.kind, "ready");
    assert.equal(values.get(firstKey), raw, "reading a rejected current envelope leaves it untouched");
  }
  values.delete(firstKey);

  const invalidRecords = [
    "not-json",
    JSON.stringify({version: 2, taskId: firstId, draft: "wrong version", updatedAt: 1}),
    JSON.stringify({version: 1, taskId: secondId, draft: "wrong identity", updatedAt: 1}),
    JSON.stringify({version: 1, taskId: firstId, draft: "wrong timestamp", updatedAt: Number.MAX_SAFE_INTEGER + 1}),
  ];
  for (const raw of invalidRecords) {
    values.set(legacyKey, raw);
    const rejected = draftStorage.readTaskDraft(firstId);
    assert.equal(rejected.kind, "missing", "invalid storage cannot hydrate the selected task");
    assert.equal(rejected.storage.kind, "ready", "invalid storage is treated as absent rather than as an outage");
    assert.equal(values.get(legacyKey), raw, "reading an invalid record never rewrites it");
  }

  const oversizedDraft = "x".repeat(200_001);
  const oversizedDraftRecord = JSON.stringify({version: 1, taskId: firstId, draft: oversizedDraft, updatedAt: 1});
  values.set(legacyKey, oversizedDraftRecord);
  assert.equal(draftStorage.readTaskDraft(firstId).kind, "missing", "an oversized draft cannot hydrate the selected task");
  assert.equal(values.get(legacyKey), oversizedDraftRecord, "reading an oversized draft never rewrites it");
  assert.equal((await draftStorage.writeTaskDraft(firstId, oversizedDraft, null)).kind, "session", "an oversized live draft remains available only in the current tab");
  assert.deepEqual([...values], [[legacyKey, oversizedDraftRecord]], "an oversized live draft does not replace the prior browser record or create a current one");

  const oversizedRecord = "x".repeat(1_201_001);
  values.set(legacyKey, oversizedRecord);
  assert.equal(draftStorage.readTaskDraft(firstId).kind, "missing", "an oversized serialized record cannot hydrate the selected task");
  assert.equal(values.get(legacyKey), oversizedRecord, "reading an oversized serialized record never rewrites it");

  values.set(firstKey, "not-json");
  assert.equal((await draftStorage.writeTaskDraft(firstId, "deliberate replacement", null)).kind, "saved", "an explicit user edit can replace an invalid current record");
  assert.equal(draftStorage.readTaskDraft(firstId).draft, "deliberate replacement", "the replacement round-trips through storage");
  assert.equal(values.get(legacyKey), oversizedRecord, "an explicit edit never replaces the invalid record at the legacy key");
});

test("draft storage reports session-only persistence when browser storage is unavailable", async t => {
  const blockedStorage = {
    getItem() { throw new Error("blocked read"); },
    setItem() { throw new Error("blocked write"); },
  };
  installDraftStorage(t, blockedStorage);
  const read = draftStorage.readTaskDraft("task-a");
  assert.equal(read.kind, "missing", "a blocked read leaves the caller's live workspace available");
  assert.equal(read.storage.kind, "session", "a blocked read reports session-only persistence");
  assert.equal((await draftStorage.writeTaskDraft("task-a", "still in memory", null)).kind, "session", "a blocked write never claims durable persistence");
});

test("simultaneous edits from a legacy draft retain both versions and isolate another task", async t => {
  const taskId = "legacy/with unsafe chars";
  const oldDraft = "function echo(x) { return x; }";
  const draftKey = `cattasks:task-draft:v1:${encodeURIComponent(taskId)}`;
  const currentKey = `cattasks:task-draft:v2:${encodeURIComponent(taskId)}`;
  const raw = JSON.stringify({version: 1, taskId, draft: oldDraft, updatedAt: 1});
  const values = new Map([[draftKey, raw]]);
  let releaseLocks;
  const waiting = new Promise(resolve => { releaseLocks = resolve; });
  installDraftStorage(t, {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  }, waiting);

  const firstBase = draftStorage.readTaskDraft(taskId);
  const secondBase = draftStorage.readTaskDraft(taskId);
  assert.equal(firstBase.kind, "found");
  assert.equal(firstBase.draft, oldDraft);
  assert.equal(secondBase.version?.draft, oldDraft);
  assert.equal(secondBase.version?.id, firstBase.version?.id, "two readers agree on the unchanged legacy version");
  assert.deepEqual([...values], [[draftKey, raw]], "legacy hydration is read-only and creates no current envelope");

  const firstText = "// tab A\n" + oldDraft;
  const secondText = "// tab B\n" + oldDraft;
  const separateText = "// separate task\n" + oldDraft;
  const competing = Promise.all([
    draftStorage.writeTaskDraft(taskId, firstText, firstBase.version),
    draftStorage.writeTaskDraft(taskId, secondText, secondBase.version),
    draftStorage.writeTaskDraft("separate", separateText, null),
  ]);
  const beforeRelease = [...values];
  releaseLocks();
  assert.deepEqual(beforeRelease, [[draftKey, raw]], "competing requests do not write before the origin's exclusive storage lock is granted");
  const [first, second, separate] = await competing;
  assert.deepEqual([first.kind, second.kind, separate.kind], ["saved", "saved", "saved"]);
  assert.equal(first.version?.draft, firstText);
  assert.equal(second.version?.draft, secondText);
  assert.notEqual(first.version?.id, second.version?.id);
  assert.equal(values.get(draftKey), raw, "both current writes preserve the original legacy record byte for byte");
  assert.equal(JSON.parse(values.get(currentKey)).version, 2, "the same-task current edits persist at the independent v2 key");
  assert.deepEqual(draftStorage.readTaskDraft(taskId).versions?.map(version => version.draft).sort(), [firstText, secondText].sort(),
    "an independent read after competing writes can recover both exact versions");
  assert.equal(draftStorage.readTaskDraft("separate").draft, separateText, "another task's concurrent write is independently durable");

  const newerFirst = "// tab A2\n" + oldDraft;
  const next = await draftStorage.writeTaskDraft(taskId, newerFirst, first.version);
  assert.equal(next.kind, "saved");
  assert.deepEqual(draftStorage.readTaskDraft(taskId).versions?.map(version => version.draft).sort(), [newerFirst, secondText].sort(),
    "a follow-up edit supersedes its own version and preserves the concurrent foreign version");
});

test("late legacy saves remain discoverable alongside the latest current edit", async t => {
  const taskId = "mixed-version draft";
  const legacyKey = `cattasks:task-draft:v1:${encodeURIComponent(taskId)}`;
  const legacyRecord = draft => JSON.stringify({version: 1, taskId, draft, updatedAt: 1});
  const values = new Map([[legacyKey, legacyRecord("legacy before migration")]]);
  let denyLegacyReads = false;
  installDraftStorage(t, {
    getItem(key) {
      if (denyLegacyReads && key === legacyKey) throw new DOMException("legacy access denied", "SecurityError");
      return values.get(key) ?? null;
    },
    setItem: (key, value) => values.set(key, value),
  });

  const base = draftStorage.readTaskDraft(taskId);
  assert.equal(base.draft, "legacy before migration");
  const first = await draftStorage.writeTaskDraft(taskId, "current first edit", base.version);
  assert.equal(first.kind, "saved");
  assert.deepEqual(draftStorage.readTaskDraft(taskId).versions?.map(version => version.draft), ["current first edit"],
    "the unchanged migrated baseline does not use a recovery slot");

  const lateLegacy = "latest legacy text";
  for (const legacyText of ["first late legacy text", lateLegacy]) {
    values.set(legacyKey, legacyRecord(legacyText));
    assert.deepEqual(draftStorage.readTaskDraft(taskId).versions?.map(version => version.draft).sort(),
      ["current first edit", legacyText].sort(), "each changed legacy value appears even when the timestamp stays the same");
  }

  const currentText = "current follow-up edit";
  assert.equal((await draftStorage.writeTaskDraft(taskId, currentText, first.version)).kind, "saved");
  assert.equal(values.get(legacyKey), legacyRecord(lateLegacy), "a repeated current edit does not rewrite the late legacy save");
  assert.deepEqual(draftStorage.readTaskDraft(taskId).versions?.map(version => version.draft).sort(),
    [currentText, lateLegacy].sort(), "only the latest current edit and latest legacy text occupy recovery slots");

  denyLegacyReads = true;
  assert.equal(draftStorage.readTaskDraft(taskId).draft, currentText, "a denied legacy read leaves valid current text available");
  denyLegacyReads = false;
  assert.deepEqual(draftStorage.readTaskDraft(taskId).versions?.map(version => version.draft).sort(), [currentText, lateLegacy].sort(),
    "the latest legacy text is recoverable once reads return");
  values.set(legacyKey, "not-json");
  assert.deepEqual(draftStorage.readTaskDraft(taskId).versions?.map(version => version.draft), [currentText],
    "malformed legacy data cannot hide the valid current draft or create a recovery slot");
  assert.equal(values.get(legacyKey), "not-json", "the malformed legacy record remains untouched");
});

test("a failed write can be retried without replacing intervening foreign work", async t => {
  const values = new Map();
  let failWrites = false;
  installDraftStorage(t, {
    getItem: key => values.get(key) ?? null,
    setItem(key, value) {
      if (failWrites) throw new DOMException("storage quota", "QuotaExceededError");
      values.set(key, value);
    },
  });
  const baseline = await draftStorage.writeTaskDraft("task-a", "common baseline", null);
  assert.equal(baseline.kind, "saved");
  assert.equal(baseline.version?.draft, "common baseline");
  failWrites = true;
  const failed = await draftStorage.writeTaskDraft("task-a", "retry exact text", baseline.version);
  assert.equal(failed.kind, "session");
  assert.equal(draftStorage.readTaskDraft("task-a").draft, "common baseline", "an unsuccessful write leaves durable data intact");
  failWrites = false;
  const foreign = await draftStorage.writeTaskDraft("task-a", "foreign durable text", baseline.version);
  assert.equal(foreign.kind, "saved");
  const retried = await draftStorage.writeTaskDraft("task-a", "retry exact text", baseline.version);
  assert.equal(retried.kind, "saved");
  assert.deepEqual(draftStorage.readTaskDraft("task-a").versions?.map(version => version.draft).sort(),
    ["foreign durable text", "retry exact text"]);
});

test("retry preserves a newer foreign draft even when it returns to the original text", async t => {
  const values = new Map();
  let failWrites = false;
  const taskId = "task-a";
  const original = "common baseline";
  const pending = "retry exact text";
  const intervening = "temporary foreign draft";
  installDraftStorage(t, {
    getItem: key => values.get(key) ?? null,
    setItem(key, value) {
      if (failWrites) throw new DOMException("storage quota", "QuotaExceededError");
      values.set(key, value);
    },
  });

  assert.equal((await draftStorage.writeTaskDraft(taskId, original, null)).kind, "saved");
  const tabA = draftStorage.readTaskDraft(taskId);
  const tabB = draftStorage.readTaskDraft(taskId);
  assert.equal(tabA.draft, original);
  assert.equal(tabB.draft, original);

  failWrites = true;
  assert.equal((await draftStorage.writeTaskDraft(taskId, pending, tabA.version)).kind, "session");
  assert.equal(draftStorage.readTaskDraft(taskId).draft, original, "failed persistence leaves the original available");
  failWrites = false;

  const firstForeignSave = await draftStorage.writeTaskDraft(taskId, intervening, tabB.version);
  assert.equal(firstForeignSave.kind, "saved");
  assert.equal(draftStorage.readTaskDraft(taskId).draft, intervening);
  const secondForeignSave = await draftStorage.writeTaskDraft(taskId, original, firstForeignSave.version);
  assert.equal(secondForeignSave.kind, "saved");
  assert.deepEqual(draftStorage.readTaskDraft(taskId).versions?.map(version => version.draft), [original]);

  assert.equal((await draftStorage.writeTaskDraft(taskId, pending, tabA.version)).kind, "saved");
  assert.deepEqual(draftStorage.readTaskDraft(taskId).versions?.map(version => version.draft).sort(),
    [original, pending].sort(), "an independent read still recovers both exact copies after the stale retry");
});
