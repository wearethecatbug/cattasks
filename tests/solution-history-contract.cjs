const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const test = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {selectTaskFromCatalogue} = require("./helpers/catalogue-selection.cjs");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43852";
const catalogUrl = new URL("/task-catalog.v1.json", baseUrl).href;
const fixtureUrl = new URL("/__solution-history-fixture", baseUrl).href;
const wait = {timeout: 10_000};
const starter = "function echo(value) { return value; }";
const draft = note => `${starter}\n// ${note}`;
const task = (id, title) => ({id, title, description: "Inert version history fixture.", entryPoint: "echo",
  starterCode: starter, solution: starter, tests: [{args: [title], expected: title}]});
const first = task("race", "History fixture A");
const second = task("digitize", "History fixture B");
const savedKey = definition => `cattasks:saved-solution:v1:${encodeURIComponent(definition.id)}`;
const editorLabel = "User JavaScript code";
const button = (area, name) => area.getByRole("button", {name, exact: true});
const savedPanel = page => page.getByRole("region", {name: "Saved solution", exact: true});
const history = page => page.getByRole("region", {name: "Version history", exact: true});
const selector = page => history(page).getByLabel("Previous version", {exact: true});
const savedCode = page => savedPanel(page).getByLabel("Saved solution code", {exact: true});
const previousCode = page => history(page).getByLabel("Previous version code", {exact: true});
const currentCode = page => history(page).getByLabel("Current draft code", {exact: true});
const ownershipConflict = page => page.getByRole("alert").or(page.getByRole("status"))
  .filter({hasText: /\b(?:owner(?:ship)?|source|catalog(?:ue)?|built[- ]in)\b|belongs to|(?:another|different) task/i}).first();

async function fixture(t, readCatalog = () => ({version: 1, tasks: [first, second]})) {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  let context;
  t.after(async () => {
    try { await context?.close(); }
    finally { await browser.close(); }
  });
  context = await browser.newContext({viewport: {width: 1280, height: 900}, reducedMotion: "reduce"});
  const diagnostics = {console: [], page: [], requests: [], responses: [], writes: []};
  // The isolated launcher supplies local replay of real Monaco assets, including the language worker.
  await context.route(catalogUrl, route => route.fulfill({json: readCatalog()}));
  await context.route(fixtureUrl, route => route.fulfill({contentType: "text/html", body: "<!doctype html><title>History fixture</title>"}));
  context.on("page", page => {
    page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
    page.on("pageerror", error => diagnostics.page.push(error.message));
    page.on("requestfailed", request => diagnostics.requests.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText}`));
    page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });
    page.on("request", request => { if (!["GET", "HEAD"].includes(request.method())) diagnostics.writes.push(`${request.method()} ${request.url()}`); });
  });
  return {context, assertClean: () => assert.deepEqual(diagnostics,
    {console: [], page: [], requests: [], responses: [], writes: []}, "the browser flow has no diagnostics or network writes")};
}

async function openApp(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(wait.timeout);
  assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200);
  return page;
}

async function openPanel(page) {
  if (!await savedPanel(page).isVisible()) await page.getByRole("button", {name: /^My solution/}).click();
  await savedPanel(page).waitFor({state: "visible", ...wait});
  await history(page).waitFor({state: "visible", ...wait});
}

async function importAndOpenTask(page, custom) {
  await button(page, "All tasks").click();
  await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible", ...wait});
  await page.getByRole("searchbox", {name: "Search tasks", exact: true}).fill("");
  const importFile = page.getByLabel("Import tasks JSON")
    .and(page.locator('input[type="file"][accept="application/json"]:enabled'));
  await importFile.setInputFiles({name: "history-source-fixture.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({version: 1, tasks: [custom]}))});
  const imported = page.locator("main ul > li").filter({has: page.getByRole("heading", {name: custom.title, exact: true})});
  await imported.waitFor({state: "visible", ...wait});
  await imported.getByRole("button", {name: /^Open(?: |$)/}).click();
  await page.getByRole("heading", {level: 1, name: custom.title, exact: true}).waitFor({state: "visible", ...wait});
}

async function expectCode(locator, expected, caption) {
  await locator.waitFor({state: "visible", ...wait});
  const deadline = performance.now() + wait.timeout;
  let actual = await locator.textContent(wait);
  while (actual !== expected && performance.now() < deadline) {
    await delay(50);
    actual = await locator.textContent({timeout: Math.max(1, deadline - performance.now())});
  }
  if (expected.length > 2_000) {
    assert.equal(actual?.length, expected.length, `${caption}: UTF-16 length`);
    assert.equal(actual === expected, true, caption);
  } else {
    assert.equal(actual, expected, caption);
  }
}

function isEditableCode(locator) {
  return locator.evaluate(node => node.isContentEditable ||
    ((node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) && !node.readOnly && !node.disabled));
}

async function editorHas(page, code) {
  await page.getByLabel(editorLabel, {exact: true}).waitFor({state: "visible", ...wait});
  await page.waitForFunction(({editorLabel, code}) => {
    const input = [...document.querySelectorAll("textarea")].find(node => node.getAttribute("aria-label") === editorLabel);
    const editor = window.monaco?.editor.getEditors().find(item => item.getDomNode()?.contains(input));
    return editor?.getModel()?.getValue() === code;
  }, {editorLabel, code}, wait);
}

async function reloadApp(page, live) {
  await editorHas(page, live);
  await page.waitForFunction(async editorLabel => {
    const input = [...document.querySelectorAll("textarea")].find(node => node.getAttribute("aria-label") === editorLabel);
    const monaco = window.monaco;
    const editor = monaco?.editor.getEditors().find(item => item.getDomNode()?.contains(input));
    const model = editor?.getModel();
    if (!model) return false;
    const connect = await monaco.languages.typescript.getJavaScriptWorker();
    const worker = await connect(model.uri);
    return Array.isArray(await worker.getSyntacticDiagnostics(model.uri.toString()));
  }, editorLabel, {timeout: 15_000});
  assert.equal((await page.reload({waitUntil: "domcontentloaded"}))?.status(), 200);
}

async function edit(page, from, to) {
  await editorHas(page, from);
  const input = page.getByLabel(editorLabel, {exact: true});
  const actual = await input.evaluate((node, {from, to}) => {
    const editor = window.monaco.editor.getEditors().find(item => item.getDomNode()?.contains(node));
    const model = editor?.getModel();
    if (!model || model.getValue() !== from || editor.getOption(window.monaco.editor.EditorOption.readOnly)) {
      throw new Error("Expected the editable inert Monaco model before replacing its text");
    }
    model.setValue(to);
    return model.getValue();
  }, {from, to});
  assert.equal(actual, to, "the editor receives the intended inert draft");
}

function confirmation(page, accept) {
  return page.waitForEvent("dialog", wait).then(async dialog => {
    const result = {type: dialog.type(), message: dialog.message()};
    if (accept) await dialog.accept();
    else await dialog.dismiss();
    assert.equal(result.type, "confirm", "the action requests explicit confirmation");
    assert.match(result.message, /\S/, "the confirmation identifies a user-facing action");
    return result.message;
  });
}

async function confirm(page, action, accept) {
  const [message] = await Promise.all([confirmation(page, accept), action.click()]);
  return message;
}

async function saved(page, definition, expected) {
  await page.waitForFunction(({key, expected}) => localStorage.getItem(key) === expected,
    {key: savedKey(definition), expected}, wait);
  await page.getByRole("status").filter({hasText: "Solution saved."}).waitFor(wait);
}

async function manualCopy(page, definition) {
  return page.evaluate(key => localStorage.getItem(key), savedKey(definition));
}

async function save(page, definition, expected) {
  await confirm(page, button(savedPanel(page), "Save current code"), true);
  await saved(page, definition, expected);
}

async function emptyHistory(page) {
  assert.equal(await selector(page).locator("option[value]:not([value=''])").count(), 0, "history has no previous versions");
  assert.equal(await previousCode(page).isVisible(), false, "history exposes no previous code");
}

async function versions(page, texts) {
  const select = selector(page);
  await select.waitFor({state: "visible", ...wait});
  const values = await select.locator("option").evaluateAll(options => options.map(option => option.value).filter(Boolean));
  assert.equal(values.length, texts.length, "one selectable version exists for each expected prior text");
  assert.equal(new Set(values).size, texts.length, "the selectable versions have distinct identities");
  for (const [index, value] of values.entries()) {
    await select.selectOption(value);
    await expectCode(previousCode(page), texts[index], `previous version ${index + 1} has exact text, newest first`);
  }
}

async function localState(page) {
  return page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map(key => [key, localStorage.getItem(key)])));
}

async function seedFromPeer(context, copies) {
  const peer = await context.newPage();
  assert.equal((await peer.goto(fixtureUrl))?.status(), 200);
  await peer.evaluate(copies => {
    for (const [key, text] of copies) localStorage.setItem(key, text);
  }, copies);
  return peer;
}

function exactTextInStorage(raw, text) {
  if (raw === text) return true;
  try {
    const contains = value => value === text || (value !== null && typeof value === "object" && Object.values(value).some(contains));
    return contains(JSON.parse(raw));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

async function restoreBackup(page, entries, tasks = []) {
  const payload = {customTasks: {version: 1, tasks}, entries};
  const checksum = createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
  await restoreBackupText(page, JSON.stringify({format: "cattasks-learning", version: 1, checksum, payload}));
}

async function restoreBackupText(page, text) {
  await button(page, "All tasks").click();
  await page.getByLabel("Preview learning backup", {exact: true}).setInputFiles({name: "history.learning.json", mimeType: "application/json",
    buffer: Buffer.from(text)});
  await page.getByRole("heading", {name: "Learning backup preview", exact: true}).waitFor(wait);
  await button(page, "Restore learning backup").click();
  await page.getByText(/^Learning backup restored\.?$/).waitFor(wait);
  await button(page, "Back to task").click();
}

async function exportBackup(page) {
  await button(page, "All tasks").click();
  await button(page, "Export learning backup").click();
  await page.getByRole("heading", {name: "Learning backup export preview", exact: true}).waitFor(wait);
  return downloadBackup(page);
}

async function downloadBackup(page) {
  const [download] = await Promise.all([page.waitForEvent("download", wait), button(page, "Download learning backup").click()]);
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

test("CatTasks solution history keeps exact imported and empty copies and restores only the draft", {timeout: 90_000}, async t => {
  const legacy = task("legacy-history", "History fixture legacy");
  const readCatalog = () => ({version: 1, tasks: [first, second, legacy]});
  const {context, assertClean} = await fixture(t, readCatalog);
  await seedFromPeer(context, [[savedKey(legacy), ""]]);
  const page = await openApp(context);
  const earlier = `${starter}\r\n// Keep " \\ 🐈\n// trailing spaces  \r\n`;
  await restoreBackup(page, [{taskId: first.id, drafts: [], savedSolution: earlier}, {taskId: second.id, drafts: [], savedSolution: ""}]);
  await editorHas(page, starter);
  const manual = draft("manually saved replacement");
  const live = draft("unsaved comparison draft");
  await edit(page, starter, manual);
  await openPanel(page);
  await expectCode(savedCode(page), earlier, "the earlier copy is read from the imported backup");
  assert.equal(await manualCopy(page, first), null, "the imported copy has no native saved-copy key");
  await emptyHistory(page);
  await confirm(page, button(savedPanel(page), "Save current code"), false);
  await emptyHistory(page);
  await expectCode(savedCode(page), earlier, "cancelling replacement keeps the effective imported copy");
  await save(page, first, manual);
  await edit(page, manual, live);
  await page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: "Draft saved automatically"}).waitFor(wait);

  await reloadApp(page, live);
  await editorHas(page, live);
  await openPanel(page);
  await expectCode(savedCode(page), manual, "the manual replacement survives reload");
  assert.equal(await previousCode(page).isVisible(), false, "comparison is unopened until the person selects a previous version");
  const beforeCompare = await localState(page);
  await versions(page, [earlier]);
  await expectCode(currentCode(page), live, "comparison uses the live draft, distinct from the current manual copy");
  assert.equal(await isEditableCode(previousCode(page)), false, "the previous comparison text is read-only");
  assert.equal(await isEditableCode(currentCode(page)), false, "the current comparison text is read-only");
  assert.deepEqual(await localState(page), beforeCompare, "selecting and comparing does not write browser storage");
  await button(savedPanel(page), "Save current code").waitFor({state: "visible", ...wait});
  const restoreOffer = await history(page).innerText(wait);
  const cancelledWarning = await confirm(page, button(history(page), "Restore version"), false);
  assert.match(`${restoreOffer}\n${cancelledWarning}`, /(?:replace|overwrite).*draft/i, "restore warns about replacing the current draft");
  assert.match(`${restoreOffer}\n${cancelledWarning}`, /save.*(?:current code|current draft|first)/i, "restore offers saving the current draft first");
  await editorHas(page, live);
  assert.deepEqual(await localState(page), beforeCompare, "cancelling restore leaves the draft, saved copy and history untouched");

  await selectTaskFromCatalogue(page, second.title);
  await editorHas(page, starter);
  await openPanel(page);
  await expectCode(savedCode(page), "", "the unrelated task has an effective empty manual copy");
  await emptyHistory(page);
  await save(page, second, starter);
  await reloadApp(page, starter);
  const initiallySelected = page.getByRole("heading", {level: 1, name: first.title, exact: true})
    .or(page.getByRole("heading", {level: 1, name: second.title, exact: true}));
  await initiallySelected.waitFor({state: "visible", ...wait});
  if (await initiallySelected.textContent(wait) !== second.title) await selectTaskFromCatalogue(page, second.title);
  await editorHas(page, starter);
  await openPanel(page);
  await versions(page, [""]);
  await confirm(page, button(history(page), "Restore version"), true);
  await editorHas(page, "");
  assert.equal(await manualCopy(page, second), starter, "confirming a previous empty version changes only the editor draft");
  if (!await history(page).isVisible()) await openPanel(page);
  await versions(page, [""]);
  await selectTaskFromCatalogue(page, first.title);
  await openPanel(page);
  await versions(page, [earlier]);
  const backup = await exportBackup(page);
  const {format, version, checksum, payload} = JSON.parse(backup);
  assert.equal(format, "cattasks-learning");
  assert.equal(version, 1);
  assert.equal(checksum, createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex"),
    "the downloaded v1 payload has the correct UTF-8 checksum");
  const exportedEntry = payload.entries.find(entry => entry.taskId === first.id);
  assert.equal(exportedEntry?.savedSolution, manual, "backup still carries the current manual copy");
  assert.equal(payload.entries.find(entry => entry.taskId === legacy.id)?.savedSolution, "",
    "backup carries the empty legacy local copy without an owner record");
  const portableEntryFields = new Set(["taskId", "drafts", "effectiveDraftId", "savedSolution", "progress"]);
  assert.deepEqual(Object.keys(payload).filter(key => !["customTasks", "entries", "lastTaskId"].includes(key)), [],
    "v1 export adds no fields to the portable payload");
  for (const entry of payload.entries) {
    assert.deepEqual(Object.keys(entry).filter(key => !portableEntryFields.has(key)), [],
      `v1 export adds no ownership or history fields to entry ${entry.taskId}`);
  }
  assert.equal(exactTextInStorage(backup, earlier), false, "backup excludes the local previous version");

  const target = await fixture(t, readCatalog);
  const restored = await openApp(target.context);
  assert.equal(await manualCopy(restored, first), null, "the receiving profile has no manual copy before restore");
  assert.equal(await manualCopy(restored, legacy), null, "the receiving profile has no legacy copy before restore");
  await restoreBackupText(restored, backup);
  await selectTaskFromCatalogue(restored, first.title);
  await openPanel(restored);
  await expectCode(savedCode(restored), manual, "the downloaded copy is readable after actual v1 restore");
  await emptyHistory(restored);
  await selectTaskFromCatalogue(restored, legacy.title);
  await openPanel(restored);
  await expectCode(savedCode(restored), "", "actual v1 restore preserves the legacy empty saved copy");
  await emptyHistory(restored);
  target.assertClean();
  assertClean();
});

test("CatTasks solution history preserves the confirmed copy when the catalogue source changes for the same ID", {timeout: 90_000}, async t => {
  const prior = draft("confirmed code of the built-in task");
  const builtIn = {...first, starterCode: prior};
  const custom = task(builtIn.id, "Imported history owner");
  const replacement = draft("editable replacement of the imported task");
  const otherPrevious = draft("local previous version of the unchanged task");
  let published = {version: 1, tasks: [builtIn, second]};
  const {context, assertClean} = await fixture(t, () => published);
  await seedFromPeer(context, [[savedKey(second), otherPrevious]]);
  const page = await openApp(context);
  await selectTaskFromCatalogue(page, builtIn.title);
  await editorHas(page, prior);
  await openPanel(page);
  await button(savedPanel(page), "Save current code").click();
  await saved(page, builtIn, prior);
  await expectCode(savedCode(page), prior, "the built-in owner has a confirmed manual copy");
  await emptyHistory(page);

  published = {version: 1, tasks: [second]};
  await reloadApp(page, prior);
  await selectTaskFromCatalogue(page, second.title);
  await editorHas(page, starter);
  await openPanel(page);
  await expectCode(savedCode(page), otherPrevious, "the unchanged task begins with its own copy");
  await save(page, second, starter);
  await versions(page, [otherPrevious]);
  await importAndOpenTask(page, custom);
  await edit(page, custom.starterCode, replacement);
  await openPanel(page);
  const before = await localState(page);
  assert.equal(before[savedKey(builtIn)], prior, "the catalogue revision and import preserve the built-in owner's copy");

  const saveCurrent = button(savedPanel(page), "Save current code");
  const feedback = page.getByRole("alert").or(page.getByRole("status"));
  const conflict = ownershipConflict(page);
  const success = feedback.filter({hasText: "Solution saved."}).first();
  const acknowledge = async dialog => { await dialog.accept(); };
  page.on("dialog", acknowledge);
  try {
    if (await saveCurrent.isVisible() && await saveCurrent.isEnabled()) await saveCurrent.click();
    await conflict.or(success).first().waitFor({state: "visible", ...wait});
  } finally {
    page.off("dialog", acknowledge);
  }

  const after = await localState(page);
  assert.equal(after[savedKey(builtIn)], prior, "the custom owner cannot replace the built-in owner's confirmed bytes");
  const transferred = Object.entries(after).filter(([key, value]) =>
    key !== savedKey(builtIn) && value !== before[key] && exactTextInStorage(value, prior));
  assert.equal(transferred.length, 0, "refusing the save cannot archive the built-in copy under the custom owner");
  assert.equal(await success.isVisible(), false, "the refused save reports no success");
  assert.equal(await conflict.isVisible(), true, "the person can see the catalogue ownership conflict");
  await emptyHistory(page);
  await editorHas(page, replacement);
  assert.equal(await savedCode(page).isVisible(), false, "My solution refuses to display the original owner's copy");
  await page.waitForFunction(({key, replacement}) => JSON.parse(localStorage.getItem(key))?.draft === replacement,
    {key: `cattasks:task-draft:v2:${encodeURIComponent(custom.id)}`, replacement}, wait);

  await button(page, "All tasks").click();
  const backupControls = page.getByRole("region", {name: "Learning backup", exact: true});
  await backupControls.waitFor(wait);
  const exportButton = button(backupControls, "Export learning backup");
  const preview = page.getByRole("heading", {name: "Learning backup export preview", exact: true});
  const alert = backupControls.getByRole("alert").filter({hasText: /\S/});
  assert.equal(await exportButton.isEnabled(), true, "the conflicting profile can request an export");
  assert.equal(await preview.isVisible(), false, "no export result is open before the request");
  assert.equal(await alert.count(), 0, "no backup alert predates the export request");
  const beforeExport = await localState(page);
  const downloads = [];
  const onDownload = download => downloads.push(download.suggestedFilename());
  page.on("download", onDownload);
  try {
    await exportButton.click();
    await preview.or(alert).first().waitFor(wait);
    if (await preview.isVisible()) {
      // Follow the actual unsafe UI path when it appears, so RED witnesses the receiving task's visible copy.
      const backup = await downloadBackup(page);
      const {payload} = JSON.parse(backup);
      assert.equal(payload.customTasks.tasks.find(definition => definition.id === custom.id)?.title, custom.title,
        "an ambiguous export preview must be blocked instead of omitting the imported task");
      assert.equal(payload.entries.find(entry => entry.taskId === custom.id)?.savedSolution, prior,
        "an ambiguous export preview must be blocked instead of silently omitting or changing the saved copy");
      const target = await fixture(t, () => published);
      const restored = await openApp(target.context);
      assert.equal(await manualCopy(restored, custom), null, "the receiving profile begins without the same-ID saved copy");
      await restoreBackupText(restored, backup);
      await selectTaskFromCatalogue(restored, custom.title);
      await openPanel(restored);
      await expectCode(savedCode(restored), prior, "the custom task displays the built-in owner's exact copy after v1 restore");
      target.assertClean();
      assertClean();
      assert.fail("Export preview let the built-in task's saved copy transfer to a different source with the same ID in a clean profile");
    }
    const feedback = await alert.innerText();
    assert.match(feedback, /(?:saved (?:solutions?|cop(?:y|ies))|manual cop(?:y|ies))/i,
      "the alert identifies the affected saved solution");
    assert.match(feedback, /(?:different|another|original|previous|former).*?(?:source|catalog(?:ue)?|owner(?:ship)?)/i,
      "the alert explains that a different task source owns the saved copy");
    assert.equal(await preview.count(), 0, "the conflicting export produces no preview");
    assert.equal(await button(page, "Download learning backup").count(), 0, "the conflicting export offers no download action");
    assert.deepEqual(await localState(page), beforeExport, "the blocked export leaves saved copies, histories and the draft untouched");
    await button(page, "Back to task").click();
    await page.getByRole("heading", {level: 1, name: custom.title, exact: true}).waitFor(wait);
    await editorHas(page, replacement);
    await openPanel(page);
    await emptyHistory(page);
    await selectTaskFromCatalogue(page, second.title);
    await openPanel(page);
    await expectCode(savedCode(page), starter, "the unchanged task keeps its latest saved copy");
    await versions(page, [otherPrevious]);
    assert.deepEqual(downloads, [], "the blocked export starts no download while leaving and reopening tasks");
  } finally {
    page.off("download", onDownload);
  }
  assertClean();
});

for (const origin of ["legacy native", "imported backup"]) {
  test(`CatTasks solution history PR confirms the source of an equal ${origin} copy before saving`, {timeout: 90_000}, async t => {
    const exact = `${starter}\n// Confirmed source 🐈  \n`;
    const builtIn = {...first, starterCode: exact};
    const custom = task(builtIn.id, "History fixture replacement source");
    let published = {version: 1, tasks: [builtIn, second]};
    const {context, assertClean} = await fixture(t, () => published);
    const fromBackup = origin === "imported backup";
    if (!fromBackup) await seedFromPeer(context, [[savedKey(builtIn), exact]]);
    const page = await openApp(context);
    if (fromBackup) await restoreBackup(page, [{taskId: builtIn.id, drafts: [], savedSolution: exact}]);
    await selectTaskFromCatalogue(page, builtIn.title);
    await editorHas(page, exact);
    await openPanel(page);
    await expectCode(savedCode(page), exact, "the visible ownerless copy exactly equals the current draft");
    assert.equal(await manualCopy(page, builtIn), fromBackup ? null : exact, "the copy has the expected initial backing");
    await emptyHistory(page);

    const saveCurrent = button(savedPanel(page), "Save current code");
    const success = page.getByRole("status").filter({hasText: "Solution saved."});
    const sourceConfirmation = /\b(?:source|catalog(?:ue)?|owner(?:ship)?)\b|belongs to/i;
    assert.equal(await success.isVisible(), false, "no Save success predates the first action");
    const before = await localState(page);
    const declined = await confirm(page, saveCurrent, false).catch(async error => {
      if (await success.isVisible()) assert.fail("equal Save reported success without asking to confirm the copy's source");
      throw error;
    });
    assert.match(declined, sourceConfirmation, "the first Save asks the person to confirm the copy's source");
    assert.equal(await success.isVisible(), false, "declining source confirmation does not report success");
    await editorHas(page, exact);
    await expectCode(savedCode(page), exact, "declining keeps the exact ownerless copy visible");
    await emptyHistory(page);
    assert.deepEqual(await localState(page), before, "declining leaves the saved copy, draft and history unchanged");

    const accepted = await confirm(page, saveCurrent, true);
    assert.match(accepted, sourceConfirmation, "retry after declining still asks to confirm the copy's source");
    await saved(page, builtIn, exact);
    await expectCode(savedCode(page), exact, "confirming the source keeps the exact text as a native saved copy");
    await emptyHistory(page);

    await reloadApp(page, exact);
    await selectTaskFromCatalogue(page, builtIn.title);
    await editorHas(page, exact);
    await openPanel(page);
    await expectCode(savedCode(page), exact, "the confirmed copy is available to the same source after reload");
    assert.equal(await success.isVisible(), false, "the next Save has no prior success after reload");
    const dialogs = [];
    const dismiss = async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); };
    page.on("dialog", dismiss);
    try {
      await saveCurrent.click();
      assert.deepEqual(dialogs, [], "an equal Save for the confirmed source does not ask again");
      await saved(page, builtIn, exact);
      assert.deepEqual(dialogs, [], "the repeated Save finishes without a confirmation");
    } finally {
      page.off("dialog", dismiss);
    }
    await emptyHistory(page);

    published = {version: 1, tasks: [second]};
    await reloadApp(page, exact);
    await selectTaskFromCatalogue(page, second.title);
    await importAndOpenTask(page, custom);
    await editorHas(page, custom.starterCode);
    await openPanel(page);
    assert.equal(await manualCopy(page, custom), exact, "the original copy is still in storage after the source changes");
    assert.equal(await savedCode(page).isVisible(), false, "the replacement source cannot display the confirmed copy of the built-in task");
    await emptyHistory(page);
    assertClean();
  });
}

async function openCatalogueAfterDeniedFirstSave(t) {
  const denied = draft("unsaved code of the built-in task");
  const builtIn = {...first, starterCode: denied};
  let published = {version: 1, tasks: [builtIn, second]};
  const {context, assertClean} = await fixture(t, () => published);
  const page = await openApp(context);
  await selectTaskFromCatalogue(page, builtIn.title);
  await editorHas(page, denied);
  await openPanel(page);
  assert.equal(await manualCopy(page, builtIn), null, "the built-in owner starts without a manual copy");
  assert.equal(await button(savedPanel(page), "Restore to editor").isEnabled(), false,
    "the built-in owner starts without a recovered copy");
  await emptyHistory(page);
  await page.evaluate(({key, denied}) => {
    const setItem = Storage.prototype.setItem;
    window.__solutionHistoryFirstSaveDenials = 0;
    Storage.prototype.setItem = function(storageKey, value) {
      if (this === localStorage && storageKey === key && value === denied) {
        window.__solutionHistoryFirstSaveDenials += 1;
        throw new DOMException("Synthetic first manual-copy quota failure", "QuotaExceededError");
      }
      return setItem.call(this, storageKey, value);
    };
  }, {key: savedKey(builtIn), denied});
  await button(savedPanel(page), "Save current code").click();
  await page.getByRole("alert").filter({hasText: /(?:could not be saved|(?:storage|quota).*(?:failed|full|unavailable))/i}).first().waitFor(wait);
  assert.equal(await page.evaluate(() => window.__solutionHistoryFirstSaveDenials), 1,
    "the browser denied the first manual-copy write");
  assert.equal(await manualCopy(page, builtIn), null, "the failed first save creates no manual copy");
  await emptyHistory(page);

  published = {version: 1, tasks: [second]};
  await reloadApp(page, denied);
  await selectTaskFromCatalogue(page, second.title);
  return {page, builtIn, assertClean};
}

test("CatTasks solution history lets a new catalogue owner save after the first save was denied", {timeout: 75_000}, async t => {
  const {page, builtIn, assertClean} = await openCatalogueAfterDeniedFirstSave(t);
  const custom = task(builtIn.id, "Imported empty history owner");
  const replacement = draft("first confirmed code of the imported task");
  await importAndOpenTask(page, custom);
  await edit(page, custom.starterCode, replacement);
  await openPanel(page);
  assert.equal(await manualCopy(page, custom), null, "the imported owner still sees an empty manual-copy slot");
  await emptyHistory(page);

  const conflict = ownershipConflict(page);
  assert.equal(await conflict.isVisible(), false, "a failed first save cannot claim the empty slot for the former owner");
  await button(savedPanel(page), "Save current code").click();
  const success = page.getByRole("status").filter({hasText: "Solution saved."});
  await conflict.or(success).first().waitFor({state: "visible", ...wait});
  assert.equal(await conflict.isVisible(), false, "saving the first copy under the imported owner has no ownership conflict");
  await saved(page, custom, replacement);
  await expectCode(savedCode(page), replacement, "the imported owner's first confirmed copy has the edited code");
  await emptyHistory(page);
  assertClean();
});

test("CatTasks solution history restores a backup copy for a new owner after the first save was denied", {timeout: 75_000}, async t => {
  const {page, builtIn, assertClean} = await openCatalogueAfterDeniedFirstSave(t);
  const custom = task(builtIn.id, "Backup recovery history owner");
  const recovered = draft("exact saved copy recovered for the custom task");
  await restoreBackup(page, [{taskId: custom.id, drafts: [], savedSolution: recovered}], [custom]);
  await selectTaskFromCatalogue(page, custom.title);
  await editorHas(page, custom.starterCode);
  await openPanel(page);

  const conflict = ownershipConflict(page);
  await savedCode(page).or(conflict).first().waitFor({state: "visible", ...wait});
  assert.equal(await conflict.isVisible(), false, "the denied built-in save cannot block the custom owner's recovered copy");
  await expectCode(savedCode(page), recovered, "the custom owner sees the exact recovered copy");
  const saveCurrent = button(savedPanel(page), "Save current code");
  await saveCurrent.waitFor({state: "visible", ...wait});
  assert.equal(await saveCurrent.isEnabled(), true, "the recovered copy leaves Save available to its owner");
  await emptyHistory(page);

  await confirm(page, button(savedPanel(page), "Restore to editor"), true);
  // Monaco displays the restored text using the mounted model's line endings.
  await page.waitForFunction(({editorLabel, recovered}) => {
    const input = [...document.querySelectorAll("textarea")].find(node => node.getAttribute("aria-label") === editorLabel);
    const editor = window.monaco?.editor.getEditors().find(item => item.getDomNode()?.contains(input));
    const model = editor?.getModel();
    return model && model.getValue() === recovered.replaceAll("\n", model.getEOL());
  }, {editorLabel, recovered}, wait);
  await page.waitForFunction(({key, recovered}) => JSON.parse(localStorage.getItem(key))?.draft === recovered,
    {key: `cattasks:task-draft:v2:${encodeURIComponent(custom.id)}`, recovered}, wait);
  await openPanel(page);
  await expectCode(savedCode(page), recovered, "restoring to the editor preserves the exact recovered copy");
  assert.equal(await conflict.isVisible(), false, "restoring the recovered copy has no ownership conflict");
  await emptyHistory(page);
  assertClean();
});

test("CatTasks solution history preserves the old bytes on a quota failure between writes and deduplicates retry", {timeout: 55_000}, async t => {
  const {context, assertClean} = await fixture(t);
  const prior = `${starter}\r\n// Quota predecessor 🐈\r\n`;
  const replacement = draft("quota retry replacement");
  await seedFromPeer(context, [[savedKey(first), prior]]);
  const page = await openApp(context);
  await edit(page, starter, replacement);
  await page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: "Draft saved automatically"}).waitFor(wait);
  await openPanel(page);
  await expectCode(savedCode(page), prior, "the initial manual copy is the exact saved fixture");
  await emptyHistory(page);
  const before = await localState(page);
  await page.evaluate(({key, replacement}) => {
    const setItem = Storage.prototype.setItem;
    window.__solutionHistoryQuotaHits = [];
    Storage.prototype.setItem = function(storageKey, value) {
      if (this === localStorage && storageKey === key && value === replacement) {
        window.__solutionHistoryQuotaHits.push(Object.fromEntries(Object.keys(this).map(entry => [entry, this.getItem(entry)])));
        throw new DOMException("Synthetic manual-copy quota failure", "QuotaExceededError");
      }
      return setItem.call(this, storageKey, value);
    };
  }, {key: savedKey(first), replacement});

  await confirm(page, button(savedPanel(page), "Save current code"), true);
  await page.getByRole("alert").filter({hasText: /(?:could not be saved|(?:storage|quota).*(?:failed|full|unavailable))/i}).first().waitFor(wait);
  const hits = await page.evaluate(() => window.__solutionHistoryQuotaHits);
  assert.equal(hits.length, 1, "the denial actually reaches the selected new manual-copy write");
  const [atFailure] = hits;
  assert.equal(atFailure[savedKey(first)], prior, "the old manual bytes are intact when the replacement write begins");
  const committedBeforeReplacement = Object.keys(atFailure).filter(key => key !== savedKey(first) && atFailure[key] !== before[key] && exactTextInStorage(atFailure[key], prior));
  assert.equal(committedBeforeReplacement.length, 1, "one separate durable history record contains the exact old text before the denied write");
  const [historyKey] = committedBeforeReplacement;
  assert.equal(await manualCopy(page, first), prior, "a failed replacement leaves the manual copy intact");
  assert.equal((await localState(page))[historyKey], atFailure[historyKey], "the recoverable history record survives the save refusal");
  await editorHas(page, replacement);

  await reloadApp(page, replacement);
  await editorHas(page, replacement);
  await openPanel(page);
  await expectCode(savedCode(page), prior, "the saved copy is unchanged after reload clears the synthetic fault");
  await save(page, first, replacement);
  await versions(page, [prior]);
  assertClean();
});

test("CatTasks solution history requires fresh consent after another tab saves a new manual copy", {timeout: 65_000}, async t => {
  const {context, assertClean} = await fixture(t);
  const original = draft("initial manual copy");
  const firstWrite = draft("first-tab replacement");
  const peerWrite = draft("second-tab replacement");
  const holder = await seedFromPeer(context, [[savedKey(first), original]]);
  const a = await openApp(context);
  const b = await openApp(context);
  await editorHas(b, starter);
  await edit(a, starter, firstWrite);
  await a.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: "Draft saved automatically"}).waitFor(wait);
  await edit(b, starter, peerWrite);
  for (const tab of [a, b]) {
    await tab.getByRole("status", {name: "Draft autosave status", exact: true})
      .filter({hasText: "Draft conflict: multiple versions are saved."}).waitFor(wait);
  }
  await editorHas(b, peerWrite);
  await editorHas(a, firstWrite);
  await openPanel(a);
  await openPanel(b);
  await expectCode(savedCode(a), original, "tab A starts with the original manual copy");
  await expectCode(savedCode(b), original, "tab B starts with the same original manual copy");

  const lockName = `cattasks:task-draft:v2:${encodeURIComponent(first.id)}`;
  const held = await holder.evaluate(name => new Promise((resolve, reject) => {
    navigator.locks.request(name, {ifAvailable: true}, lock => {
      if (!lock) { resolve(false); return; }
      return new Promise(release => { window.__releaseHistoryFixtureLock = release; resolve(true); });
    }).catch(reject);
  }), lockName);
  assert.equal(held, true, "the independent fixture holds the real per-task storage lock");
  const pendingSaves = count => holder.waitForFunction(async ({name, count}) =>
    (await navigator.locks.query()).pending.filter(lock => lock.name === name).length === count,
  {name: lockName, count}, wait);
  const release = () => holder.evaluate(() => window.__releaseHistoryFixtureLock());
  const saveA = button(savedPanel(a), "Save current code");
  try {
    await confirm(b, button(savedPanel(b), "Save current code"), true);
    await pendingSaves(1);
    await confirm(a, saveA, true);
    await pendingSaves(2);
    const reconsent = confirmation(a, false);
    await Promise.all([reconsent, release(), saved(b, first, peerWrite)]);
  } finally {
    await release();
  }

  await expectCode(savedCode(a), peerWrite, "after declining fresh consent, tab A shows the exact peer copy");
  assert.equal(await manualCopy(holder, first), peerWrite, "declining fresh consent cannot overwrite tab B's accepted save");
  await versions(b, [original]);
  await editorHas(a, firstWrite);
  await save(a, first, firstWrite);
  await versions(a, [peerWrite, original]);
  assertClean();
});

test("CatTasks solution history refuses automatic eviction and resumes after confirmed deletion", {timeout: 75_000}, async t => {
  const {context, assertClean} = await fixture(t);
  const texts = Array.from({length: 12}, (_, index) => draft(`manual copy ${index}`));
  await seedFromPeer(context, [[savedKey(first), texts[0]]]);
  const page = await openApp(context);
  await openPanel(page);
  let live = starter;
  for (const text of texts.slice(1, 11)) {
    await edit(page, live, text);
    await save(page, first, text);
    live = text;
  }
  const fullHistory = texts.slice(0, 10).reverse();
  await versions(page, fullHistory);
  await edit(page, live, texts[11]);
  const acknowledgeReplacement = async dialog => { await dialog.accept(); };
  page.on("dialog", acknowledgeReplacement);
  try {
    await button(savedPanel(page), "Save current code").click();
    await page.getByRole("alert").filter({hasText: /(?:history|version).*(?:full|limit|delete)/i}).first().waitFor(wait);
  } finally {
    page.off("dialog", acknowledgeReplacement);
  }
  assert.equal(await manualCopy(page, first), live, "capacity refusal preserves the current manual copy");
  await versions(page, fullHistory);
  const remove = button(history(page), "Delete version");
  await confirm(page, remove, false);
  await versions(page, fullHistory);
  await confirm(page, remove, true);
  await versions(page, fullHistory.slice(0, -1));
  assert.equal(await manualCopy(page, first), live, "explicitly deleting one previous entry does not change the current copy");
  await save(page, first, texts[11]);
  await versions(page, [live, ...fullHistory.slice(0, -1)]);
  assertClean();
});

test("CatTasks solution history enforces the inclusive UTF-16 limit without truncating the source text", {timeout: 65_000}, async t => {
  const {context, assertClean} = await fixture(t);
  const boundary = "//" + "🐈".repeat(99_999);
  const beyond = boundary + "x";
  assert.equal(boundary.length, 200_000);
  assert.equal(beyond.length, 200_001);
  await seedFromPeer(context, [[savedKey(first), boundary], [savedKey(second), beyond]]);
  const page = await openApp(context);
  await editorHas(page, starter);
  await openPanel(page);
  await save(page, first, starter);
  await versions(page, [boundary]);
  await selectTaskFromCatalogue(page, second.title);
  await editorHas(page, starter);
  await openPanel(page);
  const acknowledgeReplacement = async dialog => { await dialog.accept(); };
  page.on("dialog", acknowledgeReplacement);
  try {
    await button(savedPanel(page), "Save current code").click();
    await page.getByRole("alert").filter({hasText: /(?:history|version|copy).*(?:large|long|limit|200[,. ]?000)/i}).first().waitFor(wait);
  } finally {
    page.off("dialog", acknowledgeReplacement);
  }
  assert.equal((await manualCopy(page, second)) === beyond, true, "the over-limit previous text remains exact as the current manual copy");
  await emptyHistory(page);
  assertClean();
});

for (const [scenario, prior] of [["without a saved copy", null], ["with an existing saved copy", draft("prior manual copy")]]) {
  test(`CatTasks solution history incoming Save refuses 200001 UTF-16 units ${scenario}`, {timeout: 65_000}, async t => {
    const boundary = "//" + "🐈".repeat(99_999);
    const beyond = boundary + "x";
    assert.equal(boundary.length, 200_000);
    assert.equal(beyond.length, 200_001);

    const {context, assertClean} = await fixture(t);
    if (prior !== null) await seedFromPeer(context, [[savedKey(first), prior]]);
    const page = await openApp(context);
    await edit(page, starter, beyond);
    await page.getByRole("status", {name: "Draft autosave status", exact: true})
      .filter({hasText: "Draft kept in this tab"}).waitFor(wait);
    await openPanel(page);
    assert.equal(await manualCopy(page, first), prior, "the saved-copy slot starts in the intended state");
    await emptyHistory(page);

    const saveCurrent = button(savedPanel(page), "Save current code");
    const success = page.getByRole("status").filter({hasText: "Solution saved."});
    const sizeRefusal = page.getByRole("alert")
      .filter({hasText: /200[,.\s]?000|too (?:long|large)|(?:size|length|character).*(?:limit|maximum)|(?:limit|maximum).*(?:size|length|character)/i});
    assert.equal(await sizeRefusal.isVisible(), false, "no size refusal predates the Save attempt");
    assert.equal(await success.isVisible(), false, "no Save success predates the Save attempt");
    const before = await localState(page);
    const acknowledgeReplacement = async dialog => { await dialog.accept(); };
    page.on("dialog", acknowledgeReplacement);
    try {
      await saveCurrent.click();
      await sizeRefusal.or(success).first().waitFor(wait);
    } finally {
      page.off("dialog", acknowledgeReplacement);
    }
    assert.equal(await success.isVisible(), false, "over-limit Save must not report success");
    assert.equal(await sizeRefusal.isVisible(), true, "over-limit Save gives a visible explanation of the size limit");
    await editorHas(page, beyond);
    await emptyHistory(page);
    if (prior === null) {
      assert.equal(await savedCode(page).isVisible(), false, "the refusal leaves the saved-copy slot empty");
    } else {
      await expectCode(savedCode(page), prior, "the refusal preserves the exact visible saved copy");
    }
    assert.deepEqual(await localState(page), before, "the refusal leaves durable browser storage unchanged");

    await edit(page, beyond, boundary);
    if (prior === null) {
      await saveCurrent.click();
      await saved(page, first, boundary);
      await emptyHistory(page);
    } else {
      await save(page, first, boundary);
      await versions(page, [prior]);
    }
    await expectCode(savedCode(page), boundary, "the inclusive limit saves the full text without truncation");

    await edit(page, boundary, starter);
    await save(page, first, starter);
    await versions(page, prior === null ? [boundary] : [boundary, prior]);
    assertClean();
  });
}

test("CatTasks solution history returns keyboard focus after retrying empty and populated history", {timeout: 65_000}, async t => {
  const {context, assertClean} = await fixture(t);

  async function openWithDeniedHistory() {
    const page = await context.newPage();
    page.setDefaultTimeout(wait.timeout);
    await page.setViewportSize({width: 320, height: 568});
    await page.addInitScript(origin => {
      if (location.origin !== origin || window !== window.top) return;
      const fault = {denied: true, deniedReads: 0, recoveredReads: 0};
      window.__solutionHistoryReadFault = fault;
      const getItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function(key) {
        if (this === localStorage && typeof key === "string" && key.startsWith("cattasks:solution-history:v1:")) {
          if (fault.denied) {
            fault.deniedReads += 1;
            throw new DOMException("Synthetic version history read refusal", "SecurityError");
          }
          fault.recoveredReads += 1;
        }
        return getItem.call(this, key);
      };
    }, new URL(baseUrl).origin);
    assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200);
    await openPanel(page);
    return page;
  }

  async function recoverWithEnter(page, destination, description) {
    const retry = button(history(page), "Retry history");
    await retry.waitFor({state: "visible", ...wait});
    await retry.focus();
    await retry.and(page.locator(":focus")).waitFor(wait);
    const deniedReads = await page.evaluate(() => {
      const fault = window.__solutionHistoryReadFault;
      fault.denied = false;
      return fault.deniedReads;
    });
    assert.ok(deniedReads > 0, `${description}: the product actually attempted a refused history read`);
    await page.keyboard.press("Enter");
    await retry.waitFor({state: "hidden", ...wait});
    await destination.waitFor({state: "visible", ...wait});
    await destination.and(page.locator(":focus")).waitFor({state: "visible", ...wait});
    assert.ok(await page.evaluate(() => window.__solutionHistoryReadFault.recoveredReads > 0),
      `${description}: Enter rereads the released history boundary`);
  }

  async function expectComparisonActionsFit(page, theme) {
    await page.locator(`[data-cattasks-theme="${theme.toLowerCase()}"]`).waitFor({state: "visible", ...wait});
    const documentWidth = await page.evaluate(async () => {
      await document.fonts.ready;
      return {viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth};
    });
    assert.equal(documentWidth.viewport, 320, `${theme}: comparison is measured at the intended narrow viewport`);
    assert.equal(documentWidth.scroll, documentWidth.viewport, `${theme}: comparison does not create horizontal document overflow`);

    for (const name of ["Restore version", "Delete version", "Cancel comparison"]) {
      const action = button(history(page), name);
      await action.waitFor({state: "visible", ...wait});
      const measurement = await action.evaluate(control => {
        const bounds = rect => ({top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left, height: rect.height});
        const walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
        const labels = [];
        const fragments = [];
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          const value = text.data.trim();
          if (!value) continue;
          const range = document.createRange();
          const start = text.data.indexOf(value);
          range.setStart(text, start);
          range.setEnd(text, start + value.length);
          const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
          if (rects.length > 0) {
            labels.push(value);
            fragments.push(...rects.map(bounds));
          }
        }
        return {control: bounds(control.getBoundingClientRect()), label: labels.join(" ").replace(/\s+/g, " "), fragments};
      });
      assert.equal(measurement.label, name, `${theme}: measured rendered text belongs to ${name}`);
      assert.ok(measurement.fragments.length > 0, `${theme}: ${name} has measurable text`);
      assert.ok(measurement.control.height >= 44, `${theme}: ${name} offers a target at least 44px tall, got ${measurement.control.height}px`);
      const {control, fragments} = measurement;
      for (const label of fragments) {
        assert.ok(label.left >= control.left - 0.5 && label.right <= control.right + 0.5,
          `${theme}: ${name} text fits horizontally in its target (${JSON.stringify({control, label})})`);
        assert.ok(label.top >= control.top - 0.5 && label.bottom <= control.bottom + 0.5,
          `${theme}: ${name} text fits vertically in its target (${JSON.stringify({control, label})})`);
      }
    }
  }

  const empty = await openWithDeniedHistory();
  const heading = history(empty).getByRole("heading", {name: "Version history", exact: true});
  await recoverWithEnter(empty, heading, "empty history focuses its heading");
  await emptyHistory(empty);

  await editorHas(empty, starter);
  await button(savedPanel(empty), "Save current code").click();
  await saved(empty, first, starter);
  const replacement = draft("populate history for keyboard retry");
  await edit(empty, starter, replacement);
  await save(empty, first, replacement);
  await versions(empty, [starter]);

  const populated = await openWithDeniedHistory();
  await recoverWithEnter(populated, selector(populated), "populated history focuses its version selector");
  await versions(populated, [starter]);
  await expectCode(savedCode(populated), replacement, "retry preserves the distinct current manual copy");
  await expectComparisonActionsFit(populated, "Light");
  await populated.getByRole("button", {name: /Choose theme.*current:/i}).click();
  const themes = populated.getByRole("group", {name: "Themes", exact: true});
  await button(themes, "Dark").click();
  await openPanel(populated);
  await versions(populated, [starter]);
  await expectComparisonActionsFit(populated, "Dark");
  assertClean();
});
