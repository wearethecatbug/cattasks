const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

// Independent Capybara and v146 navigation contract. The catalogue is inert; no code-execution
// control is ever activated by this suite.
const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43850";
const catalogueUrl = new URL("/task-catalog.v1.json", baseUrl).href;
const catalog = {version: 1, tasks: [
  {id: "race", title: "Tortoise race", description: "First", entryPoint: "echo", starterCode: "function echo() {}", solution: "function echo() {}", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "long", title: "A deliberately long task title that must wrap without covering controls", description: "Long", entryPoint: "echo", starterCode: "function echo() {}", solution: "function echo() {}", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "third", title: "Third independent task", description: "Third", entryPoint: "echo", starterCode: "function echo() {}", solution: "function echo() {}", tests: [{args: ["fixture"], expected: "fixture"}]},
]};
const intersects = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
const title = (page, name) => page.getByRole("heading", {level: 1, name, exact: true});

async function prepare(page, {holdCatalogue, failFirstCatalogue = false} = {}) {
  const diagnostics = {console: [], page: [], failed: [], responses: [], catalog: []};
  page.on("console", message => {
    if (message.type() === "error") diagnostics.console.push({text: message.text(), url: message.location().url});
  });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
  page.on("response", response => {
    if (response.status() >= 400) diagnostics.responses.push(`${response.request().method()} ${response.status()} ${response.url()}`);
  });
  await page.route(catalogueUrl, async route => {
    diagnostics.catalog.push(`${route.request().method()} ${route.request().url()}`);
    const fail = failFirstCatalogue && diagnostics.catalog.length === 1;
    if (holdCatalogue) await holdCatalogue;
    await route.fulfill({status: fail ? 503 : 200, contentType: "application/json", body: JSON.stringify(fail ? {} : catalog)});
  });
  assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200, "the inert loopback dashboard loads");
  return diagnostics;
}
function assertDiagnostics(diagnostics, {failedCatalogue = false} = {}) {
  if (failedCatalogue) {
    assert.equal(diagnostics.console.length, 1, `only the intended 503 may reach the browser console: ${JSON.stringify(diagnostics.console)}`);
    assert.equal(diagnostics.console[0].url, catalogueUrl);
    assert.match(diagnostics.console[0].text, /^Failed to load resource: the server responded with a status of 503\b/);
  } else {
    assert.deepEqual(diagnostics.console, [], "no browser console errors");
  }
  assert.deepEqual(diagnostics.page, [], "no page errors");
  assert.deepEqual(diagnostics.failed, [], "no failed requests");
  assert.deepEqual(diagnostics.responses, failedCatalogue ? [`GET 503 ${catalogueUrl}`] : [], "the expected HTTP failure has an exact method, route, and count");
  assert.deepEqual(diagnostics.catalog, Array(failedCatalogue ? 2 : 1).fill(`GET ${catalogueUrl}`), "only initial load and any explicit Retry request the catalogue");
}
async function assertNoHeaderQuery(page) {
  assert.equal(await page.getByRole("combobox").count(), 0, "the retired header combobox is absent"); assert.equal(await page.getByRole("listbox").count(), 0, "the retired header listbox is absent"); assert.equal(await page.locator("input[placeholder='Список задач...']").count(), 0, "the retired header query is absent"); assert.equal(await page.locator("button[aria-controls='headerTaskListMenu']").count(), 0, "the retired header dropdown is absent");
}
async function openFromCatalogue(page, name) {
  await page.getByRole("button", {name: "All tasks", exact: true}).click(); const search = page.getByRole("searchbox", {name: "Search tasks"}); await search.fill(name); await page.locator("section[aria-labelledby='taskListTitle']").filter({hasText: name}).getByRole("button", {name: /^Open(?: |$)/}).click(); await title(page, name).waitFor();
}
async function assertCompactHeader(page, name, label) {
  const heading = title(page, name);
  const buttonNames = ["All tasks", "Select previous task", "Select next task"];
  const buttons = await Promise.all(buttonNames.map(buttonName =>
    page.getByRole("button", {name: buttonName, exact: true}).elementHandle()));

  // Read the title and every control together so a resize cannot mix their rectangles.
  const result = await heading.evaluate((node, {buttons}) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const box = node.getBoundingClientRect();
    const fragments = [...range.getClientRects()].filter(rect => rect.width && rect.height);
    const rawRows = fragments
      .map(rect => Math.round(rect.top))
      .filter((top, index, rows) => index === 0 || top !== rows[index - 1]);
    const visibleRows = fragments
      .filter(rect => rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1)
      .map(rect => Math.round(rect.top))
      .filter((top, index, rows) => index === 0 || top !== rows[index - 1]);
    return {
      lines: visibleRows.length,
      rawRows: rawRows.length,
      fragmentsContained: fragments.every(rect => rect.left >= box.left - 1 && rect.right <= box.right + 1 && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1),
      lineClamp: getComputedStyle(node).webkitLineClamp,
      overflowStyle: getComputedStyle(node).overflow,
      text: node.textContent,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      headingBox: box.toJSON(),
      buttons: buttons.map(button => {
        const rect = button.getBoundingClientRect();
        const point = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return {box: rect.toJSON(), ownsCenter: point === button || button.contains(point)};
      }),
    };
  }, {buttons});
  assert.equal(result.text, name, `${label} retains the complete title in the semantic heading`);
  assert.ok(result.lines >= 1 && result.lines <= 2, `${label} visibly paints at most two title lines`);
  if (result.rawRows > 2) {
    assert.equal(result.lineClamp, "2", `${label} clamps an overflowing title to two painted rows`);
    assert.ok(result.overflowStyle === "hidden" || result.overflowStyle === "clip", `${label} clips overflowing title fragments at the heading`);
    assert.equal(result.fragmentsContained, false, `${label} does not silently treat a raw third title row as fitted`);
  }
  assert.equal(result.overflow, 0, `${label} creates no horizontal overflow`);
  for (const [index, {box, ownsCenter}] of result.buttons.entries()) {
    const buttonName = buttonNames[index];
    assert.ok(box.width >= 44 && box.height >= 40, `${label} ${buttonName} has a reachable hit area`);
    assert.equal(ownsCenter, true, `${label} ${buttonName} owns its center hit point`);
    assert.ok(!intersects(result.headingBox, box), `${label} title clears the ${buttonName} control`);
  }
}

test("v146 header removes the retired query and keeps true task boundaries with keyboard navigation", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true}); const context = await browser.newContext({viewport: {width: 1440, height: 900}}); const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const previous = page.getByRole("button", {name: "Select previous task", exact: true});
    const next = page.getByRole("button", {name: "Select next task", exact: true});
    await Promise.all([previous.waitFor(), next.waitFor(), title(page, "Tortoise race").waitFor()]);
    await assertNoHeaderQuery(page);
    assert.equal(await previous.isDisabled(), true, "the first task has a genuinely disabled Previous boundary");
    assert.equal(await next.isDisabled(), false, "the first task keeps Next enabled");
    for (let index = 0; index < 24 && await page.evaluate(() => document.activeElement?.getAttribute("aria-label")) !== "Select next task"; index += 1) await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Select next task", "Tab reaches enabled Next");
    assert.equal(await next.evaluate(node => node.matches(":focus-visible")), true, "keyboard traversal exposes visible Next focus");
    await page.keyboard.press("Enter");
    await title(page, catalog.tasks[1].title).waitFor();
    assert.equal(await previous.isDisabled(), false, "Previous becomes enabled after moving to the middle task");
    await previous.click();
    await title(page, "Tortoise race").waitFor();
    await openFromCatalogue(page, "Third independent task");
    assert.equal(await page.getByText(/task 03/i, {exact: true}).count(), 1, "opening from catalogue updates the semantic task ordinal");
    await assertNoHeaderQuery(page);
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 compact and 622 to 623 headers preserve full title semantics and reachable controls", {timeout: 75_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true}); const context = await browser.newContext({viewport: {width: 430, height: 900}}); const page = await context.newPage();
  try {
    const diagnostics = await prepare(page); await openFromCatalogue(page, catalog.tasks[1].title);
    for (const width of [320, 430, 622, 623]) {
      await page.setViewportSize({width, height: 900});
      await page.waitForFunction(expectedWidth => {
        const workspace = document.querySelector("[data-cattasks-workspace]");
        const measured = Number(workspace?.getAttribute("data-cattasks-workspace"));
        return innerWidth === expectedWidth && measured > 0 && measured === Math.floor(workspace.getBoundingClientRect().width);
      }, width);
      await assertCompactHeader(page, catalog.tasks[1].title, `${width}px`);
    }
    await page.setViewportSize({width: 430, height: 900}); await page.getByRole("button", {name: "Select next task", exact: true}).press("Enter"); await title(page, "Third independent task").waitFor(); await page.getByRole("button", {name: "Select previous task", exact: true}).click(); await title(page, catalog.tasks[1].title).waitFor(); assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 uses the CatTasks browser title on the workspace and catalogue routes", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true}); const context = await browser.newContext({viewport: {width: 834, height: 844}}); const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await title(page, "Tortoise race").waitFor();
    assert.equal(await page.title(), "CatTasks", "the live workspace identifies the CatTasks application");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
    assert.equal(await page.title(), "CatTasks", "the catalogue keeps the CatTasks application title");
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 navigation remains inert while loading and preserves real disabled boundaries after load", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true}); const context = await browser.newContext({viewport: {width: 780, height: 900}, reducedMotion: "reduce"}); const page = await context.newPage(); let release;
  try {
    const held = new Promise(resolve => { release = resolve; });
    const diagnostics = await prepare(page, {holdCatalogue: held});
    const previous = page.getByRole("button", {name: "Select previous task", exact: true});
    const next = page.getByRole("button", {name: "Select next task", exact: true});
    await Promise.all([previous.waitFor(), next.waitFor()]);
    assert.equal(await previous.isDisabled(), true, "Previous is disabled before catalogue data arrives");
    assert.equal(await next.isDisabled(), true, "Next is disabled before catalogue data arrives");
    await previous.hover();
    const loading = await previous.evaluate(node => {
      const parts = [...node.parentElement.querySelectorAll("[aria-hidden='true'] *")];
      const normal = parts.find(part => getComputedStyle(part).backgroundImage.includes("capybara-navigation-normal.png"));
      const reveal = parts.find(part => getComputedStyle(part).backgroundImage.includes("capybara-navigation-reveal.png"));
      if (!normal || !reveal) throw new Error("disabled navigation pose parts are unavailable");
      return {transform: getComputedStyle(node).transform, duration: getComputedStyle(node).transitionDuration, normal: getComputedStyle(normal).backgroundImage, normalDuration: getComputedStyle(normal).transitionDuration, reveal: getComputedStyle(reveal).backgroundImage, revealDuration: getComputedStyle(reveal).transitionDuration, revealOpacity: getComputedStyle(reveal).opacity};
    });
    assert.equal(loading.transform, "none", "disabled loading control does not move on hover");
    assert.equal(loading.duration.split(",").every(value => Number.parseFloat(value) === 0), true, "reduced motion removes loading-control transitions");
    assert.match(loading.normal, /capybara-navigation-normal\.png/, "navigation keeps normal pose art");
    assert.match(loading.reveal, /capybara-navigation-reveal\.png/, "navigation keeps reveal pose art");
    assert.equal(loading.normalDuration.split(",").every(value => Number.parseFloat(value) === 0), true, "reduced motion removes normal-pose transitions during loading");
    assert.equal(loading.revealDuration.split(",").every(value => Number.parseFloat(value) === 0), true, "reduced motion removes reveal-pose transitions during loading");
    assert.equal(loading.revealOpacity, "0", "disabled loading control does not reveal alternate art");
    release();
    await title(page, "Tortoise race").waitFor();
    assert.equal(await previous.isDisabled(), true, "Previous remains disabled at the first real boundary");
    assert.equal(await next.isDisabled(), false, "Next becomes enabled after the catalogue resolves");
    await next.click();
    await title(page, catalog.tasks[1].title).waitFor();
    assert.equal(await previous.isDisabled(), false, "Previous becomes enabled only after a real forward move");
    assertDiagnostics(diagnostics);
  } finally { if (release) release(); await context.close(); await browser.close(); }
});

test("v146 enabled compact navigation keeps focus and reveal under reduced motion", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true}); const context = await browser.newContext({viewport: {width: 834, height: 900}, reducedMotion: "reduce"}); const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await openFromCatalogue(page, catalog.tasks[1].title);
    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    const previous = page.getByRole("button", {name: "Select previous task", exact: true});
    await page.locator("pre[aria-label='Task description']:focus").waitFor();
    await allTasks.focus();
    assert.equal(await allTasks.evaluate(node => node === document.activeElement), true, "All tasks is the stable keyboard anchor after description focus settles");
    await page.keyboard.press("Tab");
    await page.locator("button[aria-label='Select previous task']:focus").waitFor();
    await page.waitForFunction(() => {
      const button = document.querySelector("button[aria-label='Select previous task']");
      const pose = [...button?.parentElement?.querySelectorAll("[aria-hidden='true'] *") ?? []]
        .find(part => getComputedStyle(part).backgroundImage.includes("capybara-navigation-reveal.png"));
      return pose && Number.parseFloat(getComputedStyle(pose).opacity) >= .99;
    });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Select previous task", "Tab reaches enabled Previous");
    assert.equal(await previous.evaluate(node => node.matches(":focus-visible")), true, "enabled Previous remains a visible keyboard target");
    const style = await previous.evaluate(node => {
      const parts = [...node.parentElement.querySelectorAll("[aria-hidden='true'] *")];
      const normal = parts.find(part => getComputedStyle(part).backgroundImage.includes("capybara-navigation-normal.png"));
      const reveal = parts.find(part => getComputedStyle(part).backgroundImage.includes("capybara-navigation-reveal.png"));
      if (!normal || !reveal) throw new Error("enabled navigation pose parts are unavailable");
      return {duration: getComputedStyle(node).transitionDuration, normal: getComputedStyle(normal).backgroundImage, normalDuration: getComputedStyle(normal).transitionDuration, reveal: getComputedStyle(reveal).backgroundImage, revealDuration: getComputedStyle(reveal).transitionDuration, revealOpacity: getComputedStyle(reveal).opacity};
    });
    assert.equal(style.duration.split(",").every(value => Number.parseFloat(value) === 0), true, "reduced motion removes navigation transitions");
    assert.match(style.normal, /capybara-navigation-normal\.png/, "enabled navigation keeps normal pose art");
    assert.match(style.reveal, /capybara-navigation-reveal\.png/, "enabled navigation keeps reveal pose art");
    assert.equal(style.normalDuration.split(",").every(value => Number.parseFloat(value) === 0), true, "reduced motion removes normal-pose transitions for enabled navigation");
    assert.equal(style.revealDuration.split(",").every(value => Number.parseFloat(value) === 0), true, "reduced motion removes reveal-pose transitions for enabled navigation");
    assert.ok(Number.parseFloat(style.revealOpacity) >= .99, "keyboard focus reveals enabled navigation art without motion");
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

const capybaraHeader = 'header[data-cattasks-header="capybara"]';
const khorneHeader = 'header[data-v146-header][data-warhammer-variant="khorne"][data-v146-construction="industrial"]';
const headerTitle = (header, name) => header.getByRole("heading", {level: 1, name, exact: true});
const headerButton = (header, name) => header.getByRole("button", {name, exact: true});

async function prepareTheme(context, theme) {
  await context.addInitScript(({origin, theme}) => {
    if (location.origin !== origin || window.top !== window) return;
    localStorage.setItem("cattasks-theme", theme);
    localStorage.setItem("cattasks-ambient-motion", "false");
  }, {origin: new URL(baseUrl).origin, theme});
}

async function resizeWorkspace(page, width) {
  await page.setViewportSize({width, height: 900});
  await page.waitForFunction(compact => {
    const measured = Number(document.querySelector("[data-cattasks-workspace]")?.getAttribute("data-cattasks-workspace"));
    return compact ? measured > 0 && measured < 600 : measured >= 1000;
  }, width === 390);
}

async function expectHeaderSelection(header, task, ordinal) {
  await headerTitle(header, task.title).waitFor({state: "visible"});
  const number = header.locator("[data-v146-task-number]");
  await number.waitFor({state: "visible"});
  assert.equal((await number.innerText()).toLowerCase(), `task ${String(ordinal).padStart(2, "0")}`, "the header number belongs to the selected source task");
}

async function expectArrowSelection(page, header, task, ordinal) {
  await expectHeaderSelection(header, task, ordinal);
  // Arrow navigation hands focus to the selected task's reader after the header updates.
  await page.locator("pre[aria-label='Task description'][tabindex='-1']:focus")
    .and(page.getByText(task.description, {exact: true})).waitFor({state: "visible"});
}

for (const [theme, label, marker] of [["light", "Light Capybara", capybaraHeader], ["khorne", "Khorne v146", khorneHeader]]) {
  test(`${label} recovers its loading and error titles and keeps keyboard navigation at compact and desktop widths`, {timeout: 75_000}, async () => {
    const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
    try {
      const context = await browser.newContext({viewport: {width: 390, height: 900}, reducedMotion: "reduce"});
      try {
        await prepareTheme(context, theme);
        const page = await context.newPage();
        const {promise: held, resolve: release} = Promise.withResolvers();
        const header = page.locator(marker);
        const allTasks = headerButton(header, "All tasks");
        const back = headerButton(header, "Back to task");
        const previous = headerButton(header, "Select previous task");
        const next = headerButton(header, "Select next task");
        let diagnostics;
        try {
          // The observed request keeps pre-hydration Loading from satisfying this check.
          [diagnostics] = await Promise.all([
            prepare(page, {holdCatalogue: held, failFirstCatalogue: true}),
            page.waitForRequest(request => request.method() === "GET" && request.url() === catalogueUrl),
          ]);
          for (const width of [390, 1440]) {
            await resizeWorkspace(page, width);
            await headerTitle(header, "Loading tasks…").waitFor({state: "visible"});
            assert.equal(await previous.isDisabled(), true, `${width}px disables Previous while loading`);
            assert.equal(await next.isDisabled(), true, `${width}px disables Next while loading`);
          }
        } finally {
          release();
        }
        for (const width of [1440, 390]) {
          await resizeWorkspace(page, width);
          await headerTitle(header, "Tasks unavailable.").waitFor({state: "visible"});
          assert.equal(await previous.isDisabled(), true, `${width}px disables Previous after a catalogue failure`);
          assert.equal(await next.isDisabled(), true, `${width}px disables Next after a catalogue failure`);
        }

        await allTasks.press("Enter");
        await headerTitle(header, "All tasks").waitFor({state: "visible"});
        const alert = page.getByRole("alert").filter({hasText: "Tasks could not be loaded."});
        await alert.waitFor({state: "visible"});
        await page.getByRole("button", {name: "Try again", exact: true}).press("Enter");
        await page.getByRole("button", {name: `Open ${catalog.tasks[0].title}`, exact: true}).waitFor({state: "visible"});
        assert.equal(await alert.count(), 0, "the successful Retry clears the real catalogue alert");
        await back.press("Enter");

        for (const width of [390, 1440]) {
          await resizeWorkspace(page, width);
          await expectHeaderSelection(header, catalog.tasks[0], 1);
          await allTasks.press("Enter");
          await headerTitle(header, "All tasks").waitFor({state: "visible"});
          await back.press("Space");
          await expectHeaderSelection(header, catalog.tasks[0], 1);
          await allTasks.and(page.locator(":focus")).waitFor({state: "visible"});
          assert.equal(await previous.isDisabled(), true, `${width}px disables Previous at the first task`);
          assert.equal(await next.isEnabled(), true, `${width}px keeps Next enabled after recovery`);
          await page.keyboard.press("Tab");
          assert.equal(await next.evaluate(node => node.matches(":focus-visible")), true, `${width}px Tab reaches enabled Next with keyboard focus`);
          await page.keyboard.press("Enter");
          await expectArrowSelection(page, header, catalog.tasks[1], 2);
          await next.press("Enter");
          await expectArrowSelection(page, header, catalog.tasks[2], 3);
          assert.equal(await next.isDisabled(), true, `${width}px disables Next at the last task`);
          assert.equal(await previous.isEnabled(), true, `${width}px exposes Previous at the last task`);
          await previous.press("Enter");
          await expectArrowSelection(page, header, catalog.tasks[1], 2);
          await previous.press("Enter");
          await expectArrowSelection(page, header, catalog.tasks[0], 1);
        }
        assertDiagnostics(diagnostics, {failedCatalogue: true});
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
}

test("Khorne v146 keeps the built-in boundary after a duplicate import and navigates real custom additions in source order", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
    try {
      await prepareTheme(context, "khorne");
      const page = await context.newPage();
      const diagnostics = await prepare(page);
      const header = page.locator(khorneHeader);
      const allTasks = headerButton(header, "All tasks");
      const back = headerButton(header, "Back to task");
      const previous = headerButton(header, "Select previous task");
      const next = headerButton(header, "Select next task");
      const lastBuiltIn = catalog.tasks.at(-1);
      await expectHeaderSelection(header, catalog.tasks[0], 1);
      await next.click();
      await expectHeaderSelection(header, catalog.tasks[1], 2);
      await next.click();
      await expectHeaderSelection(header, lastBuiltIn, 3);
      assert.equal(await next.isDisabled(), true, "the original last built-in has no next task");

      const list = page.getByRole("region", {name: "Task list", exact: true});
      const fileInput = page.getByRole("region", {name: "Custom tasks", exact: true}).getByLabel("Import tasks JSON");
      const importTasks = (name, tasks) => fileInput.setInputFiles({
        name,
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify({version: 1, tasks})),
      });
      const assertOrder = async tasks => {
        const actions = list.getByRole("button", {name: /^Open /});
        assert.deepEqual(await actions.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label"))),
          tasks.map(task => `Open ${task.title}`), "the live catalogue has exactly the expected rows in source order");
        assert.deepEqual(await list.locator("[data-task-ordinal]").allTextContents(),
          tasks.map((_, index) => String(index + 1).padStart(2, "0")), "the real catalogue displays one source ordinal per row");
      };

      await allTasks.click();
      await list.getByRole("button", {name: `Open ${lastBuiltIn.title}`, exact: true}).waitFor({state: "visible"});
      await assertOrder(catalog.tasks);
      // The rejected same-ID record must not appear as a second row or a phantom Next target.
      await importTasks("duplicate.json", [{...catalog.tasks[0], title: "Duplicate import fixture"}]);
      await page.getByRole("alert").filter({hasText: /id 'race' collides with a built-in task/}).waitFor({state: "visible"});
      await assertOrder(catalog.tasks);
      await back.click();
      await expectHeaderSelection(header, lastBuiltIn, 3);
      assert.equal(await next.isDisabled(), true, "rejecting a duplicate leaves the true last boundary in place");

      // Reverse lexical order makes an unintended custom sort distinguishable from append order.
      const custom = [
        {...catalog.tasks[0], id: "custom-zulu", title: "Zulu custom addition"},
        {...catalog.tasks[0], id: "custom-alpha", title: "Alpha custom addition"},
      ];
      await allTasks.click();
      await importTasks("append.json", custom);
      await list.getByRole("button", {name: `Open ${custom[1].title}`, exact: true}).waitFor({state: "visible"});
      await assertOrder([...catalog.tasks, ...custom]);
      await back.click();
      await expectHeaderSelection(header, lastBuiltIn, 3);
      assert.equal(await next.isEnabled(), true, "a real append updates navigation from the current built-in");
      await next.click();
      await expectHeaderSelection(header, custom[0], 4);
      await next.click();
      await expectHeaderSelection(header, custom[1], 5);
      assert.equal(await next.isDisabled(), true, "the last appended task becomes the true last boundary");
      await previous.click();
      await expectHeaderSelection(header, custom[0], 4);
      await previous.click();
      await expectHeaderSelection(header, lastBuiltIn, 3);
      assertDiagnostics(diagnostics);
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
