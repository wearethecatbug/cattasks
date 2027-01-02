const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const baseUrl = new URL(process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43850");
const catalogueUrl = new URL("/task-catalog.v1.json", baseUrl).href;
const firstTitle = "Focus Echo";
const secondTitle = "Focus Echo Two";
const echo = "function echo(value) { return value; }";
const starter = `${echo}\n${Array.from({length: 120}, (_, index) => `// line ${index + 2}`).join("\n")}`;
const runResult = "focus-value";
const catalogue = {version: 1, tasks: [firstTitle, secondTitle].map((title, index) => ({
  id: `focus-echo-${index + 1}`, title, description: `Inert echo fixture ${index + 1}.`,
  entryPoint: "echo", starterCode: index === 0 ? starter : `${starter}\n// second`,
  solution: echo, tests: [{args: [runResult], expected: runResult}],
}))};
const thirdTask = {
  ...catalogue.tasks[1], id: "focus-echo-3", title: "Focus Echo Three", description: "Inert echo fixture 3.",
  starterCode: `${starter}\n// third`,
};
const threeTaskCatalogue = {...catalogue, tasks: [...catalogue.tasks, thirdTask]};

const userInput = 'textarea[aria-label="User JavaScript code"]';
const ambient = "[data-cattasks-ambient]";
const button = (page, name) => page.getByRole("button", {name, exact: true});
const heading = (page, name) => page.getByRole("heading", {name, exact: true, level: 1});
const chooser = page => page.getByRole("button", {name: /Choose theme.*current:/i});
const output = page => page.getByRole("region", {name: "Output", exact: true});
const outputToggle = page => output(page).getByRole("button", {name: /^Output\b/});
const appearance = page => page.getByRole("group", {name: "Appearance", exact: true});
const classicHeader = 'header[data-cattasks-header="capybara"]';
const themedHeader = '[data-v146-header][data-warhammer-variant="tzeentch"]';

function observe(page) {
  const diagnostics = {console: [], page: [], failed: [], responses: [], catalogue: [], runnerWorkers: []};
  page.on("console", message => {
    if (message.type() === "error") diagnostics.console.push(`${message.location().url} ${message.text()}`);
  });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
  page.on("response", response => {
    if (response.status() >= 400) diagnostics.responses.push(`${response.request().method()} ${response.status()} ${response.url()}`);
  });
  page.on("worker", worker => {
    if (worker.url().startsWith("blob:null/")) diagnostics.runnerWorkers.push(worker);
  });
  return diagnostics;
}

async function withWorkspace(viewport, exercise, reducedMotion = "reduce", taskCatalogue = catalogue) {
  assert.ok(baseUrl.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(baseUrl.hostname),
    "the fixture only runs against a loopback CatTasks server");
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const context = await browser.newContext({viewport, reducedMotion});
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      const diagnostics = observe(page);
      await page.route(catalogueUrl, route => {
        diagnostics.catalogue.push(`${route.request().method()} ${route.request().url()}`);
        return route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(taskCatalogue)});
      });
      assert.equal((await page.goto(baseUrl.href, {waitUntil: "domcontentloaded"}))?.status(), 200);
      await heading(page, firstTitle).waitFor();
      const catalogueLoads = (await exercise(page, diagnostics)) ?? 1;
      const {console: consoleErrors, page: pageErrors, failed, responses, catalogue: catalogueRequests} = diagnostics;
      assert.deepEqual({console: consoleErrors, page: pageErrors, failed, responses, catalogue: catalogueRequests}, {
        console: [], page: [], failed: [], responses: [],
        catalogue: Array(catalogueLoads).fill(`GET ${catalogueUrl}`),
      }, "diagnostics cover the entire scenario and confirm the inert catalogue was reached");
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

async function readyEditor(page, expected = starter) {
  await page.getByLabel("User JavaScript code", {exact: true}).waitFor();
  await page.waitForFunction(({userInput, expected}) => {
    const input = document.querySelector(userInput);
    const editor = window.monaco?.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
    const root = editor?.getDomNode();
    const box = root?.getBoundingClientRect();
    return editor?.getModel()?.getValue() === expected && box?.height > 0 &&
      Math.abs(editor.getLayoutInfo().height - box.height) <= 1 &&
      root.querySelectorAll(".view-lines > .view-line").length >= 2;
  }, {userInput, expected}, {timeout: 12_000});
}

async function visibleEditorLines(page, viewport) {
  // Align the same editor in each mode, even when the reader pushes it below the fold.
  const observation = await page.locator(userInput).evaluate(async input => {
    const editor = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
    const root = editor.getDomNode();
    editor.setScrollTop(0);
    root.scrollIntoView({block: "start", inline: "nearest", behavior: "instant"});
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const rootBox = root.getBoundingClientRect();
    const clip = {top: Math.max(0, rootBox.top), bottom: Math.min(innerHeight, rootBox.bottom)};
    const lines = root.querySelector(".view-lines");
    for (let parent = lines.parentElement; parent; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowY === "visible") continue;
      const box = parent.getBoundingClientRect();
      clip.top = Math.max(clip.top, box.top + parent.clientTop);
      clip.bottom = Math.min(clip.bottom, box.top + parent.clientTop + parent.clientHeight);
    }
    const paintedRows = [...lines.children].filter(line => {
      if (!line.matches(".view-line") || !line.textContent?.trim()) return false;
      const box = line.getBoundingClientRect();
      const x = Math.max(0, rootBox.left, box.left) + 8;
      if (x >= Math.min(innerWidth, rootBox.right, box.right)) return false;
      const point = document.elementFromPoint(x, (box.top + box.bottom) / 2);
      return box.height > 0 && box.top >= clip.top - 0.5 && box.bottom <= clip.bottom + 0.5 && root.contains(point);
    });
    return {
      lines: paintedRows.length, viewport: {width: innerWidth, height: innerHeight},
      editorHeight: rootBox.height, clippedHeight: clip.bottom - clip.top,
      modelLines: editor.getModel().getLineCount(), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  assert.deepEqual(observation.viewport, viewport, "all modes use the same browser viewport");
  assert.ok(observation.lines > 0 && observation.lines < observation.modelLines, `the long fixture yields a real, bounded visible line sample: ${JSON.stringify(observation)}`);
  assert.equal(observation.overflow, 0, "the current view has no page-wide horizontal overflow");
  return observation;
}

async function openAppearance(page) {
  const themeChooser = chooser(page);
  if (await themeChooser.getAttribute("aria-expanded") !== "true") await themeChooser.click();
  await appearance(page).waitFor();
  return appearance(page);
}

async function chooseConstruction(page, construction) {
  const group = (await openAppearance(page)).getByRole("group", {name: "Header construction", exact: true});
  await group.getByRole("button", {name: construction, exact: true}).click();
  const chosen = page.locator(`${themedHeader}[data-v146-construction="${construction.toLowerCase()}"]`);
  await chosen.waitFor();
  if (await chooser(page).getAttribute("aria-expanded") === "true") await page.keyboard.press("Escape");
  return chosen;
}

async function chooseTzeentch(page) {
  const group = (await openAppearance(page)).getByRole("group", {name: "Themes", exact: true});
  await group.getByRole("button", {name: "Tzeentch", exact: true}).click();
  await page.locator(themedHeader).waitFor();
}

async function enterFocus(page, title = firstTitle) {
  await button(page, "Focus").press("Enter");
  const exit = button(page, "Exit focus");
  await exit.waitFor();
  await heading(page, title).waitFor();
  await page.waitForFunction(() => {
    const active = document.activeElement;
    return active?.matches(":focus-visible") &&
      (active.textContent.trim() === "Exit focus" || active.getAttribute("aria-label") === "Exit focus");
  });
  assert.equal(await exit.evaluate(node => node === document.activeElement && node.matches(":focus-visible")), true,
    "entering from the keyboard places visible focus on Exit focus");
}

async function exitFocus(page) {
  await button(page, "Exit focus").press("Enter");
  await button(page, "Focus").waitFor();
  await page.waitForFunction(() => {
    const node = document.activeElement;
    const name = node.getAttribute("aria-label") ?? node.textContent.trim();
    return node.matches(":focus-visible") &&
      (name === "Focus" && node.matches("button") || name === "Your solution" && node.matches("h1,h2,h3,h4,h5,h6,[role=heading]"));
  });
}

async function holdNextLearningRead(page, taskId) {
  // As in the learning data fixture, hold delivery of one real read while keeping its transaction active.
  await page.evaluate(taskId => {
    const nativeGet = IDBObjectStore.prototype.get;
    const key = `learning:task:${taskId}`;
    let released = false;
    const read = window.focusLearningRead = {
      state: "armed",
      release() {
        released = true;
        IDBObjectStore.prototype.get = nativeGet;
      },
    };
    IDBObjectStore.prototype.get = function (requestedKey) {
      const request = nativeGet.call(this, requestedKey);
      if (requestedKey !== key || this.name !== "documents" || this.transaction.db.name !== "cattasks.custom-tasks") {
        return request;
      }

      IDBObjectStore.prototype.get = nativeGet;
      request.addEventListener("success", event => {
        if (released) return;
        event.stopImmediatePropagation();
        read.state = "holding";
        this.transaction.addEventListener("complete", () => { read.state = "completed"; }, {once: true});
        const keepActive = () => {
          const keepalive = nativeGet.call(this, key);
          keepalive.onsuccess = () => {
            if (released) request.dispatchEvent(new Event("success"));
            else keepActive();
          };
        };
        keepActive();
      }, {capture: true, once: true});
      return request;
    };
  }, taskId);
}

async function assertVisibleKeyboardFocus(target, scenario) {
  const observed = await target.evaluate(async node => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const active = document.activeElement;
    const rect = node.getBoundingClientRect();
    return {
      focused: node === active && node.matches(":focus-visible"),
      visible: node.checkVisibility({opacityProperty: true, visibilityProperty: true}) &&
        rect.width > 0 && rect.height > 0 && rect.top < innerHeight && rect.bottom > 0 &&
        rect.left < innerWidth && rect.right > 0,
      active: {tag: active?.tagName, name: active?.getAttribute("aria-label") ?? active?.textContent.trim().slice(0, 80)},
    };
  });
  assert.ok(observed.focused && observed.visible, `${scenario}: ${JSON.stringify(observed)}`);
}

async function selectWithKeyboardFocus(page, control, title, scenario) {
  const active = page.locator(":focus:focus-visible").filter({visible: true});
  const destination = heading(page, title);
  const available = ["All tasks", "Select previous task", "Select next task", "Exit focus"]
    .reduce((targets, name) => targets.or(button(page, name)), destination);
  await control.focus();
  assert.equal(await control.and(page.locator(":focus")).count(), 1, `${scenario} starts on the selection control`);
  await page.keyboard.press("Enter");
  await destination.waitFor();

  const usableFocus = (target, previous = null) => target.evaluateAll((nodes, previous) => nodes.map(node => {
    const rect = node.getBoundingClientRect();
    return {
      target: node.getAttribute("aria-label") ?? node.textContent.trim(),
      valid: node === document.activeElement && node !== previous && node !== document.body &&
        !node.matches(':disabled, [aria-disabled="true"]') && !node.closest('[inert], [aria-hidden="true"]') &&
        node.checkVisibility({opacityProperty: true, visibilityProperty: true}) &&
        rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth &&
        (previous === null || node.tabIndex >= 0),
    };
  }), previous);
  const landed = await usableFocus(available.and(active));
  assert.ok(landed.length === 1 && landed[0].valid,
    `${scenario} transfers visible keyboard focus to the selected title or an available Focus control: ${JSON.stringify(landed)}`);

  const anchor = await page.evaluateHandle(() => document.activeElement);
  try {
    await page.keyboard.press("Tab");
    const next = await usableFocus(active, anchor);
    assert.ok(next.length === 1 && next[0].valid,
      `${scenario} allows native Tab to reach a different visible control from the restored focus: ${JSON.stringify(next)}`);
  } finally {
    await anchor.dispose();
  }
}

async function assertFocusChrome(page, ordinaryHeader, ordinaryHeaderSelector) {
  await ordinaryHeader.waitFor({state: "hidden"});
  for (const name of ["Hide task", "Show task"]) {
    assert.equal(await button(page, name).count(), 0, `${name} is absent from the accessible Focus view`);
  }
  assert.equal(await chooser(page).count(), 0, "Appearance trigger is absent from the accessible Focus view");
  assert.equal(await appearance(page).count(), 0, "Appearance panel is absent from the accessible Focus view");
  assert.equal(await page.getByLabel("Task description", {exact: true}).filter({visible: true}).count(), 0, "the task reader is visually concealed");
  for (const name of ["All tasks", "Select previous task", "Select next task"]) await button(page, name).waitFor();

  const hiddenFocusable = await page.evaluate(header => {
    const selectors = [header, "#taskPanelContent", '[role="group"][aria-label="Appearance"]'];
    const inactive = selectors.flatMap(selector => [...document.querySelectorAll(
      `${selector} :is(button, a[href], input, textarea, select, [tabindex])`,
    )]);
    return inactive.filter(node => node.tabIndex >= 0 && !node.disabled && !node.closest("[inert]") &&
      node.getClientRects().length > 0 && getComputedStyle(node).visibility === "visible")
      .map(node => node.getAttribute("aria-label") ?? node.textContent.trim());
  }, ordinaryHeaderSelector);
  assert.deepEqual(hiddenFocusable, [], "the concealed header, reader and Appearance cannot retain sequentially tabbable controls");
}

async function assertKeyboardActions(page, enablePageTab) {
  const targets = [button(page, "Test solution"), button(page, "Run Code"), outputToggle(page)];
  const handles = await Promise.all(targets.map(async target => {
    await target.waitFor();
    assert.equal(await target.isEnabled(), true);
    return target.elementHandle();
  }));
  try {
    // Monaco's Ctrl+M shortcut applies to the page, including after a viewport change.
    const input = page.getByLabel("User JavaScript code", {exact: true});
    const editorTabState = () => input.evaluate(node => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(node));
      const active = document.activeElement;
      return {
        editorFocused: editor.hasTextFocus(), source: editor.getModel().getValue(),
        reachedPageControl: active !== document.body && !editor.getDomNode().contains(active) && active.matches(":focus-visible"),
      };
    });
    await input.focus();
    const beforeTab = await editorTabState();
    assert.equal(beforeTab.editorFocused, true, "the Tab probe starts in the real Monaco text editor");
    assert.equal(beforeTab.source, starter, "the Tab probe starts with the exact inert source");
    if (enablePageTab) await page.keyboard.press("Control+m");
    await page.keyboard.press("Tab");
    assert.deepEqual(await editorTabState(), {editorFocused: false, source: starter, reachedPageControl: true},
      "native Tab leaves Monaco for a visible keyboard target and preserves the source");
    await button(page, "Exit focus").focus();
    const reached = new Set();
    for (let step = 0; step < 48 && reached.size < handles.length; step += 1) {
      await page.keyboard.press("Tab");
      const index = await page.evaluate(targets => targets.findIndex(target =>
        target === document.activeElement && target.matches(":focus-visible")), handles);
      if (index >= 0) reached.add(index);
    }
    assert.deepEqual([...reached].sort(), [0, 1, 2], "native Tab reaches visibly focused Test, Run, and Output controls");
    assert.equal((await editorTabState()).source, starter, "traversal leaves the editor source unchanged");
    const disclosure = outputToggle(page);
    const expanded = await disclosure.getAttribute("aria-expanded");
    assert.ok(["true", "false"].includes(expanded), "Output exposes a real disclosure state");
    await disclosure.press("Enter");
    assert.equal(await disclosure.getAttribute("aria-expanded"), expanded === "true" ? "false" : "true", "keyboard Output toggles in Focus");
    await disclosure.press("Space");
    assert.equal(await disclosure.getAttribute("aria-expanded"), expanded, "keyboard Output can restore its prior state");
  } finally {
    await Promise.all(handles.map(handle => handle.dispose()));
  }
}

async function assertFocusAfterReaderToggle(page, readerToggle) {
  const anchor = await readerToggle.elementHandle();
  try {
    assert.equal(await button(page, "Focus").evaluate((node, preceding) =>
      !node.closest('[role="tablist"]') && Boolean(preceding.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING), anchor),
    true, "the Focus control follows the affected reader toggle outside the reader tab list");
  } finally {
    await anchor.dispose();
  }
}

for (const theme of ["Light", "Tzeentch Industrial"]) {
  test(`CatTasks Focus ${theme} shows more Monaco lines and keeps keyboard actions`, {timeout: 90_000}, async report => {
    const wide = {width: 1366, height: 768};
    await withWorkspace(wide, async (page, diagnostics) => {
      const headerSelector = theme === "Light" ? classicHeader : themedHeader;
      let header = page.locator(headerSelector);
      if (theme === "Tzeentch Industrial") {
        await chooseTzeentch(page);
        header = await chooseConstruction(page, "Industrial");
      }
      await header.waitFor();
      for (const viewport of [wide, {width: 320, height: 768}]) {
        await page.setViewportSize(viewport);
        const hide = button(page, "Hide task");
        await hide.waitFor();
        await assertFocusAfterReaderToggle(page, hide);
        const description = page.getByLabel("Task description", {exact: true});
        await description.waitFor();
        await readyEditor(page);
        const ordinary = await visibleEditorLines(page, viewport);

        await enterFocus(page);
        await assertFocusChrome(page, header, headerSelector);
        await readyEditor(page);
        const focusFromOpen = await visibleEditorLines(page, viewport);
        await exitFocus(page);
        await header.waitFor();
        await description.waitFor();

        await hide.click();
        const show = button(page, "Show task");
        await show.waitFor();
        assert.equal(await show.getAttribute("aria-expanded"), "false", "Hide task collapses the reader");
        await assertFocusAfterReaderToggle(page, show);
        await readyEditor(page);
        const collapsed = await visibleEditorLines(page, viewport);

        await enterFocus(page);
        await assertFocusChrome(page, header, headerSelector);
        await readyEditor(page);
        const focusFromCollapsed = await visibleEditorLines(page, viewport);
        report.diagnostic(JSON.stringify({theme, viewport, ordinary, collapsed, focusFromOpen, focusFromCollapsed}));
        for (const focused of [focusFromOpen, focusFromCollapsed]) {
          assert.ok(focused.lines > ordinary.lines && focused.lines > collapsed.lines,
            `Focus must expose more real rows than both ordinary and Hide task at ${viewport.width}×${viewport.height}`);
        }
        if (viewport.width === 320) await page.setViewportSize({width: 320, height: 568});
        await assertKeyboardActions(page, viewport.width === wide.width);
        await exitFocus(page);
        await header.waitFor();
        await show.waitFor();
        assert.equal(await show.getAttribute("aria-expanded"), "false", "exiting Focus restores the previously collapsed reader");
        await show.click();
        await description.waitFor();
      }
      assert.equal(diagnostics.runnerWorkers.length, 0, "view and traversal never execute the fixture");
    });
  });
}

for (const width of [834, 760]) {
  test(`CatTasks Focus collapsed control fits Tzeentch Armor at ${width}×844`, {timeout: 60_000}, async () => {
    const viewport = {width, height: 844};
    await withWorkspace(viewport, async (page, diagnostics) => {
      await chooseTzeentch(page);
      const header = await chooseConstruction(page, "Armor");
      await readyEditor(page);
      await button(page, "Hide task").press("Enter");

      const show = button(page, "Show task");
      await show.waitFor();
      assert.equal(await show.getAttribute("aria-expanded"), "false", "the reader is collapsed");
      assert.equal(await show.and(page.locator(":focus")).count(), 1, "Tab starts on the collapsed reader toggle");
      await page.keyboard.press("Tab");

      const focus = button(page, "Focus");
      assert.equal(await focus.and(page.locator(":focus:focus-visible")).count(), 1,
        "native Tab reaches the keyboard-visible Focus control from Show task");
      const geometry = await focus.evaluate(async node => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const box = node.getBoundingClientRect();
        const label = document.createRange();
        label.selectNodeContents(node);
        const root = document.documentElement;
        const fits = ({left, right, top, bottom}) =>
          left >= 0 && top >= 0 && right <= root.clientWidth && bottom <= root.clientHeight;
        const x = (box.left + box.right) / 2;
        const y = (box.top + box.bottom) / 2;
        const points = [[x, y], [box.left + 1, y], [box.right - 1, y], [x, box.top + 1], [x, box.bottom - 1]];
        const labelBounds = label.getBoundingClientRect();
        return {
          viewport: {width: innerWidth, height: innerHeight}, box: box.toJSON(), label: labelBounds.toJSON(),
          boxFits: fits(box), labelFits: labelBounds.width > 0 && labelBounds.height > 0 && fits(labelBounds),
          hits: points.map(([x, y]) => node.contains(document.elementFromPoint(x, y))),
          overflow: root.scrollWidth - root.clientWidth,
        };
      });
      assert.deepEqual(geometry.viewport, viewport, "the intended Armor viewport is active");
      assert.ok(geometry.box.width >= 44 && geometry.box.height >= 44,
        `Focus provides a 44 × 44 CSS px target: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.boxFits && geometry.labelFits && geometry.hits.every(Boolean),
        `the Focus target and label fit on screen, with its center and inside edges hit-testable: ${JSON.stringify(geometry)}`);
      assert.equal(geometry.overflow, 0, "the collapsed workspace fits without page-wide horizontal overflow");

      await enterFocus(page);
      await exitFocus(page);
      await header.waitFor();
      await show.waitFor();
      assert.equal(await show.getAttribute("aria-expanded"), "false", "exiting Focus keeps the Armor reader collapsed");
      assert.equal(diagnostics.runnerWorkers.length, 0, "keyboard mode changes never execute the fixture");
    });
  });
}

test("CatTasks Focus preserves real Monaco state, undo, and pending Run", {timeout: 60_000}, async () => {
  await withWorkspace({width: 1366, height: 768}, async (page, diagnostics) => {
    await readyEditor(page);
    const slowEcho = "function echo(value) { const end = performance.now() + 1050; while (performance.now() < end) {} return value; }";
    const draft = `${slowEcho}${starter.slice(echo.length)}`;
    const input = page.locator(userInput);
    await input.evaluate(async (node, slowEcho) => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(node));
      const model = editor.getModel();
      editor.pushUndoStop();
      editor.executeEdits("focus-fixture", [{range: new window.monaco.Range(1, 1, 1, model.getLineMaxColumn(1)), text: slowEcho}]);
      editor.pushUndoStop();
      editor.setSelection(new window.monaco.Selection(45, 3, 45, 7));
      editor.setScrollTop(editor.getTopForLineNumber(42), window.monaco.editor.ScrollType.Immediate);
      await new Promise(resolve => requestAnimationFrame(resolve));
      window.focusContract = {editor, model};
    }, slowEcho);
    const editorState = () => input.evaluate(node => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(node));
      const model = editor.getModel();
      const scroll = editor.getScrollTop();
      const topLine = editor.getVisibleRanges()[0]?.startLineNumber;
      if (!topLine) throw new Error("the scrolled editor has no visible model line");
      return {
        width: editor.getLayoutInfo().width, scroll,
        retained: {
          sameEditor: editor === window.focusContract.editor, sameModel: model === window.focusContract.model,
          value: model.getValue(), selection: editor.getSelection().toString(),
          topLine, topLineOffset: editor.getTopForLineNumber(topLine) - scroll,
        },
      };
    });
    await readyEditor(page, draft);
    const before = await editorState();
    assert.ok(before.scroll > 0, "the baseline uses a scrolled editor");
    assert.equal(before.retained.topLine, 42, "the baseline places the intended model line at the top of the viewport");

    await page.getByLabel("Arguments JSON array", {exact: true}).fill(JSON.stringify([runResult]));
    const run = button(page, "Run Code");
    const focus = button(page, "Focus");
    await focus.scrollIntoViewIfNeeded();
    const started = page.waitForEvent("worker", {predicate: worker => worker.url().startsWith("blob:null/"), timeout: 5_000});
    await Promise.all([started, run.press("Enter")]);
    const testsPanel = output(page).getByRole("tabpanel", {name: "Tests", exact: true});
    await testsPanel.getByText("Running code…", {exact: true}).waitFor();
    await focus.evaluate(node => {
      if (!document.body.innerText.includes("Running code…")) throw new Error("Run settled before Focus activation");
      window.focusContract.pendingFrame = document.querySelector("iframe[sandbox]");
      if (!window.focusContract.pendingFrame) throw new Error("the pending runner sandbox frame is missing");
      node.click();
    });
    await button(page, "Exit focus").waitFor();
    assert.equal(await page.evaluate(() => window.focusContract.pendingFrame.isConnected), true,
      "the same live runner frame survives entry into Focus before settling");
    await testsPanel.getByText("Run completed", {exact: true}).waitFor();
    const actual = await testsPanel.locator("dt").evaluateAll(terms =>
      terms.find(term => term.textContent.trim() === "Actual")?.nextElementSibling?.textContent.trim());
    assert.equal(actual, JSON.stringify(runResult), "the original pending echo completes in Focus with its real result");
    assert.equal(diagnostics.runnerWorkers.length, 1, "Focus neither restarts nor duplicates the pending worker");
    const focused = await editorState();
    assert.deepEqual(focused.retained, before.retained,
      "Focus retains the editor, model, draft, selection and top visible line at the same offset through reflow");
    await exitFocus(page);
    await readyEditor(page, draft);
    await page.waitForFunction(({userInput, width}) => {
      const input = document.querySelector(userInput);
      const editor = window.monaco?.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
      const box = editor?.getDomNode()?.getBoundingClientRect();
      return editor?.getLayoutInfo().width === width && Math.abs(box.width - width) <= 1;
    }, {userInput, width: before.width});
    assert.deepEqual(await editorState(), before, "exiting restores the same Monaco state and raw scroll at the original width");
    await input.press("Control+z");
    await readyEditor(page);
    const undone = await editorState();
    assert.equal(undone.retained.value, starter, "native Undo after the round trip restores the original source");
    assert.equal(undone.retained.sameModel, true, "the original model accepts native Undo after the round trip");
  });
});

test("CatTasks Focus preserves navigation and restores each Tzeentch header construction", {timeout: 90_000}, async () => {
  await withWorkspace({width: 1366, height: 768}, async (page, diagnostics) => {
    await chooseTzeentch(page);
    for (const construction of ["Industrial", "Gothic", "Armor"]) {
      const header = await chooseConstruction(page, construction);
      await enterFocus(page);
      await assertFocusChrome(page, header, themedHeader);
      const previous = button(page, "Select previous task");
      const next = button(page, "Select next task");
      assert.equal(await previous.isDisabled(), true, "Focus honors the first task boundary");
      await selectWithKeyboardFocus(page, next, secondTitle, `${construction} Next to the last task`);
      await button(page, "Exit focus").waitFor();
      assert.equal(await next.isDisabled(), true, "Focus honors the last task boundary");
      await selectWithKeyboardFocus(page, previous, firstTitle, `${construction} Previous to the first task`);
      await button(page, "Exit focus").waitFor();
      assert.equal(await previous.isDisabled(), true, "Focus restores the disabled Previous boundary on return");
      await button(page, "All tasks").press("Enter");
      await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
      await chooser(page).waitFor();
      assert.equal(await button(page, "Exit focus").count(), 0, "catalogue uses its ordinary view");
      await button(page, "Back to task").press("Enter");
      await heading(page, firstTitle).waitFor();
      await button(page, "Exit focus").waitFor();
      await exitFocus(page);
      await header.waitFor();
      assert.equal(await page.locator('[data-cattasks-theme="tzeentch"]').count(), 1, "the chosen theme survives the Focus round trip");
    }
    await enterFocus(page);
    await selectWithKeyboardFocus(page, button(page, "Select next task"), secondTitle, "Focus selection before reload");
    await readyEditor(page, catalogue.tasks[1].starterCode);
    await page.waitForLoadState("load");
    const diagnosticsReady = await page.locator(userInput).evaluate(async node => {
      const monaco = window.monaco;
      const editor = monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(node));
      const uri = editor.getModel().uri;
      const connect = await monaco.languages.typescript.getJavaScriptWorker();
      const worker = await connect(uri);
      return Array.isArray(await worker.getSyntacticDiagnostics(uri.toString()));
    });
    assert.equal(diagnosticsReady, true, "the real Monaco worker answers before reload");
    assert.equal((await page.reload({waitUntil: "domcontentloaded"}))?.status(), 200);
    await heading(page, firstTitle).waitFor();
    await button(page, "Focus").waitFor();
    await page.locator(`${themedHeader}[data-v146-construction="armor"]`).waitFor();
    assert.equal(await button(page, "Exit focus").count(), 0, "a full reload starts in ordinary mode while retaining Appearance");
    await readyEditor(page);
    await enterFocus(page);
    const resume = button(page, `Continue: ${secondTitle}`);
    await resume.waitFor();
    await selectWithKeyboardFocus(page, resume, secondTitle, "Continue in Focus");
    await resume.waitFor({state: "hidden"});
    await button(page, "Exit focus").waitFor();
    await readyEditor(page, catalogue.tasks[1].starterCode);
    assert.equal(diagnostics.runnerWorkers.length, 0);
    return 2;
  });
});

for (const theme of ["Light Capybara", "Tzeentch Industrial"]) {
  test(`CatTasks Focus PR first 320px catalogue visit focuses Back to task (${theme})`, {timeout: 60_000}, async () => {
    await withWorkspace({width: 320, height: 768}, async (page, diagnostics) => {
      if (theme === "Light Capybara") {
        await page.locator(classicHeader).waitFor();
        await page.locator('[data-cattasks-theme="light"]').waitFor();
      } else {
        await chooseTzeentch(page);
        await chooseConstruction(page, "Industrial");
      }
      await enterFocus(page);
      const allTasks = button(page, "All tasks");
      await allTasks.focus();
      await assertVisibleKeyboardFocus(allTasks, "the keyboard starts on All tasks in Focus");

      const inputFocus = await page.evaluateHandle(() => {
        const events = [];
        const record = ({target}) => {
          if (target.matches('input, textarea, [contenteditable="true"]')) {
            events.push({tag: target.tagName, name: target.getAttribute("aria-label"), type: target.getAttribute("type")});
          }
        };
        document.addEventListener("focusin", record);
        return {events, stop: () => document.removeEventListener("focusin", record)};
      });
      try {
        await page.keyboard.press("Enter");
        await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
        assert.equal(await button(page, "Exit focus").count(), 0, "the catalogue has replaced Focus");
        const back = button(page, "Back to task");
        await back.waitFor();
        await assertVisibleKeyboardFocus(back, "the first catalogue visit transfers visible keyboard focus to Back to task");
        assert.equal(await back.evaluate(node => node instanceof HTMLButtonElement), true, "the landing target is a button");
        assert.deepEqual(await inputFocus.evaluate(({events}) => events), [], "the catalogue never auto-focuses a text input");

        await page.keyboard.press("Enter");
        await heading(page, firstTitle).waitFor();
        await button(page, "Exit focus").waitFor();
        await assertVisibleKeyboardFocus(allTasks, "keyboard Back restores visible focus to All tasks inside Focus");
      } finally {
        await inputFocus.evaluate(observer => observer.stop());
        await inputFocus.dispose();
      }
      assert.equal(diagnostics.runnerWorkers.length, 0, "the catalogue round trip never executes the fixture");
    });
  });
}

test("CatTasks Focus PR Previous cancels pending Next and restores the first task heading", {timeout: 90_000}, async () => {
  for (const moveFocus of [false, true]) {
    await withWorkspace({width: 1366, height: 768}, async (page, diagnostics) => {
      await readyEditor(page);
      await enterFocus(page);
      const first = heading(page, firstTitle);
      const second = heading(page, secondTitle);
      const previous = button(page, "Select previous task");
      const next = button(page, "Select next task");
      assert.equal(await previous.isDisabled(), true, "Previous starts unavailable on the first task");
      assert.equal(await next.isEnabled(), true, "Next starts available on the first task");
      await holdNextLearningRead(page, catalogue.tasks[1].id);
      try {
        await next.press("Enter");
        await page.waitForFunction(() => window.focusLearningRead.state === "holding");
        await previous.and(page.locator(":enabled")).waitFor();
        assert.equal(await first.isVisible(), true, "the first title remains mounted while the second task read is held");
        assert.equal(await second.isVisible(), false, "the second task has not rendered before cancellation");

        await previous.focus();
        await assertVisibleKeyboardFocus(previous, "the user reaches the available Previous before the second task read completes");
        await page.keyboard.press("Enter");
        await previous.and(page.locator(":disabled")).waitFor();
        assert.equal(await page.evaluate(() => window.focusLearningRead.state), "holding", "Previous returns to the first boundary before the second task read is released");
        await assertVisibleKeyboardFocus(first, "the newly disabled Previous transfers visible keyboard focus to the first Focus heading");

        if (moveFocus) await page.keyboard.press("Tab");
        const settledTarget = await page.evaluateHandle(() => document.activeElement);
        try {
          if (moveFocus) {
            assert.equal(await settledTarget.evaluate(node => node !== document.body && node.tabIndex >= 0 && node.matches(":focus-visible")),
              true, "native Tab deliberately moves from the heading to another keyboard control while the read is held");
            assert.equal(await first.evaluate(node => node === document.activeElement), false, "the new focus differs from the heading");
          }
          await page.evaluate(() => window.focusLearningRead.release());
          await page.waitForFunction(() => window.focusLearningRead.state === "completed");
          await readyEditor(page);
          await button(page, "Exit focus").waitFor();
          assert.equal(await first.isVisible(), true, "completing the cancelled read keeps the first task in Focus");
          assert.equal(await second.isVisible(), false, "the stale read cannot select the second task");
          assert.equal(await previous.isDisabled(), true, "the first-task boundary survives the stale read");
          await assertVisibleKeyboardFocus(moveFocus ? page.locator(":focus:focus-visible") : first,
            "the keyboard destination stays visible after completion of the cancelled read");
          assert.equal(await settledTarget.evaluate(node => node === document.activeElement), true,
            moveFocus ? "the cancelled read cannot steal deliberate Tab focus" : "the cancelled read preserves focus on the first heading");
        } finally {
          await settledTarget.dispose();
        }
      } finally {
        await page.evaluate(() => window.focusLearningRead.release());
      }
      assert.equal(diagnostics.runnerWorkers.length, 0, "cancelling task selection never executes the fixture");
    });
  }
});

async function withHeldFocusNext(page, ordinaryHeader, exercise) {
  await readyEditor(page);
  await enterFocus(page);
  const next = button(page, "Select next task");
  assert.equal(await next.isEnabled(), true, "Next is available for the first task in Focus");
  await holdNextLearningRead(page, catalogue.tasks[1].id);
  try {
    await next.press("Enter");
    await page.waitForFunction(() => window.focusLearningRead.state === "holding");
    await exitFocus(page);
    await ordinaryHeader.waitFor();
    await exercise();
  } finally {
    await page.evaluate(() => window.focusLearningRead.release());
  }
}

async function shiftTabToOrdinaryControl(page, controlName) {
  const target = button(page, controlName);
  const visibleFocus = target.and(page.locator(":focus:focus-visible")).filter({visible: true});
  await target.waitFor();
  assert.equal(await visibleFocus.count(), 0, `${controlName} has not received focus from the exit itself`);
  assert.equal(await target.isEnabled(), true, `${controlName} is an available ordinary control`);
  for (let step = 0; step < 48 && await visibleFocus.count() === 0; step += 1) {
    await page.keyboard.press("Shift+Tab");
  }
  assert.equal(await visibleFocus.count(), 1, `Shift+Tab reaches ordinary ${controlName}`);
  assert.equal(await heading(page, firstTitle).isVisible(), true, "the first task remains selected before the read is released");
  assert.equal(await heading(page, secondTitle).isVisible(), false, "the pending task has yet to render");
  assert.equal(await page.evaluate(() => window.focusLearningRead.state), "holding",
    "the real read is still held after the keyboard focus move");
  return visibleFocus;
}

async function settleHeldFocusNext(page, selected) {
  await page.evaluate(() => window.focusLearningRead.release());
  await page.waitForFunction(() => window.focusLearningRead.state === "completed");
  await heading(page, selected.title).waitFor();
  await readyEditor(page, selected.starterCode);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await button(page, "Exit focus").count(), 0, "the selection completes in ordinary mode");
}

for (const {theme, titleSuffix, targets, openHeader} of [
  {
    theme: "Light Capybara", titleSuffix: "", targets: ["All tasks", "Select previous task", "Hide task"],
    openHeader: async page => page.locator(classicHeader),
  },
  {
    theme: "Tzeentch V146 Industrial", titleSuffix: " (Tzeentch V146 Industrial)",
    targets: ["All tasks", "Select previous task"],
    openHeader: async page => {
      await chooseTzeentch(page);
      return chooseConstruction(page, "Industrial");
    },
  },
]) {
  for (const controlName of targets) {
    test(`CatTasks Focus pending Next preserves ordinary ${controlName} keyboard focus after exit${titleSuffix}`, {timeout: 60_000}, async () => {
      await withWorkspace({width: 1366, height: 768}, async (page, diagnostics) => {
        await withHeldFocusNext(page, await openHeader(page), async () => {
          const visibleFocus = await shiftTabToOrdinaryControl(page, controlName);
          await settleHeldFocusNext(page, catalogue.tasks[1]);
          const activeName = await page.evaluate(() => {
            const node = document.activeElement;
            return node.getAttribute("aria-label") ?? node.textContent.trim().slice(0, 80);
          });
          assert.equal(await visibleFocus.count(), 1,
            `completing Next must preserve visible focus on ordinary ${controlName}; active element: ${activeName}`);
          assert.equal(diagnostics.runnerWorkers.length, 0, "navigation and focus traversal never execute the fixture");
        });
      });
    });
  }

  test(`CatTasks Focus pending Next yields to ordinary Next after exit (${theme})`, {timeout: 60_000}, async () => {
    await withWorkspace({width: 1366, height: 768}, async (page, diagnostics) => {
      await withHeldFocusNext(page, await openHeader(page), async () => {
        await shiftTabToOrdinaryControl(page, "Select next task");
        await page.keyboard.press("Enter");
        assert.equal(await page.evaluate(() => window.focusLearningRead.state), "holding",
          "ordinary Next is activated before the older read is released");

        await settleHeldFocusNext(page, thirdTask);
        assert.equal(await heading(page, secondTitle).isVisible(), false, "the older read cannot replace the third task");
        const focusedDescription = page.locator('pre[aria-label="Task description"]:focus:focus-visible')
          .and(page.getByText(thirdTask.description, {exact: true})).filter({visible: true});
        assert.equal(await focusedDescription.count(), 1, "ordinary Next focuses the third task's visible description PRE");
        assert.equal(diagnostics.runnerWorkers.length, 0, "superseding a selection never executes the fixture");
      });
    }, "reduce", threeTaskCatalogue);
  });
}

for (const mode of ["reduce", "no-preference"]) {
  test(`CatTasks Focus remounts one Light ambient canvas and preserves Feed (${mode})`, {timeout: 65_000}, async () => {
    await withWorkspace({width: 1366, height: 768}, async (page, diagnostics) => {
      const host = page.locator(ambient);
      const canvasFor = state => page.locator(`${ambient}[data-ambient-theme="light"][data-ambient-state="${state}"] canvas`);
      const initialCanvas = canvasFor(mode === "reduce" ? "paused" : "running");
      await initialCanvas.waitFor({state: "visible", timeout: 12_000});
      const motion = (await openAppearance(page)).getByRole("button", {name: "Motion", exact: true});
      assert.equal(await motion.getAttribute("aria-pressed"), "true", "the fresh setting starts enabled independently of OS reduced motion");
      if (mode === "no-preference") await motion.click();
      const selectedMotion = mode === "reduce" ? "true" : "false";
      assert.equal(await motion.getAttribute("aria-pressed"), selectedMotion, "the chosen Motion setting is in effect");
      await page.keyboard.press("Escape");
      const canvas = canvasFor("paused");
      await canvas.waitFor({state: "visible", timeout: 12_000});
      assert.equal(await host.count(), 1);
      assert.equal(await canvas.count(), 1);
      const original = await canvas.elementHandle();
      try {
        await enterFocus(page);
        await host.waitFor({state: "detached"});
        assert.equal(await original.evaluate(node => node.isConnected), false, "Focus removes the original mounted canvas");
        const strip = page.getByLabel("Pet feeding strip", {exact: true});
        const food = strip.locator('[data-pet="food"]');
        assert.equal(await food.count(), 0, "the fresh pet strip starts with no food");
        await strip.getByRole("button", {name: "Feed pet", exact: true}).press("Enter");
        await food.waitFor({state: "attached"});
        assert.equal(await food.count(), 1, "keyboard Feed adds one food while Focus suppresses ambient");
        assert.equal(await host.count(), 0, "feeding does not recreate the ambient host inside Focus");
        await exitFocus(page);
        await canvas.waitFor({state: "visible", timeout: 12_000});
        assert.equal(await host.count(), 1);
        assert.equal(await page.locator(`${ambient} canvas`).count(), 1, "exiting creates exactly one fresh canvas in the existing Motion mode");
        assert.equal(await original.evaluate(node => node.isConnected), false, "the old canvas stays detached after exit");
        const after = (await openAppearance(page)).getByRole("button", {name: "Motion", exact: true});
        assert.equal(await after.getAttribute("aria-pressed"), selectedMotion, "Focus preserves the user's Motion setting");
        assert.equal(await page.locator('[data-cattasks-theme="light"]').count(), 1);
        assert.equal(diagnostics.runnerWorkers.length, 0);
      } finally {
        await original.dispose();
      }
    }, mode);
  });
}
