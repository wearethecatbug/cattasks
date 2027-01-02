const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {selectTaskFromCatalogue} = require("./helpers/catalogue-selection.cjs");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43850";
const catalogUrl = new URL("/task-catalog.v1.json", baseUrl).href;
const code = 'function echo(value) { return Object.is(value, -0) ? "negative zero" : value; }';
const taskA = fixture("run-set-a", "Run set fixture A", "fixture-a");
const taskB = fixture("run-set-b", "Run set fixture B", "fixture-b");
const catalog = {version: 1, tasks: [taskA, taskB]};

function fixture(id, title, value) {
  return {
    id, title, description: "Inert Run arguments fixture.", entryPoint: "echo",
    starterCode: code, solution: code, tests: [{args: [value], expected: value}],
  };
}

function button(page, name) {
  return page.getByRole("button", {name, exact: true});
}

function runSets(page) {
  return {
    trigger: button(page, "Saved sets"),
    name: page.getByLabel("Set name", {exact: true}),
    save: button(page, "Save set"),
    args: page.getByLabel("Arguments JSON array", {exact: true}),
    use: name => button(page, "Use " + name),
    delete: name => button(page, "Delete " + name),
    uses: page.getByRole("button", {name: /^Use /}),
    retry: button(page, "Retry"),
    alert: page.getByRole("alert").filter({visible: true}),
  };
}

async function openSets(sets) {
  if (!await sets.name.isVisible()) await sets.trigger.click();
  await sets.name.waitFor({state: "visible"});
}

async function fillSetDraft(sets, name, raw) {
  await sets.args.fill(raw);
  await openSets(sets);
  await sets.name.fill(name);
}

async function saveSet(sets, name, raw) {
  await fillSetDraft(sets, name, raw);
  await sets.save.click();
  await openSets(sets);
  await sets.use(name.trim()).waitFor({state: "visible"});
}

async function useSet(sets, name, expected) {
  await openSets(sets);
  await sets.use(name).click();
  await sets.name.waitFor({state: "hidden"});
  assert.equal(await sets.args.inputValue(), expected, "Use restores the exact original JSON text");
  assert.equal(await sets.args.evaluate(node => node === document.activeElement), true, "Use returns focus to Arguments");
}

async function prepare(page, readCatalog = () => catalog) {
  const diagnostics = {catalog: [], console: [], pages: [], requests: [], responses: [], writes: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.pages.push(error.message));
  page.on("requestfailed", request => diagnostics.requests.push(request.method() + " " + request.url()));
  page.on("response", response => {
    if (response.status() >= 400) diagnostics.responses.push(response.status() + " " + response.url());
  });
  page.on("request", request => {
    if (!["GET", "HEAD"].includes(request.method())) diagnostics.writes.push(request.method() + " " + request.url());
  });
  await page.route(catalogUrl, route => {
    diagnostics.catalog.push(route.request().method() + " " + route.request().url());
    return route.fulfill({json: readCatalog()});
  });
  const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
  assert.equal(response?.status(), 200, "the disposable dashboard responds");
  await runSets(page).trigger.waitFor({state: "visible"});
  return diagnostics;
}

function assertClean(diagnostics, loads) {
  assert.deepEqual(diagnostics, {
    catalog: Array(loads).fill("GET " + catalogUrl),
    console: [], pages: [], requests: [], responses: [], writes: [],
  }, "only the expected fixture catalog loads and no diagnostics or network writes occur");
}

async function readyEditor(page) {
  await page.getByLabel("User JavaScript code", {exact: true}).waitFor({state: "visible"});
  await page.waitForFunction(async expected => {
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const monaco = window.monaco;
    const editor = monaco?.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
    const model = editor?.getModel();
    if (model?.getValue() !== expected) return false;
    // Finish the real language worker's asset load before a reload or context close.
    const connect = await monaco.languages.typescript.getJavaScriptWorker();
    const worker = await connect(model.uri);
    return Array.isArray(await worker.getSyntacticDiagnostics(model.uri.toString()));
  }, code, {timeout: 15_000});
}

async function reload(page) {
  await readyEditor(page);
  const response = await page.reload({waitUntil: "domcontentloaded"});
  assert.equal(response?.status(), 200);
  await runSets(page).trigger.waitFor({state: "visible"});
}

async function choose(page, task) {
  const heading = page.getByRole("heading", {name: task.title, exact: true});
  if (!await heading.isVisible()) await selectTaskFromCatalogue(page, task.title);
  await heading.waitFor({state: "visible"});
}

async function observeRunner(page) {
  assert.equal(await page.locator("iframe[sandbox]").count(), 0, "the runner is idle before attaching its observer");
  await page.evaluate(() => {
    window.__runSetsSandboxCount = 0;
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLIFrameElement && node.hidden && node.sandbox.contains("allow-scripts")) {
            window.__runSetsSandboxCount += 1;
          }
        }
      }
    }).observe(document.body, {childList: true});
  });
  return () => page.evaluate(() => window.__runSetsSandboxCount);
}

async function confirm(page, action, expected, accept) {
  const receipt = page.waitForEvent("dialog", {timeout: 5_000}).then(async dialog => {
    const observed = {type: dialog.type(), text: dialog.message()};
    if (accept) await dialog.accept();
    else await dialog.dismiss();
    return observed;
  });
  const [observed] = await Promise.all([receipt, action.click()]);
  assert.equal(observed.type, "confirm");
  assert.match(observed.text, expected);
}

async function withBrowser(run) {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1000, height: 900}, reducedMotion: "reduce"});
    try {
      await run(context);
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

test("CatTasks Run sets preserve exact per-task arguments across tabs and reload and leave execution explicit", {timeout: 90_000}, async () => {
  await withBrowser(async context => {
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    const diagnosticsA = await prepare(pageA);
    const diagnosticsB = await prepare(pageB);
    const setsA = runSets(pageA);
    const setsB = runSets(pageB);
    const rawA = '[ -0, "line\\nnext", {"n": 1e2} ]';
    const rawB = '["different task"]';
    await choose(pageA, taskA);
    await choose(pageB, taskB);
    const setupRunsA = await observeRunner(pageA);
    const setupRunsB = await observeRunner(pageB);
    await saveSet(setsA, "  Shared  ", rawA);
    await openSets(setsB);
    assert.equal(await setsB.uses.count(), 0, "B starts with no sets when A has saved one");
    await saveSet(setsB, "Shared", rawB);
    await saveSet(setsB, "B only", "[]");
    if (await setsA.name.isVisible()) await pageA.keyboard.press("Escape");
    await setsA.name.waitFor({state: "hidden"});
    await setsA.args.fill('["unsaved A"]');
    assert.deepEqual(await Promise.all([setupRunsA(), setupRunsB()]), [0, 0], "saving in either tab creates no sandbox");

    await reload(pageA);
    await reload(pageB);
    await choose(pageA, taskA);
    await choose(pageB, taskB);
    assert.equal(await setsA.args.inputValue(), '["fixture-a"]', "reload restores the ordinary A fixture, with no auto-load");
    assert.equal(await setsB.args.inputValue(), '["fixture-b"]', "reload restores the ordinary B fixture, with no auto-load");
    const runsA = await observeRunner(pageA);
    const runsB = await observeRunner(pageB);
    await openSets(setsA);
    await setsA.use("Shared").waitFor({state: "visible"});
    assert.equal(await setsA.uses.count(), 1, "A only lists its own one saved name");
    await openSets(setsB);
    await setsB.use("B only").waitFor({state: "visible"});
    assert.equal(await setsB.uses.count(), 2, "B lists its two names after reload");
    await useSet(setsB, "Shared", rawB);
    await useSet(setsA, "Shared", rawA);
    assert.deepEqual(await Promise.all([runsA(), runsB()]), [0, 0], "neither Use creates a sandbox");

    const output = pageA.getByRole("region", {name: "Output", exact: true});
    const results = output.getByRole("tabpanel", {name: "Tests", exact: true});
    await results.getByText("Run code or tests to see output.", {exact: true}).waitFor({state: "visible"});
    await button(pageA, "Run Code").click();
    await results.getByText("Run completed", {exact: true}).waitFor({state: "visible"});
    const actual = await results.locator("dt").evaluateAll(terms => {
      const term = terms.find(node => node.textContent?.trim() === "Actual");
      return term?.nextElementSibling?.textContent?.trim();
    });
    assert.equal(actual, '"negative zero"', "explicit Run receives the signed zero restored by Use");
    assert.equal(await runsA(), 1, "the explicit Run reaches one sandbox and proves the observer works");

    await button(pageA, "Test solution").click();
    await results.getByText("All tests passed: 1/1", {exact: true}).waitFor({state: "visible"});
    assert.equal(await runsA(), 2, "explicit Test starts a separate sandbox on the original catalogue fixture");
    assert.equal(await setsA.args.inputValue(), rawA, "Test does not replace the custom Run field");
    await readyEditor(pageA);
    await readyEditor(pageB);
    assertClean(diagnosticsA, 2);
    assertClean(diagnosticsB, 2);
  });
});

async function rejectSave(sets, {name, raw, message, existing}, count) {
  await fillSetDraft(sets, name, raw);
  await sets.save.click();
  await sets.alert.filter({hasText: message}).waitFor({state: "visible"});
  await openSets(sets);
  await sets.use(existing).waitFor({state: "visible"});
  assert.equal(await sets.uses.count(), count, "a rejected save leaves existing entries intact");
}

async function denyStorageWrite(page) {
  await page.evaluate(() => {
    const prototype = Storage.prototype;
    const original = Object.getOwnPropertyDescriptor(prototype, "setItem");
    window.__runSetsWriteFault = {original, attempts: 0};
    Object.defineProperty(prototype, "setItem", {
      ...original,
      value(key, value) {
        if (this === window.localStorage) {
          window.__runSetsWriteFault.attempts += 1;
          throw new DOMException("Disposable Run sets write fault", "QuotaExceededError");
        }
        return original.value.call(this, key, value);
      },
    });
  });
}

async function restoreStorageWrite(page) {
  return page.evaluate(() => {
    const {original, attempts} = window.__runSetsWriteFault;
    Object.defineProperty(Storage.prototype, "setItem", original);
    delete window.__runSetsWriteFault;
    return attempts;
  });
}

test("CatTasks Run sets reject invalid and over-limit input and preserve entries through cancel, quota refusal and retry", {timeout: 90_000}, async () => {
  await withBrowser(async context => {
    const page = await context.newPage();
    const diagnostics = await prepare(page);
    await choose(page, taskA);
    const sets = runSets(page);
    const runs = await observeRunner(page);
    await saveSet(sets, "Named", "[]");
    await useSet(sets, "Named", "[]");
    await openSets(sets);

    const nameError = /name.*(?:1.{0,8}40|character|required|empty)|(?:1.{0,8}40|character|required).*name/i;
    await rejectSave(sets, {name: "  ", raw: "[]", message: nameError, existing: "Named"}, 1);
    await rejectSave(sets, {name: "🧪".repeat(41), raw: "[]", message: nameError, existing: "Named"}, 1);
    await rejectSave(sets, {
      name: "Invalid JSON", raw: "[", message: /valid JSON array syntax/i, existing: "Named",
    }, 1);
    await rejectSave(sets, {
      name: "Not an array", raw: "{}", message: /bounded JSON array/i, existing: "Named",
    }, 1);
    await rejectSave(sets, {
      name: "Too long", raw: '["' + "x".repeat(11_997) + '"]',
      message: /smaller JSON array/i, existing: "Named",
    }, 1);
    const atLimit = '["' + "x".repeat(11_996) + '"]';
    await saveSet(sets, "named", atLimit);
    await useSet(sets, "named", atLimit);
    await saveSet(sets, "🧪".repeat(40), "[40]");
    for (let number = 4; number <= 10; number += 1) {
      await saveSet(sets, "Set " + number, "[" + number + "]");
    }
    assert.equal(await sets.uses.count(), 10, "ten case-sensitive bounded names fit");
    await rejectSave(sets, {
      name: "Eleventh", raw: "[11]", message: /(?:10|ten|limit|full|delete|remove)/i, existing: "Named",
    }, 10);
    assert.equal(await sets.use("Eleventh").count(), 0, "overflow keeps ten entries and refuses the new name");

    await fillSetDraft(sets, "  Named  ", "[17]");
    await confirm(page, sets.save, /Named/, false);
    await useSet(sets, "Named", "[]");
    await fillSetDraft(sets, "Named", "[17]");
    await confirm(page, sets.save, /Named/, true);
    await sets.alert.filter({hasText: /(?:10|ten|limit|full|delete|remove)/i}).waitFor({state: "hidden"});
    await useSet(sets, "Named", "[17]");

    await openSets(sets);
    await confirm(page, sets.delete("named"), /named/, false);
    await sets.use("named").waitFor({state: "visible"});
    await confirm(page, sets.delete("named"), /named/, true);
    await sets.use("named").waitFor({state: "hidden"});
    assert.equal(await sets.uses.count(), 9, "an explicitly confirmed deletion frees one slot");
    assert.equal(await sets.args.inputValue(), "[17]", "deleting an entry does not overwrite current Run arguments");

    await fillSetDraft(sets, "Retryable", '["retry payload"]');
    let deniedWrites;
    await denyStorageWrite(page);
    try {
      await sets.save.click();
      await sets.retry.waitFor({state: "visible"});
      assert.equal(await sets.uses.count(), 9, "the previous list survives a denied write");
      assert.equal(await sets.use("Retryable").count(), 0, "no optimistic ghost entry is exposed");
      assert.equal(await sets.args.inputValue(), '["retry payload"]', "the current Run field survives refusal");
    } finally {
      deniedWrites = await restoreStorageWrite(page);
    }
    assert.equal(deniedWrites, 1, "the test fault intercepts exactly the intended save write");
    await sets.retry.click();
    await openSets(sets);
    await sets.use("Retryable").waitFor({state: "visible"});
    assert.equal(await sets.uses.count(), 10, "explicit Retry consumes only the released slot");
    assert.equal(await runs(), 0, "save, replacement, cancellation, deletion, refusal and retry never execute code");

    await reload(page);
    await choose(page, taskA);
    await openSets(sets);
    await sets.use("Named").waitFor({state: "visible"});
    assert.equal(await sets.uses.count(), 10, "ten durable entries remain after successful Retry and reload");
    assert.equal(await sets.use("named").count(), 0, "the separately cased deleted entry stays deleted");
    await useSet(sets, "Named", "[17]");
    await useSet(sets, "Retryable", '["retry payload"]');
    await readyEditor(page);
    assertClean(diagnostics, 2);
  });
});

test("CatTasks Run sets distinguish catalog sources even when the canonical task ID repeats", {timeout: 90_000}, async () => {
  await withBrowser(async context => {
    const page = await context.newPage();
    let published = catalog;
    const diagnostics = await prepare(page, () => published);
    const sets = runSets(page);
    await choose(page, taskA);
    await saveSet(sets, "Built-in only", '["built-in data"]');

    // A catalogue revision removes A before the user imports a custom task with the same ID.
    published = {version: 1, tasks: [taskB]};
    await reload(page);
    await choose(page, taskB);
    await button(page, "All tasks").click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    const custom = fixture(taskA.id, "Custom Run set fixture", "custom fixture");
    const input = page.getByLabel("Import tasks JSON")
      .and(page.locator('input[type="file"][accept="application/json"]:enabled'));
    await input.setInputFiles({
      name: "run-set-source-fixture.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({version: 1, tasks: [custom]})),
    });
    const row = page.locator("main ul > li").filter({has: page.getByRole("heading", {name: custom.title, exact: true})});
    await row.waitFor({state: "visible"});
    await row.getByRole("button", {name: /^Open(?: |$)/}).click();
    await page.getByRole("heading", {level: 1, name: custom.title, exact: true}).waitFor({state: "visible"});
    assert.equal(await sets.args.inputValue(), '["custom fixture"]', "the selected task belongs to the independent custom source");
    await openSets(sets);
    assert.equal(await sets.uses.count(), 0, "the custom owner cannot read a built-in set through the bare ID");
    await saveSet(sets, "Custom only", '["custom data"]');
    await reload(page);
    await choose(page, custom);
    await openSets(sets);
    await sets.use("Custom only").waitFor({state: "visible"});
    assert.equal(await sets.uses.count(), 1, "the custom set persists exclusively under the new resolved owner");
    await useSet(sets, "Custom only", '["custom data"]');
    await readyEditor(page);
    assertClean(diagnostics, 3);
  });
});
