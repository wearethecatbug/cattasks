"use strict";

const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

// Public browser contract: no product import or actor inspection. The only
// supplied data is an inert catalogue fixture and approved idle-sheet bytes.
const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:44009";
const tyranidAtlasPath = "/cattasks/themes/shared/tyranid/tyranid-all-actions-v3.png";
const fixtureTitle = "Contract fixture";
const echo = "function echo(value) { return value; }";
const catalogue = {version: 1, tasks: [{
  id: "contract-fixture",
  title: fixtureTitle,
  description: "Inert fixture",
  entryPoint: "echo",
  starterCode: echo,
  solution: echo,
  tests: [{args: ["fixture"], expected: "fixture"}],
}]};
const pairs = {Khorne: ["juggernaut", "scorpion"], Nurgle: ["puzan", "mokhovik"], Slaanesh: ["fiend", "moth"], Tzeentch: ["familiar", "screamer"]};
const idleHashes = {
  "/cattasks/ambient/khorne/juggernaut/idle.png": "cfbe1dd2423b402f4bcce79f7ced622f8d9371ec8412bf1f9941350633b3e00a",
  "/cattasks/ambient/khorne/scorpion/idle.png": "92d09986ce4fbcbcba96d436470da8ce071e01ca102f9f6c4d0a6a9c4b2819d0",
  "/cattasks/ambient/nurgle/puzan/idle.png": "ac5866e5f4f3d817a38e55180af8d0d152fcfba4ddf76e43c4a90877bab67d0f",
  "/cattasks/ambient/nurgle/mokhovik/idle.png": "f6cad3e3d843714a6f56258b52eb5aa5ef4f2701b49fc9dab2f61781c089eafe",
  "/cattasks/ambient/slaanesh/fiend/idle.png": "0de3d7582a7a46aeeefab38dfe384d7062d1a29416208fb55ffe245152eb4e17",
  "/cattasks/ambient/slaanesh/moth/idle.png": "9ac609fdee187e9baf20ef0ef5ae63590475882a36a32c128223ae0cf9816696",
  "/cattasks/ambient/tzeentch/familiar/idle.png": "8f6f4460bca053257b63e1787f4cb37041872da6b45709e248f90b6c2469ed7c",
  "/cattasks/ambient/tzeentch/screamer/idle.png": "f9f48bb3f17ca809c4ce22c23ebbe2dc0b218554456315817b077c4d50173994",
};

function idlePaths(theme) { return pairs[theme].map(species => `/cattasks/ambient/${theme.toLowerCase()}/${species}/idle.png`); }

function installPaintProbe(page) {
  return page.addInitScript(() => {
    window.__ambientPaints = [];
    const sample = gl => {
      if (!gl.canvas?.closest?.("[data-cattasks-ambient]")) return;
      const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
      if (!width || !height) return;
      const pixels = new Uint8Array(width * height * 4);
      // Synchronous observation is intentional: async sampling sees a clear.
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      // A side-local signature proves that only the permitted actor changes
      // without classifying artwork pixels or inspecting Pixi internals.
      const sides = [{box: null, ink: 0, signature: 0}, {box: null, ink: 0, signature: 0}];
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 4, alpha = pixels[offset + 3];
        if (alpha < 4) continue;
        const side = sides[x >= width / 2 ? 1 : 0];
        side.ink += 1; side.signature = (Math.imul(side.signature, 31) + alpha * 257 + pixels[offset]) | 0;
        if (!side.box) side.box = [x, y, x + 1, y + 1];
        else { side.box[0] = Math.min(side.box[0], x); side.box[1] = Math.min(side.box[1], y); side.box[2] = Math.max(side.box[2], x + 1); side.box[3] = Math.max(side.box[3], y + 1); }
      }
      const scale = width / innerWidth;
      window.__ambientPaints.push({at: performance.now(), sides: sides.map(side => ({ink: side.ink, signature: side.signature, box: side.box && [side.box[0] / scale, (height - side.box[3]) / scale, side.box[2] / scale, (height - side.box[1]) / scale]}))});
      if (window.__ambientPaints.length > 80) window.__ambientPaints.shift();
    };
    for (const proto of [WebGLRenderingContext.prototype, WebGL2RenderingContext.prototype]) for (const method of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
      const original = proto[method];
      if (original) proto[method] = function (...args) { const result = original.apply(this, args); sample(this); return result; };
    }
  });
}

function installRenderBudgetProbe(page) {
  return page.addInitScript(() => {
    const observations = window.__renderBudget = {pet: [], ambient: []};
    const contexts = new WeakMap();
    const state = gl => {
      if (!contexts.has(gl)) contexts.set(gl, {target: null, color: true, scissor: false, host: null, lastSample: -Infinity});
      const context = contexts.get(gl);
      // Keep attribution if teardown detaches a canvas before a stale callback.
      if (gl.canvas?.closest?.("[data-pet-renderer='tyranid']")) context.host = "pet";
      else if (gl.canvas?.closest?.("[data-cattasks-ambient]")) context.host = "ambient";
      return context;
    };
    for (const prototype of [WebGLRenderingContext.prototype, WebGL2RenderingContext.prototype]) {
      const wrap = (method, observe) => {
        if (!Object.hasOwn(prototype, method)) return;
        const native = prototype[method];
        prototype[method] = function (...args) {
          const result = native.apply(this, args);
          observe(this, ...args);
          return result;
        };
      };
      wrap("bindFramebuffer", (gl, target, buffer) => { if (target !== gl.READ_FRAMEBUFFER) state(gl).target = buffer; });
      wrap("colorMask", (gl, ...channels) => { state(gl).color = channels.some(Boolean); });
      wrap("enable", (gl, capability) => { if (capability === gl.SCISSOR_TEST) state(gl).scissor = true; });
      wrap("disable", (gl, capability) => { if (capability === gl.SCISSOR_TEST) state(gl).scissor = false; });
      wrap("clear", (gl, mask) => {
        const {host, target, color, scissor} = state(gl);
        if (host && target === null && color && !scissor && (mask & gl.COLOR_BUFFER_BIT)) {
          observations[host].push({at: performance.now(), kind: "clear"});
        }
      });
      for (const method of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
        wrap(method, gl => {
          const render = state(gl);
          if (!render.host || render.target !== null || !render.color) return;
          const at = performance.now();
          observations[render.host].push({at, kind: "draw"});
          const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
          if (!width || !height || render.pending || (width === render.sampleWidth && at - render.lastSample < 100)) return;
          render.pending = true;
          // Observe the completed color pass before the compositor can clear it.
          queueMicrotask(() => {
            render.pending = false;
            if (render.target !== null) return;
            const pixels = new Uint8Array(width * height * 4);
            gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            const sides = [{ink: 0, hash: 0}, {ink: 0, hash: 0}];
            for (let i = 0; i < pixels.length; i += 4) {
              const alpha = pixels[i + 3];
              if (alpha < 4) continue;
              const side = sides[(i / 4) % width >= width / 2 ? 1 : 0];
              side.ink++;
              side.hash = Math.imul(side.hash ^ i ^ pixels[i] ^ (pixels[i + 1] << 8) ^ (pixels[i + 2] << 16) ^ (alpha << 24), 16777619);
            }
            if (sides.every(side => side.ink <= 80)) return;
            render.lastSample = at;
            render.sampleWidth = width;
            observations[render.host].push({at, kind: "paint", sides, width});
          });
        });
      }
    }
  });
}

async function renderMark(page) {
  return page.evaluate(() => performance.now());
}

async function waitForBudgetPaint(page, host, after, width, bothSides = false) {
  try {
    await page.waitForFunction(({host, after, width, bothSides}) => window.__renderBudget[host].some(event =>
      event.kind === "paint" && event.at >= after && (width === undefined || event.width === width)
      && (!bothSides || event.sides.every(side => side.ink > 80))),
    {host, after, width, bothSides}, {timeout: 12_000});
  } catch (error) {
    const observed = await page.evaluate(({host, after}) => window.__renderBudget[host]
      .filter(event => event.kind === "paint" && event.at >= after).slice(-5), {host, after});
    assert.fail(`${host} ${width ?? "local"} did not paint the expected composition. ${error.message} Recent paints: ${JSON.stringify(observed)}`);
  }
}

async function renderBudget(page, host, from, duration) {
  return page.evaluate(async ({host, from, duration}) => {
    const end = duration === undefined ? performance.now() : from + duration;
    while (performance.now() < end) await new Promise(resolve => setTimeout(resolve, Math.ceil(end - performance.now())));
    const events = window.__renderBudget[host].filter(event => event.at >= from && event.at < end);
    const paints = events.filter(event => event.kind === "paint");
    const signatures = paints.map(paint => paint.sides.map(side => side.hash).join("/"));
    return {
      elapsed: end - from,
      clears: events.filter(event => event.kind === "clear").length,
      colorDrawCalls: events.filter(event => event.kind === "draw").length,
      paintSamples: paints.length,
      poseChanges: signatures.slice(1).filter((signature, index) => signature !== signatures[index]).length,
      distinctSidePaints: [0, 1].map(side => new Set(paints.map(paint => paint.sides[side].hash)).size),
    };
  }, {host, from, duration});
}

function monitor(page) {
  const seen = {responses: new Map(), requests: [], images: [], tyranidAtlas: [], errors: []};
  page.on("console", message => { if (message.type() === "error") seen.errors.push(`console: ${message.text()}`); });
  page.on("pageerror", error => seen.errors.push(`pageerror: ${error.message}`));
  page.on("requestfailed", request => seen.errors.push(`requestfailed: ${request.url()} ${request.failure()?.errorText || "unknown"}`));
  page.on("request", request => { const path = new URL(request.url()).pathname; if (path.startsWith("/cattasks/ambient/")) seen.requests.push(path); });
  page.on("response", response => {
    const path = new URL(response.url()).pathname;
    if (response.status() >= 400) seen.errors.push(`http: ${response.request().method()} ${response.url()} ${response.status()}`);
    if (path.startsWith("/cattasks/") && response.headers()["content-type"]?.startsWith("image/")) seen.images.push(response);
    if (path.startsWith("/cattasks/ambient/")) seen.responses.set(path, response);
    if (path === tyranidAtlasPath) seen.tyranidAtlas.push(response);
  });
  return seen;
}

async function prepare(page, theme, motion, {construction = "armor", probe = installPaintProbe} = {}) {
  await page.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalogue)}));
  await probe(page);
  await page.addInitScript(({theme, motion, construction}) => {
    const seed = (key, value) => {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    };
    seed("cattasks-theme", theme.toLowerCase());
    seed("cattasks-ambient-motion", String(motion));
    seed("cattasks-header-construction", construction);
  }, {theme, motion, construction});
  const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
  assert.equal(response?.status(), 200, "the isolated dashboard responds with HTTP 200");
  await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
  await page.getByRole("heading", {name: fixtureTitle, exact: true}).waitFor({state: "visible", timeout: 12_000});
  await page.locator(".monaco-editor").first().waitFor({state: "visible"});
}

async function openAppearance(page) {
  await page.getByRole("button", {name: /Choose theme.*current:/i}).click();
  return page.getByRole("button", {name: "Motion", exact: true});
}
async function setMotionWithChooser(page, wanted) {
  const control = await openAppearance(page);
  if ((await control.getAttribute("aria-pressed")) !== String(wanted)) await control.click();
  assert.equal(await control.getAttribute("aria-pressed"), String(wanted), "the real chooser reports the requested Motion state");
  await page.keyboard.press("Escape");
}
async function waitForFreshPaint(page) {
  await page.evaluate(() => { window.__ambientPaints = []; });
  return waitForClearedPaint(page);
}
async function waitForClearedPaint(page) {
  await page.waitForFunction(() => (window.__ambientPaints || []).some(paint => paint.sides.every(side => side.box && side.ink > 80)), undefined, {timeout: 12_000});
  return page.evaluate(() => window.__ambientPaints.find(paint => paint.sides.every(side => side.box && side.ink > 80)));
}
async function waitForStableMotion(page, first) {
  await page.waitForFunction(first => {
    const samples = (window.__ambientPaints || []).filter(paint => paint.at > first.at && paint.sides.every(side => side.box && side.ink > 80));
    return samples.length >= 5
      && samples.at(-1).at - samples[0].at >= 250
      && samples.some(paint => paint.sides[0].signature !== first.sides[0].signature)
      && samples.every(paint => paint.sides[1].signature === first.sides[1].signature);
  }, first, {timeout: 12_000});
}
async function waitForTyranidAtlasResponse(page, seen, after) {
  const deadline = Date.now() + 12_000;
  while (seen.tyranidAtlas.length <= after && Date.now() < deadline) await page.waitForTimeout(25);
  assert.ok(seen.tyranidAtlas.length > after, "scrolling to Feed receives the exact Tyranid atlas response");
  const response = seen.tyranidAtlas.at(-1);
  await response.finished();
  assert.equal(response.status(), 200, "scrolling to Feed completes the exact Tyranid atlas response before the next scroll");
}
async function assertApprovedIdleSheets(seen, theme) {
  const expected = idlePaths(theme).sort();
  assert.deepEqual([...seen.requests].sort(), expected, `${theme}: every requested Chaos asset is an approved idle sheet`);
  assert.deepEqual([...seen.responses.keys()].sort(), expected, `${theme}: no action or turn sheet is requested`);
  for (const path of expected) {
    const response = seen.responses.get(path);
    assert.equal(response.status(), 200, `${theme}: ${path} succeeds`);
    assert.equal(createHash("sha256").update(await response.body()).digest("hex"), idleHashes[path], `${theme}: ${path} has approved idle-sheet bytes`);
  }
}
async function geometry(page, paint) {
  return page.evaluate(paint => {
    const workspace = document.querySelector("[data-cattasks-workspace-content]").getBoundingClientRect();
    const ambient = document.querySelector("[data-cattasks-ambient]");
    return {
      gutters: [workspace.left, innerWidth - workspace.right],
      directionalGaps: [workspace.left - paint.sides[0].box[2], paint.sides[1].box[0] - workspace.right],
      pointerEvents: getComputedStyle(ambient).pointerEvents,
    };
  }, paint);
}
async function assertSuppressed(page, seen, label) {
  await page.waitForFunction(() => !document.querySelector("[data-cattasks-ambient] canvas"), undefined, {timeout: 12_000});
  assert.equal(seen.requests.length, 0, `${label}: no Chaos asset download`);
}

async function assertMotionSuppressedAtWidth(browser, width, reducedMotion, motion) {
  const context = await browser.newContext({viewport: {width, height: 900}, reducedMotion});
  try {
    const page = await context.newPage();
    const seen = monitor(page);
    await prepare(page, "Khorne", motion);
    await assertSuppressed(page, seen, `${width}/${reducedMotion}/Motion=${motion}`);
    assert.deepEqual(seen.errors, [], `${width}/${reducedMotion}/Motion=${motion}: diagnostics remain clean`);
  } finally { await context.close(); }
}

test("themed creature action sheets are real, byte-identified, route-safe and Motion-controlled", {timeout: 150_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    for (const theme of Object.keys(pairs)) {
      const context = await browser.newContext({viewport: {width: 1799, height: 900}, reducedMotion: "no-preference"});
      try {
        const page = await context.newPage(), seen = monitor(page);
        await prepare(page, theme, true);
        const first = await waitForFreshPaint(page), observed = await geometry(page, first);
        assert.deepEqual(observed.gutters.map(value => Math.round(value * 10) / 10), [99.5, 99.5], `${theme}: real side gutters at 1799x900`);
        assert.ok(observed.directionalGaps.every(value => value >= 16), `${theme}: both signed directional gaps stay 16px clear of workspace`);
        assert.equal(observed.pointerEvents, "none", `${theme}: decorative layer cannot intercept pointer input`);
        await assertApprovedIdleSheets(seen, theme);
        await waitForStableMotion(page, first);
        seen.requests.length = 0;
        await page.getByRole("button", {name: "All tasks", exact: true}).click();
        await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
        await assertSuppressed(page, seen, `${theme}: catalogue route while Motion is on`);
        await page.getByRole("button", {name: "Back to task", exact: true}).click();
        await page.locator(".monaco-editor").first().waitFor({state: "visible"});
        const resumed = await waitForFreshPaint(page);
        await waitForStableMotion(page, resumed);
        const feed = page.getByRole("button", {name: "Feed pet", exact: true});
        const atlasesBeforeFeedScroll = seen.tyranidAtlas.length;
        await feed.scrollIntoViewIfNeeded();
        await waitForTyranidAtlasResponse(page, seen, atlasesBeforeFeedScroll);
        await page.locator("[data-pet-renderer] canvas").waitFor({state: "visible"});
        await feed.focus();
        assert.equal(await feed.evaluate(button => button === document.activeElement), true, `${theme}: Feed is the focused keyboard target`);
        await page.keyboard.press("Enter");
        await page.locator('[data-pet="food"]').first().waitFor({state: "attached"});
        assert.equal(await feed.evaluate(button => button === document.activeElement), true, `${theme}: Feed keeps focus after its queued keyboard action`);
        await setMotionWithChooser(page, false);
        await page.waitForFunction(() => localStorage.getItem("cattasks-ambient-motion") === "false");
        seen.requests.length = 0;
        await page.reload({waitUntil: "domcontentloaded"});
        await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
        await assertSuppressed(page, seen, `${theme}: persisted Motion off`);
        await page.evaluate(() => { window.__ambientPaints = []; });
        await setMotionWithChooser(page, true);
        assert.equal(await page.evaluate(() => localStorage.getItem("cattasks-ambient-motion")), "true", `${theme}: Motion on persists before resumed rendering`);
        const restarted = await waitForClearedPaint(page);
        await waitForStableMotion(page, restarted);
        assert.deepEqual(seen.errors, [], `${theme}: browser diagnostics remain clean`);
      } finally { await context.close(); }
    }
    for (const width of [430, 599, 600, 899]) await assertMotionSuppressedAtWidth(browser, width, "no-preference", true);
    for (const width of [900, 1151, 1360, 1440, 1600]) await assertMotionSuppressedAtWidth(browser, width, "no-preference", true);
    await assertMotionSuppressedAtWidth(browser, 1799, "reduce", true);
    await assertMotionSuppressedAtWidth(browser, 1799, "no-preference", false);
  } finally { await browser.close(); }
});

test("Khorne Tyranid paints its idle poses without redrawing offscreen", {timeout: 45_000}, async report => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 700, height: 900}, deviceScaleFactor: 1, reducedMotion: "no-preference"});
  try {
    const page = await context.newPage(), seen = monitor(page);
    await prepare(page, "Khorne", true, {probe: installRenderBudgetProbe});
    const strip = page.getByLabel("Pet feeding strip", {exact: true});
    const canvas = strip.locator("[data-pet-renderer='tyranid'] canvas");
    const entry = await renderMark(page);
    await strip.getByRole("button", {name: "Feed pet", exact: true}).scrollIntoViewIfNeeded();
    await canvas.waitFor({state: "visible"});
    await waitForBudgetPaint(page, "pet", entry);
    const state = () => strip.getAttribute("data-pet-state");
    assert.equal(await state(), "idle", "the visible painted pet enters the idle measurement without a queued meal");
    const idleStart = await renderMark(page);
    const idle = await renderBudget(page, "pet", idleStart, 5000);
    assert.equal(await state(), "idle", "the pet remains idle throughout the measured window");

    const exit = await renderMark(page);
    await page.evaluate(() => window.scrollTo({top: 0, behavior: "instant"}));
    await page.waitForFunction(() => document.querySelector("[aria-label='Pet feeding strip']")?.getBoundingClientRect().top >= innerHeight);
    await canvas.waitFor({state: "detached"});
    const offscreenStart = await renderMark(page);
    const offscreen = await renderBudget(page, "pet", offscreenStart, 5000);
    const reentry = await renderMark(page);
    await strip.getByRole("button", {name: "Feed pet", exact: true}).scrollIntoViewIfNeeded();
    await canvas.waitFor({state: "visible"});
    await waitForBudgetPaint(page, "pet", reentry);
    const entryPaint = await renderBudget(page, "pet", entry, idleStart - entry);
    const exitPaint = await renderBudget(page, "pet", exit, offscreenStart - exit);
    const reentryPaint = await renderBudget(page, "pet", reentry);
    report.diagnostic(JSON.stringify({host: "Tyranid", viewport: [700, 900], dpr: 1, entryPaint, idle, exitPaint, offscreen, reentryPaint}));
    assert.ok(idle.poseChanges >= 16 && idle.poseChanges <= 21, "the 260ms idle animation changes visible pose about nineteen times in five seconds");
    assert.equal(offscreen.clears, 0, "the detached pet canvas makes no offscreen color clears");
    assert.equal(offscreen.colorDrawCalls, 0, "the detached pet canvas makes no offscreen draw calls");
    assert.ok(reentryPaint.clears > 0 && reentryPaint.paintSamples > 0, "viewport re-entry makes a new clear and visible paint");
    assert.deepEqual(seen.errors, [], "browser diagnostics remain clean");
    assert.ok(idle.clears >= idle.poseChanges && idle.clears <= idle.poseChanges + 2, "visible pose changes explain the default-framebuffer clears, with up to two sampling-boundary poses");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Tzeentch Industrial paints only eligible idle frames at its three viewport widths", {timeout: 55_000}, async report => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1600, height: 900}, deviceScaleFactor: 1, reducedMotion: "no-preference"});
  try {
    const page = await context.newPage(), seen = monitor(page);
    await prepare(page, "Tzeentch", true, {construction: "industrial", probe: installRenderBudgetProbe});
    const host = page.locator("[data-cattasks-ambient]");
    const canvas = host.locator("canvas");
    const assertLayout = async width => {
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), [width, 900, 1]);
      assert.equal(await page.locator("[data-cattasks-page]").first().getAttribute("data-cattasks-theme"), "tzeentch");
      assert.equal(await page.locator("[data-v146-header]").getAttribute("data-v146-construction"), "industrial");
      assert.equal(await host.count(), 1, "the observable ambient layer exists at each width");
    };
    await assertLayout(1600);
    await canvas.waitFor({state: "visible"});
    await waitForBudgetPaint(page, "ambient", 0, 1600, true);
    await assertApprovedIdleSheets(seen, "Tzeentch");
    const auditedSurface = await host.evaluate(() => {
      const workspace = document.querySelector("[data-cattasks-workspace-content]").getBoundingClientRect();
      return {gutters: [workspace.left, innerWidth - workspace.right]};
    });
    const auditedStart = await renderMark(page);
    const audited = await renderBudget(page, "ambient", auditedStart, 5000);

    const expand = await renderMark(page);
    await page.setViewportSize({width: 1799, height: 900});
    await assertLayout(1799);
    await canvas.waitFor({state: "visible"});
    await waitForBudgetPaint(page, "ambient", expand, 1799, true);
    await assertApprovedIdleSheets(seen, "Tzeentch");
    const movingStart = await renderMark(page);
    const moving = await renderBudget(page, "ambient", movingStart, 5000);

    const widen = await renderMark(page);
    await page.setViewportSize({width: 1920, height: 900});
    await assertLayout(1920);
    await canvas.waitFor({state: "visible"});
    await waitForBudgetPaint(page, "ambient", widen, 1920, true);
    const staticStart = await renderMark(page);
    const still = await renderBudget(page, "ambient", staticStart, 5000);
    assert.equal(await canvas.count(), 1, "the static scene retains its painted host");
    const expansionPaint = await renderBudget(page, "ambient", expand, movingStart - expand);
    const wideningPaint = await renderBudget(page, "ambient", widen, staticStart - widen);
    report.diagnostic(JSON.stringify({host: "Ambient", viewports: [[1600, 900], [1799, 900], [1920, 900]], dpr: 1, auditedSurface, audited, expansionPaint, moving, wideningPaint, still}));
    const movingWindows = [[1600, audited], [1799, moving]];
    for (const [width, sample] of movingWindows) {
      assert.ok(sample.poseChanges > 10 && sample.distinctSidePaints[0] > 1, `${width}px moving actor changes actual framebuffer pixels repeatedly`);
      assert.equal(sample.distinctSidePaints[1], 1, `${width}px sibling retains its static pose`);
    }
    assert.ok(wideningPaint.clears > 0 && wideningPaint.paintSamples > 0, "resizing to the static width produces a real recompose");
    assert.equal(still.clears, 0, "the settled wide static scene makes no superfluous color clears");
    assert.equal(still.colorDrawCalls, 0, "the settled wide static scene makes no superfluous draw calls");
    assert.deepEqual(seen.errors, [], "browser diagnostics remain clean");
    assert.deepEqual(movingWindows.filter(([, sample]) => sample.clears < sample.poseChanges || sample.clears > 81)
      .map(([width, sample]) => ({width, clears: sample.clears, poseChanges: sample.poseChanges})), [],
    "both moving idle clips use at most 81 passes per five seconds and paint their observed pose changes");
  } finally {
    await context.close();
    await browser.close();
  }
});
