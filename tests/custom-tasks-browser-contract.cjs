const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:3002";
const legacyStorageKey = "cattasks.custom-tasks.v1";
const databaseName = "cattasks.custom-tasks";
const storeName = "documents";
const documentKey = "v1";
const importByteLimit = 1_048_576;
const catalog = {
  version: 1,
  tasks: [
    {id: "race", title: "Race fixture", description: "First inert built-in fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["race"], expected: "race"}]},
    {id: "digitize", title: "Digitize fixture", description: "Second inert built-in fixture.", entryPoint: "echo", starterCode: "function echo(value) { return `${value}!`; }", solution: "function echo(value) { return `${value}!`; }", tests: [{args: ["digitize"], expected: "digitize!"}]},
  ],
};

function customTask(id, overrides = {}) {
  return {
    id,
    title: `Custom ${id}`,
    description: "An inert custom browser fixture.",
    entryPoint: "echo",
    starterCode: "function echo(value) { return String(value); }",
    solution: "function echo(value) { return String(value); }",
    tests: [{args: [id], expected: id}],
    ...overrides,
  };
}

function importPayload(name, tasks, bytes) {
  const text = JSON.stringify({version: 1, tasks});
  const compactBytes = Buffer.byteLength(text, "utf8");
  const buffer = Buffer.from(bytes === undefined ? text : text + " ".repeat(bytes - compactBytes));
  if (bytes !== undefined) assert.equal(buffer.length, bytes, `${name} must have the exact native File.size`);
  return {name, mimeType: "application/json", buffer};
}

async function seedLegacyDocument(target, raw) {
  await target.addInitScript(({origin, key, raw}) => {
    if (location.origin === origin) localStorage.setItem(key, raw);
  }, {origin: new URL(baseUrl).origin, key: legacyStorageKey, raw});
}

async function downloadCustomTasks(page, name = "Export tasks") {
  const download = page.waitForEvent("download");
  await page.getByRole("button", {name, exact: true}).click();
  const stream = await (await download).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function opaqueRgb(color, context) {
  const channels = color.match(/\d+(?:\.\d+)?/g)?.map(Number);
  assert.ok(channels && (channels.length === 3 || channels.length === 4), `${context} exposes a rendered RGB(A) color (got ${color})`);
  const alpha = channels[3] ?? 1;
  assert.equal(alpha, 1, `${context} must not discard an alpha channel or accept transparent paint (got ${color})`);
  return channels.slice(0, 3);
}

function contrastRatio(foreground, background, context) {
  const luminance = color => opaqueRgb(color, context).map(channel => channel / 255).map(channel => channel <= .03928 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
    .reduce((total, channel, index) => total + channel * [.2126, .7152, .0722][index], 0);
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return (lighter + .05) / (darker + .05);
}

async function assertVisibleFocusOutline(control, label) {
  const focus = await control.evaluate(button => {
    const box = button.getBoundingClientRect(), style = getComputedStyle(button);
    return {
      active: button === document.activeElement,
      focusVisible: button.matches(":focus-visible"),
      display: style.display,
      visibility: style.visibility,
      opacity: Number.parseFloat(style.opacity),
      outline: style.outlineColor,
      outlineStyle: style.outlineStyle,
      outlineWidth: Number.parseFloat(style.outlineWidth),
      top: box.top,
      bottom: box.bottom,
      viewportHeight: innerHeight,
    };
  });
  assert.equal(focus.focusVisible, true, `${label} exposes keyboard-visible focus`);
  assert.notEqual(focus.display, "none", `${label} remains rendered while focused`);
  assert.notEqual(focus.visibility, "hidden", `${label} remains visible while focused`);
  assert.ok(focus.opacity > 0, `${label} remains opaque enough to be visible while focused`);
  assert.notEqual(focus.outlineStyle, "none", `${label} exposes a non-none focus outline`);
  assert.notEqual(focus.outlineStyle, "hidden", `${label} exposes a non-hidden focus outline`);
  assert.ok(focus.outlineWidth > 0, `${label} exposes a positive-width focus outline`);
  opaqueRgb(focus.outline, `${label} focus outline`);
  return focus;
}

async function chooseTheme(page, name, construction) {
  const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
  await trigger.click();
  const themes = page.getByRole("group", {name: "Themes", exact: true});
  await themes.getByRole("button", {name, exact: true}).click();
  if (construction) {
    const constructions = page.getByRole("group", {name: "Header construction", exact: true});
    if (!await constructions.isVisible()) await trigger.click();
    await constructions.getByRole("button", {name: construction, exact: true}).click();
  }
  await page.keyboard.press("Escape");
}

async function customControlPaints(page) {
  return page.getByRole("region", {name: "Custom tasks"}).evaluate(region => {
    const visible = node => {
      const box = node.getBoundingClientRect(), style = getComputedStyle(node);
      return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0;
    };
    const style = node => {
      const computed = getComputedStyle(node);
      return {color: computed.color, background: computed.backgroundColor, border: computed.borderTopColor, outline: computed.outlineColor, outlineStyle: computed.outlineStyle, outlineWidth: computed.outlineWidth};
    };
    const label = text => [...region.querySelectorAll("label span:first-child")].find(node => node.textContent?.trim() === text && visible(node));
    const input = region.querySelector("#custom-task-id");
    const importLabel = label("Import tasks JSON");
    const helper = [...region.querySelectorAll("label span")].find(node => node.textContent?.trim() === "No file selected" && visible(node));
    const fileSelection = helper?.parentElement;
    const validation = region.querySelector("[role='alert']");
    const newTask = [...region.querySelectorAll("button")].find(node => node.textContent?.trim() === "New task");
    const cancel = [...region.querySelectorAll("button")].find(node => node.textContent?.trim() === "Cancel");
    if (!input || !importLabel || !helper || !fileSelection || !newTask || !cancel) throw new Error("missing live custom-task contrast sample");
    const form = input.closest("form");
    const importer = importLabel.closest("label");
    if (!form || !importer) throw new Error("missing live custom-task painted surface");
    const hasBorder = node => Number.parseFloat(getComputedStyle(node).borderTopWidth) > 0;
    const importBoundary = hasBorder(importer) ? importer : hasBorder(fileSelection) ? fileSelection : [...importer.querySelectorAll("*")].find(node => visible(node) && hasBorder(node));
    if (!importBoundary) throw new Error("missing live painted import boundary");
    return {
      input: style(input), inputLabel: style(label("Task ID")), importer: style(importer), importLabel: style(importLabel), helper: style(helper), importBoundary: style(importBoundary), validation: validation ? style(validation) : null,
      newTask: style(newTask), newTaskFocusVisible: newTask.matches(":focus-visible"), cancel: style(cancel), cancelFocusVisible: cancel.matches(":focus-visible"),
      points: {
        labelSurface: (() => { const box = input.previousElementSibling.getBoundingClientRect(); return {x: box.right - 4, y: box.top + box.height / 2}; })(),
        inputSurface: (() => { const box = input.getBoundingClientRect(); return {x: box.right - 5, y: box.top + box.height / 2}; })(),
        importerSurface: (() => { const box = importLabel.getBoundingClientRect(); return {x: box.right + 6, y: box.top + box.height / 2}; })(),
        helperSurface: (() => { const box = helper.getBoundingClientRect(); return {x: box.left - 4, y: box.top + box.height / 2}; })(),
        validationSurface: validation ? (() => { const box = validation.getBoundingClientRect(); return {x: box.right - 4, y: box.top + box.height / 2}; })() : null,
        inputInterior: (() => { const box = input.getBoundingClientRect(); return {x: box.right - 5, y: box.top + box.height / 2}; })(),
        importerInterior: (() => { const box = importBoundary.getBoundingClientRect(); return {x: box.right - 5, y: box.top + box.height / 2}; })(),
        newTaskFocusOutline: (() => {
          const box = newTask.getBoundingClientRect(), computed = getComputedStyle(newTask);
          const width = Number.parseFloat(computed.outlineWidth), offset = Number.parseFloat(computed.outlineOffset) || 0;
          return {x: box.left + box.width / 2, y: box.top - offset - Math.max(1, width / 2)};
        })(),
        newTaskFocusAdjacent: (() => { const box = newTask.getBoundingClientRect(); return {x: box.left + box.width / 2, y: box.top - 8}; })(),
        cancelFocusOutline: (() => {
          const box = cancel.getBoundingClientRect(), computed = getComputedStyle(cancel);
          const width = Number.parseFloat(computed.outlineWidth), offset = Number.parseFloat(computed.outlineOffset) || 0;
          return {x: box.left + box.width / 2, y: box.top - offset - Math.max(1, width / 2)};
        })(),
        cancelFocusAdjacent: (() => { const box = cancel.getBoundingClientRect(); return {x: box.left + box.width / 2, y: box.top - 8}; })(),
      },
    };
  });
}

async function paintedCustomSurfaces(page, paints, context) {
  const screenshot = (await page.screenshot()).toString("base64");
  return page.evaluate(async ({screenshot, points, context}) => {
    const response = await fetch(`data:image/png;base64,${screenshot}`);
    const bitmap = await createImageBitmap(await response.blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), drawing = canvas.getContext("2d", {willReadFrequently: true});
    if (!drawing) throw new Error(`${context} could not sample its browser screenshot`);
    drawing.drawImage(bitmap, 0, 0);
    return Object.fromEntries(Object.entries(points).map(([name, point]) => {
      if (!point) return [name, null];
      const x = Math.floor(point.x), y = Math.floor(point.y);
      if (x < 0 || y < 0 || x >= bitmap.width || y >= bitmap.height) throw new Error(`${context} ${name} sample remains inside the viewport`);
      const [red, green, blue] = drawing.getImageData(x, y, 1, 1).data;
      return [name, `rgb(${red}, ${green}, ${blue})`];
    }));
  }, {screenshot, points: paints.points, context});
}

async function storedDocument(page) {
  return page.evaluate(({databaseName, storeName, documentKey}) => new Promise((resolve, reject) => {
    const open = indexedDB.open(databaseName);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction(storeName, "readonly");
      const request = transaction.objectStore(storeName).get(documentKey);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result ?? null);
      transaction.oncomplete = () => database.close();
      transaction.onerror = () => reject(transaction.error);
    };
  }), {databaseName, storeName, documentKey});
}

async function storedTasks(page) {
  const value = await storedDocument(page);
  return value === null ? null : JSON.parse(value).tasks;
}

async function holdDocumentTransaction(page) {
  await page.evaluate(({databaseName, storeName, documentKey}) => new Promise((resolve, reject) => {
    const open = indexedDB.open(databaseName);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction(storeName, "readwrite");
      const store = transaction.objectStore(storeName);
      let released = false;
      let anchored = false;
      let resolveCompletion;
      let rejectCompletion;
      const completion = new Promise((resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      });
      completion.catch(() => undefined);
      window.__customTaskTransactionHeld = false;
      window.__releaseCustomTaskTransaction = () => { released = true; };
      window.__customTaskTransactionCompletion = completion;
      const keepAlive = () => {
        const request = store.get(documentKey);
        request.onerror = () => {
          if (!anchored) reject(request.error);
        };
        request.onsuccess = () => {
          if (!anchored) {
            anchored = true;
            window.__customTaskTransactionHeld = true;
            resolve();
          }
          if (released) return;
          keepAlive();
        };
      };
      keepAlive();
      transaction.oncomplete = () => {
        window.__customTaskTransactionHeld = false;
        database.close();
        resolveCompletion();
      };
      transaction.onabort = () => {
        window.__customTaskTransactionHeld = false;
        database.close();
        rejectCompletion(transaction.error);
        if (!anchored) reject(transaction.error);
      };
      transaction.onerror = () => undefined;
    };
  }), {databaseName, storeName, documentKey});
}

async function releaseDocumentTransaction(page) {
  await page.evaluate(async () => {
    window.__releaseCustomTaskTransaction?.();
    await window.__customTaskTransactionCompletion;
  });
}

async function diagnostics(page) {
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const failedResponses = [];
  const catalogMethods = [];
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("requestfailed", request => failedRequests.push({url: request.url(), error: request.failure()?.errorText ?? null}));
  page.on("response", response => { if (response.status() >= 400) failedResponses.push({url: response.url(), status: response.status()}); });
  await page.route("**/task-catalog.v1.json", route => {
    catalogMethods.push(route.request().method());
    return route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
  });
  return {consoleErrors, pageErrors, failedRequests, failedResponses, catalogMethods};
}

async function delayCatalogue(page) {
  let fulfill;
  const released = new Promise(resolve => { fulfill = resolve; });
  const catalogMethods = [];
  await page.route("**/task-catalog.v1.json", async route => {
    catalogMethods.push(route.request().method());
    await released;
    await route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
  });
  return {catalogMethods, release: () => fulfill()};
}

async function openCatalogue(page) {
  await waitForTaskEditorReady(page);
  await page.getByRole("button", {name: "All tasks"}).click();
  await page.getByRole("heading", {name: "All tasks"}).waitFor({state: "visible"});
}

async function waitForTaskEditorReady(page) {
  await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
  await page.waitForFunction(() => {
    const textarea = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(textarea));
    return Boolean(editor?.getModel() && document.querySelector(".monaco-editor .view-lines"));
  });
  await page.waitForLoadState("networkidle");
}

async function fillTaskForm(page, record, testsText = JSON.stringify(record.tests)) {
  await page.getByRole("button", {name: "New task"}).click();
  await page.getByLabel("Task ID").fill(record.id);
  await page.getByLabel("Title").fill(record.title);
  await page.getByLabel("Description").fill(record.description);
  await page.getByLabel("Entry point").fill(record.entryPoint);
  await page.getByLabel("Starter code").fill(record.starterCode);
  await page.getByLabel("Reference solution").fill(record.solution);
  await page.getByLabel("Tests (JSON)").fill(testsText);
  if (record.topic) await page.getByLabel("Topic (optional)").selectOption(record.topic);
}

function rows(page) {
  return page.locator("main ul > li");
}

function customAlerts(page) {
  return page.locator('section[aria-label="Custom tasks"]').getByRole("alert");
}

async function activeDraft(page) {
  return page.evaluate(() => {
    const textarea = document.querySelector('textarea[aria-label="User JavaScript code"]');
    return (window.monaco?.editor.getEditors() ?? []).find(editor => editor.getDomNode()?.contains(textarea))?.getModel()?.getValue() ?? null;
  });
}

async function assertActiveDraft(page, expected, message) {
  await page.waitForFunction(expected => {
    const textarea = document.querySelector('textarea[aria-label="User JavaScript code"]');
    return (window.monaco?.editor.getEditors() ?? []).find(editor => editor.getDomNode()?.contains(textarea))?.getModel()?.getValue() === expected;
  }, expected);
  assert.equal(await activeDraft(page), expected, message);
}

async function outputText(page, expected) {
  const output = page.locator('[role="tabpanel"]:not([hidden]) pre');
  await output.waitFor({state: "visible"});
  await page.waitForFunction(expected => document.querySelector('[role="tabpanel"]:not([hidden]) pre')?.textContent?.trim() === expected, expected);
  return (await output.innerText()).trim();
}

async function setActiveDraft(page, previous, next) {
  await page.getByRole("button", {name: "Reveal solution", exact: true}).click();
  const actual = await page.evaluate(({previous, next}) => {
    const model = (window.monaco?.editor.getModels() ?? []).find(candidate => candidate.getValue() === previous);
    if (!model) return null;
    model.setValue(next);
    return model.getValue();
  }, {previous, next});
  assert.equal(actual, next, "the visible custom Monaco model receives the inert fixture without execution");
}

test("custom task controls validate accessibly, persist only custom definitions, and join real catalogue filters", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  const seen = await diagnostics(page);
  const tagged = customTask("custom-arrays", {topic: "Arrays"});
  const legacy = customTask("custom-legacy");

  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    const builtInCount = await rows(page).count();

    await page.getByRole("button", {name: "New task"}).click();
    await page.getByRole("button", {name: "Save task"}).click();
    const invalidAlert = customAlerts(page);
    await invalidAlert.waitFor({state: "visible"});
    assert.match(await invalidAlert.innerText(), /task|field|required|invalid/i, "invalid input is visibly announced");
    assert.equal(await page.getByLabel("Task ID").evaluate(node => node === document.activeElement), true, "invalid submission returns keyboard focus to the first invalid field");
    assert.equal(await rows(page).count(), builtInCount, "malformed form data remains unsaved");

    await fillTaskForm(page, tagged);
    await page.getByRole("button", {name: "Save task"}).click();
    const taggedRow = rows(page).filter({hasText: tagged.title});
    await taggedRow.waitFor({state: "visible"});
    assert.match(await taggedRow.innerText(), /Arrays/, "a tagged custom record is a real catalogue row");
    assert.equal(await taggedRow.locator("[data-task-ordinal]").innerText(), "03", "a created custom task receives and displays its immutable source ordinal");
    assert.equal(await page.getByRole("radio", {name: "Uncategorized", exact: true}).count(), 0, "the optional Uncategorized filter stays absent without an untagged custom row");

    const compactTests = JSON.stringify(legacy.tests);
    const paddedTests = compactTests + " ".repeat(importByteLimit + 1 - Buffer.byteLength(compactTests, "utf8"));
    assert.equal(Buffer.byteLength(paddedTests, "utf8"), importByteLimit + 1);
    await fillTaskForm(page, legacy, paddedTests);
    assert.equal((await page.getByLabel("Tests (JSON)").inputValue()).length, paddedTests.length, "the real form receives the entire padded input");
    await page.getByRole("button", {name: "Save task"}).click();
    const legacyRow = rows(page).filter({hasText: legacy.title});
    await legacyRow.waitFor({state: "visible"});
    assert.match(await legacyRow.innerText(), /Uncategorized/, "a legacy no-topic record uses the neutral label");
    assert.equal(await legacyRow.locator("[data-task-ordinal]").innerText(), "04", "later custom additions keep their own source ordinal");
    assert.equal(await page.getByRole("radio", {name: "Uncategorized", exact: true}).count(), 1, "the conditional Uncategorized filter appears only when an untagged custom record exists");

    const beforeInvalidForm = await storedDocument(page);
    assert.deepEqual(JSON.parse(beforeInvalidForm).tasks.find(record => record.id === legacy.id)?.tests, legacy.tests, "valid padded form JSON persists exactly its parsed tests");
    const overLimit = customTask("form-over-limit", {tests: [{args: Array(101).fill(0), expected: 0}]});
    await fillTaskForm(page, overLimit);
    await page.getByRole("button", {name: "Save task"}).click();
    const fixtureError = customAlerts(page).filter({hasText: /^custom task\.tests\[0\]\.args:/});
    await fixtureError.waitFor({state: "visible"});
    await page.waitForFunction(() => document.activeElement?.id === "custom-task-tests");
    const testsField = page.getByRole("textbox", {name: /^Tests \(JSON\)/});
    assert.equal(await testsField.getAttribute("aria-invalid"), "true", "the bounded fixture error marks Tests invalid");
    const errorId = await fixtureError.getAttribute("id");
    assert.ok(errorId, "the visible fixture error exposes an accessible description target");
    assert.equal(await testsField.getAttribute("aria-describedby"), errorId, "Tests describes its visible field-specific alert");
    assert.equal(await testsField.evaluate(node => node === document.activeElement), true, "focus returns to the accessible Tests field");
    assert.equal(await storedDocument(page), beforeInvalidForm, "101 arguments cannot add a form record or alter committed bytes");
    assert.equal(await rows(page).filter({hasText: overLimit.title}).count(), 0);
    await page.getByRole("button", {name: "Cancel", exact: true}).click();

    const search = page.getByRole("searchbox", {name: "Search tasks"});
    await search.fill("custom-arrays");
    assert.equal(await rows(page).count(), 1, "custom rows participate in the same search collection");
    await page.getByRole("radio", {name: "Arrays", exact: true}).check();
    assert.equal(await rows(page).count(), 1, "custom rows participate in the same topic filter");
    assert.equal(await taggedRow.locator("[data-task-ordinal]").innerText(), "03", "search and topic filtering never renumber a custom row");
    await page.getByRole("radio", {name: "Not started", exact: true}).check();
    assert.equal(await rows(page).count(), 1, "custom rows participate in the same status filter");
    await page.getByRole("radio", {name: "All statuses", exact: true}).check();
    await page.getByRole("radio", {name: "All topics", exact: true}).check();
    await search.fill("");

    assert.deepEqual(await storedTasks(page), [tagged, legacy], "only custom definitions are persisted in the versioned IndexedDB document");
    await page.waitForLoadState("networkidle");
    await page.reload({waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    await rows(page).filter({hasText: tagged.title}).waitFor({state: "visible"});
    await rows(page).filter({hasText: legacy.title}).waitFor({state: "visible"});

    await rows(page).filter({hasText: tagged.title}).getByRole("button", {name: /^Open(?: |$)/}).click();
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await assertActiveDraft(page, tagged.starterCode, "Open selects the persisted custom task through the existing workspace");
    const editedDraft = "function echo(value) { return `${value}`; }";
    await setActiveDraft(page, tagged.starterCode, editedDraft);
    await page.getByRole("button", {name: "Test solution"}).click();
    const actualResult = await outputText(page, "All tests passed: 1/1");
    assert.match(actualResult, /1\/1/, "the inert custom task reaches a real Test result before catalogue navigation");
    await page.getByLabel(/Hints \(\d+\): Показать подсказки|Hints \(\d+\): Показаны подсказки/).click();
    await page.getByRole("button", {name: "All tasks"}).click();
    await page.getByRole("heading", {name: "All tasks"}).waitFor({state: "visible"});
    assert.equal(await rows(page).filter({hasText: tagged.title}).locator("[data-task-ordinal]").innerText(), "03", "current-task grouping retains the custom source ordinal");
    await page.getByRole("button", {name: "Back to task"}).click();
    assert.match(await page.getByLabel(/Hints \(\d+\): Показаны подсказки/).getAttribute("aria-label"), /Показаны подсказки/, "Back preserves the custom task's active tab");
    await assertActiveDraft(page, editedDraft, "Back preserves the custom draft without a second state owner");
    assert.equal(await outputText(page, actualResult), actualResult, "Back preserves the custom task's actual result");

    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
    assert.deepEqual(seen.catalogMethods, ["GET", "GET"], "the reload reaches one inert catalogue GET per document");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("rejected JSON imports preserve the visible error, active catalogue search and list; valid JSON round-trips custom tasks", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({locale: "ru-RU"});
  const page = await context.newPage();
  const seen = await diagnostics(page);
  const existing = customTask("existing", {topic: "Logic"});
  const legacy = customTask("legacy-import", {description: "Uncategorized task 🐈 with an escaped quote \" and backslash \\."});
  const firstArguments = Array.from({length: 100}, (_, index) => index);
  const program = "function echo(...values) { return values.length * 1000 + values[values.length - 1]; }";
  const runnable = customTask("runnable-import", {
    topic: "Numbers", description: "Inert positional fixture 🐈.", starterCode: program, solution: program,
    tests: [{args: firstArguments, expected: 100099}, ...Array.from({length: 31}, (_, index) => ({args: [index + 1], expected: 1001 + index}))],
  });
  const held = customTask("obsolete-file-read");
  const heldName = "custom-intake-held.json";
  const above = importPayload("custom-intake-above.json", [customTask("oversized-file", {description: "Unicode makes UTF-8 different 🐈."})], importByteLimit + 1);
  const below = importPayload("custom-intake-below.json", [runnable], importByteLimit - 1);
  const at = importPayload("retry.json", [legacy], importByteLimit);

  try {
    await seedLegacyDocument(page, JSON.stringify({version: 1, tasks: [existing]}));
    await page.addInitScript(({heldName, databaseName, storeName, documentKey}) => {
      window.__customIntakeReads = [];
      window.__customIntakePuts = 0;
      const nativeText = File.prototype.text;
      File.prototype.text = function() {
        window.__customIntakeReads.push({name: this.name, size: this.size});
        if (this.name !== heldName) return nativeText.call(this);
        return nativeText.call(this).then(text => new Promise(resolve => {
          window.__releaseCustomIntakeRead = () => {
            resolve(text);
            return new Promise(done => setTimeout(done, 0));
          };
        }));
      };
      const nativePut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(value, key) {
        if (this.transaction.db.name === databaseName && this.name === storeName && key === documentKey) window.__customIntakePuts++;
        return nativePut.call(this, value, key);
      };
    }, {heldName, databaseName, storeName, documentKey});
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    const existingRow = rows(page).filter({hasText: existing.title});
    await existingRow.getByRole("button", {name: /^Open(?: |$)/}).click();
    const originalDraft = "function echo(value) { return `draft:${value}`; }";
    await assertActiveDraft(page, existing.starterCode, "the existing custom task opens before testing rejected imports");
    await setActiveDraft(page, existing.starterCode, originalDraft);
    await openCatalogue(page);
    const search = page.getByRole("searchbox", {name: "Search tasks"});
    await search.fill(existing.id);
    assert.equal(await rows(page).count(), 1, "the inert existing custom row establishes the filtered catalogue prestate");
    const legacyBefore = await page.evaluate(key => localStorage.getItem(key), legacyStorageKey);
    const before = await storedDocument(page);
    const putsBefore = await page.evaluate(() => window.__customIntakePuts);
    assert.deepEqual(JSON.parse(before).tasks, [existing], "a committed known document anchors the no-write assertions");
    assert.ok(putsBefore > 0, "the write observer saw the native migration of that known document");

    const badFile = page.getByLabel("Import tasks JSON");
    assert.equal(await badFile.getAttribute("accept"), "application/json", "native import control filters for JSON files");
    const filePresentation = badFile.locator("xpath=..");
    await filePresentation.getByText("Choose file", {exact: true}).waitFor({state: "visible"});
    await filePresentation.getByText("No file selected", {exact: true}).waitFor({state: "visible"});
    await badFile.focus();
    assert.equal(await badFile.evaluate(node => node === document.activeElement), true, "the native JSON control remains keyboard focusable");
    const chooserOpened = page.waitForEvent("filechooser");
    await badFile.press("Enter");
    const chooser = await chooserOpened;
    await chooser.setFiles({name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{")});
    const alert = customAlerts(page);
    await alert.waitFor({state: "visible"});
    assert.match(await alert.innerText(), /import|JSON|invalid|error/i, "malformed import is visibly recoverable");
    assert.equal(await badFile.evaluate(input => input.files?.length), 0, "every attempted native-file import immediately clears its selection");
    assert.equal(await storedDocument(page), before, "malformed import cannot partially mutate the IndexedDB document");
    assert.equal(await search.inputValue(), existing.id, "a rejected import preserves the active catalogue search");
    assert.equal(await rows(page).count(), 1, "a rejected import preserves the filtered visible catalogue list");
    await rows(page).filter({hasText: existing.title}).waitFor({state: "visible"});

    await badFile.setInputFiles({name: "collision.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({version: 1, tasks: [customTask("race")]}))});
    await alert.waitFor({state: "visible"});
    assert.equal(await storedDocument(page), before, "built-in collision cannot partially mutate the IndexedDB document");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyStorageKey), legacyBefore, "legacy data remains untouched after migration and rejected imports");
    assert.equal(await search.inputValue(), existing.id, "a second rejected import retains the active catalogue search");
    assert.equal(await rows(page).count(), 1, "a second rejected import retains the filtered visible catalogue list");

    const validPrefix = customTask("valid-before-invalid-fixture");
    const invalidLater = customTask("invalid-later-fixture", {tests: [{args: ["valid"], expected: "valid"}, {args: [...firstArguments, 100], expected: "invalid"}]});
    await badFile.setInputFiles(importPayload("invalid-later.json", [validPrefix, invalidLater]));
    await alert.filter({hasText: /^custom tasks\.tasks\[1\]\.tests\[1\]\.args:/}).waitFor({state: "visible"});
    assert.equal(await storedDocument(page), before, "an invalid later fixture preserves the exact committed document");
    assert.equal(await page.evaluate(() => window.__customIntakePuts), putsBefore, "no valid prefix reaches an IndexedDB put");

    const heldPayload = importPayload(heldName, [held]);
    await badFile.setInputFiles(heldPayload);
    await page.waitForFunction(() => typeof window.__releaseCustomIntakeRead === "function");
    const readsWithHeldFile = await page.evaluate(() => window.__customIntakeReads);
    assert.deepEqual(readsWithHeldFile.at(-1), {name: heldName, size: heldPayload.buffer.length}, "a valid file enters the real File.text boundary and is held before commit");
    assert.equal(await storedDocument(page), before, "the held import has not modified the committed document");

    assert.ok(above.buffer.toString("utf8").length < importByteLimit, "the oversized file would fit a UTF-16 ceiling");
    await badFile.setInputFiles(above);
    const sizeAlert = alert.filter({hasText: /1[ ,.]?048[ ,.]?576\s*bytes|1\s*MiB/i});
    await sizeAlert.waitFor({state: "visible"});
    const sizeMessage = await sizeAlert.innerText();
    assert.match(sizeMessage, /smaller|at most|up to|maximum|limit|or less|exceed|too large|larger/i, "the oversized file error gives an actionable size limit");
    assert.deepEqual(await page.evaluate(() => window.__customIntakeReads), readsWithHeldFile, "1 MiB + 1 rejects before any File.text call");
    await page.evaluate(() => window.__releaseCustomIntakeRead());
    assert.equal(await sizeAlert.innerText(), sizeMessage, "the obsolete read cannot replace the latest size error");
    assert.equal(await storedDocument(page), before, "the superseded valid file cannot commit when its read resolves");
    assert.equal(await page.evaluate(() => window.__customIntakePuts), putsBefore, "neither the oversized attempt nor its superseded read starts a write");
    assert.equal(await search.inputValue(), existing.id, "oversize rejection and supersession preserve active search");
    assert.equal(await rows(page).count(), 1);
    await existingRow.waitFor({state: "visible"});
    await page.getByRole("button", {name: "Back to task"}).click();
    await assertActiveDraft(page, originalDraft, "rejection and pre-commit cancellation preserve the active editor draft");
    await openCatalogue(page);
    await search.fill("");

    await badFile.setInputFiles(below);
    await rows(page).filter({hasText: runnable.title}).waitFor({state: "visible"});
    assert.deepEqual(await storedTasks(page), [existing, runnable], "1 MiB - 1 commits only the accepted file");

    await badFile.setInputFiles({name: "retry.json", mimeType: "application/json", buffer: Buffer.from("{")});
    await alert.waitFor({state: "visible"});
    await search.fill("");
    await badFile.setInputFiles(at);
    await rows(page).filter({hasText: legacy.title}).waitFor({state: "visible"});
    assert.match(await rows(page).filter({hasText: legacy.title}).innerText(), /Uncategorized/, "valid legacy import remains usable");
    const afterReads = await page.evaluate(() => window.__customIntakeReads);
    assert.deepEqual(afterReads.slice(readsWithHeldFile.length), [
      {name: below.name, size: importByteLimit - 1},
      {name: at.name, size: 1},
      {name: at.name, size: importByteLimit},
    ], "both inclusive controls reach File.text, including a same-name retry after malformed JSON");
    assert.equal(await page.evaluate(() => window.__customIntakePuts), putsBefore + 2, "only the two valid files reach a write");
    assert.equal(await rows(page).filter({hasText: validPrefix.title}).count(), 0, "clearing search exposes no rejected prefix row");
    assert.equal(await rows(page).filter({hasText: held.title}).count(), 0, "clearing search exposes no obsolete file row");

    const exported = await downloadCustomTasks(page);
    const exportsExpected = {version: 1, tasks: [existing, runnable, legacy]};
    assert.deepEqual(JSON.parse(exported.toString("utf8")), exportsExpected, "export reads only the committed custom snapshot");
    assert.ok(exported.length <= importByteLimit, "the canonical export remains small enough for supported v1 intake");
    const fresh = await browser.newContext({locale: "ru-RU"});
    try {
      const freshPage = await fresh.newPage();
      const freshSeen = await diagnostics(freshPage);
      await freshPage.goto(baseUrl, {waitUntil: "domcontentloaded"});
      await openCatalogue(freshPage);
      const freshInput = freshPage.getByLabel("Import tasks JSON");
      await freshPage.waitForFunction(() => document.querySelector('input[type="file"][accept="application/json"]')?.disabled === false);
      assert.deepEqual(await storedTasks(freshPage), [], "a fresh context begins with an independent empty repository");
      await freshInput.setInputFiles({name: "fresh-roundtrip.json", mimeType: "application/json", buffer: exported});
      const runnableRow = rows(freshPage).filter({hasText: runnable.title});
      await runnableRow.waitFor({state: "visible"});
      assert.deepEqual(JSON.parse(await storedDocument(freshPage)), exportsExpected, "reimport preserves every exported custom record, included metadata and escapes");
      await runnableRow.getByRole("button", {name: /^Open(?: |$)/}).click();
      await assertActiveDraft(freshPage, program, "opening the imported fixture uses its unedited inert starter");
      const args = freshPage.getByLabel("Arguments JSON array", {exact: true});
      assert.equal(await args.inputValue(), JSON.stringify(firstArguments), "the default positional input comes untouched from all 100 fixture entries");
      await freshPage.getByRole("button", {name: "Run Code", exact: true}).click();
      const resultPanel = freshPage.getByRole("tabpanel", {name: "Tests", exact: true});
      await resultPanel.getByText("Run completed", {exact: true}).waitFor({state: "visible"});
      assert.equal(await resultPanel.locator("dt", {hasText: /^Actual$/}).locator("xpath=following-sibling::dd").innerText(), "100099");
      assert.equal(await resultPanel.locator("dt", {hasText: /^Expected$/}).locator("xpath=following-sibling::dd").innerText(), "100099");
      await resultPanel.getByText("Matches expected result", {exact: true}).waitFor({state: "visible"});
      await freshPage.getByRole("button", {name: "Test solution", exact: true}).click();
      assert.equal(await outputText(freshPage, "All tests passed: 32/32"), "All tests passed: 32/32");
      await resultPanel.getByText("Passed: 32/32", {exact: true}).waitFor({state: "visible"});
      assert.deepEqual(freshSeen.consoleErrors, []);
      assert.deepEqual(freshSeen.pageErrors, []);
      assert.deepEqual(freshSeen.failedRequests, []);
      assert.deepEqual(freshSeen.failedResponses, []);
      assert.deepEqual(freshSeen.catalogMethods, ["GET"]);
    } finally {
      await fresh.close();
    }

    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
    assert.deepEqual(seen.catalogMethods, ["GET"], "the browser case reaches exactly one inert catalogue GET");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Tzeentch Industrial wraps a long rejected import inside the live catalogue workspace", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 622, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const seen = await diagnostics(page);
  const duplicateId = "longimportedtaskidentifier".repeat(12);
  const duplicate = customTask(duplicateId, {title: "Long rejected import"});
  const valid = customTask("valid-import-after-long-error", {title: "Valid retry import"});

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the long import scenario starts from the inert catalogue fixture");
    await waitForTaskEditorReady(page);

    const themeTrigger = page.getByRole("button", {name: /Choose theme.*current:/i});
    await themeTrigger.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    const constructions = page.getByRole("group", {name: "Header construction", exact: true});
    if (!await constructions.isVisible()) await themeTrigger.click();
    await constructions.getByRole("button", {name: "Industrial", exact: true}).click();
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});

    const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
    await search.fill("Race fixture");
    const importTasks = page.getByLabel("Import tasks JSON");
    const before = await storedDocument(page);
    const alert = customAlerts(page);
    await importTasks.setInputFiles({
      name: "duplicate-long-id.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({version: 1, tasks: [duplicate, duplicate]})),
    });
    await alert.waitFor({state: "visible"});
    assert.match(await alert.innerText(), new RegExp(duplicateId.slice(0, 48)), "the duplicate import exposes its real long identifier to the user");
    assert.equal(await importTasks.evaluate(input => input.files?.length), 0, "the rejected native import clears its file selection");
    assert.deepEqual(await storedDocument(page), before, "the duplicate document cannot mutate custom-task storage");

    for (const width of [622, 834]) {
      await page.setViewportSize({width, height: 1000});
      const geometry = await page.evaluate(() => {
        const alert = document.querySelector('section[aria-label="Custom tasks"] [role="alert"]');
        const workspace = document.querySelector('[data-cattasks-workspace]');
        const controls = alert?.closest('section[aria-label="Custom tasks"]');
        const actions = controls?.querySelectorAll('button, input[type="file"]') ?? [];
        if (!alert || !workspace || !controls) throw new Error("long-import geometry anchors unavailable");
        const rect = node => {
          const box = node.getBoundingClientRect();
          return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
        };
        const alertStyle = getComputedStyle(alert);
        return {
          alert: {...rect(alert), scrollWidth: alert.scrollWidth, clientWidth: alert.clientWidth, lineHeight: Number.parseFloat(alertStyle.lineHeight) || Number.parseFloat(alertStyle.fontSize) * 1.2},
          workspace: rect(workspace),
          controls: rect(controls),
          actions: Array.from(actions).filter(node => node.getClientRects().length > 0).map(rect),
          documentSpill: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      assert.ok(geometry.alert.left >= geometry.workspace.left - 1 && geometry.alert.right <= geometry.workspace.right + 1, `Tzeentch Industrial ${width}px shows the full rejected-import alert inside the live workspace`);
      assert.ok(geometry.alert.left >= geometry.controls.left - 1 && geometry.alert.right <= geometry.controls.right + 1, `Tzeentch Industrial ${width}px keeps the alert inside Custom tasks`);
      assert.ok(geometry.alert.scrollWidth <= geometry.alert.clientWidth, `Tzeentch Industrial ${width}px wraps the long error instead of clipping it`);
      assert.ok(geometry.alert.height > geometry.alert.lineHeight * 1.5, `Tzeentch Industrial ${width}px renders the long error across multiple visible lines`);
      assert.ok(geometry.actions.every(action => action.left >= geometry.workspace.left - 1 && action.right <= geometry.workspace.right + 1), `Tzeentch Industrial ${width}px keeps each import management action visible with the alert`);
      assert.equal(geometry.documentSpill, 0, `Tzeentch Industrial ${width}px long import creates no document overflow`);
    }

    await importTasks.setInputFiles({name: "valid-retry.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({version: 1, tasks: [valid]}))});
    await alert.waitFor({state: "hidden"});
    assert.deepEqual(await storedTasks(page), [valid], "a valid retry remains available after the wrapped rejection");
    assert.equal(await search.inputValue(), "Race fixture", "the rejected import and valid retry retain the active catalogue search");
    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
    assert.deepEqual(seen.catalogMethods, ["GET"], "the long import scenario uses one inert catalogue request");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("all six palettes keep real custom-task creation and import surfaces readable", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 430, height: 1440}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const palettes = [
    {name: "Light"}, {name: "Dark"}, {name: "Khorne"}, {name: "Nurgle"}, {name: "Slaanesh", construction: "Armor"}, {name: "Tzeentch", construction: "Armor"},
  ];
  const failures = [];
  try {
    const seen = await diagnostics(page);
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the palette contrast contract starts from the inert catalogue fixture");
    await openCatalogue(page);
    const filters = page.getByRole("button", {name: "Filters", exact: true});
    const compactFiltersWereClosed = await filters.isVisible() && await filters.getAttribute("aria-expanded") === "false";
    if (compactFiltersWereClosed) await filters.click();
    const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
    await search.fill("Race fixture");
    for (const name of ["Khorne", "Nurgle"]) {
      await chooseTheme(page, name);
      const summary = page.getByRole("status").filter({hasText: "Active filters:"});
      await summary.waitFor({state: "visible"});
      const summaryText = page.getByText(/^Active filters:/).filter({hasText: "Race fixture"}).first();
      await summaryText.waitFor({state: "visible"});
      await summaryText.scrollIntoViewIfNeeded();
      assert.match(await summaryText.innerText(), /Active filters:.*Search: Race fixture/, `${name} names the active matching search in its public filter summary`);
      const summaryPaints = await summaryText.evaluate(node => {
        const box = node.getBoundingClientRect(), parent = node.parentElement?.getBoundingClientRect(), style = getComputedStyle(node);
        if (!parent) throw new Error("active filter summary has no painted backing container");
        return {color: style.color, points: {summarySurface: {x: Math.max(parent.left + 2, box.left - 4), y: Math.max(parent.top + 2, box.top - 3)}}};
      });
      const summarySurfaces = await paintedCustomSurfaces(page, summaryPaints, `${name} active filter summary`);
      const ratio = contrastRatio(summaryPaints.color, summarySurfaces.summarySurface, `${name} active filter summary`);
      assert.ok(ratio >= 4.5, `${name} active filter summary keeps >=4.5:1 text contrast against its painted surface (${summaryPaints.color} on ${summarySurfaces.summarySurface}; got ${ratio.toFixed(2)}:1)`);
    }
    if (compactFiltersWereClosed) await filters.click();
    await page.getByRole("button", {name: "New task", exact: true}).click();

    for (const palette of palettes) {
      await chooseTheme(page, palette.name, palette.construction);
      await page.getByRole("button", {name: "Save task", exact: true}).click();
      await customAlerts(page).waitFor({state: "visible"});
      const validationPaints = await customControlPaints(page);
      const validationSurfaces = await paintedCustomSurfaces(page, validationPaints, `${palette.name} validation`);
      assert.ok(validationPaints.validation, `${palette.name} exposes live validation text before typed input clears field errors`);
      const input = page.getByLabel("Task ID");
      await input.fill(`contrast-${palette.name.toLowerCase()}`);
      const newTask = page.getByRole("button", {name: "New task", exact: true});
      await newTask.focus(); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab");
      const paints = await customControlPaints(page);
      const surfaces = await paintedCustomSurfaces(page, paints, `${palette.name} controls`);
      assert.equal(surfaces.newTaskFocusOutline, paints.newTask.outline, `${palette.name} New task keyboard focus paints its computed outline color on the actual browser surface`);
      const cancel = page.getByRole("button", {name: "Cancel", exact: true});
      await cancel.focus(); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab");
      const cancelPaints = await customControlPaints(page);
      const cancelSurfaces = await paintedCustomSurfaces(page, cancelPaints, `${palette.name} Cancel controls`);
      assert.equal(cancelSurfaces.cancelFocusOutline, cancelPaints.cancel.outline, `${palette.name} Cancel keyboard focus paints its computed outline color on the actual browser surface`);
      const samples = [
        ["creation label", paints.inputLabel.color, surfaces.labelSurface, 4.5],
        ["typed Task ID", paints.input.color, surfaces.inputSurface, 4.5],
        ["import label", paints.importLabel.color, surfaces.importerSurface, 4.5],
        ["file-selection helper", paints.helper.color, surfaces.helperSurface, 4.5],
        ["validation text", validationPaints.validation.color, validationSurfaces.validationSurface, 4.5],
        ["Task ID boundary", paints.input.border, surfaces.inputInterior, 3],
        ["import boundary", paints.importBoundary.border, surfaces.importerInterior, 3],
        ["New task keyboard focus", paints.newTask.outline, surfaces.newTaskFocusAdjacent, 3],
        ["Cancel keyboard focus", cancelPaints.cancel.outline, cancelSurfaces.cancelFocusAdjacent, 3],
      ];
      for (const [label, foreground, background, minimum] of samples) {
        const ratio = contrastRatio(foreground, background, `${palette.name} ${label}`);
        if (ratio < minimum) failures.push(`${palette.name}${palette.construction ? ` ${palette.construction}` : ""} ${label}: ${ratio.toFixed(2)}:1 (${foreground} on ${background}; minimum ${minimum}:1)`);
      }
      if (!paints.newTaskFocusVisible || paints.newTask.outlineStyle === "none" || paints.newTask.outlineStyle === "hidden" || Number.parseFloat(paints.newTask.outlineWidth) <= 0) failures.push(`${palette.name}${palette.construction ? ` ${palette.construction}` : ""} New task does not retain a visible positive-width keyboard focus outline`);
      if (!cancelPaints.cancelFocusVisible || cancelPaints.cancel.outlineStyle === "none" || cancelPaints.cancel.outlineStyle === "hidden" || Number.parseFloat(cancelPaints.cancel.outlineWidth) <= 0) failures.push(`${palette.name}${palette.construction ? ` ${palette.construction}` : ""} Cancel does not retain a visible positive-width keyboard focus outline`);
    }
    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
    assert.deepEqual(seen.catalogMethods, ["GET"], "the contrast contract uses one inert catalogue request");
    assert.deepEqual(failures, [], `custom-task contrast failures across all palettes:\n${failures.join("\n")}`);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("390 by 844 keyboard New task activation focuses Task ID and Cancel restores its opener", {timeout: 45_000}, async t => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 390, height: 844}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const seen = await diagnostics(page);
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the mobile focus observation starts from the inert catalogue fixture");
    await openCatalogue(page);
    const newTask = page.getByRole("button", {name: "New task", exact: true});
    await newTask.focus(); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab");
    const observation = await assertVisibleFocusOutline(newTask, "390x844 New task before activation");
    await page.keyboard.press("Enter");
    const taskId = page.getByLabel("Task ID");
    await taskId.waitFor({state: "visible"});
    await page.waitForFunction(() => document.activeElement?.id === "custom-task-id", undefined, {timeout: 2_000});
    const afterActivation = await page.evaluate(() => ({tag: document.activeElement?.tagName ?? null, id: document.activeElement?.id ?? null, label: document.activeElement?.getAttribute("aria-label") ?? null}));
    assert.equal(await taskId.evaluate(input => input === document.activeElement), true, "keyboard activation focuses the first required Task ID field");
    const cancel = page.getByRole("button", {name: "Cancel", exact: true});
    for (let tabCount = 0; tabCount < 9 && !await cancel.evaluate(button => button === document.activeElement); tabCount += 1) {
      await page.keyboard.press("Tab");
    }
    assert.equal(await cancel.evaluate(button => button === document.activeElement), true, "Cancel is reached through the form's real keyboard tab order");
    await assertVisibleFocusOutline(cancel, "390x844 Cancel before activation");
    await page.keyboard.press("Enter");
    await taskId.waitFor({state: "hidden"});
    const newTaskHandle = await newTask.elementHandle();
    try {
      await page.waitForFunction(button => document.activeElement === button, newTaskHandle, {timeout: 2_000});
    } finally {
      await newTaskHandle?.dispose();
    }
    const afterCancel = await assertVisibleFocusOutline(newTask, "390x844 restored New task");
    t.diagnostic(`390x844 New task focus handoff: ${JSON.stringify({beforeActivation: observation, afterActivation, afterCancel})}`);
    assert.equal(observation.active, true, "New task remains reachable through the real keyboard path at the catalogue handoff viewport");
    assert.ok(observation.top >= 0 && observation.bottom <= observation.viewportHeight, "New task is visible when its focus is recorded at the catalogue handoff viewport");
    assert.equal(afterCancel.active, true, "Cancel restores keyboard focus to the New task opener");
    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("legacy migration retains the raw v1 document and IndexedDB remains authoritative after reload", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const existing = customTask("persisted", {topic: "Logic"});
  const added = customTask("after-migration", {topic: "Numbers"});
  const oversized = customTask("archived-over-limit", {
    topic: "Strings", hints: ["An escaped quote \" and backslash \\."],
    description: "🦊".repeat(importByteLimit / 4),
    tests: [{args: Array(101).fill(0), expected: "0"}, ...Array.from({length: 32}, () => ({args: ["valid"], expected: "valid"}))],
  });
  const legacyRecords = [existing, oversized];
  const legacyRaw = ` \n${JSON.stringify({version: 1, tasks: legacyRecords})}\n`;
  assert.ok(Buffer.byteLength(legacyRaw, "utf8") > importByteLimit, "the stored archive exceeds the byte, test-count and fixture-entry limits");
  await seedLegacyDocument(context, legacyRaw);
  const page = await context.newPage();
  const seen = await diagnostics(page);
  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    await rows(page).filter({hasText: existing.title}).waitFor({state: "visible"});
    await rows(page).filter({hasText: oversized.title}).waitFor({state: "visible"});
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyStorageKey), legacyRaw, "migration never rewrites the original legacy document");
    assert.equal(await storedDocument(page), legacyRaw, "migration commits all original legacy bytes to IndexedDB");
    await fillTaskForm(page, added);
    await page.getByRole("button", {name: "Save task"}).click();
    await rows(page).filter({hasText: added.title}).waitFor({state: "visible"});
    await page.reload({waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    await rows(page).filter({hasText: existing.title}).waitFor({state: "visible"});
    await rows(page).filter({hasText: oversized.title}).waitFor({state: "visible"});
    await rows(page).filter({hasText: added.title}).waitFor({state: "visible"});
    assert.deepEqual(await storedTasks(page), [...legacyRecords, added], "reload reads the over-limit IndexedDB document and subsequent append without remigrating duplicates");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyStorageKey), legacyRaw, "subsequent appends keep legacy bytes untouched");
    const archive = await downloadCustomTasks(page);
    assert.ok(archive.length > importByteLimit, "the exported archival snapshot still exceeds intake size");
    assert.deepEqual(JSON.parse(archive.toString("utf8")), {version: 1, tasks: [...legacyRecords, added]}, "archive export preserves every custom record, fixture, metadata field and escape");
    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
    assert.deepEqual(seen.catalogMethods, ["GET", "GET"]);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("a delayed import uses current readiness and export stays blocked until the first successful storage read", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  const existing = customTask("saved-before-ready", {topic: "Logic"});
  const delayed = customTask("delayed-after-ready", {topic: "Arrays"});
  await page.addInitScript(({key, existing}) => localStorage.setItem(key, JSON.stringify({version: 1, tasks: [existing]})), {key: legacyStorageKey, existing});
  await page.addInitScript(() => {
    const original = File.prototype.text;
    window.__releaseDelayedImport = null;
    File.prototype.text = function() {
      return new Promise((resolve, reject) => {
        window.__releaseDelayedImport = () => original.call(this).then(resolve, reject);
      });
    };
  });
  const seen = await diagnostics(page);
  const delayedCatalog = await delayCatalogue(page);

  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await page.getByRole("button", {name: "All tasks"}).click();
    await page.getByRole("heading", {name: "All tasks"}).waitFor({state: "visible"});
    const exportButton = page.getByRole("button", {name: "Export tasks"});
    await exportButton.waitFor({state: "visible"});
    assert.equal(await exportButton.isDisabled(), true, "export cannot create an empty backup before the saved custom document has been read");

    const input = page.getByLabel("Import tasks JSON");
    await input.setInputFiles({name: "delayed.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({version: 1, tasks: [delayed]}))});
    delayedCatalog.release();
    await rows(page).filter({hasText: existing.title}).waitFor({state: "visible"});
    await page.waitForFunction(() => typeof window.__releaseDelayedImport === "function");
    await page.evaluate(() => window.__releaseDelayedImport());
    await rows(page).filter({hasText: delayed.title}).waitFor({state: "visible"});
    assert.equal(await exportButton.isDisabled(), false, "a successful initial read, including a nonempty saved collection, enables export");
    assert.deepEqual(await storedTasks(page), [existing, delayed], "the delayed file is validated against current catalogue and repository state, not the stale pre-load render");
    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
    assert.deepEqual(delayedCatalog.catalogMethods, ["GET"]);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("two queued IndexedDB appends commit both tasks and a fresh third page reads both", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const firstPage = await context.newPage();
  const secondPage = await context.newPage();
  const firstSeen = await diagnostics(firstPage);
  const secondSeen = await diagnostics(secondPage);
  const first = customTask("first-tab-task", {topic: "Arrays"});
  const second = customTask("second-tab-task", {topic: "Strings"});

  try {
    await Promise.all([firstPage.goto(baseUrl, {waitUntil: "domcontentloaded"}), secondPage.goto(baseUrl, {waitUntil: "domcontentloaded"})]);
    await Promise.all([openCatalogue(firstPage), openCatalogue(secondPage)]);
    await holdDocumentTransaction(firstPage);
    assert.equal(await firstPage.evaluate(() => window.__customTaskTransactionHeld), true, "the holder has completed an actual IndexedDB read and remains active before either append is scheduled");
    await Promise.all([
      fillTaskForm(firstPage, first).then(() => firstPage.getByRole("button", {name: "Save task"}).click()),
      fillTaskForm(secondPage, second).then(() => secondPage.getByRole("button", {name: "Save task"}).click()),
    ]);
    assert.equal(await rows(firstPage).filter({hasText: first.title}).count(), 0, "the held real IndexedDB transaction prevents the first UI append from completing");
    assert.equal(await rows(secondPage).filter({hasText: second.title}).count(), 0, "the held real IndexedDB transaction prevents the second UI append from completing");
    await releaseDocumentTransaction(firstPage);
    await Promise.all([
      rows(firstPage).filter({hasText: first.title}).waitFor({state: "visible"}),
      rows(secondPage).filter({hasText: second.title}).waitFor({state: "visible"}),
    ]);
    const thirdPage = await context.newPage();
    const thirdSeen = await diagnostics(thirdPage);
    await thirdPage.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await openCatalogue(thirdPage);
    await rows(thirdPage).filter({hasText: first.title}).waitFor({state: "visible"});
    await rows(thirdPage).filter({hasText: second.title}).waitFor({state: "visible"});
    assert.deepEqual((await storedTasks(thirdPage)).map(task => task.id).sort(), [first.id, second.id].sort(), "a fresh page reads both committed records after the forced transaction queue");
    for (const seen of [firstSeen, secondSeen, thirdSeen]) {
      assert.deepEqual(seen.consoleErrors, []);
      assert.deepEqual(seen.pageErrors, []);
      assert.deepEqual(seen.failedRequests, []);
      assert.deepEqual(seen.failedResponses, []);
      assert.deepEqual(seen.catalogMethods, ["GET"]);
    }
  } finally {
    await context.close();
    await browser.close();
  }
});

test("aborted and rejected IndexedDB document writes never publish a task, and Retry permits a later commit", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const existing = customTask("failure-existing", {topic: "Logic"});
  const incoming = customTask("failure-incoming", {topic: "Numbers"});
  const legacyRaw = JSON.stringify({version: 1, tasks: [existing]});
  await context.addInitScript(({legacyStorageKey, legacyRaw, storeName, documentKey}) => {
    localStorage.setItem(legacyStorageKey, legacyRaw);
    const nativePut = IDBObjectStore.prototype.put;
    window.__abortNextCustomTaskWrite = false;
    window.__rejectNextCustomTaskWrite = false;
    IDBObjectStore.prototype.put = function(value, key) {
      if (this.name === storeName && key === documentKey) {
        if (window.__abortNextCustomTaskWrite) {
          window.__abortNextCustomTaskWrite = false;
          const request = nativePut.call(this, value, key);
          request.addEventListener("success", () => this.transaction.abort(), {once: true});
          return request;
        }
        if (window.__rejectNextCustomTaskWrite) {
          window.__rejectNextCustomTaskWrite = false;
          throw new DOMException("quota", "QuotaExceededError");
        }
      }
      return nativePut.call(this, value, key);
    };
  }, {legacyStorageKey, legacyRaw, storeName, documentKey});
  const page = await context.newPage();
  const seen = await diagnostics(page);

  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    await rows(page).filter({hasText: existing.title}).waitFor({state: "visible"});
    const before = await storedDocument(page);

    await fillTaskForm(page, incoming);
    await page.evaluate(() => { window.__abortNextCustomTaskWrite = true; });
    await page.getByRole("button", {name: "Save task"}).click();
    const alert = customAlerts(page);
    await alert.waitFor({state: "visible"});
    assert.match(await alert.innerText(), /storage|save|abort|error/i, "an aborted transaction is announced as a recoverable save failure");
    assert.equal(await rows(page).filter({hasText: incoming.title}).count(), 0, "an aborted transaction cannot publish an in-memory task");
    assert.equal(await storedDocument(page), before, "an aborted transaction leaves the committed document byte-for-byte unchanged");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyStorageKey), legacyRaw, "an aborted transaction leaves legacy bytes untouched");

    await page.getByRole("button", {name: "Retry storage"}).click();
    await page.evaluate(() => { window.__rejectNextCustomTaskWrite = true; });
    await page.getByRole("button", {name: "Save task"}).click();
    await alert.waitFor({state: "visible"});
    assert.match(await alert.innerText(), /storage|quota|save|error/i, "a synchronous IndexedDB write rejection is recoverable");
    assert.equal(await storedDocument(page), before, "a rejected document write cannot commit a valid prefix");

    await page.getByRole("button", {name: "Retry storage"}).click();
    await page.getByRole("button", {name: "Save task"}).click();
    await rows(page).filter({hasText: incoming.title}).waitFor({state: "visible"});
    assert.deepEqual(await storedTasks(page), [existing, incoming], "a later valid retry commits exactly one complete document");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyStorageKey), legacyRaw, "a recovered commit still does not rewrite legacy data");
    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
    assert.deepEqual(seen.catalogMethods, ["GET"]);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("an unavailable initial IndexedDB open blocks export until Retry migrates the untouched legacy document", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const existing = customTask("open-retry-existing", {topic: "Strings"});
  const legacyRaw = JSON.stringify({version: 1, tasks: [existing]});
  await context.addInitScript(({legacyStorageKey, legacyRaw}) => {
    localStorage.setItem(legacyStorageKey, legacyRaw);
    const nativeIndexedDb = window.indexedDB;
    window.__rejectCustomTaskOpen = true;
    Object.defineProperty(window, "indexedDB", {
      configurable: true,
      get() {
        if (window.__rejectCustomTaskOpen) throw new DOMException("unavailable", "InvalidStateError");
        return nativeIndexedDb;
      },
    });
  }, {legacyStorageKey, legacyRaw});
  const page = await context.newPage();
  const seen = await diagnostics(page);

  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    const exportButton = page.getByRole("button", {name: "Export tasks"});
    await exportButton.waitFor({state: "visible"});
    assert.equal(await exportButton.isDisabled(), true, "export stays disabled until an initial repository read succeeds");
    const alert = customAlerts(page);
    await alert.waitFor({state: "visible"});
    assert.match(await alert.innerText(), /storage|unavailable|error/i, "an unavailable initial repository is visibly recoverable");
    assert.equal(await rows(page).filter({hasText: existing.title}).count(), 0, "a failed initial open does not publish legacy rows in memory");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyStorageKey), legacyRaw, "an unavailable open leaves legacy bytes untouched");

    await page.evaluate(() => { window.__rejectCustomTaskOpen = false; });
    await page.getByRole("button", {name: "Retry storage"}).click();
    await rows(page).filter({hasText: existing.title}).waitFor({state: "visible"});
    assert.equal(await exportButton.isDisabled(), false, "a successful Retry enables export after migration");
    assert.deepEqual(await storedTasks(page), [existing], "Retry commits the validated legacy document as the repository source");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyStorageKey), legacyRaw, "Retry preserves legacy bytes exactly");
    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
    assert.deepEqual(seen.catalogMethods, ["GET"]);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("a committed import publishes once after a late superseding file selection", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const committed = customTask("late-commit-import", {topic: "Logic"});
  const supersedingText = JSON.stringify({version: 1, tasks: [customTask("late-commit-oversized")]});
  await context.addInitScript(({databaseName, storeName, documentKey, importByteLimit, supersedingText}) => {
    const nativePut = IDBObjectStore.prototype.put;
    const nativeAbort = IDBTransaction.prototype.abort;
    window.__lateCommitArmed = false;
    window.__lateCommitPutSucceeded = false;
    window.__lateCommitBackClicked = false;
    window.__lateCommitAbortName = null;
    window.__lateCommitTransaction = null;
    IDBTransaction.prototype.abort = function() {
      if (this !== window.__lateCommitTransaction) return nativeAbort.call(this);
      try {
        return nativeAbort.call(this);
      } catch (error) {
        window.__lateCommitAbortName = error instanceof DOMException ? error.name : String(error);
        throw error;
      }
    };
    IDBObjectStore.prototype.put = function(value, key) {
      if (
        window.__lateCommitArmed &&
        this.name === storeName &&
        key === documentKey &&
        this.transaction.db.name === databaseName
      ) {
        window.__lateCommitArmed = false;
        const transaction = this.transaction;
        const request = nativePut.call(this, value, key);
        request.addEventListener("success", () => {
          window.__lateCommitPutSucceeded = true;
          window.__lateCommitTransaction = transaction;
          const files = new DataTransfer();
          files.items.add(new File([supersedingText.padEnd(importByteLimit + 1)], "late-commit-oversized.json", {type: "application/json"}));
          // Dispatch in this callback so the real importer attempts abort before the completion event.
          transaction.commit();
          const input = window.__lateCommitInput;
          input.files = files.files;
          input.dispatchEvent(new Event("change", {bubbles: true}));
          const back = Array.from(document.querySelectorAll("button")).find(button => button.textContent?.includes("Back to task"));
          window.__lateCommitBackClicked = Boolean(back);
          back?.click();
        }, {once: true});
        return request;
      }
      return nativePut.call(this, value, key);
    };
  }, {databaseName, storeName, documentKey, importByteLimit, supersedingText});
  const page = await context.newPage();
  const seen = await diagnostics(page);

  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await waitForTaskEditorReady(page);
    const originalDraft = await activeDraft(page);
    const preservedDraft = "function echo(value) { return `${value}`; }";
    await setActiveDraft(page, originalDraft, preservedDraft);
    await page.getByRole("button", {name: "All tasks"}).click();
    const catalogueHeading = page.getByRole("heading", {name: "All tasks"});
    await catalogueHeading.waitFor({state: "visible"});

    const importer = page.getByLabel("Import tasks JSON");
    await importer.evaluate(input => {
      window.__lateCommitInput = input;
      window.__lateCommitArmed = true;
    });
    await importer.setInputFiles({
      name: "late-commit.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({version: 1, tasks: [committed]})),
    });
    await page.waitForFunction(() => window.__lateCommitPutSucceeded);
    assert.equal(await page.evaluate(() => window.__lateCommitPutSucceeded), true, "the native custom-task put succeeds before cancellation is requested");
    assert.equal(await page.evaluate(() => window.__lateCommitAbortName), "InvalidStateError", "the superseding file selection reaches a committing native transaction too late to roll it back");
    assert.equal(await page.evaluate(() => window.__lateCommitBackClicked), true, "the actual Back control is clicked during the committing transaction");
    await catalogueHeading.waitFor({state: "hidden"});
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await assertActiveDraft(page, preservedDraft, "the obsolete import leaves the current selection and draft untouched");
    assert.deepEqual(await storedTasks(page), [committed], "only the committed import is retained in the authoritative IndexedDB document");

    await page.getByRole("button", {name: "All tasks"}).click();
    await catalogueHeading.waitFor({state: "visible"});
    await rows(page).filter({hasText: committed.title}).waitFor({state: "visible"});
    assert.equal(await rows(page).filter({hasText: committed.title}).count(), 1, "the mounted Provider publishes the committed row without reload or Retry");
    const alert = customAlerts(page);
    await alert.waitFor({state: "visible"});
    assert.equal(await alert.count(), 1, "only the latest import error remains after the obsolete import commits");
    const message = await alert.innerText();
    assert.match(message, /1[ ,.]?048[ ,.]?576\s*bytes|1\s*MiB/i, "the visible error belongs to the oversized superseding file");
    assert.match(message, /smaller|at most|up to|maximum|limit|or less|exceed|too large|larger/i, "the latest error gives an actionable size limit");
    assert.deepEqual(seen.consoleErrors, []);
    assert.deepEqual(seen.pageErrors, []);
    assert.deepEqual(seen.failedRequests, []);
    assert.deepEqual(seen.failedResponses, []);
    assert.deepEqual(seen.catalogMethods, ["GET"]);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("a legacy custom document colliding with a loaded built-in is quarantined and exported byte-for-byte without migration", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const collision = customTask("ct-js-01");
  const companion = customTask("collision-companion");
  const raw = ` {\n  "version": 1,\n  "tasks": [${JSON.stringify(collision)},${JSON.stringify(companion)}]\n}\n`;
  const collisionCatalog = {version: 1, tasks: [
    {id: "ct-js-01", slug: "builtin-collision", title: "Built-in collision", description: "Inert built-in fixture.", hints: ["Read the input.", "Return a JSON value."], entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["built-in"], expected: "built-in"}], solutions: [{id: "reference", label: "Reference", code: "function echo(value) { return value; }", timeComplexity: "O(1)", spaceComplexity: "O(1)", rationale: "One return."}], difficulty: "Easy"},
  ]};
  await seedLegacyDocument(context, raw);
  const page = await context.newPage();
  const putCalls = [];
  await page.addInitScript(({databaseName, storeName, documentKey}) => {
    const nativePut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, key) {
      if (this.transaction.db.name === databaseName && this.name === storeName && key === documentKey) window.__collisionPutCalls = (window.__collisionPutCalls ?? 0) + 1;
      return nativePut.call(this, value, key);
    };
  }, {databaseName, storeName, documentKey});
  await page.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(collisionCatalog)}));
  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    const alert = customAlerts(page);
    await alert.waitFor({state: "visible"});
    assert.match(await alert.innerText(), /collides with a built-in/i, "the failed reread quarantines the collision before publishing custom rows");
    assert.equal(await rows(page).filter({hasText: companion.title}).count(), 0, "a companion is not activated from a collision document");
    assert.equal(await page.getByRole("button", {name: "New task"}).isDisabled(), true, "mutating controls remain blocked during recovery");
    assert.equal(await page.getByLabel("Import tasks JSON").isDisabled(), true, "import remains blocked during recovery");
    const recovery = page.getByRole("button", {name: "Export recovery JSON"});
    assert.equal(await recovery.isDisabled(), false, "only the raw recovery export is enabled");
    const download = page.waitForEvent("download");
    await recovery.click();
    const saved = await download;
    assert.equal(await saved.createReadStream().then(async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return Buffer.concat(chunks).toString("utf8"); }), raw, "recovery export preserves the original DOM string exactly rather than parse/reserialize");
    putCalls.push(await page.evaluate(() => window.__collisionPutCalls ?? 0));
    assert.deepEqual(putCalls, [0], "collision recovery neither initializes nor migrates the stored document");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyStorageKey), raw, "legacy bytes remain untouched");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("ordinary malformed and duplicate storage documents remain errors without a recovery export", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const duplicateSolutionId = customTask("duplicate-solution-id", {solutions: [
      {id: "reference", label: "First reference", code: "function echo(value) { return String(value); }", timeComplexity: "O(1)", spaceComplexity: "O(1)", rationale: "Returns one value."},
      {id: "reference", label: "Second reference", code: "function echo(value) { return String(value); }", timeComplexity: "O(1)", spaceComplexity: "O(1)", rationale: "Returns one value."},
    ]});
    for (const raw of ["{", JSON.stringify({version: 1, tasks: [customTask("duplicate"), customTask("duplicate")]}), JSON.stringify({version: 1, tasks: [duplicateSolutionId]})]) {
      const context = await browser.newContext();
      await context.addInitScript(({legacyStorageKey, raw}) => localStorage.setItem(legacyStorageKey, raw), {legacyStorageKey, raw});
      const page = await context.newPage();
      await page.addInitScript(({databaseName, storeName, documentKey}) => {
        const nativePut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function(value, key) {
          if (this.transaction.db.name === databaseName && this.name === storeName && key === documentKey) window.__ordinaryInvalidPutCalls = (window.__ordinaryInvalidPutCalls ?? 0) + 1;
          return nativePut.call(this, value, key);
        };
      }, {databaseName, storeName, documentKey});
      await diagnostics(page);
      try {
        await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
        await openCatalogue(page);
        await customAlerts(page).waitFor({state: "visible"});
        assert.equal(await page.getByRole("button", {name: "Export recovery JSON"}).count(), 0, "only a structurally valid built-in collision gets a raw recovery export");
        assert.equal(await page.getByRole("button", {name: "Export tasks"}).isDisabled(), true, "ordinary invalid storage cannot be exported as a normal custom snapshot");
        assert.equal(await page.getByRole("button", {name: "New task"}).isDisabled(), true, "ordinary invalid storage also blocks mutation until a valid reread");
        assert.equal(await page.getByLabel("Import tasks JSON").isDisabled(), true, "ordinary invalid storage also blocks import until a valid reread");
        assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyStorageKey), raw, "ordinary invalid storage bytes remain unchanged");
        assert.equal(await page.evaluate(() => window.__ordinaryInvalidPutCalls ?? 0), 0, "ordinary invalid storage never initializes or mutates the document repository");
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("an external collision reread quarantines a previously selected custom workspace before recovery export", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const existing = customTask("selected-before-collision");
  const collision = customTask("race");
  const companion = customTask("companion-after-collision");
  const collisionRaw = JSON.stringify({version: 1, tasks: [collision, companion]});
  await context.addInitScript(({legacyStorageKey, existing}) => localStorage.setItem(legacyStorageKey, JSON.stringify({version: 1, tasks: [existing]})), {legacyStorageKey, existing});
  const page = await context.newPage();
  const seen = await diagnostics(page);
  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    await rows(page).filter({hasText: existing.title}).waitFor({state: "visible"});
    await rows(page).filter({hasText: existing.title}).getByRole("button", {name: /^Open(?: |$)/}).click();
    const draft = "function echo(value) { return `${value}`; }";
    await setActiveDraft(page, existing.starterCode, draft);
    await page.getByRole("button", {name: "Test solution"}).click();
    const resultBefore = await outputText(page, "All tests passed: 1/1");
    await page.getByLabel(/Hints \(\d+\): Показать подсказки|Hints \(\d+\): Показаны подсказки/).click();
    await page.getByRole("button", {name: "All tasks"}).click();
    await page.getByRole("heading", {name: "All tasks"}).waitFor({state: "visible"});

    await page.evaluate(({databaseName, storeName, documentKey, collisionRaw}) => new Promise((resolve, reject) => {
      const open = indexedDB.open(databaseName);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const database = open.result;
        const transaction = database.transaction(storeName, "readwrite");
        transaction.objectStore(storeName).put(collisionRaw, documentKey);
        transaction.oncomplete = () => { database.close(); resolve(); };
        transaction.onabort = () => reject(transaction.error);
      };
    }), {databaseName, storeName, documentKey, collisionRaw});

    await fillTaskForm(page, customTask("trigger-reread"));
    await page.getByRole("button", {name: "Save task"}).click();
    const alert = customAlerts(page);
    await alert.waitFor({state: "visible"});
    assert.match(await alert.innerText(), /collides with a built-in/i, "the real append observes the externally replaced document and exposes a retry path");
    assert.equal(await rows(page).filter({hasText: existing.title}).count(), 1, "a failed mutation alone retains the last validated projection until the actual reread");
    await page.getByRole("button", {name: "Retry storage"}).click();
    await page.waitForFunction(title => !Array.from(document.querySelectorAll("main li")).some(node => node.textContent?.includes(title)), existing.title);
    assert.equal(await rows(page).filter({hasText: existing.title}).count(), 0, "the collision reread clears the old selected custom row before reporting recovery");
    assert.equal(await rows(page).filter({hasText: companion.title}).count(), 0, "a companion in the collision document is not activated");
    assert.equal(await page.getByRole("button", {name: "New task"}).isDisabled(), true, "reread recovery blocks fresh mutations");
    assert.equal(await page.getByLabel("Import tasks JSON").isDisabled(), true, "reread recovery blocks import");
    const download = page.waitForEvent("download");
    await page.getByRole("button", {name: "Export recovery JSON"}).click();
    const exported = await download;
    const raw = await exported.createReadStream().then(async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return Buffer.concat(chunks).toString("utf8"); });
    assert.equal(raw, collisionRaw, "recovery retains the exact external raw document after the selected workspace is quarantined");
    await page.getByRole("button", {name: "Back to task"}).click();
    assert.equal(await page.getByRole("button", {name: "Test solution"}).isDisabled(), true, "a stale custom workspace never rebinds after collision reread");
    assert.equal(await page.getByRole("button", {name: "Run Code"}).isDisabled(), true, "collision reread leaves execution unavailable without a selected valid task");
    assert.equal(await outputText(page, "Run code or tests to see output."), "Run code or tests to see output.", "collision reread clears stale custom output ownership while preserving the protected editor shell");
    const themeToggle = page.getByRole("button", {name: /Choose theme.*current:/i});
    await themeToggle.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Khorne", exact: true}).click();
    await page.locator("[data-cattasks-theme='khorne']").waitFor({state: "visible"});
    await page.getByRole("heading", {name: "No task selected.", exact: true}).waitFor({state: "visible"});
    const previous = page.getByRole("button", {name: "Select previous task", exact: true});
    const next = page.getByRole("button", {name: "Select next task", exact: true});
    assert.equal(await previous.isDisabled(), true, "Khorne keeps Previous disabled while quarantine leaves no selected task");
    assert.equal(await next.isDisabled(), false, "Khorne exposes Next to recover the first available built-in task without a selection");
    await next.focus();
    assert.equal(await next.evaluate(node => node === document.activeElement), true, "Khorne recovery reaches the real Next control by keyboard");
    await page.keyboard.press("Enter");
    await page.getByRole("heading", {name: catalog.tasks[0].title, exact: true}).waitFor({state: "visible"});
    assert.equal(await previous.isDisabled(), true, "Khorne recovery selects the first built-in without wrapping Previous");
    assert.equal(await next.isDisabled(), false, "Khorne recovery leaves Next available for the following built-in task");
    assert.equal(resultBefore, "All tests passed: 1/1", "the connected history establishes a real result before its custom workspace is quarantined");
    assert.deepEqual(seen.consoleErrors, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("a pending valid reread blocks writes while retaining the last validated selected custom workspace", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const existing = customTask("pending-reread-selected");
  const validRaw = JSON.stringify({version: 1, tasks: [existing]});
  await context.addInitScript(({legacyStorageKey, validRaw}) => localStorage.setItem(legacyStorageKey, validRaw), {legacyStorageKey, validRaw});
  const page = await context.newPage();
  const seen = await diagnostics(page);
  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await openCatalogue(page);
    await rows(page).filter({hasText: existing.title}).getByRole("button", {name: /^Open(?: |$)/}).click();
    const draft = "function echo(value) { return `${value}`; }";
    await setActiveDraft(page, existing.starterCode, draft);
    await page.getByRole("button", {name: "Test solution"}).click();
    await outputText(page, "All tests passed: 1/1");
    await page.getByLabel(/Hints \(\d+\): Показать подсказки|Hints \(\d+\): Показаны подсказки/).click();
    await page.getByRole("button", {name: "All tasks"}).click();

    await page.evaluate(({databaseName, storeName, documentKey}) => new Promise((resolve, reject) => {
      const open = indexedDB.open(databaseName); open.onerror = () => reject(open.error); open.onsuccess = () => { const db = open.result; const tx = db.transaction(storeName, "readwrite"); tx.objectStore(storeName).put("{", documentKey); tx.oncomplete = () => { db.close(); resolve(); }; tx.onabort = () => reject(tx.error); };
    }), {databaseName, storeName, documentKey});
    await fillTaskForm(page, customTask("trigger-invalid-reread"));
    await page.getByRole("button", {name: "Save task"}).click();
    await customAlerts(page).waitFor({state: "visible"});
    assert.equal(await rows(page).filter({hasText: existing.title}).count(), 1, "the append failure keeps the last validated projection until a normal reread begins");

    await page.evaluate(({databaseName, storeName, documentKey, validRaw}) => new Promise((resolve, reject) => {
      const open = indexedDB.open(databaseName); open.onerror = () => reject(open.error); open.onsuccess = () => { const db = open.result; const tx = db.transaction(storeName, "readwrite"); tx.objectStore(storeName).put(validRaw, documentKey); tx.oncomplete = () => { db.close(); resolve(); }; tx.onabort = () => reject(tx.error); };
    }), {databaseName, storeName, documentKey, validRaw});
    await holdDocumentTransaction(page);
    await page.getByRole("button", {name: "Retry storage"}).click();
    assert.equal(await page.getByRole("button", {name: "New task"}).isDisabled(), true, "pending reread marks custom storage not-ready before the held read resolves");
    assert.equal(await page.getByLabel("Import tasks JSON").isDisabled(), true, "pending reread blocks import without clearing validated rows");
    assert.equal(await rows(page).filter({hasText: existing.title}).count(), 1, "pending reread retains the old projection rather than transiently clearing it");
    await page.getByRole("button", {name: "Back to task"}).click();
    await assertActiveDraft(page, draft, "pending reread retains the selected custom draft");
    assert.equal(await outputText(page, "All tests passed: 1/1"), "All tests passed: 1/1", "pending reread retains the selected custom result");
    assert.match(await page.getByLabel(/Hints \(\d+\): Показаны подсказки/).getAttribute("aria-label"), /Показаны подсказки/, "pending reread retains the active Hint tab");
    await releaseDocumentTransaction(page);
    assert.deepEqual(seen.consoleErrors, []);
  } finally {
    await page.evaluate(() => window.__releaseCustomTaskTransaction?.()).catch(() => undefined);
    await context.close();
    await browser.close();
  }
});
