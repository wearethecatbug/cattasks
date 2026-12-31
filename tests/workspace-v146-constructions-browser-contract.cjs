const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

// Independent browser contract for the public construction chooser.  The only
// normal interception supplies an inert catalogue. Focused ambient controls
// also delay or fail one idle sheet. Nothing presses Test or Run.
const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43950";
const constructionStorageKey = "cattasks-header-construction";
const widths = [320, 360, 430, 622, 623, 700, 834, 933, 1040, 1160, 1280, 1440, 1600];
const themes = ["Khorne", "Nurgle"];
const constructions = ["Industrial", "Gothic", "Armor"];
// `responsive/layouts.json` from the SHA-verified v146 kit.  These are the
// artwork baseline values; the separate CSS support rail is +3px and is not
// part of this diagnostic baseline.
const v146Baseline = {320: 168, 360: 168, 430: 168, 622: 226.45972478867577, 623: 226.58704073384496, 700: 236.3903685, 834: 252.6669758, 933: 263.9989457, 1040: 278, 1160: 278, 1280: 278, 1440: 278, 1600: 278};
const v146WorkspaceSlot = {320: 184, 360: 184, 430: 185, 622: 272, 623: 272, 700: 282, 834: 298, 933: 309, 1040: 323, 1160: 323, 1280: 323, 1440: 323, 1600: 323};
const longTitle = "A deliberately long inert fixture title must not cover live construction or navigation controls";
const cyrillicTitle = "Съешь ещё этих мягких французских булок и проверь общую базовую линию";
const mergingIntervalsTitle = "Merging intervals while preserving the original array";
const catalog = {version: 1, tasks: [
  {id: "short", title: "Short", description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "cyrillic", title: cyrillicTitle, description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "long", title: longTitle, description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "literal-title", title: "<b>Markup</b> & literal", description: "Inert literal-title fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  ...Array.from({length: 15}, (_, index) => ({id: `scroll-${index}`, title: `Scroll fixture ${index + 1}`, description: "Inert scroll fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]})),
]};
const armorReferenceCatalog = {version: 1, tasks: [
  ...Array.from({length: 6}, (_, index) => ({id: `armor-${index + 1}`, title: `Armor fixture ${index + 1}`, description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]})),
  {id: "two-sum", title: "Two Sum", description: "Inert reference-title fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
]};
const invalidCatalog = {...catalog, tasks: [{...catalog.tasks[0], title: ""}]};
const titleCatalog = {version: 1, tasks: [
  {id: "short", title: "Short", description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "merging-intervals", title: mergingIntervalsTitle, description: "Inert title-fit fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "tail", title: "Tail", description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
]};
const pathologicalCatalogueTitle = "A deliberately pathological title that is long enough to exhaust every permitted header-fitting step before the catalogue view is opened and must never leak its task-only clipping state into All tasks";
const catalogueResetCatalog = {version: 1, tasks: [
  {id: "short", title: "Short", description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "pathological", title: pathologicalCatalogueTitle, description: "Inert pathological fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "tail", title: "Tail", description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
]};

const near = (actual, expected, message, epsilon = 2) => assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected}, received ${actual}`);
const rectEdges = rect => "left" in rect
  ? rect
  : {left: rect.x, right: rect.x + rect.width, top: rect.y, bottom: rect.y + rect.height};
const intersects = (a, b) => {
  const first = rectEdges(a);
  const second = rectEdges(b);
  return first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top;
};

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
}

async function prepare(page, payload = catalog, {waitForEditor = true} = {}) {
  const diagnostics = {console: [], page: [], failed: [], responses: [], assets: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push({text: message.text(), url: message.location().url}); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.request().method()} ${response.status()} ${response.url()}`); });
  page.on("request", request => { if (request.resourceType() === "image") diagnostics.assets.push(request.url()); });
  await page.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(payload)}));
  assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200, "the isolated loopback app loads");
  await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
  if (waitForEditor) {
    await page.locator(".monaco-editor").first().waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
  }
  await settle(page);
  return diagnostics;
}

async function chooseTheme(page, name) {
  const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  const themesGroup = page.getByRole("group", {name: "Themes", exact: true});
  await themesGroup.waitFor({state: "visible", timeout: 5_000});
  await themesGroup.getByRole("button", {name, exact: true}).click();
  await page.locator(`[data-cattasks-theme='${name.toLowerCase()}']`).waitFor({state: "visible"});
  await settleWideKhorne(page);
  await ensureConstructionGroup(page);
  await settle(page);
}

function constructionGroup(page) {
  return page.getByRole("group", {name: "Header construction", exact: true});
}

async function ensureConstructionGroup(page) {
  const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
  const group = constructionGroup(page);
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  await group.waitFor({state: "visible", timeout: 5_000});
  return group;
}

async function closeChooser(page) {
  const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
  if ((await trigger.getAttribute("aria-expanded")) === "true") await trigger.click();
  await constructionGroup(page).waitFor({state: "hidden", timeout: 5_000});
  await settleWideKhorne(page);
}

async function settleWideKhorne(page) {
  // Geometry cases measure the full-width Task before editing its owner width
  // or opening Appearance. Its two fitting bays must settle before that action.
  await page.waitForFunction(() => {
    const root = document.querySelector("[data-cattasks-theme='khorne'][data-cattasks-page='task']");
    if (!root || innerWidth !== 1800 || innerHeight !== 1100 || root.querySelector("#cattasks-theme-options")) return true;
    const workspace = root.querySelector("[data-cattasks-workspace-content]")?.getBoundingClientRect();
    const bounds = root.getBoundingClientRect();
    if (!workspace || workspace.left - bounds.left < 72 || bounds.right - workspace.right < 72) return true;
    const canvas = root.querySelector("[data-cattasks-ambient][data-ambient-theme='khorne'] canvas");
    return canvas && getComputedStyle(canvas).visibility === "visible";
  }, undefined, {timeout: 10_000});
}

async function chooseConstructionWithKeyboard(page, name) {
  const choice = (await ensureConstructionGroup(page)).getByRole("button", {name, exact: true});
  // Programmatic focus is only an anchor.  Chromium's focus-visible heuristic
  // deliberately does not promise a keyboard ring after a pointer modality,
  // so prove the public keyboard path by moving out and back with real keys.
  await choice.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert.equal(await choice.evaluate(node => node === document.activeElement), true, `${name} is reached again through real keyboard traversal`);
  assert.equal(await choice.evaluate(node => node.matches(":focus-visible")), true, `${name} exposes visible keyboard focus`);
  const outline = await choice.evaluate(node => {
    const style = getComputedStyle(node);
    return {style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth)};
  });
  assert.equal(outline.style, "solid", `${name} exposes a solid keyboard focus ring`);
  assert.ok(outline.width >= 3, `${name} exposes the promised >=3px keyboard focus ring`);
  await page.keyboard.press("Enter");
  await ensureConstructionGroup(page);
  await expectPressed(page, name);
  await settle(page);
}

async function expectPressed(page, selected) {
  for (const construction of constructions) {
    const option = constructionGroup(page).getByRole("button", {name: construction, exact: true});
    assert.equal(await option.getAttribute("aria-pressed"), String(construction === selected), `${construction} reports the selected construction truthfully`);
  }
}

async function assertConstructionHitTargets(page, viewport) {
  await page.setViewportSize(viewport);
  await settle(page);
  const group = await ensureConstructionGroup(page);
  for (const construction of constructions) {
    const box = await group.getByRole("button", {name: construction, exact: true}).boundingBox();
    assert.ok(box, `${construction} has a live construction target at ${viewport.width}×${viewport.height}`);
    assert.ok(box.width >= 44 && box.height >= 44, `${construction} is a >=44px live construction target at ${viewport.width}×${viewport.height} (measured ${box.width}×${box.height})`);
  }
}

async function setOwningContainerWidth(page, width) {
  let requested = width;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.evaluate(nextWidth => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace?.parentElement) throw new Error("workspace owner is unavailable");
      Object.assign(workspace.parentElement.style, {inlineSize: `${nextWidth}px`, maxInlineSize: `${nextWidth}px`, minInlineSize: "0px", marginInline: "0px"});
    }, requested);
    await settle(page);
    const actual = await page.locator("[data-cattasks-workspace]").evaluate(node => node.getBoundingClientRect().width);
    if (Math.abs(actual - width) <= 2) return actual;
    requested += width - actual;
  }
  throw new Error(`owning container did not calibrate to ${width}px`);
}

async function geometry(page) {
  return page.evaluate(() => {
    const visible = element => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && !element.closest("[hidden]") && box.width > 0 && box.height > 0;
    };
    const workspace = document.querySelector("[data-cattasks-workspace]");
    const header = [...document.querySelectorAll("[data-cattasks-header]")].find(visible);
    const content = [...document.querySelectorAll("[data-cattasks-workspace-content]")].find(visible);
    if (!workspace || !header || !content) throw new Error("measured workspace/header/content public contract is incomplete");
    const rect = node => { const box = node.getBoundingClientRect(); return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height}; };
    return {workspace: rect(workspace), header: rect(header), content: rect(content), measured: Number(workspace.getAttribute("data-cattasks-workspace")), baseline: Number(workspace.getAttribute("data-header-baseline")), slot: Number.parseFloat(getComputedStyle(workspace).getPropertyValue("--workspace-header-slot")), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth};
  });
}

async function assertFrame(page, width, label) {
  const frame = await geometry(page);
  near(frame.workspace.width, width, `${label} uses its actual owning-container width`);
  near(frame.measured, Math.floor(frame.workspace.width), `${label} reports the measured workspace width`, 1);
  near(frame.header.left, frame.workspace.left, `${label} header shares workspace left`);
  near(frame.header.right, frame.workspace.right, `${label} header shares workspace right`);
  near(frame.content.left, frame.workspace.left, `${label} content shares workspace left`);
  near(frame.content.right, frame.workspace.right, `${label} content shares workspace right`);
  near(frame.header.bottom, frame.workspace.top + frame.baseline, `${label} header reaches its reserved baseline`, 3);
  assert.ok(frame.content.top >= frame.header.bottom - 2, `${label} content begins after the header slot`);
  assert.equal(frame.overflow, 0, `${label} has no horizontal document overflow`);
  return frame;
}

async function assertHeaderControls(page, label) {
  const [allTasks, previous, next] = [
    page.getByRole("button", {name: "All tasks", exact: true}),
    page.getByRole("button", {name: "Select previous task", exact: true}),
    page.getByRole("button", {name: "Select next task", exact: true}),
  ];
  for (const [name, control] of [["All tasks", allTasks], ["previous", previous], ["next", next]]) {
    const box = await control.boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44, `${label} ${name} is an accessible 44px target`);
  }
  const [frame, allBox] = await Promise.all([geometry(page), allTasks.boundingBox()]);
  assert.ok(allBox && allBox.x < frame.workspace.left + frame.workspace.width / 2, `${label} keeps All tasks on the left`);
  return {allTasks, previous, next};
}

async function assertNoTitleOverlap(page, label) {
  const heading = page.getByRole("heading").filter({hasText: /Short|Съешь|deliberately long/i}).first();
  const boxes = await Promise.all([heading.boundingBox(), page.getByRole("button", {name: "Select previous task", exact: true}).boundingBox(), page.getByRole("button", {name: "Select next task", exact: true}).boundingBox()]);
  assert.ok(boxes.every(Boolean), `${label} exposes title and live navigation boxes`);
  assert.ok(!intersects(boxes[0], boxes[1]) && !intersects(boxes[0], boxes[2]), `${label} title does not cover live navigation`);
}

async function assertVisibleV146Art(page, theme, construction) {
  const art = await page.evaluate(() => {
    const header = [...document.querySelectorAll("[data-cattasks-header]")].find(node => {
      const style = getComputedStyle(node);
      const box = node.getBoundingClientRect();
      return style.display !== "none" && !node.closest("[hidden]") && box.width > 0 && box.height > 0;
    });
    if (!header) throw new Error("live header is unavailable for artwork inspection");
    const url = /url\(["']?([^"')]+)["']?\)/g;
    const cssUrls = [header, ...header.querySelectorAll("*")].flatMap(node => ["", "::before", "::after"].flatMap(pseudo => {
      const background = getComputedStyle(node, pseudo || undefined).backgroundImage;
      return [...background.matchAll(url)].map(match => new URL(match[1], document.baseURI).href);
    }));
    const markupUrls = [...header.querySelectorAll("img, image")].map(node => node.currentSrc || node.getAttribute("href") || node.getAttribute("xlink:href")).filter(Boolean).map(value => new URL(value, document.baseURI).href);
    return [...cssUrls, ...markupUrls];
  });
  const origin = new URL(baseUrl).origin;
  const approved = art.filter(url => {
    const parsed = new URL(url, baseUrl);
    return parsed.origin === origin && /^\/cattasks-art\/v146\/(classic|industrial)\//.test(parsed.pathname);
  });
  const label = `${theme} ${construction}`;
  assert.ok(approved.length > 0, `${label} renders at least one live same-origin approved v146 artwork asset`);
  for (const url of approved) assert.match(new URL(url).pathname, /^\/cattasks-art\/v146\/(classic|industrial)\//, `${label} v146 artwork stays inside the closed approved path set`);
  const paths = approved.map(url => new URL(url).pathname);
  const color = theme === "Khorne" ? "ember" : "green";
  const expected = construction === "Industrial"
    ? /^\/cattasks-art\/v146\/industrial\//
    : new RegExp(`^/cattasks-art/v146/classic/panel-${construction.toLowerCase()}-${color}\\.png$`);
  assert.ok(paths.some(path => expected.test(path)), `${label} renders its construction-specific approved artwork and never the other god's colour variant`);
  return [...new Set(paths)].sort();
}

function assertDiagnostics(diagnostics, retiredRequest) {
  if (retiredRequest) assert.equal(diagnostics.failed.filter(request => request === retiredRequest).length, 1);
  const failures = diagnostics.failed.filter(request => request !== retiredRequest);
  assert.deepEqual({
    console: diagnostics.console,
    page: diagnostics.page,
    failed: failures.map(request => `${request.method()} ${request.url()} ${request.failure()?.errorText}`),
    responses: diagnostics.responses,
  }, {console: [], page: [], failed: [], responses: []}, "no active or unexplained browser errors occurred");
}

const khorneIdleRoot = new URL("/cattasks/ambient/khorne/", baseUrl).href;
const scorpionIdle = khorneIdleRoot + "scorpion/idle.png";
const juggernautIdle = khorneIdleRoot + "juggernaut/idle.png";

async function observeKhorne(page) {
  const requests = [];
  page.on("request", request => {
    if (request.url().startsWith(khorneIdleRoot)) requests.push(request);
  });
  await page.addInitScript(idleUrl => {
    localStorage.setItem("cattasks-theme", "khorne");
    const snapshot = () => {
      const root = document.querySelector("[data-cattasks-theme][data-cattasks-page]");
      const canvas = root?.querySelector("[data-cattasks-ambient] canvas");
      const content = root?.querySelector("[data-cattasks-workspace-content]")?.getBoundingClientRect();
      const menu = root?.querySelector("#cattasks-theme-options")?.getBoundingClientRect();
      const blocksRight = Boolean(content && menu
        && menu.right > content.right && menu.left < innerWidth
        && menu.bottom + 16 > (innerHeight - 88) / 2 && menu.top - 16 < (innerHeight + 88) / 2);
      return {theme: root?.dataset.cattasksTheme, mode: root?.dataset.cattasksPage, canvas: Boolean(canvas), blocksRight};
    };
    window.scorpionLoads = [];
    const fetch = window.fetch;
    window.fetch = function(input, init) {
      if (new URL(input instanceof Request ? input.url : input, document.baseURI).href !== idleUrl) return fetch.apply(this, arguments);
      const load = {start: snapshot(), hasSignal: Boolean(init?.signal)};
      window.scorpionLoads.push(load);
      init?.signal?.addEventListener("abort", () => { load.abort = snapshot(); }, {once: true});
      return fetch.apply(this, arguments).then(response => {
        load.response = {status: response.status, scene: snapshot()};
        return response;
      });
    };
    // Keep the backing pixels of static renders available for side-bay sampling.
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type, options) {
      const attrs = type === "webgl" || type === "webgl2" ? {...options, preserveDrawingBuffer: true} : options;
      return getContext.call(this, type, attrs);
    };
  }, scorpionIdle);
  return requests;
}

async function expectKhornePaint(page, rightPainted) {
  await page.waitForFunction(hasRight => {
    const root = document.querySelector("[data-cattasks-theme='khorne'][data-cattasks-page='task']");
    const canvas = root?.querySelector("[data-cattasks-ambient][data-ambient-theme='khorne'] canvas");
    const workspace = root?.querySelector("[data-cattasks-workspace-content]")?.getBoundingClientRect();
    if (!canvas || !workspace || getComputedStyle(canvas).visibility !== "visible") return false;
    const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    if (!gl) return false;
    const bounds = canvas.getBoundingClientRect();
    const scale = gl.drawingBufferWidth / bounds.width;
    const left = Math.floor((workspace.left - bounds.left) * scale);
    const right = Math.ceil((workspace.right - bounds.left) * scale);
    if (left < 20 || gl.drawingBufferWidth - right < 20) return false;
    const height = Math.round(120 * gl.drawingBufferHeight / bounds.height);
    const y = Math.floor((gl.drawingBufferHeight - height) / 2);
    const painted = (x, width) => {
      const pixels = new Uint8Array(width * height * 4);
      gl.readPixels(x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let opaque = 0;
      for (let index = 3; index < pixels.length; index += 4) if (pixels[index] >= 128) opaque += 1;
      return opaque;
    };
    const leftPixels = painted(0, left);
    const rightPixels = painted(right, gl.drawingBufferWidth - right);
    return leftPixels > 100 && (hasRight ? rightPixels > 100 : rightPixels === 0);
  }, rightPainted, {timeout: 10_000});
}

function assertIdleRequests(requests, juggernaut, scorpion) {
  assert.deepEqual(requests.map(request => `${request.method()} ${request.url()}`).sort(), [
    ...Array(juggernaut).fill(`GET ${juggernautIdle}`),
    ...Array(scorpion).fill(`GET ${scorpionIdle}`),
  ].sort(), "each eligible Khorne actor generation requests only its own idle sheet once");
}

const eligibleRightActor = {theme: "khorne", mode: "task", canvas: true, blocksRight: false};

test("v146 Khorne retires only the delayed right actor and restores the current scene after rapid transitions", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  let heldRequest;
  let routeCompletion;
  let routeError;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    const requests = await observeKhorne(page);
    await page.route(scorpionIdle, route => {
      heldRequest = route.request();
      routeCompletion = (async () => {
        await gate;
        try { await route.continue(); }
        catch (error) { routeError = error; }
      })();
      return routeCompletion;
    }, {times: 1});
    const diagnostics = await prepare(page);
    await page.waitForFunction(() => window.scorpionLoads.length === 1, undefined, {timeout: 10_000});
    assert.deepEqual(await page.evaluate(() => window.scorpionLoads), [{start: eligibleRightActor, hasSignal: true}],
      "the first right-actor request starts in the eligible closed Khorne scene");
    assertIdleRequests(requests, 1, 1);
    assert.ok(heldRequest, "the first Scorpion request reached the route gate");
    assert.equal(heldRequest, requests.find(request => request.url() === scorpionIdle), "the controlled delay holds the observed Scorpion request");

    await ensureConstructionGroup(page);
    await page.waitForFunction(() => Boolean(window.scorpionLoads[0]?.abort), undefined, {timeout: 10_000});
    const retiredLoad = {start: eligibleRightActor, hasSignal: true, abort: {...eligibleRightActor, blocksRight: true}};
    assert.deepEqual(await page.evaluate(() => window.scorpionLoads), [retiredLoad],
      "Appearance overlaps the right bay and retires the pending load while Khorne still owns Task");
    await expectKhornePaint(page, false);

    // Prove retirement while the response is held. Chromium's network event
    // may already be recorded or arrive as the interception is released.
    const failed = diagnostics.failed.includes(heldRequest)
      ? Promise.resolve()
      : page.waitForEvent("requestfailed", {predicate: request => request === heldRequest, timeout: 10_000});
    release();
    await Promise.all([routeCompletion, failed]);
    assert.ifError(routeError);
    assert.equal(heldRequest.failure()?.errorText, "net::ERR_ABORTED", "the exact pending right request was cancelled");
    assert.deepEqual(diagnostics.failed.map(request => request === heldRequest), [true], "exactly one failed transfer belongs to the retired actor");
    await settle(page);
    await expectKhornePaint(page, false);
    assert.deepEqual(await page.evaluate(() => window.scorpionLoads), [retiredLoad], "releasing the old interception delivers no response to the retired generation");
    assertIdleRequests(requests, 1, 1);

    await closeChooser(page);
    await expectKhornePaint(page, true);
    assertIdleRequests(requests, 1, 2);
    assert.deepEqual(await page.evaluate(() => window.scorpionLoads[1]), {
      start: eligibleRightActor, hasSignal: true, response: {status: 200, scene: eligibleRightActor},
    },
      "closing Appearance creates a fresh live right-actor generation");

    await page.setViewportSize({width: 834, height: 900});
    const canvas = page.locator("[data-cattasks-ambient] canvas");
    await canvas.waitFor({state: "detached", timeout: 10_000});
    for (const theme of ["Nurgle", "Khorne"]) {
      await chooseTheme(page, theme);
      await closeChooser(page);
      await page.getByRole("button", {name: "All tasks", exact: true}).click();
      await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
      assert.equal(await canvas.count(), 0, theme + " catalogue owns no stale Task canvas");
      await page.getByRole("button", {name: "Back to task", exact: true}).click();
      await page.getByRole("heading", {name: "Short", exact: true}).waitFor();
      await settle(page);
      assert.equal(await canvas.count(), 0, theme + " compact Task owns no stale wide canvas");
    }
    assertIdleRequests(requests, 1, 2);
    await page.setViewportSize({width: 1800, height: 1100});
    await expectKhornePaint(page, true);
    assertIdleRequests(requests, 2, 3);
    assertDiagnostics(diagnostics, heldRequest);
  } finally {
    release();
    await routeCompletion;
    await context.close();
    await browser.close();
  }
});

test("v146 Khorne diagnoses one failed active Scorpion sheet and retains its painted sibling", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    const requests = await observeKhorne(page);
    let injected = 0;
    await page.route(scorpionIdle, route => {
      if (route.request().method() !== "GET") return route.fallback();
      injected += 1;
      return route.fulfill({status: 503, contentType: "text/plain", body: "Controlled active idle-sheet failure"});
    }, {times: 1});
    const diagnostics = await prepare(page);
    await expectKhornePaint(page, false);
    assert.equal(injected, 1, "the active HTTP control was exercised exactly once");
    assertIdleRequests(requests, 1, 1);
    const loads = await page.evaluate(() => window.scorpionLoads);
    assert.equal(loads.length, 1, "the failure belongs to the one observed right-actor generation");
    assert.deepEqual(loads[0].start, eligibleRightActor, "the right actor was needed at request start");
    assert.deepEqual(loads[0].response, {status: 503, scene: eligibleRightActor}, "the right actor was still needed when the failure arrived");
    if (loads[0].abort) assert.deepEqual(loads[0].abort, eligibleRightActor, "failure cleanup does not establish actor retirement");
    assert.throws(() => assertDiagnostics(diagnostics), error => {
      assert.equal(error.code, "ERR_ASSERTION");
      const {failed, ...reports} = error.actual;
      assert.deepEqual(reports, {
        console: [{text: "Failed to load resource: the server responded with a status of 503 (Service Unavailable)", url: scorpionIdle}],
        page: [],
        responses: [`GET 503 ${scorpionIdle}`],
      }, "strict diagnostics reject exactly the targeted active resource failure");
      // The HTTP error is decisive. Chromium can also report the exact failed
      // body transfer when the active actor aborts during its error cleanup.
      assert.ok(failed.length <= 1);
      if (failed.length) {
        assert.equal(diagnostics.failed[0], requests.find(request => request.url() === scorpionIdle));
        assert.deepEqual(failed, [`GET ${scorpionIdle} net::ERR_ABORTED`]);
      }
      return true;
    });
    await page.getByRole("heading", {name: "Short", exact: true}).waitFor({state: "visible"});
  } finally {
    await context.close();
    await browser.close();
  }
});

test("v146 construction overlap helper distinguishes Playwright boxes", () => {
  assert.equal(intersects({x: 10, y: 10, width: 20, height: 20}, {x: 25, y: 20, width: 20, height: 20}), true, "known overlapping Playwright bounding boxes intersect");
  assert.equal(intersects({x: 10, y: 10, width: 20, height: 20}, {x: 31, y: 10, width: 20, height: 20}), false, "separated Playwright bounding boxes do not intersect");
});

test("v146 constructions expose one keyboard-operable closed chooser for both shipped gods", {timeout: 120_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const [index, theme] of themes.entries()) {
      await chooseTheme(page, theme);
      await expectPressed(page, index === 0 ? "Industrial" : "Armor");
      assert.equal(await constructionGroup(page).getByRole("button").count(), constructions.length, `${theme} exposes only the complete construction enum`);
      await assertConstructionHitTargets(page, {width: 320, height: 820});
      await assertConstructionHitTargets(page, {width: 1280, height: 900});
      await page.setViewportSize({width: 1800, height: 1100});
      await settle(page);
      for (const construction of constructions) await chooseConstructionWithKeyboard(page, construction);
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 constructions keep Task and All tasks measured across every published width", {timeout: 240_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of themes) {
      await chooseTheme(page, theme);
      const constructionRoots = new Map();
      for (const construction of constructions) {
        await chooseConstructionWithKeyboard(page, construction);
        constructionRoots.set(construction, await assertVisibleV146Art(page, theme, construction));
        for (const width of widths) {
          await setOwningContainerWidth(page, width);
          const taskFrame = await assertFrame(page, width, `${theme} ${construction} Task ${width}px`);
          near(taskFrame.baseline, v146Baseline[width], `${theme} ${construction} ${width}px uses the source v146 baseline`, 2);
          near(taskFrame.slot, v146WorkspaceSlot[width], `${theme} ${construction} ${width}px reserves the source v146 workspace slot including its separate support rail`, 2);
          await closeChooser(page);
          const {allTasks} = await assertHeaderControls(page, `${theme} ${construction} Task ${width}px`);
          await allTasks.click();
          await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
          const catalogueFrame = await assertFrame(page, width, `${theme} ${construction} All tasks ${width}px`);
          near(catalogueFrame.content.top, taskFrame.content.top, `${theme} ${construction} ${width}px preserves content start between pages`, 3);
          const back = page.getByRole("button", {name: "Back to task", exact: true});
          const backBox = await back.boundingBox();
          assert.ok(backBox && backBox.width >= 44 && backBox.height >= 44 && backBox.x < catalogueFrame.workspace.left + catalogueFrame.workspace.width / 2, `${theme} ${construction} ${width}px has a left accessible Back to task control`);
          await back.click();
          await page.getByRole("heading", {name: /Short|Съешь|deliberately long/i}).first().waitFor({state: "visible"});
          await ensureConstructionGroup(page);
        }
      }
      assert.equal(new Set([...constructionRoots.values()].map(paths => paths.join("|"))).size, constructions.length, `${theme} renders a distinct approved artwork path set for each construction`);
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("Tzeentch Armor keeps the task 07 reference navigation geometry and destination at the four contract widths", {timeout: 120_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page, armorReferenceCatalog);
    await chooseTheme(page, "Tzeentch");
    await chooseConstructionWithKeyboard(page, "Armor");
    await closeChooser(page);
    for (let index = 0; index < 6; index += 1) await page.getByRole("button", {name: "Select next task", exact: true}).click();
    await page.getByRole("heading", {name: "Two Sum", exact: true}).waitFor({state: "visible"});
    assert.equal(await page.getByText("TASK 07", {exact: true}).count(), 1, "the matched inert fixture reaches the task 07 reference position");
    for (const [width, height, targetSize, chevron, returnGlyph] of [[430, 844, 44, 18, 16], [834, 844, 48.6, 25, 16], [900, 900, 48.6, 24.5, 16], [1600, 900, 48, 24, 22]]) {
      await page.setViewportSize({width: 1800, height});
      await setOwningContainerWidth(page, width);
      const narrow = width === 430;
      const control = page.getByRole("button", {name: narrow ? "Back to all tasks" : "All tasks", exact: true});
      const box = await control.boundingBox();
      const previous = page.getByRole("button", {name: "Select previous task", exact: true});
      const next = page.getByRole("button", {name: "Select next task", exact: true});
      const previousBox = await previous.boundingBox();
      const nextBox = await next.boundingBox();
      const previousGlyph = await previous.locator("[aria-hidden='true']").first().boundingBox();
      const nextGlyph = await next.locator("[aria-hidden='true']").first().boundingBox();
      const returnGlyphBox = await control.locator("[aria-hidden='true']").first().boundingBox();
      assert.ok(box && box.width >= 44 && box.height >= 44, `${width}px Armor exposes a 44px minimum All tasks target`);
      assert.ok(previousBox && nextBox, `${width}px Armor exposes both native navigation targets`);
      near(previousBox.width, targetSize, `${width}px Armor previous target matches the reference width`, 1);
      near(previousBox.height, targetSize, `${width}px Armor previous target matches the reference height`, 1);
      near(nextBox.width, targetSize, `${width}px Armor next target matches the reference width`, 1);
      near(nextBox.height, targetSize, `${width}px Armor next target matches the reference height`, 1);
      assert.ok(previousGlyph && nextGlyph && returnGlyphBox, `${width}px Armor exposes visible navigation glyph elements`);
      near(Math.max(previousGlyph.width, previousGlyph.height), chevron, `${width}px Armor previous chevron matches the reference element bound`, 2);
      near(Math.max(nextGlyph.width, nextGlyph.height), chevron, `${width}px Armor next chevron matches the reference element bound`, 2);
      near(Math.max(returnGlyphBox.width, returnGlyphBox.height), returnGlyph, `${width}px Armor return glyph matches the reference element bound`, 2);
      if (narrow) {
        assert.equal((await control.innerText()).trim(), "Back", "430px Armor visibly abbreviates All tasks to Back");
        assert.equal(await control.getAttribute("aria-label"), "Back to all tasks", "430px Armor retains the exact Back to all tasks accessible name");
        assert.ok(box.width >= 92 && box.width <= 96, "430px Armor keeps Back close to its 94px reference target");
      } else {
        assert.equal((await control.innerText()).trim(), "All tasks", `${width}px Armor keeps the wider All tasks label`);
        assert.equal(await control.getAttribute("aria-label"), "All tasks", `${width}px Armor retains the exact All tasks accessible name`);
      }
      await control.click();
      await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
      const back = page.getByRole("button", {name: "Back to task", exact: true});
      await back.click();
      await page.getByRole("heading", {name: "Two Sum", exact: true}).waitFor({state: "visible"});
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 constructions preserve continuity at 622→623 and real title/control geometry", {timeout: 120_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of themes) {
      await chooseTheme(page, theme);
      for (const construction of constructions) {
        await chooseConstructionWithKeyboard(page, construction);
        await closeChooser(page);
        const frames = [];
        for (const width of [622, 623]) {
          await setOwningContainerWidth(page, width);
          frames.push(await assertFrame(page, width, `${theme} ${construction} ${width}px`));
          near(frames.at(-1).baseline, v146Baseline[width], `${theme} ${construction} ${width}px uses the v146 artwork baseline rather than a legacy shared slot`, 2);
          const {next} = await assertHeaderControls(page, `${theme} ${construction} ${width}px`);
          await next.click();
          await page.getByRole("heading", {name: cyrillicTitle, exact: true}).waitFor({state: "visible"});
          await assertNoTitleOverlap(page, `${theme} ${construction} Cyrillic ${width}px`);
          await next.click();
          await page.getByRole("heading", {name: longTitle, exact: true}).waitFor({state: "visible"});
          await assertNoTitleOverlap(page, `${theme} ${construction} long ${width}px`);
          await page.getByRole("button", {name: "Select previous task", exact: true}).click();
          await page.getByRole("button", {name: "Select previous task", exact: true}).click();
        }
        assert.ok(Math.abs(frames[1].header.bottom - frames[0].header.bottom) <= 2, `${theme} ${construction} does not make a visible structural header jump at 622→623`);
        assert.ok(Math.abs(frames[1].content.top - frames[0].content.top) <= 2, `${theme} ${construction} does not drop content at 622→623`);
      }
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 Industrial keeps the real merging-intervals title semantic, visible, and inside the fixed 430px workspace slot", {timeout: 90_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page, titleCatalog);
    for (const theme of themes) {
      await chooseTheme(page, theme);
      await chooseConstructionWithKeyboard(page, "Industrial");
      await closeChooser(page);
      await setOwningContainerWidth(page, 430);
      const shortFrame = await assertFrame(page, 430, `${theme} Industrial short title`);
      const next = page.getByRole("button", {name: "Select next task", exact: true});
      await next.click();
      const heading = page.getByRole("heading", {name: mergingIntervalsTitle, exact: true});
      await heading.waitFor({state: "visible"});
      const measured = await heading.evaluate(node => {
        const box = node.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(node);
        const lines = [...range.getClientRects()].filter((rect, index, all) => all.findIndex(candidate => Math.abs(candidate.top - rect.top) <= 1 && Math.abs(candidate.bottom - rect.bottom) <= 1) === index).map(rect => ({left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom}));
        return {text: node.textContent, nativeTitle: node.getAttribute("title"), truncated: node.getAttribute("data-title-truncated"), clientHeight: node.clientHeight, scrollHeight: node.scrollHeight, box: {left: box.left, right: box.right, top: box.top, bottom: box.bottom}, lines};
      });
      assert.equal(measured.text, mergingIntervalsTitle, `${theme} preserves the literal heading text`);
      assert.equal(measured.nativeTitle, mergingIntervalsTitle, `${theme} exposes the full native title semantic`);
      assert.notEqual(measured.truncated, "true", `${theme} does not mark the merging-intervals title as truncated`);
      assert.ok(measured.scrollHeight <= measured.clientHeight + 1, `${theme} does not crop the merging-intervals title (${measured.scrollHeight}/${measured.clientHeight})`);
      assert.ok(measured.lines.length >= 1 && measured.lines.length <= 2, `${theme} paints the merging-intervals title in no more than two actual lines`);
      assert.ok(measured.lines.every(line => line.left >= measured.box.left - 1 && line.right <= measured.box.right + 1 && line.top >= measured.box.top - 1 && line.bottom <= measured.box.bottom + 1), `${theme} keeps every title line inside its own painted bounds`);
      const [previousBox, nextBox] = await Promise.all([page.getByRole("button", {name: "Select previous task", exact: true}).boundingBox(), next.boundingBox()]);
      assert.ok(previousBox && nextBox && !intersects(measured.box, previousBox) && !intersects(measured.box, nextBox), `${theme} merging-intervals title does not overlap either live arrow`);
      const longFrame = await assertFrame(page, 430, `${theme} Industrial merging-intervals title`);
      near(longFrame.baseline, shortFrame.baseline, `${theme} title fitting preserves the shared baseline`, 1);
      near(longFrame.slot, shortFrame.slot, `${theme} title fitting preserves the shared workspace slot`, 1);
      await page.getByRole("button", {name: "Select previous task", exact: true}).click();
      await page.getByRole("heading", {name: "Short", exact: true}).waitFor({state: "visible"});
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 catalogue header clears a pathological task title's fit and truncation state", {timeout: 90_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page, catalogueResetCatalog);
    await chooseTheme(page, "Khorne");
    await chooseConstructionWithKeyboard(page, "Industrial");
    await closeChooser(page);
    await setOwningContainerWidth(page, 430);
    await page.getByRole("button", {name: "Select next task", exact: true}).click();
    const pathological = page.getByRole("heading", {name: pathologicalCatalogueTitle, exact: true});
    await pathological.waitFor({state: "visible"});
    assert.equal(await pathological.getAttribute("data-title-truncated"), "true", "fixture first reaches the real pathological task-title truncation boundary");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    const catalogueHeading = page.getByRole("heading", {name: "All tasks", exact: true});
    await catalogueHeading.waitFor({state: "visible"});
    const catalogueFit = await catalogueHeading.evaluate(node => {
      const style = getComputedStyle(node);
      const range = document.createRange();
      range.selectNodeContents(node);
      const textBounds = range.getBoundingClientRect();
      const clippedByAncestor = [...document.querySelectorAll("*")]
        .filter(ancestor => ancestor.contains(node))
        .some(ancestor => {
          const ancestorStyle = getComputedStyle(ancestor);
          const bounds = ancestor.getBoundingClientRect();
          const clipsX = ["hidden", "clip"].includes(ancestorStyle.overflowX)
            && (textBounds.left < bounds.left || textBounds.right > bounds.right);
          const clipsY = ["hidden", "clip"].includes(ancestorStyle.overflowY)
            && (textBounds.top < bounds.top || textBounds.bottom > bounds.bottom);
          return clipsX || clipsY;
        });
      return {truncated: node.getAttribute("data-title-truncated"), overflow: style.overflow, lineClamp: style.webkitLineClamp, clientHeight: node.clientHeight, scrollHeight: node.scrollHeight, clippedByAncestor, fontSize: Number.parseFloat(style.fontSize)};
    });
    assert.notEqual(catalogueFit.truncated, "true", "All tasks clears task-title truncation metadata");
    assert.ok(!["hidden", "clip"].includes(catalogueFit.overflow), "All tasks does not retain task-title crop overflow");
    assert.ok(catalogueFit.lineClamp === "" || catalogueFit.lineClamp === "none", "All tasks does not retain a task-title line clamp");
    assert.equal(catalogueFit.clippedByAncestor, false, "All tasks heading's painted text is not clipped by an ancestor");
    assert.ok(catalogueFit.fontSize > 18, `All tasks restores its own fitted heading size (received ${catalogueFit.fontSize}px)`);
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 Industrial catalogue Back plate receives its authored 320px public hit point", {timeout: 90_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await chooseTheme(page, "Khorne");
    await chooseConstructionWithKeyboard(page, "Industrial");
    await closeChooser(page);
    await setOwningContainerWidth(page, 320);
    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    await allTasks.click();
    const back = page.getByRole("button", {name: "Back to task", exact: true});
    await back.waitFor({state: "visible"});
    const [workspace, backBox] = await Promise.all([page.locator("[data-cattasks-workspace]").boundingBox(), back.boundingBox()]);
    assert.ok(workspace && backBox, "the measured workspace and live Back control are visible");
    const authoredPoint = {x: workspace.x + 134, y: backBox.y + backBox.height / 2};
    assert.ok(authoredPoint.x - workspace.x >= 9 && authoredPoint.x - workspace.x <= 165, "the independent point is calibrated to the authored 320px Back plate span");
    assert.ok(authoredPoint.x > workspace.x && authoredPoint.x < workspace.x + workspace.width && authoredPoint.y > backBox.y && authoredPoint.y < backBox.y + backBox.height, "the public Back plate point is calibrated inside the measured workspace and Back row");
    await page.mouse.click(authoredPoint.x, authoredPoint.y);
    await settle(page);
    assert.equal(await page.locator("[data-cattasks-page='task']").count(), 1, "the authored Back plate point invokes the real return-to-task callback");
    await page.getByRole("heading", {name: "Short", exact: true}).waitFor({state: "visible"});
    assert.equal(await allTasks.evaluate(node => node === document.activeElement), true, "pointer Back return preserves the application's public All tasks focus handoff");
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 Gothic catalogue Back keeps its lower-right authored plate point live", {timeout: 90_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of themes) {
      await chooseTheme(page, theme);
      await chooseConstructionWithKeyboard(page, "Gothic");
      await closeChooser(page);
      for (const width of [700, 720]) {
        await setOwningContainerWidth(page, width);
        const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
        await allTasks.click();
        const back = page.getByRole("button", {name: "Back to task", exact: true});
        const heading = page.getByRole("heading", {name: "All tasks", exact: true});
        await heading.waitFor({state: "visible"});
        await assertFrame(page, width, `${theme} Gothic catalogue ${width}px`);
        const backBox = await back.boundingBox();
        assert.ok(backBox, `${theme} Gothic ${width}px exposes the semantic Back target`);
        const point = {x: backBox.x + backBox.width * 0.85, y: backBox.y + backBox.height * 0.9};
        assert.ok(point.x > backBox.x && point.x < backBox.x + backBox.width && point.y > backBox.y && point.y < backBox.y + backBox.height, `${theme} Gothic ${width}px calibrated point stays inside the lower-right Back plate`);
        await page.mouse.click(point.x, point.y);
        await page.locator("[data-cattasks-page='task']").waitFor({state: "visible"});
        await page.getByRole("heading", {name: "Short", exact: true}).waitFor({state: "visible"});
        assert.equal(await allTasks.evaluate(node => node === document.activeElement), true, `${theme} Gothic ${width}px keeps the public Back focus handoff`);
      }
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 construction changes retain the real editor and selected task; unavailable catalogue remains genuine", {timeout: 120_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  let unavailable;
  try {
    const diagnostics = await prepare(page);
    await chooseTheme(page, "Khorne");
    await setOwningContainerWidth(page, 834);
    const next = page.getByRole("button", {name: "Select next task", exact: true});
    await next.click();
    await page.getByRole("heading", {name: cyrillicTitle, exact: true}).waitFor({state: "visible"});
    const before = await page.evaluate(() => {
      const editor = window.monaco.editor.getEditors()[0];
      const model = editor?.getModel();
      return {model: model?.uri.toString(), models: window.monaco.editor.getModels().map(candidate => candidate.uri.toString()), value: model?.getValue(), selection: editor?.getSelection()?.toString()};
    });
    const editor = page.locator(".monaco-editor").first();
    await editor.click({position: {x: 20, y: 20}});
    await page.keyboard.type("// construction transition keeps this inert draft");
    await page.keyboard.press("Shift+ArrowLeft");
    const edited = await page.evaluate(() => {
      const editor = window.monaco.editor.getEditors()[0];
      return {value: editor?.getModel()?.getValue(), selection: editor?.getSelection()?.toString()};
    });
    assert.notEqual(edited.value, before.value, "the inert draft actually changed before construction transitions");
    assert.ok(edited.selection, "the inert draft has a real selection before construction transitions");
    await chooseConstructionWithKeyboard(page, "Gothic");
    await chooseConstructionWithKeyboard(page, "Armor");
    await closeChooser(page);
    const after = await page.evaluate(() => {
      const editor = window.monaco.editor.getEditors()[0];
      const model = editor?.getModel();
      return {model: model?.uri.toString(), models: window.monaco.editor.getModels().map(candidate => candidate.uri.toString()), value: model?.getValue(), selection: editor?.getSelection()?.toString()};
    });
    assert.deepEqual(after.models, before.models, "construction changes do not remount Monaco models");
    assert.equal(after.model, before.model, "construction changes retain the selected Monaco model");
    assert.equal(after.value, edited.value, "construction changes retain the active draft");
    assert.equal(after.selection, edited.selection, "construction changes retain the Monaco selection");
    assert.equal(await page.getByRole("heading", {name: cyrillicTitle, exact: true}).count(), 1, "construction changes retain the selected task");
    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    await allTasks.click();
    const search = page.getByRole("searchbox", {name: "Search tasks"});
    await search.fill("Scroll fixture");
    const notStarted = page.getByRole("radio", {name: "Not started", exact: true});
    const filtersToggle = page.getByRole("button", {name: "Filters", exact: true});
    if (await filtersToggle.isVisible() && await filtersToggle.getAttribute("aria-expanded") === "false") await filtersToggle.click();
    await notStarted.check();
    const list = page.locator("section[aria-labelledby='taskListTitle']");
    await list.evaluate(node => { node.scrollTop = Math.min(80, Math.max(0, node.scrollHeight - node.clientHeight)); });
    const retainedScroll = await list.evaluate(node => node.scrollTop);
    await chooseConstructionWithKeyboard(page, "Industrial");
    assert.equal(await search.inputValue(), "Scroll fixture", "construction change retains the real catalogue query");
    assert.equal(await notStarted.isChecked(), true, "construction change retains the real catalogue status filter");
    assert.equal(await list.evaluate(node => node.scrollTop), retainedScroll, "construction change retains catalogue scroll position");
    await search.fill("<b>Markup</b> & literal");
    const literalTitle = list.getByRole("heading", {name: "<b>Markup</b> & literal", exact: true});
    await literalTitle.waitFor({state: "visible"});
    assert.deepEqual(await literalTitle.evaluate(node => ({text: node.textContent, children: node.childElementCount, scripts: node.querySelectorAll("script").length})), {text: "<b>Markup</b> & literal", children: 0, scripts: 0}, "a markup-like inert catalogue title remains literal text without injected descendants");
    assertDiagnostics(diagnostics);

    unavailable = await browser.newContext({viewport: {width: 1000, height: 900}});
    const unavailablePage = await unavailable.newPage();
    await prepare(unavailablePage, invalidCatalog, {waitForEditor: false});
    await unavailablePage.getByRole("heading", {name: "Tasks unavailable.", exact: true}).waitFor({state: "visible"});
    assert.equal(await unavailablePage.getByRole("heading", {name: "", exact: true}).count(), 0, "invalid catalogue does not fabricate a blank selected title");
  } finally {
    await unavailable?.close();
    await context.close();
    await browser.close();
  }
});

test("construction defaults and reloads independently while difficulty labels stay centered inside live controls", {timeout: 120_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const initial = await browser.newContext({viewport: {width: 1440, height: 932}, reducedMotion: "reduce"});
  const malformed = await browser.newContext({viewport: {width: 1440, height: 932}, reducedMotion: "reduce"});
  try {
    const page = await initial.newPage();
    const diagnostics = await prepare(page);
    await chooseTheme(page, "Tzeentch");
    assert.equal(await page.locator("header[data-warhammer-variant='tzeentch'][data-v146-construction='industrial']").count(), 1, "a missing construction preference defaults to Industrial once the v146 theme is selected");
    await chooseConstructionWithKeyboard(page, "Gothic");
    await closeChooser(page);
    await page.reload({waitUntil: "domcontentloaded"});
    await page.getByRole("button", {name: /Choose theme.*current:\s*Tzeentch/i}).waitFor({state: "visible"});
    assert.equal(await page.locator("header[data-warhammer-variant='tzeentch'][data-v146-construction='gothic']").count(), 1, "the keyboard-selected construction survives reload without changing the selected theme");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    for (const construction of ["Gothic", "Industrial", "Armor"]) {
      if (construction !== "Gothic") {
        await chooseConstructionWithKeyboard(page, construction);
        await closeChooser(page);
      }
      assert.equal(await page.locator(`header[data-warhammer-variant='tzeentch'][data-v146-construction='${construction.toLowerCase()}']`).count(), 1, `${construction} is selected through the public construction controls before measurement`);
      for (const width of [390, 430, 461, 834, 876, 900, 945, 1366, 1440]) {
        await page.setViewportSize({width, height: 932}); await settle(page);
        const filters = page.getByRole("button", {name: "Filters", exact: true});
        if (await filters.isVisible() && await filters.getAttribute("aria-expanded") === "false") await filters.click();
        for (const label of ["Easy", "Medium", "Hard"]) {
          const choice = page.locator("[aria-label='Task filters']").getByRole("button", {name: label, exact: true});
          assert.equal(await choice.count(), 1, `${construction} ${width}px exposes one live ${label} difficulty control`);
          const metrics = await choice.evaluate((button, label) => {
            const box = button.getBoundingClientRect();
            const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.textContent.trim() === label) {
              const range = document.createRange(); range.selectNodeContents(node);
              const text = range.getBoundingClientRect();
              return {box: {left: box.left, right: box.right, top: box.top, bottom: box.bottom}, text: {left: text.left, right: text.right, top: text.top, bottom: text.bottom}};
            }
            throw new Error(`missing visible ${label} text node`);
          }, label);
          assert.ok(metrics.text.left >= metrics.box.left - 1 && metrics.text.right <= metrics.box.right + 1, `${construction} ${width}px ${label} text stays inside its real difficulty control`);
          assert.ok(Math.abs((metrics.text.top + metrics.text.bottom) / 2 - (metrics.box.top + metrics.box.bottom) / 2) <= 2, `${construction} ${width}px ${label} text is vertically centered in its real difficulty control`);
        }
        if (await filters.isVisible() && await filters.getAttribute("aria-expanded") === "true") await filters.click();
      }
    }
    assertDiagnostics(diagnostics);

    await malformed.addInitScript(key => localStorage.setItem(key, "unsupported"), constructionStorageKey);
    const malformedPage = await malformed.newPage();
    const malformedDiagnostics = await prepare(malformedPage);
    await chooseTheme(malformedPage, "Tzeentch");
    assert.equal(await malformedPage.locator("header[data-warhammer-variant='tzeentch'][data-v146-construction='industrial']").count(), 1, "a malformed construction preference uses Industrial rather than an invented style");
    assertDiagnostics(malformedDiagnostics);
  } finally { await initial.close(); await malformed.close(); await browser.close(); }
});
