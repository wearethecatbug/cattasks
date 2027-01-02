const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const test = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const baseUrl = new URL(process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43850");
const catalogUrl = new URL("/task-catalog.v1.json", baseUrl).href;
const peerUrl = new URL("/__review-queue-fixture", baseUrl).href;
const storageKey = "cattasks:practice:review-queue:v1";
const fixtureFont = "https://fonts.googleapis.com/css2?family=Orbitron:wght@400;700&display=swap";
const fixtureMonaco = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs/";
const wait = {timeout: 8_000};
const desktop = {width: 1440, height: 1000};
const compact = {width: 320, height: 844};
const echo = "function echo(value) { return value; }";

function definition(id, title, topic, difficulty) {
  return {
    id, title, topic, ...(difficulty ? {difficulty} : {}),
    description: `Inert practice fixture for ${id}.`, entryPoint: "echo",
    starterCode: `${echo}\n// ${id}`, solution: echo, tests: [{args: [id], expected: id}],
  };
}

const first = definition("race", "Sorting anchor", "Numbers", "Easy");
const second = definition("digitize", "Paired practice", "Arrays", "Medium");
const third = definition("no-space", "Searchable hard string", "Strings", "Hard");
const twin = definition("practice-custom-pair", second.title, "Strings");
const list = page => page.getByRole("region", {name: "Task list", exact: true});
const rows = page => list(page).getByRole("listitem");
const button = (scope, name) => scope.getByRole("button", {name, exact: true});
const heading = (scope, name) => scope.getByRole("heading", {name, exact: true});
const search = page => page.getByRole("searchbox", {name: "Search tasks", exact: true});
const open = (scope, task) => button(scope, `Open ${task.title}`);
const practiceFilters = page => page.getByRole("group", {name: "Practice", exact: true});
const filter = (page, mark) => practiceFilters(page).getByRole("checkbox", {
  name: mark === "Favorite" ? "Favorites only" : "Review queue only", exact: true,
});
const radio = (page, name) => page.getByRole("radio", {name, exact: true});
const difficulty = (page, name) => button(page.getByRole("group", {name: "Difficulty", exact: true}), name);
const range = (page, text) => page.getByText(text, {exact: true});

function row(page, task, ordinal) {
  const matching = rows(page).filter({has: heading(page, task.title)})
    .filter({has: page.getByText(task.topic, {exact: true})});
  if (ordinal === undefined) return matching;
  const number = String(ordinal).padStart(2, "0");
  return matching.filter({has: page.locator("[data-task-ordinal]").filter({hasText: new RegExp(`^${number}$`)})});
}

function markControl(page, task, name, ordinal) {
  return row(page, task, ordinal).getByRole("checkbox", {name: new RegExp(`^${name}\\b`, "i")});
}

async function fixture(t, source = [first, second, third], options = {}) {
  assert.ok(baseUrl.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(baseUrl.hostname),
    "the fixture requires a loopback CatTasks server");
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  t.after(() => browser.close());
  const catalog = {version: 1, tasks: source};
  const requests = [];
  const issues = [];

  async function context(settings = options) {
    const next = await browser.newContext({
      acceptDownloads: true, reducedMotion: "reduce", viewport: desktop, ...settings,
    });
    next.on("page", page => {
      page.setDefaultTimeout(wait.timeout);
      page.on("console", message => {
        if (message.type() === "error") issues.push(`console ${message.location().url} ${message.text()}`);
      });
      page.on("pageerror", error => issues.push(`page ${error.message}`));
      page.on("requestfailed", request => issues.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
      page.on("response", response => {
        if (response.status() >= 400) issues.push(`${response.request().method()} ${response.status()} ${response.url()}`);
      });
    });
    await next.route("**/*", async route => {
      const request = route.request();
      const url = request.url();
      if (request.method() === "GET" && (url === fixtureFont || url.startsWith(fixtureMonaco))) {
        // The isolated browser runner fulfills these public dependencies from local fixtures.
        await route.fallback();
      } else if (new URL(url).origin !== baseUrl.origin) {
        issues.push(`off-origin request ${request.method()} ${request.url()}`);
        await route.abort();
      } else if (url === catalogUrl) {
        requests.push(request.method());
        // Built-in topics are resolved from the published IDs. The local topic field is the expected projection.
        await route.fulfill({json: {version: catalog.version, tasks: catalog.tasks.map(({topic, ...task}) => task)}});
      } else if (url === peerUrl) {
        await route.fulfill({contentType: "text/html", body: "<!doctype html><title>Inert review queue fixture</title>"});
      } else {
        await route.fallback();
      }
    });
    await next.addInitScript(({origin, storageKey}) => {
      if (location.origin !== origin || window.top !== window) return;
      window.reviewQueueFixture = {launches: 0, denied: 0, ignorePeer: false, peerEvents: 0, deny: null};
      const probe = window.reviewQueueFixture;
      const countLaunches = new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node instanceof HTMLIFrameElement && node.sandbox.contains("allow-scripts")) probe.launches += 1;
          }
        }
      });
      countLaunches.observe(document, {subtree: true, childList: true});
      window.addEventListener("storage", event => {
        if (event.key !== probe.storageKey) return;
        probe.peerEvents += 1;
        if (probe.ignorePeer) event.stopImmediatePropagation();
      }, true);
      const {getItem, setItem} = Storage.prototype;
      Storage.prototype.getItem = function (key) {
        if (this === localStorage && key === probe.storageKey && probe.deny === "read") {
          probe.denied += 1;
          throw new DOMException("Fixture denied practice mark read", "SecurityError");
        }
        return getItem.call(this, key);
      };
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === probe.storageKey && probe.deny === "write") {
          probe.denied += 1;
          throw new DOMException("Fixture denied practice mark write", "QuotaExceededError");
        }
        return setItem.call(this, key, value);
      };
      probe.storageKey = storageKey;
      probe.read = () => getItem.call(localStorage, storageKey);
    }, {origin: baseUrl.origin, storageKey});
    return next;
  }

  async function start(context) {
    const page = await context.newPage();
    assert.equal((await page.goto(baseUrl.href, {waitUntil: "domcontentloaded"}))?.status(), 200);
    await readyEditor(page, catalog.tasks[0]);
    return page;
  }

  function expectDiagnostics(loads) {
    assert.deepEqual(requests, Array(loads).fill("GET"), "every workspace loaded the inert catalogue through the real boundary");
    assert.deepEqual(issues, [], "the scenario produced no console errors, page errors, failed requests, or HTTP errors");
  }

  return {catalog, context, start, expectDiagnostics};
}

async function readyEditor(page, task) {
  await page.getByRole("heading", {name: task.title, level: 1, exact: true}).waitFor();
  await page.getByLabel("User JavaScript code", {exact: true}).waitFor();
  await page.waitForFunction(code => {
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const model = window.monaco?.editor.getEditors().find(editor => editor.getDomNode()?.contains(input))?.getModel();
    return model?.getValue() === code;
  }, task.starterCode, wait);
}

async function settleMonaco(page) {
  // Reach the worker before a full reload so cancellation of startup cannot imitate a product error.
  await page.waitForFunction(async () => {
    const monaco = window.monaco;
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const model = monaco?.editor.getEditors().find(editor => editor.getDomNode()?.contains(input))?.getModel();
    if (!model) return false;
    const connect = await monaco.languages.typescript.getJavaScriptWorker();
    return Array.isArray(await (await connect(model.uri)).getSyntacticDiagnostics(model.uri.toString()));
  }, undefined, wait);
}

async function showCatalogue(page, method = "click") {
  await button(page, "All tasks")[method]();
  await heading(page, "All tasks").waitFor();
  await search(page).waitFor();
}

async function readyCatalogue(page, startingTask = first, method = "click") {
  await showCatalogue(page, method);
  // Rows can render before the browser's saved marks are ready to read or change.
  await markControl(page, startingTask, "Favorite").and(page.locator(":enabled")).waitFor();
}

async function reloadCatalogue(page, startingTask = first) {
  await button(page, "Back to task").click();
  await settleMonaco(page);
  assert.equal((await page.reload({waitUntil: "domcontentloaded"}))?.status(), 200);
  await readyEditor(page, startingTask);
  await readyCatalogue(page, startingTask);
}

async function mark(page, item, name, expected = true) {
  const control = markControl(page, item, name);
  await control.and(page.locator(":enabled")).waitFor();
  assert.equal(await control.isChecked(), !expected, `${name} starts in the opposite state for ${item.id}`);
  await control.press("Space");
  await control.and(page.locator(expected ? ":checked" : ":not(:checked)")).waitFor();
}

async function marks(page, item, favorite, review, ordinal) {
  const itemRow = row(page, item, ordinal);
  await itemRow.waitFor();
  assert.equal(await itemRow.count(), 1, `${item.id} resolves to exactly one visible catalogue row`);
  assert.equal(await markControl(page, item, "Favorite", ordinal).isChecked(), favorite, `favorite state for ${item.id}`);
  assert.equal(await markControl(page, item, "Review", ordinal).isChecked(), review, `review state for ${item.id}`);
}

async function expectOrder(page, expected) {
  await rows(page).nth(expected.length - 1).waitFor();
  const expires = Date.now() + wait.timeout;
  const titles = rows(page).getByRole("heading");
  let observed = await titles.allTextContents();
  while (JSON.stringify(observed) !== JSON.stringify(expected) && Date.now() < expires) {
    await delay(40);
    observed = await titles.allTextContents();
  }
  assert.deepEqual(observed, expected, "the visible page has exactly the expected tasks in order");
}

async function addCustom(page, item) {
  await button(page, "New task").click();
  const fields = {
    "Task ID": item.id, Title: item.title, Description: item.description,
    "Entry point": item.entryPoint, "Starter code": item.starterCode,
    "Reference solution": item.solution,
  };
  for (const [name, value] of Object.entries(fields)) await page.getByLabel(name, {exact: true}).fill(value);
  await page.getByLabel("Tests (JSON)").fill(JSON.stringify(item.tests));
  await page.getByLabel("Topic (optional)").selectOption(item.topic);
  await button(page, "Save task").click();
  await row(page, item).waitFor();
}

async function launchCount(page) {
  const count = await page.evaluate(() => window.reviewQueueFixture?.launches);
  assert.ok(Number.isSafeInteger(count), "the runner launch observer was installed before the application loaded");
  return count;
}

async function tabTo(page, target) {
  await target.waitFor();
  const focused = target.and(page.locator(":focus-visible"));
  for (let index = 0; index < 65; index += 1) {
    if (await focused.count() === 1) return;
    await page.keyboard.press("Tab");
  }
  assert.fail(`Tab did not reach ${await target.ariaSnapshot()}`);
}

async function expectNoMatchingRows(page) {
  await page.getByRole("status").filter({hasText: /no (?:matching )?(?:tasks|favorites)|queue.*empty/i}).waitFor();
  assert.equal(await rows(page).count(), 0, "the empty state has no residual actionable catalogue rows");
}

async function expectListFocus(page) {
  const focused = list(page).and(page.locator(":focus"));
  await focused.waitFor();
  assert.equal(await focused.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return bounds.top >= 0 && bounds.top < innerHeight && bounds.left >= 0 && bounds.left < innerWidth;
  }), true, "the replacement focus target is visibly in the viewport");
}

async function holdCatalogueFrame(opener) {
  await opener.evaluate(node => {
    const request = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    const originalRequest = window.requestAnimationFrame;
    const originalCancel = window.cancelAnimationFrame;
    const pending = new Map();
    let holding = true;
    const arm = () => {
      window.requestAnimationFrame = callback => {
        const frame = request(time => {
          if (!holding) return callback(time);
          // Only the callbacks queued for this first frame are held. Later paints run normally.
          window.requestAnimationFrame = originalRequest;
          pending.set(frame, callback);
        });
        return frame;
      };
      window.cancelAnimationFrame = frame => {
        pending.delete(frame);
        cancel(frame);
      };
    };
    node.addEventListener("click", arm, {capture: true, once: true});
    window.reviewQueueFixture.releaseCatalogueFrame = () => {
      node.removeEventListener("click", arm, true);
      holding = false;
      window.requestAnimationFrame = originalRequest;
      window.cancelAnimationFrame = originalCancel;
      delete window.reviewQueueFixture.releaseCatalogueFrame;
      for (const callback of pending.values()) request(callback);
      pending.clear();
      return new Promise(resolve => request(resolve));
    };
  });
}

test("CatTasks queue PR restores list focus after a peer removes the saved favorite", {timeout: 75_000}, async t => {
  const local = await fixture(t);
  const context = await local.context();
  const page = await local.start(context);
  await button(page, "Focus").press("Enter");
  const exitFocus = button(page, "Exit focus");
  await exitFocus.waitFor();
  await readyCatalogue(page);
  await mark(page, first, "Favorite");
  await mark(page, second, "Favorite");
  const favorites = filter(page, "Favorite");
  const selectedAction = open(row(page, second), second);
  await favorites.check();
  await expectOrder(page, [first.title, second.title]);
  await selectedAction.press("Enter");
  await readyEditor(page, second);
  await exitFocus.waitFor();
  await list(page).waitFor({state: "hidden"});

  const allTasks = button(page, "All tasks");
  await allTasks.press("Enter");
  await expectOrder(page, [first.title, second.title]);
  assert.equal(await favorites.isChecked(), true, "reopening the catalogue retains Favorites only");
  await selectedAction.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Enter");
  await readyEditor(page, second);
  await exitFocus.waitFor();
  await list(page).waitFor({state: "hidden"});

  const peer = await local.start(context);
  await peer.bringToFront();
  await readyCatalogue(peer);
  await marks(peer, second, true, false);
  const peerEvents = await page.evaluate(() => window.reviewQueueFixture.peerEvents);
  await mark(peer, second, "Favorite", false);
  await page.waitForFunction(before => window.reviewQueueFixture.peerEvents > before, peerEvents, wait);
  await page.bringToFront();
  await exitFocus.waitFor();
  await list(page).waitFor({state: "hidden"});

  await holdCatalogueFrame(allTasks);
  try {
    await allTasks.press("Enter");
    await list(page).waitFor();
    await expectOrder(page, [first.title]);
    assert.equal(await selectedAction.count(), 0, "the removed favorite's opener is gone before focus restoration");
    assert.equal(await favorites.isChecked(), true, "the peer update leaves Favorites only checked");
  } finally {
    await page.evaluate(() => window.reviewQueueFixture.releaseCatalogueFrame());
  }
  await expectListFocus(page);
  await button(page, "Back to task").press("Enter");
  await readyEditor(page, second);
  await exitFocus.waitFor();
  assert.equal(await launchCount(page), 0);
  assert.equal(await launchCount(peer), 0);
  local.expectDiagnostics(2);
});

test("favorite and review marks survive reload for two disambiguated rows with the same title", {timeout: 70_000}, async t => {
  const local = await fixture(t);
  const context = await local.context();
  const page = await local.start(context);
  await readyCatalogue(page);
  await addCustom(page, twin);
  const topics = rows(page).getByText(/^(?:Numbers|Arrays|Strings)$/);
  const baseline = await topics.allTextContents();
  assert.deepEqual(baseline, ["Numbers", "Arrays", "Strings", "Strings"], "the ordinary catalogue starts in difficulty and source order");
  await marks(page, second, false, false);
  await marks(page, twin, false, false);

  for (const item of [second, twin]) {
    const itemRow = row(page, item);
    const opener = open(itemRow, item);
    assert.equal(await itemRow.getByRole("button").count(), 1, "Open remains the single row button");
    assert.equal(await opener.evaluate(node => node.tagName), "BUTTON");
    assert.equal(await opener.getByRole("checkbox").count(), 0, "neither flag is nested inside Open");
    for (const name of ["Favorite", "Review"]) {
      const control = markControl(page, item, name);
      assert.equal(await control.evaluate(node => node instanceof HTMLInputElement && node.type === "checkbox"), true);
      assert.match(await control.ariaSnapshot(), new RegExp(item.title, "i"), "the checkbox name identifies its task");
    }
  }
  for (const name of ["Favorite", "Review"]) {
    assert.notEqual(await markControl(page, second, name).ariaSnapshot(), await markControl(page, twin, name).ariaSnapshot(),
      "the accessible names distinguish tasks that share their visible title");
  }

  await mark(page, second, "Favorite");
  await mark(page, twin, "Review");
  await marks(page, second, true, false);
  await marks(page, twin, false, true);
  assert.deepEqual(await topics.allTextContents(), baseline, "the ordinary catalogue keeps its row membership and order");
  assert.equal(await launchCount(page), 0);

  await reloadCatalogue(page);
  await marks(page, second, true, false);
  await marks(page, twin, false, true);
  await filter(page, "Favorite").check();
  await range(page, "1–1 of 1 tasks").waitFor();
  await row(page, second).waitFor();
  assert.equal(await row(page, twin).count(), 0);
  await filter(page, "Favorite").uncheck();
  await filter(page, "Review").check();
  await range(page, "1–1 of 1 tasks").waitFor();
  await row(page, twin).waitFor();
  assert.equal(await row(page, second).count(), 0);
  await open(row(page, twin), twin).press("Enter");
  await readyEditor(page, twin);
  assert.equal(await launchCount(page), 0, "Open follows the real custom definition without starting Run or Test");
  await showCatalogue(page);
  await filter(page, "Review").check();
  await marks(page, twin, false, true);
  await filter(page, "Favorite").check();
  await expectNoMatchingRows(page);
  await filter(page, "Favorite").uncheck();
  await marks(page, twin, false, true);
  local.expectDiagnostics(2);
});

async function writeCustomCatalogue(peer, tasks) {
  await peer.evaluate(tasks => new Promise((resolve, reject) => {
    const request = indexedDB.open("cattasks.custom-tasks", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("documents", "readwrite");
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.objectStore("documents").put(JSON.stringify({version: 1, tasks}), "v1");
    };
  }), tasks);
}

async function inertPeer(context) {
  const page = await context.newPage();
  assert.equal((await page.goto(peerUrl))?.status(), 200);
  return page;
}

test("missing and colliding custom references stay unavailable without inheriting a matching built-in", {timeout: 85_000}, async t => {
  // These two unrelated built-ins tempt title- and custom-looking-ID fallback.
  const lookalike = definition("custom-practice-lookalike", twin.title, "Uncategorized", "Easy");
  const collision = definition(twin.id, twin.title, "Uncategorized", "Hard");
  const original = [first, second, lookalike];
  const local = await fixture(t, original);
  const context = await local.context();
  const page = await local.start(context);
  await readyCatalogue(page);
  await addCustom(page, twin);
  await mark(page, twin, "Favorite");
  await mark(page, twin, "Review");
  const confirmed = await page.evaluate(() => window.reviewQueueFixture.read());
  assert.equal(typeof confirmed, "string", "the fixture begins with a real durable pair of custom marks");

  local.catalog.tasks = [...original, collision];
  await reloadCatalogue(page);
  await marks(page, second, false, false);
  await marks(page, lookalike, false, false, 3);
  await marks(page, collision, false, false, 4);
  await filter(page, "Review").check();
  await page.getByText(/custom task unavailable/i).first().waitFor();
  assert.equal(await list(page).getByRole("button", {name: /^Open /}).count(), 0,
    "an unavailable custom reference cannot open the same-ID built-in, the same title, or a custom-looking built-in ID");
  await filter(page, "Favorite").check();
  await page.getByText(/custom task unavailable/i).first().waitFor();
  assert.equal(await list(page).getByRole("button", {name: /^Open /}).count(), 0);
  assert.equal(await page.evaluate(() => window.reviewQueueFixture.read()), confirmed,
    "a real catalogue ID collision does not rewrite the persisted marks");

  const peer = await inertPeer(context);
  await writeCustomCatalogue(peer, []);
  await peer.close();
  local.catalog.tasks = original;
  await reloadCatalogue(page);
  await marks(page, second, false, false);
  await marks(page, lookalike, false, false);
  await filter(page, "Favorite").check();
  await page.getByText(/custom task unavailable/i).first().waitFor();
  assert.equal(await list(page).getByRole("button", {name: /^Open /}).count(), 0, "the missing custom identity is also non-actionable");
  assert.equal(await page.evaluate(() => window.reviewQueueFixture.read()), confirmed);
  assert.equal(await launchCount(page), 0);
  local.expectDiagnostics(3);
});

function checksum(value) {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function backupFile(payload) {
  return {
    name: "review-isolation.learning.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({format: "cattasks-learning", version: 1, checksum: checksum(payload), payload})),
  };
}

async function restoreBackup(page, payload) {
  await page.getByLabel("Preview learning backup", {exact: true}).setInputFiles(backupFile(payload));
  await heading(page, "Learning backup preview").waitFor();
  await button(page, "Restore learning backup").click();
  await page.getByText(/^Learning backup restored\.?$/).waitFor();
}

async function exportBackup(page) {
  await button(page, "Export learning backup").click();
  await heading(page, "Learning backup export preview").waitFor();
  const pending = page.waitForEvent("download", wait);
  await button(page, "Download learning backup").click();
  const download = await pending;
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.equal(result.format, "cattasks-learning");
  assert.equal(result.version, 1);
  assert.equal(result.checksum, checksum(result.payload), "the explicit download returns a valid Learning backup v1 payload");
  return result.payload;
}

test("Learning backup v1 excludes both marks and a successful restore preserves local marks", {timeout: 75_000}, async t => {
  const local = await fixture(t);
  const context = await local.context();
  const page = await local.start(context);
  await readyCatalogue(page);
  await restoreBackup(page, {
    customTasks: {version: 1, tasks: []}, entries: [{taskId: first.id, drafts: [], savedSolution: echo}],
  });
  const baseline = await exportBackup(page);
  assert.equal(baseline.entries.find(entry => entry.taskId === first.id)?.savedSolution, echo);
  await mark(page, second, "Favorite");
  await mark(page, second, "Review");
  await marks(page, second, true, true);
  assert.deepEqual(await exportBackup(page), baseline,
    "setting both flags changes neither exported Learning data nor its supported fields");

  const backup = {customTasks: {version: 1, tasks: []}, entries: [{taskId: second.id, drafts: [], progress: {attempted: true}}]};
  const before = await page.evaluate(() => window.reviewQueueFixture.read());
  await restoreBackup(page, backup);
  await row(page, second).getByText("In progress", {exact: true}).waitFor();
  await marks(page, second, true, true);
  assert.equal(await page.evaluate(() => window.reviewQueueFixture.read()), before,
    "a real restore can update progress without replacing the local flags");
  const exported = await exportBackup(page);
  assert.equal(exported.entries.find(entry => entry.taskId === second.id)?.progress?.attempted, true);

  const received = await local.start(await local.context());
  await readyCatalogue(received);
  await restoreBackup(received, exported);
  await row(received, second).getByText("In progress", {exact: true}).waitFor();
  await marks(received, second, false, false);
  await filter(received, "Review").check();
  await expectNoMatchingRows(received);
  assert.equal(await launchCount(page), 0);
  assert.equal(await launchCount(received), 0);
  local.expectDiagnostics(2);
});

const storageWords = "(?:mark|favorite|review|practice|stor)";
const problemWords = "(?:could not|unavailable|not available|unable to|can.t|cannot|invalid|damaged)";
const storageIssue = page => page.getByText(new RegExp(`${storageWords}.*${problemWords}|${problemWords}.*${storageWords}`, "i")).first();

async function rawMarks(page) {
  return page.evaluate(() => window.reviewQueueFixture.read());
}

async function denyStorage(page, mode) {
  await page.evaluate(mode => {
    window.reviewQueueFixture.denied = 0;
    window.reviewQueueFixture.deny = mode;
  }, mode);
}

test("a refused storage read or write preserves the last confirmed flag and can be retried", {timeout: 65_000}, async t => {
  const local = await fixture(t);
  const context = await local.context();
  const page = await local.start(context);
  await readyCatalogue(page);
  await mark(page, first, "Favorite");
  const confirmed = await rawMarks(page);
  assert.equal(typeof confirmed, "string");

  for (const mode of ["read", "write"]) {
    await denyStorage(page, mode);
    await markControl(page, second, "Review").press("Space");
    await page.waitForFunction(() => window.reviewQueueFixture.denied > 0, undefined, wait);
    await storageIssue(page).waitFor();
    await marks(page, first, true, false);
    await marks(page, second, false, false);
    assert.equal(await rawMarks(page), confirmed, `a refused ${mode} does not replace durable data or confirm a mark`);
  }
  await denyStorage(page, null);
  await mark(page, second, "Review");
  assert.notEqual(await rawMarks(page), confirmed, "another explicit request commits once access is restored");
  await reloadCatalogue(page);
  await marks(page, first, true, false);
  await marks(page, second, false, true);
  local.expectDiagnostics(2);
});

async function theme(page, name) {
  await page.getByRole("button", {name: /Choose theme.*current:/i}).click();
  await button(page.getByRole("group", {name: "Themes", exact: true}), name).click();
  await page.locator(`[data-cattasks-theme="${name.toLowerCase()}"]`).first().waitFor({state: "attached"});
}

async function tapCheckbox(page, control) {
  await control.waitFor();
  const target = await control.evaluate(input => {
    const candidates = [input, ...input.labels];
    const control = candidates.find(candidate => {
      const {width, height} = candidate.getBoundingClientRect();
      return width >= 44 && height >= 44;
    });
    if (!control) return null;
    control.scrollIntoView({block: "center", inline: "nearest", behavior: "instant"});
    const {left, right, top, bottom} = control.getBoundingClientRect();
    const x = (left + right) / 2, y = (top + bottom) / 2;
    const hit = [[x, y], [left + 1, y], [right - 1, y], [x, top + 1], [x, bottom - 1]]
      .every(([x, y]) => control.contains(document.elementFromPoint(x, y)));
    return {x, y, left, right, top, bottom, hit, overflow: document.documentElement.scrollWidth - innerWidth};
  });
  assert.ok(target, "the native checkbox or its associated label exposes a 44×44 CSS px touch target");
  assert.equal(target.overflow, 0, "the 320px catalogue has no document-wide horizontal overflow");
  assert.ok(target.hit && target.left >= 0 && target.right <= compact.width && target.top >= 0 && target.bottom <= compact.height,
    `the target is fully inside the viewport and hit-testable: ${JSON.stringify(target)}`);
  await page.touchscreen.tap(target.x, target.y);
}

async function expectKeyboardRing(control) {
  assert.equal(await control.evaluate(input => {
    return input.matches(":focus-visible") && [input, ...input.labels].some(candidate => {
      const box = candidate.getBoundingClientRect();
      const paint = getComputedStyle(candidate);
      return box.width > 1 && box.height > 1 && (paint.boxShadow !== "none" ||
        (paint.outlineStyle !== "none" && Number.parseFloat(paint.outlineWidth) > 0));
    });
  }), true, "the keyboard focus is visible on the checkbox or its associated label");
}

for (const name of ["Dark", "Tzeentch"]) {
  test(`${name} exposes independent marks through wide keyboard and 320px touch paths`, {timeout: 80_000}, async t => {
    const local = await fixture(t);
    const wide = await local.start(await local.context());
    await theme(wide, name);
    await readyCatalogue(wide);
    for (const target of [filter(wide, "Favorite"), filter(wide, "Review"),
      markControl(wide, first, "Favorite"), markControl(wide, first, "Review")]) {
      await tabTo(wide, target);
      await expectKeyboardRing(target);
    }
    await pageSpace(wide, markControl(wide, first, "Review"));
    await marks(wide, first, false, true);
    await tabTo(wide, filter(wide, "Review"));
    await pageSpace(wide, filter(wide, "Review"));
    await expectOrder(wide, [first.title]);

    const touch = await local.start(await local.context({viewport: compact, hasTouch: true}));
    assert.equal(await touch.evaluate(() => innerWidth === 320 && matchMedia("(pointer: coarse)").matches), true);
    await theme(touch, name);
    await readyCatalogue(touch, first, "tap");
    const favorite = markControl(touch, first, "Favorite");
    const review = markControl(touch, first, "Review");
    await tapCheckbox(touch, favorite);
    await favorite.and(touch.locator(":checked")).waitFor();
    await marks(touch, first, true, false);
    await tapCheckbox(touch, review);
    await review.and(touch.locator(":checked")).waitFor();
    await marks(touch, first, true, true);
    const details = button(touch, "Filters");
    if (await details.getAttribute("aria-expanded") === "false") await details.tap();
    for (const name of ["Favorite", "Review"]) {
      await tapCheckbox(touch, filter(touch, name));
      await filter(touch, name).and(touch.locator(":checked")).waitFor();
    }
    await expectOrder(touch, [first.title]);
    assert.equal(await row(touch, first).getByRole("button").count(), 1);
    assert.equal(await launchCount(wide), 0);
    assert.equal(await launchCount(touch), 0);
    local.expectDiagnostics(2);
  });
}

async function pageSpace(page, control) {
  assert.equal(await control.and(page.locator(":focus")).count(), 1, "native Space reaches the observed focused control");
  await page.keyboard.press("Space");
  await control.and(page.locator(":checked")).waitFor();
}

test("a malformed mark document stays untouched until legitimate data becomes readable", {timeout: 70_000}, async t => {
  const local = await fixture(t);
  const context = await local.context();
  const page = await local.start(context);
  const peer = await inertPeer(context);
  await readyCatalogue(page);
  await mark(page, first, "Favorite");
  await mark(page, second, "Review");
  const valid = await rawMarks(page);
  assert.equal(typeof valid, "string");

  const corrupt = '{"version":1,"revision":"inert-invalid","favorites":true,"review":[]}';
  await peer.evaluate(({storageKey, corrupt}) => localStorage.setItem(storageKey, corrupt), {storageKey, corrupt});
  await page.waitForFunction(() => window.reviewQueueFixture.peerEvents > 0, undefined, wait);
  await storageIssue(page).waitFor();
  await marks(page, first, true, false);
  await marks(page, second, false, true);
  assert.equal(await rawMarks(page), corrupt, "rejecting malformed storage does not rewrite the original data");

  await peer.evaluate(({storageKey, valid}) => localStorage.setItem(storageKey, valid), {storageKey, valid});
  await page.waitForFunction(() => window.reviewQueueFixture.peerEvents === 2, undefined, wait);
  await reloadCatalogue(page);
  await marks(page, first, true, false);
  await marks(page, second, false, true);
  await mark(page, third, "Review");
  assert.notEqual(await rawMarks(page), valid, "a fresh valid read makes subsequent explicit updates durable");
  local.expectDiagnostics(2);
});

test("a stale tab surfaces the newer peer change and applies only a repeated explicit action", {timeout: 70_000}, async t => {
  const local = await fixture(t);
  const context = await local.context();
  const writer = await local.start(context);
  await readyCatalogue(writer);
  await mark(writer, first, "Favorite");
  const stale = await local.start(context);
  await readyCatalogue(stale);
  await marks(stale, first, true, false);
  await marks(stale, third, false, false);
  await stale.evaluate(() => { window.reviewQueueFixture.ignorePeer = true; });

  await mark(writer, third, "Review");
  await stale.waitForFunction(() => window.reviewQueueFixture.peerEvents > 0, undefined, wait);
  await marks(stale, third, false, false);
  const newer = await rawMarks(writer);
  assert.equal(await rawMarks(stale), newer, "the native event has been observed and both tabs can read the newer bytes");

  // Trigger the real handler without foregrounding the stale tab and refreshing it first.
  await markControl(stale, second, "Review").evaluate(node => node.click());
  await stale.getByText(/(?:changed|newer).*(?:again|retry|repeat)|(?:again|retry|repeat).*(?:changed|newer)/i).first().waitFor();
  await marks(stale, third, false, true);
  await marks(stale, second, false, false);
  assert.equal(await rawMarks(writer), newer, "the stale attempt neither overwrites the peer update nor silently applies itself");

  await stale.evaluate(() => { window.reviewQueueFixture.ignorePeer = false; });
  await mark(stale, second, "Review");
  await markControl(writer, second, "Review").and(writer.locator(":checked")).waitFor();
  await marks(writer, first, true, false);
  await marks(writer, second, false, true);
  await marks(writer, third, false, true);
  await filter(writer, "Review").check();
  await expectOrder(writer, [third.title, second.title]);
  assert.equal(await launchCount(writer), 0);
  assert.equal(await launchCount(stale), 0);
  local.expectDiagnostics(2);
});

test("review order precedes pagination and combines with the existing catalogue filters", {timeout: 90_000}, async t => {
  const anchor = definition("ct-js-01", "First sorting anchor", "Strings", "Easy");
  const strings = definition("ct-js-02", "Paired practice string", "Strings", "Medium");
  const last = definition("ct-js-03", "Last review item", "Numbers", "Easy");
  const completed = definition("ct-js-04", "Paired practice", "Arrays", "Medium");
  const earliest = definition("ct-js-05", "Searchable hard string", "Strings", "Hard");
  const easy = definition("ct-js-06", "Easy string practice", "Strings", "Easy");
  const hard = definition("ct-js-07", "Paired practice hard", "Arrays", "Hard");
  const other = definition("ct-js-08", "Another medium number", "Numbers", "Medium");
  const unstarted = definition("ct-js-09", "Paired practice unstarted", "Arrays", "Medium");
  const tasks = [anchor, strings, last, completed, earliest, easy, hard, other, unstarted].map(task => ({
    ...task, slug: task.id, hints: ["Read the input value.", "Return the same value unchanged."],
    solutions: [{id: "reference", label: "Reference", code: echo, timeComplexity: "O(1)", spaceComplexity: "O(1)", rationale: "Returns the supplied value directly."}],
  }));
  const added = [earliest, strings, anchor, hard, unstarted, easy, other, completed, last];
  const local = await fixture(t, tasks);
  const context = await local.context();
  const page = await local.start(context);
  await readyCatalogue(page, anchor);
  await open(row(page, completed), completed).click();
  await readyEditor(page, completed);
  await button(page, "Test solution").click();
  await page.getByRole("tabpanel", {name: "Tests", exact: true}).getByText("All tests passed: 1/1", {exact: true}).waitFor();
  const positiveLaunches = await launchCount(page);
  assert.ok(positiveLaunches > 0, "the explicitly submitted inert echo fixture proves the runner observer can detect a launch");
  await showCatalogue(page);
  await row(page, completed).getByText("Completed", {exact: true}).waitFor();

  for (const task of added) {
    await search(page).fill(task.title);
    await mark(page, task, "Review");
    if ([strings, hard, unstarted, other, completed].includes(task)) await mark(page, task, "Favorite");
  }
  await search(page).fill("");
  await filter(page, "Review").check();
  await range(page, "1–8 of 9 tasks").waitFor();
  await expectOrder(page, added.slice(0, 8).map(task => task.title));

  const reset = button(page, "Reset filters");
  assert.equal(await filter(page, "Review").isChecked(), true);
  await tabTo(page, reset);
  await page.keyboard.press("Enter");
  assert.equal(await filter(page, "Review").isChecked(), false, "keyboard Reset clears the populated review filter");
  await expectListFocus(page);
  assert.equal(await list(page).and(page.locator(":focus-visible")).count(), 1,
    "keyboard Reset gives Task list visible focus");
  await page.keyboard.press("Tab");
  const rowActions = rows(page).getByRole("button", {name: /^Open /}).or(rows(page).getByRole("checkbox"));
  assert.equal(await rowActions.and(page.locator(":enabled:focus-visible:visible")).count(), 1,
    "the next Tab after keyboard Reset reaches an actionable task row control");
  await filter(page, "Review").check();
  await expectOrder(page, added.slice(0, 8).map(task => task.title));

  await filter(page, "Favorite").check();
  await expectOrder(page, [strings, hard, unstarted, other, completed].map(task => task.title));
  await search(page).fill("pAiReD pRaCtIcE");
  await expectOrder(page, [strings, hard, unstarted, completed].map(task => task.title));
  await radio(page, "Arrays").check();
  await expectOrder(page, [hard, unstarted, completed].map(task => task.title));
  await difficulty(page, "Hard").click();
  await expectOrder(page, [unstarted, completed].map(task => task.title));
  await radio(page, "Completed").check();
  await expectOrder(page, [completed.title]);
  assert.equal(await row(page, completed).getByText("Completed", {exact: true}).count(), 1);
  await search(page).fill("No fixture has this title");
  await expectNoMatchingRows(page);
  await button(page, "Reset filters").click();
  assert.equal(await search(page).inputValue(), "");
  assert.equal(await filter(page, "Favorite").isChecked(), false);
  assert.equal(await filter(page, "Review").isChecked(), false);
  await filter(page, "Review").check();
  await range(page, "1–8 of 9 tasks").waitFor();

  await button(page, "Next page").press("Enter");
  await range(page, "9–9 of 9 tasks").waitFor();
  await expectOrder(page, [last.title]);
  await expectListFocus(page);
  await tabTo(page, markControl(page, last, "Review"));
  await page.keyboard.press("Space");
  await range(page, "1–8 of 8 tasks").waitFor();
  await expectOrder(page, added.slice(0, 8).map(task => task.title));
  await expectListFocus(page);

  await markControl(page, earliest, "Review").press("Space");
  await expectOrder(page, added.slice(1, 8).map(task => task.title));
  await filter(page, "Review").uncheck();
  await search(page).fill(earliest.title);
  await mark(page, earliest, "Review");
  await search(page).fill("");
  await filter(page, "Review").check();
  const readded = [...added.slice(1, 8), earliest];
  await expectOrder(page, readded.map(task => task.title));
  for (const task of readded) {
    await markControl(page, task, "Review").press("Space");
    await row(page, task).waitFor({state: "hidden"});
  }
  await expectNoMatchingRows(page);
  await expectListFocus(page);
  assert.equal(await launchCount(page), positiveLaunches, "marking, filtering, paging and removing did not start another practice run");

  await reloadCatalogue(page, anchor);
  await row(page, completed).getByText("Completed", {exact: true}).waitFor();
  await marks(page, completed, true, false);
  await button(page, "Back to task").click();
  await button(page, `Continue: ${completed.title}`).press("Enter");
  await readyEditor(page, completed);
  assert.equal(await launchCount(page), 0, "Continue still resolves the last explicitly selected task and launches neither Run nor Test");
  local.expectDiagnostics(2);
});
