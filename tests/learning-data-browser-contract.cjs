const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const test = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {selectTaskFromCatalogue} = require("./helpers/catalogue-selection.cjs");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43852";
const origin = new URL(baseUrl).origin;
const databaseName = "cattasks.custom-tasks";
const storeName = "documents";
const lastTaskKey = "learning:last-task";
const editorLabel = "User JavaScript code";
const wait = {timeout: 10_000};

function task(id, title, fields = {}) {
  const code = `function echo(value) { return value; }\n// ${title}`;
  return {id, title, description: `Practice ${title}.`, entryPoint: "echo", starterCode: code,
    solution: code, tests: [{args: [title], expected: title}], ...fields};
}

const first = task("race", "Learning A");
const second = task("digitize", "Learning B");
const custom = task("practice-learning-custom", "Learning C with a long title and an independent starter");
const payload = (entries = [], tasks = []) => ({customTasks: {version: 1, tasks}, entries});
const taskKey = definition => `learning:task:${definition.id}`;
const draftKey = definition => `cattasks:task-draft:v2:${definition.id}`;
const button = (page, name) => page.getByRole("button", {name, exact: true});
const results = page => page.getByRole("tabpanel", {name: "Tests", exact: true});

function checksum(value) {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function encode(value) {
  return JSON.stringify({format: "cattasks-learning", version: 1, checksum: checksum(value), payload: value});
}

async function browserFixture(t) {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const contexts = [];
  const diagnostics = {console: [], page: [], requests: [], responses: []};
  t.after(async () => {
    try {
      for (const context of contexts) await context.close();
    } finally {
      await browser.close();
    }
    assert.deepEqual(diagnostics, {console: [], page: [], requests: [], responses: []});
  });

  async function context(catalogue = {tasks: [first, second]}) {
    const next = await browser.newContext({acceptDownloads: true, reducedMotion: "reduce", viewport: {width: 1440, height: 900}});
    contexts.push(next);
    next.on("page", page => {
      page.on("console", message => {
        if (message.type() === "error") diagnostics.console.push(message.text());
      });
      page.on("pageerror", error => diagnostics.page.push(error.message));
    });
    next.on("requestfailed", request => diagnostics.requests.push([request.method(), request.url(), request.failure()?.errorText]));
    next.on("response", response => {
      if (response.status() >= 400) diagnostics.responses.push([response.request().method(), response.url(), response.status()]);
    });
    await next.route(new URL("/task-catalog.v1.json", baseUrl).href, async route => {
      assert.equal(route.request().method(), "GET");
      await route.fulfill({contentType: "application/json", body: JSON.stringify({version: 1, tasks: catalogue.tasks})});
    });
    await next.addInitScript(installFixture, {origin, databaseName, storeName});
    return next;
  }
  return context;
}

// Only intercept the relevant browser storage calls and the real runner's terminal events.
function installFixture({origin, databaseName, storeName}) {
  if (location.origin !== origin || window.top !== window) return;
  const faults = window.learningFixture = {
    launches: 0, heldTerminals: [], holdTerminal: false, replay: 0,
    put: null, putHits: 0, get: window.learningStartupFault ?? null, getHits: 0, heldRead: null, completedHeldReads: 0,
    localRead: null, localWrite: null, localHits: 0, oversizedReads: 0,
  };
  const frameObserver = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof HTMLIFrameElement && node.sandbox.contains("allow-scripts")) faults.launches += 1;
      }
    }
  });
  frameObserver.observe(document, {subtree: true, childList: true});
  window.addEventListener("message", event => {
    if (!event.source || !event.data?.requestId || !event.data?.status) return;
    if (faults.holdTerminal) {
      faults.holdTerminal = false;
      faults.heldTerminals.push({data: event.data, source: event.source, origin: event.origin});
      event.stopImmediatePropagation();
    }
  }, true);

  const nativePut = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, key) {
    const fault = faults.put;
    if (this.name !== storeName || this.transaction.db.name !== databaseName || fault?.key !== key) {
      return nativePut.call(this, value, key);
    }
    faults.putHits += 1;
    if (fault.once) faults.put = null;
    if (fault.mode === "quota") throw new DOMException("Fixture denied write", "QuotaExceededError");
    const request = nativePut.call(this, value, key);
    if (fault.mode === "abort") request.addEventListener("success", () => this.transaction.abort(), {once: true});
    return request;
  };

  const nativeGet = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (key) {
    const fault = faults.get;
    if (this.name !== storeName || this.transaction.db.name !== databaseName || fault?.key !== key) {
      return nativeGet.call(this, key);
    }
    faults.getHits += 1;
    if (fault.once) faults.get = null;
    if (fault.mode === "deny") throw new DOMException("Fixture denied read", "SecurityError");
    const request = nativeGet.call(this, key);
    if (fault.mode === "hold") request.addEventListener("success", event => {
      event.stopImmediatePropagation();
      let releaseRequested = false;
      faults.heldRead = () => { releaseRequested = true; };
      this.transaction.addEventListener("complete", () => { faults.completedHeldReads += 1; }, {once: true});
      // Keep only this transaction active. Deliver the original read result inside an active request callback.
      const keepReadActive = () => {
        const keepalive = nativeGet.call(this, key);
        keepalive.onsuccess = () => {
          if (releaseRequested) {
            faults.heldRead = null;
            request.dispatchEvent(new Event("success"));
          } else {
            keepReadActive();
          }
        };
      };
      keepReadActive();
    }, {capture: true, once: true});
    return request;
  };

  const {getItem, setItem} = Storage.prototype;
  Storage.prototype.getItem = function (key) {
    if (this === localStorage && key === faults.localRead) {
      faults.localHits += 1;
      throw new DOMException("Fixture denied draft read", "SecurityError");
    }
    return getItem.call(this, key);
  };
  Storage.prototype.setItem = function (key, value) {
    if (this === localStorage && key === faults.localWrite) {
      faults.localHits += 1;
      throw new DOMException("Fixture denied draft write", "QuotaExceededError");
    }
    return setItem.call(this, key, value);
  };

  const readFile = File.prototype.text;
  File.prototype.text = function () {
    if (this.name === "over-limit.learning.json" && this.size === 16_777_217) faults.oversizedReads += 1;
    return readFile.call(this);
  };
}

async function setFault(page, name, value) {
  await page.evaluate(({name, value}) => { window.learningFixture[name] = value; }, {name, value});
}

async function startupReadFault(page, key, mode) {
  await page.addInitScript(({key, mode, origin}) => {
    if (location.origin !== origin || window.top !== window) return;
    const fault = {key, mode, once: mode === "hold"};
    window.learningStartupFault = fault;
    if (window.learningFixture) window.learningFixture.get = fault;
  }, {key, mode, origin});
}

async function waitForHeldRead(page) {
  await page.waitForFunction(() => Boolean(window.learningFixture.heldRead), undefined, wait);
  assert.equal(await countObserved(page, "completedHeldReads"), 0, "the targeted transaction stays pending until the fixture releases its real read");
}

async function releaseHeldRead(page) {
  await page.evaluate(() => window.learningFixture.heldRead());
  await page.waitForFunction(() => window.learningFixture.completedHeldReads === 1, undefined, wait);
}

async function countObserved(page, name) {
  const count = await page.evaluate(name => window.learningFixture[name], name);
  assert.ok(Number.isSafeInteger(count), `${name} is observed`);
  return count;
}

async function goto(page) {
  assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200);
}

async function editorHas(page, code) {
  await page.getByLabel(editorLabel, {exact: true}).waitFor({state: "visible", ...wait});
  await page.waitForFunction(({code, editorLabel}) => {
    const input = document.querySelector(`textarea[aria-label="${editorLabel}"]`);
    const editor = window.monaco?.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
    return editor?.getModel()?.getValue() === code;
  }, {code, editorLabel}, wait);
}

async function edit(page, from, to) {
  await editorHas(page, from);
  assert.equal(await page.getByLabel(editorLabel, {exact: true}).evaluate((input, {from, to}) => {
    const editor = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
    const model = editor?.getModel();
    if (model?.getValue() !== from || editor.getOption(window.monaco.editor.EditorOption.readOnly)) return null;
    model.setValue(to);
    return model.getValue();
  }, {from, to}), to, "the visible editable Monaco model accepts the exact text");
}

async function catalogue(page) {
  await button(page, "All tasks").click(wait);
  await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor(wait);
  // The selection helper searches by title, and the mounted catalogue retains that search.
  await page.getByRole("searchbox", {name: "Search tasks", exact: true}).fill("", wait);
}

async function back(page) {
  await button(page, "Back to task").click(wait);
}

async function rowStatus(page, definition, expected) {
  const row = page.getByRole("listitem").filter({has: button(page, `Open ${definition.title}`)});
  await row.waitFor(wait);
  assert.equal(await row.count(), 1, "the expected task is present exactly once before checking status");
  await row.getByText(expected, {exact: true}).waitFor(wait);
}

async function preview(page, value, name = "practice.learning.json") {
  const contents = typeof value === "string" ? value : encode(value);
  await page.getByLabel("Preview learning backup", {exact: true}).setInputFiles({
    name, mimeType: "application/json", buffer: Buffer.from(contents),
  }, wait);
}

function previewHeading(page) {
  return page.getByRole("heading", {name: "Learning backup preview", exact: true});
}

async function restore(page, value) {
  await preview(page, value);
  await previewHeading(page).waitFor(wait);
  await button(page, "Restore learning backup").click(wait);
  await page.getByText(/^Learning backup restored\.?$/).waitFor(wait);
}

function exportHeading(page) {
  return page.getByRole("heading", {name: "Learning backup export preview", exact: true});
}

async function exportPreview(page) {
  let automaticDownloads = 0;
  const onDownload = () => { automaticDownloads += 1; };
  page.on("download", onDownload);
  try {
    await button(page, "Export learning backup").click(wait);
    await exportHeading(page).waitFor(wait);
    assert.equal(automaticDownloads, 0, "opening the export preview does not start a download");
    await button(page, "Download learning backup").waitFor(wait);
  } finally {
    page.off("download", onDownload);
  }
}

async function downloadFromPreview(page) {
  const pending = page.waitForEvent("download", wait);
  await button(page, "Download learning backup").click(wait);
  const download = await pending;
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const backup = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.equal(backup.format, "cattasks-learning");
  assert.equal(backup.version, 1);
  assert.equal(backup.checksum, checksum(backup.payload), "the downloaded content matches the independent UTF-8 checksum");
  return backup.payload;
}

async function exported(page) {
  await exportPreview(page);
  return downloadFromPreview(page);
}

async function openDocument(page, key, value, write) {
  return page.evaluate(({databaseName, storeName, key, value, write}) => new Promise((resolve, reject) => {
    const open = indexedDB.open(databaseName, 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction(storeName, write ? "readwrite" : "readonly");
      let output;
      transaction.oncomplete = () => { database.close(); resolve(output); };
      transaction.onabort = () => { database.close(); reject(transaction.error); };
      const store = transaction.objectStore(storeName);
      const request = write ? store.put(value, key) : store.get(key);
      request.onsuccess = () => { output = request.result; };
    };
  }), {databaseName, storeName, key, value, write});
}

async function readDocument(page, key) {
  const value = await openDocument(page, key, null, false);
  return typeof value === "string" && value.startsWith("{") ? JSON.parse(value) : value;
}

async function waitForObservedState(observe, message) {
  let timeout;
  const expired = new Promise(resolve => {
    timeout = setTimeout(() => resolve(null), wait.timeout);
  });
  try {
    let observed;
    do {
      observed = await Promise.race([expired, observe()]);
      if (observed === false) await delay(50);
    } while (observed === false);
    assert.equal(observed, true, message);
  } finally {
    clearTimeout(timeout);
  }
}

async function committedPass(page, definition, code, minimumTime = 0) {
  const key = taskKey(definition);
  const expectedCodeDigest = checksum(code);
  await waitForObservedState(async () => {
    const progress = (await readDocument(page, key))?.progress;
    return progress?.completion?.code === expectedCodeDigest &&
      !progress.pending &&
      progress.lastPracticeAt >= minimumTime;
  }, `the committed pass for ${definition.id} matches the exact code without a pending attempt at or after ${minimumTime}`);
}

async function pass(page, definition, code = definition.starterCode) {
  const before = Date.now();
  await button(page, "Test solution").click(wait);
  await results(page).getByText("All tests passed: 1/1", {exact: true}).waitFor(wait);
  await committedPass(page, definition, code, before);
  const {progress} = await readDocument(page, taskKey(definition));
  assert.ok(Number.isInteger(progress.lastPracticeAt));
  assert.ok(progress.lastPracticeAt >= before && progress.lastPracticeAt <= Date.now(), "the accepted attempt stores its start time");
  return progress;
}

async function nativeStorage(page) {
  return page.evaluate(() => Object.fromEntries(Object.keys(localStorage).sort()
    .filter(key => key.startsWith("cattasks:task-draft:") || key.startsWith("cattasks:saved-solution:"))
    .map(key => [key, localStorage.getItem(key)])));
}

async function openInertPage(context, path) {
  const url = new URL(path, baseUrl).href;
  const page = await context.newPage();
  await page.route(url, route => route.fulfill({contentType: "text/html", body: "<!doctype html><title>Learning fixture</title>"}));
  assert.equal((await page.goto(url))?.status(), 200);
  return page;
}

async function select(page, definition) {
  await selectTaskFromCatalogue(page, definition.title);
}

async function cold(context, statuses) {
  const page = await context.newPage();
  await goto(page);
  await page.getByRole("heading", {name: first.title, level: 1, exact: true}).waitFor(wait);
  await catalogue(page);
  for (const [definition, status] of statuses) await rowStatus(page, definition, status);
  return page;
}

async function testHeld(page, definition, withPriorPass = true) {
  await setFault(page, "holdTerminal", true);
  const prior = await page.evaluate(() => window.learningFixture.heldTerminals.length);
  await button(page, "Test solution").click(wait);
  await page.waitForFunction(prior => window.learningFixture.heldTerminals.length === prior + 1, prior, wait);
  const terminal = await page.evaluate(prior => window.learningFixture.heldTerminals[prior].data, prior);
  assert.equal(terminal.status, "completed", "the genuine Test completed inside the fixture runner");
  assert.equal(terminal.passedCount, 1);
  if (withPriorPass) {
    const {progress} = await readDocument(page, taskKey(definition));
    assert.ok(progress.pending?.id, "a prior pass is suspended before the worker terminal event");
    assert.ok(progress.pending.suspended?.code, "the pending attempt identifies the durable pass it can release");
  }
  return prior;
}

async function deliver(page, index, gradeFailure = null) {
  const received = await page.evaluate(({index, gradeFailure}) => {
    const fixture = window.learningFixture;
    const held = fixture.heldTerminals[index];
    if (!held) return null;
    const emit = data => window.dispatchEvent(new MessageEvent("message", {data, source: held.source, origin: held.origin}));
    if (gradeFailure) {
      const {actualText, ...fixtureDetail} = gradeFailure;
      // The runner accepts a graded failure followed by its bounded result preview.
      emit({...held.data, type: "test-failure-graded", status: "test-failed", message: "Test 1 failed.", passedCount: 0,
        failure: {...fixtureDetail, actualText: "Preview unavailable"}});
      emit({type: "test-failure-preview", nonce: held.data.nonce, requestId: held.data.requestId, actualText});
    } else {
      emit(held.data);
    }
    fixture.replay += 1;
    return {status: gradeFailure ? "test-failed" : held.data.status, replay: fixture.replay};
  }, {index, gradeFailure});
  assert.equal(received?.status, gradeFailure ? "test-failed" : "completed", "the terminal replay is reached");
  assert.ok(received.replay >= 1);
}

async function deliverFailedTest(page, index, definition) {
  const fixture = definition.tests[0];
  const actual = "Incorrect result from the held test fixture";
  await deliver(page, index, {
    testNumber: 1, inputText: JSON.stringify(fixture.args), expectedText: JSON.stringify(fixture.expected), actualText: JSON.stringify(actual),
  });
  await results(page).getByText("Test 1 failed.", {exact: true}).waitFor(wait);
}

async function learningProgress(page, definition, message = "Progress kept in this tab.") {
  const progress = page.getByRole("status", {name: "Learning progress", exact: true});
  const expected = `${definition.title} ${message}`;
  await progress.filter({hasText: expected}).waitFor(wait);
  assert.equal((await progress.innerText()).replace(/\s+/g, " ").trim(), expected, "the learning progress status names the originating task and the reason");
}

async function retryProgress(page, definition, message) {
  await learningProgress(page, definition, message);
  const retry = button(page, "Retry progress");
  await retry.click(wait);
}

async function localDraft(page, definition, code) {
  await page.waitForFunction(({key, code}) => JSON.parse(localStorage.getItem(key))?.draft === code,
    {key: draftKey(definition), code}, wait);
}

test("learning progress is cold before opening, while Continue is explicit and a denied selection is session-only", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const source = await context.newPage();
  await goto(source);
  await editorHas(source, first.starterCode);
  await select(source, second);
  await pass(source, second);
  assert.equal(await readDocument(source, lastTaskKey), second.id);
  const launches = await countObserved(source, "launches");
  assert.ok(launches > 0, "the launch monitor observed the accepted Test");
  await catalogue(source);
  await preview(source, payload([{taskId: first.id, drafts: [], savedSolution: ""}]));
  await previewHeading(source).waitFor(wait);
  await button(source, "Cancel").click(wait);
  assert.equal(await readDocument(source, lastTaskKey), second.id, "browsing and preview leave the explicit pointer intact");
  await source.close();

  const restarted = await cold(context, [[first, "Not started"], [second, "Completed"]]);
  await back(restarted);
  await editorHas(restarted, first.starterCode);
  const continueSecond = button(restarted, `Continue: ${second.title}`);
  await continueSecond.waitFor(wait);
  const beforeContinue = await countObserved(restarted, "launches");
  await continueSecond.press("Enter");
  await editorHas(restarted, second.starterCode);
  assert.equal(await countObserved(restarted, "launches"), beforeContinue, "Continue hydrates without starting Run or Test");
  assert.equal(await continueSecond.count(), 0, "the current task has no redundant Continue action");

  await setFault(restarted, "put", {key: lastTaskKey, mode: "quota", once: true});
  await select(restarted, first);
  await restarted.getByText("Last task kept in this tab.", {exact: true}).waitFor(wait);
  assert.ok(await countObserved(restarted, "putHits") >= 1);
  assert.equal(await readDocument(restarted, lastTaskKey), second.id);
  await restarted.close();
  const afterDenied = await cold(context, [[first, "Not started"], [second, "Completed"]]);
  await back(afterDenied);
  await button(afterDenied, `Continue: ${second.title}`).waitFor(wait);

  await openDocument(afterDenied, lastTaskKey, "missing-learning-task", true);
  const unknown = await cold(context, [[first, "Not started"], [second, "Completed"]]);
  await back(unknown);
  assert.equal(await unknown.getByRole("button", {name: /^Continue:/}).count(), 0, "an unavailable pointer has no broken action");
});

test("durable retest denial starts zero workers and a denied failed settlement stays In progress across restart", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  await pass(page, first);
  const launchCount = await countObserved(page, "launches");
  assert.ok(launchCount > 0);

  await setFault(page, "put", {key: taskKey(first), mode: "quota", once: true});
  await button(page, "Test solution").click(wait);
  await button(page, "Retry progress").waitFor(wait);
  assert.ok(await countObserved(page, "putHits") >= 1);
  assert.equal(await countObserved(page, "launches"), launchCount, "denial precedes every attempt to launch the retest");
  await committedPass(page, first, first.starterCode);
  await setFault(page, "holdTerminal", true);
  await retryProgress(page, first, "The previous pass could not be suspended. Retry before testing again.");
  await page.waitForFunction(() => window.learningFixture.heldTerminals.length === 1, undefined, wait);
  assert.equal(await countObserved(page, "launches"), launchCount + 1, "user retry launches after the fence write can commit");
  assert.ok((await readDocument(page, taskKey(first))).progress.pending?.id);
  await deliver(page, 0);
  await committedPass(page, first, first.starterCode);
  await button(page, "Run Code").click(wait);
  await results(page).getByText("Run completed", {exact: true}).waitFor(wait);
  assert.equal(await countObserved(page, "launches"), launchCount + 2, "Run remains usable");
  await committedPass(page, first, first.starterCode);

  const index = await testHeld(page, first);
  await setFault(page, "put", {key: taskKey(first), mode: "quota", once: true});
  // A controlled runner result permits the same draft and Test contract to return a failure on the second attempt.
  await deliverFailedTest(page, index, first);
  await learningProgress(page, first);
  const pending = await readDocument(page, taskKey(first));
  assert.ok(pending.progress.pending?.id);
  assert.equal(pending.progress.pending.suspended.code, checksum(first.starterCode), "the suspension retains the hash of the exact prior passing code");
  const restarted = await cold(context, [[first, "In progress"], [second, "Not started"]]);
  await restarted.close();
  await retryProgress(page, first);
  await button(page, "Retry progress").waitFor({state: "hidden", ...wait});
  const settled = await readDocument(page, taskKey(first));
  assert.equal(settled.progress.pending, undefined);
  assert.equal(settled.progress.completion, undefined);
  await cold(context, [[first, "In progress"], [second, "Not started"]]);
});

test("Run and task switch release only the retest's prior pass, including denied release with guarded retry", {timeout: 120_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  await pass(page, first);

  const beforeRun = await testHeld(page, first);
  const runStart = Date.now();
  await button(page, "Run Code").click(wait);
  await results(page).getByText("Run completed", {exact: true}).waitFor(wait);
  await committedPass(page, first, first.starterCode, runStart);
  const runPractice = (await readDocument(page, taskKey(first))).progress.lastPracticeAt;
  assert.ok(runPractice >= runStart, "the new Run start is the recorded practice time");
  await deliver(page, beforeRun);
  await results(page).getByText("Run completed", {exact: true}).waitFor(wait);
  assert.match(await results(page).innerText(), /\bActual\b[\s\S]*Learning A/);
  assert.equal((await readDocument(page, taskKey(first))).progress.lastPracticeAt, runPractice);
  const coldAfterRun = await cold(context, [[first, "Completed"], [second, "Not started"]]);
  await coldAfterRun.close();

  for (const deny of [false, true]) {
    const beforeSwitch = await testHeld(page, first);
    if (deny) await setFault(page, "put", {key: taskKey(first), mode: "quota", once: true});
    await select(page, second);
    await editorHas(page, second.starterCode);
    await deliver(page, beforeSwitch);
    await results(page).getByText("Run code or tests to see output.", {exact: true}).waitFor(wait);
    if (deny) {
      await learningProgress(page, first);
      await catalogue(page);
      await rowStatus(page, first, "Completed");
      await back(page);
      const pendingRestart = await cold(context, [[first, "In progress"], [second, "Not started"]]);
      await pendingRestart.close();
      await retryProgress(page, first);
    }
    await committedPass(page, first, first.starterCode);
    const restarted = await cold(context, [[first, "Completed"], [second, "Not started"]]);
    await restarted.close();
    await select(page, first);
  }
});

test("learning retry uses the selected task's Test contract after testing another task with the same code", {timeout: 90_000}, async t => {
  const code = "function echo(value) { return value; }\nfunction taggedEcho(value) { return 'B actual: ' + value; }";
  const a = {...first, starterCode: code, solution: code, tests: [{args: ["A input"], expected: "A input"}]};
  const b = {...second, starterCode: code, solution: code, entryPoint: "taggedEcho",
    tests: [{args: ["B input"], expected: "B expected"}]};
  const newContext = await browserFixture(t);
  const context = await newContext({tasks: [a, b]});
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, code);
  const initialPass = await pass(page, a);
  const initialLaunches = await countObserved(page, "launches");
  assert.equal(initialLaunches, 1, "the runner monitor observed the initial A pass");

  const blockedMessage = "The previous pass could not be suspended. Retry before testing again.";
  await setFault(page, "put", {key: taskKey(a), mode: "quota", once: true});
  await button(page, "Test solution").click(wait);
  await learningProgress(page, a, blockedMessage);
  assert.equal(await countObserved(page, "putHits"), 1);
  assert.equal(await countObserved(page, "launches"), initialLaunches, "the blocked A retest launches nothing");
  assert.deepEqual((await readDocument(page, taskKey(a))).progress, initialPass);

  await select(page, b);
  await editorHas(page, code);
  const bStarted = Date.now();
  await button(page, "Test solution").click(wait);
  await results(page).getByText("Test 1 failed.", {exact: true}).waitFor(wait);
  await results(page).getByText(JSON.stringify(b.tests[0].args), {exact: true}).waitFor(wait);
  await results(page).getByText(JSON.stringify(b.tests[0].expected), {exact: true}).waitFor(wait);
  assert.equal(await countObserved(page, "launches"), initialLaunches + 1, "B ran its own failing fixture");
  await waitForObservedState(async () => {
    const progress = (await readDocument(page, taskKey(b)))?.progress;
    return Number.isInteger(progress?.lastPracticeAt) && progress.lastPracticeAt >= bStarted && !progress.pending;
  }, "B's accepted attempt was committed before retrying A");
  const bAfterTest = (await readDocument(page, taskKey(b))).progress;
  assert.equal(bAfterTest.completion, undefined);
  assert.equal(bAfterTest.pending, undefined);

  await select(page, a);
  await editorHas(page, code);
  await setFault(page, "holdTerminal", true);
  const retryStarted = Date.now();
  await retryProgress(page, a, blockedMessage);
  await page.waitForFunction(() => window.learningFixture.heldTerminals.length === 1, undefined, wait);
  assert.equal(await countObserved(page, "launches"), initialLaunches + 2, "Retry launched a fresh worker for A");
  const terminal = await page.evaluate(() => window.learningFixture.heldTerminals[0].data);
  assert.equal(terminal.status, "completed", "A Retry must grade A's passing fixture instead of B's failing fixture");
  assert.equal(terminal.passedCount, 1);
  assert.equal(terminal.totalTests, 1);
  const fenced = (await readDocument(page, taskKey(a))).progress;
  assert.ok(fenced.pending?.id, "A's prior pass is suspended while the fresh worker result is held");
  assert.equal(fenced.pending.suspended?.code, checksum(code));

  await deliver(page, 0);
  await results(page).getByText("All tests passed: 1/1", {exact: true}).waitFor(wait);
  await committedPass(page, a, code, retryStarted);
  await button(page, "Retry progress").waitFor({state: "hidden", ...wait});
  const aAfterRetry = (await readDocument(page, taskKey(a))).progress;
  assert.ok(aAfterRetry.lastPracticeAt > initialPass.lastPracticeAt, "A's durable pass records the new attempt");
  assert.equal(aAfterRetry.completion.contract, initialPass.completion.contract, "A's new pass retains its original Test contract identity");
  assert.deepEqual((await readDocument(page, taskKey(b))).progress, bAfterTest, "A Retry leaves B's failed practice unchanged");
  await page.close();
  await cold(context, [[a, "Completed"]]);
});

async function savedPanel(page) {
  await page.getByRole("button", {name: /^My solution/}).click(wait);
  await page.getByRole("heading", {name: "Saved solution", exact: true}).waitFor(wait);
}

async function confirmAction(page, action, accept) {
  const dialog = page.waitForEvent("dialog", wait).then(async choice => {
    const feedback = {type: choice.type(), message: choice.message()};
    if (accept) await choice.accept();
    else await choice.dismiss();
    return feedback;
  });
  await action.click(wait);
  const feedback = await dialog;
  assert.equal(feedback.type, "confirm");
  assert.match(feedback.message, /\S/);
}

async function seedDraft(page, definition, head, alternatives) {
  await page.evaluate(({key, id, head, alternatives}) => localStorage.setItem(key, JSON.stringify({
    version: 2, taskId: id, draft: head, updatedAt: 1, alternateDrafts: alternatives,
    draftRevisions: [head, ...alternatives].map((_, index) => `previous-${index}`),
  })), {key: draftKey(definition), id: definition.id, head, alternatives});
}

async function versionsInclude(page, codes) {
  const versions = page.getByText("Draft versions", {exact: true});
  await versions.waitFor(wait);
  if (await versions.evaluate(node => !node.closest("details")?.open)) await versions.click(wait);
  const previews = page.getByRole("region", {name: /^Draft [0-9]+$/}).locator("pre");
  for (const code of codes) {
    const showsCode = previews.and(page.getByText(code, {exact: true}));
    await showsCode.waitFor(wait);
    assert.equal(await showsCode.textContent(), code, "the recovery UI retains the exact known alternate");
  }
}

test("learning backup transfers a tested second branch, tested starter and saved copies across profiles and peer autosave", {timeout: 150_000}, async t => {
  const newContext = await browserFixture(t);
  const original = await newContext();
  const writer = await openInertPage(original, "/__learning-draft-fixture");
  const tested = first.starterCode + '\n// Preserve "escaped" \\ 🐈';
  const alternate = first.starterCode + "\n// Earlier branch";
  const legacy = first.starterCode + "\n// Legacy fallback";
  const saved = first.starterCode + "\n// Independent manual snapshot";
  await seedDraft(writer, first, tested, [alternate]);
  await writer.evaluate(({id, code}) => {
    localStorage.setItem(`cattasks:task-draft:v1:${id}`, JSON.stringify({version: 1, taskId: id, draft: code, updatedAt: 1}));
    localStorage.setItem(`cattasks:saved-solution:v1:${id}`, code.replace("Legacy fallback", "Independent manual snapshot"));
  }, {id: first.id, code: legacy});
  await writer.evaluate(id => localStorage.setItem(`cattasks:saved-solution:v1:${id}`, ""), second.id);
  const source = await original.newPage();
  await goto(source);
  await editorHas(source, tested);
  const firstPass = await pass(source, first, tested);
  await select(source, second);
  const secondPass = await pass(source, second);
  await catalogue(source);
  let cancelledDownloads = 0;
  const onCancelDownload = () => { cancelledDownloads += 1; };
  source.on("download", onCancelDownload);
  await exportPreview(source);
  await source.getByText(/\brace\b/i).first().waitFor(wait);
  await source.getByText(/\bdigitize\b/i).first().waitFor(wait);
  await button(source, "Cancel").click(wait);
  await exportHeading(source).waitFor({state: "hidden", ...wait});
  assert.equal(cancelledDownloads, 0, "Cancel discards the reviewed export without a file");
  source.off("download", onCancelDownload);
  const downloaded = await exported(source);
  const branchRecord = downloaded.entries.find(entry => entry.taskId === first.id);
  const starterRecord = downloaded.entries.find(entry => entry.taskId === second.id);
  assert.deepEqual(branchRecord.drafts.map(draft => draft.code).sort(), [tested, alternate, legacy].sort());
  assert.equal(branchRecord.drafts.find(draft => draft.id === branchRecord.effectiveDraftId)?.code, tested);
  assert.equal(branchRecord.savedSolution, saved);
  assert.equal(branchRecord.progress.lastPracticeAt, firstPass.lastPracticeAt);
  assert.equal(branchRecord.progress.completion.draftId, branchRecord.effectiveDraftId);
  assert.equal(starterRecord.drafts.length, 0);
  assert.equal(starterRecord.savedSolution, "");
  assert.equal(starterRecord.progress.lastPracticeAt, secondPass.lastPracticeAt);
  assert.equal(starterRecord.progress.completion.draftId, undefined);
  assert.notEqual(branchRecord.progress.completion.contract, starterRecord.progress.completion.contract, "the two fixtures have distinct Test contracts");

  const secondInFile = [branchRecord.drafts.find(draft => draft.code === alternate),
    branchRecord.drafts.find(draft => draft.code === tested), branchRecord.drafts.find(draft => draft.code === legacy)];
  const transfer = {...downloaded, entries: [{...branchRecord, drafts: secondInFile}, starterRecord]};
  const destination = await newContext();
  const dest = await destination.newPage();
  await goto(dest);
  await editorHas(dest, first.starterCode);
  const untouched = await nativeStorage(dest);
  await catalogue(dest);
  const beforeRestore = await countObserved(dest, "launches");
  await restore(dest, transfer);
  assert.deepEqual(await nativeStorage(dest), untouched, "additive restore does not write native browser draft/snapshot keys");
  assert.equal(await countObserved(dest, "launches"), beforeRestore, "restore executes no code");
  await back(dest);
  await editorHas(dest, first.starterCode);
  assert.equal(await readDocument(dest, lastTaskKey), second.id);

  const delayed = await destination.newPage();
  await startupReadFault(delayed, taskKey(first), "hold");
  await goto(delayed);
  await waitForHeldRead(delayed);
  const userEditor = delayed.getByLabel(editorLabel, {exact: true});
  assert.equal(await userEditor.count() ? await userEditor.isEditable() : false, false, "the initial editor stays non-editable until the recovery read is released");
  assert.equal(await countObserved(delayed, "getHits"), 1);
  await releaseHeldRead(delayed);
  await editorHas(delayed, tested);
  await catalogue(delayed);
  await rowStatus(delayed, first, "Completed");
  await rowStatus(delayed, second, "Completed");
  await back(delayed);

  const peer = await destination.newPage();
  await goto(peer);
  await editorHas(peer, tested);
  const peerCode = tested + "\n// Peer autosave";
  await edit(peer, tested, peerCode);
  await localDraft(peer, first, peerCode);
  await editorHas(delayed, tested);
  await versionsInclude(delayed, [alternate, legacy, peerCode]);
  const changed = tested + "\n// New personal snapshot via Save";
  await edit(delayed, tested, changed);
  await delayed.waitForFunction(({key, code}) => JSON.parse(localStorage.getItem(key))?.alternateDrafts?.includes(code),
    {key: draftKey(first), code: changed}, wait);
  const draftsBeforeSave = await nativeStorage(delayed);
  const nativeDrafts = JSON.parse(draftsBeforeSave[draftKey(first)]);
  assert.deepEqual([nativeDrafts.draft, ...nativeDrafts.alternateDrafts], [peerCode, changed],
    "the peer retains slot zero and the current tab saves in a separate slot");
  await confirmAction(delayed, button(delayed, "Save"), false);
  await savedPanel(delayed);
  const savedCopy = delayed.getByLabel("Saved solution code", {exact: true});
  await savedCopy.waitFor({state: "visible", ...wait});
  assert.equal(await savedCopy.textContent(), saved, "cancelling Save leaves the exact imported copy visible");
  assert.deepEqual(await nativeStorage(delayed), draftsBeforeSave, "cancelling Save keeps the imported copy and both native slots");
  await catalogue(delayed);
  assert.equal((await exported(delayed)).entries.find(entry => entry.taskId === first.id).savedSolution, saved);
  await back(delayed);
  await confirmAction(delayed, button(delayed, "Save"), true);
  await delayed.getByText("Solution saved.", {exact: true}).waitFor(wait);
  assert.deepEqual(await nativeStorage(delayed), {...draftsBeforeSave, [`cattasks:saved-solution:v1:${first.id}`]: changed},
    "confirming Save changes only the manual copy");

  assert.equal((await delayed.reload({waitUntil: "domcontentloaded"}))?.status(), 200);
  await waitForHeldRead(delayed);
  await releaseHeldRead(delayed);
  await editorHas(delayed, changed);
  assert.equal((await peer.reload({waitUntil: "domcontentloaded"}))?.status(), 200);
  await editorHas(peer, peerCode);
  await savedPanel(delayed);
  await savedCopy.waitFor({state: "visible", ...wait});
  assert.equal(await savedCopy.textContent(), changed, "reopening My solution shows the exact replacement copy");
  await catalogue(delayed);
  const current = await exported(delayed);
  const reconciled = current.entries.find(entry => entry.taskId === first.id);
  assert.equal(reconciled.savedSolution, changed);
  assert.deepEqual(reconciled.drafts.map(draft => draft.code).sort(), [tested, alternate, legacy, peerCode, changed].sort(),
    "re-export after reload retains the exact imported and native branches");
  assert.equal(reconciled.drafts.find(draft => draft.id === reconciled.effectiveDraftId)?.code, changed);
  assert.equal(current.entries.find(entry => entry.taskId === second.id).savedSolution, "");
  await back(delayed);

  const reopened = await destination.newPage();
  await goto(reopened);
  await editorHas(reopened, peerCode);
  await confirmAction(reopened, button(reopened, "Restore"), true);
  await editorHas(reopened, first.starterCode);
  await savedPanel(reopened);
  await confirmAction(reopened, button(reopened, "Restore to editor"), true);
  await editorHas(reopened, changed);
  await select(reopened, second);
  await savedPanel(reopened);
  const emptyCopy = reopened.getByLabel("Saved solution code", {exact: true});
  await emptyCopy.waitFor(wait);
  assert.equal(await emptyCopy.textContent(), "");
  assert.equal(await button(reopened, "Restore to editor").isEnabled(), true, "an imported empty string is an existing manual copy");

  const incompatible = await newContext();
  const incompatiblePage = await incompatible.newPage();
  await goto(incompatiblePage);
  await catalogue(incompatiblePage);
  await restore(incompatiblePage, {...transfer, entries: [
    {...transfer.entries[0], progress: {...branchRecord.progress, completion: {...branchRecord.progress.completion, contract: secondPass.completion.contract}}},
    {...starterRecord, progress: {lastPracticeAt: starterRecord.progress.lastPracticeAt}},
  ]});
  await cold(incompatible, [[first, "In progress"], [second, "In progress"]]);
});

test("failed cold recovery permits fallback editing and a late retry exposes recovery without exchanging live code", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const source = await context.newPage();
  await goto(source);
  await editorHas(source, first.starterCode);
  const restored = first.starterCode + "\n// Imported effective draft";
  const older = first.starterCode + "\n// Older imported branch";
  await catalogue(source);
  await restore(source, payload([{taskId: first.id, drafts: [{id: "older", code: older}, {id: "current", code: restored}], effectiveDraftId: "current"}]));

  const page = await context.newPage();
  await startupReadFault(page, taskKey(first), "deny");
  await goto(page);
  await page.getByText("Learning data could not be read.", {exact: true}).waitFor(wait);
  assert.ok(await countObserved(page, "getHits") >= 1);
  await editorHas(page, first.starterCode);
  await setFault(page, "get", null);
  const live = first.starterCode + "\n// Live edit during failed first read";
  await setFault(page, "localWrite", draftKey(first));
  await edit(page, first.starterCode, live);
  const retryDraft = button(page, "Retry draft autosave");
  await retryDraft.waitFor(wait);
  assert.ok(await countObserved(page, "localHits") >= 1);
  const retryRead = button(page, "Retry learning data");
  await retryRead.evaluate((target, key) => {
    target.addEventListener("click", () => {
      window.learningFixture.get = {key, mode: "hold", once: true};
    }, {capture: true, once: true});
  }, taskKey(first));
  await retryRead.click(wait);
  await waitForHeldRead(page);
  await editorHas(page, live);
  await releaseHeldRead(page);
  await versionsInclude(page, [restored, older]);
  await editorHas(page, live);
  await setFault(page, "localWrite", null);
  await retryDraft.click(wait);
  await localDraft(page, first, live);
  await editorHas(page, live);
  await catalogue(page);
  await rowStatus(page, first, "In progress");
});

test("learning preview checks the file cap before read and disables archive or unreadable conflict sources", {timeout: 100_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  await catalogue(page);
  const value = payload([{taskId: second.id, drafts: [], savedSolution: ""}]);
  value.entries[0].savedSolution = "x".repeat(16_777_216 - Buffer.byteLength(encode(value)));
  const atCap = encode(value);
  assert.equal(Buffer.byteLength(atCap), 16_777_216);
  await preview(page, atCap, "at-limit.learning.json");
  await previewHeading(page).waitFor(wait);
  assert.equal(await button(page, "Restore learning backup").isEnabled(), true, "the inclusive file bound permits the valid control");
  await button(page, "Cancel").click(wait);
  await preview(page, `${atCap} `, "over-limit.learning.json");
  await page.getByText(/(?:16 MiB|16,777,216|file is too large)/i).waitFor(wait);
  assert.equal(await countObserved(page, "oversizedReads"), 0, "the one-byte-excess file was never read");
  assert.equal(await previewHeading(page).count(), 0);

  const small = payload([{taskId: second.id, drafts: [], savedSolution: "// Independent small copy"}]);
  await preview(page, {...small, archiveOnly: true});
  await page.getByText(/\bArchive only\b/i).first().waitFor(wait);
  const restoreButton = button(page, "Restore learning backup");
  assert.equal(await restoreButton.count() ? await restoreButton.isEnabled() : false, false);
  await button(page, "Cancel").click(wait);

  await setFault(page, "localRead", draftKey(second));
  await preview(page, small);
  await page.waitForFunction(() => window.learningFixture.localHits > 0, undefined, wait);
  await page.getByText(/(?:could not read|could not be read|unreadable)/i).first().waitFor(wait);
  assert.equal(await restoreButton.count() ? await restoreButton.isEnabled() : false, false, "an unreadable destination cannot be treated as empty");
  assert.equal(await readDocument(page, taskKey(second)), undefined);

  await setFault(page, "localRead", null);
  const observer = await openInertPage(context, "/__learning-restore-read-fixture");
  const destinationKey = taskKey(second);
  const storedBefore = await readDocument(observer, destinationKey);
  const nativeBefore = await nativeStorage(observer);
  assert.equal(storedBefore, undefined, "the incoming saved copy is a genuine addition");
  const restoreIsEnabled = async () => (await restoreButton.count()) > 0 && await restoreButton.isEnabled();

  await preview(page, small, "readable-destination.learning.json");
  await previewHeading(page).waitFor(wait);
  await waitForObservedState(restoreIsEnabled, "the valid preview enables confirmation before the denial");
  const readsBefore = await countObserved(page, "localHits");
  const writesBefore = await countObserved(page, "putHits");
  await setFault(page, "put", {key: destinationKey, mode: "observe"});
  await restoreButton.evaluate((target, key) => {
    target.addEventListener("click", () => { window.learningFixture.localRead = key; }, {capture: true, once: true});
  }, draftKey(second));
  await restoreButton.click(wait);
  await page.waitForFunction(reads => window.learningFixture.localHits > reads, readsBefore, wait);
  await page.getByText(/(?:restore failed|could not (?:be )?(?:read|restore|check)|unreadable|preview(?: the backup)? again)/i).first().waitFor(wait);
  assert.equal(await readDocument(observer, destinationKey), storedBefore, "denial publishes no imported copy");
  assert.deepEqual(await nativeStorage(observer), nativeBefore, "denial leaves native drafts and copies intact");
  assert.equal(await countObserved(page, "putHits"), writesBefore, "confirmation attempts no write of the eligible addition");
  assert.equal(await restoreIsEnabled(), false, "the denied conflict recheck invalidates the previously valid preview");

  await setFault(page, "localRead", null);
  assert.equal(await restoreIsEnabled(), false, "restored read access alone cannot re-enable that preview");
  await preview(page, small, "fresh-destination.learning.json");
  await previewHeading(page).waitFor(wait);
  await waitForObservedState(restoreIsEnabled, "a fresh successful preview re-enables confirmation");

  await setFault(page, "put", {key: destinationKey, mode: "quota", once: true});
  await restoreButton.click(wait);
  await page.waitForFunction(writes => window.learningFixture.putHits === writes + 1, writesBefore, wait);
  await page.getByText(/(?:restore failed|could not restore|could not be restored|could not save)/i).first().waitFor(wait);
  assert.equal(await readDocument(observer, destinationKey), storedBefore, "write-only quota failure publishes no imported copy");
  await waitForObservedState(restoreIsEnabled, "the readable comparison permits retry after a write-only quota failure");
  await restoreButton.click(wait);
  await page.getByText(/^Learning backup restored\.?$/).waitFor(wait);
  const restored = (await exported(page)).entries.find(entry => entry.taskId === second.id);
  assert.equal(restored?.savedSolution, small.entries[0].savedSolution, "the confirmed retry durably adds the exact saved copy");
});

test("learning export discloses excluded session-only text and blocks an unreadable complete backup", {timeout: 100_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  const durable = first.starterCode + "\n// Last committed draft";
  const live = durable + "\n// Never committed to storage";
  await edit(page, first.starterCode, durable);
  await localDraft(page, first, durable);
  await setFault(page, "localWrite", draftKey(first));
  await edit(page, durable, live);
  await button(page, "Retry draft autosave").waitFor(wait);
  await catalogue(page);
  await exportPreview(page);
  await page.getByText("Session-only work is excluded from the backup.", {exact: true}).waitFor(wait);
  const complete = await downloadFromPreview(page);
  const saved = complete.entries.find(entry => entry.taskId === first.id);
  assert.ok(saved.drafts.some(draft => draft.code === durable), "the prior durable branch is included");
  assert.equal(saved.drafts.some(draft => draft.code === live), false, "session-only code is absent from the durable file");
  const before = await countObserved(page, "localHits");
  await setFault(page, "localRead", draftKey(first));
  let downloads = 0;
  page.on("download", () => { downloads += 1; });
  await button(page, "Export learning backup").click(wait);
  await page.getByText(/(?:export.*could not|could not export|could not be read|unreadable)/i).first().waitFor(wait);
  assert.ok(await countObserved(page, "localHits") > before, "the export reached the required unreadable branch source");
  assert.equal(downloads, 0);
  assert.equal(await exportHeading(page).count(), 0);
  await back(page);
  await editorHas(page, live);
});

test("learning restore revalidates a peer custom append and commits nothing on cancel, quota or transaction abort", {timeout: 120_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  await catalogue(page);
  const writer = await openInertPage(context, "/__learning-peer-fixture");
  const newCopy = "// Added only by confirmed learning restore";
  const incoming = payload([
    {taskId: first.id, drafts: [], savedSolution: newCopy},
    {taskId: custom.id, drafts: [], savedSolution: "// Imported custom copy"},
    {taskId: "not-in-catalogue", drafts: [], savedSolution: "// unavailable task"},
  ], [custom]);
  const nativeBefore = await nativeStorage(page);
  const customBefore = await readDocument(writer, "v1");
  const commitKeys = ["v1", taskKey(first), taskKey(custom), lastTaskKey];
  const documents = () => Promise.all(commitKeys.map(key => readDocument(writer, key)));
  const before = await documents();
  const restoreButton = button(page, "Restore learning backup");

  await preview(page, incoming);
  await previewHeading(page).waitFor(wait);
  await page.getByText(/Unavailable tasks/i).first().waitFor(wait);
  await button(page, "Cancel").click(wait);
  assert.deepEqual(await documents(), before);

  for (const mode of ["quota", "abort"]) {
    await preview(page, incoming);
    await previewHeading(page).waitFor(wait);
    await setFault(page, "put", {key: taskKey(first), mode, once: true});
    const hits = await countObserved(page, "putHits");
    await restoreButton.click(wait);
    await page.waitForFunction(hits => window.learningFixture.putHits === hits + 1, hits, wait);
    await page.getByText(/(?:restore failed|could not restore|could not be restored|could not save)/i).first().waitFor(wait);
    assert.deepEqual(await documents(), before, `${mode} publishes no part of the confirmed set`);
  }

  await preview(page, incoming);
  await previewHeading(page).waitFor(wait);
  const peerDefinition = {...custom, title: "Learning C edited by peer"};
  const peer = await context.newPage();
  await goto(peer);
  await catalogue(peer);
  const peerImport = peer.getByRole("region", {name: "Custom tasks", exact: true}).getByLabel("Import tasks JSON");
  await peerImport.setInputFiles({name: "peer-custom.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({version: 1, tasks: [peerDefinition]}))}, wait);
  await button(peer, `Open ${peerDefinition.title}`).waitFor(wait);
  assert.notDeepEqual(await readDocument(writer, "v1"), customBefore, "the peer's real custom-only import committed before confirmation");

  await restoreButton.click(wait);
  await previewHeading(page).waitFor(wait);
  await page.getByText("Saved data changed. Review and confirm the updated additions.", {exact: true}).waitFor(wait);
  await page.getByText(/Conflicts/i).first().waitFor(wait);
  assert.equal(await readDocument(writer, taskKey(first)), undefined, "the separately eligible built-in was not published from the stale set");
  assert.equal(await readDocument(writer, taskKey(custom)), undefined, "a definition conflict skips the whole custom entry");
  await restoreButton.click(wait);
  await page.getByText(/^Learning backup restored\.?$/).waitFor(wait);
  assert.equal((await exported(page)).entries.find(entry => entry.taskId === first.id).savedSolution, newCopy);
  assert.equal(await readDocument(writer, taskKey(custom)), undefined);
  assert.equal(await readDocument(writer, taskKey({id: "not-in-catalogue"})), undefined);
  assert.deepEqual(await nativeStorage(page), nativeBefore);
  const after = await documents();
  await preview(page, incoming);
  await previewHeading(page).waitFor(wait);
  await page.getByText(/Duplicates/i).first().waitFor(wait);
  if (await restoreButton.isEnabled()) await restoreButton.click(wait);
  assert.deepEqual(await documents(), after, "repeating the same backup publishes no extra state");
});

test("Continue waits for imported custom resolution, respects an existing pointer and hides invalid or quarantined targets", {timeout: 100_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  await select(page, second);
  assert.equal(await readDocument(page, lastTaskKey), second.id);
  const customCode = custom.starterCode + "\n// Recovered custom draft";
  const data = {...payload([{taskId: custom.id, drafts: [{id: "a", code: customCode}], effectiveDraftId: "a", savedSolution: "// manual copy"}], [custom]), lastTaskId: custom.id};
  await catalogue(page);
  await restore(page, data);
  assert.equal(await readDocument(page, lastTaskKey), second.id, "restore fills an absent pointer and preserves an occupied one");

  const fresh = await newContext();
  const copied = await fresh.newPage();
  await goto(copied);
  await editorHas(copied, first.starterCode);
  await catalogue(copied);
  await restore(copied, data);
  assert.equal(await readDocument(copied, lastTaskKey), custom.id);
  const delayed = await fresh.newPage();
  await startupReadFault(delayed, "v1", "hold");
  await goto(delayed);
  await waitForHeldRead(delayed);
  assert.equal(await delayed.getByRole("button", {name: /^Continue:/}).count(), 0, "an unresolved custom catalogue is not actionable");
  await releaseHeldRead(delayed);
  await editorHas(delayed, first.starterCode);
  const label = `Continue: ${custom.title}`;
  await button(delayed, label).waitFor(wait);
  const launches = await countObserved(delayed, "launches");
  await button(delayed, label).press("Enter");
  await editorHas(delayed, customCode);
  assert.equal(await countObserved(delayed, "launches"), launches);
  await catalogue(delayed);
  await rowStatus(delayed, custom, "In progress");
  assert.equal((await exported(delayed)).entries.find(entry => entry.taskId === custom.id).savedSolution, "// manual copy");

  const writer = await openInertPage(fresh, "/__learning-pointer-fixture");
  await openDocument(writer, lastTaskKey, 12345, true);
  const invalid = await cold(fresh, [[first, "Not started"], [custom, "In progress"]]);
  await back(invalid);
  assert.equal(await invalid.getByRole("button", {name: /^Continue:/}).count(), 0);

  await openDocument(writer, "v1", JSON.stringify({version: 1, tasks: [custom, {...custom, id: first.id}]}), true);
  await openDocument(writer, lastTaskKey, custom.id, true);
  const quarantined = await cold(fresh, [[first, "Not started"], [second, "Not started"]]);
  await quarantined.getByText(/collides with a built-in/i).first().waitFor(wait);
  assert.equal(await button(quarantined, `Open ${custom.title}`).count(), 0);
  await back(quarantined);
  assert.equal(await quarantined.getByRole("button", {name: /^Continue:/}).count(), 0);
});

async function holdTaskLock(page, key) {
  assert.equal(await page.evaluate(key => new Promise((resolve, reject) => {
    navigator.locks.request(key, {ifAvailable: true}, lock => {
      if (!lock) { resolve(false); return; }
      return new Promise(release => {
        window.releaseLearningTaskLock = release;
        resolve(true);
      });
    }).catch(reject);
  }), key), true, "the peer gate holds the existing per-task storage lock");
}

test("learning keyboard Retry stays operable after delayed refusals and respects a focus move", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const holder = await openInertPage(context, "/__learning-keyboard-retry-lock");
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  const priorPass = await pass(page, first);
  const launches = await countObserved(page, "launches");
  assert.ok(launches > 0, "the runner observation has seen the durable pass");

  const retry = button(page, "Retry progress");
  const focusedRetry = retry.and(page.locator(":focus"));
  const blocked = "The previous pass could not be suspended. Retry before testing again.";
  await setFault(page, "put", {key: taskKey(first), mode: "quota", once: true});
  await button(page, "Test solution").click(wait);
  await learningProgress(page, first, blocked);
  assert.ok(await countObserved(page, "putHits") > 0, "the first retest reached the refused write");
  assert.equal(await countObserved(page, "launches"), launches, "the initial refusal blocks the retest");

  const key = draftKey(first);
  const lockState = () => holder.evaluate(async key => {
    const {held, pending} = await navigator.locks.query();
    return {held: held.some(lock => lock.name === key), pending: pending.some(lock => lock.name === key)};
  }, key);
  const pressRetry = async beforeRelease => {
    await holdTaskLock(holder, key);
    try {
      await page.keyboard.press("Enter");
      await waitForObservedState(async () => {
        const {held, pending} = await lockState();
        return held && pending;
      }, "Enter queues the focused Retry behind the peer lock");
      assert.equal(await countObserved(page, "launches"), launches, "a queued retry has not launched a Test");
      await beforeRelease?.();
    } finally {
      await holder.evaluate(() => window.releaseLearningTaskLock());
    }
  };
  const refuseRetry = async moveFocus => {
    const hits = await countObserved(page, "putHits");
    await pressRetry(async () => {
      await setFault(page, "put", {key: taskKey(first), mode: "quota", once: true});
      await moveFocus?.();
    });
    await page.waitForFunction(hits => window.learningFixture.putHits === hits + 1, hits, wait);
    await waitForObservedState(async () => {
      const {held, pending} = await lockState();
      return !held && !pending;
    }, "the refused retry settles and releases the task lock");
    await learningProgress(page, first, blocked);
    await retry.waitFor({state: "visible", ...wait});
    await waitForObservedState(() => retry.isEnabled(wait), "the refused retest exposes an available Retry");
    assert.equal(await countObserved(page, "launches"), launches, "a refused retry has not launched a Test");
  };

  await retry.focus(wait);
  assert.equal(await focusedRetry.count(), 1, "Retry owns focus before the first Enter");
  await refuseRetry();
  await waitForObservedState(async () => (await focusedRetry.count()) === 1,
    "the available Retry regains keyboard focus after the delayed refusal");

  // Use the browser's existing focus so this Enter also proves the restored action works.
  const allTasks = button(page, "All tasks");
  await refuseRetry(async () => {
    await allTasks.focus(wait);
    assert.equal(await allTasks.evaluate(node => node === document.activeElement), true,
      "focus deliberately moves to All tasks while Retry is waiting");
    assert.deepEqual(await lockState(), {held: true, pending: true}, "the focus move precedes the second refusal");
  });
  assert.equal(await allTasks.evaluate(node => node === document.activeElement), true,
    "the second refusal preserves the deliberately moved focus");
  assert.deepEqual((await readDocument(page, taskKey(first))).progress, priorPass,
    "the refused retries leave the durable pass intact");

  await setFault(page, "holdTerminal", true);
  await retry.focus(wait);
  await pressRetry();

  await page.waitForFunction(() => window.learningFixture.heldTerminals.length === 1, undefined, wait);
  assert.ok((await readDocument(page, taskKey(first))).progress.pending?.id,
    "the accepted retry has durably suspended the prior pass");
  await deliver(page, 0);
  await results(page).getByText("All tests passed: 1/1", {exact: true}).waitFor(wait);
  await committedPass(page, first, first.starterCode, priorPass.lastPracticeAt + 1);
  await retry.waitFor({state: "hidden", ...wait});
  const focusedSolution = page.getByRole("region", {name: "Your solution", exact: true}).and(page.locator(":focus-within"));
  await waitForObservedState(() => focusedSolution.isVisible(),
    "the accepted retry leaves keyboard focus in the visible Your solution region");
  assert.equal(await countObserved(page, "launches"), launches + 1, "the accepted keyboard retry launches exactly one Test");
});

test("a late retest fence is reconciled for its original task after switching, without launching stale work", {timeout: 100_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  await pass(page, first);
  const holder = await openInertPage(context, "/__learning-fence-lock");
  const key = draftKey(first);
  await holdTaskLock(holder, key);
  const launches = await countObserved(page, "launches");
  try {
    await button(page, "Test solution").click(wait);
    await waitForObservedState(() => holder.evaluate(async key => {
      const {pending} = await navigator.locks.query();
      return pending.some(lock => lock.name === key);
    }, key), "the retest is queued on the held task lock before switching tasks");
    assert.equal(await countObserved(page, "launches"), launches);
    await select(page, second);
    await editorHas(page, second.starterCode);
  } finally {
    await holder.evaluate(() => window.releaseLearningTaskLock());
  }
  await waitForObservedState(() => holder.evaluate(async key => {
    const {held, pending} = await navigator.locks.query();
    return ![...held, ...pending].some(lock => lock.name === key);
  }, key), "the original task lock has no holder or queued request after release");
  await committedPass(page, first, first.starterCode);
  await results(page).getByText("Run code or tests to see output.", {exact: true}).waitFor(wait);
  assert.equal(await countObserved(page, "launches"), launches);
  await cold(context, [[first, "Completed"], [second, "Not started"]]);
});

test("ABA edits and newer Tests reject stale settlements and cold contract drift invalidates only that task", {timeout: 120_000}, async t => {
  const newContext = await browserFixture(t);
  const definitions = {tasks: [first, second]};
  const context = await newContext(definitions);
  const holder = await openInertPage(context, "/__learning-alternate-fixture");
  const alternate = first.starterCode + "\n// A different branch of the same task";
  await seedDraft(holder, first, first.starterCode, [alternate]);
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  await pass(page, first);
  await select(page, second);
  await pass(page, second);
  await select(page, first);
  const beforeEdit = await testHeld(page, first);
  const edited = first.starterCode + "\n// ABA intermediate";
  await edit(page, first.starterCode, edited);
  await edit(page, edited, first.starterCode);
  await deliver(page, beforeEdit);
  await catalogue(page);
  await rowStatus(page, first, "In progress");
  await rowStatus(page, second, "Completed");
  await back(page);

  await pass(page, first);
  const beforeBranch = await testHeld(page, first);
  await versionsInclude(page, [alternate]);
  const alternateRegion = page.getByRole("region", {name: /^Draft [0-9]+$/}).filter({has: page.getByText(alternate, {exact: true})});
  await alternateRegion.getByRole("button", {name: /^Use draft [0-9]+$/}).click(wait);
  await editorHas(page, alternate);
  await deliver(page, beforeBranch);
  await catalogue(page);
  await rowStatus(page, first, "In progress");
  await rowStatus(page, second, "Completed");
  await back(page);
  await edit(page, alternate, first.starterCode);

  const priorPass = await pass(page, first);
  const earlier = await testHeld(page, first);
  assert.equal(await button(page, "Test solution").isDisabled(), true, "a pending Test keeps the Test control disabled");
  const earlierFence = (await readDocument(page, taskKey(first))).progress.pending;
  assert.deepEqual(earlierFence.suspended, priorPass.completion);
  const deniedBefore = await countObserved(page, "putHits");
  await setFault(page, "put", {key: taskKey(first), mode: "quota", once: true});
  await button(page, "Select next task").press("Enter", wait);
  await editorHas(page, second.starterCode);
  await learningProgress(page, first);
  assert.equal(await countObserved(page, "putHits"), deniedBefore + 1, "switching away reaches the denied cancellation settlement");
  assert.deepEqual((await readDocument(page, taskKey(first))).progress.pending, earlierFence);
  await button(page, "Select previous task").press("Enter", wait);
  await editorHas(page, first.starterCode);

  const later = await testHeld(page, first);
  const laterFence = (await readDocument(page, taskKey(first))).progress.pending;
  assert.notEqual(laterFence.id, earlierFence.id, "the newer same-draft Test owns a distinct durable fence");
  assert.deepEqual(laterFence.suspended, earlierFence.suspended, "the newer Test takes over the still-suspended pass");
  await deliver(page, earlier);
  assert.deepEqual((await readDocument(page, taskKey(first))).progress.pending, laterFence, "the older terminal cannot release the newer fence");
  await deliverFailedTest(page, later, first);
  await waitForObservedState(async () => {
    const {progress} = await readDocument(page, taskKey(first));
    return progress.testId === laterFence.id && !progress.pending && !progress.completion;
  }, "the newer Test's accepted failure settles its fence and clears the suspended pass");
  await catalogue(page);
  await rowStatus(page, first, "In progress");
  await rowStatus(page, second, "Completed");
  await back(page);
  await pass(page, first);
  definitions.tasks = [{...first, tests: [{args: [first.title], expected: "Changed fixture contract"}]}, second];
  await cold(context, [[first, "In progress"], [second, "Completed"]]);
});

test("teardown with an unsettled pass stays cold In progress and Test is usable when no pass exists", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  await pass(page, first);
  await testHeld(page, first);
  await setFault(page, "put", {key: taskKey(first), mode: "quota"});
  await page.close();
  const restarted = await cold(context, [[first, "In progress"], [second, "Not started"]]);
  assert.ok((await readDocument(restarted, taskKey(first))).progress.pending?.id);
  await back(restarted);
  await select(restarted, second);
  await setFault(restarted, "put", {key: taskKey(second), mode: "quota"});
  const launches = await countObserved(restarted, "launches");
  await button(restarted, "Test solution").click(wait);
  await results(restarted).getByText("All tests passed: 1/1", {exact: true}).waitFor(wait);
  assert.equal(await countObserved(restarted, "launches"), launches + 1);
  await learningProgress(restarted, second);
  assert.ok(await countObserved(restarted, "putHits") >= 1);
  await cold(context, [[first, "In progress"], [second, "Not started"]]);
});

test("learning regression: Run preserves a cold Completed pass and records practice across restart", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const source = await context.newPage();
  await goto(source);
  await editorHas(source, first.starterCode);
  const tested = await pass(source, first);
  await source.close();

  const restarted = await cold(context, [[first, "Completed"], [second, "Not started"]]);
  await back(restarted);
  await editorHas(restarted, first.starterCode);
  const launches = await countObserved(restarted, "launches");
  const runStarted = Date.now();
  assert.ok(runStarted > tested.lastPracticeAt, "the cold Run starts after the recorded Test");
  await button(restarted, "Run Code").click(wait);
  await results(restarted).getByText("Run completed", {exact: true}).waitFor(wait);
  assert.equal(await countObserved(restarted, "launches"), launches + 1, "the cold workspace ran the unchanged starter");
  await catalogue(restarted);
  await rowStatus(restarted, first, "Completed");
  await rowStatus(restarted, second, "Not started");
  await committedPass(restarted, first, first.starterCode, runStarted);
  const {progress} = await readDocument(restarted, taskKey(first));
  assert.deepEqual(progress.completion, tested.completion, "the new practice retains the verified Test completion");
  await restarted.close();

  const reopened = await cold(context, [[first, "Completed"], [second, "Not started"]]);
  assert.equal((await readDocument(reopened, taskKey(first))).progress.lastPracticeAt, progress.lastPracticeAt);
});

test("learning regression: export includes the committed custom work from a peer restore during capture", {timeout: 120_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const source = await context.newPage();
  await goto(source);
  await editorHas(source, first.starterCode);
  const builtInPass = await pass(source, first);
  await catalogue(source);

  const peer = await context.newPage();
  await goto(peer);
  await catalogue(peer);
  assert.equal(await readDocument(peer, lastTaskKey), undefined);
  assert.equal(await readDocument(peer, taskKey(custom)), undefined);
  const restoredDraft = custom.starterCode + "\n// Restored working draft";
  const alternate = custom.starterCode + "\n// Restored older draft";
  const savedSolution = custom.starterCode + "\n// Independent restored copy";
  const lastPracticeAt = builtInPass.lastPracticeAt - 1;
  const incoming = {...payload([{
    taskId: custom.id,
    drafts: [{id: "older", code: alternate}, {id: "working", code: restoredDraft}],
    effectiveDraftId: "working", savedSolution, progress: {lastPracticeAt},
  }], [custom]), lastTaskId: custom.id};

  const holder = await openInertPage(context, "/__learning-export-lock");
  const key = draftKey(second);
  await holdTaskLock(holder, key);
  const exportQueued = () => holder.evaluate(async key => {
    const {held, pending} = await navigator.locks.query();
    return held.some(lock => lock.name === key) && pending.some(lock => lock.name === key);
  }, key);
  try {
    assert.equal(await exportQueued(), false, "no operation is queued on the held lock before export");
    await button(source, "Export learning backup").click(wait);
    await waitForObservedState(exportQueued, "export has reached the held built-in lock before the peer restore");
    await restore(peer, incoming);
    await rowStatus(peer, custom, "In progress");
    assert.equal(await readDocument(peer, lastTaskKey), custom.id, "the peer committed the pointer to its new definition");
    assert.ok(await readDocument(peer, taskKey(custom)), "the peer committed the custom learning record before export resumed");
    assert.equal(await exportQueued(), true, "capture is still gated after the peer commit");
  } finally {
    await holder.evaluate(() => window.releaseLearningTaskLock());
  }

  await exportHeading(source).waitFor(wait);
  const backup = await downloadFromPreview(source);
  const definitions = backup.customTasks.tasks.filter(definition => definition.id === custom.id);
  assert.equal(definitions.length, 1, "the snapshot contains the peer's definition exactly once");
  assert.equal(definitions[0].title, custom.title);
  assert.equal(definitions[0].starterCode, custom.starterCode);
  assert.equal(backup.lastTaskId, custom.id);
  const records = backup.entries.filter(entry => entry.taskId === custom.id);
  assert.equal(records.length, 1, "a snapshot with the new definition and pointer also contains its committed work");
  const [record] = records;
  assert.deepEqual(record.drafts.map(draft => draft.code).sort(), [restoredDraft, alternate].sort());
  assert.equal(record.drafts.find(draft => draft.id === record.effectiveDraftId)?.code, restoredDraft);
  assert.equal(record.savedSolution, savedSolution);
  assert.equal(record.progress?.lastPracticeAt, lastPracticeAt);
  assert.equal(backup.entries.find(entry => entry.taskId === first.id)?.progress?.lastPracticeAt, builtInPass.lastPracticeAt);
});

test("learning regression: two imported draft choices remain usable in the same editor", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const source = await context.newPage();
  await goto(source);
  await catalogue(source);
  const initial = first.starterCode + "\n// First imported branch";
  const alternate = first.starterCode + "\n// Second imported branch";
  await restore(source, payload([{
    taskId: first.id, drafts: [{id: "initial", code: initial}, {id: "alternate", code: alternate}], effectiveDraftId: "initial",
  }]));
  assert.equal((await nativeStorage(source))[draftKey(first)], undefined, "both choices are imported-only");
  await source.close();

  const page = await context.newPage();
  await goto(page);
  await editorHas(page, initial);
  await versionsInclude(page, [initial, alternate]);
  for (const code of [alternate, initial]) {
    const version = page.getByRole("region", {name: /^Draft [0-9]+$/}).filter({has: page.getByText(code, {exact: true})});
    await version.getByRole("button", {name: /^Use draft [0-9]+$/}).click(wait);
    await editorHas(page, code);
  }
  assert.equal(await countObserved(page, "launches"), 0, "choosing both versions only changes the editor");
});

test("learning regression: a denied Test fence permits a known draft mismatch but blocks an unreadable pass", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  const tested = await pass(page, first);
  const draft = first.starterCode + "\n// A durable branch distinct from the tested starter";
  await edit(page, first.starterCode, draft);
  await localDraft(page, first, draft);
  await committedPass(page, first, first.starterCode);

  const launches = await countObserved(page, "launches");
  const denied = await countObserved(page, "putHits");
  await setFault(page, "put", {key: taskKey(first), mode: "quota", once: true});
  await setFault(page, "holdTerminal", true);
  const began = Date.now();
  await button(page, "Test solution").click(wait);
  await page.waitForFunction(denied => window.learningFixture.putHits === denied + 1, denied, wait);
  await waitForObservedState(() => page.evaluate(() => window.learningFixture.heldTerminals.length === 1),
    "the denied fence still permits a real Test of the known incompatible draft");
  assert.equal(await countObserved(page, "launches"), launches + 1);
  assert.notEqual((await readDocument(page, taskKey(first))).progress?.completion?.code, checksum(draft),
    "the new draft cannot acquire a pass before its Test result is accepted");
  await deliver(page, 0);
  await results(page).getByText("All tests passed: 1/1", {exact: true}).waitFor(wait);
  await committedPass(page, first, draft, began);
  const {progress} = await readDocument(page, taskKey(first));
  assert.equal(progress.completion.contract, tested.completion.contract, "accepted progress matches the same Test contract and the new draft");
  await page.close();

  const unreadable = await cold(context, [[first, "Completed"], [second, "Not started"]]);
  await back(unreadable);
  await editorHas(unreadable, draft);
  const reads = await countObserved(unreadable, "getHits");
  const beforeBlockedTest = await countObserved(unreadable, "launches");
  await setFault(unreadable, "get", {key: taskKey(first), mode: "deny"});
  await button(unreadable, "Test solution").click(wait);
  await learningProgress(unreadable, first, "The previous pass could not be suspended. Retry before testing again.");
  await button(unreadable, "Retry progress").waitFor(wait);
  assert.ok(await countObserved(unreadable, "getHits") > reads, "the Test reached the unreadable task record");
  assert.equal(await countObserved(unreadable, "launches"), beforeBlockedTest, "an unreadable pass does not permit a worker launch");
  await setFault(unreadable, "get", null);
  assert.deepEqual((await readDocument(unreadable, taskKey(first))).progress, progress, "the blocked Test leaves the committed pass intact");
});

test("learning regression: a successful focus reread clears the My solution unavailable alert", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  const saved = first.starterCode + "\n// Recovered standalone saved copy";
  await catalogue(page);
  await restore(page, payload([{taskId: first.id, drafts: [], savedSolution: saved}]));
  await back(page);
  await savedPanel(page);
  const panel = page.getByRole("region", {name: "Saved solution", exact: true});
  const code = panel.getByLabel("Saved solution code", {exact: true});
  const restoreCopy = panel.getByRole("button", {name: "Restore to editor", exact: true});
  const alert = panel.getByRole("alert");
  await code.waitFor(wait);
  assert.equal(await code.textContent(), saved);
  assert.equal(await restoreCopy.isEnabled(), true);
  assert.equal(await alert.count(), 0);

  const before = await countObserved(page, "getHits");
  await setFault(page, "get", {key: taskKey(first), mode: "deny"});
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await alert.waitFor(wait);
  assert.ok(await countObserved(page, "getHits") > before, "the focus reread reached the denied saved-copy source");
  assert.equal(await restoreCopy.isEnabled(), false, "an unavailable copy cannot be applied");

  await setFault(page, "get", null);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await code.waitFor(wait);
  assert.equal(await code.textContent(), saved, "the next focus restores the exact visible copy");
  await waitForObservedState(() => restoreCopy.isEnabled(wait), "the recovered copy becomes usable after the successful reread");
  await alert.waitFor({state: "hidden", ...wait});
  await confirmAction(page, restoreCopy, true);
  await editorHas(page, saved);
});

function learningTaskHeading(page, definition) {
  return page.getByRole("heading", {name: definition.title, level: 1, exact: true});
}

async function waitForLearningPointer(page, definition) {
  await waitForObservedState(async () => (await readDocument(page, lastTaskKey)) === definition.id,
    `the durable last-task pointer is ${definition.title}`);
}

test("learning navigation restores useful keyboard focus after Continue in both reader states", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const source = await context.newPage();
  await goto(source);
  await editorHas(source, first.starterCode);
  await select(source, second);
  await waitForLearningPointer(source, second);
  await source.close();

  for (const minimized of [false, true]) {
    const page = await context.newPage();
    await goto(page);
    await editorHas(page, first.starterCode);
    const showTask = button(page, "Show task");
    const hideTask = page.getByRole("button", {name: "Hide task", exact: true});
    const description = page.getByLabel("Task description", {exact: true});
    if (minimized) {
      await hideTask.press("Enter", wait);
      await showTask.waitFor({state: "visible", ...wait});
      assert.equal(await showTask.getAttribute("aria-expanded"), "false");
    } else {
      await description.waitFor({state: "visible", ...wait});
    }

    const continueTask = button(page, `Continue: ${second.title}`);
    await continueTask.waitFor({state: "visible", ...wait});
    assert.equal(await continueTask.isEnabled(), true);
    await continueTask.focus(wait);
    assert.equal(await continueTask.and(page.locator(":focus")).count(), 1, "Continue owns focus before Enter");
    await page.keyboard.press("Enter");

    const heading = learningTaskHeading(page, second);
    await heading.waitFor({state: "visible", ...wait});
    await editorHas(page, second.starterCode);
    await continueTask.waitFor({state: "detached", ...wait});

    let focusTarget = description.filter({hasText: second.description});
    if (minimized) {
      assert.equal(await showTask.getAttribute("aria-expanded"), "false", "Continue preserves the minimized reader");
      const solution = page.getByRole("region", {name: "Your solution", exact: true});
      const editor = page.getByLabel(editorLabel, {exact: true});
      focusTarget = showTask.or(button(page, "All tasks")).or(heading).or(solution).or(editor);
    }
    const focusedTarget = focusTarget.and(page.locator(":focus:visible"));
    await waitForObservedState(async () => {
      if ((await focusedTarget.count()) !== 1) return false;
      return focusedTarget.evaluate(node => node === document.activeElement && node !== document.body &&
        !node.closest("[inert], [aria-hidden='true']") && !node.matches(":disabled"));
    }, minimized ? "Continue returns focus to a visible workspace control or landmark with the reader minimized" :
      "Continue focuses the newly selected description with the reader expanded");
    await page.close();
  }
});

const learningThird = task("learning-nav-third", "Learning navigation C");
const learningFourth = task("learning-nav-fourth", "Learning navigation D");

for (const {sequence, secondArrow, destination} of [
  {sequence: "Next then Next", secondArrow: "Select next task", destination: learningFourth},
  {sequence: "Next then Previous", secondArrow: "Select previous task", destination: second},
]) {
  test(`learning navigation ${sequence} keeps the intended selection after a delayed recovery read`, {timeout: 90_000}, async t => {
    const newContext = await browserFixture(t);
    const context = await newContext({tasks: [first, second, learningThird, learningFourth]});
    const page = await context.newPage();
    await goto(page);
    await editorHas(page, first.starterCode);

    if (destination === second) {
      // A distinct durable pointer makes the return to B observable even if its editor never unmounts.
      await select(page, learningFourth);
      await waitForLearningPointer(page, learningFourth);
      await setFault(page, "put", {key: lastTaskKey, mode: "quota", once: true});
    }
    await select(page, second);
    await editorHas(page, second.starterCode);
    if (destination === second) {
      await page.getByText("Last task kept in this tab.", {exact: true}).waitFor(wait);
      assert.equal(await countObserved(page, "putHits"), 1, "only the setup selection's pointer write was denied");
      assert.equal(await readDocument(page, lastTaskKey), learningFourth.id);
    } else {
      await waitForLearningPointer(page, second);
    }

    const next = button(page, "Select next task");
    const previous = button(page, "Select previous task");
    for (const arrow of [next, previous]) {
      await arrow.waitFor({state: "visible", ...wait});
      assert.equal(await arrow.isEnabled(), true, "B is an interior task with both arrows enabled");
    }

    await setFault(page, "get", {key: taskKey(learningThird), mode: "hold", once: true});
    await next.click(wait);
    await waitForHeldRead(page);
    try {
      assert.equal(await countObserved(page, "getHits"), 1, "the first Next reaches C's real recovery read");
      assert.equal(await learningTaskHeading(page, second).isVisible(), true, "C has not committed while its read is held");
      const nextAction = button(page, secondArrow);
      assert.equal(await nextAction.isEnabled(), true, "the second arrow remains enabled during C's recovery");
      await nextAction.click(wait);
      await waitForHeldRead(page);
    } finally {
      await releaseHeldRead(page);
    }

    await waitForLearningPointer(page, destination);
    await learningTaskHeading(page, destination).waitFor({state: "visible", ...wait});
    await editorHas(page, destination.starterCode);
    assert.equal(await learningTaskHeading(page, learningThird).isVisible(), false, "the released C read does not take over the workspace");
    assert.equal(await readDocument(page, lastTaskKey), destination.id, "the released C read does not replace the latest durable selection");
  });
}

async function afterLearningRender(page) {
  await page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

test("learning delivery keeps native My solution copies usable and checks exact replacement consent during an IDB outage", {timeout: 120_000}, async t => {
  const newContext = await browserFixture(t);
  const unread = task("learning-delivery-unread", "Learning unread copy");
  const context = await newContext({tasks: [first, second, unread]});
  const source = await context.newPage();
  await goto(source);
  await catalogue(source);
  const seed = definition => definition.starterCode + "\n// Private imported copy";
  await restore(source, payload([first, second, unread].map(definition => ({
    taskId: definition.id, drafts: [], savedSolution: seed(definition),
  }))));
  await source.close();

  const peer = await openInertPage(context, "/__learning-delivery-copy");
  const savedKey = definition => `cattasks:saved-solution:v1:${definition.id}`;
  const writeCopy = (definition, code) => peer.evaluate(({key, code}) => localStorage.setItem(key, code),
    {key: savedKey(definition), code});
  const native = first.starterCode + "\n// Exact first native copy";
  const raced = first.starterCode + "\n// Distinct peer copy";
  await writeCopy(first, native);
  await writeCopy(second, "");

  const page = await context.newPage();
  await startupReadFault(page, taskKey(first), "deny");
  await goto(page);
  await page.getByText("Learning data could not be read.", {exact: true}).waitFor(wait);
  assert.ok(await countObserved(page, "getHits") > 0, "the first native copy is exercised alongside a denied learning read");
  await editorHas(page, first.starterCode);
  const panel = page.getByRole("region", {name: "Saved solution", exact: true});
  const code = panel.getByLabel("Saved solution code", {exact: true});
  const save = panel.getByRole("button", {name: "Save current code", exact: true});
  const restoreCopy = panel.getByRole("button", {name: "Restore to editor", exact: true});
  const assertCopy = async expected => {
    await code.waitFor({state: "visible", ...wait});
    assert.equal(await code.textContent(), expected, "the saved panel shows the exact native copy");
  };
  await savedPanel(page);
  await assertCopy(native);
  await confirmAction(page, restoreCopy, false);
  await editorHas(page, first.starterCode);

  await holdTaskLock(peer, draftKey(first));
  try {
    await confirmAction(page, save, true);
    await waitForObservedState(() => peer.evaluate(async key =>
      (await navigator.locks.query()).pending.some(lock => lock.name === key), draftKey(first)),
    "the first consent reaches the blocked copy write before the peer replaces the native text");
    await writeCopy(first, raced);
    const reconfirmation = page.waitForEvent("dialog", wait).then(async dialog => {
      await dialog.dismiss();
      return {type: dialog.type(), message: dialog.message()};
    });
    await peer.evaluate(() => window.releaseLearningTaskLock());
    assert.deepEqual(await reconfirmation, {type: "confirm", message: "Replace the saved copy for this task?"});
  } finally {
    await peer.evaluate(() => window.releaseLearningTaskLock());
  }
  await waitForObservedState(async () => await code.textContent(wait) === raced,
    "refusing renewed consent shows and preserves the exact peer copy");
  assert.equal((await nativeStorage(peer))[savedKey(first)], raced);
  await confirmAction(page, save, true);
  await panel.getByText("Solution saved.", {exact: true}).waitFor(wait);
  assert.equal((await nativeStorage(peer))[savedKey(first)], first.starterCode);
  await edit(page, first.starterCode, native);
  await assertCopy(first.starterCode);
  await confirmAction(page, restoreCopy, true);
  await editorHas(page, first.starterCode);

  await setFault(page, "get", {key: taskKey(second), mode: "deny"});
  await select(page, second);
  await editorHas(page, second.starterCode);
  await savedPanel(page);
  await assertCopy("");
  await confirmAction(page, save, false);
  assert.equal((await nativeStorage(peer))[savedKey(second)], "", "an empty native copy also requires replacement consent");
  await confirmAction(page, restoreCopy, true);
  await editorHas(page, "");

  const reads = await countObserved(page, "getHits");
  await setFault(page, "get", {key: taskKey(unread), mode: "deny"});
  await select(page, unread);
  await editorHas(page, unread.starterCode);
  await savedPanel(page);
  await panel.getByRole("alert").waitFor(wait);
  assert.ok(await countObserved(page, "getHits") > reads, "the absent native copy actually reached its unreadable seed");
  assert.equal(await code.count(), 0);
  assert.equal(await save.isEnabled(), false, "unknown saved text cannot be replaced without consent");
  assert.equal(await restoreCopy.isEnabled(), false, "a different task's native copy cannot be restored here");
  assert.equal((await nativeStorage(peer))[savedKey(unread)], undefined);
  for (const definition of [first, second, unread]) {
    assert.equal((await readDocument(peer, taskKey(definition))).recovery.savedSolution, seed(definition));
  }
});

test("learning delivery replaces an authorized native draft during an IDB outage and protects all 16 current drafts plus v1", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const source = await context.newPage();
  await goto(source);
  await catalogue(source);
  const imported = first.starterCode + "\n// Protected imported branch";
  await restore(source, payload([{
    taskId: first.id, drafts: [{id: "imported", code: imported}], effectiveDraftId: "imported",
  }]));
  await source.close();

  const peer = await openInertPage(context, "/__learning-delivery-drafts");
  const head = first.starterCode + "\n// Native slot zero";
  const alternatives = Array.from({length: 14}, (_, index) => first.starterCode + `\n// Native alternate ${index + 1}`);
  const legacy = first.starterCode + "\n// Separate v1 branch";
  const v1Key = `cattasks:task-draft:v1:${first.id}`;
  await seedDraft(peer, first, head, alternatives);
  await peer.evaluate(({key, taskId, draft}) =>
    localStorage.setItem(key, JSON.stringify({version: 1, taskId, draft, updatedAt: 1})),
  {key: v1Key, taskId: first.id, draft: legacy});
  const originalImport = await readDocument(peer, taskKey(first));
  assert.deepEqual(originalImport.recovery.versions.map(branch => branch.draft), [imported]);
  const originalLegacy = (await nativeStorage(peer))[v1Key];
  assert.equal(JSON.parse(originalLegacy).draft, legacy);

  const page = await context.newPage();
  await goto(page);
  await editorHas(page, head);
  await versionsInclude(page, [imported, legacy]);
  await setFault(page, "get", {key: taskKey(first), mode: "deny"});
  const replacement = first.starterCode + "\n// Durable replacement in the same native slot";
  await edit(page, head, replacement);
  await localDraft(page, first, replacement);
  const committed = await nativeStorage(peer);
  const nativeRecord = JSON.parse(committed[draftKey(first)]);
  assert.deepEqual([nativeRecord.draft, ...nativeRecord.alternateDrafts], [replacement, ...alternatives]);
  assert.equal(committed[v1Key], originalLegacy);
  assert.deepEqual(await readDocument(peer, taskKey(first)), originalImport);

  await page.close();
  const appending = await context.newPage();
  await startupReadFault(appending, taskKey(first), "deny");
  await goto(appending);
  await appending.getByText("Learning data could not be read.", {exact: true}).waitFor(wait);
  await editorHas(appending, replacement);
  await versionsInclude(appending, [alternatives[0], legacy]);
  const version = appending.getByRole("region", {name: /^Draft [0-9]+$/})
    .filter({has: appending.getByText(alternatives[0], {exact: true})});
  await version.getByRole("button", {name: /^Use draft [0-9]+$/}).click(wait);
  await editorHas(appending, alternatives[0]);
  const reads = await countObserved(appending, "getHits");
  const live = alternatives[0] + "\n// New slot must stay in this tab";
  await edit(appending, alternatives[0], live);
  const retry = button(appending, "Retry draft autosave");
  await retry.waitFor(wait);
  assert.ok(await countObserved(appending, "getHits") > reads, "the new tab's append could not read its unseen protected recovery");
  assert.deepEqual(await nativeStorage(peer), committed, "the denied append leaves every native slot and v1 byte-identical");
  assert.deepEqual(await readDocument(peer, taskKey(first)), originalImport, "the denied append preserves the imported branch");

  await setFault(appending, "get", {key: taskKey(first), mode: "observe"});
  const retryReads = await countObserved(appending, "getHits");
  await retry.click(wait);
  await appending.waitForFunction(old => window.learningFixture.getHits > old, retryReads, wait);
  await retry.waitFor(wait);
  await editorHas(appending, live);
  assert.deepEqual(await nativeStorage(peer), committed, "retry at the recovered capacity cannot append or discard a branch");
  assert.deepEqual(await readDocument(peer, taskKey(first)), originalImport);
  await catalogue(appending);
  await appending.getByText("Session-only work is excluded from the backup.", {exact: true}).waitFor(wait);
  const backup = await exported(appending);
  assert.equal(backup.archiveOnly, undefined, "the 16 current drafts plus v1 are still restorable");
  const entries = backup.entries.filter(entry => entry.taskId === first.id);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.deepEqual(entry.drafts.filter(draft => !draft.legacy).map(draft => draft.code).sort(),
    [replacement, ...alternatives, imported].sort());
  assert.deepEqual(entry.drafts.filter(draft => draft.legacy).map(draft => draft.code), [legacy]);
});

test("learning delivery retries the newest denied Run timestamp and preserves another task's retry", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  const originalPass = await pass(page, first);
  const deniedRun = async definition => {
    const key = taskKey(definition);
    const previous = await readDocument(page, key);
    const hits = await countObserved(page, "putHits");
    const launches = await countObserved(page, "launches");
    await setFault(page, "put", {key, mode: "quota", once: true});
    await setFault(page, "holdTerminal", true);
    const terminal = await page.evaluate(() => window.learningFixture.heldTerminals.length);
    const after = await page.evaluate(() => Date.now());
    await button(page, "Run Code").click(wait);
    await page.waitForFunction(hits => window.learningFixture.putHits === hits + 1, hits, wait);
    const before = await page.evaluate(() => Date.now());
    await page.waitForFunction(index => window.learningFixture.heldTerminals.length === index + 1, terminal, wait);
    assert.equal(await countObserved(page, "launches"), launches + 1, "the denied timestamp did not block the real Run");
    await deliver(page, terminal);
    await results(page).getByText("Run completed", {exact: true}).waitFor(wait);
    await learningProgress(page, definition);
    assert.deepEqual(await readDocument(page, key), previous, "the failed Run write did not alter the durable record");
    return {after, before};
  };

  await select(page, second);
  const other = await deniedRun(second);
  await select(page, first);
  const older = await deniedRun(first);
  await page.waitForFunction(before => Date.now() > before, older.before, wait);
  const newest = await deniedRun(first);
  assert.ok(newest.after > older.before, "the two actual Run starts occupy distinct time windows");
  await retryProgress(page, first);
  await learningProgress(page, second);
  assert.equal(await readDocument(page, taskKey(second)), undefined, "the unrelated retry was neither consumed nor committed");
  const one = (await readDocument(page, taskKey(first))).progress;
  assert.ok(one.lastPracticeAt >= newest.after && one.lastPracticeAt <= newest.before,
    "the retried timestamp identifies the newer Run, excluding the older Run and the retry click");
  assert.deepEqual(one.completion, originalPass.completion);

  await retryProgress(page, second);
  await button(page, "Retry progress").waitFor({state: "hidden", ...wait});
  const two = (await readDocument(page, taskKey(second))).progress;
  assert.ok(two.lastPracticeAt >= other.after && two.lastPracticeAt <= other.before);
  await catalogue(page);
  const backup = await exported(page);
  assert.equal(backup.entries.find(entry => entry.taskId === first.id)?.progress?.lastPracticeAt, one.lastPracticeAt);
  assert.equal(backup.entries.find(entry => entry.taskId === second.id)?.progress?.lastPracticeAt, two.lastPracticeAt);
  await cold(context, [[first, "Completed"], [second, "In progress"]]);
});

test("learning delivery releases a held export lock on catalogue close before the next lock becomes available", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  const progress = await pass(page, first);
  await catalogue(page);
  const holder = await openInertPage(context, "/__learning-delivery-export");
  const lockA = draftKey(second);
  const lockB = draftKey(first);
  assert.ok(lockA < lockB, "the fixture names A and B in task-lock acquisition order");
  await holdTaskLock(holder, lockB);
  const locks = () => holder.evaluate(() => navigator.locks.query());
  const canAcquire = key => holder.evaluate(key =>
    navigator.locks.request(key, {ifAvailable: true}, lock => Boolean(lock)), key);
  const exportInFlight = async () => {
    const {held, pending} = await locks();
    const request = pending.find(lock => lock.name === lockB);
    return Boolean(request && held.some(lock => lock.name === lockA && lock.clientId === request.clientId) &&
      held.some(lock => lock.name === lockB && lock.clientId !== request.clientId));
  };
  let downloads = 0;
  page.on("download", () => { downloads += 1; });
  try {
    assert.equal(await exportInFlight(), false, "A is idle and only the fixture owns B before export");
    await button(page, "Export learning backup").click(wait);
    await waitForObservedState(exportInFlight, "export holds A while its acquisition of B is genuinely queued");
    await back(page);
    await editorHas(page, first.starterCode);
    await waitForObservedState(() => canAcquire(lockA), "an independent peer can acquire A without releasing B");
    const cancelled = await locks();
    assert.ok(cancelled.held.some(lock => lock.name === lockB), "B is still held when A becomes available");
    assert.equal(cancelled.pending.some(lock => lock.name === lockB), false, "close also cancels the queued acquisition of B");
    await catalogue(page);
  } finally {
    await holder.evaluate(() => window.releaseLearningTaskLock());
  }
  const backupControls = page.getByRole("region", {name: "Learning backup", exact: true});
  const assertNoLateExport = async () => {
    await backupControls.waitFor(wait);
    await afterLearningRender(page);
    assert.equal(await exportHeading(page).count(), 0);
    assert.equal(await button(page, "Download learning backup").count(), 0);
    assert.equal(await backupControls.getByRole("alert").count(), 0);
    assert.equal(downloads, 0, "a cancelled export does not produce late output");
  };
  await assertNoLateExport();

  await holdTaskLock(holder, lockB);
  try {
    await button(page, "Export learning backup").click(wait);
    await waitForObservedState(exportInFlight, "the second export has finished discovery and is waiting to begin locked capture");
    await page.evaluate(databaseName => {
      const nativeOpen = IDBFactory.prototype.open;
      const gate = window.learningExportOpen = {held: false, released: false, deliver: null};
      IDBFactory.prototype.open = function (name, ...args) {
        const request = nativeOpen.call(this, name, ...args);
        if (name === databaseName) {
          IDBFactory.prototype.open = nativeOpen;
          request.addEventListener("success", event => {
            if (gate.released) return;
            event.stopImmediatePropagation();
            gate.held = true;
            gate.deliver = () => request.dispatchEvent(new Event("success"));
          }, {capture: true, once: true});
        }
        return request;
      };
      gate.release = () => {
        gate.released = true;
        IDBFactory.prototype.open = nativeOpen;
        gate.deliver?.();
      };
    }, databaseName);
    await holder.evaluate(() => window.releaseLearningTaskLock());
    await page.waitForFunction(() => window.learningExportOpen.held, undefined, wait);
    const locked = (await locks()).held;
    const ownedA = locked.find(lock => lock.name === lockA);
    assert.ok(ownedA && locked.some(lock => lock.name === lockB && lock.clientId === ownedA.clientId),
      "the capture owns both locks while delivery of the real IDB open success is held");
    await back(page);
    await editorHas(page, first.starterCode);
    await waitForObservedState(async () => await canAcquire(lockA) && await canAcquire(lockB),
      "a peer can take both locks before the late IndexedDB open result is delivered");
    assert.equal(await page.evaluate(() => window.learningExportOpen.released), false);
    await catalogue(page);
  } finally {
    await holder.evaluate(() => window.releaseLearningTaskLock());
    await page.evaluate(() => window.learningExportOpen?.release());
  }
  await assertNoLateExport();

  const backup = await exported(page);
  assert.equal(downloads, 1, "only the new explicit download produced a file");
  assert.equal(backup.entries.find(entry => entry.taskId === first.id)?.progress?.lastPracticeAt, progress.lastPracticeAt);
});

test("learning delivery previews canonical same-profile progress as duplicates while retaining real conflicts", {timeout: 120_000}, async t => {
  const newContext = await browserFixture(t);
  const definitions = {tasks: [first, second]};
  const context = await newContext(definitions);
  const original = await context.newPage();
  await goto(original);
  await catalogue(original);
  await restore(original, payload([{taskId: first.id, drafts: [], progress: {attempted: true}}]));
  const initialProgress = (await readDocument(original, taskKey(first))).progress;
  assert.equal(initialProgress.attempted, true);
  assert.equal(initialProgress.lastPracticeAt, undefined, "the initial restore is attempted-only");
  assert.equal(initialProgress.completion, undefined);
  await back(original);
  await editorHas(original, first.starterCode);
  const started = await original.evaluate(() => Date.now());
  await button(original, "Run Code").click(wait);
  await results(original).getByText("Run completed", {exact: true}).waitFor(wait);
  await waitForObservedState(async () => (await readDocument(original, taskKey(first)))?.progress?.lastPracticeAt >= started,
    "Run adds a durable timestamp to the previously attempted-only task");
  const firstTime = (await readDocument(original, taskKey(first))).progress.lastPracticeAt;
  await select(original, second);
  const oldPass = await pass(original, second);
  await original.close();

  const changed = {...second, tests: [{args: ["Updated fixture input"], expected: "Updated fixture input"}]};
  definitions.tasks = [first, changed];
  const page = await cold(context, [[first, "In progress"], [changed, "In progress"]]);
  assert.deepEqual((await readDocument(page, taskKey(changed))).progress.completion, oldPass.completion,
    "the prior completion still exists in storage but belongs to the previous Test contract");
  const backup = await exported(page);
  assert.deepEqual(backup.entries.find(entry => entry.taskId === first.id)?.progress, {lastPracticeAt: firstTime});
  assert.deepEqual(backup.entries.find(entry => entry.taskId === changed.id)?.progress, {lastPracticeAt: oldPass.lastPracticeAt});
  const previewComparison = async (incoming, duplicates, conflicts) => {
    await preview(page, incoming);
    const comparison = page.getByRole("region", {name: "Learning backup preview", exact: true});
    await previewHeading(page).waitFor(wait);
    const fields = comparison.locator("dt");
    for (const [label, expected] of [["Additions", "None"], ["Duplicates", duplicates], ["Conflicts", conflicts]]) {
      const value = fields.filter({hasText: new RegExp(`^${label}$`)}).locator("xpath=following-sibling::dd[1]");
      await value.waitFor(wait);
      assert.deepEqual((await value.textContent()).split(", ").sort(), expected.split(", ").sort(),
        `preview shows the exact ${label.toLowerCase()}`);
    }
    assert.equal(await button(page, "Restore learning backup").isEnabled(), false, "the comparison has no writeable additions");
    await button(page, "Cancel").click(wait);
  };
  await previewComparison(backup, [first.id, changed.id].join(", "), "None");
  const different = {...backup, entries: backup.entries.map(entry =>
    entry.taskId === first.id ? {...entry, savedSolution: "// Real incoming saved-copy difference"} : entry)};
  await previewComparison(different, changed.id, first.id);

  await back(page);
  await select(page, changed);
  await editorHas(page, changed.starterCode);
  const pending = await testHeld(page, changed, false);
  await waitForObservedState(async () => {
    const {progress} = await readDocument(page, taskKey(changed));
    return Boolean(progress.pending?.id && progress.lastPracticeAt > oldPass.lastPracticeAt);
  }, "the new Test is pending durably with its own practice timestamp");
  await catalogue(page);
  const pendingExport = await exported(page);
  const pendingProgress = (await readDocument(page, taskKey(changed))).progress;
  assert.deepEqual(pendingExport.entries.find(entry => entry.taskId === changed.id)?.progress,
    {lastPracticeAt: pendingProgress.lastPracticeAt}, "the exported timestamp matches, but a file cannot carry a live pending attempt");
  await previewComparison(pendingExport, first.id, changed.id);
  await back(page);
  await deliver(page, pending);
  await committedPass(page, changed, changed.starterCode, pendingProgress.lastPracticeAt);
});

for (const theme of ["Light", "Khorne"]) {
  for (const {endpoint, awayLabel, reverseLabel} of [
    {endpoint: first, awayLabel: "Select next task", reverseLabel: "Select previous task"},
    {endpoint: learningThird, awayLabel: "Select previous task", reverseLabel: "Select next task"},
  ]) {
    test(`learning boundary ${theme}: ${awayLabel} then ${reverseLabel} returns to the endpoint during held recovery`, {timeout: 90_000}, async t => {
      const newContext = await browserFixture(t);
      const context = await newContext({tasks: [first, second, learningThird]});
      const page = await context.newPage();
      await goto(page);
      await editorHas(page, first.starterCode);

      const chooseTheme = page.getByRole("button", {name: /Choose theme.*current:/i});
      await chooseTheme.click(wait);
      await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: theme, exact: true}).click(wait);
      await page.locator(`[data-cattasks-theme='${theme.toLowerCase()}']`).waitFor({state: "visible", ...wait});

      // Give the reversal something observable to commit even if the endpoint never unmounts.
      await select(page, second);
      await waitForLearningPointer(page, second);
      await setFault(page, "put", {key: lastTaskKey, mode: "quota", once: true});
      await select(page, endpoint);
      await page.getByText("Last task kept in this tab.", {exact: true}).waitFor(wait);
      assert.equal(await countObserved(page, "putHits"), 1, "the setup denied the endpoint pointer once");
      assert.equal(await readDocument(page, lastTaskKey), second.id, "the durable pointer still records the earlier explicit selection");

      const endpointHeading = learningTaskHeading(page, endpoint);
      const pendingHeading = learningTaskHeading(page, second);
      await endpointHeading.waitFor({state: "visible", ...wait});
      await editorHas(page, endpoint.starterCode);
      const away = button(page, awayLabel);
      const reverse = button(page, reverseLabel);
      await away.waitFor({state: "visible", ...wait});
      await reverse.waitFor({state: "visible", ...wait});
      assert.equal(await away.isEnabled(), true, "the inward arrow is available at the committed endpoint");
      assert.equal(await reverse.isDisabled(), true, "the outward arrow starts disabled at the committed endpoint");

      await setFault(page, "get", {key: taskKey(second), mode: "hold", once: true});
      await away.click(wait);
      await waitForHeldRead(page);
      try {
        assert.equal(await countObserved(page, "getHits"), 1, "the inward arrow reaches the adjacent task's real recovery read");
        assert.equal(await endpointHeading.isVisible(), true, "the original task remains displayed while recovery waits");
        assert.equal(await pendingHeading.isVisible(), false, "the adjacent task has not opened");
        await afterLearningRender(page);
        assert.equal(await reverse.isEnabled(), true, "the opposite arrow enables while the adjacent read is still held");
        await reverse.click(wait);
        await waitForHeldRead(page);
        await afterLearningRender(page);
        assert.equal(await reverse.isDisabled(), true, "the reversal restores the endpoint boundary before the original read can complete");
      } finally {
        await releaseHeldRead(page);
      }

      await waitForLearningPointer(page, endpoint);
      await afterLearningRender(page);
      assert.equal(await endpointHeading.isVisible(), true, "the endpoint remains selected after recovery settles");
      await editorHas(page, endpoint.starterCode);
      assert.equal(await pendingHeading.isVisible(), false, "the released adjacent read does not take over the workspace");
      assert.equal(await away.isEnabled(), true, "the inward arrow remains available at the endpoint");
      assert.equal(await reverse.isDisabled(), true, "the outward arrow remains disabled at the endpoint");
      assert.equal(await readDocument(page, lastTaskKey), endpoint.id, "the durable pointer records the final explicit selection");
    });
  }
}

test("learning boundary expanded Continue preserves a deliberate keyboard focus move through recovery and rendered frames", {timeout: 90_000}, async t => {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const source = await context.newPage();
  await goto(source);
  await editorHas(source, first.starterCode);
  await select(source, second);
  await waitForLearningPointer(source, second);
  await source.close();

  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  const description = page.getByLabel("Task description", {exact: true});
  await description.filter({hasText: first.description}).waitFor({state: "visible", ...wait});
  const hideTask = page.getByRole("button", {name: "Hide task", exact: true});
  await hideTask.waitFor({state: "visible", ...wait});
  const continueTask = button(page, `Continue: ${second.title}`);
  await continueTask.focus(wait);
  assert.equal(await continueTask.and(page.locator(":focus")).count(), 1, "Continue owns focus before Enter");

  await setFault(page, "get", {key: taskKey(second), mode: "hold", once: true});
  await page.keyboard.press("Enter");
  await waitForHeldRead(page);
  const focusedHideTask = hideTask.and(page.locator(":focus-visible:visible"));
  try {
    assert.equal(await countObserved(page, "getHits"), 1, "Enter reaches the Continue target's real recovery read");
    assert.equal(await learningTaskHeading(page, first).isVisible(), true, "the initial task is still open during recovery");
    for (let step = 0; step < 24 && await focusedHideTask.count() === 0; step += 1) {
      await page.keyboard.press("Tab");
    }
    assert.equal(await focusedHideTask.count(), 1, "Tab deliberately moves keyboard focus to the visible Hide task control");
    await waitForHeldRead(page);
  } finally {
    await releaseHeldRead(page);
  }

  await learningTaskHeading(page, second).waitFor({state: "visible", ...wait});
  await description.filter({hasText: second.description}).waitFor({state: "visible", ...wait});
  await editorHas(page, second.starterCode);
  await continueTask.waitFor({state: "detached", ...wait});
  await afterLearningRender(page);
  assert.equal(await focusedHideTask.count(), 1, "the visible Hide task control retains keyboard focus after the new description renders and later animation frames run");
  assert.equal(await readDocument(page, lastTaskKey), second.id, "Continue preserves the durable target");
  assert.equal(await countObserved(page, "launches"), 0, "Continue starts no practice run");
});

async function tabToLearningControl(page, control, message) {
  const focused = control.and(page.locator(":focus"));
  for (let step = 0; step < 32 && await focused.count() === 0; step += 1) {
    await page.keyboard.press("Tab");
  }
  assert.equal(await focused.count(), 1, message);
}

async function keyboardRestoreFixture(t) {
  const newContext = await browserFixture(t);
  const context = await newContext();
  const page = await context.newPage();
  await goto(page);
  await editorHas(page, first.starterCode);
  await catalogue(page);
  const holder = await openInertPage(context, "/__learning-restore-keyboard-lock");
  const savedCopy = "// Built-in copy from keyboard-confirmed restore";
  const incoming = {...payload([
    {taskId: first.id, drafts: [], savedSolution: savedCopy},
    {taskId: custom.id, drafts: [], savedSolution: "// Custom copy from keyboard-confirmed restore"},
  ], [custom]), lastTaskId: custom.id};
  const commitKeys = ["v1", taskKey(first), taskKey(custom), lastTaskKey];
  const durableDocuments = () => Promise.all(commitKeys.map(key => readDocument(holder, key)));
  const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
  const restoreButton = button(page, "Restore learning backup");
  const before = await durableDocuments();

  await preview(page, incoming);
  await previewHeading(page).waitFor({state: "visible", ...wait});
  await waitForObservedState(() => restoreButton.isEnabled(wait), "the valid preview enables Restore");
  await search.focus(wait);
  assert.equal(await search.and(page.locator(":focus")).count(), 1, "the keyboard path starts in the catalogue search");
  await tabToLearningControl(page, restoreButton, "Tab reaches Restore in the valid preview");
  assert.deepEqual(await durableDocuments(), before, "keyboard navigation and preview publish no additions");
  return {page, holder, restoreButton, search, durableDocuments, before, savedCopy};
}

async function holdKeyboardRestore(page, holder, whilePending) {
  const key = draftKey(first);
  const lockState = () => holder.evaluate(async key => {
    const {held, pending} = await navigator.locks.query();
    return {
      held: held.filter(lock => lock.name === key).length,
      pending: pending.filter(lock => lock.name === key).length,
    };
  }, key);
  await holdTaskLock(holder, key);
  try {
    assert.deepEqual(await lockState(), {held: 1, pending: 0}, "the peer holds the task lock before confirmation");
    await page.keyboard.press("Enter");
    await waitForObservedState(async () => {
      const {held, pending} = await lockState();
      return held === 1 && pending === 1;
    }, "keyboard Enter queues one restore behind the peer lock");
    await afterLearningRender(page);
    await page.keyboard.press("Enter");
    await afterLearningRender(page);
    assert.deepEqual(await lockState(), {held: 1, pending: 1}, "a second Enter queues no duplicate restore while pending");
    await whilePending?.();
    assert.deepEqual(await lockState(), {held: 1, pending: 1}, "the same restore is still pending before release");
  } finally {
    await holder.evaluate(() => window.releaseLearningTaskLock());
  }
}

for (const {mode, nextKey} of [{mode: "quota", nextKey: "Enter"}, {mode: "abort", nextKey: "Escape"}]) {
  test(`learning restore keyboard ${mode} refusal keeps Restore operable for ${nextKey}`, {timeout: 90_000}, async t => {
    const {page, holder, restoreButton, durableDocuments, before, savedCopy} = await keyboardRestoreFixture(t);
    const nativeBefore = await nativeStorage(page);
    const hits = await countObserved(page, "putHits");
    await holdKeyboardRestore(page, holder, async () => {
      await setFault(page, "put", {key: taskKey(first), mode, once: true});
    });

    await page.waitForFunction(hits => window.learningFixture.putHits === hits + 1, hits, wait);
    await page.getByText(/(?:restore failed|could not restore|could not be restored|could not save)/i).first().waitFor(wait);
    await previewHeading(page).waitFor({state: "visible", ...wait});
    await waitForObservedState(() => restoreButton.isEnabled(wait), "the refused restore still offers confirmation");
    await afterLearningRender(page);
    assert.deepEqual(await durableDocuments(), before, `${mode} publishes no definitions, records or pointer`);
    assert.deepEqual(await nativeStorage(page), nativeBefore, `${mode} leaves native drafts and saved copies intact`);
    assert.equal(await restoreButton.and(page.locator(":focus")).count(), 1,
      "the enabled Restore owns focus after the delayed refusal has rendered");

    await page.keyboard.press(nextKey);
    await previewHeading(page).waitFor({state: "hidden", ...wait});
    if (nextKey === "Enter") {
      await page.getByText(/^Learning backup restored\.?$/).waitFor(wait);
      const backup = await exported(page);
      assert.equal(backup.entries.find(entry => entry.taskId === first.id)?.savedSolution, savedCopy,
        "Enter from recovered focus commits the exact saved copy");
      assert.equal(backup.lastTaskId, custom.id, "the retry commits the confirmable pointer");
    } else {
      await afterLearningRender(page);
      const input = page.getByLabel("Preview learning backup", {exact: true});
      assert.equal(await input.and(page.locator(":focus")).count(), 1, "Escape returns focus to the backup input");
      assert.equal(await input.isEnabled(), true, "the backup input is available after cancellation");
      assert.deepEqual(await durableDocuments(), before, "Escape leaves the refused backup uncommitted");
      assert.deepEqual(await nativeStorage(page), nativeBefore, "cancelling preserves native drafts and saved copies");
    }
    assert.equal(await countObserved(page, "launches"), 0, "the keyboard flow executes no task code");
  });
}

test("learning restore keyboard success preserves a deliberate move to catalogue search", {timeout: 90_000}, async t => {
  const {page, holder, search, durableDocuments, before, savedCopy} = await keyboardRestoreFixture(t);
  const hits = await countObserved(page, "putHits");
  // The existing fault fixture counts matching writes and forwards this mode to real IndexedDB.
  await setFault(page, "put", {key: taskKey(first), mode: "observe"});
  await holdKeyboardRestore(page, holder, async () => {
    await tabToLearningControl(page, search, "Tab deliberately moves focus to catalogue search during the held restore");
    assert.deepEqual(await durableDocuments(), before, "the held restore has published no additions");
  });

  await page.getByText(/^Learning backup restored\.?$/).waitFor(wait);
  await previewHeading(page).waitFor({state: "hidden", ...wait});
  await button(page, `Open ${custom.title}`).waitFor({state: "visible", ...wait});
  await afterLearningRender(page);
  assert.equal(await search.and(page.locator(":focus")).count(), 1,
    "catalogue search retains keyboard focus after success and the updated catalogue render");
  assert.equal(await countObserved(page, "putHits"), hits + 1, "the targeted record was written exactly once");
  const backup = await exported(page);
  assert.equal(backup.entries.find(entry => entry.taskId === first.id)?.savedSolution, savedCopy,
    "the held restore commits the exact saved copy");
  assert.equal(backup.lastTaskId, custom.id, "the held restore commits the confirmable pointer");
  assert.equal(await countObserved(page, "launches"), 0, "restore executes no task code");
});

test("learning restore keyboard denied conflict read preserves the deliberate search focus", {timeout: 90_000}, async t => {
  const {page, holder, restoreButton, search, durableDocuments, before} = await keyboardRestoreFixture(t);
  const reads = await countObserved(page, "localHits");
  const hits = await countObserved(page, "putHits");
  await setFault(page, "put", {key: taskKey(first), mode: "observe"});
  try {
    await holdKeyboardRestore(page, holder, async () => {
      await tabToLearningControl(page, search, "Tab moves focus to catalogue search before the denied recheck");
      await setFault(page, "localRead", draftKey(first));
    });

    await page.waitForFunction(reads => window.learningFixture.localHits > reads, reads, wait);
    await page.getByRole("region", {name: "Learning backup", exact: true})
      .getByRole("alert")
      .filter({hasText: /(?:restore failed|could not (?:be )?(?:read|restore|check)|unreadable|preview(?: the backup)? again)/i})
      .waitFor(wait);
    await afterLearningRender(page);
    assert.equal(await restoreButton.count() ? await restoreButton.isEnabled(wait) : false, false,
      "the unreadable destination invalidates the previously actionable confirmation");
    assert.equal(await search.and(page.locator(":focus")).count(), 1,
      "the rendered read denial preserves the deliberate search focus");
    assert.deepEqual(await durableDocuments(), before, "the denied recheck publishes no additions");
    assert.equal(await countObserved(page, "putHits"), hits, "the denied recheck makes no attempt to write the built-in record");
  } finally {
    await setFault(page, "localRead", null);
  }
});

test("learning restore keyboard changed preview preserves the deliberate search focus", {timeout: 90_000}, async t => {
  const {page, holder, restoreButton, search, durableDocuments, before} = await keyboardRestoreFixture(t);
  const peerDefinition = {...custom, title: "Learning C edited by peer"};
  let peerState;
  await holdKeyboardRestore(page, holder, async () => {
    // Use the inert peer to commit the same v1 definition conflict as the custom-import case.
    await openDocument(holder, "v1", JSON.stringify({version: 1, tasks: [peerDefinition]}), true);
    peerState = await durableDocuments();
    assert.notDeepEqual(peerState[0], before[0], "the peer's definition commits while confirmation is held");
    assert.deepEqual(peerState.slice(1), before.slice(1), "the peer changes only the custom definitions");
    await tabToLearningControl(page, search, "Tab moves focus to catalogue search before re-preview");
  });

  await page.getByText("Saved data changed. Review and confirm the updated additions.", {exact: true}).waitFor(wait);
  await previewHeading(page).waitFor({state: "visible", ...wait});
  await page.getByText(/Conflicts/i).first().waitFor(wait);
  await waitForObservedState(() => restoreButton.isEnabled(wait), "the remaining built-in addition can be reconfirmed");
  await afterLearningRender(page);
  assert.equal(await search.and(page.locator(":focus")).count(), 1, "the rendered changed preview preserves the deliberate search focus");
  assert.deepEqual(await durableDocuments(), peerState, "re-preview keeps the peer change without publishing any of the old confirmation");
});

for (const denyRead of [false, true]) {
  for (const moveToSearch of [true, false]) {
    const outcome = denyRead ? "file preview read denial" : "file preview success";
    const destination = moveToSearch ? "keeps deliberate Search focus" : `hands off to the ${denyRead ? "file chooser" : "preview heading"}`;
    test(`learning preparation keyboard ${outcome} ${destination}`, {timeout: 90_000}, async t => {
      const newContext = await browserFixture(t);
      const context = await newContext();
      const page = await context.newPage();
      await goto(page);
      await editorHas(page, first.starterCode);
      await catalogue(page);
      await rowStatus(page, second, "Not started");
      const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
      const chooser = page.getByLabel("Preview learning backup", {exact: true});
      const focus = page.locator(":focus");
      const heading = previewHeading(page);
      const restoreButton = button(page, "Restore learning backup");
      const incoming = payload([{taskId: second.id, drafts: [], savedSolution: "// Independent small copy"}]);
      const localReads = await countObserved(page, "localHits");

      await tabToLearningControl(page, chooser, "Tab reaches the file chooser before selecting a valid backup");
      await setFault(page, "get", {key: taskKey(second), mode: "hold", once: true});
      await preview(page, incoming);
      await waitForHeldRead(page);
      try {
        assert.equal(await chooser.and(focus).count(), 1, "the chooser still owns focus while its destination read is held");
        assert.equal(await heading.count(), 0, "the held read has not rendered a preview");
        if (moveToSearch) {
          await tabToLearningControl(page, search, "Tab deliberately moves focus to Search while file preview is pending");
        }
        if (denyRead) await setFault(page, "localRead", draftKey(second));
      } finally {
        await releaseHeldRead(page);
      }

      try {
        if (denyRead) {
          await page.waitForFunction(localReads => window.learningFixture.localHits > localReads, localReads, wait);
          await page.getByRole("region", {name: "Learning backup", exact: true})
            .getByRole("alert")
            .filter({hasText: /(?:could not (?:be )?(?:read|preview|check)|unreadable)/i})
            .waitFor({state: "visible", ...wait});
          assert.equal(await restoreButton.count() ? await restoreButton.isEnabled(wait) : false, false,
            "a denied preparation read cannot enable Restore");
          assert.equal(await chooser.isEnabled(wait), true, "the file chooser permits retry after denial");
        } else {
          await heading.waitFor({state: "visible", ...wait});
          await waitForObservedState(() => restoreButton.isEnabled(wait), "successful preparation enables Restore");
        }
        await afterLearningRender(page);
        if (moveToSearch) {
          assert.equal(await search.and(focus).count(), 1, `Search retains deliberately moved keyboard focus after ${outcome} renders`);
          await page.keyboard.press("b");
          assert.equal(await search.evaluate(input => input.value), "b", "keyboard input still reaches Search");
        } else {
          const expected = denyRead ? chooser : heading;
          assert.equal(await expected.and(focus).count(), 1, `the ${denyRead ? "chooser" : "preview heading"} owns focus after ${outcome} renders`);
        }
      } finally {
        if (denyRead) await setFault(page, "localRead", null);
      }
    });
  }
}

for (const moveToSearch of [true, false]) {
  const destination = moveToSearch ? "keeps deliberate Search focus" : "hands off to the export heading";
  test(`learning preparation keyboard export success ${destination}`, {timeout: 90_000}, async t => {
    const newContext = await browserFixture(t);
    const context = await newContext();
    const page = await context.newPage();
    await goto(page);
    await editorHas(page, first.starterCode);
    await catalogue(page);
    const holder = await openInertPage(context, "/__learning-export-lock");
    const key = draftKey(second);
    const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
    const exportButton = button(page, "Export learning backup");
    const heading = exportHeading(page);
    const focus = page.locator(":focus");
    const exportQueued = () => holder.evaluate(async key => {
      const {held, pending} = await navigator.locks.query();
      return held.some(lock => lock.name === key) && pending.some(lock => lock.name === key);
    }, key);

    await tabToLearningControl(page, exportButton, "Tab reaches Export before keyboard activation");
    await holdTaskLock(holder, key);
    try {
      assert.equal(await exportQueued(), false, "no read is queued on the held lock before keyboard activation");
      await page.keyboard.press("Enter");
      await waitForObservedState(exportQueued, "Enter queues the export read behind the held task lock");
      assert.equal(await exportButton.and(focus).count(), 1, "Export still owns focus while preparation is pending");
      assert.equal(await heading.count(), 0, "the held read has not rendered an export preview");
      if (moveToSearch) {
        await tabToLearningControl(page, search, "Tab deliberately moves focus to Search while export preparation is pending");
      }
      assert.equal(await exportQueued(), true, "the export read is still pending before release");
    } finally {
      await holder.evaluate(() => window.releaseLearningTaskLock());
    }

    await heading.waitFor({state: "visible", ...wait});
    const download = button(page, "Download learning backup");
    await download.waitFor({state: "visible", ...wait});
    assert.equal(await download.isEnabled(wait), true, "successful preparation offers a download");
    await afterLearningRender(page);
    if (moveToSearch) {
      assert.equal(await search.and(focus).count(), 1, "Search retains deliberately moved keyboard focus after export preview renders");
      await page.keyboard.press("b");
      assert.equal(await search.evaluate(input => input.value), "b", "keyboard input still reaches Search");
    } else {
      assert.equal(await heading.and(focus).count(), 1, "the export heading receives focus after successful preparation renders");
    }
  });
}
