const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const publishedCatalog = require("../public/task-catalog.v1.json");

// This is deliberately a browser contract: it only intercepts the catalogue and
// never invokes the task runner.  The product must expose a real measured
// workspace (`data-cattasks-workspace`) and its computed header baseline
// (`data-header-baseline`).  The latter is diagnostic evidence, not the oracle:
// assertions below also measure the painted DOM boxes.
const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43852";
const widths = [320, 360, 430, 622, 623, 700, 834, 933, 1040, 1160, 1280, 1440, 1600];
const metricFitTitle = "Actual measured title must fit by reducing to a readable size before truncation";
const catalog = {version: 1, tasks: [
  {id: "short", title: "Short", description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "cyrillic", title: "Съешь ещё этих мягких французских булок", description: "Inert Cyrillic fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "two-line", title: "A two line fixture title preserves the common content start", description: "Inert two-line fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "metric-fit", title: metricFitTitle, description: "Inert metric-fitting fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "long", title: "A deliberately long fixture title that must not move the shared workspace content start or cover its live controls", description: "Inert long fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
]};
// The public parser rejects a blank title.  This deliberately invalid response
// covers the genuine unavailable-catalogue state instead of pretending that a
// blank title is a selectable task.
const invalidCatalog = {...catalog, tasks: [{...catalog.tasks[0], title: ""}]};

const near = (actual, expected, message, epsilon = 1.5) => assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected}, received ${actual}`);
const intersects = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

async function prepare(page, {payload = catalog, waitForEditor = true} = {}) {
  const diagnostics = {console: [], page: [], failed: [], responses: [], catalogRequests: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.request().method()} ${response.status()} ${response.url()}`); });
  await page.route("**/task-catalog.v1.json", route => {
    diagnostics.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
    return route.fulfill({contentType: "application/json", body: JSON.stringify(payload)});
  });
  assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200, "the isolated loopback app loads");
  await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
  if (waitForEditor) {
    await page.locator(".monaco-editor").first().waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
  }
  await settle(page);
  return diagnostics;
}

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
}

async function chooseTheme(page, name) {
  const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
  await trigger.click();
  const choices = page.getByRole("group", {name: "Themes", exact: true});
  await choices.getByRole("button", {name, exact: true}).click();
  await page.locator(`[data-cattasks-theme='${name.toLowerCase()}']`).waitFor();
  await settle(page);
}

// A split pane constrains the measured workspace's owner, never the measured
// element or its diagnostic/CSS values.  The unique marker dies with the
// disposable browser context.
async function setOwningContainerWidth(page, width) {
  let requestedWidth = width;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.evaluate(nextWidth => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace?.parentElement) throw new Error("v146 workspace owner is unavailable");
      const owner = workspace.parentElement;
      owner.setAttribute("data-v146-test-split-owner", "");
      Object.assign(owner.style, {
        inlineSize: `${nextWidth}px`, maxInlineSize: `${nextWidth}px`,
        minInlineSize: "0px", marginInline: "0px",
      });
    }, requestedWidth);
    await settle(page);
    const actualWidth = await page.locator("[data-cattasks-workspace]").evaluate(node => node.getBoundingClientRect().width);
    if (Math.abs(actualWidth - width) <= 1.5) return actualWidth;
    requestedWidth += width - actualWidth;
  }
  const actualWidth = await page.locator("[data-cattasks-workspace]").evaluate(node => node.getBoundingClientRect().width);
  throw new Error(`v146 owning-container calibration could not reach ${width}px (measured ${actualWidth}px)`);
}

async function geometry(page) {
  return page.evaluate(() => {
    const workspace = document.querySelector("[data-cattasks-workspace]");
    const visible = element => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && !element.closest("[hidden]") && box.width > 0 && box.height > 0;
    };
    const header = [...document.querySelectorAll("[data-cattasks-header]")].find(visible);
    const content = [...document.querySelectorAll("[data-cattasks-workspace-content]")].find(visible);
    if (!workspace || !header || !content) throw new Error("v146 workspace geometry contract is incomplete");
    const rect = element => {
      const box = element.getBoundingClientRect();
      return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
    };
    return {
      workspace: rect(workspace), header: rect(header), content: rect(content),
      measuredWidth: Number(workspace.getAttribute("data-cattasks-workspace")),
      baseline: Number(workspace.getAttribute("data-header-baseline")),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

async function assertFrame(page, width, pageName) {
  const frame = await geometry(page);
  assert.ok(Number.isFinite(frame.measuredWidth), `${pageName} exposes numeric measured workspace width`);
  assert.ok(Number.isFinite(frame.baseline), `${pageName} exposes numeric header baseline`);
  near(frame.workspace.width, width, `${pageName} paints the calibrated owning-container width`, 2);
  near(frame.measuredWidth, Math.floor(frame.workspace.width), `${pageName} diagnostic matches the actual workspace width`, 1);
  near(frame.header.left, frame.workspace.left, `${pageName} header starts at the real workspace left`);
  near(frame.header.right, frame.workspace.right, `${pageName} header ends at the real workspace right`);
  near(frame.content.left, frame.workspace.left, `${pageName} content shares workspace left`);
  near(frame.content.right, frame.workspace.right, `${pageName} content shares workspace right`);
  near(frame.header.bottom, frame.workspace.top + frame.baseline, `${pageName} real header occupies the reserved baseline slot`, 3);
  assert.ok(frame.content.top >= frame.header.bottom - 2, `${pageName} content starts after the real header boundary`);
  assert.equal(frame.overflow, 0, `${pageName} has no horizontal document overflow at ${width}px`);
  return frame;
}

async function assertViewportFrame(page, width, pageName) {
  const frame = await geometry(page);
  assert.ok(Number.isFinite(frame.measuredWidth), `${pageName} exposes numeric measured workspace width`);
  assert.ok(Number.isFinite(frame.baseline), `${pageName} exposes numeric header baseline`);
  assert.ok(frame.workspace.width > 0 && frame.workspace.width <= width, `${pageName} keeps its real workspace within the ${width}px viewport`);
  near(frame.header.left, frame.workspace.left, `${pageName} header starts at the real workspace left`);
  near(frame.header.right, frame.workspace.right, `${pageName} header ends at the real workspace right`);
  near(frame.content.left, frame.workspace.left, `${pageName} content shares workspace left`);
  near(frame.content.right, frame.workspace.right, `${pageName} content shares workspace right`);
  near(frame.header.bottom, frame.workspace.top + frame.baseline, `${pageName} real header occupies the reserved baseline slot`, 3);
  assert.ok(frame.content.top >= frame.header.bottom - 2, `${pageName} content starts after the real header boundary`);
  assert.equal(frame.overflow, 0, `${pageName} has no horizontal document overflow at ${width}px`);
  return frame;
}

async function clickWithKeyboard(page, locator, key, {theme, width, target, activate = true}) {
  const anchorId = `v146-keyboard-anchor-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const context = `${theme} ${width}px ${target}`;
  await page.evaluate(({anchorId}) => {
    const visible = element => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && !element.closest("[hidden]") && box.width > 0 && box.height > 0;
    };
    const header = [...document.querySelectorAll("[data-cattasks-header]")].find(visible);
    if (!header?.parentElement) throw new Error("v146 keyboard anchor cannot find the live header");
    const anchor = document.createElement("button");
    anchor.id = anchorId;
    anchor.type = "button";
    anchor.textContent = "v146 keyboard test anchor";
    anchor.setAttribute("data-v146-keyboard-anchor", "");
    Object.assign(anchor.style, {
      position: "absolute", inlineSize: "1px", blockSize: "1px", margin: "-1px",
      padding: "0", overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap",
    });
    header.before(anchor);
    anchor.focus();
  }, {anchorId});
  try {
    assert.equal(await page.evaluate(id => document.activeElement?.id === id, anchorId), true, `${context} starts real Tab navigation from its localized header anchor`);
    for (let tabCount = 0; tabCount < 24; tabCount += 1) {
      await page.keyboard.press("Tab");
      if (await locator.evaluate(node => node === document.activeElement)) {
        assert.equal(await locator.evaluate(node => node.matches(":focus-visible")), true, `${context} receives visible focus through real Tab navigation`);
        if (activate) await page.keyboard.press(key);
        return;
      }
    }
    throw new Error(`${context} was not reachable through Tab navigation from the live-header anchor`);
  } finally {
    await page.evaluate(id => document.getElementById(id)?.remove(), anchorId);
  }
}

async function assertStackedTaskGrid(page, width, theme) {
  const layout = await page.evaluate(() => {
    const content = [...document.querySelectorAll("[data-cattasks-workspace-content]")].find(element => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== "none" && !element.closest("[hidden]") && box.width > 0 && box.height > 0;
    });
    if (!content || content.children.length !== 2) throw new Error("v146 task grid does not expose its reader/editor pair");
    const rect = element => {
      const box = element.getBoundingClientRect();
      return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth};
    };
    return {content: rect(content), reader: rect(content.children[0]), editor: rect(content.children[1])};
  });
  const context = `${theme} ${width}px Task grid`;
  assert.ok(layout.reader.height > 0 && layout.editor.height > 0, `${context} keeps both reader and editor usable (reader ${layout.reader.height}px, editor ${layout.editor.height}px)`);
  assert.ok(layout.editor.top >= layout.reader.bottom - 1, `${context} stacks editor below reader (reader bottom ${layout.reader.bottom}px, editor top ${layout.editor.top}px)`);
  near(layout.reader.left, layout.content.left, `${context} reader shares the actual content left`);
  near(layout.reader.right, layout.content.right, `${context} reader shares the actual content right`);
  near(layout.editor.left, layout.content.left, `${context} editor shares the actual content left`);
  near(layout.editor.right, layout.content.right, `${context} editor shares the actual content right`);
  assert.ok(layout.content.scrollWidth <= layout.content.clientWidth + 1, `${context} content has no inner horizontal overflow (${layout.content.scrollWidth}/${layout.content.clientWidth})`);
  assert.ok(layout.reader.scrollWidth <= layout.reader.clientWidth + 1, `${context} reader has no inner horizontal overflow (${layout.reader.scrollWidth}/${layout.reader.clientWidth})`);
  assert.ok(layout.editor.scrollWidth <= layout.editor.clientWidth + 1, `${context} editor has no inner horizontal overflow (${layout.editor.scrollWidth}/${layout.editor.clientWidth})`);
}

function assertDiagnostics(diagnostics) {
  assert.deepEqual(diagnostics.console, []);
  assert.deepEqual(diagnostics.page, []);
  assert.deepEqual(diagnostics.failed, []);
  assert.deepEqual(diagnostics.responses, []);
  assert.deepEqual(diagnostics.catalogRequests, [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]);
}

// This observes the public native controls first, then their deliberately
// decorative aria-hidden sibling by the two supplied pose resources. It does
// not depend on module-scoped CSS names or infer behavior from layout code.
async function capybaraArrowState(page, name) {
  return page.getByRole("button", {name, exact: true}).evaluate(button => {
    const rect = node => {
      const box = node.getBoundingClientRect();
      return {x: box.x, y: box.y, width: box.width, height: box.height};
    };
    const style = getComputedStyle(button);
    const buttonRect = rect(button);
    const point = {x: buttonRect.x + buttonRect.width / 2, y: buttonRect.y + buttonRect.height / 2};
    const centerHit = document.elementFromPoint(point.x, point.y);
    const paint = [style.backgroundColor, style.backgroundImage, style.borderColor, style.boxShadow, style.color, style.filter];
    const sibling = [...button.parentElement.children].find(node => node !== button && node.getAttribute("aria-hidden") === "true");
    if (!sibling) return {
      disabled: button.disabled, button: buttonRect, mascot: {x: 0, y: 0, width: 0, height: 0},
      mascotAriaHidden: null, normalOpacity: 0, revealOpacity: 0, poseTransitions: [], paint,
      centerOwnedByButton: Boolean(centerHit && (centerHit === button || button.contains(centerHit))),
      mascotPoint: {x: 0, y: 0}, mascotCenterOwned: false, mascotHasFocusableDescendant: false,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
    const poses = [...sibling.children].filter(node => {
      const image = getComputedStyle(node).backgroundImage;
      return image.includes("capybara-navigation-normal.png") || image.includes("capybara-navigation-reveal.png");
    });
    const normal = poses.find(node => getComputedStyle(node).backgroundImage.includes("capybara-navigation-normal.png"));
    const reveal = poses.find(node => getComputedStyle(node).backgroundImage.includes("capybara-navigation-reveal.png"));
    if (!normal || !reveal) throw new Error(`${button.getAttribute("aria-label")} decorative sibling does not expose both supplied capybara poses`);
    const mascotRect = rect(sibling);
    const mascotPoint = {x: mascotRect.x + mascotRect.width / 2, y: Math.min(mascotRect.y + mascotRect.height / 2, buttonRect.y - 2)};
    const mascotHit = document.elementFromPoint(mascotPoint.x, mascotPoint.y);
    return {
      disabled: button.disabled,
      button: buttonRect,
      mascot: mascotRect,
      mascotAriaHidden: sibling.getAttribute("aria-hidden"),
      normalOpacity: Number.parseFloat(getComputedStyle(normal).opacity),
      revealOpacity: Number.parseFloat(getComputedStyle(reveal).opacity),
      poseTransitions: [getComputedStyle(normal).transitionDuration, getComputedStyle(reveal).transitionDuration],
      paint,
      centerOwnedByButton: Boolean(centerHit && (centerHit === button || button.contains(centerHit))),
      mascotPoint,
      mascotCenterOwned: Boolean(mascotHit && (mascotHit === sibling || sibling.contains(mascotHit))),
      mascotHasFocusableDescendant: Boolean(sibling.querySelector("a[href], button, input, select, textarea, [tabindex]:not([tabindex='-1'])")),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

function assertCapybaraIdle(state, label) {
  assert.ok(state.normalOpacity >= .99, `${label} paints its normal pose while idle`);
  assert.ok(state.revealOpacity <= .01, `${label} hides its reveal pose while idle`);
}

async function neutralizePointer(page) {
  await page.mouse.move(1, 1);
  await settle(page);
}

async function revealCapybaraHeader(page) {
  const header = page.locator("[data-cattasks-header='capybara']");
  await header.evaluate(node => node.scrollIntoView({block: "start", inline: "nearest", behavior: "instant"}));
  await settle(page);
  const box = await header.boundingBox();
  assert.ok(box && box.y >= -1, "the live Capybara header starts in the viewport before sampling a mascot hover point");
}

async function assertMascotHoverPair(page, name, other, label) {
  await revealCapybaraHeader(page);
  const idle = await capybaraArrowState(page, name);
  assert.ok(idle.mascot.width > 0 && idle.mascot.height > 0, `${label} renders ${name} mascot`);
  assert.equal(idle.mascotCenterOwned, true, `${label} mascot has its own hover hit point above the native button`);
  await page.mouse.move(idle.button.x + idle.button.width / 2, idle.button.y + idle.button.height / 2);
  await settle(page);
  const buttonHover = await capybaraArrowState(page, name);
  assert.ok(buttonHover.normalOpacity <= .01 && buttonHover.revealOpacity >= .99, `${label} native arrow hover reveals its capybara`);
  assert.notDeepEqual(buttonHover.paint, idle.paint, `${label} native arrow hover changes actual arrow paint`);
  await neutralizePointer(page);
  await page.mouse.move(idle.mascotPoint.x, idle.mascotPoint.y);
  await settle(page);
  const mascotHover = await capybaraArrowState(page, name);
  assert.ok(mascotHover.normalOpacity <= .01 && mascotHover.revealOpacity >= .99, `${label} mascot hover reveals its matching pose`);
  assert.deepEqual(mascotHover.paint, buttonHover.paint, `${label} mascot hover applies its native arrow hover paint`);
  const otherState = await capybaraArrowState(page, other);
  if (!otherState.disabled && otherState.mascot.width > 0 && otherState.mascot.height > 0) assertCapybaraIdle(otherState, `${label} other arrow remains idle`);
  await neutralizePointer(page);
  assertCapybaraIdle(await capybaraArrowState(page, name), `${label} mascot returns to idle after pointer leave`);
  return buttonHover.paint;
}

async function assertCapybaraMascotWidths(page, theme) {
  for (const width of [320, 622, 623]) {
    await setOwningContainerWidth(page, width);
    await revealCapybaraHeader(page);
    for (const name of ["Select previous task", "Select next task"]) {
      const state = await capybaraArrowState(page, name);
      if (state.disabled || state.mascot.width <= 0 || state.mascot.height <= 0) continue;
      assert.equal(state.mascotAriaHidden, "true", `${theme} ${width}px ${name} mascot remains decorative`);
      assert.equal(state.mascotHasFocusableDescendant, false, `${theme} ${width}px ${name} mascot adds no focus stop`);
      assert.equal(state.centerOwnedByButton, true, `${theme} ${width}px ${name} native hit area remains above all decoration`);
      assert.equal(state.overflow, 0, `${theme} ${width}px rendered ${name} mascot creates no horizontal overflow`);
      await assertMascotHoverPair(page, name, name === "Select previous task" ? "Select next task" : "Select previous task", `${theme} ${width}px`);
    }
  }
}

async function waitForFocus(page, locator, message) {
  const element = await locator.elementHandle();
  assert.ok(element, `${message}: focus target exists`);
  await page.waitForFunction(node => document.activeElement === node, element, {timeout: 5_000});
  assert.equal(await locator.evaluate(node => node === document.activeElement), true, message);
}

test("v146 foundation measures Task and All tasks from the owning container at every published width", {timeout: 180_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Khorne", "Nurgle"]) {
      await chooseTheme(page, theme);
      for (const width of widths) {
        await setOwningContainerWidth(page, width);
        const taskFrame = await assertFrame(page, width, `${theme} Task`);
        const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
        const allBox = await allTasks.boundingBox();
        assert.ok(allBox && allBox.width >= 44 && allBox.height >= 44, `${theme} ${width}px All tasks is a real 44px target`);
        assert.ok(allBox.x < taskFrame.workspace.left + taskFrame.workspace.width / 2, `${theme} ${width}px All tasks remains on the left`);
        await clickWithKeyboard(page, allTasks, "Enter", {theme, width, target: "All tasks"});
        await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
        const catalogueFrame = await assertFrame(page, width, `${theme} All tasks`);
        near(catalogueFrame.content.top, taskFrame.content.top, `${theme} ${width}px Task and All tasks preserve content start`, 2);
        near(catalogueFrame.header.bottom, taskFrame.header.bottom, `${theme} ${width}px Task and All tasks preserve header baseline`, 2);
        const back = page.getByRole("button", {name: "Back to task", exact: true});
        const backBox = await back.boundingBox();
        assert.ok(backBox && backBox.width >= 44 && backBox.height >= 44, `${theme} ${width}px Back to task is a real 44px target`);
        assert.ok(backBox.x < catalogueFrame.workspace.left + catalogueFrame.workspace.width / 2, `${theme} ${width}px Back to task remains on the left`);
        await clickWithKeyboard(page, back, "Space", {theme, width, target: "Back to task"});
        await page.getByRole("heading", {name: "Short", exact: true}).waitFor();
      }
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 Capybara arrow mascots reveal only with their native Light and Dark arrows", {timeout: 180_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Light", "Dark"]) {
      const previous = page.getByRole("button", {name: "Select previous task", exact: true});
      const next = page.getByRole("button", {name: "Select next task", exact: true});
      for (let step = 0; step < catalog.tasks.length && !(await previous.isDisabled()); step += 1) await previous.click();
      await chooseTheme(page, theme);
      await setOwningContainerWidth(page, 1440);
      await revealCapybaraHeader(page);
      const disabledEndpoint = await capybaraArrowState(page, "Select previous task");
      assert.equal(disabledEndpoint.disabled, true, `${theme} first-task Previous endpoint remains disabled`);
      await page.mouse.move(disabledEndpoint.mascotPoint.x, disabledEndpoint.mascotPoint.y);
      await settle(page);
      const disabledHover = await capybaraArrowState(page, "Select previous task");
      assertCapybaraIdle(disabledHover, `${theme} disabled Previous endpoint remains inert on mascot hover`);
      assert.deepEqual(disabledHover.paint, disabledEndpoint.paint, `${theme} disabled Previous mascot does not apply button hover paint`);
      await neutralizePointer(page);
      await next.click();
      await page.getByRole("heading", {name: catalog.tasks[1].title, exact: true}).waitFor();
      await neutralizePointer(page);
      assert.equal(await previous.isDisabled(), false, `${theme} exposes an enabled Previous arrow away from the endpoint`);
      assert.equal(await next.isDisabled(), false, `${theme} exposes an enabled Next arrow away from the endpoint`);

      const idle = {previous: await capybaraArrowState(page, "Select previous task"), next: await capybaraArrowState(page, "Select next task")};
      for (const [name, state] of Object.entries(idle)) {
        assert.equal(state.mascotAriaHidden, "true", `${theme} ${name} mascot is hidden from the accessibility tree`);
        assert.equal(state.mascotHasFocusableDescendant, false, `${theme} ${name} mascot adds no focus stop`);
        assertCapybaraIdle(state, `${theme} ${name}`);
        assert.ok(state.poseTransitions.every(value => Number.parseFloat(value) === 0), `${theme} reduced motion removes ${name} pose transitions`);
      }

      const hoverPaint = new Map();
      hoverPaint.set("Select previous task", await assertMascotHoverPair(page, "Select previous task", "Select next task", `${theme} 1440px`));
      hoverPaint.set("Select next task", await assertMascotHoverPair(page, "Select next task", "Select previous task", `${theme} 1440px`));
      assert.deepEqual(hoverPaint.get("Select previous task"), hoverPaint.get("Select next task"), `${theme} enabled native arrows share the same hover paint treatment`);

      const mascot = await capybaraArrowState(page, "Select previous task");
      const mascotPoint = mascot.mascotPoint;
      assert.ok(mascotPoint.y < mascot.button.y - 1, `${theme} samples the visible mascot above its native button, not the button itself`);
      const titleBeforeMascotClick = await page.getByRole("heading").first().innerText();
      await page.mouse.click(mascotPoint.x, mascotPoint.y);
      await settle(page);
      assert.equal(await page.getByRole("heading").first().innerText(), titleBeforeMascotClick, `${theme} clicking above the native arrow mascot does not navigate`);
      assert.notEqual(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Select previous task", `${theme} clicking the mascot does not focus the native Previous arrow`);
      await neutralizePointer(page);

      const titleBeforeNativeClick = await page.getByRole("heading").first().innerText();
      await next.click();
      await page.waitForFunction(previousTitle => document.querySelector("h1")?.textContent !== previousTitle, titleBeforeNativeClick);
      await previous.click();
      await page.getByRole("heading", {name: titleBeforeNativeClick, exact: true}).waitFor();
      await clickWithKeyboard(page, next, "Enter", {theme, width: 1440, target: "Select next task"});
      await page.getByRole("heading", {name: catalog.tasks[2].title, exact: true}).waitFor();
      await previous.focus();
      await settle(page);
      assert.equal(await previous.evaluate(node => node.matches(":focus-visible")), true, `${theme} native Previous arrow retains visible focus`);
      const focused = await capybaraArrowState(page, "Select previous task");
      assert.ok(focused.normalOpacity <= .01 && focused.revealOpacity >= .99, `${theme} native keyboard focus reveals its matching capybara pose`);
      await page.keyboard.press("Space");
      await page.getByRole("heading", {name: catalog.tasks[1].title, exact: true}).waitFor();
      await page.keyboard.press("Tab");
      const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
      await allTasks.focus();
      await settle(page);
      assert.equal(await allTasks.evaluate(node => node === document.activeElement), true, `${theme} pointer-only checks move focus to the visible non-arrow All tasks control`);
      assert.equal(await previous.evaluate(node => node === document.activeElement), false, `${theme} pointer-only checks do not retain Previous arrow focus`);
      assert.equal(await next.evaluate(node => node === document.activeElement), false, `${theme} pointer-only checks do not retain Next arrow focus`);
      await neutralizePointer(page);
      assertCapybaraIdle(await capybaraArrowState(page, "Select previous task"), `${theme} pointer-only checkpoint leaves Previous idle`);
      assertCapybaraIdle(await capybaraArrowState(page, "Select next task"), `${theme} pointer-only checkpoint leaves Next idle`);
      await assertCapybaraMascotWidths(page, theme);

      for (let step = 0; step < catalog.tasks.length && !(await next.isDisabled()); step += 1) await next.click();
      const disabledLast = await capybaraArrowState(page, "Select next task");
      assert.equal(disabledLast.disabled, true, `${theme} last-task Next endpoint remains disabled`);
      await page.mouse.move(disabledLast.mascotPoint.x, disabledLast.mascotPoint.y);
      await settle(page);
      const disabledLastHover = await capybaraArrowState(page, "Select next task");
      assertCapybaraIdle(disabledLastHover, `${theme} disabled Next endpoint remains inert on mascot hover`);
      assert.deepEqual(disabledLastHover.paint, disabledLast.paint, `${theme} disabled Next mascot does not apply button hover paint`);
      await neutralizePointer(page);

      await page.emulateMedia({forcedColors: "active"});
      await settle(page);
      await neutralizePointer(page);
      await revealCapybaraHeader(page);
      await clickWithKeyboard(page, previous, "Space", {theme, width: 623, target: "Select previous task forced colors", activate: false});
      assert.equal(await previous.evaluate(node => node === document.activeElement && node.matches(":focus-visible")), true, `${theme} forced-colors sample keeps native Previous focused`);
      const forced = await previous.evaluate(node => {
        const reference = document.createElement("button");
        reference.style.background = "ButtonFace";
        document.body.append(reference);
        try {
          const style = getComputedStyle(node);
          return {background: style.backgroundColor, buttonFace: getComputedStyle(reference).backgroundColor, outline: style.outlineStyle};
        } finally { reference.remove(); }
      });
      assert.equal(forced.background, forced.buttonFace, `${theme} forced colors restores the native arrow ButtonFace paint`);
      assert.notEqual(forced.outline, "none", `${theme} forced-colors focus-visible native arrow keeps an outline`);
      await page.emulateMedia({forcedColors: "none"});
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 foundation turns sub-820px Task work into one usable reader/editor column", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Khorne", "Nurgle"]) {
      await chooseTheme(page, theme);
      for (const width of widths.filter(candidate => candidate <= 820)) {
        await setOwningContainerWidth(page, width);
        await assertStackedTaskGrid(page, width, theme);
      }
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

async function measureEditorPane(page, allowsVisuallyHiddenHeading) {
  await settle(page);
  await page.waitForFunction(expected => {
    const input = document.querySelector('.monaco-editor textarea[aria-label="User JavaScript code"]');
    const editor = window.monaco?.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
    const model = editor?.getModel();
    const width = editor?.getDomNode()?.getBoundingClientRect().width;
    return model?.getValue() === expected && model?.getLanguageId() === "javascript" && width > 0
      && Math.abs(editor.getLayoutInfo().width - width) <= 1;
  }, catalog.tasks[0].starterCode, {timeout: 5_000});

  return page.evaluate(allowsVisuallyHiddenHeading => {
    const workspace = document.querySelector("[data-cattasks-workspace]");
    const content = workspace?.querySelector("[data-cattasks-workspace-content]");
    const heading = content?.querySelector("#taskSolutionHeading");
    const card = heading?.closest("section");
    const pane = card?.parentElement;
    const header = heading?.closest("header");
    if (!workspace || !content || !card || !pane || !header) throw new Error("Task editor pane is not mounted");
    const read = node => {
      const {left, right, top, bottom, width, height} = node.getBoundingClientRect();
      return {left, right, top, bottom, width, height, spill: node.scrollWidth - node.clientWidth};
    };
    const objects = {workspace, content, pane, card, header};
    const status = card.querySelector('[role="status"][aria-label="Draft autosave status"]');
    const argumentsLabel = card.querySelector('label[for="task-run-arguments"]');
    const run = card.querySelector('button[aria-label="Run Code"]');
    const testSolution = card.querySelector('button[aria-label="Test solution"]');
    const labels = [
      ["Your solution", heading],
      ["solution.js", card.querySelector('[aria-label="Editor context"] span:first-child')],
      ["JavaScript", card.querySelector('[aria-label="Editor context"] span:last-child')],
      ["Restore", card.querySelector('[aria-label="Saved solution controls"] button[title="Restore starter code"]')],
      ["Save", card.querySelector('[aria-label="Saved solution controls"] button[title="Save current code"]')],
      ["No saved draft yet", status],
      ["Ln 1, Col 1", status?.nextElementSibling],
      ["Ctrl/Cmd + Enter to run", status?.nextElementSibling?.nextElementSibling],
      ["Arguments JSON array", argumentsLabel],
      ["Run", run],
      ["Test solution", testSolution],
    ];
    const issues = [];
    const outside = (rect, bounds, checkX = true, checkY = true) => Math.max(0,
      checkX ? Math.max(bounds.left - rect.left, rect.right - bounds.right) : 0,
      checkY ? Math.max(bounds.top - rect.top, rect.bottom - bounds.bottom) : 0,
    );
    for (const [expected, node] of labels) {
      const text = node?.innerText.trim().replace(/\s+/g, " ");
      if (text !== expected) {
        issues.push(`${expected}: expected full visible text, got ${JSON.stringify(text)}`);
        continue;
      }
      // Industrial and Armor retain the same accessible heading in a semantic-only slot.
      if (node === heading && allowsVisuallyHiddenHeading) {
        const style = getComputedStyle(node);
        const box = read(node);
        if (box.width <= 1.5 && box.height <= 1.5 && style.position === "absolute"
            && style.overflow === "hidden" && (style.clip !== "auto" || style.clipPath !== "none")) continue;
      }
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let fragments = 0;
      for (let part = walker.nextNode(); part; part = walker.nextNode()) {
        if (!part.data.trim() || part.parentElement.closest('[aria-hidden="true"]')) continue;
        const range = document.createRange();
        range.setStart(part, part.data.length - part.data.trimStart().length);
        range.setEnd(part, part.data.trimEnd().length);
        const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
        fragments += rects.length;
        for (const rect of rects) {
          let clipped = outside(rect, read(node));
          for (let owner = part.parentElement; owner && owner !== workspace.parentElement; owner = owner.parentElement) {
            const style = getComputedStyle(owner);
            if (style.visibility !== "visible" || Number(style.opacity) === 0) {
              issues.push(`${expected}: hidden text`);
              break;
            }
            if (style.overflowX === "visible" && style.overflowY === "visible") continue;
            const box = owner.getBoundingClientRect();
            const left = box.left + owner.clientLeft;
            const top = box.top + owner.clientTop;
            clipped = Math.max(clipped, outside(rect, {left, top, right: left + owner.clientWidth, bottom: top + owner.clientHeight},
              style.overflowX !== "visible", style.overflowY !== "visible"));
          }
          clipped = Math.max(clipped, outside(rect, read(card)), outside(rect, read(workspace), true, false));
          if (clipped > 1) issues.push(`${expected}: text exceeds visible bounds by ${clipped.toFixed(1)}px`);
        }
      }
      if (fragments === 0) issues.push(`${expected}: no visible text fragments`);
      if (outside(read(node), read(card)) > 1) issues.push(`${expected}: label/control escapes solution card`);
    }
    const argumentsInput = card.querySelector("#task-run-arguments");
    if (!argumentsInput || read(argumentsInput).width <= 0 || outside(read(argumentsInput), read(card)) > 1) {
      issues.push("Arguments input is missing or spills outside the solution card");
    }
    if ([argumentsLabel, argumentsInput, run, testSolution].every(node => node && read(node).width > 0 && read(node).height > 0)) {
      const bodyScroll = {left: window.scrollX, top: window.scrollY, behavior: "instant"};
      const ancestorScroll = [];
      for (let owner = argumentsInput.parentElement; owner; owner = owner.parentElement) {
        ancestorScroll.push([owner, {left: owner.scrollLeft, top: owner.scrollTop, behavior: "instant"}]);
      }
      try {
        argumentsInput.scrollIntoView({block: "center", inline: "nearest", behavior: "instant"});
        const labelText = document.createRange();
        labelText.selectNodeContents(argumentsLabel);
        const labelLines = [...labelText.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
        if (!labelLines.length) issues.push("Arguments label has no rendered lines to hit-test");
        const targets = [
          ["Arguments label", argumentsLabel, labelLines],
          ["Arguments input", argumentsInput, [argumentsInput.getBoundingClientRect()]],
        ];
        for (const [name, target, rects] of targets) {
          for (const rect of rects) {
            for (const action of [run, testSolution]) {
              const actionRect = action.getBoundingClientRect();
              const overlapX = Math.min(rect.right, actionRect.right) - Math.max(rect.left, actionRect.left);
              const overlapY = Math.min(rect.bottom, actionRect.bottom) - Math.max(rect.top, actionRect.top);
              if (overlapX > 0 && overlapY > 0) {
                issues.push(`${action.getAttribute("aria-label")} overlaps ${name} by ${overlapX.toFixed(1)}×${overlapY.toFixed(1)}px`);
              }
            }
            for (const fraction of [0.2, 0.5, 0.8]) {
              const x = rect.left + rect.width * fraction;
              const y = rect.top + rect.height / 2;
              const hit = document.elementFromPoint(x, y);
              if (!target.contains(hit)) {
                const recipient = hit?.closest("button")?.getAttribute("aria-label") || hit?.tagName || "no viewport target";
                issues.push(`${name} at ${Math.round(fraction * 100)}% hit ${recipient}`);
              }
            }
          }
        }
      } finally {
        for (const [owner, position] of ancestorScroll) owner.scrollTo(position);
        window.scrollTo(bodyScroll);
      }
    } else {
      issues.push("Arguments label/input and Run/Test must have non-empty bounds for occlusion checks");
    }
    return {
      viewport: [innerWidth, innerHeight],
      documentSpill: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      boxes: Object.fromEntries(Object.entries(objects).map(([name, node]) => [name, read(node)])),
      issues: [...new Set(issues)],
    };
  }, allowsVisuallyHiddenHeading);
}

test("v146 editor pane keeps complete labels inside the real measured workspace", {timeout: 180_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const failures = [];
  try {
    const diagnostics = await prepare(page);
    await page.getByRole("heading", {name: catalog.tasks[0].title, exact: true}).waitFor({state: "visible", timeout: 5_000});
    await page.getByRole("heading", {name: "Your solution", exact: true}).waitFor({state: "visible", timeout: 5_000});
    await page.getByRole("region", {name: "Output", exact: true}).getByRole("heading").waitFor({state: "visible", timeout: 5_000});
    const sample = async (palette, viewport, imposedWidth, construction) => {
      const {viewport: actual, documentSpill, boxes, issues} = await measureEditorPane(page, ["Industrial", "Armor"].includes(construction));
      assert.deepEqual(actual, viewport, `${palette} reports the requested actual viewport`);
      const scenario = `${palette} ${actual.join("×")} workspace ${boxes.workspace.width.toFixed(1)}px, editor pane ${boxes.pane.width.toFixed(1)}px`;
      if (imposedWidth) near(boxes.workspace.width, imposedWidth, scenario, 0.5);
      else assert.ok(boxes.workspace.width > 0 && boxes.workspace.width <= viewport[0], `${scenario} is naturally sized`);
      if (imposedWidth === 834) {
        assert.ok(boxes.pane.width < boxes.workspace.width && boxes.pane.left > boxes.content.left + 1, `${scenario} exercises the smaller split editor pane`);
      }
      for (const [name, box] of Object.entries(boxes)) {
        assert.ok(box.width > 0 && box.height > 0, `${scenario} mounts visible ${name}`);
        if (box.spill > 1) issues.push(`${name} scroll overflow ${box.spill}px`);
      }
      for (const [child, parent] of [["content", "workspace"], ["pane", "content"], ["card", "pane"], ["header", "card"]]) {
        const a = boxes[child], b = boxes[parent];
        if (a.left < b.left - 1 || a.right > b.right + 1) issues.push(`${child} extends beyond ${parent}`);
      }
      if (documentSpill > 1) issues.push(`document scroll overflow ${documentSpill}px`);
      if (issues.length) failures.push(`${scenario}: ${issues.join(", ")}`);
    };

    const cases = ["Khorne", "Nurgle", "Slaanesh", "Light", "Dark"].map(theme => ({theme}));
    for (const construction of ["Gothic", "Industrial", "Armor"]) cases.push({theme: "Tzeentch", construction});
    for (const {theme, construction} of cases) {
      await page.setViewportSize({width: 1800, height: 1100});
      const selectedTheme = page.locator(`[data-cattasks-theme="${theme.toLowerCase()}"]`);
      if (!await selectedTheme.isVisible()) await chooseTheme(page, theme);
      const appearance = page.getByRole("group", {name: "Appearance", exact: true});
      const activeConstruction = construction && page.locator(`[data-v146-header][data-v146-construction="${construction.toLowerCase()}"][data-v146-mode="task"]`);
      if (construction) {
        await page.getByRole("button", {name: /Choose theme.*current:/i}).click();
        const option = appearance.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: construction, exact: true});
        await option.click();
        assert.equal(await option.getAttribute("aria-pressed"), "true");
        await page.keyboard.press("Escape");
      }
      await appearance.waitFor({state: "hidden", timeout: 5_000});
      const palette = construction ? `${theme} ${construction}` : theme;
      const sampleSelectedPalette = async (viewport, width) => {
        await selectedTheme.waitFor({state: "visible", timeout: 5_000});
        await activeConstruction?.waitFor({state: "visible", timeout: 5_000});
        assert.equal(await page.getByRole("heading", {name: "Your solution", exact: true}).count(), 1, `${palette} retains one accessible solution heading`);
        await sample(palette, viewport, width, construction);
      };
      for (const width of [320, 360, 390, 430, 622, 623, 700, 820, 834]) {
        await setOwningContainerWidth(page, width);
        await sampleSelectedPalette([1800, 1100], width);
      }

      await page.locator("[data-v146-test-split-owner]").evaluate(owner => {
        for (const property of ["inline-size", "max-inline-size", "min-inline-size", "margin-inline"]) owner.style.removeProperty(property);
        owner.removeAttribute("data-v146-test-split-owner");
      });
      await page.setViewportSize({width: 320, height: 1100});
      await sampleSelectedPalette([320, 1100]);
    }
    assertDiagnostics(diagnostics);
    assert.equal(failures.length, 0, `Editor pane reflow failures:\n${failures.join("\n")}`);
  } finally { await context.close(); await browser.close(); }
});

test("v146 foundation fits measured titles before shortening and preserves pathological-title metadata", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Khorne", "Nurgle"]) {
      await chooseTheme(page, theme);
      await setOwningContainerWidth(page, 834);
      const previous = page.getByRole("button", {name: "Select previous task", exact: true});
      while (!(await previous.isDisabled())) await previous.click();
      await page.getByRole("heading", {name: "Short", exact: true}).waitFor({state: "visible"});
      const shortFrame = await geometry(page);
      const next = page.getByRole("button", {name: "Select next task", exact: true});
      for (let step = 0; step < 3; step += 1) await next.click();
      const metricTitle = page.getByRole("heading", {name: metricFitTitle, exact: true});
      await metricTitle.waitFor({state: "visible"});
      const metric = await metricTitle.evaluate(node => {
        const box = node.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(node);
        return {
          text: node.textContent,
          nativeTitle: node.getAttribute("title"),
          fontSize: Number.parseFloat(getComputedStyle(node).fontSize),
          lineClamp: getComputedStyle(node).webkitLineClamp,
          titleTruncated: node.getAttribute("data-title-truncated"),
          clientHeight: node.clientHeight,
          scrollHeight: node.scrollHeight,
          box: {top: box.top, bottom: box.bottom, left: box.left, right: box.right},
          lines: [...range.getClientRects()].map(rect => ({top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right})),
        };
      });
      const metricLines = metric.lines.filter((line, index, lines) => lines.findIndex(candidate => Math.abs(candidate.top - line.top) <= 1 && Math.abs(candidate.bottom - line.bottom) <= 1) === index);
      assert.equal(metric.text, metricFitTitle, `${theme} retains the unabridged metric-fitting title text`);
      assert.equal(metric.nativeTitle, metricFitTitle, `${theme} exposes the unabridged metric-fitting title natively`);
      assert.ok(metric.fontSize >= 18, `${theme} metric-fitting title remains legible at ${metric.fontSize}px`);
      assert.ok(metric.lineClamp === "" || metric.lineClamp === "none", `${theme} metric-fitting title has no active line-clamp fallback (${JSON.stringify(metric.lineClamp)})`);
      assert.notEqual(metric.titleTruncated, "true", `${theme} metric-fitting title is not marked as truncated`);
      assert.ok(metric.scrollHeight <= metric.clientHeight + 1, `${theme} metric-fitting title is not clipped by a fixed line clamp`);
      assert.ok(metricLines.length >= 1 && metricLines.length <= 2, `${theme} metric-fitting title renders one or two actual lines, not ${metricLines.length}`);
      assert.ok(metricLines.every(line => line.top >= metric.box.top - 1 && line.bottom <= metric.box.bottom + 1 && line.left >= metric.box.left - 1 && line.right <= metric.box.right + 1), `${theme} every rendered metric-fitting title line stays inside its reserved rectangle`);
      const metricFrame = await geometry(page);
      near(metricFrame.header.bottom, shortFrame.header.bottom, `${theme} metric-fitting title preserves the short-title header boundary`, 1);
      near(metricFrame.content.top, shortFrame.content.top, `${theme} metric-fitting title preserves the short-title content start`, 1);
      await next.click();
      const pathologicalTitle = page.getByRole("heading", {name: /deliberately long fixture/i});
      await pathologicalTitle.waitFor({state: "visible"});
      assert.equal(await pathologicalTitle.getAttribute("title"), catalog.tasks.at(-1).title, `${theme} pathological title retains its native unabridged title`);
      const [pathologicalBox, previousBox, nextBox] = await Promise.all([pathologicalTitle.boundingBox(), page.getByRole("button", {name: "Select previous task", exact: true}).boundingBox(), next.boundingBox()]);
      assert.ok(pathologicalBox && previousBox && nextBox && !intersects(pathologicalBox, previousBox) && !intersects(pathologicalBox, nextBox), `${theme} pathological title keeps both header controls clear`);
      const pathologicalFrame = await geometry(page);
      near(pathologicalFrame.header.bottom, metricFrame.header.bottom, `${theme} pathological title remains in the fixed header slot`, 1);
      near(pathologicalFrame.header.bottom, shortFrame.header.bottom, `${theme} pathological title preserves the short-title header boundary`, 1);
      near(pathologicalFrame.content.top, shortFrame.content.top, `${theme} pathological title preserves the short-title content start`, 1);
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 foundation restores the real catalogue opener before a second keyboard reopen", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1200, height: 920}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Khorne", "Light"]) {
      await chooseTheme(page, theme);
      const opener = page.getByRole("button", {name: "All tasks", exact: true});
      await opener.focus();
      await waitForFocus(page, opener, `${theme} starts from the real All tasks opener`);
      await page.keyboard.press("Enter");
      const firstSearch = page.getByRole("searchbox", {name: "Search tasks", exact: true});
      await firstSearch.waitFor({state: "visible"});
      await waitForFocus(page, firstSearch, `${theme} first keyboard catalogue open focuses its searchbox`);
      await firstSearch.fill("short");
      const firstNotStarted = page.getByRole("radio", {name: "Not started", exact: true});
      await firstNotStarted.check();
      const back = page.getByRole("button", {name: "Back to task", exact: true});
      await back.focus();
      await waitForFocus(page, back, `${theme} Back to task is the real keyboard return control`);
      await page.keyboard.press("Enter");
      const restoredOpener = page.getByRole("button", {name: "All tasks", exact: true});
      await restoredOpener.waitFor({state: "visible"});
      await waitForFocus(page, restoredOpener, `${theme} Back to task restores focus to its All tasks opener`);
      await page.keyboard.press("Enter");
      const secondSearch = page.getByRole("searchbox", {name: "Search tasks", exact: true});
      await secondSearch.waitFor({state: "visible"});
      await waitForFocus(page, secondSearch, `${theme} second keyboard catalogue open focuses its current searchbox`);
      assert.equal(await secondSearch.inputValue(), "short", `${theme} second catalogue owner retains the first query`);
      assert.equal(await page.getByRole("radio", {name: "Not started", exact: true}).isChecked(), true, `${theme} second catalogue owner retains the selected filter`);
      const secondBack = page.getByRole("button", {name: "Back to task", exact: true});
      await secondBack.focus();
      await page.keyboard.press("Enter");
      await restoredOpener.waitFor({state: "visible"});
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

async function verifyLiveControls(t, {width, compact}) {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await chooseTheme(page, "Khorne");
    const measuredWidth = await setOwningContainerWidth(page, width);
    const viewport = page.viewportSize();
    t.diagnostic(`Measured ${measuredWidth}px workspace in a ${viewport.width}×${viewport.height} viewport`);
    const previous = page.getByRole("button", {name: "Select previous task", exact: true});
    const next = page.getByRole("button", {name: "Select next task", exact: true});
    const themeToggle = page.getByRole("button", {name: /Choose theme.*current:/i});
    assert.equal(await previous.isDisabled(), true, "first task disables previous instead of wrapping");
    assert.equal(await next.isDisabled(), false, "first task exposes its real last header navigation control");
    await next.focus();
    assert.equal(await next.evaluate(node => node === document.activeElement), true, "keyboard order starts from the actual enabled Next header control");
    await page.keyboard.press("Tab");
    assert.equal(await themeToggle.evaluate(node => node === document.activeElement), true, "one real Tab from header Next reaches the labelled ThemeToggle before the workspace");
    assert.equal(await themeToggle.evaluate(node => node.matches(":focus-visible")), true, "ThemeToggle receives visible focus through the natural header Tab order");
    assert.equal(await page.getByRole("heading", {name: "Short", exact: true}).count(), 1, "first boundary keeps the selected task visible");
    for (const title of ["Съешь ещё этих мягких французских булок", "A two line fixture title preserves the common content start", metricFitTitle, "A deliberately long fixture title that must not move the shared workspace content start or cover its live controls"]) {
      await clickWithKeyboard(page, next, "Enter", {theme: "Khorne", width, target: "Select next task"});
      const heading = page.getByRole("heading", {name: title, exact: true});
      await heading.waitFor();
      const [titleBox, previousBox, nextBox] = await Promise.all([heading.boundingBox(), previous.boundingBox(), next.boundingBox()]);
      assert.ok(titleBox && previousBox && nextBox && !intersects(titleBox, previousBox) && !intersects(titleBox, nextBox), `title ${JSON.stringify(title)} does not cover live arrows`);
    }
    assert.equal(await next.isDisabled(), true, "last task disables next instead of wrapping");
    assert.equal(await page.getByRole("heading", {name: /deliberately long fixture/i}).count(), 1, "disabled last boundary keeps current task");
    const editor = page.locator(".monaco-editor").first();
    const stateBefore = await page.evaluate(() => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.hasTextFocus()) ?? window.monaco.editor.getEditors()[0];
      const model = editor?.getModel();
      return {
        models: window.monaco.editor.getModels().map(candidate => candidate.uri.toString()),
        model: model?.uri.toString(),
        value: model?.getValue(),
        selection: editor?.getSelection()?.toString(),
      };
    });
    await editor.click({position: {x: 20, y: 20}});
    const retainedDraft = "// inert draft retained";
    await page.keyboard.type(retainedDraft);
    await page.keyboard.press("Shift+ArrowLeft");
    const edited = await page.evaluate(() => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.hasTextFocus()) ?? window.monaco.editor.getEditors()[0];
      const model = editor?.getModel();
      return {value: model?.getValue(), selection: editor?.getSelection()?.toString()};
    });
    assert.notEqual(edited.value, stateBefore.value, "typing changes the active Monaco draft before the view transition");
    assert.ok(edited.value?.includes(retainedDraft), "the active Monaco draft contains the inserted inert content before the view transition");
    const typed = edited.value;
    const editedSelection = edited.selection;
    assert.ok(editedSelection, "the edited draft has a representable Monaco selection before the view transition");
    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    await clickWithKeyboard(page, allTasks, "Enter", {theme: "Khorne", width, target: "All tasks"});
    const search = page.getByRole("searchbox", {name: "Search tasks"});
    const allStatuses = page.getByRole("radio", {name: "All statuses", exact: true});
    const notStarted = page.getByRole("radio", {name: "Not started", exact: true});
    const filters = page.getByRole("button", {name: "Filters", exact: true});
    const revealStatusFilter = async ({firstOpen = false} = {}) => {
      if (compact) {
        await filters.waitFor({state: "visible"});
        const expanded = await filters.getAttribute("aria-expanded");
        if (firstOpen) assert.equal(expanded, "false", "the compact Filters disclosure starts collapsed");
        if (expanded === "false") await filters.click();
        assert.equal(await filters.getAttribute("aria-expanded"), "true", "the visible compact Filters disclosure is expanded before using Status");
      } else {
        assert.equal(await filters.isVisible(), false, "the wide catalogue shows Status without a Filters disclosure");
      }
      await notStarted.waitFor({state: "visible"});
    };
    await revealStatusFilter({firstOpen: true});
    const taskList = page.locator("section[aria-labelledby='taskListTitle']");
    const shortRow = taskList.getByRole("heading", {name: "Short", exact: true});
    const longRow = taskList.getByRole("heading", {name: /deliberately long fixture/i});
    const cyrillicRow = taskList.getByRole("heading", {name: "Съешь ещё этих мягких французских булок", exact: true});
    await allStatuses.check();
    await longRow.waitFor({state: "visible"});
    await notStarted.check();
    // With no query, the status filter removes the edited row and keeps untouched rows.
    await longRow.waitFor({state: "detached"});
    await shortRow.waitFor({state: "visible"});
    await cyrillicRow.waitFor({state: "visible"});
    await search.fill("short");
    await cyrillicRow.waitFor({state: "detached"});
    await shortRow.waitFor({state: "visible"});
    assert.equal(await shortRow.count(), 1, "the real search/filter pair reaches exactly the untouched Short task");
    assert.equal(await longRow.count(), 0, "the combined filters exclude the edited long task");
    await clickWithKeyboard(page, page.getByRole("button", {name: "Back to task", exact: true}), "Space", {theme: "Khorne", width, target: "Back to task"});
    await chooseTheme(page, "Nurgle");
    const stateAfter = await page.evaluate(() => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.hasTextFocus()) ?? window.monaco.editor.getEditors()[0];
      const model = editor?.getModel();
      return {
        models: window.monaco.editor.getModels().map(candidate => candidate.uri.toString()),
        model: model?.uri.toString(),
        value: model?.getValue(),
        selection: editor?.getSelection()?.toString(),
      };
    });
    assert.deepEqual(stateAfter.models, stateBefore.models, "theme/view changes do not remount Monaco models");
    assert.equal(stateAfter.model, stateBefore.model, "theme/view changes retain the active Monaco model");
    assert.equal(stateAfter.value, typed, "theme/view changes retain the draft");
    assert.equal(stateAfter.selection, editedSelection, "theme/view changes retain the edited Monaco selection");
    assert.equal(await page.getByRole("heading", {name: /deliberately long fixture/i}).count(), 1, "the selected task survives the view/theme transition");
    await clickWithKeyboard(page, page.getByRole("button", {name: "All tasks", exact: true}), "Enter", {theme: "Nurgle", width, target: "All tasks"});
    assert.equal(await search.inputValue(), "short", "the public Search tasks control retains its query after re-opening");
    await revealStatusFilter();
    assert.equal(await notStarted.isChecked(), true, "the public status filter retains its selection after re-opening");
    await cyrillicRow.waitFor({state: "detached"});
    await shortRow.waitFor({state: "visible"});
    assert.equal(await shortRow.count(), 1, "the retained search/filter pair still reaches exactly the untouched Short task");
    assert.equal(await longRow.count(), 0, "the retained search and filter exclude the edited long task");
    const decoration = await page.evaluate(() => [...document.querySelectorAll("[data-cattasks-decoration]")].filter(node => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return box.width > 0 && box.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    }).map(node => ({pointerEvents: getComputedStyle(node).pointerEvents})));
    assert.ok(decoration.length > 0, "the pointer-safety assertion observes at least one visible decorative layer");
    assert.ok(decoration.every(layer => layer.pointerEvents === "none"), "visible decorative layers cannot capture pointers");

    await search.fill("");
    // Clearing the query restores another untouched row while the retained status still excludes the edit.
    await cyrillicRow.waitFor({state: "visible"});
    await shortRow.waitFor({state: "visible"});
    await longRow.waitFor({state: "detached"});
    await allStatuses.check();
    await longRow.waitFor({state: "visible"});
    await shortRow.waitFor({state: "visible"});
    await assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
}

for (const layout of [{width: 834, compact: true}, {width: 1280, compact: false}]) {
  test(`v146 foundation keeps live controls, title cases, boundaries and editor state independent of decoration (${layout.width}px workspace)`, {timeout: 90_000}, t => verifyLiveControls(t, layout));
}

test("v146 foundation presents the genuine unavailable-catalogue fallback for an invalid public response", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page, {payload: invalidCatalog, waitForEditor: false});
    await chooseTheme(page, "Khorne");
    await page.waitForFunction(() => {
      const root = document.querySelector("[data-cattasks-theme='khorne'][data-cattasks-page='task']");
      const workspace = root?.querySelector("[data-cattasks-workspace-content]")?.getBoundingClientRect();
      const bounds = root?.getBoundingClientRect();
      // The unavailable shell may omit one or both fitting ambient bays.
      if (!workspace || workspace.left - bounds.left < 72 || bounds.right - workspace.right < 72) return true;
      const canvas = root.querySelector("[data-cattasks-ambient][data-ambient-theme='khorne'] canvas");
      return canvas && getComputedStyle(canvas).visibility === "visible";
    }, undefined, {timeout: 10_000});
    await setOwningContainerWidth(page, 834);
    await page.getByRole("heading", {name: "Tasks unavailable.", exact: true}).waitFor();
    await assertFrame(page, 834, "Khorne unavailable catalogue");
    await clickWithKeyboard(page, page.getByRole("button", {name: "All tasks", exact: true}), "Enter", {theme: "Khorne", width: 834, target: "All tasks"});
    await page.getByRole("alert").getByText("Tasks could not be loaded.", {exact: true}).waitFor();
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

const readerFactsTask = {
  id: "reader-facts",
  title: "Reader facts fixture",
  description: "An inert reader fixture with one finite JSON example.",
  entryPoint: "collect",
  starterCode: "function collect(values, options) { return values; }",
  solution: "function collect(values, options) { return values; }",
  hints: ["Inspect the array first.", "Keep the result finite."],
  tests: [{args: [[2, 7, 11, 15], {label: "a deliberately long finite JSON value that must wrap without disappearing", flags: [true, false, null]}], expected: [0, 1]}],
};

test("v146 reader projects finite task facts, counted hints, and a long first example without inventing metadata", {timeout: 90_000}, async () => {
  const publishedTwoSum = publishedCatalog.tasks.find(task => task.id === "ct-js-07");
  assert.ok(publishedTwoSum, "the checked-in public catalogue contains the published Two Sum task");
  const readerFixture = {version: 1, tasks: [...publishedCatalog.tasks, readerFactsTask]};
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page, {payload: readerFixture});
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
    await search.fill("Two Sum");
    await page.getByRole("button", {name: "Open Two Sum", exact: true}).click();
    await page.getByRole("heading", {name: "Two Sum", exact: true}).waitFor({state: "visible"});
    const metadataValue = label => page.locator("dt", {hasText: label}).filter({hasText: label}).locator("xpath=following-sibling::dd");
    assert.equal(await metadataValue("Difficulty").getByText("Easy", {exact: true}).count(), 1, "published Two Sum keeps its real Easy difficulty");
    assert.equal(await metadataValue("Topic").getByText("Arrays", {exact: true}).count(), 1, "published Two Sum keeps the matching Arrays catalogue projection");
    const twoSumExample = page.getByRole("region", {name: "Examples", exact: true});
    await twoSumExample.waitFor({state: "visible"});
    const twoSumCards = twoSumExample.locator("dl");
    assert.equal(await twoSumCards.count(), 2, "published Two Sum renders both separately declared example cards");
    assert.equal(await twoSumExample.getByText(/twoSum\(\[2,\s*7,\s*11,\s*15\],\s*9\)/).count(), 1, "published Two Sum formats its first real finite JSON input");
    assert.equal(await twoSumCards.nth(0).getByText("Output", {exact: true}).count(), 1, "published Two Sum labels its first expected value as Output inside its first example card");
    assert.equal(await twoSumCards.nth(0).getByText(/^\[0,\s*1\]$/, {exact: true}).count(), 1, "published Two Sum retains its real [0,1] first expected value");
    assert.equal(await twoSumCards.nth(1).getByText(/twoSum\(\[1,\s*2\],\s*9\)/).count(), 1, "published Two Sum formats its second declared finite JSON input");
    assert.equal(await twoSumCards.nth(1).getByText("Output", {exact: true}).count(), 1, "published Two Sum labels its second expected value as Output inside its second example card");
    assert.equal(await twoSumCards.nth(1).getByText(/^\[\]$/, {exact: true}).count(), 1, "published Two Sum retains its real empty-array second expected value");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await search.fill("Reader facts fixture");
    await page.getByRole("button", {name: "Open Reader facts fixture", exact: true}).click();
    await page.getByRole("heading", {name: "Reader facts fixture", exact: true}).waitFor({state: "visible"});
    const genericHint = page.getByRole("button", {name: "Hints (2): Task guidance", exact: true});
    await genericHint.waitFor({state: "visible"});
    assert.equal(await genericHint.getAttribute("aria-label"), "Hints (2): Task guidance", "generic reader names the real two-hint count before activation");
    assert.equal(await metadataValue("Topic").getByText("Uncategorized", {exact: true}).count(), 1, "reader keeps the explicit Uncategorized projection for a fixture without a taxonomy row");
    assert.equal(await metadataValue("Difficulty").count(), 0, "reader does not fabricate a Difficulty value when the selected task has none");
    const longExample = page.getByRole("region", {name: "Examples", exact: true});
    assert.equal(await longExample.count(), 1, "reader exposes the real first finite case under Examples");
    assert.equal(await longExample.getByText(/collect\(\[2,\s*7,\s*11,\s*15\],/).count(), 1, "reader formats the real entry point and first finite JSON arguments");
    assert.equal(await longExample.getByText("Output", {exact: true}).count(), 1, "reader labels the first expected value as Output inside Examples");
    assert.equal(await longExample.getByText(/^\[0,\s*1\]$/, {exact: true}).count(), 1, "reader renders the real expected finite JSON value without a sample substitute");
    await genericHint.click();
    assert.equal(await genericHint.getAttribute("aria-pressed"), "true", "generic reader exposes its active state separately from the exact counted name");

    await chooseTheme(page, "Tzeentch");
    const nativeHint = page.getByRole("tab", {name: "Hints (2)", exact: true});
    await nativeHint.click();
    assert.equal(await nativeHint.getAttribute("aria-selected"), "true", "Warhammer reader keeps the native selected tab semantics with the counted name");
    await page.getByRole("tab", {name: "Task", exact: true}).click();
    await longExample.waitFor({state: "visible"});
    await settle(page);

    for (const width of [320, 430, 622, 623, 834, 1440]) {
      await page.setViewportSize({width, height: 1000});
      const measures = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        reader: document.querySelector("[data-cattasks-workspace-content]")?.firstElementChild?.getBoundingClientRect().width ?? 0,
        examples: [...document.querySelectorAll("h1,h2,h3,h4,p,pre,code")].some(node => node.textContent?.includes("deliberately long finite JSON value")),
      }));
      assert.equal(measures.overflow, 0, `Tzeentch ${width}px wraps the long finite example without page overflow`);
      assert.ok(measures.reader > 0 && measures.examples, `Tzeentch ${width}px retains a measurable reader and complete long example text`);
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

for (const theme of ["Light", "Khorne"]) {
  test(`${theme} task reader exposes exact English names and preserves keyboard and accessibility states`, {timeout: 60_000}, async () => {
    const viewport = {width: 430, height: 900};
    const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
    try {
      const context = await browser.newContext({viewport, reducedMotion: "reduce", serviceWorkers: "block"});
      try {
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        const diagnostics = await prepare(page, {payload: {version: 1, tasks: [readerFactsTask]}});
        const tabbed = theme === "Khorne";
        if (tabbed) {
          await chooseTheme(page, theme);
          await page.reload({waitUntil: "domcontentloaded"});
        }
        await page.locator(`[data-cattasks-theme='${theme.toLowerCase()}']`).waitFor();
        await page.getByRole("heading", {name: readerFactsTask.title, exact: true, level: 1}).waitFor();
        await page.getByText(readerFactsTask.description, {exact: true}).waitFor();
        assert.equal(await page.locator("html").getAttribute("lang"), "en", "the task document declares English");

        async function snapshot() {
          const {nodes} = await cdp.send("Accessibility.getFullAXTree");
          return nodes.filter(node => !node.ignored);
        }
        function find(nodes, role, name) {
          return nodes.filter(node => node.role?.value === role && node.name?.value === name);
        }
        function axNode(nodes, role, name) {
          const matches = find(nodes, role, name);
          const names = nodes.filter(node => node.role?.value === role).map(node => node.name?.value);
          assert.equal(matches.length, 1, `${theme} AX exposes one ${role} named "${name}"; observed ${JSON.stringify(names)}`);
          return matches[0];
        }
        function axState(node, state, value) {
          assert.equal(String(node.properties?.find(property => property.name === state)?.value?.value), value, `${theme} AX ${node.name.value} exposes ${state}=${value}`);
        }
        async function keyFocus(locator, message) {
          await waitForFocus(page, locator, message);
          assert.equal(await locator.evaluate(node => node.matches(":focus-visible")), true, message + " with visible keyboard focus");
        }
        const initialTree = await snapshot();
        const switcherRole = tabbed ? "tablist" : "group";
        const switcherName = tabbed ? "Task panel" : "Task panel controls";
        const controlRole = tabbed ? "tab" : "button";
        const state = tabbed ? "selected" : "pressed";
        const hintName = tabbed ? "Hints (2)" : "Hints (2): Task guidance";
        axNode(initialTree, "StaticText", readerFactsTask.description);
        axNode(initialTree, switcherRole, switcherName);
        axState(axNode(initialTree, controlRole, "Task"), state, "true");
        axState(axNode(initialTree, controlRole, hintName), state, "false");
        axState(axNode(initialTree, "button", "Hide task"), "expanded", "true");
        assert.equal(find(initialTree, "button", "Show task").length, 0);

        const description = page.locator("pre").filter({hasText: readerFactsTask.description});
        await waitForFocus(page, description, "initial load focuses the opening task description");
        assert.equal(await description.getAttribute("aria-label"), "Task description", "the reached opening description has its exact English name");
        const switcher = page.getByRole(switcherRole, {name: switcherName, exact: true});
        const task = switcher.getByRole(controlRole, {name: "Task", exact: true});
        const hints = switcher.getByRole(controlRole, {name: hintName, exact: true});
        const solution = switcher.getByRole(controlRole, {name: "My solution", exact: true});
        const hide = page.getByRole("button", {name: "Hide task", exact: true});
        const show = page.getByRole("button", {name: "Show task", exact: true});
        const readerId = await hide.getAttribute("aria-controls");
        assert.ok(readerId, "Hide task identifies its controlled reader");
        const reader = page.locator(`[id="${readerId}"]`);
        assert.equal(await reader.count(), 1, "Hide task controls one existing reader");
        assert.equal(await reader.isVisible(), true, "the controlled reader begins visible");

        await clickWithKeyboard(page, task, "Enter", {theme, width: viewport.width, target: "Task", activate: false});
        if (tabbed) {
          for (const [key, target, title] of [["End", solution, "My solution"], ["Home", task, "Task"], ["ArrowRight", hints, hintName], ["ArrowLeft", task, "Task"], ["ArrowRight", hints, hintName]]) {
            await page.keyboard.press(key);
            await keyFocus(target, `${key} reaches ${title}`);
            assert.equal(await target.getAttribute("aria-selected"), "true", `${key} selects ${title}`);
          }
          const hintPanelId = await hints.getAttribute("aria-controls");
          assert.ok(hintPanelId, "Hints tab links to its content panel");
          const hintPanel = page.getByRole("tabpanel", {name: hintName, exact: true});
          assert.equal(await hintPanel.getAttribute("id"), hintPanelId, "the selected Hints tab exposes its named tabpanel");
        } else {
          await page.keyboard.press("Tab");
          await keyFocus(hints, "Tab moves from Task to Hints");
          await page.keyboard.press("Shift+Tab");
          await keyFocus(task, "Shift+Tab returns from Hints to Task");
          await page.keyboard.press("Tab");
          await page.keyboard.press("Enter");
          await keyFocus(hints, "Enter activates Hints and retains focus");
        }

        const reveal = page.getByRole("button", {name: /Reveal next hint/i});
        const progress = page.getByRole("status", {name: "Hint progress", exact: true});
        await progress.waitFor();
        assert.match(await progress.innerText(), /0\s*(?:\/|of)\s*2/i, "the status starts at zero of two hints");
        await clickWithKeyboard(page, reveal, "Space", {theme, width: viewport.width, target: "Reveal next hint"});
        const firstHint = page.getByText(readerFactsTask.hints[0], {exact: true});
        await firstHint.waitFor();
        assert.match(await progress.innerText(), /1\s*(?:\/|of)\s*2/i, "a keyboard reveal advances the status to one of two");
        const hintsTree = await snapshot();
        axState(axNode(hintsTree, controlRole, "Task"), state, "false");
        axState(axNode(hintsTree, controlRole, hintName), state, "true");
        axNode(hintsTree, "status", "Hint progress");
        axNode(hintsTree, "StaticText", readerFactsTask.hints[0]);
        assert.equal(find(hintsTree, "StaticText", readerFactsTask.hints[1]).length, 0, "the next hint stays unexposed");

        await clickWithKeyboard(page, hide, "Enter", {theme, width: viewport.width, target: "Hide task"});
        await keyFocus(show, "collapse gives focus to Show task");
        assert.equal(await show.getAttribute("aria-controls"), readerId, "Show task preserves the controlled reader identity");
        assert.equal(await reader.isVisible(), false, "the controlled reader is hidden");
        const collapsedTree = await snapshot();
        axState(axNode(collapsedTree, "button", "Show task"), "expanded", "false");
        assert.equal(find(collapsedTree, "button", "Hide task").length, 0);
        assert.equal(find(collapsedTree, controlRole, hintName).length, 0);
        assert.equal(find(collapsedTree, "StaticText", readerFactsTask.hints[0]).length, 0);
        await page.keyboard.press("Space");
        await keyFocus(hide, "reopening returns focus to Hide task");
        await firstHint.waitFor();
        const restoredTree = await snapshot();
        axState(axNode(restoredTree, "button", "Hide task"), "expanded", "true");
        axState(axNode(restoredTree, controlRole, hintName), state, "true");
        axNode(restoredTree, "StaticText", readerFactsTask.hints[0]);
        assert.match(await progress.innerText(), /1\s*(?:\/|of)\s*2/i, "reopening preserves the revealed hint and progress");

        // Verify the one catalogue read per navigation, with no other expected diagnostics.
        const expectedReads = tabbed ? 2 : 1;
        assert.deepEqual(diagnostics.catalogRequests, Array(expectedReads).fill(`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`));
        assert.deepEqual(diagnostics.console, []);
        assert.deepEqual(diagnostics.page, []);
        assert.deepEqual(diagnostics.failed, []);
        assert.deepEqual(diagnostics.responses, []);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
}

test("Tzeentch Industrial integrates Appearance into each live header rail without narrowing navigation", {timeout: 180_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await chooseTheme(page, "Tzeentch");
    const appearance = page.getByRole("button", {name: /Choose theme.*current: Tzeentch/i});
    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    const previous = page.getByRole("button", {name: "Select previous task", exact: true});
    const next = page.getByRole("button", {name: "Select next task", exact: true});

    for (const width of [320, 360, 430, 622, 700, 834, 1600]) {
      await page.setViewportSize({width, height: 1100});
      // Wait for the workspace resize measurement to reach the painted width.
      await page.waitForFunction(() => {
        const workspace = document.querySelector("[data-cattasks-workspace]");
        const measured = workspace?.getAttribute("data-cattasks-workspace");
        return measured !== null && measured !== undefined
          && Math.abs(Number(measured) - Math.floor(workspace.getBoundingClientRect().width)) <= 1;
      });
      await settle(page);
      const taskFrame = await assertViewportFrame(page, width, `Tzeentch Industrial Task`);
      const taskHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='task']");
      await taskHeader.waitFor({state: "visible"});
      const taskAppearance = await appearance.boundingBox();
      const previousBox = await previous.boundingBox();
      const nextBox = await next.boundingBox();
      assert.ok(taskAppearance && taskAppearance.width >= 44 && taskAppearance.height >= 44, `Tzeentch Industrial Task ${width}px keeps Appearance as a 44px target`);
      assert.ok(await taskHeader.evaluate((header, button) => header.contains(button), await appearance.elementHandle()), `Tzeentch Industrial Task ${width}px places Appearance in the live header rail`);
      assert.equal(await taskHeader.locator("[data-v146-appearance] button").count(), 1, `Tzeentch Industrial Task ${width}px exposes one integrated Appearance button`);
      const minimumArrowHeight = width <= 430 ? 104 : width >= 834 ? 100 : 44;
      assert.ok(previousBox && previousBox.width >= 64 && previousBox.height >= minimumArrowHeight, `Tzeentch Industrial Task ${width}px retains Previous hit geometry`);
      assert.ok(nextBox && nextBox.width >= 64 && nextBox.height >= minimumArrowHeight, `Tzeentch Industrial Task ${width}px retains Next hit geometry`);
      assert.equal(taskFrame.overflow, 0, `Tzeentch Industrial Task ${width}px has no horizontal overflow`);

      await clickWithKeyboard(page, appearance, "Enter", {theme: "Tzeentch Industrial", width, target: "Appearance"});
      const chooser = page.getByRole("group", {name: "Appearance", exact: true});
      await chooser.waitFor({state: "visible"});
      await page.keyboard.press("Escape");
      await chooser.waitFor({state: "hidden"});
      await waitForFocus(page, appearance, `Tzeentch Industrial Task ${width}px Escape restores Appearance focus`);

      await allTasks.click();
      await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
      const catalogueFrame = await assertViewportFrame(page, width, `Tzeentch Industrial All tasks`);
      const catalogueHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='catalogue']");
      const back = page.getByRole("button", {name: "Back to task", exact: true});
      const catalogueAppearance = await appearance.boundingBox();
      const backBox = await back.boundingBox();
      assert.ok(catalogueAppearance && catalogueAppearance.width >= 44 && catalogueAppearance.height >= 44, `Tzeentch Industrial All tasks ${width}px keeps Appearance as a 44px target`);
      assert.ok(await catalogueHeader.evaluate((header, button) => header.contains(button), await appearance.elementHandle()), `Tzeentch Industrial All tasks ${width}px places Appearance beside Back in the live header rail`);
      assert.equal(await catalogueHeader.locator("[data-v146-appearance] button").count(), 1, `Tzeentch Industrial All tasks ${width}px exposes one integrated Appearance button`);
      assert.ok(backBox && backBox.width >= 44 && backBox.height >= 44, `Tzeentch Industrial All tasks ${width}px retains Back target geometry`);
      assert.ok(catalogueAppearance && backBox && (catalogueAppearance.x >= backBox.x + backBox.width || backBox.x >= catalogueAppearance.x + catalogueAppearance.width), `Tzeentch Industrial All tasks ${width}px keeps Appearance adjacent to, not overlapping, Back`);
      assert.equal(catalogueFrame.overflow, 0, `Tzeentch Industrial All tasks ${width}px has no horizontal overflow`);

      await appearance.hover();
      assert.equal(await appearance.evaluate(node => node.matches(":hover")), true, `Tzeentch Industrial All tasks ${width}px gives the whole Appearance target pointer hover`);
      await back.click();
      await page.getByRole("heading", {name: "Short", exact: true}).waitFor();
    }

    await chooseTheme(page, "Nurgle");
    const nurgleAppearance = page.getByRole("button", {name: /Choose theme.*current: Nurgle/i});
    assert.equal(await page.getByRole("button", {name: /Choose theme.*current:/i}).count(), 1, "Nurgle fallback keeps one live Appearance control");
    await waitForFocus(page, nurgleAppearance, "Nurgle fallback restores focus to its Appearance control");

    await chooseTheme(page, "Tzeentch");
    const restoredAppearance = page.getByRole("button", {name: /Choose theme.*current: Tzeentch/i});
    const restoredHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='task']");
    await restoredHeader.waitFor({state: "visible"});
    assert.equal(await page.getByRole("button", {name: /Choose theme.*current:/i}).count(), 1, "Tzeentch return mounts one live Appearance control");
    assert.equal(await restoredHeader.locator("[data-v146-appearance] button").count(), 1, "Tzeentch return mounts Appearance in its live header rail");
    await waitForFocus(page, restoredAppearance, "Nurgle to Tzeentch restores focus to the newly mounted header Appearance control");

    await clickWithKeyboard(page, appearance, "Enter", {theme: "Tzeentch Industrial", width: 1600, target: "Appearance construction choices"});
    const chooser = page.getByRole("group", {name: "Appearance", exact: true});
    const constructionChoices = chooser.getByRole("group", {name: "Header construction", exact: true});
    await waitForFocus(page, chooser.getByRole("button", {name: "Light", exact: true}), "Tzeentch Appearance opening focuses its native first theme choice");
    for (const nextConstruction of ["Gothic", "Industrial", "Armor"]) {
      const choice = chooser.getByRole("button", {name: nextConstruction, exact: true});
      await choice.focus();
      await waitForFocus(page, choice, `Tzeentch moves keyboard focus to ${nextConstruction} before activation`);
      await page.keyboard.press("Enter");
      const header = page.locator(`[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='${nextConstruction.toLowerCase()}'][data-v146-mode='task']`);
      await header.waitFor({state: "visible"});
      await chooser.waitFor({state: "visible"});
      await waitForFocus(page, constructionChoices.getByRole("button", {name: nextConstruction, exact: true}), `Tzeentch retains focus on ${nextConstruction} after activation`);
      assert.equal(await page.getByRole("button", {name: /Choose theme.*current:/i}).count(), 1, `Tzeentch ${nextConstruction} Task keeps one accessible Appearance control after rehosting`);
      assert.equal(await header.getByRole("button", {name: /Choose theme.*current:/i}).count(), nextConstruction === "Industrial" ? 1 : 0, `Tzeentch ${nextConstruction} Task uses the documented ${nextConstruction === "Industrial" ? "integrated" : "standalone"} Appearance placement`);
      assert.equal(await constructionChoices.getByRole("button", {name: nextConstruction, exact: true}).getAttribute("aria-pressed"), "true", `Tzeentch ${nextConstruction} exposes its live selected construction`);
    }
    const armorHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='armor'][data-v146-mode='task']");
    await allTasks.click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
    await chooser.waitFor({state: "hidden"});
    const armorCatalogueHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='armor'][data-v146-mode='catalogue']");
    await armorCatalogueHeader.waitFor({state: "visible"});
    assert.equal(await page.getByRole("button", {name: /Choose theme.*current:/i}).count(), 1, "Tzeentch Armor All tasks retains one accessible standalone Appearance control after construction rehosting");
    assert.equal(await armorCatalogueHeader.getByRole("button", {name: /Choose theme.*current:/i}).count(), 0, "Tzeentch Armor All tasks retains its standalone Appearance placement after construction rehosting");
    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    await armorHeader.waitFor({state: "visible"});
    await appearance.click();
    await chooser.waitFor({state: "visible"});
    const motion = chooser.getByRole("button", {name: "Motion", exact: true});
    const beforeMotion = await motion.getAttribute("aria-pressed");
    await motion.click();
    assert.notEqual(await motion.getAttribute("aria-pressed"), beforeMotion, "reopened standalone Appearance keeps a live Motion choice");
    await page.keyboard.press("Escape");
    await waitForFocus(page, appearance, "Tzeentch Armor restores Appearance focus after Motion selection closes with Escape");
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

for (const {construction, input} of [
  {construction: "Industrial", input: "mouse"},
  {construction: "Armor", input: "touch"},
]) {
  test(`Tzeentch ${construction} Appearance dismisses on outside ${input} without redirecting focus`, {timeout: 60_000, concurrency: false}, async t => {
    const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
    const viewport = {width: 1440, height: 1000};
    const context = await browser.newContext({viewport, hasTouch: input === "touch", reducedMotion: "reduce"});
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    try {
      const diagnostics = await prepare(page);
      await chooseTheme(page, "Tzeentch");
      assert.deepEqual(await page.evaluate(() => ({width: innerWidth, height: innerHeight})), viewport);
      const appearance = page.getByRole("button", {name: /Choose theme.*current: Tzeentch/i});
      const chooser = page.getByRole("group", {name: "Appearance", exact: true});
      const themes = chooser.getByRole("group", {name: "Themes", exact: true});
      const light = themes.getByRole("button", {name: "Light", exact: true});
      const dark = themes.getByRole("button", {name: "Dark", exact: true});
      const motion = chooser.getByRole("button", {name: "Motion", exact: true});
      const activate = target => input === "touch" ? target.tap() : target.click();
      const openWithKeyboard = async () => {
        await appearance.focus();
        await page.keyboard.press("Enter");
        await chooser.waitFor({state: "visible"});
        await waitForFocus(page, light, "opening Appearance reaches the native first choice");
      };

      if (construction === "Armor") {
        await openWithKeyboard();
        const armor = chooser.getByRole("button", {name: "Armor", exact: true});
        await armor.focus();
        await page.keyboard.press("Enter");
        await waitForFocus(page, armor, "switching construction keeps the chooser and its selected button focused");
        assert.equal(await armor.getAttribute("aria-pressed"), "true", "Armor is selected inside the still-open chooser");
        await page.keyboard.press("Escape");
        await chooser.waitFor({state: "hidden"});
      }
      const header = page.locator(`[data-v146-header][data-v146-mode="task"][data-v146-construction="${construction.toLowerCase()}"]`);
      await header.waitFor({state: "visible"});
      assert.equal(await appearance.count(), 1, "the current construction has one accessible Appearance control");
      assert.equal(await header.getByRole("button", {name: /Choose theme.*current: Tzeentch/i}).count(),
        construction === "Industrial" ? 1 : 0, "the construction uses its respective hosted or standalone placement");

      await openWithKeyboard();
      await page.keyboard.press("Tab");
      await waitForFocus(page, dark, "Tab advances from Light to Dark");
      await page.keyboard.press("Shift+Tab");
      await waitForFocus(page, light, "Shift+Tab returns from Dark to Light");
      await motion.focus();
      const panel = await chooser.elementHandle();
      await page.keyboard.press("Tab");
      assert.equal(await panel.evaluate(node => node.contains(document.activeElement)), false, "Tab can move focus outside the chooser");
      await panel.dispose();
      if (await chooser.isVisible()) await motion.focus();
      else await openWithKeyboard();
      await page.keyboard.press("Escape");
      await chooser.waitFor({state: "hidden"});
      await waitForFocus(page, appearance, "Escape from a focused chooser control restores the current trigger");

      const heading = page.getByRole("heading", {name: "Your solution", exact: true});
      const editorHeaderLabel = page.getByRole("group", {name: "Editor context", exact: true})
        .getByText("solution.js", {exact: true});
      const task = page.getByRole("tab", {name: "Task", exact: true});
      const solution = page.getByRole("tab", {name: "My solution", exact: true});
      const saved = page.getByRole("heading", {name: "Saved solution", exact: true});
      await activate(solution);
      await saved.waitFor({state: "visible"});
      await waitForFocus(page, solution, `the closed-chooser ${input} action focuses My solution`);
      await activate(task);
      assert.equal(await solution.getAttribute("aria-selected"), "false", "the outside action starts unselected");
      await saved.waitFor({state: "hidden"});

      const failures = [];
      await openWithKeyboard();
      await editorHeaderLabel.waitFor({state: "visible"});
      assert.equal(await heading.evaluate((node, label) => node.closest("header")?.contains(label), await editorHeaderLabel.elementHandle()),
        true, "the visible filename belongs to the real Your solution header");
      assert.equal(await editorHeaderLabel.evaluate(node => node.tabIndex), -1, "the visible editor header label is nonfocusable");
      await activate(editorHeaderLabel);
      await settle(page);
      if (await chooser.isVisible()) failures.push("the outside editor heading leaves Appearance open");
      assert.equal(await appearance.evaluate(button => button === document.activeElement), false, "the heading interaction does not restore trigger focus");
      await task.focus();
      await waitForFocus(page, task, "focus is outside the chooser before the next Escape");
      await page.keyboard.press("Escape");
      await waitForFocus(page, task, "Escape with outside focus does not redirect it to Appearance");
      if (await chooser.isVisible()) {
        await light.focus();
        await page.keyboard.press("Escape");
        await chooser.waitFor({state: "hidden"});
      }

      await openWithKeyboard();
      const clicks = await solution.evaluateHandle(target => {
        const observed = [];
        document.addEventListener("click", event => {
          if (event.composedPath().includes(target)) {
            observed.push({trusted: event.isTrusted, pointerType: event.pointerType});
          }
        }, {capture: true});
        return observed;
      });
      await activate(solution);
      await saved.waitFor({state: "visible"});
      await settle(page);
      assert.deepEqual(await clicks.jsonValue(), [{trusted: true, pointerType: input}],
        "one native input produces exactly one trusted click of the expected type on My solution");
      await clicks.dispose();
      assert.equal(await solution.getAttribute("aria-selected"), "true", "the native outside action selects My solution");
      await waitForFocus(page, solution, "outside dismissal preserves the same target focus as the closed chooser");
      if (await chooser.isVisible()) failures.push("the outside action leaves Appearance open");
      assertDiagnostics(diagnostics);
      t.diagnostic(`Reached ${construction} native tab order, Escape, editor heading and counted outside ${input} action`);
      assert.deepEqual(failures, []);
    } finally { await context.close(); await browser.close(); }
  });
}

async function catalogueTitleClearance(heading, appearance, back) {
  return heading.evaluate((node, {appearance, back}) => {
    const viewport = document.documentElement;
    const rect = element => element.getBoundingClientRect().toJSON();
    const hit = (x, y) => document.elementFromPoint(x, y)?.closest("button");
    const buttonAt = (x, y) => {
      const button = hit(x, y);
      return button?.getAttribute("aria-label") ?? button?.textContent ?? null;
    };
    const canvas = document.createElement("canvas").getContext("2d");
    const glyphs = [];
    const range = document.createRange();
    const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (text.nextNode()) {
      const part = text.currentNode;
      const style = getComputedStyle(part.parentElement);
      canvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      for (let index = 0; index < part.length; index += 1) {
        const letter = part.data[index];
        if (letter.trim() === "") continue;
        range.setStart(part, index);
        range.setEnd(part, index + 1);
        const advance = range.getBoundingClientRect();
        const ink = canvas.measureText(letter);
        // The live Range positions each glyph after layout, including wrapping and
        // letter spacing. Ink bearings avoid treating empty space as painted text.
        const baseline = advance.top + canvas.measureText("M").fontBoundingBoxAscent;
        const x = advance.left - ink.actualBoundingBoxLeft;
        const y = baseline - ink.actualBoundingBoxAscent;
        const width = ink.actualBoundingBoxLeft + ink.actualBoundingBoxRight;
        const height = ink.actualBoundingBoxAscent + ink.actualBoundingBoxDescent;
        let clipped = x < 0 || x + width > viewport.clientWidth || y < 0 || y + height > viewport.clientHeight;
        for (let ancestor = part.parentElement; ancestor && ancestor !== viewport; ancestor = ancestor.parentElement) {
          const clip = ancestor.getBoundingClientRect();
          const {overflowX, overflowY, visibility, opacity} = getComputedStyle(ancestor);
          clipped ||= visibility !== "visible" || Number(opacity) === 0
            || (overflowX !== "visible" && (x < clip.left - 1 || x + width > clip.right + 1))
            || (overflowY !== "visible" && (y < clip.top - 1 || y + height > clip.bottom + 1));
        }
        glyphs.push({letter, x, y, width, height, clipped});
      }
    }
    const first = glyphs[0];
    const leading = {x: first.x + first.width / 2, y: first.y + first.height / 2};
    const target = button => {
      const box = rect(button);
      const edgeY = box.top + box.height / 2;
      return {
        box,
        leadingEdgeHits: hit(box.left + 3, edgeY) === button,
        trailingEdgeHits: hit(box.right - 3, edgeY) === button,
        tap: {x: box.right - 3, y: edgeY},
      };
    };
    return {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      visualScale: window.visualViewport.scale,
      touchPoints: navigator.maxTouchPoints,
      fontsReady: document.fonts.status === "loaded",
      glyphs, leading,
      leadingHits: [0.15, 0.5, 0.85].map(fraction => buttonAt(first.x + first.width * fraction, leading.y)),
      appearance: target(appearance),
      back: target(back),
    };
  }, {appearance: await appearance.elementHandle(), back: await back.elementHandle()});
}

test("Tzeentch Industrial catalogue keeps All tasks glyphs clear and both compact controls operable", {timeout: 180_000}, async t => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 390, height: 900}, hasTouch: true, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await chooseTheme(page, "Tzeentch");
    const short = page.getByRole("heading", {name: "Short", exact: true});
    await short.waitFor();
    const opener = page.getByRole("button", {name: "All tasks", exact: true});
    const header = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='catalogue']");
    const title = header.getByRole("heading", {name: "All tasks", exact: true});
    const appearance = header.getByRole("button", {name: "Choose theme (current: Tzeentch)", exact: true});
    const back = header.getByRole("button", {name: "Back to task", exact: true});
    const chooser = page.getByRole("group", {name: "Appearance", exact: true});
    const failures = [];
    const viewports = [320, 325, 330, 335, 340, 345, 350, 355, 390, 622].map(width => ({width, height: 900}));
    // Halving a 642×900 viewport exercises the corresponding 200% CSS reflow
    // dimensions. Chrome's own page zoom stays at its default setting.
    viewports.push({width: 321, height: 450});

    for (const {width, height} of viewports) {
      const label = `${width}×${height} CSS px`;
      await page.setViewportSize({width, height});
      await opener.tap();
      await title.waitFor({state: "visible"});
      await page.waitForFunction(() => {
        const workspace = document.querySelector("[data-cattasks-workspace]");
        return workspace && Math.abs(Number(workspace.getAttribute("data-cattasks-workspace"))
          - workspace.getBoundingClientRect().width) <= 1;
      });
      await settle(page);
      const frame = await assertViewportFrame(page, width, "Tzeentch Industrial All tasks");
      const result = await catalogueTitleClearance(title, appearance, back);
      assert.deepEqual([result.viewportWidth, result.viewportHeight], [width, height], label);
      assert.equal(result.visualScale, 1, `${label} uses unscaled CSS viewport coordinates`);
      assert.ok(result.fontsReady && result.touchPoints > 0, `${label} has settled fonts and emulated touch`);
      assert.equal(result.glyphs.map(({letter}) => letter).join(""), "Alltasks", `${label} measures every catalogue title glyph`);
      assert.ok(result.glyphs.every(({width, height}) => width > 0 && height > 0), `${label} measures nonempty ink extents`);
      const controls = [result.back, result.appearance];
      for (const {box, leadingEdgeHits, trailingEdgeHits} of controls) {
        assert.ok(box.width >= 44 && box.height >= 44, `${label} keeps both targets at least 44×44 CSS px`);
        assert.ok(box.left >= frame.header.left && box.right <= frame.header.right
          && box.top >= frame.header.top && box.bottom <= frame.header.bottom, `${label} keeps both targets inside the header`);
        assert.ok(leadingEdgeHits && trailingEdgeHits, `${label} both target edges hit the intended buttons`);
      }
      assert.ok(!intersects(result.back.box, result.appearance.box), `${label} Back and Appearance stay separate`);
      const obscured = result.glyphs.filter(glyph => glyph.clipped || controls.some(({box}) => intersects(glyph, box)));
      if (obscured.length || result.leadingHits.some(Boolean)) {
        failures.push(`${label} has clipped or overlapping glyphs [${obscured.map(({letter}) => letter).join("")}] and leading hits ${JSON.stringify(result.leadingHits)}`);
      }

      await page.touchscreen.tap(result.leading.x, result.leading.y);
      await settle(page);
      if (await chooser.isVisible()) {
        failures.push(`${label} tapping the leading glyph opened Appearance`);
        await page.keyboard.press("Escape");
        await chooser.waitFor({state: "hidden"});
      }
      await title.waitFor({state: "visible"});
      await page.touchscreen.tap(result.appearance.tap.x, result.appearance.tap.y);
      await chooser.waitFor({state: "visible"});
      await page.keyboard.press("Escape");
      await chooser.waitFor({state: "hidden"});
      await waitForFocus(page, appearance, `${label} restores focus after touch and Escape`);
      await clickWithKeyboard(page, appearance, "Enter", {theme: "Tzeentch Industrial All tasks", width, target: "Appearance"});
      await chooser.waitFor({state: "visible"});
      await page.keyboard.press("Escape");
      await chooser.waitFor({state: "hidden"});
      await waitForFocus(page, appearance, `${label} restores focus after keyboard activation and Escape`);

      const backEdge = await back.boundingBox();
      await page.touchscreen.tap(backEdge.x + backEdge.width - 3, backEdge.y + backEdge.height / 2);
      await short.waitFor({state: "visible"});
      await opener.tap();
      await title.waitFor({state: "visible"});
      await clickWithKeyboard(page, back, "Enter", {theme: "Tzeentch Industrial All tasks", width, target: "Back"});
      await short.waitFor({state: "visible"});
      t.diagnostic(`${label} reached glyph, touch, keyboard, and return-to-Short checks`);
    }
    assertDiagnostics(diagnostics);
    assert.deepEqual(failures, [], "All tasks text must be readable and its leading glyph must stay outside the controls");
  } finally { await context.close(); await browser.close(); }
});

async function taskControlGeometry(page, tabs, hide) {
  const controls = [...tabs, hide];
  const handles = await Promise.all(controls.map(control => control.elementHandle()));
  try {
    return await page.evaluate(buttons => {
      const targets = buttons.map(button => {
        const box = button.getBoundingClientRect();
        const y = box.top + box.height / 2;
        const points = [box.left + 2, box.right - 2].map(x => ({x, y}));
        const hits = points.map(point => button.contains(document.elementFromPoint(point.x, point.y)));
        const text = document.createRange();
        text.selectNodeContents(button);
        const ink = text.getBoundingClientRect();
        return {box: box.toJSON(), points, hits, ink: ink.toJSON()};
      });
      return {
        width: innerWidth,
        height: innerHeight,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        targets,
      };
    }, handles);
  } finally {
    await Promise.all(handles.map(handle => handle.dispose()));
  }
}

test("Tzeentch Industrial task tabs and Hide task stay separate through reader reflow", {timeout: 90_000}, async t => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 930, height: 740}, reducedMotion: "reduce"});
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  try {
    const shortTask = {...catalog.tasks[0], hints: ["Inspect the input.", "Return the input."]};
    const diagnostics = await prepare(page, {payload: {version: 1, tasks: [shortTask]}});
    await chooseTheme(page, "Tzeentch");
    const header = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='task']");
    await header.getByRole("heading", {name: shortTask.title, exact: true}).waitFor();
    const tablist = page.getByRole("tablist").filter({has: page.getByRole("tab", {name: "My solution", exact: true})});
    const names = ["Task", "Hints (2)", "My solution"];
    const [task, hints, solution] = names.map(name => tablist.getByRole("tab", {name, exact: true}));
    const hide = page.getByRole("button", {name: "Hide task", exact: true});
    const show = page.getByRole("button", {name: "Show task", exact: true});
    const saved = page.getByRole("heading", {name: "Saved solution", exact: true});
    const failures = [];

    const inspect = async (width, height, description) => {
      await page.setViewportSize({width, height});
      await settle(page);
      const measured = await taskControlGeometry(page, [task, hints, solution], hide);
      assert.deepEqual([measured.width, measured.height], [width, height], description);
      assert.equal(measured.overflow, 0, `${description} has no horizontal document overflow`);
      assert.equal(measured.targets.length, 4, `${description} measures all four named targets`);
      const labels = [...names, "Hide task"];
      for (const [index, {box, hits, ink}] of measured.targets.entries()) {
        const label = labels[index];
        assert.ok(box.width > 4 && box.height > 0 && box.left >= 0 && box.right <= width
          && box.top >= 0 && box.bottom <= height, `${description} ${label} is entirely inside the first fold: ${JSON.stringify(box)}`);
        if (!hits.every(Boolean)) failures.push(`${description} ${label} edge hits ${JSON.stringify(hits)}`);
        if (index < names.length && !(ink.width > 0 && ink.left >= box.left - 0.5 && ink.right <= box.right + 0.5
          && ink.top >= box.top - 0.5 && ink.bottom <= box.bottom + 0.5)) {
          failures.push(`${description} ${label} label extends past its target`);
        }
        for (const [previous, other] of measured.targets.slice(0, index).entries()) {
          if (intersects(box, other.box)) {
            const overlap = Math.min(box.right, other.box.right) - Math.max(box.left, other.box.left);
            failures.push(`${description} ${label} overlaps ${labels[previous]} by ${overlap.toFixed(2)} CSS px`);
          }
        }
      }
      return measured.targets.at(-1).points[0];
    };

    await hints.click();
    assert.equal(await hints.getAttribute("aria-selected"), "true", "the counted Hints tab selects its own pane");
    const firstHint = page.getByText(shortTask.hints[0], {exact: true});
    await page.getByRole("button", {name: /Reveal next hint/i}).click();
    await firstHint.waitFor();
    await task.click();
    assert.equal(await task.getAttribute("aria-selected"), "true", "Task is selected before the Hide task edge click");

    const edge = await inspect(930, 740, "930×740 with Task selected");
    await page.mouse.click(edge.x, edge.y);
    await settle(page);
    if (await show.isVisible()) {
      assert.equal(await tablist.isVisible(), false, "the raw click at the left edge collapses the reader");
      await show.click();
      assert.equal(await task.getAttribute("aria-selected"), "true", "the pointer round trip retains the Task tab");
    } else {
      failures.push(`930×740 raw left-edge click did not collapse the reader (My solution visible: ${await saved.isVisible()})`);
    }

    await solution.click();
    await saved.waitFor();
    for (let width = 920; width <= 960; width += 1) {
      await inspect(width, 740, `${width}×740`);
      assert.equal(await solution.getAttribute("aria-selected"), "true", `${width}×740 preserves My solution selection`);
    }
    t.diagnostic("Reached all 41 viewport widths from 920 through 960 with My solution selected");

    await page.setViewportSize({width: 930, height: 740});
    await settle(page);
    await clickWithKeyboard(page, hide, "Enter", {theme: "Tzeentch Industrial", width: 930, target: "Hide task"});
    await show.waitFor();
    assert.equal(await tablist.isVisible(), false, "keyboard collapse hides the reader");
    await waitForFocus(page, show, "keyboard collapse gives focus to Show task");
    await page.keyboard.press("Enter");
    await saved.waitFor();
    await waitForFocus(page, hide, "keyboard reopen returns focus to the Hide task control");
    assert.equal(await hide.getAttribute("aria-expanded"), "true", "the reopened control reports the expanded reader");
    assert.equal(await solution.getAttribute("aria-selected"), "true", "keyboard reopen retains My solution");

    await inspect(430, 740, "compact 430×740");
    await inspect(1440, 900, "wide 1440×900");
    // Halve both CSS dimensions to exercise 200% zoom-equivalent layout reflow.
    await inspect(1880, 1480, "1880×1480 before zoom-equivalent reflow");
    await inspect(940, 740, "940×740 after zoom-equivalent reflow");
    assert.equal(await solution.getAttribute("aria-selected"), "true", "reflow retains My solution selection");
    assert.equal(await saved.isVisible(), true, "the solution pane stays visible through compact, wide and reflow states");
    await hints.click();
    assert.equal(await firstHint.isVisible(), true, "the revealed hint survives the reader transitions");
    assert.equal(await page.getByText(shortTask.hints[1], {exact: true}).isVisible(), false, "reader transitions keep the next hint undisclosed");
    assert.equal(await header.getByRole("heading", {name: shortTask.title, exact: true}).isVisible(), true, "the selected task stays unchanged");
    assertDiagnostics(diagnostics);
    assert.deepEqual(failures, [], "the measured control bounds and real left-edge click must keep Hide task distinct from the tabs");
  } finally { await context.close(); await browser.close(); }
});

function declaredExamplesFromDescription(task) {
  const marker = "Examples: ";
  const examplesText = task.description.slice(task.description.indexOf(marker) + marker.length);
  assert.notEqual(task.description.indexOf(marker), -1, `${task.id} declares presentation examples in its public description`);
  const examples = examplesText.split("; ").map((example, index) => {
    const separator = " returns ";
    const separatorIndex = example.indexOf(separator);
    assert.notEqual(separatorIndex, -1, `${task.id} declared example ${index + 1} has an input/output separator`);
    return {
      input: example.slice(0, separatorIndex),
      output: example.slice(separatorIndex + separator.length).replace(/\.$/, ""),
    };
  });
  assert.equal(examples.length, 2, `${task.id} declares exactly two presentation examples`);
  return examples;
}

async function preparePublishedCatalog(page) {
  const diagnostics = {console: [], page: [], failed: [], responses: [], catalogRequests: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => {
    if (response.url().endsWith("/task-catalog.v1.json")) diagnostics.catalogRequests.push(`${response.request().method()} ${response.url()}`);
    if (response.status() >= 400) diagnostics.responses.push(`${response.request().method()} ${response.status()} ${response.url()}`);
  });
  assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200, "the isolated loopback app loads its served public catalogue");
  await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
  await page.locator(".monaco-editor").first().waitFor({state: "visible"});
  await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
  await settle(page);
  return diagnostics;
}

async function compactExampleGeometry(page, card, expectedOutput) {
  return card.evaluate((element, expected) => {
    const rect = node => {
      const box = node.getBoundingClientRect();
      return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
    };
    const rangeRects = node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].map(box => ({left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height}));
    };
    const labels = [...element.querySelectorAll("dt")];
    const values = [...element.querySelectorAll("dd code")];
    const outputLabel = labels.find(label => label.textContent?.trim() === "Output");
    const output = values.find(value => value.textContent?.trim() === expected);
    const input = values[0];
    if (!outputLabel || !output || !input) throw new Error("declared example card semantic fields are unavailable");
    return {
      card: rect(element),
      cardOverflow: element.scrollWidth - element.clientWidth,
      inputRects: rangeRects(input),
      outputRects: rangeRects(output),
      outputLabelRects: rangeRects(outputLabel),
    };
  }, expectedOutput);
}

function assertRectsInsideCard(rects, card, message) {
  assert.ok(rects.length > 0, `${message} paints at least one text fragment`);
  for (const [index, rect] of rects.entries()) {
    assert.ok(rect.width > 0 && rect.height > 0, `${message} fragment ${index + 1} has measurable painted text`);
    assert.ok(rect.left >= card.left - 1 && rect.right <= card.right + 1 && rect.top >= card.top - 1 && rect.bottom <= card.bottom + 1, `${message} fragment ${index + 1} remains wholly inside its own card`);
  }
}

test("Tzeentch reader renders both ordered public declared examples for every built-in task", {timeout: 180_000}, async () => {
  const expectedById = new Map(publishedCatalog.tasks.map(task => [task.id, declaredExamplesFromDescription(task)]));
  assert.equal(expectedById.size, 50, "the checked-in public catalogue supplies all fifty built-in example declarations");
  assert.deepEqual(expectedById.get("ct-js-01"), [
    {input: "reverseString('hello')", output: "'olleh'"},
    {input: "reverseString('')", output: "''"},
  ], "ct-js-01 keeps its two declared reverse-string examples rather than its UTF-16 grader case");
  assert.equal(expectedById.get("ct-js-22")?.length, 2, "ct-js-22 retains both declared stack transcript examples despite its one grader case");
  assert.equal(expectedById.get("ct-js-23")?.length, 2, "ct-js-23 retains both declared queue transcript examples despite its one grader case");
  assert.deepEqual(expectedById.get("ct-js-32"), [
    {input: "productExceptSelf([1,2,3,4])", output: "[24,12,8,6]"},
    {input: "productExceptSelf([5])", output: "[1]"},
  ], "ct-js-32 keeps only its two declared examples rather than additional grader cases");
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 834, height: 1100}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await preparePublishedCatalog(page);
    await chooseTheme(page, "Tzeentch");
    const next = page.getByRole("button", {name: "Select next task", exact: true});
    await page.getByRole("heading", {name: "Reverse a String", exact: true}).waitFor({state: "visible"});
    const reverseExamples = page.getByRole("region", {name: "Examples", exact: true});
    const reverseCards = reverseExamples.locator("dl");
    assert.equal(await reverseCards.count(), 2, "Reverse a String exposes its two public example cards before compact-width measurement");
    for (const width of [320, 360, 430, 834]) {
      await page.setViewportSize({width, height: 1100});
      await settle(page);
      const firstGeometry = await compactExampleGeometry(page, reverseCards.nth(0), "'olleh'");
      const secondGeometry = await compactExampleGeometry(page, reverseCards.nth(1), "''");
      assertRectsInsideCard(firstGeometry.inputRects, firstGeometry.card, `Reverse a String ${width}px first input`);
      assert.equal(firstGeometry.outputRects.length, 1, `Reverse a String ${width}px short exact output 'olleh' paints as one uncut text fragment`);
      assertRectsInsideCard(firstGeometry.outputRects, firstGeometry.card, `Reverse a String ${width}px short exact output 'olleh'`);
      assertRectsInsideCard(firstGeometry.outputLabelRects, firstGeometry.card, `Reverse a String ${width}px Output label`);
      assertRectsInsideCard(secondGeometry.inputRects, secondGeometry.card, `Reverse a String ${width}px second input`);
      assertRectsInsideCard(secondGeometry.outputLabelRects, secondGeometry.card, `Reverse a String ${width}px second Output label`);
      assertRectsInsideCard(secondGeometry.outputRects, secondGeometry.card, `Reverse a String ${width}px second output`);
      assert.ok(firstGeometry.cardOverflow <= 1, `Reverse a String ${width}px first example card has no horizontal content overflow`);
      assert.ok(secondGeometry.cardOverflow <= 1, `Reverse a String ${width}px second example card has no horizontal content overflow`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `Reverse a String ${width}px has no page horizontal overflow`);
    }
    await page.setViewportSize({width: 834, height: 1100});
    await settle(page);
    for (let index = 0; index < publishedCatalog.tasks.length; index += 1) {
      const task = publishedCatalog.tasks[index];
      const expected = expectedById.get(task.id);
      assert.ok(expected, `${task.id} remains independently observable from public description source`);
      await page.getByRole("heading", {name: task.title, exact: true}).waitFor({state: "visible"});
      const examples = page.getByRole("region", {name: "Examples", exact: true});
      await examples.waitFor({state: "visible"});
      const cards = examples.locator("dl");
      assert.equal(await cards.count(), 2, `${task.id} renders two separate declared-example cards, not grader cases`);
      for (let cardIndex = 0; cardIndex < expected.length; cardIndex += 1) {
        const card = cards.nth(cardIndex);
        assert.equal(await card.getByText("Input", {exact: true}).count(), 1, `${task.id} card ${cardIndex + 1} labels its declared input`);
        assert.equal(await card.getByText("Output", {exact: true}).count(), 1, `${task.id} card ${cardIndex + 1} labels its declared output`);
        assert.equal(await card.locator("code").nth(0).innerText(), expected[cardIndex].input, `${task.id} card ${cardIndex + 1} preserves declared input order`);
        assert.equal(await card.locator("code").nth(1).innerText(), expected[cardIndex].output, `${task.id} card ${cardIndex + 1} preserves declared output order`);
      }
      if (index < publishedCatalog.tasks.length - 1) await next.click();
    }
    assert.equal(diagnostics.catalogRequests.length, 1, "the oracle reached the actual served public catalogue once without a fixture route");
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});
