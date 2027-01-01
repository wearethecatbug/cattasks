const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const publishedCatalog = require("../public/task-catalog.v1.json");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43850";
const filterBracketAssets = [
  {
    path: "/cattasks/themes/shared/all-tasks/filter-brackets/filter-bar.png",
    sha256: "b2ffd988811b784f36b026e75223844f6dfa6c06bb79b6f76600358115062e26",
    width: 2172,
    height: 724,
  },
  {
    path: "/cattasks/themes/shared/all-tasks/filter-brackets/surface.png",
    sha256: "79a1f31ca639a2b603f9279f0efa6c67c66ddb80c89ed7e7ae9758df644f0a13",
    width: 1254,
    height: 1254,
  },
];
const taskDescription = (page, text) => page.getByLabel("Task description", {exact: true}).filter({hasText: text});
const catalog = {
  version: 1,
  tasks: [
    {id: "race", title: "Tortoise race", description: "Find when B catches A.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["race"], expected: "race"}]},
    {id: "digitize", title: "Array sum", description: "Add all numbers in an array.", entryPoint: "echo", starterCode: "function echo(value) { return String(value); }", solution: "function echo(value) { return value; }", tests: [{args: ["array"], expected: "array"}]},
    {id: "no-space", title: "Count vowels", description: "Count vowels in a string.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["string"], expected: "string"}]},
    {id: "legacy", title: "Legacy task", description: "A catalog task with no topic metadata.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["legacy"], expected: "legacy"}]},
  ],
};

function fixtureTask(id, title, description, difficulty) {
  return {
    id,
    title,
    description,
    entryPoint: "echo",
    starterCode: "function echo(value) { return value; }",
    solution: "function echo(value) { return value; }",
    tests: [{args: [id], expected: id}],
    ...(difficulty ? {difficulty} : {}),
  };
}

// This fixture deliberately mixes the public catalogue difficulty values with one
// legacy no-difficulty task. The browser contract must prove filtering behavior,
// not implementation-specific grouping helpers.
const mixedDifficultyCatalog = {
  version: 1,
  tasks: [
    fixtureTask("race", "Easy number race", "Easy race search needle.", "Easy"),
    fixtureTask("digitize", "Medium array sum", "Medium array search needle.", "Medium"),
    fixtureTask("no-space", "Hard vowel count", "Hard string search needle.", "Hard"),
    fixtureTask("easy-second", "Easy second", "Another easy task.", "Easy"),
    fixtureTask("medium-second", "Medium second", "Another medium task.", "Medium"),
    fixtureTask("hard-second", "Hard second", "Another hard task.", "Hard"),
    fixtureTask("easy-third", "Easy third", "A third easy task.", "Easy"),
    fixtureTask("medium-third", "Medium third", "A third medium task.", "Medium"),
    fixtureTask("hard-third", "Hard third", "A third hard task.", "Hard"),
    fixtureTask("legacy-unrated", "Legacy unrated", "No difficulty metadata.", undefined),
  ],
};

async function prepare(page, routeCatalog) {
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const failedResponses = [];
  page.on("console", message => {
    if (message.type() === "error") consoleErrors.push({text: message.text(), url: message.location().url});
  });
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("requestfailed", request => failedRequests.push({url: request.url(), error: request.failure()?.errorText ?? null}));
  page.on("response", response => {
    if (response.status() >= 400) failedResponses.push({url: response.url(), method: response.request().method(), status: response.status()});
  });
  await page.route("**/task-catalog.v1.json", routeCatalog);
  return {consoleErrors, pageErrors, failedRequests, failedResponses};
}

async function chooseThemeBeforeCatalogue(page, theme, {checkTyranidCapability = false} = {}) {
  await page.getByRole("button", {name: /Choose theme.*current:/i}).click();
  const themeOption = page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: theme, exact: true});
  const motion = page.getByRole("button", {name: "Motion", exact: true});
  const canRender = (checkTyranidCapability || theme === "Tzeentch") && await motion.getAttribute("aria-pressed") === "true" && await page.evaluate(() => {
    if (document.hidden || innerWidth < 900 || innerHeight < 740 || matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
    const canvas = document.createElement("canvas");
    const webgl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    webgl?.getExtension("WEBGL_lose_context")?.loseContext();
    return webgl !== null && typeof createImageBitmap === "function";
  });

  // Opening All tasks tears down the Tzeentch side scene. Observe both idle sheets through transfer completion.
  const sceneLoads = canRender && theme === "Tzeentch" ? ["familiar", "screamer"].map(actor => {
    const url = new URL(`/cattasks/ambient/tzeentch/${actor}/idle.png`, baseUrl).href;
    return page.waitForEvent("requestfinished", {predicate: request => request.url() === url, timeout: 15_000});
  }) : [];
  await Promise.all([themeOption.click(), ...sceneLoads]);
  await page.locator(`[data-cattasks-theme="${theme.toLowerCase()}"]`).waitFor({state: "attached"});
  return canRender;
}

async function setDraft(page, previous, next) {
  await revealSolution(page);
  await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
  const editorState = await page.evaluate(({previous, next}) => {
    const textarea = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(textarea));
    const model = editor?.getModel();
    if (!textarea || !editor || !model) return null;
    const readOnly = editor.getOption(window.monaco.editor.EditorOption.readOnly);
    if (readOnly || model.getValue() !== previous) return {readOnly, value: model.getValue(), uri: model.uri.toString()};
    model.setValue(next);
    return {readOnly, value: model.getValue(), uri: model.uri.toString()};
  }, {previous, next});
  assert.ok(editorState, "the visible User JavaScript code editor resolves to a Monaco editor and model");
  assert.equal(editorState.readOnly, false, "the visible User JavaScript code editor is editable");
  assert.equal(editorState.value, next, "the visible editable Monaco draft must change through its active model without executing fixture code");
}

async function revealSolution(page) {
  const reveal = page.getByRole("button", {name: "Reveal solution", exact: true});
  await reveal.waitFor({state: "visible"});
  const pressed = await reveal.getAttribute("aria-pressed");
  assert.ok(pressed === "false" || pressed === "true", "Reveal solution exposes its expanded state through aria-pressed rather than a localized aria-label");
  if (pressed === "false") await reveal.click();
  assert.equal(await reveal.getAttribute("aria-pressed"), "true", "Reveal solution reports the visible editor as pressed");
}

async function setCatalogueWorkspaceWidth(page, width) {
  const workspace = page.locator("[data-cattasks-workspace]");
  await workspace.waitFor({state: "visible"});
  let requested = width;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.evaluate(nextWidth => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace?.parentElement) throw new Error("catalogue workspace owner is unavailable");
      Object.assign(workspace.parentElement.style, {inlineSize: `${nextWidth}px`, maxInlineSize: `${nextWidth}px`, minInlineSize: "0px", marginInline: "0px"});
    }, requested);
    const actual = await workspace.evaluate(node => node.getBoundingClientRect().width);
    if (Math.abs(actual - width) <= 2) return actual;
    requested += width - actual;
  }
  throw new Error(`catalogue workspace owner did not calibrate to ${width}px`);
}

async function assertInsideCatalogueWorkspace(page, locator, label) {
  const workspace = page.locator("[data-cattasks-workspace]");
  const workspaceBox = await workspace.boundingBox();
  assert.ok(workspaceBox, `${label} exposes its measured workspace`);
  const count = await locator.count();
  assert.ok(count > 0, `${label} exposes at least one target`);
  for (let index = 0; index < count; index += 1) {
    const box = await locator.nth(index).boundingBox();
    assert.ok(box, `${label} ${index + 1} has a layout box`);
    assert.ok(box.x >= workspaceBox.x && box.x + box.width <= workspaceBox.x + workspaceBox.width, `${label} ${index + 1} stays inside the actual workspace width`);
  }
}

async function assertActiveEditorDraft(page, expected, message) {
  const editor = page.getByLabel("User JavaScript code");
  await editor.waitFor({state: "visible"});
  const viewLines = editor.locator("xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' monaco-editor ')]").locator(".view-lines");
  await viewLines.waitFor({state: "visible"});
  await page.waitForFunction(expected => {
    const textarea = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const activeEditor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(textarea));
    return activeEditor?.getModel()?.getValue() === expected;
  }, expected);
  const actual = await page.evaluate(() => {
    const textarea = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const activeEditor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(textarea));
    return activeEditor?.getModel()?.getValue() ?? null;
  });
  assert.equal(actual, expected, message);
}

async function revealCompactFilters(page) {
  const filters = page.getByRole("button", {name: "Filters", exact: true});
  if (await filters.isVisible() && await filters.getAttribute("aria-expanded") === "false") {
    await filters.click();
    assert.equal(await filters.getAttribute("aria-expanded"), "true", "the compact Filters disclosure opens before its live controls are used");
  }
}

async function focusWithKeyboard(page, locator, label) {
  for (let tab = 0; tab < 40; tab += 1) {
    await page.keyboard.press("Tab");
    if (await locator.evaluate(node => node === document.activeElement)) {
      const focus = await locator.evaluate(node => ({focusVisible: node.matches(":focus-visible"), outlineStyle: getComputedStyle(node).outlineStyle}));
      assert.equal(focus.focusVisible, true, `${label} receives actual keyboard :focus-visible state`);
      assert.notEqual(focus.outlineStyle, "none", `${label} exposes a visible keyboard focus outline`);
      return;
    }
  }
  assert.fail(`${label} is not reachable by sequential keyboard navigation`);
}

async function holdAnimationFrames(page) {
  // Keep native keyboard input and rendering active while page callbacks wait for release.
  const release = await page.evaluateHandle(() => {
    const request = window.requestAnimationFrame;
    const cancel = window.cancelAnimationFrame;
    const pending = new Map();
    let released = false;

    window.requestAnimationFrame = callback => {
      if (released) return request.call(window, callback);
      const run = timestamp => {
        if (!released) {
          pending.set(id, request.call(window, run));
          return;
        }
        pending.delete(id);
        callback(timestamp);
      };
      const id = request.call(window, run);
      pending.set(id, id);
      return id;
    };
    window.cancelAnimationFrame = id => {
      cancel.call(window, pending.get(id) ?? id);
      pending.delete(id);
    };

    return async () => {
      released = true;
      try {
        await new Promise(resolve => request.call(window, () => request.call(window, resolve)));
      } finally {
        window.requestAnimationFrame = request;
        window.cancelAnimationFrame = cancel;
      }
    };
  });
  return async () => {
    try {
      await release.evaluate(resume => resume());
    } finally {
      await release.dispose();
    }
  };
}

function catalogueRows(page) {
  return page.locator("main ul > li");
}

function catalogueRowAction(row) {
  return row.getByRole("button");
}

async function assertHorizontallyReachable(page, locator, label) {
  const viewportWidth = await page.evaluate(() => window.innerWidth);
  const count = await locator.count();
  assert.ok(count > 0, `${label} must expose at least one actionable element`);
  for (let index = 0; index < count; index += 1) {
    const target = locator.nth(index);
    await target.evaluate(node => window.scrollTo({left: window.scrollX, top: Math.max(0, node.getBoundingClientRect().top + window.scrollY - 16)}));
    const box = await target.boundingBox();
    assert.ok(box, `${label} ${index + 1} must have a rendered box`);
    assert.ok(box.x >= 0 && box.x + box.width <= viewportWidth, `${label} ${index + 1} must fit inside the ${viewportWidth}px viewport`);
    const reachability = await target.evaluate(node => {
      const targetBox = node.getBoundingClientRect();
      const clippingAncestors = [];
      for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        if (["hidden", "clip", "scroll", "auto"].includes(style.overflowX) || ["hidden", "clip", "scroll", "auto"].includes(style.overflowY)) {
          const box = ancestor.getBoundingClientRect();
          clippingAncestors.push({
            bounds: [box.left, box.top, box.right, box.bottom],
            containsTarget: targetBox.left >= box.left && targetBox.top >= box.top && targetBox.right <= box.right && targetBox.bottom <= box.bottom,
          });
        }
      }
      const y = targetBox.top + targetBox.height / 2;
      const hitTested = [targetBox.left + 1, targetBox.left + targetBox.width / 2, targetBox.right - 1]
        .map(x => ({x, hit: document.elementFromPoint(x, y)}));
      return {
        targetBounds: [targetBox.left, targetBox.top, targetBox.right, targetBox.bottom],
        clippingAncestors,
        hitTested: hitTested.map(({x, hit}) => ({x, reachable: Boolean(hit && node.contains(hit))})),
      };
    });
    assert.ok(reachability.clippingAncestors.every(ancestor => ancestor.containsTarget), `${label} ${index + 1} must not be clipped by an ancestor: ${JSON.stringify(reachability)}`);
    assert.ok(reachability.hitTested.every(point => point.reachable), `${label} ${index + 1} must be fully hit-testable: ${JSON.stringify(reachability)}`);
  }
}

async function catalogueGridTextOrigins(page) {
  return page.locator("section[aria-labelledby='taskListTitle']").evaluate(section => {
    const heading = section.querySelector("div[class*='columnHeadings']");
    const rows = [...section.querySelectorAll("li")];
    if (!heading || rows.length === 0) return null;
    const textLeft = node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect().left;
    };
    const headingCells = [...heading.querySelectorAll(":scope > span")];
    return {
      headingDisplay: getComputedStyle(heading).display,
      headingTemplate: getComputedStyle(heading).gridTemplateColumns,
      headers: [textLeft(headingCells[1]), textLeft(headingCells[2]), textLeft(headingCells[3])],
      rows: rows.map(row => {
        const task = row.querySelector("[class*='taskDescription'] h3");
        const topic = row.querySelector("[class*='topic']");
        const status = row.querySelector("[class*='status']");
        if (!task || !topic || !status) throw new Error("Every desktop catalogue row must expose Task, Topic, and Status text");
        return {
          isCurrent: row.getAttribute("aria-current") === "true",
          template: getComputedStyle(row).gridTemplateColumns,
          values: [textLeft(task), textLeft(topic), textLeft(status)],
        };
      }),
    };
  });
}

test("All tasks uses real catalogue rows, combined filters, and preserves the Provider workspace", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1536, height: 1024}});
  const page = await context.newPage();
  const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200);
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
    await setDraft(page, catalog.tasks[0].starterCode, "function echo(value) { return value + '!'; }");
    await page.getByRole("button", {name: "Hints (0): Task guidance", exact: true}).click();
    await page.getByRole("button", {name: "All tasks"}).click();

    await page.getByRole("heading", {name: "All tasks"}).waitFor({state: "visible"});
    const search = page.getByRole("searchbox", {name: "Search tasks"});
    await search.waitFor({state: "visible"});
    assert.equal(await search.evaluate(node => node === document.activeElement), true, "the catalogue moves initial keyboard focus to search");
    const topicGroup = page.getByRole("group", {name: "Topics"});
    const statusGroup = page.getByRole("group", {name: "Status"});
    assert.equal(await topicGroup.getByRole("radio").count(), 5, "Topics exposes exactly the supported taxonomy choices");
    assert.equal(await statusGroup.getByRole("radio").count(), 4, "Status exposes exactly the approved choices");
    for (const name of ["All topics", "Arrays", "Strings", "Numbers", "Logic", "All statuses", "Not started", "In progress", "Completed"]) {
      await page.getByRole("radio", {name, exact: true}).waitFor({state: "visible"});
    }
    assert.equal(await page.getByRole("radio", {name: "All topics"}).isChecked(), true);
    assert.equal(await page.getByRole("radio", {name: "All statuses"}).isChecked(), true);
    assert.equal(await catalogueRows(page).count(), 4, "only the four real fixture tasks are rendered, with no mockup rows");
    assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["01", "02", "03", "04"], "catalogue displays padded source ordinals instead of visible-row indexes");
    assert.equal(await page.getByText("Tortoise race", {exact: true}).count(), 1);
    assert.equal(await page.getByText("Find when B catches A.", {exact: true}).count(), 1);
    const currentRow = page.locator('li[aria-current="true"]');
    assert.equal(await currentRow.count(), 1, "exactly one selected task is marked current");
    assert.equal(await currentRow.getByText("Numbers", {exact: true}).count(), 1);
    assert.equal(await currentRow.getByText("In progress", {exact: true}).count(), 1, "the current task status is derived from its edited real workspace");
    await catalogueRowAction(currentRow).click();
    await page.getByRole("button", {name: "All tasks"}).waitFor({state: "visible"});
    assert.equal(await page.getByRole("button", {name: "Hints (0): Task guidance", exact: true}).getAttribute("aria-pressed"), "true", "Back preserves the active tab");
    await revealSolution(page);
    await assertActiveEditorDraft(page, "function echo(value) { return value + '!'; }", "Open restores the Tortoise draft in the rendered active editor");

    await page.getByRole("button", {name: "All tasks"}).click();
    const arrayRow = catalogueRows(page).filter({hasText: "Array sum"});
    await catalogueRowAction(arrayRow).click();
    await taskDescription(page, "Add all numbers in an array.").waitFor({state: "visible"});
    await assertActiveEditorDraft(page, catalog.tasks[1].starterCode, "Open renders Array sum's own draft instead of a cached Tortoise model");
    await page.getByRole("button", {name: "All tasks"}).click();
    await catalogueRowAction(catalogueRows(page).filter({hasText: "Tortoise race"})).click();
    await taskDescription(page, "Find when B catches A.").waitFor({state: "visible"});
    await assertActiveEditorDraft(page, "function echo(value) { return value + '!'; }", "returning from Array sum restores Tortoise's draft in the rendered active editor");

    await page.getByRole("button", {name: "All tasks"}).press("Enter");
    await page.getByRole("radio", {name: "Arrays"}).check();
    assert.equal(await catalogueRows(page).count(), 1);
    assert.equal(await page.getByText("Array sum", {exact: true}).count(), 1);
    assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["02"], "topic filtering retains Array sum's source ordinal");
    await search.fill("ADD ALL");
    assert.equal(await catalogueRows(page).count(), 1, "title/description search is case-insensitive and combines with topic");
    assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["02"], "search filtering never renumbers the surviving row");
    await page.getByRole("radio", {name: "Completed"}).check();
    await page.getByText("No tasks match these filters.", {exact: true}).waitFor({state: "visible"});
    await page.getByRole("radio", {name: "All statuses"}).check();
    await page.getByRole("radio", {name: "Logic"}).check();
    await page.getByText("No tasks match these filters.", {exact: true}).waitFor({state: "visible"});
    await page.getByRole("radio", {name: "All topics"}).check();
    await search.fill("TORTOISE");
    await page.getByText("Tortoise race", {exact: true}).waitFor({state: "visible"});
    assert.equal(await catalogueRows(page).getByText("In progress", {exact: true}).count(), 1, "All statuses includes In progress");
    await page.getByRole("radio", {name: "Not started"}).check();
    await page.getByText("No tasks match these filters.", {exact: true}).waitFor({state: "visible"});

    await page.getByRole("radio", {name: "All statuses"}).check();
    await search.fill("");
    for (const width of [1440, 1121]) {
      await page.setViewportSize({width, height: 900});
      const grid = await catalogueGridTextOrigins(page);
      assert.ok(grid, `${width}px renders both column headings and a catalogue row`);
      assert.ok(grid.rows.some(row => row.isCurrent) && grid.rows.some(row => !row.isCurrent), `${width}px renders both current and icon-action catalogue rows`);
      for (const row of grid.rows) {
        assert.equal(grid.headingTemplate, row.template, `${width}px headers and ${row.isCurrent ? "current" : "other"} rows share the same five desktop tracks`);
        for (let index = 0; index < grid.headers.length; index += 1) {
          assert.ok(Math.abs(grid.headers[index] - row.values[index]) <= 1, `${width}px Task/Topic/Status text origins align in ${row.isCurrent ? "current" : "other"} rows despite different action widths`);
        }
      }
    }

    await page.setViewportSize({width: 1120, height: 900});
    const compactGrid = await catalogueGridTextOrigins(page);
    assert.ok(compactGrid, "1120px still renders a catalogue row");
    assert.equal(compactGrid.headingDisplay, "none", "1120px hides desktop column headings before the stacked-row layout");
    assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["01", "02", "03", "04"], "difficulty grouping and current state retain every source ordinal");
    await page.setViewportSize({width: 1060, height: 900});
    await assertHorizontallyReachable(page, catalogueRows(page).getByRole("button"), "row action at 1060px");

    await page.setViewportSize({width: 768, height: 900});
    await revealCompactFilters(page);
    await assertHorizontallyReachable(page, search, "Search");
    await assertHorizontallyReachable(page, page.getByRole("radio"), "filter radio");
    await assertHorizontallyReachable(page, catalogueRows(page).getByRole("button"), "row action");
    await assertHorizontallyReachable(page, page.getByRole("button", {name: "Back to task"}), "Back action");

    await page.setViewportSize({width: 390, height: 844});
    await revealCompactFilters(page);
    await assertHorizontallyReachable(page, search, "Search");
    await assertHorizontallyReachable(page, page.getByRole("radio"), "filter radio");
    await assertHorizontallyReachable(page, catalogueRows(page).getByRole("button"), "row action");
    await assertHorizontallyReachable(page, page.getByRole("button", {name: "Back to task"}), "Back action");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(overflow, 0, "390px catalogue has no actionable horizontal overflow");
    const newTask = page.getByRole("button", {name: "New task"});
    await assertHorizontallyReachable(page, newTask, "New task at 390px");
    assert.equal(await newTask.evaluate(node => {
      const parent = node.parentElement;
      const parentStyle = getComputedStyle(parent);
      const contentWidth = parent.clientWidth - parseFloat(parentStyle.paddingLeft) - parseFloat(parentStyle.paddingRight);
      return Math.abs(node.getBoundingClientRect().width - contentWidth) <= 1;
    }), true, "390px New task spans its custom-control column");
    await page.getByRole("button", {name: "Back to task"}).focus();
    assert.equal(await page.getByRole("button", {name: "Back to task"}).evaluate(node => node === document.activeElement), true, "Back is keyboard reachable");

    await page.setViewportSize({width: 320, height: 844});
    await assertHorizontallyReachable(page, search, "Search at 320px");
    await assertHorizontallyReachable(page, newTask, "New task at 320px");
    await assertHorizontallyReachable(page, page.getByLabel("Import tasks JSON").locator("xpath=.."), "Import tasks JSON at 320px");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, "320px catalogue has no actionable horizontal overflow");

    assert.deepEqual(diagnostics.consoleErrors, []);
    assert.deepEqual(diagnostics.pageErrors, []);
    assert.deepEqual(diagnostics.failedRequests, []);
    assert.deepEqual(diagnostics.failedResponses, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("All tasks difficulty is an accessible multi-select applied before eight-row pagination", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const page = await context.newPage();
  const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(mixedDifficultyCatalog)}));

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200);
    await page.getByRole("button", {name: "All tasks"}).click();
    await page.getByRole("heading", {name: "All tasks"}).waitFor({state: "visible"});

    const difficulty = page.getByRole("group", {name: "Difficulty"});
    const all = difficulty.getByRole("button", {name: "All", exact: true});
    const easy = difficulty.getByRole("button", {name: "Easy", exact: true});
    const medium = difficulty.getByRole("button", {name: "Medium", exact: true});
    const hard = difficulty.getByRole("button", {name: "Hard", exact: true});
    for (const control of [all, easy, medium, hard]) await control.waitFor({state: "visible"});
    assert.equal(await all.getAttribute("aria-pressed"), "true", "All is derived from all three selected difficulties");
    assert.deepEqual(await Promise.all([easy, medium, hard].map(control => control.getAttribute("aria-pressed"))), ["true", "true", "true"]);
    assert.equal(await easy.evaluate(node => getComputedStyle(node).minHeight), "48px", "each difficulty column is a 48px minimum native button target");
    assert.match(await easy.locator("span").first().evaluate(node => getComputedStyle(node).backgroundImage), /rgb\(180, 198, 156\).*rgb\(155, 180, 124\)/, "Easy has its approved light green bar");
    assert.match(await medium.locator("span").first().evaluate(node => getComputedStyle(node).backgroundImage), /rgb\(141, 170, 104\).*rgb\(111, 147, 74\)/, "Medium has its approved medium green bar");
    assert.match(await hard.locator("span").first().evaluate(node => getComputedStyle(node).backgroundImage), /rgb\(95, 132, 63\).*rgb\(62, 101, 40\)/, "Hard has its approved deep green bar");
    assert.equal(await page.getByText("1–8 of 10 tasks", {exact: true}).count(), 1, "all difficulties are filtered before the eight-row page slice");
    assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["01", "04", "07", "02", "05", "08", "03", "06"], "page one preserves ordinals after Easy/Medium/Hard ordering");

    await all.click();
    assert.equal(await all.getAttribute("aria-pressed"), "true", "pressing an already active All preserves all three selections");
    await page.getByRole("button", {name: "Next page"}).click();
    await page.getByText("9–10 of 10 tasks", {exact: true}).waitFor({state: "visible"});
    assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["09", "10"]);
    const taskList = page.getByRole("region", {name: "Task list", exact: true});
    await taskList.and(page.locator(":focus")).waitFor();
    assert.equal(await taskList.evaluate(node => {
      const {top} = node.getBoundingClientRect();
      return top >= 0 && top < innerHeight;
    }), true, "Next page focuses the Task list and brings its start into view when focus stays with pagination");

    await medium.click();
    await page.getByText("1–6 of 6 tasks", {exact: true}).waitFor({state: "visible"});
    assert.equal(await medium.getAttribute("aria-pressed"), "false");
    assert.equal(await all.getAttribute("aria-pressed"), "false", "All becomes inactive when one selected level is removed");
    assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["01", "04", "07", "03", "06", "09"], "difficulty filtering is OR and legacy Unrated is not shown for a partial selection");
    await medium.focus();
    await medium.press("Space");
    assert.equal(await medium.getAttribute("aria-pressed"), "true", "Space toggles a native difficulty button");
    assert.equal(await all.getAttribute("aria-pressed"), "true", "manual restoration of all levels also activates All");
    await medium.press("Enter");
    assert.equal(await medium.getAttribute("aria-pressed"), "false", "Enter toggles the focused difficulty button");
    await medium.press("Enter");
    await page.getByText("1–8 of 10 tasks", {exact: true}).waitFor({state: "visible"});

    const search = page.getByRole("searchbox", {name: "Search tasks"});
    await search.fill("medium array");
    await page.getByRole("radio", {name: "Arrays"}).check();
    await page.getByRole("radio", {name: "Not started"}).check();
    await page.getByText("Medium array sum", {exact: true}).waitFor({state: "visible"});
    await easy.click();
    await hard.click();
    assert.equal(await medium.getAttribute("aria-pressed"), "true", "a single difficulty can remain selected while other filters stay applied");
    await medium.click();
    await page.getByRole("status").getByRole("heading", {name: "No difficulty selected"}).waitFor({state: "visible"});
    await page.getByRole("status").getByText("Choose a difficulty to see tasks.", {exact: true}).waitFor({state: "visible"});
    assert.equal(await catalogueRows(page).count(), 0, "an empty difficulty selection is not silently replaced with All");
    await page.getByRole("button", {name: "Select all", exact: true}).click();
    await page.getByText("Medium array sum", {exact: true}).waitFor({state: "visible"});
    assert.equal(await search.inputValue(), "medium array", "Select all preserves search");
    assert.equal(await page.getByRole("radio", {name: "Arrays"}).isChecked(), true, "Select all preserves Topics");
    assert.equal(await page.getByRole("radio", {name: "Not started"}).isChecked(), true, "Select all preserves Status");
    assert.equal(await page.getByText("1–1 of 1 tasks", {exact: true}).count(), 1, "Difficulty combines with search, topic and status through AND");

    await page.setViewportSize({width: 390, height: 844});
    await revealCompactFilters(page);
    await assertHorizontallyReachable(page, difficulty.getByRole("button"), "Difficulty controls at 390px");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, "390px difficulty controls create no horizontal overflow");
    assert.deepEqual(diagnostics.consoleErrors, []);
    assert.deepEqual(diagnostics.pageErrors, []);
    assert.deepEqual(diagnostics.failedRequests, []);
    assert.deepEqual(diagnostics.failedResponses, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("The widest compact Task pages window fits coarse hit targets and preserves pagination focus", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 320, height: 844}, hasTouch: true, reducedMotion: "reduce"});
  const page = await context.newPage();
  const longCatalog = {version: 1, tasks: Array.from({length: 81}, (_, index) =>
    fixtureTask(`page-fixture-${index + 1}`, `Page fixture ${index + 1}`, "Inert pagination fixture", "Easy"))};
  let catalogueRequests = 0;
  const diagnostics = await prepare(page, route => {
    catalogueRequests++;
    return route.fulfill({contentType: "application/json", body: JSON.stringify(longCatalog)});
  });
  try {
    assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"})).status(), 200);
    assert.equal(await page.evaluate(() => innerWidth === 320 && matchMedia("(pointer: coarse)").matches), true, "the 320px context exposes a coarse primary pointer");
    await page.getByRole("button", {name: "All tasks", exact: true}).tap();
    const taskList = page.getByRole("region", {name: "Task list", exact: true});
    const pager = page.getByRole("navigation", {name: "Task pages", exact: true});
    const buttons = pager.getByRole("button");
    const prev = pager.getByRole("button", {name: "Previous page", exact: true});
    const next = pager.getByRole("button", {name: "Next page", exact: true});
    const pageNumber = number => pager.getByRole("button", {name: String(number), exact: true});
    const pages = [];

    async function inspectWindow(current, numbers) {
      await pageNumber(current).and(pager.locator('[aria-current="page"]')).waitFor();
      await pager.scrollIntoViewIfNeeded();
      assert.equal(await buttons.count(), 7, "the maximum window exposes both arrows and five numbered buttons");
      assert.deepEqual(await buttons.allTextContents().then(labels => labels.filter(label => /^\d+$/.test(label.trim())).map(Number)), numbers);
      assert.equal(await pager.locator('[aria-current="page"]').count(), 1, "exactly one number is semantically current");
      assert.equal(await prev.isDisabled(), current === 1, "Previous is disabled only at the beginning");
      assert.equal(await next.isDisabled(), current === 11, "Next is disabled only at the end");
      const geometry = await buttons.evaluateAll(nodes => {
        const owner = nodes[0].closest("nav");
        const rect = owner.getBoundingClientRect();
        const boxes = nodes.map(node => {
          const {left, right, top, bottom, width, height} = node.getBoundingClientRect();
          const x = (left + right) / 2, y = (top + bottom) / 2;
          const points = [[x, y], [left + 1, y], [right - 1, y], [x, top + 1], [x, bottom - 1]];
          const hit = node.disabled || points.every(([x, y]) => node.contains(document.elementFromPoint(x, y)));
          return {label: node.ariaLabel || node.textContent, left, right, top, bottom, width, height, disabled: node.disabled, hit};
        });
        return {left: Math.max(0, rect.left), right: Math.min(innerWidth, rect.right), overflow: document.documentElement.scrollWidth - innerWidth, boxes};
      });
      assert.equal(geometry.overflow, 0, `page ${current} has no document horizontal overflow`);
      for (const [index, box] of geometry.boxes.entries()) {
        assert.ok(box.left >= geometry.left && box.right <= geometry.right && box.hit, `page ${current} ${box.label} stays inside its pager and is reachable: ${JSON.stringify(box)}`);
        for (const peer of geometry.boxes.slice(index + 1)) {
          assert.ok(box.right <= peer.left || peer.right <= box.left || box.bottom <= peer.top || peer.bottom <= box.top, `page ${current} ${box.label} and ${peer.label} targets do not overlap`);
        }
      }
      pages.push(...geometry.boxes.filter(box => !box.disabled));
    }

    await inspectWindow(1, [1, 2, 3, 4, 5]);
    await pageNumber(5).tap();
    await taskList.and(page.locator(":focus")).waitFor();
    await inspectWindow(5, [3, 4, 5, 6, 7]);
    await next.tap();
    await taskList.and(page.locator(":focus")).waitFor();
    await inspectWindow(6, [4, 5, 6, 7, 8]);
    await pageNumber(8).tap();
    await taskList.and(page.locator(":focus")).waitFor();
    await pageNumber(10).tap();
    await taskList.and(page.locator(":focus")).waitFor();
    await next.tap();
    await taskList.and(page.locator(":focus")).waitFor();
    await inspectWindow(11, [7, 8, 9, 10, 11]);
    await prev.tap();
    await taskList.and(page.locator(":focus")).waitFor();
    assert.equal(await pageNumber(10).getAttribute("aria-current"), "page", "Previous moves back to page ten");
    assert.deepEqual(diagnostics, {consoleErrors: [], pageErrors: [], failedRequests: [], failedResponses: []});
    assert.equal(catalogueRequests, 1, "pagination uses one inert catalogue load across the full navigation");
    const undersized = pages.filter(({width, height}) => width < 44 || height < 44);
    assert.deepEqual(undersized.map(({label, width, height}) => [label, width, height]), [], "each available coarse pagination target is at least 44 × 44 CSS px");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("In progress is keyboard-selectable and intersects real filters before paginating", {timeout: 55_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}});
  const page = await context.newPage();
  try {
    const seeded = mixedDifficultyCatalog.tasks.filter(task => ["digitize", "medium-second", "no-space", "legacy-unrated"].includes(task.id));
    const codeFor = task => `${task.starterCode}\n// Draft of ${task.id}`;
    await page.addInitScript(({origin, drafts}) => {
      if (location.origin !== origin || window.top !== window) return;
      for (const {taskId, draft} of drafts) {
        localStorage.setItem(`cattasks:task-draft:v1:${taskId}`, JSON.stringify({version: 1, taskId, draft, updatedAt: 1}));
      }
    }, {origin: new URL(baseUrl).origin, drafts: seeded.map(task => ({taskId: task.id, draft: codeFor(task)}))});
    const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(mixedDifficultyCatalog)}));
    assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200);
    await page.getByRole("button", {name: "All tasks", exact: true}).press("Enter");
    const search = page.getByRole("searchbox", {name: "Search tasks"});
    await search.waitFor();
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    const statusGroup = page.getByRole("group", {name: "Status", exact: true});
    const inProgress = statusGroup.getByRole("radio", {name: "In progress", exact: true});
    const statusSnapshot = () => inProgress.evaluate(node => ({focused: node === document.activeElement, x: scrollX, y: scrollY}));
    const resumeFrames = await holdAnimationFrames(page);
    let beforeFrame;
    try {
      await page.getByRole("button", {name: "Next page", exact: true}).click();
      await page.getByText("9–10 of 10 tasks", {exact: true}).waitFor();
      await focusWithKeyboard(page, statusGroup.getByRole("radio", {name: "All statuses", exact: true}), "Status radio group");
      await page.keyboard.press("ArrowRight");
      assert.equal(await statusGroup.getByRole("radio", {name: "Not started", exact: true}).isChecked(), true);
      await page.keyboard.press("ArrowRight");
      assert.equal(await inProgress.isChecked(), true);
      await page.getByText("1–4 of 4 tasks", {exact: true}).waitFor();
      beforeFrame = await statusSnapshot();
      assert.equal(beforeFrame.focused, true, "the native Status arrows deliberately move focus before the pagination frame");
    } finally {
      await resumeFrames();
    }
    assert.deepEqual(await statusSnapshot(), beforeFrame, "the pagination frame preserves deliberate Status focus and scroll");
    assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["02", "05", "03", "10"]);
    assert.equal(await catalogueRows(page).getByText("In progress", {exact: true}).count(), 4);

    await search.fill("array search needle");
    await page.getByRole("radio", {name: "Arrays", exact: true}).check();
    const arrayRow = catalogueRows(page).filter({has: page.getByRole("heading", {name: "Medium array sum", exact: true})});
    await arrayRow.waitFor();
    assert.equal(await catalogueRows(page).count(), 1);
    await page.getByRole("group", {name: "Difficulty"}).getByRole("button", {name: "Medium", exact: true}).press("Space");
    await page.getByText("No tasks match these filters.", {exact: true}).waitFor();
    await page.getByRole("group", {name: "Difficulty"}).getByRole("button", {name: "All", exact: true}).click();
    await arrayRow.waitFor();
    assert.equal(await catalogueRows(page).count(), 1);
    assert.equal(await inProgress.isChecked(), true);

    await page.setViewportSize({width: 390, height: 844});
    await revealCompactFilters(page);
    await assertHorizontallyReachable(page, inProgress.locator("xpath=ancestor::label[1]"), "In progress at 390px");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    await catalogueRowAction(arrayRow).press("Enter");
    await assertActiveEditorDraft(page, codeFor(seeded.find(task => task.id === "digitize")), "opening a filtered row restores its own durable draft");
    await page.getByRole("button", {name: "All tasks", exact: true}).press("Enter");
    await page.getByRole("button", {name: "Back to task", exact: true}).press("Enter");
    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    await allTasks.waitFor();
    assert.equal(await allTasks.evaluate(node => node === document.activeElement), true, "Back restores focus to the catalogue entry");
    for (const issues of Object.values(diagnostics)) assert.deepEqual(issues, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Warhammer catalogue v3 controls keep real filtering state and scoped painted surfaces", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});

  try {
    for (const scenario of [
      {name: "Khorne", controlsTheme: "ember"},
      {name: "Nurgle", controlsTheme: "green"},
    ]) {
      const context = await browser.newContext({viewport: {width: 1440, height: 1000}});
      const page = await context.newPage();
      const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(mixedDifficultyCatalog)}));

      try {
        const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
        assert.equal(response.status(), 200, `${scenario.name} starts from the isolated loopback fixture`);

        const canRenderTyranid = await chooseThemeBeforeCatalogue(page, scenario.name, {checkTyranidCapability: true});
        const tyranidCanvas = page.getByRole("region", {name: "Pet feeding strip"}).locator('[data-pet-renderer="tyranid"] canvas');
        await page.getByRole("button", {name: "All tasks", exact: true}).click();

        const controls = page.locator(`.ct-controls[data-theme='${scenario.controlsTheme}']`);
        await controls.waitFor({state: "visible"});
        assert.equal(await page.locator(".ct-controls[data-theme='light'], .ct-controls[data-theme='dark']").count(), 0, `${scenario.name} does not leak Light or Dark controls into the catalogue`);

        const search = controls.getByRole("searchbox", {name: "Search tasks", exact: true});
        const difficulty = controls.getByRole("group", {name: "Difficulty", exact: true});
        const all = difficulty.getByRole("button", {name: "All", exact: true});
        const easy = difficulty.getByRole("button", {name: "Easy", exact: true});
        const medium = difficulty.getByRole("button", {name: "Medium", exact: true});
        const hard = difficulty.getByRole("button", {name: "Hard", exact: true});
        const newTask = controls.getByRole("button", {name: /New task/i});
        const file = controls.getByLabel("Import tasks JSON");
        const exportTasks = controls.getByRole("button", {name: /Export tasks|Export recovery JSON/i});
        const currentRow = controls.locator("li[aria-current='true']");
        const open = catalogueRowAction(currentRow);

        for (const control of [search, all, easy, medium, hard, newTask, file, exportTasks, open]) await control.waitFor({state: "visible"});
        assert.equal(await file.getAttribute("accept"), "application/json", "the visible v3 import treatment retains the native JSON file chooser");
        assert.deepEqual(await Promise.all([all, easy, medium, hard].map(control => control.getAttribute("aria-pressed"))), ["true", "true", "true", "true"], "All remains derived from the three live difficulty memberships");
        assert.equal(await currentRow.count(), 1, "the real current task remains the single selected row");
        assert.equal(await controls.evaluate(root => {
          const headings = [...root.querySelectorAll("[aria-hidden='true']")];
          return headings.some(heading => /^\s*#\s*Task\s*Topic\s*Status\s*$/.test(heading.textContent ?? ""));
        }), true, "the v3 metal heading keeps all four live catalogue labels");

        const paint = locator => locator.evaluate(node => {
          const layers = [node, ...node.querySelectorAll("*")].map(element => {
            const style = getComputedStyle(element);
            return style.backgroundImage === "none" ? null : style.backgroundImage;
          }).filter(Boolean);
          return layers[0] ?? "none";
        });
        const allAmber = await paint(all);
        const initialDifficultyPaints = await Promise.all([easy, medium, hard].map(paint));
        assert.ok(initialDifficultyPaints.every(signature => signature !== allAmber), "when all memberships are active, only the compact All control carries the amber selected paint");

        await medium.click();
        assert.equal(await medium.getAttribute("aria-pressed"), "false", "the real Medium membership toggles off");
        assert.equal(await all.getAttribute("aria-pressed"), "false", "All becomes unpressed when the live subset is partial");
        const partialPaints = await Promise.all([all, easy, medium, hard].map(paint));
        assert.equal(partialPaints[1], partialPaints[3], "the remaining Easy and Hard memberships share the amber selected paint");
        assert.notEqual(partialPaints[1], partialPaints[2], "a removed Medium membership is visibly neutral rather than amber");
        assert.equal(partialPaints[0], partialPaints[2], "All uses the neutral paint for a partial subset");

        await easy.click();
        await hard.click();
        assert.deepEqual(await Promise.all([all, easy, medium, hard].map(control => control.getAttribute("aria-pressed"))), ["false", "false", "false", "false"], "the user can leave the difficulty selection empty instead of it silently resetting to All");
        const emptyDifficultyPaints = await Promise.all([easy, medium, hard].map(paint));
        assert.equal(new Set(emptyDifficultyPaints).size, 1, "an empty selection has no surviving amber difficulty member");

        // The empty difficulty state brings the pet strip into view. The canvas attaches after the atlas has loaded and decoded.
        if (canRenderTyranid) await tyranidCanvas.waitFor({state: "attached", timeout: 15_000});
        await all.click();
        await page.getByText("1–8 of 10 tasks", {exact: true}).waitFor({state: "visible"});
        // The full list moves the strip offscreen. Wait for teardown so the search observes a fresh canvas.
        if (canRenderTyranid) await tyranidCanvas.waitFor({state: "detached", timeout: 15_000});
        await search.fill("medium array");
        await page.getByText("Medium array sum", {exact: true}).waitFor({state: "visible"});
        assert.equal(await controls.locator("li").count(), 1, "the styled search field still drives the real catalogue filtering state");
        if (canRenderTyranid) await tyranidCanvas.waitFor({state: "attached", timeout: 15_000});
        await search.fill("");

        const currentRowPresentation = await currentRow.evaluate(row => {
          const style = getComputedStyle(row);
          const action = row.querySelector("button");
          const labels = ["Arrays", "Strings", "Numbers", "Logic", "Uncategorized", "Not started", "In progress", "Completed"].map(text => {
            const node = [...row.querySelectorAll("span")].find(candidate => candidate.textContent?.trim() === text);
            if (!node) return null;
            const box = node.getBoundingClientRect();
            const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            return {text, visible: box.width > 0 && box.height > 0, hit: Boolean(hit && action?.contains(hit))};
          }).filter(Boolean);
          const titleOrTopicHits = [row.querySelector("h3"), ...[...row.querySelectorAll("span")].filter(node => ["Arrays", "Strings", "Numbers", "Logic", "Uncategorized"].includes(node.textContent?.trim() ?? ""))]
            .filter(Boolean)
            .map(node => {
              const box = node.getBoundingClientRect();
              const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
              return {visible: box.width > 0 && box.height > 0, hitsAction: Boolean(hit && action?.contains(hit))};
            });
          return {
            current: row.getAttribute("aria-current"),
            action: {count: row.querySelectorAll("button").length, tag: action?.tagName, name: action?.getAttribute("aria-label")},
            leadingEdge: {width: parseFloat(style.borderLeftWidth), style: style.borderLeftStyle, color: style.borderLeftColor},
            surroundingBorderWidths: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth].map(parseFloat),
            backgroundImage: style.backgroundImage,
            paintedLeadingOrnaments: ["::before", "::after"].map(pseudo => {
              const ornament = getComputedStyle(row, pseudo);
              return {
                content: ornament.content,
                display: ornament.display,
                position: ornament.position,
                pointerEvents: ornament.pointerEvents,
                left: ornament.left,
                width: parseFloat(ornament.width),
                height: parseFloat(ornament.height),
                color: ornament.backgroundColor,
                image: ornament.backgroundImage,
              };
            }).filter(ornament => ornament.content !== "none" && ornament.display !== "none" && ornament.position !== "static" && ornament.pointerEvents === "none" && Number.parseFloat(ornament.left) <= 8 && ornament.width > 0 && ornament.height > 0 && (ornament.color !== "rgba(0, 0, 0, 0)" || ornament.image !== "none")),
            labels,
            titleOrTopicHits,
          };
        });
        assert.equal(currentRowPresentation.current, "true", "the quietly emphasized row remains the semantic current task");
        const borderAccent = currentRowPresentation.leadingEdge.width > 0 && currentRowPresentation.leadingEdge.style !== "none" && currentRowPresentation.leadingEdge.color !== "rgba(0, 0, 0, 0)";
        const ornamentAccent = currentRowPresentation.paintedLeadingOrnaments.some(ornament => ornament.width <= 16 && ornament.height > 0);
        assert.ok(borderAccent || ornamentAccent, "the current row renders a nonzero colored leading edge, either as a real border or a pointer-inert positioned ornament");
        assert.ok(currentRowPresentation.surroundingBorderWidths.every(width => width <= 1) && currentRowPresentation.backgroundImage === "none" && currentRowPresentation.paintedLeadingOrnaments.every(ornament => ornament.width <= 16), "the current-row emphasis is a quiet leading accent rather than a heavy painted wrap");
        assert.ok(currentRowPresentation.labels.some(label => ["Arrays", "Strings", "Numbers", "Logic", "Uncategorized"].includes(label.text) && label.visible && label.hit), "the current row retains readable hit-testable topic text");
        assert.ok(currentRowPresentation.labels.some(label => ["Not started", "In progress", "Completed"].includes(label.text) && label.visible && label.hit), "the current row retains readable hit-testable status text");
        assert.equal(currentRowPresentation.action.count, 1, "the V3 current row exposes one native action across its visible row content");
        assert.equal(currentRowPresentation.action.tag, "BUTTON", "the V3 row action stays a native button");
        assert.match(currentRowPresentation.action.name ?? "", /^Open\s+.+/, "the V3 row action retains its task-specific accessible name");
        assert.ok(currentRowPresentation.titleOrTopicHits.length >= 2 && currentRowPresentation.titleOrTopicHits.every(sample => sample.visible && sample.hitsAction), "the V3 row title and topic visibly hit the row's one native action");

        const openArrow = await open.evaluate(button => {
          const box = button.getBoundingClientRect();
          const arrow = [...button.querySelectorAll("[aria-hidden='true']")].find(node => node.textContent?.trim() === "›");
          const arrowBox = arrow?.getBoundingClientRect();
          const fullFrame = [...button.children].some(child => {
            const artBox = child.getBoundingClientRect();
            return child.getAttribute("aria-hidden") === "true" && artBox.width >= box.width * .9 && artBox.height >= box.height * .9;
          });
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return {
            accessibleName: button.getAttribute("aria-label"),
            box: {width: box.width, height: box.height},
            arrow: Boolean(arrow && arrowBox && arrowBox.width > 0 && arrowBox.height > 0),
            hit: Boolean(hit && button.contains(hit)),
            fullFrame,
          };
        });
        assert.match(openArrow.accessibleName ?? "", /^Open\s+.+/, "the compact arrow exposes its task-specific Open name");
        assert.ok(openArrow.arrow, "the row action renders one visible compact arrow");
        assert.ok(openArrow.box.width >= 44 && openArrow.box.height >= 44 && openArrow.hit, "the compact arrow retains a physical hit area on its focusable button root");
        assert.equal(openArrow.fullFrame, false, "the compact arrow does not restore the superseded full decorative frame");
        await open.focus();
        assert.equal(await open.evaluate(button => button === document.activeElement), true, "the compact arrow's button root receives focus");

        await page.setViewportSize({width: 430, height: 932});
        await assertHorizontallyReachable(page, open, `${scenario.name} v3 Open at 430px`);
        const openBox = await open.boundingBox();
        assert.ok(openBox && openBox.height >= 44, `${scenario.name} v3 Open preserves its 44px native hit target at 430px`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `${scenario.name} v3 controls have no horizontal overflow at 430px`);
        assert.deepEqual(diagnostics.consoleErrors, []);
        assert.deepEqual(diagnostics.pageErrors, []);
        assert.deepEqual(diagnostics.failedRequests, []);
        assert.deepEqual(diagnostics.failedResponses, []);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("All tasks separates loading and recoverable catalogue errors", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  let attempt = 0;
  let releaseInitialLoad;
  let observeInitialRequest;
  const initialLoad = new Promise(resolve => { releaseInitialLoad = resolve; });
  const initialRequestStarted = new Promise(resolve => { observeInitialRequest = resolve; });
  const diagnostics = await prepare(page, async route => {
    attempt += 1;
    if (attempt === 1) {
      observeInitialRequest();
      await initialLoad;
      return route.fulfill({status: 500, contentType: "application/json", body: "{}"});
    }
    return route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
  });
  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200);
    await initialRequestStarted;
    await page.getByRole("button", {name: "All tasks"}).click();
    await page.getByRole("status").getByText("Loading tasks…", {exact: true}).waitFor({state: "visible"});
    releaseInitialLoad();
    await page.getByRole("alert").getByText("Tasks could not be loaded.", {exact: true}).waitFor({state: "visible"});
    await page.getByRole("button", {name: "Try again"}).click();
    await page.getByText("Tortoise race", {exact: true}).waitFor({state: "visible"});
    assert.equal(attempt, 2, "retry makes one fresh catalogue request after recoverable failure");
    assert.deepEqual(diagnostics.consoleErrors, [{
      text: "Failed to load resource: the server responded with a status of 500 (Internal Server Error)",
      url: `${baseUrl.replace(/\/$/, '')}/task-catalog.v1.json`,
    }], "only the intentionally mocked catalogue failure writes a browser console error");
    assert.deepEqual(diagnostics.pageErrors, []);
    assert.deepEqual(diagnostics.failedRequests, []);
    assert.deepEqual(diagnostics.failedResponses, [{url: `${baseUrl.replace(/\/$/, '')}/task-catalog.v1.json`, method: "GET", status: 500}], "only the intentional first catalogue failure is observed");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("All tasks remains a left header link through compact resizing and returns keyboard focus", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1536, height: 1024}});
  const page = await context.newPage();
  const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200);
    const allTasks = page.getByRole("button", {name: "All tasks"});
    const previous = page.getByRole("button", {name: "Select previous task"});
    const next = page.getByRole("button", {name: "Select next task"});
    await allTasks.waitFor({state: "visible"});
    await previous.waitFor({state: "visible"});
    await next.waitFor({state: "visible"});
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Task description");

    const desktop = await page.evaluate(() => {
      const link = document.querySelector("button[aria-label='All tasks']");
      const previous = document.querySelector('[aria-label="Select previous task"]');
      const next = document.querySelector('[aria-label="Select next task"]');
      const bounds = link.getBoundingClientRect();
      return {bounds: [bounds.left, bounds.top, bounds.right, bounds.bottom], previous: previous.getBoundingClientRect().left, next: next.getBoundingClientRect().right};
    });
    assert.ok(desktop.bounds[2] < desktop.previous, "All tasks is visually separate to the left of the centered navigation");
    for (let tab = 0; tab < 40; tab += 1) {
      await page.keyboard.press("Shift+Tab");
      if (await allTasks.evaluate(node => node === document.activeElement)) {
        const focus = await allTasks.evaluate(node => ({focusVisible: node.matches(":focus-visible"), outlineStyle: getComputedStyle(node).outlineStyle}));
        assert.equal(focus.focusVisible, true, "All tasks in the Light Capybara header receives actual keyboard :focus-visible state");
        assert.notEqual(focus.outlineStyle, "none", "All tasks in the Light Capybara header exposes a visible keyboard focus outline");
        break;
      }
      if (tab === 39) assert.fail("All tasks in the Light Capybara header is not reachable by reverse sequential keyboard navigation");
    }

    for (const width of [1536, 1250, 1100, 1000, 981, 980, 780, 390, 780, 1000, 1250, 1536]) {
      await page.setViewportSize({width, height: 900});
      await assertHorizontallyReachable(page, allTasks, `All tasks at ${width}px`);
      await assertHorizontallyReachable(page, previous, `previous navigation at ${width}px`);
      await assertHorizontallyReachable(page, next, `next navigation at ${width}px`);
      const intersections = await page.evaluate(() => {
        const all = document.querySelector("button[aria-label='All tasks']");
        const actions = [document.querySelector('[aria-label="Select previous task"]'), document.querySelector('[aria-label="Select next task"]')].filter(node => node && getComputedStyle(node).display !== "none");
        const a = all.getBoundingClientRect();
        return actions.map(node => {
          const b = node.getBoundingClientRect();
          return Math.max(a.left, b.left) < Math.min(a.right, b.right) && Math.max(a.top, b.top) < Math.min(a.bottom, b.bottom);
        });
      });
      assert.deepEqual(intersections, Array(intersections.length).fill(false), `All tasks does not overlap an actionable header control at ${width}px`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.equal(overflow, 0, `All tasks does not create horizontal overflow at ${width}px`);
    }

    await allTasks.click();
    await page.getByRole("heading", {name: "All tasks"}).waitFor({state: "visible"});
    await page.getByRole("button", {name: "Back to task"}).click();
    await allTasks.and(page.locator(":focus")).waitFor({state: "visible"});
    assert.equal(await allTasks.evaluate(node => node === document.activeElement), true, "Back restores focus to the relocated All tasks control");
    assert.deepEqual(diagnostics.consoleErrors, []);
    assert.deepEqual(diagnostics.pageErrors, []);
    assert.deepEqual(diagnostics.failedRequests, []);
    assert.deepEqual(diagnostics.failedResponses, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("compact catalogue keeps management reachable while collapsed and retains real workspace state", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});

  try {
    for (const width of [834, 430]) {
      const context = await browser.newContext({viewport: {width: 1536, height: 932}});
      const page = await context.newPage();
      const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));

      try {
        const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
        assert.equal(response.status(), 200, `${width}px starts from the inert catalogue fixture`);
        const actualWorkspaceWidth = await setCatalogueWorkspaceWidth(page, width);
        assert.ok(Math.abs(actualWorkspaceWidth - width) <= 2, `${width}px case calibrates the actual catalogue workspace rather than only the browser viewport`);
        await revealSolution(page);
        await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
        await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
        const draft = "function echo(value) { return value + '!'; }";
        await setDraft(page, catalog.tasks[0].starterCode, draft);
        await page.getByRole("button", {name: "All tasks", exact: true}).click();
        await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});

        const filters = page.getByRole("button", {name: "Filters", exact: true});
        const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
        const ordinalContext = page.getByText("Task number, title, topic, description", {exact: true});
        const newTask = page.getByRole("button", {name: "New task", exact: true});
        const importTasks = page.locator("label").filter({hasText: "Import tasks JSON"}).first();
        const exportTasks = page.getByRole("button", {name: /Export tasks|Export recovery JSON/, exact: false});

        await Promise.all([filters, search, ordinalContext, newTask, importTasks, exportTasks].map(control => control.waitFor({state: "visible"})));
        assert.equal(await filters.getAttribute("aria-expanded"), "false", `${width}px begins with Filters collapsed`);
        for (const [label, control] of [["search", search], ["Task number context", ordinalContext], ["New task", newTask], ["Import", importTasks], ["Export", exportTasks]]) {
          await assertHorizontallyReachable(page, control, `${width}px ${label} remains available outside the collapsed disclosure`);
          await assertInsideCatalogueWorkspace(page, control, `${width}px ${label}`);
        }
        assert.equal(await page.getByRole("group", {name: "Topics", exact: true}).isVisible(), false, `${width}px hides filter choices until the disclosure is opened`);

        await filters.focus();
        await page.keyboard.press("Enter");
        assert.equal(await filters.getAttribute("aria-expanded"), "true", `${width}px keyboard activates the real Filters disclosure`);
        const numbers = page.getByRole("radio", {name: "Numbers", exact: true});
        await numbers.check();
        await search.fill("Tortoise");
        assert.equal(await catalogueRows(page).count(), 1, `${width}px applies the live topic and query together`);
        assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["01"], `${width}px keeps the real source ordinal rather than a filtered index`);
        await filters.click();
        assert.equal(await filters.getAttribute("aria-expanded"), "false", `${width}px pointer closes the same Filters disclosure`);
        assert.equal(await search.inputValue(), "Tortoise", `${width}px does not clear a query when Filters close`);

        const currentRow = page.locator("li[aria-current='true']");
        const action = catalogueRowAction(currentRow);
        await action.waitFor({state: "visible"});
        const actionSemantics = await action.evaluate(button => ({
          ariaLabel: button.getAttribute("aria-label"),
          text: button.textContent?.trim() ?? "",
          box: button.getBoundingClientRect(),
          row: button.closest("li")?.getBoundingClientRect() ?? null,
        }));
        assert.ok(actionSemantics.ariaLabel, `${width}px compact row action has an accessible arrow label rather than relying on decoration`);
        assert.ok(actionSemantics.box.width >= 44 && actionSemantics.box.height >= 44, `${width}px compact row action has a usable hit area`);
        assert.ok(actionSemantics.row && actionSemantics.box.left >= actionSemantics.row.left + actionSemantics.row.width / 2, `${width}px compact row action stays at the right edge of its row`);
        assert.equal(await currentRow.getAttribute("aria-current"), "true", `${width}px keeps current selection semantic while the row is compact`);
        const visibleCurrentTaskMarkers = await currentRow.getByText("Current task", {exact: true}).evaluateAll(nodes => nodes.filter(node => {
          const style = getComputedStyle(node);
          const box = node.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0;
        }).length);
        assert.ok(visibleCurrentTaskMarkers <= 1, `${width}px has at most one readable Current task cue alongside aria-current and leading emphasis`);
        await assertInsideCatalogueWorkspace(page, action, `${width}px compact row action`);
        for (const text of ["01", "Tortoise race", "Numbers", "In progress"]) {
          await currentRow.getByText(text, {exact: true}).waitFor({state: "visible"});
        }

        await action.click();
        await page.getByRole("button", {name: "All tasks", exact: true}).waitFor({state: "visible"});
        await assertActiveEditorDraft(page, draft, `${width}px opening the compact current row preserves its existing draft without execution`);
        await page.getByRole("button", {name: "All tasks", exact: true}).click();
        await search.waitFor({state: "visible"});
        assert.equal(await search.inputValue(), "Tortoise", `${width}px catalogue reopen keeps its query`);
        await filters.click();
        assert.equal(await numbers.isChecked(), true, `${width}px catalogue reopen keeps the selected filter`);
        await filters.click();

        const themeTrigger = page.getByRole("button", {name: /Choose theme.*current:/i});
        await themeTrigger.click();
        await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Dark", exact: true}).click();
        await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
        await search.waitFor({state: "visible"});
        assert.equal(await search.inputValue(), "Tortoise", `${width}px theme round-trip retains the mounted catalogue query`);
        await filters.click();
        assert.equal(await numbers.isChecked(), true, `${width}px theme round-trip retains the mounted selected filter`);

        assert.deepEqual(diagnostics.consoleErrors, []);
        assert.deepEqual(diagnostics.pageErrors, []);
        assert.deepEqual(diagnostics.failedRequests, []);
        assert.deepEqual(diagnostics.failedResponses, []);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("Tzeentch Industrial catalogue compacts its live management row and vertical filters at the 834px workspace", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1536, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(mixedDifficultyCatalog)}));

  try {
    const lightArt = new Set([
      "bee-flight-atlas.webp",
      "butterfly-copper-atlas.webp",
      "butterfly-violet-atlas.webp",
      "catbeetle-flight-v2-atlas.webp",
      "catbeetle-actions-v3.webp",
    ].map(file => new URL(`/cattasks/ambient/${file}`, baseUrl).href));
    const recordTransfer = request => lightArt.delete(request.url());
    page.on("requestfinished", recordTransfer);
    try {
      const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
      assert.equal(response.status(), 200, "the Industrial scenario starts from the inert catalogue fixture");

      const canRenderLightArt = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        const webgl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
        webgl?.getExtension("WEBGL_lose_context")?.loseContext();
        return webgl !== null && typeof createImageBitmap === "function";
      });
      // Reduced motion still loads Light art. Let its real transfers finish before switching scenes.
      if (canRenderLightArt) {
        await Promise.all(Array.from(lightArt, url => page.waitForEvent("requestfinished", {
          predicate: request => request.url() === url,
          timeout: 15_000,
        })));
      }
    } finally {
      page.off("requestfinished", recordTransfer);
    }

    const themeTrigger = page.getByRole("button", {name: /Choose theme.*current:/i});
    await themeTrigger.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    const constructions = page.getByRole("group", {name: "Header construction", exact: true});
    if (!await constructions.isVisible()) await themeTrigger.click();
    await constructions.getByRole("button", {name: "Industrial", exact: true}).click();
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});

    const actualWorkspaceWidth = await setCatalogueWorkspaceWidth(page, 834);
    assert.ok(Math.abs(actualWorkspaceWidth - 834) <= 2, "the scenario measures the actual 834px workspace rather than only its outer viewport");

    const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
    const taskNumber = page.getByText("Task number, title, topic, description", {exact: true});
    const newTask = page.getByRole("button", {name: "New task", exact: true});
    const importTasks = page.locator("label").filter({hasText: "Import tasks JSON"}).first();
    const exportTasks = page.getByRole("button", {name: /Export tasks|Export recovery JSON/, exact: false});
    await Promise.all([search, taskNumber, newTask, importTasks, exportTasks].map(control => control.waitFor({state: "visible"})));
    await assertInsideCatalogueWorkspace(page, search, "Tzeentch 834px Search");
    await assertInsideCatalogueWorkspace(page, taskNumber, "Tzeentch 834px Task number context");
    await assertInsideCatalogueWorkspace(page, newTask, "Tzeentch 834px New task");
    await assertInsideCatalogueWorkspace(page, importTasks, "Tzeentch 834px Import");
    await assertInsideCatalogueWorkspace(page, exportTasks, "Tzeentch 834px Export");

    const management = await Promise.all([search, taskNumber, newTask].map(control => control.boundingBox()));
    assert.ok(management.every(Boolean), "the public management controls have measurable boxes");
    const [searchBox, taskNumberBox, newTaskBox] = management;
    assert.ok(Math.max(searchBox.y, taskNumberBox.y, newTaskBox.y) - Math.min(searchBox.y, taskNumberBox.y, newTaskBox.y) <= 8, "Search, Task number context, and the real New task action share the compact management row when the 834px workspace can fit them");
    assert.ok(searchBox.width < actualWorkspaceWidth * 0.65, "the compact Search field leaves room for its adjacent real management actions");
    assert.ok(newTaskBox.width >= 80 && newTaskBox.width <= 180 && newTaskBox.height >= 44, "New task remains a compact, usable action instead of stretching across the management surface");

    await page.setViewportSize({width: 622, height: 1000});
    await page.evaluate(() => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace?.parentElement) throw new Error("catalogue workspace owner is unavailable");
      Object.assign(workspace.parentElement.style, {inlineSize: "", maxInlineSize: "", minInlineSize: "", marginInline: ""});
    });
    const narrowWorkspace = page.locator("[data-cattasks-workspace]");
    await narrowWorkspace.waitFor({state: "visible"});
    const narrowWorkspaceBox = await narrowWorkspace.boundingBox();
    assert.ok(narrowWorkspaceBox && narrowWorkspaceBox.width >= 590 && narrowWorkspaceBox.width <= 610, "the 622px case measures the normal catalogue workspace instead of a simulated narrow viewport");
    for (const [label, control] of [["622px Search", search], ["622px Task number context", taskNumber], ["622px New task", newTask], ["622px Import", importTasks], ["622px Export", exportTasks]]) {
      await assertInsideCatalogueWorkspace(page, control, `Tzeentch Industrial ${label}`);
    }
    const narrowPrimaryBoxes = await Promise.all([search, taskNumber, newTask].map(control => control.boundingBox()));
    assert.ok(narrowPrimaryBoxes.every(Boolean), "the 622px primary catalogue controls expose measured boxes");
    assert.ok(Math.max(...narrowPrimaryBoxes.map(box => box.y)) - Math.min(...narrowPrimaryBoxes.map(box => box.y)) <= 8, "the 622px Search, Task number context, and New task controls retain one management row");
    const narrowTransferBoxes = await Promise.all([importTasks, exportTasks].map(control => control.boundingBox()));
    assert.ok(narrowTransferBoxes.every(Boolean), "the 622px transfer pair exposes measured boxes");
    assert.ok(Math.abs(narrowTransferBoxes[0].y - narrowTransferBoxes[1].y) <= 8, "the 622px Import and Export controls remain paired on one visible transfer row");

    const filters = page.getByRole("button", {name: "Filters", exact: true});
    const query = "Easy number race";
    await search.fill(query);
    await filters.click();
    assert.equal(await filters.getAttribute("aria-expanded"), "true", "the compact Filters control reports its open state");
    assert.equal(await filters.evaluate(node => document.activeElement === node), true, "opening compact Filters leaves focus on its live toggle");
    await page.keyboard.press("Escape");
    assert.equal(await filters.getAttribute("aria-expanded"), "false", "Escape from the open Filters toggle closes the compact panel");
    assert.equal(await filters.evaluate(node => document.activeElement === node), true, "Escape from the Filters toggle restores focus to that same toggle");
    assert.equal(await search.inputValue(), query, "Escape from the Filters toggle preserves the live Search query");

    await filters.click();
    await search.focus();
    await page.keyboard.press("Escape");
    assert.equal(await filters.getAttribute("aria-expanded"), "false", "Escape from compact Search closes the open Filters panel");
    assert.equal(await filters.evaluate(node => document.activeElement === node), true, "Escape from compact Search returns focus to the Filters toggle");
    assert.equal(await search.inputValue(), query, "Escape from compact Search preserves its query");

    await filters.click();
    const statusChoice = page.getByRole("group", {name: "Status", exact: true}).getByRole("radio", {name: "Not started", exact: true});
    await statusChoice.focus();
    await page.keyboard.press("Escape");
    assert.equal(await filters.getAttribute("aria-expanded"), "false", "Escape from a compact filter descendant closes the open panel");
    assert.equal(await filters.evaluate(node => document.activeElement === node), true, "Escape from a compact filter descendant returns focus to the Filters toggle");
    assert.equal(await search.inputValue(), query, "Escape from a compact filter descendant preserves the Search query");

    await newTask.focus();
    await page.keyboard.press("Escape");
    assert.equal(await filters.getAttribute("aria-expanded"), "false", "Escape outside a closed compact Filters context does not reopen or otherwise intercept Filters");
    assert.equal(await newTask.evaluate(node => document.activeElement === node), true, "Escape outside a closed compact Filters context keeps focus with the outside control");
    assert.equal(await search.inputValue(), query, "Escape outside a closed compact Filters context preserves the Search query");

    await page.setViewportSize({width: 1600, height: 1000});
    await page.evaluate(() => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace?.parentElement) throw new Error("catalogue workspace owner is unavailable");
      Object.assign(workspace.parentElement.style, {inlineSize: "", maxInlineSize: "", minInlineSize: "", marginInline: ""});
    });
    await page.waitForFunction(() => document.querySelector("[data-cattasks-workspace]")?.getBoundingClientRect().width > 1000);

    const wideWorkspace = page.locator("[data-cattasks-workspace]");
    const wideWorkspaceBox = await wideWorkspace.boundingBox();
    const wideControls = await Promise.all([search, taskNumber, newTask, importTasks, exportTasks].map(control => control.boundingBox()));
    assert.ok(wideWorkspaceBox && wideControls.every(Boolean), "the 1600px Industrial workspace exposes all live catalogue management controls");
    const [wideSearchBox, wideTaskNumberBox, wideNewTaskBox, wideImportBox, wideExportBox] = wideControls;
    const firstRowTop = Math.min(wideSearchBox.y, wideTaskNumberBox.y, wideNewTaskBox.y);
    assert.ok(Math.max(wideSearchBox.y, wideTaskNumberBox.y, wideNewTaskBox.y) - firstRowTop <= 8, "the 1600px Search, Task number context, and New task action share the first management row");
    assert.ok(wideImportBox.height >= 40 && wideExportBox.height >= 40, "the 1600px Import and Export controls remain independently usable");
    assert.ok(Math.abs(wideImportBox.y - wideExportBox.y) <= 8, "the 1600px Import and Export controls remain paired on one transfer row");
    assert.ok(Math.min(wideImportBox.y, wideExportBox.y) >= Math.max(wideSearchBox.y + wideSearchBox.height, wideTaskNumberBox.y + wideTaskNumberBox.height, wideNewTaskBox.y + wideNewTaskBox.height) - 1, "the 1600px transfer pair occupies a distinct row below the primary management actions");
    for (const [label, control] of [["1600px Search", search], ["1600px Task number context", taskNumber], ["1600px New task", newTask], ["1600px Import", importTasks], ["1600px Export", exportTasks]]) {
      await assertInsideCatalogueWorkspace(page, control, `Tzeentch Industrial ${label}`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, "the 1600px Industrial catalogue management rows create no horizontal page overflow");

    await revealCompactFilters(page);
    const difficulty = page.getByRole("group", {name: "Difficulty", exact: true});
    const levels = ["Easy", "Medium", "Hard"].map(name => difficulty.getByRole("button", {name, exact: true}));
    for (const level of levels) await level.waitFor({state: "visible"});
    const levelBoxes = await Promise.all(levels.map(level => level.boundingBox()));
    assert.ok(levelBoxes.every(Boolean), "the real Difficulty choices expose measured boxes");
    assert.ok(levelBoxes.every(box => box.height >= 38), "each vertical Difficulty choice remains a usable compact target");
    assert.ok(levelBoxes.every(box => Math.abs(box.x - levelBoxes[0].x) <= 1 && Math.abs(box.width - levelBoxes[0].width) <= 1), "Difficulty choices form one readable vertical group instead of a compressed horizontal strip");
    assert.ok(levelBoxes[0].y < levelBoxes[1].y && levelBoxes[1].y < levelBoxes[2].y, "Difficulty choices retain their Easy, Medium, Hard vertical reading order");

    const status = page.getByRole("group", {name: "Status", exact: true});
    const statusChoices = ["All statuses", "Not started", "In progress", "Completed"];
    const radios = status.getByRole("radio");
    assert.equal(await radios.count(), statusChoices.length, "the compact catalogue exposes exactly the four approved status choices");
    for (const name of statusChoices) {
      const radio = status.getByRole("radio", {name, exact: true});
      const label = radio.locator("xpath=ancestor::label[1]");
      assert.equal(await radio.count(), 1, `${name} remains one unambiguous status radio`);
      assert.equal(await radio.isEnabled(), true, `${name} remains an enabled status control`);
      assert.equal(await label.isVisible(), true, `${name} keeps its associated label visibly available in the compact filter`);
      assert.equal((await label.innerText()).trim(), name, `${name} keeps its visible associated label`);
    }
    await status.getByRole("radio", {name: "Not started", exact: true}).check();
    assert.equal(await status.getByRole("radio", {name: "Not started", exact: true}).isChecked(), true, "the visible Not started label controls its real radio");
    await status.getByRole("radio", {name: "All statuses", exact: true}).check();
    assert.equal(await status.getByRole("radio", {name: "All statuses", exact: true}).isChecked(), true, "the visible All statuses label restores the unfiltered catalogue");
    await search.fill("Easy");
    assert.deepEqual(await page.locator("[data-task-ordinal]").allTextContents(), ["01", "04", "07"], "querying the live fixture retains source ordinals instead of relabelling matching rows");
    const currentRow = page.locator("li[aria-current='true']");
    const currentTitle = currentRow.getByRole("heading", {name: "Easy number race", exact: true});
    const visibleCurrentMarker = currentRow.locator("[aria-hidden='true']").filter({hasText: /^Current task$/});
    const statusCurrentMarker = currentRow.locator("[class*='status'] > :not([aria-hidden='true'])").filter({hasText: /^Current task$/});
    await currentTitle.waitFor({state: "visible"});
    assert.equal(await currentTitle.innerText(), "Easy number race", "the accessible task heading contains only the source task title");
    await currentRow.getByText("Numbers", {exact: true}).waitFor({state: "visible"});
    await currentRow.getByText("Not started", {exact: true}).waitFor({state: "visible"});
    assert.equal(await visibleCurrentMarker.count(), 1, "the current row has one decorative near-title marker without duplicating its accessible heading");
    assert.equal(await visibleCurrentMarker.isVisible(), true, "the decorative current-task marker is actually rendered beside the title");
    assert.equal(await statusCurrentMarker.count(), 1, "the current row retains one semantic current-task marker beside status metadata");
    const currentDescription = currentRow.getByText("Easy race search needle.", {exact: true});
    const currentTopic = currentRow.getByText("Numbers", {exact: true});
    const currentStatus = currentRow.getByText("Not started", {exact: true});
    const currentDifficulty = currentRow.getByText("Easy", {exact: true});
    const currentAction = catalogueRowAction(currentRow);
    const [descriptionBox, topicBox, statusBox, difficultyBox, actionBox] = await Promise.all([
      currentDescription.boundingBox(), currentTopic.boundingBox(), currentStatus.boundingBox(), currentDifficulty.boundingBox(), currentAction.boundingBox(),
    ]);
    assert.ok(descriptionBox && topicBox && statusBox && difficultyBox && actionBox, "the 1600px current row exposes measured description, metadata, difficulty, and action geometry");
    assert.ok(topicBox.y >= descriptionBox.y + descriptionBox.height - 1 && statusBox.y >= descriptionBox.y + descriptionBox.height - 1, "the 1600px current row returns Topic and Status metadata below its description");
    assert.ok(difficultyBox.x >= descriptionBox.x + descriptionBox.width - 1 && actionBox.x >= difficultyBox.x + difficultyBox.width - 1, "the 1600px current row keeps Difficulty and its action at the right of task text");
    await catalogueRowAction(currentRow).click();
    await page.getByRole("button", {name: "All tasks", exact: true}).waitFor({state: "visible"});

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await newTask.waitFor({state: "visible"});
    await focusWithKeyboard(page, newTask, "Tzeentch Industrial New task at 834px");
    await newTask.hover();
    assert.equal(await newTask.evaluate(node => node.matches(":hover")), true, "the full New task target receives real pointer hover");
    assert.deepEqual(diagnostics.consoleErrors, []);
    assert.deepEqual(diagnostics.pageErrors, []);
    assert.deepEqual(diagnostics.failedRequests, []);
    assert.deepEqual(diagnostics.failedResponses, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("all six theme catalogues reflow only the 841 through 859px workspace band", {timeout: 120_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});

  try {
    for (const theme of ["Light", "Dark", "Khorne", "Nurgle", "Slaanesh", "Tzeentch"]) {
      const context = await browser.newContext({viewport: {width: 1536, height: 1100}});
      const page = await context.newPage();
      const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));

      try {
        const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
        assert.equal(response.status(), 200, `${theme} starts from the inert catalogue fixture`);
        await chooseThemeBeforeCatalogue(page, theme);
        await page.getByRole("button", {name: "All tasks", exact: true}).click();
        await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});

        for (const requestedWidth of [839, 841, 850, 858, 860]) {

          const actualWorkspaceWidth = await setCatalogueWorkspaceWidth(page, requestedWidth);
          assert.ok(Math.abs(actualWorkspaceWidth - requestedWidth) <= 2, `${theme} calibrates the actual catalogue workspace for ${requestedWidth}px without treating the viewport as its breakpoint`);
          const filters = page.getByRole("button", {name: "Filters", exact: true});
          const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
          const newTask = page.getByRole("button", {name: "New task", exact: true});
          const importTasks = page.locator("label").filter({hasText: "Import tasks JSON"}).first();
          const exportTasks = page.getByRole("button", {name: /Export tasks|Export recovery JSON/, exact: false});
          const taskNumber = page.getByText("Task number, title, topic, description", {exact: true});
          const topics = page.getByRole("group", {name: "Topics", exact: true});
          const rows = catalogueRows(page);

          await Promise.all([search, newTask, importTasks, exportTasks, taskNumber, rows.first()].map(control => control.waitFor({state: "visible"})));
          for (const [label, control] of [["Search", search], ["New task", newTask], ["Import", importTasks], ["Export", exportTasks], ["Task number", taskNumber]]) {
            await assertInsideCatalogueWorkspace(page, control, `${theme} ${actualWorkspaceWidth}px ${label}`);
          }

          if (actualWorkspaceWidth <= 840) {
            await filters.waitFor({state: "visible"});
            assert.equal(await filters.getAttribute("aria-expanded"), "false", `${theme} ${actualWorkspaceWidth}px retains the existing collapsed Filters label at the compact edge`);
            assert.equal(await topics.isVisible(), false, `${theme} ${actualWorkspaceWidth}px keeps filter choices inside the collapsed compact panel`);
          } else if (actualWorkspaceWidth >= 860) {
            assert.equal(await filters.isVisible(), false, `${theme} ${actualWorkspaceWidth}px retains the existing wide side-by-side filter treatment rather than the intermediate reflow`);
            await topics.waitFor({state: "visible"});
            const filterBox = await topics.boundingBox();
            const firstRowBox = await rows.first().boundingBox();
            assert.ok(filterBox && firstRowBox && (filterBox.x + filterBox.width <= firstRowBox.x || firstRowBox.x + firstRowBox.width <= filterBox.x), `${theme} ${actualWorkspaceWidth}px keeps visible filters beside the real task list`);
          } else {
            assert.equal(await filters.isVisible(), false, `${theme} ${actualWorkspaceWidth}px does not hide expanded filters behind the compact disclosure`);
            await topics.waitFor({state: "visible"});
            const controlBoxes = await Promise.all([search, newTask, importTasks, exportTasks, taskNumber, topics].map(control => control.boundingBox()));
            const rowBoxes = await rows.evaluateAll(nodes => nodes.map(node => {
              const box = node.getBoundingClientRect();
              return {x: box.x, right: box.right, top: box.top};
            }));
            assert.ok(controlBoxes.every(Boolean) && rowBoxes.length > 0, `${theme} ${actualWorkspaceWidth}px exposes the public controls and real rows needed for reflow geometry`);
            const controlsBottom = Math.max(...controlBoxes.map(box => box.y + box.height));
            const listLeft = Math.min(...rowBoxes.map(box => box.x));
            const listRight = Math.max(...rowBoxes.map(box => box.right));
            assert.ok(rowBoxes.every(box => Math.abs(box.x - listLeft) <= 1 && Math.abs(box.right - listRight) <= 1), `${theme} ${actualWorkspaceWidth}px keeps catalogue rows in one inline column`);
            assert.ok(Math.min(...rowBoxes.map(box => box.top)) >= controlsBottom - 1, `${theme} ${actualWorkspaceWidth}px places the real list below management and visible filters`);
          }

        }
        assert.deepEqual(diagnostics.consoleErrors, []);
        assert.deepEqual(diagnostics.pageErrors, []);
        assert.deepEqual(diagnostics.failedRequests, []);
        assert.deepEqual(diagnostics.failedResponses, []);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("catalogue keeps the published Two Sum projection and a single keyboard-safe row action", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}});
  const page = await context.newPage();
  const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(publishedCatalog)}));

  try {
    const publishedTwoSum = publishedCatalog.tasks.find(task => task.id === "ct-js-07");
    assert.equal(publishedCatalog.tasks.length, 50, "the intercepted route uses the complete local published catalogue");
    assert.ok(publishedTwoSum?.description.includes("first discovered pair"), "the intercepted local ct-js-07 fixture retains the published Two Sum description");
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the catalogue scenario starts from the locally served published fixture");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    assert.equal(await page.getByText("Task number, title, topic, description", {exact: true}).count(), 1, "the visible search caption truthfully names every published search field");

    const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
    await search.fill("07");
    const twoSumRow = catalogueRows(page).filter({has: page.getByRole("heading", {name: "Two Sum", exact: true})});
    await twoSumRow.waitFor({state: "visible"});
    assert.equal(await twoSumRow.getByText("Arrays", {exact: true}).count(), 1, "the actual Two Sum record projects its published Arrays topic");
    assert.deepEqual(await twoSumRow.locator("[data-task-ordinal]").allTextContents(), ["07"], "the catalogue displays the public ordinal, not the ct-js-07 identifier");
    assert.equal(await page.getByText("1–1 of 1 tasks", {exact: true}).count(), 1, "an ordinal search has a truthful result caption");
    await search.fill("first discovered pair");
    await twoSumRow.waitFor({state: "visible"});
    assert.equal(await page.getByText("1–1 of 1 tasks", {exact: true}).count(), 1, "the published description remains searchable with a truthful result caption");
    await search.fill("Arrays");
    await twoSumRow.waitFor({state: "visible"});
    const arraysCaption = page.getByText(/^1–8 of \d+ tasks$/, {exact: true});
    assert.equal(await arraysCaption.count(), 1, "the topic search provides one public paginated result caption");
    const arraysCount = Number((await arraysCaption.textContent()).match(/of (\d+) tasks$/)?.[1]);
    assert.ok(arraysCount >= 20 && arraysCount < publishedCatalog.tasks.length, "the Arrays search keeps Two Sum among multiple matching published rows");
    assert.equal(await twoSumRow.getByText("Not started", {exact: true}).count(), 1, "an untouched published task projects the public Not started status");

    await search.fill("no published task uses this phrase");
    await page.getByText("No tasks match these filters.", {exact: true}).waitFor({state: "visible"});
    await page.getByRole("button", {name: "Reset filters", exact: true}).click();
    await page.getByText("1–8 of 50 tasks", {exact: true}).waitFor({state: "visible"});
    assert.equal(await search.inputValue(), "", "Reset filters clears the no-match query and returns to the first result page");

    await search.fill("Two Sum");
    await page.getByRole("radio", {name: "Arrays", exact: true}).check();
    await page.getByRole("radio", {name: "Not started", exact: true}).check();
    const easy = page.getByRole("group", {name: "Difficulty", exact: true}).getByRole("button", {name: "Easy", exact: true});
    if (await easy.getAttribute("aria-pressed") !== "true") await easy.click();
    await twoSumRow.waitFor({state: "visible"});
    assert.equal(await page.getByText("1–1 of 1 tasks", {exact: true}).count(), 1, "difficulty, topic, status, and search combine without changing the truthful count");

    const rowAction = twoSumRow.getByRole("button", {name: "Open Two Sum", exact: true});
    assert.equal(await twoSumRow.getByRole("button").count(), 1, "a catalogue row exposes one native, non-nested task action");
    assert.equal(await rowAction.evaluate(node => node.tagName), "BUTTON", "the exact Open Two Sum accessible action remains native");
    assert.equal(await rowAction.locator("button").count(), 0, "the native row action does not nest another button");
    await twoSumRow.click({position: {x: 12, y: 12}});
    await taskDescription(page, "Given number array numbers").waitFor({state: "visible"});
    assert.equal(await taskDescription(page, "Given number array numbers").count(), 1, "a pointer activation opens the selected task once");

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await rowAction.waitFor({state: "visible"});
    assert.equal(await search.inputValue(), "Two Sum", "returning from a row action retains the active search");
    assert.equal(await page.getByRole("radio", {name: "Arrays", exact: true}).isChecked(), true, "returning from a row action retains the active topic");
    assert.equal(await page.getByRole("radio", {name: "Not started", exact: true}).isChecked(), true, "returning from a row action retains the active status");
    assert.equal(await rowAction.evaluate(node => node === document.activeElement), true, "returning from a row action restores useful focus to that action");
    await rowAction.press("Enter");
    await taskDescription(page, "Given number array numbers").waitFor({state: "visible"});

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await rowAction.waitFor({state: "visible"});
    await rowAction.press("Space");
    await taskDescription(page, "Given number array numbers").waitFor({state: "visible"});

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("button", {name: "Reset filters", exact: true}).click();
    await page.getByText("1–8 of 50 tasks", {exact: true}).waitFor({state: "visible"});
    assert.equal(await search.inputValue(), "", "the compact-layout sample starts with the default clear query");

    for (const [width, height] of [[1440, 844], [390, 844]]) {
      await page.setViewportSize({width, height});
      await page.getByRole("button", {name: "Next page", exact: true}).click();
      await page.getByText("9–16 of 50 tasks", {exact: true}).waitFor({state: "visible"});

      const middlePageTwoAction = catalogueRowAction(catalogueRows(page).nth(4));
      const actionName = await middlePageTwoAction.getAttribute("aria-label");
      assert.ok(actionName, `${width}x${height} page two exposes a named fifth row action`);
      await middlePageTwoAction.focus();
      assert.equal(await middlePageTwoAction.evaluate(node => node === document.activeElement), true, `${width}x${height} focuses the page-two action before recording scroll`);
      const beforeOpen = await middlePageTwoAction.evaluate(async node => {
        node.scrollIntoView({block: "center", inline: "nearest"});
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        return {scrollY: window.scrollY, viewportHeight: window.innerHeight, top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom};
      });
      assert.ok(beforeOpen.scrollY > 0, `${width}x${height} records a meaningful nonzero catalogue scroll offset on page two`);
      assert.ok(beforeOpen.top < beforeOpen.viewportHeight && beforeOpen.bottom > 0, `${width}x${height} centers the focused page-two action in the visible viewport before opening it`);
      assert.equal(await middlePageTwoAction.evaluate(node => node === document.activeElement), true, `${width}x${height} retains action focus after the scroll settles`);

      await middlePageTwoAction.press("Enter");
      await page.getByRole("button", {name: "All tasks", exact: true}).waitFor({state: "visible"});
      await page.getByRole("button", {name: "All tasks", exact: true}).click();
      await page.getByText("9–16 of 50 tasks", {exact: true}).waitFor({state: "visible"});

      const returnedAction = page.getByRole("button", {name: actionName, exact: true});
      const returnedRow = returnedAction.locator("xpath=ancestor::li[1]");
      await returnedAction.waitFor({state: "visible"});
      await page.waitForFunction(name => document.activeElement?.getAttribute("aria-label") === name, actionName);
      const afterOpen = await returnedAction.evaluate(async () => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        return window.scrollY;
      });
      assert.equal(await returnedRow.getAttribute("aria-current"), "true", `${width}x${height} returns to the same current page-two task`);
      assert.equal(await returnedAction.evaluate(node => node === document.activeElement), true, `${width}x${height} restores focus to the same page-two action`);
      assert.ok(Math.abs(afterOpen - beforeOpen.scrollY) <= 8, `${width}x${height} restores the recorded page-two scroll offset without a visible jump`);

      await page.getByRole("button", {name: "Previous page", exact: true}).click();
      await page.getByText("1–8 of 50 tasks", {exact: true}).waitFor({state: "visible"});
      await page.evaluate(() => window.scrollTo({top: 0, behavior: "instant"}));
      await page.waitForFunction(() => window.scrollY === 0);
    }

    for (const [width, height] of [[390, 844], [430, 844]]) {
      await page.setViewportSize({width, height});
      const filters = page.getByRole("button", {name: "Filters", exact: true});
      assert.equal(await filters.getAttribute("aria-expanded"), "false", `${width}px keeps Filters closed initially`);
      const firstRow = catalogueRows(page).first();
      await firstRow.waitFor({state: "visible"});
      const rowBox = await firstRow.boundingBox();
      assert.ok(rowBox && rowBox.y >= 0 && rowBox.y + rowBox.height <= height, `${width}x${height} keeps the first catalogue row fully visible with collapsed Filters`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `${width}x${height} has no horizontal page overflow`);
    }
    for (const [width, height] of [[834, 844], [900, 900], [1366, 768], [1440, 900]]) {
      await page.setViewportSize({width, height});
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `${width}x${height} has no horizontal page overflow`);
      for (const control of [search, page.getByRole("button", {name: "New task", exact: true}), page.getByRole("button", {name: /Export tasks|Export recovery JSON/, exact: false})]) {
        await assertHorizontallyReachable(page, control, `${width}x${height} management control`);
      }
    }

    assert.deepEqual(diagnostics.consoleErrors, []);
    assert.deepEqual(diagnostics.pageErrors, []);
    assert.deepEqual(diagnostics.failedRequests, []);
    assert.deepEqual(diagnostics.failedResponses, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("shared compact Filter Brackets public PNGs retain approved bytes and browser decodability", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the asset check starts from the actual loopback CatTasks runtime");

    const received = await page.evaluate(async assets => Promise.all(assets.map(async asset => {
      const response = await fetch(asset.path, {cache: "no-store"});
      const bytes = await response.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
      let decoded = null;
      if (response.ok && response.headers.get("content-type")?.startsWith("image/png")) {
        const bitmap = await createImageBitmap(new Blob([bytes], {type: "image/png"}));
        decoded = {width: bitmap.width, height: bitmap.height};
        bitmap.close();
      }
      return {
        path: asset.path,
        status: response.status,
        contentType: response.headers.get("content-type"),
        sha256,
        decoded,
      };
    })), filterBracketAssets);

    assert.deepEqual(received.map(asset => ({path: asset.path, status: asset.status, contentType: asset.contentType})), filterBracketAssets.map(asset => ({path: asset.path, status: 200, contentType: "image/png"})), "both exact public Filter Brackets URLs must return PNG responses");
    assert.deepEqual(received.map(asset => asset.sha256), filterBracketAssets.map(asset => asset.sha256), "public Filter Brackets responses must retain the approved bytes");
    assert.deepEqual(received.map(asset => asset.decoded), filterBracketAssets.map(asset => ({width: asset.width, height: asset.height})), "the received approved PNG bytes must decode at their approved dimensions");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Tzeentch Industrial catalogue management remains fully reachable at 320px", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 320, height: 844}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const diagnostics = await prepare(page, route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
  try {
    assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"})).status(), 200);
    const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
    await trigger.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    const constructions = page.getByRole("group", {name: "Header construction", exact: true});
    if (!await constructions.isVisible()) await trigger.click();
    await constructions.getByRole("button", {name: "Industrial", exact: true}).click();
    if (await trigger.getAttribute("aria-expanded") === "true") await trigger.click();
    await page.getByRole("group", {name: "Appearance", exact: true}).waitFor({state: "hidden"});
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    assert.equal(await page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial']").count(), 1);
    const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
    const newTask = page.getByRole("button", {name: "New task", exact: true});
    const file = page.getByLabel("Import tasks JSON");
    const label = page.locator("label").filter({hasText: "Import tasks JSON"}).first();
    const exportTasks = page.getByRole("button", {name: "Export tasks", exact: true});
    const contextText = page.getByText("Task number, title, topic, description", {exact: true});
    const targets = [["Search", search], ["New task", newTask], ["Import", label], ["Export", exportTasks], ["Task number context", contextText]];
    await Promise.all(targets.map(([, target]) => target.waitFor({state: "visible"})));
    // Measure all initial geometry before focus or scrolling can mask clipping.
    const boxes = [];
    for (const [name, target] of targets) {
      const geometry = await target.evaluate(node => {
        const r = node.getBoundingClientRect();
        const ancestors = [];
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          const style = getComputedStyle(parent), box = parent.getBoundingClientRect();
          const clipsX = ["hidden", "clip", "auto", "scroll"].includes(style.overflowX);
          const clipsY = ["hidden", "clip", "auto", "scroll"].includes(style.overflowY);
          if (clipsX || clipsY) ancestors.push({clipsX, clipsY, left: box.left + parent.clientLeft, right: box.left + parent.clientLeft + parent.clientWidth, top: box.top + parent.clientTop, bottom: box.top + parent.clientTop + parent.clientHeight});
        }
        const style = getComputedStyle(node);
        const range = document.createRange();
        range.selectNodeContents(node);
        const textRects = Array.from(range.getClientRects(), rect => ({left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height})).filter(rect => rect.width > 0 && rect.height > 0);
        const clipsX = ["hidden", "clip", "auto", "scroll"].includes(style.overflowX);
        const clipsY = ["hidden", "clip", "auto", "scroll"].includes(style.overflowY);
        const ownClip = {clipsX, clipsY, left: r.left + node.clientLeft, top: r.top + node.clientTop, right: r.left + node.clientLeft + node.clientWidth, bottom: r.top + node.clientTop + node.clientHeight};
        return {left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, scrollX: window.scrollX, ancestors, textRects, ownClip, readable: style.visibility === "visible" && Number(style.opacity) > 0 && parseFloat(style.fontSize) > 0 && Boolean(node.textContent.trim())};
      });
      assert.equal(geometry.scrollX, 0, `${name} starts without horizontal scrolling`);
      if (name === "Task number context") {
        assert.ok(geometry.readable && geometry.textRects.length > 0, `${name} text is visible and nonempty: ${JSON.stringify(geometry)}`);
        for (const rect of geometry.textRects) {
          assert.ok(rect.left >= 0 && rect.right <= 320 && rect.top >= 0 && rect.bottom <= 844, `${name} text viewport bounds: ${JSON.stringify(geometry)}`);
          assert.ok([...geometry.ancestors, geometry.ownClip].every(a => (!a.clipsX || (rect.left >= a.left - 1 && rect.right <= a.right + 1)) && (!a.clipsY || (rect.top >= a.top - 1 && rect.bottom <= a.bottom + 1))), `${name} text clipping: ${JSON.stringify(geometry)}`);
        }
      }
      assert.ok(geometry.width > 0 && geometry.height > 0 && geometry.left >= 0 && geometry.right <= 320, `${name} bounds: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.ancestors.every(a => (!a.clipsX || (geometry.left >= a.left - 1 && geometry.right <= a.right + 1)) && (!a.clipsY || (geometry.top >= a.top - 1 && geometry.bottom <= a.bottom + 1))), `${name} clipping: ${JSON.stringify(geometry)}`);
      boxes.push({name, ...geometry});
    }
    for (let i = 0; i < boxes.length; i += 1) for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i], b = boxes[j];
      assert.ok(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1, `${a.name} and ${b.name} do not overlap`);
    }
    const contextBox = boxes.find(box => box.name === "Task number context");
    for (const rect of contextBox.textRects) for (const control of boxes.filter(box => box !== contextBox)) {
      assert.ok(rect.right <= control.left + 1 || control.right <= rect.left + 1 || rect.bottom <= control.top + 1 || control.bottom <= rect.top + 1, `Task number context text and ${control.name} do not overlap: ${JSON.stringify({rect, control})}`);
    }
    for (const [name, target] of targets.filter(([name]) => name !== "Task number context")) {
      await target.scrollIntoViewIfNeeded();
      const hits = await target.evaluate(node => {
        const r = node.getBoundingClientRect();
        return [[r.left + 1, r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2], [r.right - 1, r.top + r.height / 2], [r.left + r.width / 2, r.top + 1], [r.left + r.width / 2, r.bottom - 1]].map(([x, y]) => {
          const hit = document.elementFromPoint(x, y);
          return {x, y, reachable: Boolean(hit && node.contains(hit))};
        });
      });
      assert.ok(hits.every(hit => hit.reachable), `${name} edge and center hits: ${JSON.stringify(hits)}`);
    }
    await focusWithKeyboard(page, search, "Tzeentch Industrial Search at 320px");
    for (const [index, [name, target]] of [["Search", search], ["New task", newTask], ["Import", file], ["Export", exportTasks]].entries()) {
      if (index > 0) await page.keyboard.press("Tab");
      assert.equal(await target.evaluate(node => node === document.activeElement), true, `${name} is the expected Tab destination`);
      const focusTarget = name === "Import" ? label : target;
      const indication = await focusTarget.evaluate(node => ({outline: getComputedStyle(node).outlineStyle, width: getComputedStyle(node).outlineWidth, focusWithin: node.matches(":focus-within")}));
      assert.ok(indication.focusWithin && indication.outline !== "none" && parseFloat(indication.width) > 0, `${name} focus: ${JSON.stringify(indication)}`);
    }
    await newTask.click();
    const cancel = page.getByRole("button", {name: "Cancel", exact: true});
    await cancel.waitFor({state: "visible"});
    await cancel.click();
    assert.equal(await cancel.count(), 0, "New task form can be dismissed");
    assert.deepEqual(diagnostics.consoleErrors, []);
    assert.deepEqual(diagnostics.pageErrors, []);
    assert.deepEqual(diagnostics.failedRequests, []);
    assert.deepEqual(diagnostics.failedResponses, []);
  } finally {
    await context.close();
    await browser.close();
  }
});
