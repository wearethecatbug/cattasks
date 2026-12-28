"use strict";

const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

// Public browser contract: no product import or actor inspection. The only
// supplied data is an inert catalogue fixture and approved idle-sheet bytes.
const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:44009";
const tyranidAtlasPath = "/cattasks/themes/shared/tyranid/tyranid-all-actions-v3.png";
const catalogue = {version: 1, tasks: [{id: "contract-fixture", title: "Contract fixture", description: "Inert fixture", entryPoint: "echo", difficulty: "easy", topic: "Strings", examples: [], starterCode: "", tests: []}]};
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

async function prepare(page, theme, motion) {
  await page.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalogue)}));
  await installPaintProbe(page);
  await page.addInitScript(({theme, motion}) => {
    const seed = (key, value) => {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    };
    seed("cattasks-theme", theme.toLowerCase());
    seed("cattasks-ambient-motion", String(motion));
    seed("cattasks-header-construction", "armor");
  }, {theme, motion});
  await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
  await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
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
