const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43850";
const catalog = {
  version: 1,
  tasks: [
    {id: "race", title: "Tortoise race", description: "Find when B catches A.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["race"], expected: "race"}]},
    {id: "digitize", title: "Array sum", description: "Add all numbers in an array.", entryPoint: "echo", starterCode: "function echo(value) { return value; }\n// Array starter", solution: "function echo(value) { return value; }", tests: [{args: ["array"], expected: "array"}]},
  ],
};

const [firstTask, secondTask] = catalog.tasks;
const currentKey = `cattasks:task-draft:v2:${secondTask.id}`;
const legacyKey = `cattasks:task-draft:v1:${secondTask.id}`;
const browserTimeout = 60_000;
const assertionTimeout = 8_000;

async function catalogueContext(t, catalogRequests = []) {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const diagnostics = [];
  let context;
  t.after(async () => {
    try {
      assert.deepEqual(diagnostics, [], "all fixture pages are free of console, page and network errors");
    } finally {
      try {
        await context?.close();
      } finally {
        await browser.close();
      }
    }
  });
  context = await browser.newContext({viewport: {width: 1440, height: 1000}, reducedMotion: "reduce"});
  context.on("page", page => {
    page.on("console", message => { if (message.type() === "error") diagnostics.push(message.text()); });
    page.on("pageerror", error => diagnostics.push(error.message));
    page.on("requestfailed", request => diagnostics.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
    page.on("response", response => { if (response.status() >= 400) diagnostics.push(`${response.status()} ${response.url()}`); });
  });
  await context.route(new URL("/task-catalog.v1.json", baseUrl).href, async route => {
    assert.equal(route.request().method(), "GET", "the fixture only serves the catalogue GET boundary");
    catalogRequests.push(route.request().url());
    await route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
  });
  return context;
}

async function loadWorkspace(page) {
  assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200);
  await expectActiveDraft(page, firstTask.starterCode);
}

async function reloadWorkspace(page, expected = firstTask.starterCode) {
  // Finish Monaco's in-flight worker startup before replacing the document.
  await page.waitForFunction(async () => {
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const monaco = window.monaco;
    const model = monaco?.editor.getEditors().find(editor => editor.getDomNode()?.contains(input))?.getModel();
    if (!model) return false;
    const connect = await monaco.languages.typescript.getJavaScriptWorker();
    const worker = await connect(model.uri);
    return Array.isArray(await worker.getSyntacticDiagnostics(model.uri.toString()));
  }, undefined, {timeout: 10_000});
  assert.equal((await page.reload({waitUntil: "domcontentloaded"}))?.status(), 200);
  await expectActiveDraft(page, expected);
}

function taskAction(page, task) {
  return page.getByRole("button", {name: `Open ${task.title}`, exact: true});
}

async function showCatalogue(page) {
  await page.getByRole("button", {name: "All tasks", exact: true}).click();
  await page.getByRole("radio", {name: "All statuses", exact: true}).check();
  await taskAction(page, firstTask).waitFor({state: "visible"});
  await taskAction(page, secondTask).waitFor({state: "visible"});
}

function taskStatus(page, task, status) {
  const row = page.getByRole("listitem").filter({has: taskAction(page, task)});
  return row.getByText(status, {exact: true});
}

async function expectSecondStatus(page, expected) {
  await taskStatus(page, secondTask, expected).waitFor({state: "visible", timeout: assertionTimeout});
}

async function expectSecondStatusFilters(page, expected) {
  await expectSecondStatus(page, expected);
  await page.getByRole("radio", {name: "Not started", exact: true}).check();
  await taskStatus(page, firstTask, "Not started").waitFor({state: "visible", timeout: assertionTimeout});
  assert.equal(await taskAction(page, secondTask).count(), expected === "Not started" ? 1 : 0, "Not started includes task 02 only when its row is Not started");

  await page.getByRole("radio", {name: "Completed", exact: true}).check();
  await page.getByText("No tasks match these filters.", {exact: true}).waitFor({state: "visible", timeout: assertionTimeout});
  assert.equal(await taskAction(page, secondTask).count(), 0, "task 02 is never Completed just from a draft or visit");

  await page.getByRole("radio", {name: "In progress", exact: true}).check();
  if (expected === "In progress") {
    await expectSecondStatus(page, "In progress");
  } else {
    await page.getByText("No tasks match these filters.", {exact: true}).waitFor({state: "visible", timeout: assertionTimeout});
  }
  assert.equal(await taskAction(page, firstTask).count(), 0, "In progress excludes the untouched first task");
  assert.equal(await taskAction(page, secondTask).count(), expected === "In progress" ? 1 : 0);

  await page.getByRole("radio", {name: "All statuses", exact: true}).check();
  await expectSecondStatus(page, expected);
}

async function expectActiveDraft(page, expected) {
  await page.getByLabel("User JavaScript code", {exact: true}).waitFor({state: "visible"});
  await page.waitForFunction(code => {
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const editor = window.monaco?.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
    return editor?.getModel()?.getValue() === code;
  }, expected, {timeout: assertionTimeout});
}

async function editDraft(page, previous, next) {
  await expectActiveDraft(page, previous);
  const edited = await page.getByLabel("User JavaScript code", {exact: true}).evaluate((input, {previous, next}) => {
    const editor = window.monaco?.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
    const model = editor?.getModel();
    if (model?.getValue() !== previous || editor.getOption(window.monaco.editor.EditorOption.readOnly)) return null;
    model.setValue(next);
    return model.getValue();
  }, {previous, next});
  assert.equal(edited, next, "the edit reaches the active Monaco model");
}

function autosaveMessage(page, text) {
  return page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: text});
}

async function waitForDurableCopies(page, ...drafts) {
  // The exact stored text keeps an old autosave announcement from satisfying a later edit.
  await page.waitForFunction(({key, taskId, drafts}) => {
    const record = JSON.parse(localStorage.getItem(key) ?? "null");
    if (record?.version !== 2 || record.taskId !== taskId) return false;
    const copies = [record.draft, ...(record.alternateDrafts ?? [])];
    return copies.length === drafts.length && drafts.every(draft => copies.includes(draft));
  }, {key: currentKey, taskId: secondTask.id, drafts}, {timeout: assertionTimeout});
}

async function showDraftVersions(page) {
  await page.getByText("Draft versions", {exact: true}).click({timeout: assertionTimeout});
  return page.getByRole("region", {name: /^Draft [0-9]+$/});
}

async function useDraft(page, regions, code) {
  const version = regions.filter({has: page.getByText(code, {exact: true})});
  const preview = version.locator("pre");
  await preview.waitFor({state: "visible", timeout: assertionTimeout});
  assert.equal(await preview.textContent(), code, "the recovery preview exposes the exact stored copy");
  await version.getByRole("button", {name: /^Use draft [0-9]+$/}).click();
}

async function openStorageWriter(context) {
  const page = await context.newPage();
  const url = new URL("/__draft-contract-legacy-writer", baseUrl).href;
  await page.route(url, route => route.fulfill({contentType: "text/html", body: "<!doctype html><title>Draft storage fixture</title>"}));
  assert.equal((await page.goto(url))?.status(), 200);
  return page;
}

async function holdDraftWrite(context, page, task) {
  const key = `cattasks:task-draft:v2:${encodeURIComponent(task.id)}`;
  const holder = await openStorageWriter(context);
  const held = await holder.evaluate(key => new Promise((resolve, reject) => {
    navigator.locks.request(key, {ifAvailable: true}, lock => {
      resolve(Boolean(lock));
      // Closing the inert page releases this lock without settling the application's write early.
      if (lock) return new Promise(() => {});
    }).catch(reject);
  }), key);
  assert.equal(held, true, `the fixture holds ${task.id}'s real draft write lock`);
  await page.bringToFront();
  return {holder, key};
}

async function expectQueuedDraft(page, key) {
  await autosaveMessage(page, "Saving draft…").waitFor({timeout: assertionTimeout});
  await page.waitForFunction(async key => {
    const {held, pending} = await navigator.locks.query();
    return held.some(lock => lock.name === key) && pending.some(lock => lock.name === key);
  }, key, {timeout: assertionTimeout});
}

function v2Draft(draft, alternateDrafts = []) {
  return JSON.stringify({
    version: 2, taskId: secondTask.id, draft, updatedAt: 1, alternateDrafts,
    draftRevisions: [draft, ...alternateDrafts].map((_, index) => `fixture-${index}`),
  });
}

async function setStoredDraft(writer, key, record) {
  await writer.evaluate(({key, record}) => {
    if (record === null) localStorage.removeItem(key);
    else localStorage.setItem(key, record);
  }, {key, record});
}

test("All tasks reflects successful Test completion through Run and invalidates it after an edit", {timeout: browserTimeout}, async t => {
  const catalogRequests = [];
  const context = await catalogueContext(t, catalogRequests);
  const page = await context.newPage();
  await loadWorkspace(page);

  const results = page.getByRole("tabpanel", {name: "Tests", exact: true});
  const passed = results.getByText("All tests passed: 1/1", {exact: true});
  await page.getByRole("button", {name: "Test solution"}).click();
  await passed.waitFor({state: "visible"});
  await showCatalogue(page);
  const currentRow = page.locator('li[aria-current="true"]');
  await currentRow.getByText(firstTask.title, {exact: true}).waitFor({state: "visible"});
  await currentRow.getByText("Completed", {exact: true}).waitFor({state: "visible"});
  await page.getByRole("radio", {name: "Completed", exact: true}).check();
  await currentRow.getByText(firstTask.title, {exact: true}).waitFor({state: "visible"});
  assert.equal(await taskAction(page, secondTask).count(), 0, "Completed excludes a not-started row");

  await page.getByRole("radio", {name: "All statuses", exact: true}).check();
  await taskAction(page, secondTask).click();
  await expectActiveDraft(page, secondTask.starterCode);
  await page.getByRole("button", {name: "Test solution"}).click();
  await passed.waitFor({state: "visible"});
  await showCatalogue(page);
  await taskStatus(page, secondTask, "Completed").waitFor({state: "visible"});
  await taskAction(page, firstTask).click();
  await expectActiveDraft(page, firstTask.starterCode);

  await page.getByRole("button", {name: "Run Code"}).click();
  await results.getByText("Run completed", {exact: true}).waitFor({state: "visible"});
  assert.match(await results.innerText(), /\bActual\b[\s\S]*race/, "Run completion records the selected entry-point's actual default-fixture result before navigation");
  await showCatalogue(page);
  await currentRow.getByText("Completed", {exact: true}).waitFor({state: "visible"});

  await page.getByRole("button", {name: "Back to task", exact: true}).click();
  const edited = firstTask.starterCode + "\n// changed";
  const {holder, key} = await holdDraftWrite(context, page, firstTask);
  try {
    const before = await page.evaluate(key => localStorage.getItem(key), key);
    await editDraft(page, firstTask.starterCode, edited);
    await expectQueuedDraft(page, key);
    await showCatalogue(page);
    await currentRow.getByText("In progress", {exact: true}).waitFor({state: "visible"});
    await taskStatus(page, secondTask, "Completed").waitFor({state: "visible"});

    // Filter membership must follow live code even while the saved completion is still on disk.
    await page.getByRole("radio", {name: "Completed", exact: true}).check();
    await taskStatus(page, secondTask, "Completed").waitFor({state: "visible"});
    assert.equal(await taskAction(page, firstTask).count(), 0, "the edited row leaves Completed before save settles");
    await page.getByRole("radio", {name: "In progress", exact: true}).check();
    await taskStatus(page, firstTask, "In progress").waitFor({state: "visible"});
    assert.equal(await taskAction(page, secondTask).count(), 0, "the other completed row stays outside In progress");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), before, "the status and filters changed while the autosave was still held");
    await page.getByRole("radio", {name: "All statuses", exact: true}).check();
  } finally {
    await holder.close();
  }

  await page.getByRole("button", {name: "Back to task", exact: true}).click();
  await autosaveMessage(page, "Draft saved automatically").waitFor();
  await page.getByRole("button", {name: "Test solution"}).click();
  await passed.waitFor({state: "visible"});
  await showCatalogue(page);
  await taskStatus(page, firstTask, "Completed").waitFor({state: "visible"});
  await page.getByRole("button", {name: "Back to task", exact: true}).click();
  await reloadWorkspace(page, edited);
  await showCatalogue(page);
  await taskStatus(page, firstTask, "Completed").waitFor({state: "visible"});
  await page.getByRole("radio", {name: "Completed", exact: true}).check();
  await taskStatus(page, firstTask, "Completed").waitFor({state: "visible"});
  await taskStatus(page, secondTask, "Completed").waitFor({state: "visible"});

  const catalogueUrl = new URL("/task-catalog.v1.json", baseUrl).href;
  assert.deepEqual(catalogRequests, [catalogueUrl, catalogueUrl]);
});

test("All tasks shows task 02's real autosave after reload before and after its first visit", {timeout: browserTimeout}, async t => {
  const context = await catalogueContext(t);
  const page = await context.newPage();
  await loadWorkspace(page);
  await showCatalogue(page);
  await expectSecondStatusFilters(page, "Not started");
  await taskAction(page, secondTask).click();
  const draft = "// Autosaved task 02\n" + secondTask.starterCode;
  const {holder, key} = await holdDraftWrite(context, page, secondTask);
  try {
    await editDraft(page, secondTask.starterCode, draft);
    await expectQueuedDraft(page, key);
    await showCatalogue(page);
    await expectSecondStatusFilters(page, "In progress");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null, "the untouched task joins In progress before it has any durable draft");
  } finally {
    await holder.close();
  }
  await page.getByRole("button", {name: "Back to task", exact: true}).click();
  await waitForDurableCopies(page, draft);
  await autosaveMessage(page, "Draft saved automatically").waitFor();
  const stored = await page.evaluate(key => localStorage.getItem(key), currentKey);

  await reloadWorkspace(page);
  const modelsBefore = await page.evaluate(() => window.monaco.editor.getModels().map(model => model.uri.toString()).sort());
  assert.ok(modelsBefore.length > 0, "the first task's Monaco model is already observable before opening All tasks");
  await showCatalogue(page);
  await expectSecondStatusFilters(page, "In progress");
  const modelsAfter = await page.evaluate(() => window.monaco.editor.getModels().map(model => model.uri.toString()).sort());
  assert.deepEqual(modelsAfter, modelsBefore, "the catalogue projects the unvisited saved draft without loading a Monaco model for it");

  await taskAction(page, secondTask).click();
  await expectActiveDraft(page, draft);
  await showCatalogue(page);
  await expectSecondStatusFilters(page, "In progress");
  assert.equal(await page.evaluate(key => localStorage.getItem(key), currentKey), stored, "reading and revisiting a draft leaves its durable bytes unchanged");

  // Without a practice attempt, blank and exact starter text are both Not started.
  for (const [previous, next, status] of [
    [draft, "", "Not started"],
    ["", draft, "In progress"],
    [draft, secondTask.starterCode, "Not started"],
  ]) {
    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    await editDraft(page, previous, next);
    await showCatalogue(page);
    await expectSecondStatusFilters(page, status);
  }
});

// Background tabs can spend about two seconds per pointer action on Playwright's stability check.
test("All tasks updates after a pristine visit and keeps both tabs' drafts recoverable", {timeout: 90_000}, async t => {
  const context = await catalogueContext(t);
  const tabA = await context.newPage();
  await loadWorkspace(tabA);
  await showCatalogue(tabA);
  await expectSecondStatusFilters(tabA, "Not started");
  await taskAction(tabA, secondTask).click();
  await expectActiveDraft(tabA, secondTask.starterCode);
  await showCatalogue(tabA);
  await expectSecondStatusFilters(tabA, "Not started");
  await taskAction(tabA, firstTask).click();
  await expectActiveDraft(tabA, firstTask.starterCode);
  await showCatalogue(tabA);

  const tabB = await context.newPage();
  await loadWorkspace(tabB);
  await showCatalogue(tabB);
  await taskAction(tabB, secondTask).click();
  const draftB = "// Independent draft in tab B\n" + secondTask.starterCode;
  await editDraft(tabB, secondTask.starterCode, draftB);
  await waitForDurableCopies(tabB, draftB);
  await autosaveMessage(tabB, "Draft saved automatically").waitFor();
  await expectSecondStatusFilters(tabA, "In progress");

  await editDraft(tabB, draftB, secondTask.starterCode);
  await waitForDurableCopies(tabB, secondTask.starterCode);
  await expectSecondStatusFilters(tabA, "Not started");

  // Hydrate another tab from the saved starter before B saves meaningful code again.
  const hydratedTab = await context.newPage();
  await loadWorkspace(hydratedTab);
  await showCatalogue(hydratedTab);
  await taskAction(hydratedTab, secondTask).click();
  await expectActiveDraft(hydratedTab, secondTask.starterCode);
  await autosaveMessage(hydratedTab, "Draft saved automatically").waitFor({timeout: assertionTimeout});
  await showCatalogue(hydratedTab);
  await expectSecondStatus(hydratedTab, "Not started");
  await taskAction(hydratedTab, secondTask).click();

  await editDraft(tabB, secondTask.starterCode, draftB);
  await waitForDurableCopies(tabB, draftB);
  await expectSecondStatusFilters(tabA, "In progress");

  const hydratedRecovery = await showDraftVersions(hydratedTab);
  const foreignPreview = hydratedRecovery.locator("pre");
  await foreignPreview.waitFor({state: "visible", timeout: assertionTimeout});
  assert.equal(await foreignPreview.textContent(), draftB, "the hydrated tab exposes B's exact new draft for recovery");
  const recoverForeign = hydratedRecovery.getByRole("button", {name: /^Use draft [0-9]+$/});
  assert.equal(await recoverForeign.isDisabled(), false, "the hydrated tab can explicitly recover B's draft");
  await expectActiveDraft(hydratedTab, secondTask.starterCode);
  await showCatalogue(hydratedTab);
  await expectSecondStatusFilters(hydratedTab, "Not started");

  const originalB = await tabB.evaluate(key => localStorage.getItem(key), currentKey);
  // Use real sibling-tab storage events while A has only a pristine visit in this session.
  await setStoredDraft(tabB, currentKey, null);
  await expectSecondStatus(tabA, "Not started");
  await setStoredDraft(tabB, currentKey, originalB);
  await expectSecondStatus(tabA, "In progress");
  await tabB.evaluate(() => localStorage.clear());
  await expectSecondStatus(tabA, "Not started");
  await setStoredDraft(tabB, currentKey, originalB);
  await expectSecondStatusFilters(tabA, "In progress");

  await taskAction(tabA, secondTask).click();
  await expectActiveDraft(tabA, secondTask.starterCode);
  assert.equal(await tabA.evaluate(key => localStorage.getItem(key), currentKey), originalB, "visiting leaves B's durable version untouched");
  const availableInA = await showDraftVersions(tabA);
  const previewB = availableInA.locator("pre");
  await previewB.waitFor({state: "visible", timeout: assertionTimeout});
  assert.equal(await previewB.textContent(), draftB, "A can read B's exact text without applying it");
  await expectActiveDraft(tabA, secondTask.starterCode);
  await useDraft(tabA, availableInA, draftB);
  await expectActiveDraft(tabA, draftB);
  assert.equal(await tabA.evaluate(key => localStorage.getItem(key), currentKey), originalB, "Use draft restores text without rewriting its shared record");

  const draftA = "// Independent draft in tab A\n" + secondTask.starterCode;
  await editDraft(tabA, draftB, draftA);
  await waitForDurableCopies(tabA, draftB, draftA);
  await autosaveMessage(tabA, "Draft conflict: multiple versions are saved.").waitFor();
  await expectActiveDraft(tabB, draftB);

  await reloadWorkspace(tabA);
  await showCatalogue(tabA);
  await expectSecondStatusFilters(tabA, "In progress");
  await taskAction(tabA, secondTask).click();
  await expectActiveDraft(tabA, draftA);
  const recovered = await showDraftVersions(tabA);
  assert.deepEqual((await recovered.locator("pre").allTextContents()).sort(), [draftA, draftB].sort(), "both exact copies remain available after reload");
  await useDraft(tabA, recovered, draftB);
  await expectActiveDraft(tabA, draftB);
});

test("All tasks follows the preferred draft and v1 fallback, and reverses progress when storage changes", {timeout: browserTimeout}, async t => {
  const context = await catalogueContext(t);
  const writer = await openStorageWriter(context);
  const page = await context.newPage();
  const preferred = "// Preferred v2 copy\n" + secondTask.starterCode;
  const legacy = "// Legacy fallback\n" + secondTask.starterCode;
  const legacyRecord = JSON.stringify({version: 1, taskId: secondTask.id, draft: legacy, updatedAt: 1});
  await setStoredDraft(writer, legacyKey, legacyRecord);
  await setStoredDraft(writer, currentKey, v2Draft(secondTask.starterCode, [preferred]));
  await loadWorkspace(page);

  await showCatalogue(page);
  await expectSecondStatus(page, "Not started");
  await taskAction(page, secondTask).click();
  await expectActiveDraft(page, secondTask.starterCode);
  await useDraft(page, await showDraftVersions(page), preferred);
  await expectActiveDraft(page, preferred);
  await reloadWorkspace(page);
  await showCatalogue(page);
  await expectSecondStatus(page, "In progress");
  await taskAction(page, secondTask).click();
  await expectActiveDraft(page, preferred);

  await reloadWorkspace(page);
  await showCatalogue(page);
  await expectSecondStatus(page, "In progress");
  // Starter-only v2 masks the legacy copy until the v2 record is removed.
  await setStoredDraft(writer, currentKey, v2Draft(secondTask.starterCode));
  await expectSecondStatus(page, "Not started");
  await setStoredDraft(writer, currentKey, null);
  await expectSecondStatus(page, "In progress");
  await setStoredDraft(writer, legacyKey, null);
  await expectSecondStatus(page, "Not started");

  for (const rejected of [v2Draft(""), v2Draft(" \t\n"), "{malformed JSON"]) {
    await setStoredDraft(writer, currentKey, v2Draft(preferred));
    await expectSecondStatus(page, "In progress");
    await setStoredDraft(writer, currentKey, rejected);
    await expectSecondStatus(page, "Not started");
  }
  await setStoredDraft(writer, legacyKey, legacyRecord);
  await expectSecondStatusFilters(page, "In progress");
  await taskAction(page, secondTask).click();
  await expectActiveDraft(page, legacy);
});

test("All tasks uses live work when draft reads or writes are denied", {timeout: browserTimeout}, async t => {
  const context = await catalogueContext(t);
  const writer = await openStorageWriter(context);
  const page = await context.newPage();
  const foreign = "// A durable foreign copy\n" + secondTask.starterCode;
  const live = "// Unsaved live work\n" + secondTask.starterCode;
  await setStoredDraft(writer, currentKey, v2Draft(foreign));
  await page.addInitScript(({origin, keys}) => {
    if (location.origin !== origin || window.top !== window) return;
    const {getItem, setItem} = Storage.prototype;
    Storage.prototype.getItem = function (key) {
      if (this === localStorage && keys.includes(key)) throw new DOMException("Draft read denied", "SecurityError");
      return getItem.call(this, key);
    };
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && keys.includes(key)) throw new DOMException("Draft write denied", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
    window.addEventListener("contract:restore-draft-reads", () => {
      Storage.prototype.getItem = getItem;
    }, {once: true});
  }, {origin: new URL(baseUrl).origin, keys: [currentKey, legacyKey]});

  await loadWorkspace(page);
  await showCatalogue(page);
  await expectSecondStatusFilters(page, "Not started");
  await taskAction(page, secondTask).click();
  await expectActiveDraft(page, secondTask.starterCode);
  await autosaveMessage(page, "Draft kept in this tab.").waitFor();
  await editDraft(page, secondTask.starterCode, live);
  await showCatalogue(page);
  await expectSecondStatusFilters(page, "In progress");
  await taskAction(page, secondTask).click();
  await expectActiveDraft(page, live);

  await page.evaluate(() => window.dispatchEvent(new Event("contract:restore-draft-reads")));
  const foreignStarter = v2Draft(secondTask.starterCode);
  await setStoredDraft(writer, currentKey, foreignStarter);
  const previews = (await showDraftVersions(page)).locator("pre");
  const alternate = previews.and(page.getByText(secondTask.starterCode, {exact: true}));
  await alternate.waitFor({state: "visible", timeout: assertionTimeout});
  assert.equal(await alternate.textContent(), secondTask.starterCode, "A receives the now-readable external starter without replacing its unsaved code");
  await expectActiveDraft(page, live);
  await showCatalogue(page);
  await expectSecondStatusFilters(page, "In progress");
  assert.equal(await writer.evaluate(key => localStorage.getItem(key), currentKey), foreignStarter, "the write fault leaves the durable foreign copy unchanged");
});
