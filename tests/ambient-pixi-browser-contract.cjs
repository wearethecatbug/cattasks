const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

// Independent public-contract oracle for the approved ambient behavior. It
// uses only inert catalogue data and never presses Run Code or Test Code.
const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:44009";
const fixtureModelPath = "/solution-ambient-fixture.js";
const themes = ["Light", "Dark", "Khorne", "Nurgle", "Slaanesh", "Tzeentch"];
const chaosThemes = ["Khorne", "Nurgle", "Slaanesh", "Tzeentch"];
const constructions = ["Industrial", "Gothic", "Armor"];
const beeAtlasPath = "/cattasks/ambient/bee-flight-atlas.webp";
const catbeetleAtlasPaths = [
  "/cattasks/ambient/catbeetle-flight-v2-atlas.webp",
  "/cattasks/ambient/catbeetle-actions-v3.webp",
];
const lightAmbientAtlasPaths = [
  beeAtlasPath,
  ...catbeetleAtlasPaths,
  "/cattasks/ambient/butterfly-copper-atlas.webp",
  "/cattasks/ambient/butterfly-violet-atlas.webp",
];
// Public, approved Nurgle art manifest. These bytes are intentionally checked
// at the browser response boundary, not by reading a production module or a
// Pixi actor. The responsive surface currently paints the two idle sheets.
const nurgleV2Assets = new Map([
  ["/cattasks/ambient/nurgle/puzan/idle.png", "AC5866E5F4F3D817A38E55180AF8D0D152FCFBA4DDF76E43C4A90877BAB67D0F"],
  ["/cattasks/ambient/nurgle/mokhovik/idle.png", "F6CAD3E3D843714A6F56258B52EB5AA5EF4F2701B49FC9DAB2F61781C089EAFE"],
]);
const nurgleV2SheetGeometry = new Map([
  ["/cattasks/ambient/nurgle/puzan/idle.png", {width: 2048, height: 1024, frames: 32, fps: 32}],
  ["/cattasks/ambient/nurgle/mokhovik/idle.png", {width: 2048, height: 1024, frames: 32, fps: 32}],
]);

function pngDimensions(bytes) {
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "approved Nurgle asset remains a PNG sheet");
  assert.equal(bytes.subarray(12, 16).toString("ascii"), "IHDR", "approved Nurgle PNG exposes an IHDR header");
  return {width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20)};
}
const catalog = {version: 1, tasks: [
  {
    id: "ambient-fixture",
    title: "Ambient fixture",
    description: "Inert browser fixture.",
    entryPoint: "echo",
    starterCode: "function echo(value) { return value; }",
    solution: "function echo(value) { return value; }",
    tests: [{args: ["fixture"], expected: "fixture"}],
  },
]};

function diagnosticsFor(page) {
  const diagnostics = {console: [], page: [], request: [], response: [], catalogRequests: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.request.push(request));
  page.on("response", response => {
    if (response.status() >= 400) diagnostics.response.push(`${response.request().method()} ${response.status()} ${response.url()}`);
  });
  return diagnostics;
}

async function prepare(page, fixture = catalog) {
  const diagnostics = diagnosticsFor(page);
  await page.route("**/task-catalog.v1.json", route => {
    diagnostics.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
    return route.fulfill({contentType: "application/json", body: JSON.stringify(fixture)});
  });
  const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
  assert.equal(response?.status(), 200, "the isolated loopback dashboard loads");
  await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
  await page.locator(".monaco-editor").first().waitFor({state: "visible"});
  await page.waitForFunction(path => Boolean(window.monaco?.editor.getModels().find(model => model.uri.path === path)), fixtureModelPath);
  return diagnostics;
}

function assertDiagnostics(diagnostics, expectedCatalogRequests = 1, expectedFailedRequest) {
  assert.deepEqual(diagnostics.console, [], "ambient interaction logs no browser console errors");
  assert.deepEqual(diagnostics.page, [], "ambient interaction raises no page errors");
  const failedRequests = diagnostics.request.filter(request => request !== expectedFailedRequest);
  assert.deepEqual(failedRequests.map(request => `${request.method()} ${request.url()}`), [], "ambient interaction has no unexpected failed requests");
  if (expectedFailedRequest) {
    assert.equal(expectedFailedRequest.failure()?.errorText, "net::ERR_ABORTED", "only the exact controlled request is aborted by the theme handoff");
    assert.equal(diagnostics.request.filter(request => request === expectedFailedRequest).length, 1, "the controlled request reports one exact aborted failure");
  }
  assert.deepEqual(diagnostics.response, [], "ambient interaction has no HTTP errors");
  assert.deepEqual(diagnostics.catalogRequests, Array.from({length: expectedCatalogRequests}, () => `GET ${new URL("/task-catalog.v1.json", baseUrl).href}`), "the isolated catalogue is requested once per real navigation");
}

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
}

function chooser(page) {
  return page.getByRole("button", {name: /Choose theme.*current:/i});
}

async function openChooser(page) {
  const trigger = chooser(page);
  if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
  const appearance = page.getByRole("group", {name: "Appearance", exact: true});
  await appearance.waitFor({state: "visible"});
  return appearance;
}

async function themesGroup(page) {
  const appearance = await openChooser(page);
  const themes = appearance.getByRole("group", {name: "Themes", exact: true});
  await themes.waitFor({state: "visible"});
  return themes;
}

async function chooseTheme(page, name) {
  const group = await themesGroup(page);
  await group.getByRole("button", {name, exact: true}).click();
  await page.waitForFunction(expected => document.querySelector("button[aria-label*='Choose theme']")?.getAttribute("aria-label")?.toLowerCase().includes(`current: ${expected}`), name.toLowerCase());
  await settle(page);
}

async function requestTheme(page, name) {
  const group = await themesGroup(page);
  await group.getByRole("button", {name, exact: true}).click();
  await page.waitForFunction(expected => document.querySelector("button[aria-label*='Choose theme']")?.getAttribute("aria-label")?.toLowerCase().includes(`current: ${expected}`), name.toLowerCase());
}

async function chooseConstruction(page, name) {
  const appearance = await openChooser(page);
  const construction = appearance.getByRole("group", {name: "Header construction", exact: true});
  await construction.waitFor({state: "visible"});
  await construction.getByRole("button", {name, exact: true}).click();
  await page.waitForFunction(expected => document.querySelector("[data-v146-header]")?.getAttribute("data-v146-construction") === expected, name.toLowerCase());
}

async function motionButton(page) {
  const appearance = await openChooser(page);
  const button = appearance.getByRole("button", {name: "Motion", exact: true});
  await button.waitFor({state: "visible"});
  return button;
}

async function expectAmbient(page, theme, state) {
  const host = page.locator("[data-cattasks-ambient]");
  await host.waitFor({state: "attached", timeout: 10_000});
  await page.waitForFunction(({theme: expectedTheme, state: expectedState}) => {
    const node = document.querySelector("[data-cattasks-ambient]");
    return Boolean(node
      && node.getAttribute("data-ambient-state") === expectedState
      && (expectedTheme === undefined || node.getAttribute("data-ambient-theme") === expectedTheme));
  }, {theme, state}, {timeout: 10_000});
  return host;
}

async function expectAmbientTheme(page, theme) {
  const host = page.locator("[data-cattasks-ambient]");
  await host.waitFor({state: "attached", timeout: 10_000});
  await page.waitForFunction(expectedTheme => document.querySelector("[data-cattasks-ambient]")?.getAttribute("data-ambient-theme") === expectedTheme, theme, {timeout: 10_000});
}

async function ambientSurface(page) {
  return page.locator("[data-cattasks-ambient]").evaluate(host => {
    const style = getComputedStyle(host);
    const canvas = host.querySelector("canvas");
    const canvasStyle = canvas ? getComputedStyle(canvas) : null;
    const rect = host.getBoundingClientRect();
    return {
      ariaHidden: host.getAttribute("aria-hidden"),
      state: host.getAttribute("data-ambient-state"),
      theme: host.getAttribute("data-ambient-theme"),
      pointerEvents: style.pointerEvents,
      canvasCount: host.querySelectorAll("canvas").length,
      canvasPointerEvents: canvasStyle?.pointerEvents,
      width: rect.width,
      height: rect.height,
    };
  });
}

async function setModel(page, value) {
  return page.evaluate(({path, nextValue}) => {
    const model = window.monaco?.editor.getModels().find(candidate => candidate.uri.path === path);
    if (!model) throw new Error("ambient fixture Monaco model is unavailable");
    model.setValue(nextValue);
    return model.getValue();
  }, {path: fixtureModelPath, nextValue: value});
}

async function feedWithKeyboard(page) {
  const strip = page.getByLabel("Pet feeding strip", {exact: true});
  const feed = strip.getByRole("button", {name: "Feed pet", exact: true});
  await feed.waitFor({state: "visible"});
  const before = await strip.locator("[data-pet='food']").count();
  await feed.focus();
  await feed.press("Enter");
  await assert.doesNotReject(strip.locator("[data-pet='food']").nth(before).waitFor({state: "attached", timeout: 2_000}));
  assert.equal(await strip.locator("[data-pet='food']").count(), before + 1, "keyboard Feed remains a working semantic control while ambient Motion changes");
}

async function setDocumentVisibility(page, value) {
  await page.evaluate(nextValue => {
    window.__ambientVisibilityRestore ??= () => {
      delete document.visibilityState;
      delete document.hidden;
    };
    Object.defineProperty(document, "visibilityState", {configurable: true, get: () => nextValue});
    Object.defineProperty(document, "hidden", {configurable: true, get: () => nextValue === "hidden"});
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
}

async function restoreDocumentVisibility(page) {
  await page.evaluate(() => {
    window.__ambientVisibilityRestore?.();
    delete window.__ambientVisibilityRestore;
  });
}

test("ambient Motion is persistent, noninteractive, and preserves the real task controls", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    const initialSurface = await ambientSurface(page);
    assert.equal(initialSurface.ariaHidden, "true", "the ambient host is decorative");
    assert.equal(initialSurface.state, "running", "the ambient host reports its live state");
    assert.equal(initialSurface.theme, "light", "the ambient host reports its bound theme");
    assert.equal(initialSurface.pointerEvents, "none", "the ambient host has no pointer ownership");
    assert.equal(initialSurface.canvasCount, 1, "the ambient host owns exactly one canvas");
    assert.equal(initialSurface.canvasPointerEvents, "none", "the ambient canvas has no pointer ownership");
    assert.ok(initialSurface.width > 0 && initialSurface.height > 0, "the ambient canvas occupies a positive rendered geometry");

    const modelValue = "function echo(value) { return `ambient:${value}`; }";
    assert.equal(await setModel(page, modelValue), modelValue, "the real Monaco model accepts inert text before Motion changes");
    await feedWithKeyboard(page);

    const motion = await motionButton(page);
    assert.equal(await motion.getAttribute("aria-pressed"), "true", "Motion initially reports enabled");
    await motion.click();
    assert.equal(await motion.getAttribute("aria-pressed"), "false", "Motion truthfully reports disabled");
    await expectAmbient(page, "light", "paused");
    assert.equal(await page.evaluate(path => window.monaco.editor.getModels().find(model => model.uri.path === path)?.getValue(), fixtureModelPath), modelValue, "Motion does not replace the real Monaco model");
    await feedWithKeyboard(page);

    // Finish the real editor worker startup before testing persistence across a deliberate reload.
    await page.waitForFunction(async path => {
      const monaco = window.monaco;
      const model = monaco?.editor.getModels().find(candidate => candidate.uri.path === path);
      if (!model) return false;
      const connect = await monaco.languages.typescript.getJavaScriptWorker();
      const worker = await connect(model.uri);
      return Array.isArray(await worker.getSyntacticDiagnostics(model.uri.toString()));
    }, fixtureModelPath, {timeout: 10_000});
    await page.reload({waitUntil: "domcontentloaded"});
    await page.locator(".monaco-editor").first().waitFor({state: "visible"});
    await page.waitForFunction(path => Boolean(window.monaco?.editor.getModels().find(model => model.uri.path === path)), fixtureModelPath);
    const persistedMotion = await motionButton(page);
    assert.equal(await persistedMotion.getAttribute("aria-pressed"), "false", "disabled Motion persists through a real reload");
    await expectAmbient(page, "light", "paused");
    await persistedMotion.click();
    await expectAmbient(page, "light", "running");
    assert.equal(await motionButton(page).then(button => button.getAttribute("aria-pressed")), "true", "re-enabled Motion reports its persistent user setting");
    assertDiagnostics(diagnostics, 2);
  } finally {
    await context.close();
    await browser.close();
  }
});

async function observeIdleRootPhaseWrites(page, theme) {
  return page.evaluate(async expectedTheme => {
    const root = document.querySelector(`[data-cattasks-theme="${expectedTheme}"][data-cattasks-page="task"]`);
    const canvas = root?.querySelector("[data-cattasks-ambient] canvas");
    if (!(root instanceof HTMLElement) || !canvas) throw new Error("the active Task ambient canvas is required");

    const properties = ["--cattasks-ambient-pulse", "--cattasks-ambient-pulse-a", "--cattasks-ambient-pulse-b"];
    const style = root.style;
    const {setProperty, removeProperty} = CSSStyleDeclaration.prototype;
    const writes = Object.fromEntries(properties.map(name => [name, 0]));
    const snapshots = new Set();
    CSSStyleDeclaration.prototype.setProperty = function (name, ...args) {
      if (this === style && properties.includes(name)) writes[name]++;
      return setProperty.call(this, name, ...args);
    };
    const control = properties[0];
    const initialValue = style.getPropertyValue(control);
    const initialPriority = style.getPropertyPriority(control);
    try {
      style.setProperty(control, initialValue === "0.123" ? "0.456" : "0.123");
      const observedControlWrites = writes[control];
      if (initialValue) setProperty.call(style, control, initialValue, initialPriority);
      else removeProperty.call(style, control);
      writes[control] = 0;

      let observedFrames = 0;
      const started = performance.now();
      do {
        await new Promise(requestAnimationFrame);
        observedFrames++;
        snapshots.add(JSON.stringify(properties.map(name => style.getPropertyValue(name))));
      } while (performance.now() - started < 600);
      return {observedControlWrites, observedFrames, writes, phaseValues: snapshots.size,
        canvasStayedMounted: canvas.isConnected && canvas.closest("[data-cattasks-theme]") === root};
    } finally {
      CSSStyleDeclaration.prototype.setProperty = setProperty;
    }
  }, theme);
}

test("Light and Dark keep moving on the Task canvas without idle root phase writes", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page, true);
    const diagnostics = await prepare(page);
    for (const theme of ["Light", "Dark"]) {
      await chooseTheme(page, theme);
      await expectAmbient(page, theme.toLowerCase(), "running");
      const audit = await observeIdleRootPhaseWrites(page, theme.toLowerCase());
      assert.equal(audit.observedControlWrites, 1, `${theme} detects a controlled write on the actual Task root`);
      assert.ok(audit.observedFrames >= 3 && audit.canvasStayedMounted, `${theme} observes a live editor and mounted canvas across idle frames`);
      assert.deepEqual(Object.values(audit.writes), [0, 0, 0], `${theme} leaves all three root phase properties alone during idle: ${JSON.stringify(audit.writes)}`);
      assert.equal(audit.phaseValues, 1, `${theme} root phase values remain stable between frames`);

      const frames = await motifSamples(page, 4, 220);
      const footprints = frames.map(frame => theme === "Dark" ? frame.fireflyCores
        : [...frame.bee, ...frame.butterflyCopper, ...frame.butterflyViolet, ...frame.catbeetleAmber]);
      const painted = footprints.filter(footprint => footprint.length > 0);
      assert.ok(painted.length >= 2, `${theme} renders visible ambient life across successive real framebuffer captures`);
      assert.ok(new Set(painted.map(footprint => JSON.stringify(footprint))).size > 1, `${theme} keeps changing the rendered ambient scene`);
    }
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("persisted Dark cold start defers Light ambient atlases until real selection and visible eligibility, then reuses them", {timeout: 60_000}, async report => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1280, height: 900}, deviceScaleFactor: 1, reducedMotion: "no-preference"});
  await context.addInitScript(() => window.localStorage.setItem("cattasks-theme", "dark"));
  const page = await context.newPage();
  const origin = new URL(baseUrl).origin;
  const requests = [], responses = [];
  const isLightAtlas = url => {
    const parsed = new URL(url);
    return parsed.origin === origin && lightAmbientAtlasPaths.includes(parsed.pathname);
  };
  page.on("request", request => {
    if (isLightAtlas(request.url())) requests.push(`${request.method()} ${request.url()}`);
  });
  page.on("response", response => {
    if (isLightAtlas(response.url())) responses.push(`${response.request().method()} ${response.url()} ${response.status()}`);
  });
  const waitForAtlasResponses = paths => paths.map(path => {
    const url = new URL(path, baseUrl).href;
    return page.waitForResponse(response => response.url() === url, {timeout: 10_000});
  });
  const assertAtlasTraffic = (paths, phase) => {
    const expected = paths.map(path => `GET ${new URL(path, baseUrl).href}`).sort();
    const observedRequests = [...requests].sort();
    const observedResponses = [...responses].sort();
    assert.deepEqual(observedRequests, expected, `${phase}: exact cumulative Light atlas requests`);
    assert.deepEqual(observedResponses, expected.map(request => `${request} 200`), `${phase}: exact cumulative successful Light atlas responses`);
    report.diagnostic(JSON.stringify({phase, requests: observedRequests, responses: observedResponses}));
  };
  try {
    await installAmbientFramebufferProbe(page, true);
    const diagnostics = await prepare(page);
    await expectAmbient(page, "dark", "running");
    // Let an accidental effect or preload reveal itself after Dark hydration.
    await page.waitForTimeout(400);
    assertAtlasTraffic([], "persisted Dark cold start");

    const firstLightPaths = lightAmbientAtlasPaths.filter(path => !catbeetleAtlasPaths.includes(path));
    await Promise.all([...waitForAtlasResponses(firstLightPaths), chooseTheme(page, "Light")]);
    await expectAmbient(page, "light", "running");
    const firstLightFrames = await motifSamples(page, 4, 120);
    for (const frame of firstLightFrames) {
      assert.deepEqual([frame.bufferWidth, frame.bufferHeight], [1280, 900], "the first Light selection paints on the 1280px Task canvas");
      assert.equal(catbeetleCandidates(frame).length, 0, "1280px Light omits catbeetle paint");
    }
    assert.ok(firstLightFrames.some(frame => frame.bee.length || frame.butterflyCopper.length || frame.butterflyViolet.length), "1280px Light paints eligible ambient life");
    assertAtlasTraffic(firstLightPaths, "first Light selection at 1280px");

    await Promise.all([...waitForAtlasResponses(catbeetleAtlasPaths), page.setViewportSize({width: 1440, height: 900})]);
    await expectAmbient(page, "light", "running");
    const expanded = await waitForCatbeetlePaint(page, 1440);
    assert.equal(expanded.bufferHeight, 900, "the catbeetle paints on the expanded Task canvas");
    assertAtlasTraffic(lightAmbientAtlasPaths, "Light expanded to 1440px with catbeetle paint");

    await chooseTheme(page, "Dark");
    await expectAmbient(page, "dark", "running");
    await chooseTheme(page, "Light");
    await expectAmbient(page, "light", "running");
    await waitForCatbeetlePaint(page, 1440);
    await page.waitForTimeout(400);
    assertAtlasTraffic(lightAmbientAtlasPaths, "Light restored at 1440px with catbeetle paint");
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("static Chaos pending idle sheet never suppresses a real Light or Dark handoff", {timeout: 60_000}, async () => {
  // The left Juggernaut sheet keeps the pending Khorne canvas hidden through
  // chooser open, unlike the right Scorpion sheet which is suppressed early.
  const heldIdlePath = "/cattasks/ambient/khorne/juggernaut/idle.png";
  for (const nextTheme of ["Light", "Dark"]) {
    const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
    const context = await browser.newContext({viewport: {width: 1920, height: 900}, reducedMotion: "no-preference"});
    const page = await context.newPage();
    let heldRoute;
    let signalHeld;
    let releaseHeld;
    let settleHeld;
    const held = new Promise(resolve => { signalHeld = resolve; });
    const released = new Promise(resolve => { releaseHeld = resolve; });
    const settled = new Promise(resolve => { settleHeld = resolve; });
    try {
      await page.route(`**${heldIdlePath}`, async route => {
        heldRoute = route;
        signalHeld();
        try {
          await released;
          await route.continue();
        } catch (error) {
          const request = route.request();
          assert.equal(request.method(), "GET", "only the controlled Khorne idle GET may be cancelled");
          assert.equal(new URL(request.url()).pathname, heldIdlePath, "only the exact controlled Khorne idle route may be cancelled");
          assert.equal(request.failure()?.errorText, "net::ERR_ABORTED", `the controlled Khorne idle request may only be cancelled by the theme handoff: ${error.message}`);
        } finally {
          settleHeld();
        }
      });
      await page.addInitScript(() => {
        window.localStorage.setItem("cattasks-theme", "khorne");
      });
      await installAmbientFramebufferProbe(page);
      const diagnostics = await prepare(page);
      await Promise.race([
        held,
        page.waitForTimeout(10_000).then(() => assert.fail("1920px Khorne requests the exact idle sheet before the handoff")),
      ]);
      await expectAmbientTheme(page, "khorne");
      await page.waitForFunction(() => {
        const canvas = document.querySelector("[data-cattasks-ambient] canvas");
        return Boolean(canvas && getComputedStyle(canvas).visibility === "hidden");
      }, undefined, {timeout: 10_000});
      assert.ok(heldRoute, "the test holds exactly the requested Khorne idle response");

      await chooseTheme(page, nextTheme);
      await expectAmbient(page, nextTheme.toLowerCase(), "running");
      await page.waitForFunction(() => {
        const canvas = document.querySelector("[data-cattasks-ambient] canvas");
        return Boolean(canvas && getComputedStyle(canvas).visibility === "visible");
      }, undefined, {timeout: 10_000});
      assert.ok(await renderedAmbientFrame(page), `1920px ${nextTheme} paints after the new bound theme becomes visible`);

      releaseHeld();
      await Promise.race([
        settled,
        page.waitForTimeout(10_000).then(() => assert.fail("the held Khorne request settles during controlled cleanup")),
      ]);
      await page.evaluate(async () => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      });
      await expectAmbient(page, nextTheme.toLowerCase(), "running");
      assert.equal(await page.locator("[data-cattasks-ambient] canvas").evaluate(canvas => getComputedStyle(canvas).visibility), "visible", `released Khorne work cannot re-hide the active ${nextTheme} canvas`);
      assert.ok(await renderedAmbientFrame(page), `released Khorne work cannot suppress later ${nextTheme} rendering`);
      assertDiagnostics(diagnostics, 1, heldRoute.request());
    } finally {
      releaseHeld?.();
      if (heldRoute) await settled;
      await page.unroute(`**${heldIdlePath}`);
      await context.close();
      await browser.close();
    }
  }
});

test("ambient binds the current theme, respects reduced and controlled hidden states, and stays behind real controls", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1280, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of themes) {
      await chooseTheme(page, theme);
      await expectAmbientTheme(page, theme.toLowerCase());
      await expectAmbient(page, theme.toLowerCase(), chaosThemes.includes(theme) ? "paused" : "running");
    }
    for (const theme of chaosThemes) {
      await chooseTheme(page, theme);
      for (const construction of constructions) await chooseConstruction(page, construction);
      await expectAmbientTheme(page, theme.toLowerCase());
    }

    await requestTheme(page, "Nurgle");
    await requestTheme(page, "Tzeentch");
    await expectAmbientTheme(page, "tzeentch");

    await chooseTheme(page, "Khorne");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    await expectAmbientTheme(page, "khorne");
    assert.equal((await ambientSurface(page)).canvasCount, 0, "catalogue mode does not retain an ambient canvas solely to report a running state");
    const pointOwners = await page.evaluate(() => {
      const targets = [
        document.querySelector("button[aria-label='Back to task']"),
        document.querySelector("[aria-label='Task filters']"),
      ].filter(Boolean);
      return targets.map(target => {
        const box = target.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return {belongsToTarget: Boolean(hit && (hit === target || target.contains(hit))), target: target.getAttribute("aria-label")};
      });
    });
    assert.ok(pointOwners.length === 2 && pointOwners.every(owner => owner.belongsToTarget), "ambient never captures the live Back or Filters hit areas");

    await setDocumentVisibility(page, "hidden");
    assert.equal(await motionButton(page).then(button => button.getAttribute("aria-pressed")), "true", "a controlled hidden state pauses effects without rewriting the user setting");
    await setDocumentVisibility(page, "visible");
    assert.equal((await ambientSurface(page)).canvasCount, 0, "restoring visibility does not create a decorative catalogue canvas");
    await restoreDocumentVisibility(page);
    assertDiagnostics(diagnostics);
  } finally {
    await restoreDocumentVisibility(page).catch(() => undefined);
    await context.close();
    await browser.close();
  }

  const reducedBrowser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const reducedContext = await reducedBrowser.newContext({viewport: {width: 1280, height: 900}, reducedMotion: "reduce"});
  const reducedPage = await reducedContext.newPage();
  try {
    const diagnostics = await prepare(reducedPage);
    await expectAmbient(reducedPage, "light", "paused");
    assert.equal((await ambientSurface(reducedPage)).canvasCount, 1, "reduced motion retains one paused public canvas without animating it");
    const setting = await motionButton(reducedPage);
    assert.equal(await setting.getAttribute("aria-pressed"), "true", "reduced motion pauses effects without changing the user's enabled setting");
    assertDiagnostics(diagnostics);
  } finally {
    await reducedContext.close();
    await reducedBrowser.close();
  }
});

// This observes the composited WebGL framebuffer at the canvas boundary.  It
// deliberately knows no AmbientController state or route implementation.
async function installAmbientFramebufferProbe(page, captureAfterFrame = false, includeMotifProbe = false, includeNurgleBodyProbe = false, includeButterflyGeometry = false) {
  if (includeButterflyGeometry) {
    await page.addInitScript({content: `window.__cattasksReadButterflyGeometry = ${readButterflyGeometry.toString()}`});
  }
  await page.addInitScript(({afterFrame, includeMotifProbe, includeNurgleBodyProbe, includeButterflyGeometry}) => {
    const sample = canvas => {
      const host = canvas.parentElement;
      if (!host?.hasAttribute("data-cattasks-ambient")) return false;
      let gl;
      try { gl = canvas.getContext("webgl2") || canvas.getContext("webgl"); } catch { return false; }
      if (!gl || gl.getParameter(gl.FRAMEBUFFER_BINDING)) return false;
      const width = gl.drawingBufferWidth;
      const height = gl.drawingBufferHeight;
      if (!width || !height || width * height > 2_400_000) return false;
      const pixels = new Uint8Array(width * height * 4);
      try { gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels); } catch { return false; }
      const centroid = (predicate, minX = 0, maxX = width) => {
        let count = 0, x = 0, y = 0, alpha = 0;
        // A 2px grid remains finer than the smallest 3–5px firefly core and
        // keeps the public-frame diagnostic small enough for an E2E run.
        for (let yIndex = 0; yIndex < height; yIndex += 2) for (let xIndex = 0; xIndex < width; xIndex += 2) {
          if (xIndex < minX || xIndex >= maxX) continue;
          const offset = (yIndex * width + xIndex) * 4;
          const r = pixels[offset], g = pixels[offset + 1], b = pixels[offset + 2], a = pixels[offset + 3];
          if (!predicate(r, g, b, a)) continue;
          count++; x += xIndex; y += yIndex; alpha += a;
        }
        return count ? {count, x: x / count, y: y / count, alpha: alpha / count, intensity: alpha} : null;
      };
      const components = predicate => {
        const gridWidth = Math.ceil(width / 2), gridHeight = Math.ceil(height / 2);
        const selected = new Uint8Array(gridWidth * gridHeight);
        for (let gridY = 0; gridY < gridHeight; gridY++) for (let gridX = 0; gridX < gridWidth; gridX++) {
          const offset = ((gridY * 2) * width + gridX * 2) * 4;
          selected[gridY * gridWidth + gridX] = Number(predicate(pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3]));
        }
        const result = [];
        for (let seed = 0; seed < selected.length; seed++) {
          if (!selected[seed]) continue;
          const queue = [seed]; selected[seed] = 0;
          let count = 0, x = 0, y = 0, minX = width, maxX = 0, minY = height, maxY = 0;
          const alphaSamples = [];
          for (let cursor = 0; cursor < queue.length; cursor++) {
            const point = queue[cursor], gridX = point % gridWidth, gridY = Math.floor(point / gridWidth);
            const pixelX = gridX * 2, pixelY = gridY * 2;
            count++; x += pixelX; y += pixelY; alphaSamples.push(pixels[(pixelY * width + pixelX) * 4 + 3]);
            minX = Math.min(minX, pixelX); maxX = Math.max(maxX, pixelX);
            minY = Math.min(minY, pixelY); maxY = Math.max(maxY, pixelY);
            for (let deltaY = -1; deltaY <= 1; deltaY++) for (let deltaX = -1; deltaX <= 1; deltaX++) {
              const nextX = gridX + deltaX, nextY = gridY + deltaY;
              if (nextX < 0 || nextX >= gridWidth || nextY < 0 || nextY >= gridHeight) continue;
              const next = nextY * gridWidth + nextX;
              if (selected[next]) { selected[next] = 0; queue.push(next); }
            }
          }
          if (count >= 3 && count <= 180) result.push({
            count, x: x / count, y: y / count,
            minX, maxX: maxX + 2, minY, maxY: maxY + 2,
            width: maxX - minX + 2, height: maxY - minY + 2, alphaSamples,
          });
        }
        return result.sort((left, right) => right.count - left.count).slice(0, 12);
      };
      const opaqueFootprint = component => {
        // Colour only identifies the species. Starting from that independent
        // visible seed, recover its actual connected alpha silhouette in the
        // same framebuffer; other nearby actors cannot enter this flood.
        const scale = width / Math.max(1, canvas.getBoundingClientRect().width);
        const step = 2, radius = Math.max(24, 58 * scale);
        const gridWidth = Math.ceil(width / step), gridHeight = Math.ceil(height / step);
        let seed = null, nearest = Infinity;
        // Seed search and flood both inspect this exact even grid.  Starting
        // the scan at an arbitrary component edge could choose an odd pixel,
        // then silently floor it to a different (possibly transparent) cell.
        const seedMinY = Math.ceil(Math.max(0, component.y - 12 * scale) / step) * step;
        const seedMinX = Math.ceil(Math.max(0, component.x - 12 * scale) / step) * step;
        for (let y = seedMinY; y <= Math.min(height - step, Math.ceil(component.y + 12 * scale)); y += step) for (let x = seedMinX; x <= Math.min(width - step, Math.ceil(component.x + 12 * scale)); x += step) {
          const offset = (y * width + x) * 4;
          if (pixels[offset + 3] < 25) continue;
          const distance = Math.hypot(x - component.x, y - component.y);
          if (distance < nearest) { nearest = distance; seed = {x, y}; }
        }
        if (!seed) return component;
        const queue = [seed.y / step * gridWidth + seed.x / step], visited = new Set(queue);
        let minX = width, maxX = 0, minY = height, maxY = 0;
        for (let cursor = 0; cursor < queue.length; cursor++) {
          const point = queue[cursor], gridX = point % gridWidth, gridY = Math.floor(point / gridWidth);
          const x = gridX * step, y = gridY * step;
          if (Math.hypot(x - component.x, y - component.y) > radius) continue;
          const offset = (y * width + x) * 4;
          if (pixels[offset + 3] < 25) continue;
          minX = Math.min(minX, x); maxX = Math.max(maxX, x + step);
          minY = Math.min(minY, y); maxY = Math.max(maxY, y + step);
          for (let deltaY = -1; deltaY <= 1; deltaY++) for (let deltaX = -1; deltaX <= 1; deltaX++) {
            const nextX = gridX + deltaX, nextY = gridY + deltaY;
            if (nextX < 0 || nextX >= gridWidth || nextY < 0 || nextY >= gridHeight) continue;
            const next = nextY * gridWidth + nextX;
            if (!visited.has(next)) { visited.add(next); queue.push(next); }
          }
        }
        return minX === width ? component : {...component, seedWidth: component.width, seedHeight: component.height, minX, maxX, minY, maxY, width: maxX - minX, height: maxY - minY};
      };
      const warm = (r, g, b, a) => a > 30 && Math.abs(r * 255 / a - 241) < 12 && Math.abs(g * 255 / a - 217) < 12 && Math.abs(b * 255 / a - 111) < 12;
      const brightWarm = (r, g, b, a) => {
        if (a < 70) return false;
        const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
        return red >= 180 && green >= 135 && blue <= 235 && red >= green * .9 && green >= blue * .9;
      };
      const fireflyCore = (r, g, b, a) => a >= 100 && warm(r, g, b, a);
      const brightestWarmCenters = () => {
        const scale = width / Math.max(1, canvas.getBoundingClientRect().width), candidates = [];
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const offset = (y * width + x) * 4;
          if (brightWarm(pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3])) candidates.push({x, y, signal: Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2])});
        }
        candidates.sort((left, right) => right.signal - left.signal);
        const centers = [];
        for (const candidate of candidates) {
          if (centers.some(center => Math.hypot(center.x - candidate.x, center.y - candidate.y) <= 12 * scale)) continue;
          let weight = 0, x = 0, y = 0;
          for (let sampleY = Math.max(0, Math.floor(candidate.y - 5 * scale)); sampleY <= Math.min(height - 1, Math.ceil(candidate.y + 5 * scale)); sampleY++) for (let sampleX = Math.max(0, Math.floor(candidate.x - 5 * scale)); sampleX <= Math.min(width - 1, Math.ceil(candidate.x + 5 * scale)); sampleX++) {
            if (Math.hypot(sampleX - candidate.x, sampleY - candidate.y) > 5 * scale) continue;
            const offset = (sampleY * width + sampleX) * 4;
            if (!brightWarm(pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3])) continue;
            const signal = Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]);
            weight += signal; x += sampleX * signal; y += sampleY * signal;
          }
          if (weight) centers.push({...candidate, x: x / weight, y: y / weight});
          if (centers.length === 12) break;
        }
        const annulus = (center, innerCssPx, outerCssPx) => {
          const inner = innerCssPx * scale, outer = outerCssPx * scale;
          let total = 0, samples = 0;
          for (let y = Math.max(0, Math.floor(center.y - outer)); y <= Math.min(height - 1, Math.ceil(center.y + outer)); y++) for (let x = Math.max(0, Math.floor(center.x - outer)); x <= Math.min(width - 1, Math.ceil(center.x + outer)); x++) {
            const radius = Math.hypot(x - center.x, y - center.y);
            if (radius < inner || radius > outer) continue;
            const offset = (y * width + x) * 4;
            total += Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]); samples++;
          }
          return samples ? total / samples : 0;
        };
        return centers.map(center => ({...center, shoulder: annulus(center, 3, 5), tail: annulus(center, 6, 8)}));
      };
      const withGlow = component => {
        let intensity = 0;
        for (let sampleY = Math.max(0, Math.floor(component.y - 18)); sampleY <= Math.min(height - 1, Math.ceil(component.y + 18)); sampleY++) for (let sampleX = Math.max(0, Math.floor(component.x - 18)); sampleX <= Math.min(width - 1, Math.ceil(component.x + 18)); sampleX++) {
          if (Math.hypot(sampleX - component.x, sampleY - component.y) > 18) continue;
          const offset = (sampleY * width + sampleX) * 4;
          if (warm(pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3])) intensity += pixels[offset + 3];
        }
        return {...component, intensity};
      };
      const nurgleBodies = () => {
        // The approved idle pair remains one actor on each side of the public
        // framebuffer. Sample rendered alpha directly, not a Pixi detail or a
        // colour-specific proxy, so idle translation stays observable.
        const bodies = [null, null];
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const offset = (y * width + x) * 4, alpha = pixels[offset + 3];
          if (alpha < 4) continue;
          const side = Number(x >= width / 2);
          const body = bodies[side] || (bodies[side] = {left: width, top: height, right: 0, bottom: 0, pixels: 0, signature: 0});
          body.left = Math.min(body.left, x); body.top = Math.min(body.top, y);
          body.right = Math.max(body.right, x + 1); body.bottom = Math.max(body.bottom, y + 1);
          body.pixels++; body.signature = (body.signature * 31 + alpha * 257 + pixels[offset]) | 0;
        }
        return bodies.map(body => body && ({x: body.left, y: body.top, width: body.right - body.left, height: body.bottom - body.top, minX: body.left, minY: body.top, maxX: body.right, maxY: body.bottom, pixels: body.pixels, signature: body.signature}));
      };
      const nurgleGreen = () => components((r, g, b, a) => {
        if (a <= 42) return false;
        const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
        return green > red * 1.16 && green > blue * .92 && green > 68;
      });
      if (includeNurgleBodyProbe) {
        // The Nurgle contracts use only this motif and the public silhouettes.
        // Skip unrelated whole-frame classifiers so slow GPU uploads retain time.
        const bodies = nurgleBodies();
        if (!bodies.every(Boolean)) return false;
        const frame = {
          bufferWidth: width,
          bufferHeight: height,
          nurgleGreen: nurgleGreen(),
          nurgleBodies: bodies,
          nurglePage: document.querySelector("[data-cattasks-page]")?.getAttribute("data-cattasks-page") ?? null,
        };
        window.__cattasksAmbientFramebuffer = frame;
        const history = window.__cattasksNurglePaintHistory || (window.__cattasksNurglePaintHistory = []);
        const observed = {...frame, observedAt: performance.now()};
        history.push(observed);
        if (window.__cattasksNurgleObservationStartedAt !== undefined && !window.__cattasksNurgleObservationInitial && observed.observedAt >= window.__cattasksNurgleObservationStartedAt) window.__cattasksNurgleObservationInitial = observed;
        // Retain bounded newest history, with the separately retained first
        // fresh observation proving that a fast compositor also painted near
        // the beginning of the moving interval.
        if (history.length > 40) history.splice(0, history.length - 40);
        return true;
      }
      const butterfly = components((r, g, b, a) => {
        if (a <= 80) return false;
        const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
        return red >= 145 && red >= green * 1.45 && green >= blue * 1.18 && blue <= 145;
      });
      window.__cattasksAmbientFramebuffer = {
        bufferWidth: width,
        bufferHeight: height,
        observedAt: performance.now(),
        ...(includeButterflyGeometry ? {geometry: window.__cattasksReadButterflyGeometry()} : {}),
        bee: components((r, g, b, a) => {
          if (a <= 80) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red > 130 && red > green * 1.2 && green > blue * 1.12 && blue < 150;
        }),
        // The two species are deliberately sampled by their visible, disjoint
        // warm/cool wing pigments.  This is a framebuffer observation: it
        // neither knows nor queries an actor, atlas crop, or Pixi container.
        butterflyCopper: butterfly.map(opaqueFootprint),
        butterflyViolet: components((r, g, b, a) => {
          if (a <= 70) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          // At the deliberate compact motion scale the blue-violet scales
          // toward slate during a folded/ventral beat.  It remains cooler
          // than both warm wings and the blue-green dragonfly (whose green
          // channel is stronger than red), without assuming one atlas pixel.
          return blue >= 55 && blue >= red * 1.02 && blue >= green * 1.02 && red >= green * .8;
        }).map(opaqueFootprint),
        // Retained for the pre-existing mixed-insect regression.  It is now
        // the real copper footprint, not the retired placeholder amber RGB.
        butterfly,
        // Catbeetle is identified only where both its visible orange shell and
        // lavender fur occur nearby. Keeping the two pigments separate here
        // prevents the warm bee or a violet butterfly from satisfying the
        // future pair matcher below.
        catbeetleAmber: components((r, g, b, a) => {
          if (a <= 70) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red >= 175 && green >= 85 && green <= 190 && blue <= 155 && red >= green * 1.22 && green >= blue * .82;
        }),
        catbeetleLavender: components((r, g, b, a) => {
          if (a <= 70) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return blue >= 115 && blue >= red * 1.03 && red >= green * .88 && red <= 225 && green <= 205;
        }),
        // This is the retired dragonfly's three-part rendered fingerprint,
        // not a generic cool-pixel rejection.  The old sprite paired a slate
        // body with a turquoise tail and a pale forward/upward wing.  Violet
        // butterfly scales, the lavender catbeetle, and the retained bee wing
        // can share one pigment range, but cannot satisfy this local geometry.
        legacyDragonflyBody: components((r, g, b, a) => {
          if (a <= 80) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red >= 75 && red <= 125 && green >= 90 && green <= 145 && blue >= 95 && blue <= 160
            && green >= red + 8 && blue >= green - 4 && blue <= green + 28;
        }),
        legacyDragonflyTail: components((r, g, b, a) => {
          if (a <= 70) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red >= 125 && red <= 155 && green >= 160 && green <= 205 && blue >= 140 && blue <= 185
            && green >= red * 1.15 && blue >= red * 1.05;
        }),
        legacyDragonflyWing: components((r, g, b, a) => {
          if (a <= 80 || a >= 190) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red >= 215 && green >= 230 && blue >= 235 && blue >= green && green >= red;
        }),
        ...(includeMotifProbe ? {nurgleGreen: nurgleGreen(),
        nurglePaleWing: components((r, g, b, a) => {
          if (a <= 42) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red > 175 && green > 182 && blue > 165 && Math.max(red, green, blue) - Math.min(red, green, blue) < 75;
        }),
        khorneCopper: components((r, g, b, a) => {
          if (a <= 42) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red > 165 && green > 58 && green < 180 && blue < 125 && red > green * 1.28;
        }),
        tzeentchCyan: components((r, g, b, a) => {
          if (a <= 42) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return green > 125 && blue > 160 && red < 145 && blue > red * 1.25;
        }),
        tzeentchViolet: components((r, g, b, a) => {
          if (a <= 42) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red > 115 && blue > 150 && green < blue * .92 && blue > red * 1.08;
        }),
        slaaneshLilac: components((r, g, b, a) => {
          if (a <= 42) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red > 118 && blue > 125 && Math.abs(red - blue) < 80 && green > 70 && green < red * 1.08;
        }),
        slaaneshSilver: components((r, g, b, a) => {
          if (a <= 42) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red > 180 && green > 180 && blue > 180 && Math.max(red, green, blue) - Math.min(red, green, blue) < 48;
        }),
        // Dust is intentionally sparse and may occupy fewer than the three
        // 2px-grid cells required for a stable connected-shape component.
        // Observe its real rendered pigment separately without pretending a
        // point-sized dust mote has the ribbon's geometry.
        slaaneshSilverPaint: centroid((r, g, b, a) => {
          if (a <= 28) return false;
          const red = r * 255 / a, green = g * 255 / a, blue = b * 255 / a;
          return red > 180 && green > 180 && blue > 180 && Math.max(red, green, blue) - Math.min(red, green, blue) < 58;
        })} : {}),
        firefly: centroid(warm),
        fireflyCores: components(fireflyCore).map(withGlow),
        ...(includeMotifProbe ? {fireflyHalos: brightestWarmCenters()} : {}),
      };
      return true;
    };
    for (const prototype of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
      if (!prototype) continue;
      for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
        if (!Object.prototype.hasOwnProperty.call(prototype, name)) continue;
        const original = prototype[name];
        prototype[name] = function (...args) {
          const result = original.apply(this, args);
          const captureRequested = window.__cattasksAmbientCaptureRequested || (includeNurgleBodyProbe && window.__cattasksNurgleCaptureArmed);
          if (captureRequested && this.canvas?.parentElement?.hasAttribute("data-cattasks-ambient")) {
            if (!afterFrame) {
              if (sample(this.canvas) && !includeNurgleBodyProbe) window.__cattasksAmbientCaptureRequested = false;
            } else if (!window.__cattasksAmbientCaptureQueued) {
              // Pixi can first draw a stencil mask with colour writes off.
              // Read only after this synchronous render stack finishes, before
              // the next compositor clear, so the public framebuffer contains
              // the actual painted scene rather than that intermediate pass.
              window.__cattasksAmbientCaptureQueued = true;
              queueMicrotask(() => {
                window.__cattasksAmbientCaptureQueued = false;
                if ((window.__cattasksAmbientCaptureRequested || (includeNurgleBodyProbe && window.__cattasksNurgleCaptureArmed)) && sample(this.canvas) && !includeNurgleBodyProbe) window.__cattasksAmbientCaptureRequested = false;
              });
            }
          }
          return result;
        };
      }
    }
  }, {afterFrame: captureAfterFrame, includeMotifProbe, includeNurgleBodyProbe, includeButterflyGeometry});
}

// This remains at the public browser boundary. It records only approved
// decoded ambient ImageBitmaps handed to the live AmbientCanvas GPU uploader.
async function installAmbientGpuUploadProbe(page) {
  await page.addInitScript(() => {
    const blobs = new WeakMap(), bitmaps = new WeakMap();
    const allowed = /^\/cattasks\/ambient\/nurgle\//;
    const originalBlob = Response.prototype.blob;
    Response.prototype.blob = async function () {
      const blob = await originalBlob.call(this);
      const path = new URL(this.url).pathname;
      if (allowed.test(path)) blobs.set(blob, path);
      return blob;
    };
    const originalBitmap = window.createImageBitmap;
    if (originalBitmap) window.createImageBitmap = async function (...args) {
      const bitmap = await originalBitmap.apply(this, args);
      const path = blobs.get(args[0]);
      if (path) bitmaps.set(bitmap, path);
      return bitmap;
    };
    window.__cattasksNurgleGpuUploads = [];
    for (const prototype of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
      if (!prototype) continue;
      for (const method of ["texImage2D", "texSubImage2D"]) {
        const original = prototype[method];
        if (!original) continue;
        prototype[method] = function (...args) {
          const result = original.apply(this, args);
          if (this.canvas?.closest("[data-cattasks-ambient]")) for (const arg of args) {
            const path = bitmaps.get(arg);
            const page = document.querySelector("[data-cattasks-page]")?.getAttribute("data-cattasks-page");
            if (path && page) window.__cattasksNurgleGpuUploads.push({path, page});
          }
          return result;
        };
      }
    }
  });
}

async function renderedAmbientFrame(page, delay = 120) {
  // A route transition can replace the owned canvas between requestAnimationFrame
  // calls. Retry the public framebuffer boundary a bounded number of times;
  // never substitute a DOM/Pixi-internal sample when a render was not reached.
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.evaluate(() => {
      window.__cattasksAmbientFramebuffer = undefined;
      window.__cattasksAmbientCaptureRequested = true;
    });
    await page.waitForTimeout(delay);
    const frame = await page.evaluate(() => {
      window.__cattasksAmbientCaptureRequested = false;
      return window.__cattasksAmbientFramebuffer;
    });
    if (frame) return frame;
  }
  assert.fail("a real ambient WebGL frame is available for visual inspection");
}

async function nurglePaintSamples(page, minimumDurationMs, minimumSamples, requireFreshCoverage = false) {
  const started = Date.now();
  const observedFrom = requireFreshCoverage ? await page.evaluate(() => {
    const observedFrom = performance.now();
    window.__cattasksNurgleObservationStartedAt = observedFrom;
    window.__cattasksNurgleObservationInitial = null;
    return observedFrom;
  }) : null;
  await page.waitForTimeout(minimumDurationMs);
  const {samples, observedUntil} = await page.evaluate(observedFrom => {
    const canvas = document.querySelector("[data-cattasks-ambient] canvas");
    const history = window.__cattasksNurglePaintHistory || [];
    const initial = window.__cattasksNurgleObservationInitial;
    const matching = history.filter(sample => canvas && sample.bufferWidth === canvas.width && sample.bufferHeight === canvas.height && (observedFrom === null || sample.observedAt >= observedFrom));
    if (observedFrom !== null && initial && initial.bufferWidth === canvas?.width && initial.bufferHeight === canvas?.height && !matching.some(sample => sample.observedAt === initial.observedAt)) matching.unshift(initial);
    return {
      samples: matching,
      observedUntil: performance.now(),
    };
  }, observedFrom);
  assert.ok(samples.length >= minimumSamples, `synchronous WebGL draw probes observe the painted Nurgle scene at least ${minimumSamples} time(s)`);
  assert.ok(Date.now() - started >= minimumDurationMs, `Nurgle paint observation reaches its ${minimumDurationMs}ms real-time window`);
  if (requireFreshCoverage) {
    const tolerance = 650;
    assert.ok(samples[0].observedAt <= observedFrom + tolerance, "1799px Nurgle starts public paint observation near the opening of the moving interval");
    assert.ok(samples.at(-1).observedAt >= observedUntil - tolerance, "1799px Nurgle continues public paint through the end of the moving interval");
  }
  return samples;
}

async function renderedBeeClassifiableFrame(page) {
  // The legacy mixed-insect regression needs an observable amber/brown bee
  // body, not merely any rendered canvas. A front/profile handoff can divide
  // its pigment over two tiny WebGL components for one capture. Retry a real
  // framebuffer request a bounded two times; never synthesize or retain the
  // previous frame, and every accepted sample remains independently visible.
  for (let attempt = 0; attempt < 3; attempt++) {
    const frame = await renderedAmbientFrame(page);
    if (trackBee([frame.bee]).length) return frame;
  }
  assert.fail("a real ambient frame contains a classifiable honey-and-brown bee body");
}

function distance(left, right) {
  return Math.hypot(left.x - right.x, left.y - right.y);
}

function divergingPaths(pairs) {
  return pairs.slice(1).some(pair => {
    const start = pairs[0];
    return Math.hypot(
      (pair.first.x - start.first.x) - (pair.second.x - start.second.x),
      (pair.first.y - start.first.y) - (pair.second.y - start.second.y),
    ) > 5;
  });
}

function trackBody(componentFrames) {
  const first = componentFrames[0][0];
  if (!first) return [];
  return componentFrames.slice(1).reduce((tracked, components) => {
    const previous = tracked.at(-1);
    const next = [...components].sort((left, right) => distance(left, previous) - distance(right, previous))[0];
    return next ? [...tracked, next] : tracked;
  }, [first]);
}

function trackBodyWithFrame(componentFrames) {
  const firstFrame = componentFrames.findIndex(components => components.length > 0);
  if (firstFrame < 0) return [];
  const first = componentFrames[firstFrame][0];
  return componentFrames.slice(firstFrame + 1).reduce((tracked, components, offset) => {
    const previous = tracked.at(-1).sprite;
    const next = [...components].sort((left, right) => distance(left, previous) - distance(right, previous))[0];
    return next ? [...tracked, {frame: firstFrame + offset + 1, sprite: next}] : tracked;
  }, [{frame: firstFrame, sprite: first}]);
}

function trackBee(componentFrames) {
  return trackBody(componentFrames.map(components => {
    const originals = components.filter(component => (
      component.count >= 8 && component.width <= 42 && component.height >= 12 && component.height <= 40
    ));
    const candidates = [...originals];
    for (let leftIndex = 0; leftIndex < originals.length; leftIndex++) for (let rightIndex = leftIndex + 1; rightIndex < originals.length; rightIndex++) {
      const left = originals[leftIndex], right = originals[rightIndex];
      if (distance(left, right) > 22) continue;
      const count = left.count + right.count;
      candidates.push({
        count,
        x: (left.x * left.count + right.x * right.count) / count,
        y: (left.y * left.count + right.y * right.count) / count,
        width: Math.max(left.x + left.width / 2, right.x + right.width / 2) - Math.min(left.x - left.width / 2, right.x - right.width / 2),
        height: Math.max(left.y + left.height / 2, right.y + right.height / 2) - Math.min(left.y - left.height / 2, right.y - right.height / 2),
      });
    }
    return candidates.filter(component => component.width >= 16 && component.width <= 42 && component.height >= 12 && component.height <= 40);
  }));
}

function trackCore(componentFrames, first, maximumStep = 48) {
  if (!first) return [];
  return componentFrames.slice(1).reduce((tracked, components) => {
    const previous = tracked.at(-1);
    const next = [...components].sort((left, right) => distance(left, previous) - distance(right, previous))[0];
    return next && distance(next, previous) <= maximumStep ? [...tracked, next] : tracked;
  }, [first]);
}

function legacyDragonflyFingerprints(frame) {
  // The old local drawing places its tail left of the body and its narrow
  // translucent wing forward and above it. Match those three rendered islands
  // in one bounded neighborhood so a retained pale bee wing or a violet scale
  // cannot be mistaken for the removed actor.
  const matched = [];
  for (const body of frame.legacyDragonflyBody) for (const tail of frame.legacyDragonflyTail) for (const wing of frame.legacyDragonflyWing) {
    if (distance(body, tail) > 26 || distance(body, wing) > 28) continue;
    if (tail.x >= body.x - 2 || wing.x <= body.x + 1 || wing.y >= body.y + 4) continue;
    const width = Math.max(body.maxX, tail.maxX, wing.maxX) - Math.min(body.minX, tail.minX, wing.minX);
    const height = Math.max(body.maxY, tail.maxY, wing.maxY) - Math.min(body.minY, tail.minY, wing.minY);
    if (width >= 16 && width <= 46 && height >= 7 && height <= 24) matched.push({body, tail, wing, width, height});
  }
  return matched;
}

function independentlyBreathingPair(componentFrames) {
  const tracks = componentFrames[0].map(core => trackCore(componentFrames, core));
  for (let leftIndex = 0; leftIndex < tracks.length; leftIndex++) for (let rightIndex = leftIndex + 1; rightIndex < tracks.length; rightIndex++) {
    const left = tracks[leftIndex], right = tracks[rightIndex];
    if (left.length !== componentFrames.length || right.length !== componentFrames.length) continue;
    if (left.some((core, index) => distance(core, right[index]) <= 24)) continue;
    if (left.slice(1).some((core, index) => {
      const leftChange = core.intensity - left[index].intensity;
      const rightChange = right[index + 1].intensity - right[index].intensity;
      return Math.abs(leftChange) > 250 && Math.abs(rightChange) > 250 && Math.sign(leftChange) !== Math.sign(rightChange);
    })) return {left, right};
  }
  return null;
}

async function darkTaskNumberGeometry(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("[data-cattasks-ambient] canvas");
    const number = document.querySelector("[data-v146-task-number]");
    if (!canvas || !number) throw new Error("Dark Task canvas or visible task number is unavailable");
    const style = getComputedStyle(number), canvasRect = canvas.getBoundingClientRect(), numberRect = number.getBoundingClientRect();
    return {
      canvas: {x: canvasRect.x, y: canvasRect.y, width: canvasRect.width, height: canvasRect.height, bufferWidth: canvas.width, bufferHeight: canvas.height},
      number: {x: numberRect.x, y: numberRect.y, width: numberRect.width, height: numberRect.height},
      visible: style.display !== "none" && style.visibility !== "hidden",
      page: document.querySelector("[data-cattasks-theme]")?.getAttribute("data-cattasks-page"),
    };
  });
}

function assertDarkCoresAvoidTaskNumber(frames, geometry) {
  assert.equal(geometry.page, "task", "Dark task-number clearance is measured on the real Task page");
  assert.equal(geometry.visible, true, "Dark Task keeps its visible task number as protected workspace value");
  assert.ok(geometry.number.width > 0 && geometry.number.height > 0, "Dark Task exposes a measurable task-number rectangle");
  const protectedNumber = {x: geometry.number.x - 4, y: geometry.number.y - 4, width: geometry.number.width + 8, height: geometry.number.height + 8};
  const cores = frames.flatMap(frame => frame.fireflyCores);
  assert.ok(frames.length > 0, "Dark Task collects real framebuffer samples before checking firefly clearance");
  assert.ok(frames.every(frame => frame.fireflyCores.length >= 2), "Dark Task paints at least two independent visible warm firefly cores in every framebuffer sample");
  assert.ok(cores.every(core => !overlaps(spriteInPage(core, geometry.canvas), protectedNumber)), "Dark firefly cores remain visibly outside the real task-number value with a 4px clearance");
}

test("Capybara Light removes the rendered dragonfly on both pages while retained ambient actors remain visible", {timeout: 55_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page);
    const beeAtlasResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/cattasks/ambient/bee-flight-atlas.webp");
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    const beeAtlas = await beeAtlasResponse;
    assert.equal(beeAtlas.status(), 200, "Light loads its owned bee flight atlas before collecting painted-frame evidence");
    await page.waitForTimeout(450);
    const frames = [];
    // The real bee now covers a complete wide-header circuit before it
    // returns toward its first perch. Keep the established frame cadence,
    // but observe that full outward-and-returning path.
    for (let index = 0; index < 140; index++) {
      frames.push(await renderedBeeClassifiableFrame(page));
      await page.waitForTimeout(60);
    }
    const beeComponents = frames.map(frame => frame.bee);
    const bees = trackBee(beeComponents);
    const butterflyComponents = frames.map(frame => frame.butterfly);
    const butterflies = trackBody(butterflyComponents);
    assert.equal(bees.length, frames.length, "Light paints one continuously trackable honey-and-brown bee body from its atlas");
    assert.ok(bees.every(body => body.width >= 16 && body.width <= 42 && body.height >= 12 && body.height <= 40), "the painted bee keeps the approved compact sprite footprint instead of a full-screen effect");
    assert.equal(butterflies.length, frames.length, "Light retains a recognizable rendered butterfly body alongside the sprite bee");
    assert.equal(frames.flatMap(legacyDragonflyFingerprints).length, 0, "Task paints no local slate-body, turquoise-tail, pale-wing fingerprint of the removed dragonfly");
    const beeSteps = bees.slice(1).map((body, index) => distance(body, bees[index]));
    assert.ok(beeSteps.some((step, index) => step < 1.5 && beeSteps[index + 1] < 1.5), "the painted bee body visibly dwells for a meaningful interval between short flights while its wings may animate");
    assert.ok(beeSteps.some(step => step > 3), "the painted bee body also completes a distinct short flight");
    const beeDirections = bees.slice(1).map((body, index) => body.x - bees[index].x).filter(step => Math.abs(step) > 1.5);
    assert.ok(beeDirections.some(step => step > 1.5) && beeDirections.some(step => step < -1.5), "the painted bee completes smooth head-first flights in both horizontal directions rather than looping one-way");
    // The continuity assertions above establish both tracks cover every
    // original capture, so their index is a common rendered timestamp.
    assert.ok(divergingPaths(butterflies.map((first, frame) => ({frame, first, second: bees[frame]}))), "the retained butterfly and bee have visibly distinct rendered movement paths rather than one trajectory translated to different start points");

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    await expectAmbient(page, "light", "running");
    const allTasksFrames = [];
    for (let index = 0; index < 36; index++) {
      allTasksFrames.push(await renderedAmbientFrame(page));
      await page.waitForTimeout(60);
    }
    assert.equal(allTasksFrames.flatMap(legacyDragonflyFingerprints).length, 0, "All tasks paints no local slate-body, turquoise-tail, pale-wing fingerprint of the removed dragonfly");

    await chooseTheme(page, "Dark");
    await expectAmbient(page, "dark", "running");
    await page.waitForTimeout(180);
    const fireflies = [];
    const darkFrames = [];
    for (let index = 0; index < 7; index++) {
      const frame = await renderedAmbientFrame(page);
      darkFrames.push(frame);
      fireflies.push(frame.firefly);
      await page.waitForTimeout(650);
    }
    assert.ok(fireflies.every(Boolean), "Dark paints warm firefly cores with a visible glow");
    const brightness = fireflies.map(firefly => firefly.alpha);
    assert.ok(Math.max(...brightness) - Math.min(...brightness) > 12, "painted fireflies visibly change brightness instead of remaining static");
    const coreFrames = darkFrames.map(frame => frame.fireflyCores);
    assert.ok(independentlyBreathingPair(coreFrames), "spatially distinct, continuously tracked painted firefly glows change brightness out of phase rather than pulsing as one synchronized light");
    const spatialSteps = fireflies.slice(1).map((firefly, index) => distance(firefly, fireflies[index]));
    assert.ok(spatialSteps.some(step => step > 1), "the glowing firefly motif moves with its light rather than leaving a fixed spot");

    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    await page.getByRole("heading", {name: "Ambient fixture", exact: true}).waitFor({state: "visible"});
    await expectAmbient(page, "dark", "running");
    const darkTaskGeometry = await darkTaskNumberGeometry(page);
    const darkTaskFrames = [];
    for (let index = 0; index < 12; index++) {
      darkTaskFrames.push(await renderedAmbientFrame(page));
      await page.waitForTimeout(240);
    }
    assertDarkCoresAvoidTaskNumber(darkTaskFrames, darkTaskGeometry);
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

async function installAmbientTitleDrawProbe(page) {
  await page.addInitScript(() => {
    window.__cattasksAmbientTitleDraws = 0;
    for (const prototype of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
      if (!prototype) continue;
      for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
        if (!Object.prototype.hasOwnProperty.call(prototype, name)) continue;
        const original = prototype[name];
        prototype[name] = function (...args) {
          const result = original.apply(this, args);
          if (this.canvas?.parentElement?.hasAttribute("data-cattasks-ambient")) window.__cattasksAmbientTitleDraws++;
          return result;
        };
      }
    }
  });
}

async function titleAndAmbientGeometry(page) {
  return page.evaluate(() => {
    const title = document.querySelector("header[data-v146-header] h1");
    const host = document.querySelector("[data-cattasks-ambient]");
    const root = document.querySelector("[data-cattasks-page]");
    if (!title || !root) throw new Error("real title or ambient root is unavailable");
    const rect = node => {
      const value = node.getBoundingClientRect();
      return {x: value.x, y: value.y, width: value.width, height: value.height};
    };
    return {title: rect(title), root: rect(root), canvases: host?.querySelectorAll("canvas").length || 0, draws: window.__cattasksAmbientTitleDraws};
  });
}

test("ambient protected title metric recomposes while reduced Motion is paused", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 623, height: 1100}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const ambientRequests = [];
  const requestListener = request => {
    const path = new URL(request.url()).pathname;
    if (path.includes("/cattasks/ambient/")) ambientRequests.push(path);
  };
  page.on("request", requestListener);
  try {
    await installAmbientTitleDrawProbe(page);
    // Seed the real persisted selection before the application starts.  This
    // prevents Light's initial renderer work from being reset and mistaken for
    // proof that the cold, reduced Khorne route stayed suppressed.
    await page.addInitScript(() => {
      window.localStorage.setItem("cattasks-theme", "khorne");
    });
    const diagnostics = await prepare(page);
    await expectAmbient(page, "khorne", "paused");
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
    });
    await page.waitForTimeout(300);
    const quiet = await titleAndAmbientGeometry(page);
    await page.waitForTimeout(300);
    const quietAgain = await titleAndAmbientGeometry(page);
    assert.equal(quiet.canvases, 0, "623px cold reduced Khorne start suppresses the ambient canvas");
    assert.equal(quietAgain.canvases, 0, "623px reduced Motion suppresses the Khorne ambient canvas");
    assert.deepEqual(ambientRequests, [], "623px reduced Motion requests no suppressed Khorne ambient art");
    assert.equal(quiet.draws, 0, "623px cold reduced Khorne start draws no suppressed ambient scene");
    assert.equal(quietAgain.draws, quiet.draws, "reduced Motion establishes a quiet ambient canvas before title geometry changes");
    assert.equal(quietAgain.draws, 0, "623px reduced Motion draws no suppressed ambient scene before title geometry changes");

    const before = quietAgain;
    await page.locator("header[data-v146-header] h1").evaluate(async title => {
      title.style.lineHeight = "2.1";
      await document.fonts.ready;
      for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
    });
    await page.waitForTimeout(350);
    const after = await titleAndAmbientGeometry(page);
    assert.ok(after.title.height > before.title.height + 20, "a controlled late metric change grows the real protected title at the fixed 623px viewport");
    assert.deepEqual(after.root, before.root, "the outer ambient workspace geometry remains stable while only the live title changes");
    assert.equal(after.canvases, 0, "title recomposition does not create a suppressed ambient canvas");
    assert.deepEqual(ambientRequests, [], "a late title metric change requests no suppressed Khorne ambient art");
    assert.equal(after.draws, before.draws, "a late protected-title metric change does not draw a suppressed ambient scene");
    assertDiagnostics(diagnostics);
  } finally {
    page.off("request", requestListener);
    await context.close();
    await browser.close();
  }
});

function rectangle(node) {
  const rect = node.getBoundingClientRect();
  return {x: rect.x, y: rect.y, width: rect.width, height: rect.height};
}

function overlaps(left, right) {
  return left.x < right.x + right.width && left.x + left.width > right.x
    && left.y < right.y + right.height && left.y + left.height > right.y;
}

async function capturePerchPatches(page, perches) {
  const clip = {x: 0, y: 0, width: page.viewportSize().width, height: 270};
  const png = await page.screenshot({clip});
  return page.evaluate(async ({encoded, clip, perches}) => {
    const blob = await (await fetch(`data:image/png;base64,${encoded}`)).blob();
    const bitmap = await createImageBitmap(blob), canvas = new OffscreenCanvas(clip.width, clip.height);
    const context = canvas.getContext('2d'); context.drawImage(bitmap, 0, 0); bitmap.close();
    return perches.map(perch => {
      const x = Math.round(perch.x - clip.x - 19), y = Math.round(perch.y - clip.y - 29);
      const rgba = context.getImageData(x, y, 38, 30).data;
      const pixels = new Uint8Array(38 * 30 * 3);
      for (let point = 0; point < 38 * 30; point++) {
        pixels[point * 3] = rgba[point * 4];
        pixels[point * 3 + 1] = rgba[point * 4 + 1];
        pixels[point * 3 + 2] = rgba[point * 4 + 2];
      }
      return {pixels: [...pixels], width: 38, height: 30};
    });
  }, {encoded: png.toString('base64'), clip, perches});
}

function temporalMedian(samples, perch) {
  const channels = samples[0].patches[perch].pixels.length;
  const median = new Uint8Array(channels);
  for (let channel = 0; channel < channels; channel++) {
    const values = samples.map(sample => sample.patches[perch].pixels[channel]).sort((left, right) => left - right);
    median[channel] = values[Math.floor(values.length / 2)];
  }
  return median;
}

function completeCompositorRest(samples, perch, label) {
  const median = temporalMedian(samples, perch);
  const patches = samples.map(sample => sample.patches[perch].pixels);
  let best = null;
  for (let referenceIndex = 0; referenceIndex < patches.length; referenceIndex += 3) {
    const reference = patches[referenceIndex];
    const keys = [];
    for (let channel = 0; channel < reference.length; channel++) {
      if (Math.abs(reference[channel] - median[channel]) >= 36) keys.push(channel);
    }
    if (keys.length < 200) continue;
    const matches = patches.map((patch, index) => {
      let referenceError = 0, backgroundError = 0, count = 0, x = 0, y = 0;
      for (const channel of keys) {
        const value = patch[channel];
        const toReference = value - reference[channel], toBackground = value - median[channel];
        referenceError += toReference * toReference;
        backgroundError += toBackground * toBackground;
        if (Math.abs(toBackground) >= 24) {
          count++;
          const point = Math.floor(channel / 3);
          x += point % 38;
          y += Math.floor(point / 38);
        }
      }
      if (count < 80 || !(referenceError < .27 * (referenceError + backgroundError))) return null;
      return {at: samples[index].at, x: x / count, y: y / count};
    });
    for (let start = 0; start < matches.length;) {
      if (!matches[start]) { start++; continue; }
      let end = start;
      while (end + 1 < matches.length && matches[end + 1] && samples[end + 1].at - samples[end].at <= 420) end++;
      const elapsed = samples[end].at - samples[start].at;
      const centers = matches.slice(start, end + 1);
      const center = {x: centers.reduce((sum, value) => sum + value.x, 0) / centers.length, y: centers.reduce((sum, value) => sum + value.y, 0) / centers.length};
      const radius = Math.max(...centers.map(value => Math.hypot(value.x - center.x, value.y - center.y)));
      const hasApproach = matches.slice(0, start).some(value => !value);
      const hasDeparture = matches.slice(end + 1).some(value => !value);
      if (elapsed >= 3_800 && elapsed <= 6_450 && radius <= 15 && hasApproach && hasDeparture && (!best || elapsed > best.elapsed)) {
        best = {elapsed, radius, keys: keys.length};
      }
      start = end + 1;
    }
  }
  assert.ok(best, `${label} has one stable, complete 3.8–6.45 second compositor rest with approach and departure`);
  return best;
}

async function assertCompositorPerches(page, duration, label) {
  const geometry = await page.evaluate(() => {
    const rect = selector => { const value = document.querySelector(selector).getBoundingClientRect(); return {x: value.x, y: value.y, width: value.width, height: value.height}; };
    const study = rect("[data-capybara-art='study']"), nook = rect("[data-capybara-art='nook']");
    return [{x: study.x + study.width * .60, y: study.y + study.height * .354}, {x: nook.x + nook.width * .75, y: nook.y + nook.height * .196}];
  });
  const samples = [], started = Date.now();
  do { samples.push({at: Date.now() - started, patches: await capturePerchPatches(page, geometry)}); await page.waitForTimeout(160); } while (Date.now() - started < duration);
  completeCompositorRest(samples, 0, `${label} books`); completeCompositorRest(samples, 1, `${label} owl`);
}

test("Capybara Light bee visibly rests on books and owl", {timeout: 210_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 683, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    await page.waitForTimeout(450);
    await assertCompositorPerches(page, 34_000, "683px");
    await page.setViewportSize({width: 1200, height: 900});
    await settle(page);
    await assertCompositorPerches(page, 34_000, "desktop");
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

function joinedSpriteComponents(components, maximumGap = 54) {
  const joined = [];
  for (let leftIndex = 0; leftIndex < components.length; leftIndex++) {
    const left = components[leftIndex];
    joined.push(left);
    for (let rightIndex = leftIndex + 1; rightIndex < components.length; rightIndex++) {
      const right = components[rightIndex];
      if (distance(left, right) > maximumGap) continue;
      const count = left.count + right.count;
      const minX = Math.min(left.minX, right.minX);
      const maxX = Math.max(left.maxX, right.maxX);
      const minY = Math.min(left.minY, right.minY);
      const maxY = Math.max(left.maxY, right.maxY);
      joined.push({
        count,
        x: (left.x * left.count + right.x * right.count) / count,
        y: (left.y * left.count + right.y * right.count) / count,
        minX, maxX, minY, maxY,
        width: maxX - minX, height: maxY - minY,
      });
    }
  }
  return joined.filter(component => component.count >= 4 && component.width >= 8 && component.width <= 96 && component.height >= 6 && component.height <= 88);
}

function trackSprite(componentFrames) {
  return trackBody(componentFrames.map(components => joinedSpriteComponents(components)));
}

function violetComponents(frame) {
  // Folded violet scales can overlap the later lavender catbeetle. Exclude
  // only that independently observed painted island; the removed dragonfly is
  // deliberately not a proximity exclusion, so violet stays observable after
  // its removal.
  const catbeetles = catbeetleCandidates(frame);
  const overlapsCatbeetle = (component, catbeetle) => (
    component.minX < catbeetle.maxX + 8 && component.maxX > catbeetle.minX - 8
    && component.minY < catbeetle.maxY + 8 && component.maxY > catbeetle.minY - 8
  );
  return frame.butterflyViolet.filter(component => catbeetles.every(catbeetle => !overlapsCatbeetle(component, catbeetle)));
}

function trackViolet(frames) {
  return trackSprite(frames.map(violetComponents));
}

function range(values) {
  return Math.max(...values) - Math.min(...values);
}

function spriteFootprintChanges(track) {
  const widths = track.map(sprite => sprite.width);
  const heights = track.map(sprite => sprite.height);
  const aspects = track.map(sprite => sprite.width / Math.max(1, sprite.height));
  return {
    width: range(widths),
    height: range(heights),
    aspect: range(aspects),
  };
}

async function collectButterflyFrames(page, count, delay = 90) {
  const frames = [];
  for (let index = 0; index < count; index++) {
    frames.push(await renderedAmbientFrame(page));
    await page.waitForTimeout(delay);
  }
  return frames;
}

function readButterflyGeometry() {
    const rect = node => {
      const value = node.getBoundingClientRect();
      return {x: value.x, y: value.y, width: value.width, height: value.height};
    };
    const canvas = document.querySelector("[data-cattasks-ambient] canvas");
    if (!canvas) throw new Error("ambient canvas is unavailable");
    const selectors = [
      "[data-cattasks-header] h1", "[data-v146-task-number]", "[data-cattasks-header] button",
      "[data-cattasks-workspace-content]", "[aria-label='Task filters']",
      "[aria-labelledby='taskListTitle']", "[aria-labelledby='taskSolutionHeading']",
      "[aria-labelledby='taskOutputHeading']", ".monaco-editor", "#cattasks-theme-options",
      "[aria-controls='cattasks-theme-options']", "[aria-label='Pet feeding strip']", "[role=dialog]",
    ];
    const workspace = [...document.querySelectorAll("[data-cattasks-workspace-content]")]
      .map(rect).find(value => value.width > 0 && value.height > 0) ?? null;
    return {
      canvas: {...rect(canvas), bufferWidth: canvas.width, bufferHeight: canvas.height},
      viewport: {width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio},
      scrollY: window.scrollY,
      header: document.querySelector("header[data-cattasks-header='capybara']") ? rect(document.querySelector("header[data-cattasks-header='capybara']")) : null,
      workspace,
      compact: document.querySelector("header[data-cattasks-header='capybara']")?.getAttribute("data-capybara-compact"),
      page: document.querySelector("[data-cattasks-theme]")?.getAttribute("data-cattasks-page"),
      protectedRects: [...new Set(selectors.flatMap(selector => [...document.querySelectorAll(selector)]))]
        .filter(node => {
          const style = getComputedStyle(node);
          return style.display !== "none" && style.visibility !== "hidden";
        }).map(rect),
    };
}

async function protectedButterflyGeometry(page) {
  return page.evaluate(readButterflyGeometry);
}

function spriteInPage(sprite, canvas) {
  const scaleX = canvas.width / canvas.bufferWidth;
  const scaleY = canvas.height / canvas.bufferHeight;
  return {
    // Framebuffer coordinates begin at the lower edge. Clearance uses the
    // true connected-component bounds, while motion tracking continues to
    // use the independent weighted centroid above.
    x: canvas.x + sprite.minX * scaleX,
    y: canvas.y + (canvas.bufferHeight - sprite.maxY) * scaleY,
    width: (sprite.maxX - sprite.minX) * scaleX,
    height: (sprite.maxY - sprite.minY) * scaleY,
  };
}

function assertSpriteClearance(track, geometry, label) {
  for (const sprite of track) {
    const painted = spriteInPage(sprite, geometry.canvas);
    const envelope = {x: painted.x - 16, y: painted.y - 16, width: painted.width + 32, height: painted.height + 32};
    assert.ok(envelope.x >= 0 && envelope.y >= 0 && envelope.x + envelope.width <= geometry.canvas.x + geometry.canvas.width && envelope.y + envelope.height <= geometry.canvas.y + geometry.canvas.height, `${label} keeps its rendered envelope within the real canvas`);
    assert.ok(geometry.protectedRects.every(rect => !overlaps(envelope, rect)), `${label} keeps its rendered envelope clear of working controls and content`);
  }
}

function assertNurgleWorkspaceClearance(track, geometry, label) {
  for (const sprite of track) {
    const painted = spriteInPage(sprite, geometry.canvas);
    const envelope = {x: painted.x - 16, y: painted.y - 16, width: painted.width + 32, height: painted.height + 32};
    assert.ok(painted.x >= geometry.canvas.x && painted.y >= geometry.canvas.y && painted.x + painted.width <= geometry.canvas.x + geometry.canvas.width && painted.y + painted.height <= geometry.canvas.y + geometry.canvas.height, `${label} keeps its actual painted bounds within the real canvas`);
    assert.ok(geometry.protectedRects.every(rect => !overlaps(envelope, rect)), `${label} keeps its rendered envelope at least 16px beyond workspace and protected controls`);
  }
}

function assertTwoWideButterflies(frames, geometry, label) {
  const copperFrames = frames.map(frame => joinedSpriteComponents(frame.butterflyCopper));
  const violetFrames = frames.map(violetComponents).map(components => joinedSpriteComponents(components));
  const copperObserved = trackBodyWithFrame(copperFrames);
  const violetObserved = trackBodyWithFrame(violetFrames);
  const copper = copperObserved.map(observation => observation.sprite);
  const violet = violetObserved.map(observation => observation.sprite);
  // A near-front/folded wing can be nearly edge-on for one 120ms capture.
  // Demand sustained direct observation rather than a brittle requirement
  // that its chroma occupy the framebuffer in every individual sample.
  assert.ok(copper.length >= frames.length * .9, `${label} sustains a warm copper butterfly through the real framebuffer sample`);
  assert.ok(violet.length >= frames.length * .9, `${label} sustains a cool blue-violet butterfly through the real framebuffer sample`);
  const copperSize = copper.map(sprite => sprite.width * sprite.height);
  const violetSize = violet.map(sprite => sprite.width * sprite.height);
  const copperMeanSize = copperSize.reduce((sum, value) => sum + value, 0) / copperSize.length;
  const violetMeanSize = violetSize.reduce((sum, value) => sum + value, 0) / violetSize.length;
  assert.ok(copperMeanSize > violetMeanSize * 1.22, `${label} paints a materially larger copper silhouette than the violet silhouette (copper=${copperMeanSize.toFixed(1)}, violet=${violetMeanSize.toFixed(1)})`);
  // Compare only a shared rendered timestamp. Each species can be briefly
  // occluded by a folded wing, so independently filtering the two tracks
  // would compare different animation moments or dereference uneven arrays.
  const violetByFrame = new Map(violetObserved.map(observation => [observation.frame, observation.sprite]));
  const paired = copperObserved.flatMap(observation => {
    const violetSprite = violetByFrame.get(observation.frame);
    return violetSprite ? [{frame: observation.frame, first: observation.sprite, second: violetSprite}] : [];
  });
  assert.ok(paired.length >= frames.length * .8, `${label} has enough same-frame butterfly observations to compare the two routes without filling occlusion gaps`);
  assert.ok(divergingPaths(paired), `${label} gives the two visible species independent routes rather than a translated shared trajectory`);
  const pairedSteps = paired.slice(1).flatMap((pair, index) => pair.frame === paired[index].frame + 1
    ? [{copper: distance(pair.first, paired[index].first), violet: distance(pair.second, paired[index].second)}]
    : []);
  assert.ok(pairedSteps.length >= 2, `${label} has consecutive same-frame observations for a fair cadence comparison`);
  const copperSteps = pairedSteps.map(step => step.copper);
  const violetSteps = pairedSteps.map(step => step.violet);
  assert.ok(Math.abs(range(copperSteps) - range(violetSteps)) > .5 || Math.abs(copperSteps.reduce((sum, value) => sum + value, 0) - violetSteps.reduce((sum, value) => sum + value, 0)) > 18, `${label} gives copper and violet visibly different flight cadence`);
  for (const [species, track] of [["copper", copper], ["violet", violet]]) {
    const footprint = spriteFootprintChanges(track);
    assert.ok(footprint.width > 2 && footprint.height > 1 && footprint.aspect > .12, `${label} ${species} has rendered local wing/turn footprint changes instead of a static icon moving as one piece`);
    assertSpriteClearance(track, geometry, `${label} ${species}`);
  }
  return {copper, violet};
}

function sustainedSpriteSpecies(frames) {
  return [["copper", trackSprite(frames.map(frame => frame.butterflyCopper))], ["violet", trackViolet(frames)]]
    .filter(([, track]) => track.length >= frames.length * .75);
}

function butterflyRouteCandidates(frame, species, geometry) {
  return joinedSpriteComponents(species === "copper" ? frame.butterflyCopper : violetComponents(frame)).filter(sprite => {
    const painted = spriteInPage(sprite, geometry.canvas);
    // The public lower-flight contract distinguishes these routes by their
    // measured below-header lane, never by a private actor identity or
    // waypoint. Do not use the broad bee colour predicate here: copper is a
    // subset of it, so that would reject the butterfly being observed.
    // Do not discard panel intersections here: assertSpriteClearance below
    // must observe and reject a real butterfly painted through working UI.
    return painted.y >= geometry.header.y + geometry.header.height - 2;
  });
}

function visibleButterflySegments(frames, species, geometry) {
  // Classify every public framebuffer sample independently.  Unlike
  // trackBody, this intentionally retains null samples: a butterfly that is
  // hidden beneath the opaque workspace has an observable absence, not a
  // continuity error for a nearest-neighbour tracker to silently bridge.
  const samples = frames.map(frame => {
    const candidates = butterflyRouteCandidates(frame, species, geometry);
    return candidates.length ? candidates.sort((left, right) => right.count - left.count)[0] : null;
  });
  const segments = [], gaps = [];
  for (let index = 0; index < samples.length;) {
    const visible = samples[index] !== null, start = index;
    while (index < samples.length && (samples[index] !== null) === visible) index++;
    const run = {start, end: index - 1, samples: samples.slice(start, index)};
    (visible ? segments : gaps).push(run);
  }
  return {samples, segments, gaps};
}

function assertWideButterflyRoute(observation, geometry, label) {
  // This is deliberately an outcome-level route oracle. It observes only
  // framebuffer paint plus live DOM bounds: no actor, waypoint, or Pixi
  // container is queried. The test permits one bounded visual absence when a
  // route crosses beneath the opaque workspace, then requires a painted
  // re-emergence beyond its opposite edge.
  assert.ok(geometry.header, `${label} has its real Capybara header available for below-header clearance`);
  assert.ok(geometry.workspace, `${label} has its real working panel available for occlusion routing`);
  const visible = observation.samples.filter(Boolean);
  assert.ok(visible.length >= 44, `${label} retains substantial direct paint outside its intentional workspace occlusion`);
  assert.ok(observation.segments.length >= 2, `${label} has independently visible route segments on both sides of a hidden interval`);
  assertSpriteClearance(visible, geometry, label);
  const painted = visible.map(sprite => spriteInPage(sprite, geometry.canvas));
  assert.ok(painted.every(sprite => sprite.y >= geometry.header.y + geometry.header.height - 2), `${label} stays on the lower workspace route rather than painting across the header`);
  const horizontalSpan = range(painted.map(sprite => sprite.x));
  const verticalSpan = range(painted.map(sprite => sprite.y));
  assert.ok(horizontalSpan >= 120 && verticalSpan >= 28, `${label} follows a broad two-dimensional route (x=${horizontalSpan.toFixed(1)}, y=${verticalSpan.toFixed(1)})`);
  const segmentPainted = observation.segments.map(segment => segment.samples.map(sprite => spriteInPage(sprite, geometry.canvas)));
  const steps = segmentPainted.flatMap(segment => segment.slice(1).map((sprite, index) => distance(sprite, segment[index])));
  const hasHover = segmentPainted.some(segment => segment.slice(1).some((sprite, index) => distance(sprite, segment[index]) <= 3));
  assert.ok(hasHover, `${label} has repeated local core detections during a visible hover/slow interval rather than only one-pass travel`);
  assert.ok(Math.max(...steps) >= 3 && range(steps) >= 2, `${label} visibly accelerates and slows along the route`);
  const directions = segmentPainted.flatMap(segment => segment.slice(1).map((sprite, index) => sprite.x - segment[index].x)).filter(step => Math.abs(step) >= 1.2);
  assert.ok(directions.some(step => step > 0) && directions.some(step => step < 0), `${label} makes a rendered horizontal turn and returns`);
  const crossingGap = observation.gaps.find(gap => {
    if (gap.start === 0 || gap.end === observation.samples.length - 1 || gap.samples.length < 5) return false;
    const before = spriteInPage(observation.samples[gap.start - 1], geometry.canvas);
    const after = spriteInPage(observation.samples[gap.end + 1], geometry.canvas);
    const crossesLeftToRight = before.x + before.width <= geometry.workspace.x && after.x >= geometry.workspace.x + geometry.workspace.width;
    const crossesRightToLeft = after.x + after.width <= geometry.workspace.x && before.x >= geometry.workspace.x + geometry.workspace.width;
    return crossesLeftToRight || crossesRightToLeft;
  });
  assert.ok(crossingGap, `${label} has one bounded hidden channel beneath the working panel and painted re-emergence on the other edge`);
}

test("Capybara Light gives both wide pages two long lower butterfly routes", {timeout: 210_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  // 2560 x 900 is a screenshot-class wide workspace but its 2.304M-pixel
  // framebuffer remains below the probe's explicit 2.4M readback guard.
  const context = await browser.newContext({viewport: {width: 2560, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page, true);
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    await page.waitForTimeout(360);

    for (const expectedPage of ["task", "all-tasks"]) {
      if (expectedPage === "all-tasks") {
        await page.getByRole("button", {name: "All tasks", exact: true}).click();
        await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
        await expectAmbient(page, "light", "running");
      }
      const geometry = await protectedButterflyGeometry(page);
      assert.equal(geometry.page, expectedPage, `2560px scenario reaches the real ${expectedPage === "task" ? "Task" : "All tasks"} page`);
      assert.equal(geometry.compact, "false", `2560px ${expectedPage} retains the wide Capybara layout`);
      assert.ok(geometry.workspace?.width > 0 && geometry.workspace.height > 0, `2560px ${expectedPage} measures its real nonzero working panel rather than a hidden marker`);
      assert.equal(geometry.canvas.bufferWidth * geometry.canvas.bufferHeight, 2_304_000, `2560px ${expectedPage} keeps framebuffer observation within the bounded readback budget`);
      // A 34-second window spans the approved 30–34s route cycle, including
      // its deliberately hidden 6s workspace crossing. This is one focused
      // browser scenario, not a repeat of the existing narrow regressions.
      const frames = await collectButterflyFrames(page, 122, 280);
      const copper = visibleButterflySegments(frames, "copper", geometry);
      const violet = visibleButterflySegments(frames, "violet", geometry);
      assertWideButterflyRoute(copper, geometry, `2560px ${expectedPage} copper butterfly`);
      assertWideButterflyRoute(violet, geometry, `2560px ${expectedPage} violet butterfly`);
      // Preserve original frame indices across workspace occlusion.  Filtering
      // either species separately would turn unequal visible segments into a
      // false same-time comparison.
      const pairedPainted = copper.samples.flatMap((first, frame) => {
        const second = violet.samples[frame];
        return first && second ? [{frame, first, second}] : [];
      });
      assert.ok(pairedPainted.length >= 2, `2560px ${expectedPage} has direct same-frame paint from both butterfly routes for a route comparison`);
      assert.ok(divergingPaths(pairedPainted), `2560px ${expectedPage} retains two separate painted routes rather than a translated pair`);
    }
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Capybara Light butterflies use two real articulated sprite species and one safe compact fallback", {timeout: 150_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page);
    const copperAsset = page.waitForResponse(response => new URL(response.url()).pathname === "/cattasks/ambient/butterfly-copper-atlas.webp");
    const violetAsset = page.waitForResponse(response => new URL(response.url()).pathname === "/cattasks/ambient/butterfly-violet-atlas.webp");
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    assert.equal((await copperAsset).status(), 200, "Light fetches its supplied copper butterfly atlas");
    assert.equal((await violetAsset).status(), 200, "Light fetches its supplied violet butterfly atlas");
    await page.waitForTimeout(360);

    const taskGeometry = await protectedButterflyGeometry(page);
    assert.equal(taskGeometry.page, "task", "wide Task samples the real Task page");
    assert.equal(taskGeometry.compact, "false", "wide Task is not compact");
    assertTwoWideButterflies(await collectButterflyFrames(page, 30), taskGeometry, "wide Task");

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    await expectAmbient(page, "light", "running");
    const allTasksGeometry = await protectedButterflyGeometry(page);
    assert.equal(allTasksGeometry.page, "all-tasks", "wide All tasks samples the real list page");
    assert.equal(allTasksGeometry.compact, "false", "wide All tasks is not compact");
    assertTwoWideButterflies(await collectButterflyFrames(page, 30), allTasksGeometry, "wide All tasks");

    // This is the intentional, measured handoff boundary—not a generic
    // viewport heuristic. Keep the samples short because full route/cadence
    // evidence has already been collected above.
    await page.setViewportSize({width: 643, height: 900});
    await settle(page);
    const at643 = await protectedButterflyGeometry(page);
    assert.equal(at643.compact, "true", "643px remains the compact Capybara header");
    assert.equal(sustainedSpriteSpecies(await collectButterflyFrames(page, 8)).length, 1, "643px keeps exactly one fitting painted butterfly");

    await page.setViewportSize({width: 644, height: 900});
    await settle(page);
    const at644 = await protectedButterflyGeometry(page);
    assert.equal(at644.compact, "false", "644px restores the measured wide Capybara header");
    assert.equal(sustainedSpriteSpecies(await collectButterflyFrames(page, 8)).length, 2, "644px restores both distinct painted butterfly species");
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Capybara Light compact All tasks keeps one isolated copper butterfly", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 390, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    // This is a narrow identity calibration, not the normal-asset proof above:
    // the existing generic bee fallback remains rendered, while only its atlas
    // is unavailable. Both supplied butterfly atlases must still load.
    await page.route("**/cattasks/ambient/bee-flight-atlas.webp", route => route.fulfill({status: 204}));
    await installAmbientFramebufferProbe(page);
    const beeAsset = page.waitForResponse(response => new URL(response.url()).pathname === "/cattasks/ambient/bee-flight-atlas.webp");
    const copperAsset = page.waitForResponse(response => new URL(response.url()).pathname === "/cattasks/ambient/butterfly-copper-atlas.webp");
    const violetAsset = page.waitForResponse(response => new URL(response.url()).pathname === "/cattasks/ambient/butterfly-violet-atlas.webp");
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    assert.equal((await beeAsset).status(), 204, "only the compact calibration's bee atlas is unavailable");
    assert.equal((await copperAsset).status(), 200, "compact calibration still loads the supplied copper butterfly atlas");
    assert.equal((await violetAsset).status(), 200, "compact calibration still loads the supplied violet butterfly atlas");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    await page.getByRole("searchbox", {name: "Search tasks", exact: true}).waitFor({state: "visible"});
    await expectAmbient(page, "light", "running");
    await settle(page);
    const geometry = await protectedButterflyGeometry(page);
    assert.equal(geometry.page, "all-tasks", "compact calibration reaches the real All tasks page");
    assert.equal(geometry.compact, "true", "390px keeps the real compact Capybara header");
    const frames = await collectButterflyFrames(page, 60);
    const copper = trackSprite(frames.map(frame => frame.butterflyCopper));
    const violet = trackViolet(frames);
    assert.ok(copper.length >= frames.length * .8, "compact All tasks sustains an independently painted copper butterfly across its route");
    assert.ok(violet.length < frames.length * .2, "compact All tasks does not paint a second violet butterfly");
    assertSpriteClearance(copper, geometry, "isolated compact copper");
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

function measuredButterflyPaint(frame, species) {
  const parts = species === "copper" ? frame.butterflyCopper : violetComponents(frame);
  const bees = headerBeeCandidates(frame);
  return joinedSpriteComponents(parts.filter(part => bees.every(bee => distance(part, bee) >= 14)))
    .sort((left, right) => right.count - left.count)[0] ?? null;
}

function butterflyMargin(painted, geometry) {
  const right = painted.x + painted.width, bottom = painted.y + painted.height;
  const viewport = Math.min(painted.x, painted.y, geometry.viewport.width - right, geometry.viewport.height - bottom);
  // The existing clearance oracle expands the painted rectangle by 16 CSS
  // pixels in both axes. Record that same edge-to-edge separation as a number.
  const controls = Math.min(...geometry.protectedRects.filter(rect => rect.width > 0 && rect.height > 0).map(rect => Math.max(
    rect.x - right, rect.y - bottom, painted.x - rect.x - rect.width, painted.y - rect.y - rect.height,
  )));
  return {viewport, controls};
}

async function renderedButterflyResizeFrame(page, label, report) {
  const requestedAt = await page.evaluate(() => {
    window.__cattasksAmbientFramebuffer = undefined;
    window.__cattasksAmbientCaptureRequested = true;
    return performance.now();
  });
  // Keep one request armed until a fresh canvas readback. Resizing can draw
  // before the default framebuffer is ready for the existing paint probe.
  const capture = await page.waitForFunction(requestedAt => {
    const frame = window.__cattasksAmbientFramebuffer;
    return frame?.observedAt > requestedAt ? frame : null;
  }, requestedAt, {timeout: 5_000});
  try {
    const frame = await capture.jsonValue();
    report.diagnostic(JSON.stringify({scenario: label, postResizeCaptureWaitMs: frame.observedAt - requestedAt}));
    return frame;
  } finally {
    await capture.dispose();
  }
}

async function measureButterflyCycle(page, scenario, report) {
  const {width, route, dpr, species, duration = 35_000, scrollY = 0, afterResize = false} = scenario;
  const label = `${width}px ${route} DPR ${dpr}${scrollY ? ` at scrollY ${scrollY}` : ""}`;
  const initial = await protectedButterflyGeometry(page);
  assert.equal(initial.page, route, `${label} reaches the selected real page`);
  assert.equal(initial.compact, String(width < 644), `${label} reaches the measured Capybara layout`);
  assert.ok(initial.canvas.bufferWidth > 0 && initial.canvas.bufferHeight > 0 && initial.canvas.bufferWidth * initial.canvas.bufferHeight <= 2_400_000,
    `${label} fits the existing framebuffer capture budget (${initial.canvas.bufferWidth}×${initial.canvas.bufferHeight} backing pixels)`);

  const frames = [];
  do {
    const frame = afterResize && frames.length === 0
      ? await renderedButterflyResizeFrame(page, label, report)
      : await renderedAmbientFrame(page, 90);
    const {geometry} = frame;
    assert.equal(geometry.page, route, `${label} captures the current page, not a stale canvas`);
    assert.deepEqual(geometry.viewport, {width, height: 900, dpr}, `${label} samples the requested CSS viewport and device scale`);
    assert.equal(geometry.scrollY, scrollY, `${label} captures paint at the observed document scroll offset`);
    assert.ok(geometry.workspace?.width > 0 && geometry.workspace.height > 0 && geometry.header?.height > 0 && geometry.protectedRects.length > 1,
      `${label} observes nonempty workspace and control geometry in the same public paint sample`);
    assert.equal(frame.bufferWidth, geometry.canvas.bufferWidth, `${label} paint width matches the sampled canvas`);
    assert.equal(frame.bufferHeight, geometry.canvas.bufferHeight, `${label} paint height matches the sampled canvas`);
    if (frames.length) assert.ok(frame.observedAt > frames.at(-1).observedAt, `${label} sample is fresh`);
    frames.push(frame);
    await page.waitForTimeout(70);
  } while (frames.at(-1).observedAt - frames[0].observedAt < duration);

  assert.ok(frames.length >= (duration >= 35_000 ? 60 : 6), `${label} records repeated public framebuffer samples through the observation window`);
  const observations = Object.fromEntries(["copper", "violet"].map(name => [name, frames.flatMap(frame => {
    const sprite = measuredButterflyPaint(frame, name);
    if (!sprite) return [];
    const painted = spriteInPage(sprite, frame.geometry.canvas);
    return [{at: frame.observedAt, painted, ...butterflyMargin(painted, frame.geometry)}];
  })]));
  const metrics = Object.fromEntries(Object.entries(observations).map(([name, samples]) => [name, {
    paintedFrames: samples.length,
    nearestViewport: samples.reduce((worst, sample) => !worst || sample.viewport < worst.viewport ? sample : worst, null),
    nearestControl: samples.reduce((worst, sample) => !worst || sample.controls < worst.controls ? sample : worst, null),
  }]));
  report.diagnostic(JSON.stringify({scenario: label, frames: frames.length, elapsedMs: frames.at(-1).observedAt - frames[0].observedAt,
    backing: [initial.canvas.bufferWidth, initial.canvas.bufferHeight], metrics}));

  for (const name of species) {
    const metric = metrics[name];
    // Both long routes may disappear beneath the workspace. A complete paint
    // window still needs repeated sightings and measurable real movement.
    assert.ok(metric.paintedFrames >= frames.length * (width < 644 ? .75 : .36), `${label} repeatedly identifies the real painted ${name} butterfly`);
    assert.ok(range(observations[name].map(sample => sample.painted.x)) > 6, `${label} observes the ${name} butterfly changing position`);
    assert.ok(metric.nearestViewport.viewport >= 16, `${label} ${name} keeps its full painted bounds at least 16 CSS px inside the viewport`);
    assert.ok(metric.nearestControl.controls >= 16, `${label} ${name} keeps its full painted bounds at least 16 CSS px outside workspace and controls`);
  }
  if (species.length === 1) {
    assert.ok(metrics.violet.paintedFrames < frames.length * .2, `${label} does not continuously paint a second violet butterfly`);
  }

  return {frames, label};
}

async function showButterflyCatalogue(page) {
  await page.getByRole("button", {name: "All tasks", exact: true}).click();
  await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
  await expectAmbient(page, "light", "running");
  await settle(page);
}

async function installAmbientPassProbe(page) {
  await page.addInitScript(() => {
    const state = window.__ambientPassProbe = {recording: null,
      start() { this.recording = {passes: [], sources: {}, excluded: {offscreen: 0, nonColor: 0, partial: 0, otherClear: 0}}; },
      finish() {
        const recording = this.recording;
        this.recording = null;
        return recording;
      }};
    let frame = null;
    const requestFrame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => requestFrame(timestamp => {
      frame = {timestamp, callback: callback.name};
      try {
        callback(timestamp);
      } finally {
        frame = null;
      }
    });

    const contexts = new WeakMap();
    const ambient = gl => gl.canvas?.parentElement?.hasAttribute("data-cattasks-ambient");
    const tracked = gl => {
      if (!contexts.has(gl)) contexts.set(gl, {target: null, color: true, scissor: false});
      return contexts.get(gl);
    };
    for (const prototype of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
      if (!prototype) continue;
      const wrap = (name, observe) => {
        if (!Object.hasOwn(prototype, name)) return;
        const original = prototype[name];
        prototype[name] = function (...args) {
          const result = original.apply(this, args);
          observe(this, ...args);
          return result;
        };
      };
      wrap("bindFramebuffer", (gl, target, buffer) => {
        if (target !== gl.READ_FRAMEBUFFER) tracked(gl).target = buffer;
      });
      wrap("colorMask", (gl, ...channels) => { tracked(gl).color = channels.some(Boolean); });
      wrap("enable", (gl, capability) => { if (capability === gl.SCISSOR_TEST) tracked(gl).scissor = true; });
      wrap("disable", (gl, capability) => { if (capability === gl.SCISSOR_TEST) tracked(gl).scissor = false; });
      wrap("clear", (gl, mask) => {
        const recording = state.recording;
        if (!recording || !ambient(gl)) return;
        const context = tracked(gl);
        if (context.target !== null) { recording.excluded.offscreen++; return; }
        if (!(mask & gl.COLOR_BUFFER_BIT)) { recording.excluded.nonColor++; return; }
        if (!context.color || context.scissor) { recording.excluded.partial++; return; }
        // Pixi starts a scene render through RenderTargetSystem.renderStart.
        // Its full default-color clear is one scene pass even when culling
        // leaves no color-writing draw. Other clears cannot establish a pass.
        const source = new Error().stack?.split("\n").slice(3);
        if (!source?.some(line => /\.renderStart\b/.test(line))) { recording.excluded.otherClear++; return; }
        const origin = frame ? frame.callback || "anonymous rAF" : "outside rAF";
        recording.sources[origin] ??= source;
        recording.passes.push({frame: frame?.timestamp ?? null, origin, started: performance.now(),
          width: gl.drawingBufferWidth, height: gl.drawingBufferHeight});
      });
    }
  });
}

async function performAmbientScroll() {
  const scroller = document.scrollingElement;
  const maximum = scroller.scrollHeight - scroller.clientHeight;
  const probe = window.__ambientPassProbe;
  const frames = [];
  const endpoints = [];
  let leg = 0;
  window.scrollTo({top: 0, behavior: "instant"});
  const start = await new Promise(requestAnimationFrame);
  probe.start();
  let timestamp = start;
  while (timestamp - start < 5000) {
    timestamp = await new Promise(requestAnimationFrame);
    const elapsed = timestamp - start;
    if (leg < 4) {
      const progress = Math.min(1, Math.max(0, elapsed / 1000 - leg));
      window.scrollTo({top: maximum * (leg % 2 ? 1 - progress : progress), behavior: "instant"});
      if (progress === 1) { endpoints.push(window.scrollY); leg++; }
    }
    frames.push({timestamp, offset: window.scrollY});
  }
  return {start, maximum, endpoints, frames, ...probe.finish()};
}

function groupAmbientPasses(passes) {
  const byFrame = new Map();
  const outsideFrame = [];
  for (const pass of passes) {
    if (pass.frame === null) { outsideFrame.push(pass); continue; }
    if (!byFrame.has(pass.frame)) byFrame.set(pass.frame, []);
    byFrame.get(pass.frame).push(pass);
  }
  return {byFrame, outsideFrame, duplicates: [...byFrame].filter(([, matches]) => matches.length > 1)};
}

async function observePausedAmbientResize(page) {
  await page.emulateMedia({reducedMotion: "reduce"});
  await expectAmbient(page, "light", "paused");
  await settle(page);
  await page.evaluate(() => window.__ambientPassProbe.start());
  await page.waitForTimeout(160);
  const quietBefore = await page.evaluate(() => window.__ambientPassProbe.finish());
  await page.evaluate(() => window.__ambientPassProbe.start());
  await page.setViewportSize({width: 643, height: 900});
  await page.waitForFunction(() => document.querySelector('[data-cattasks-ambient] canvas')?.width === 643);
  await settle(page);
  const resized = await page.evaluate(() => window.__ambientPassProbe.finish());
  await page.evaluate(() => window.__ambientPassProbe.start());
  await page.waitForTimeout(160);
  const quietAfter = await page.evaluate(() => window.__ambientPassProbe.finish());
  return {quietBefore, resized, quietAfter};
}

test("Capybara Light paints at most one ordinary ambient scene pass per scroll frame", {timeout: 35_000}, async report => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 644, height: 900}, deviceScaleFactor: 1, reducedMotion: "no-preference"});
  const page = await context.newPage();
  const scrollFixture = {...catalog, tasks: [catalog.tasks[0], ...Array.from({length: 11}, (_, index) => ({
    ...catalog.tasks[0], id: `ambient-scroll-${index}`, title: `Inert catalogue row ${index + 1}`,
  }))]};
  try {
    await installAmbientPassProbe(page);
    const diagnostics = await prepare(page, scrollFixture);
    await expectAmbient(page, "light", "running");
    await showButterflyCatalogue(page);
    await page.locator('[data-cattasks-ambient] canvas').waitFor({state: "visible"});
    await settle(page);
    const trace = await page.evaluate(performAmbientScroll);
    const paused = await observePausedAmbientResize(page);
    assertDiagnostics(diagnostics);
    assert.ok(trace.maximum >= 48, "the real catalogue has a scrollable viewport");
    assert.deepEqual(trace.endpoints, [trace.maximum, 0, trace.maximum, 0], "the browser reaches bottom and top twice in order");
    assert.ok(new Set(trace.frames.map(frame => frame.offset)).size >= 20, "the four scroll legs reach intermediate positions");
    const {byFrame, outsideFrame, duplicates} = groupAmbientPasses(trace.passes);
    const resizePasses = groupAmbientPasses(paused.resized.passes);
    const intervals = trace.frames.slice(1).map((frame, index) => frame.timestamp - trace.frames[index].timestamp).sort((a, b) => a - b);
    report.diagnostic(JSON.stringify({frames: trace.frames.length, durationMs: trace.frames.at(-1).timestamp - trace.start,
      scrollRange: trace.maximum, endpoints: trace.endpoints,
      passes: trace.passes.length, renderingFrames: byFrame.size, duplicates: duplicates.length, outsideFrame: outsideFrame.length,
      excluded: trace.excluded, intervalP95Ms: intervals[Math.floor(intervals.length * .95)], intervalMaxMs: intervals.at(-1),
      firstDuplicate: duplicates[0], paused: {before: paused.quietBefore.passes.length, resize: paused.resized.passes,
        after: paused.quietAfter.passes.length}}));
    assert.ok(byFrame.size >= 20, "many animation frames actually render the ambient canvas");
    assert.equal(trace.excluded.otherClear, 0, "any unexplained full color clear needs explicit pass attribution");
    assert.equal(outsideFrame.length, 0, "a settled Light scroll has no scene passes outside requestAnimationFrame");
    assert.equal(paused.quietBefore.passes.length, 0, "the Light canvas is quiet while Motion is paused before resizing");
    assert.ok(paused.resized.passes.some(pass => pass.width === 643 && pass.height === 900), "real paused geometry invalidates the ambient scene at its new canvas size");
    assert.equal(paused.quietAfter.passes.length, 0, "the resized Light canvas returns to a quiet paused state");
    assert.equal(duplicates.length, 0, "each scroll rAF timestamp receives at most one full ambient scene pass");
    assert.equal(resizePasses.duplicates.length, 0, "each paused resize rAF timestamp receives at most one full ambient scene pass");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Capybara Light keeps both painted butterfly margins over a full 1440px cycle on both pages", {timeout: 110_000}, async report => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, deviceScaleFactor: 1, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page, true, false, false, true);
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    await settle(page);
    const scenario = {width: 1440, dpr: 1, species: ["copper", "violet"]};
    await measureButterflyCycle(page, {...scenario, route: "task"}, report);
    await showButterflyCatalogue(page);
    await measureButterflyCycle(page, {...scenario, route: "all-tasks"}, report);
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Capybara Light keeps painted butterfly margins through DPR 2, catalogue resizing and scroll", {timeout: 245_000}, async report => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 2560, height: 900}, deviceScaleFactor: 2, reducedMotion: "no-preference"});
  const page = await context.newPage();
  const scrollFixture = {...catalog, tasks: [catalog.tasks[0], ...Array.from({length: 5}, (_, index) => ({
    ...catalog.tasks[0], id: `ambient-scroll-${index}`, title: `Inert catalogue row ${index + 1}`,
  }))]};
  try {
    await installAmbientFramebufferProbe(page, true, false, false, true);
    const diagnostics = await prepare(page, scrollFixture);
    await expectAmbient(page, "light", "running");
    await settle(page);
    const wide = {width: 2560, dpr: 2, species: ["copper", "violet"]};
    await measureButterflyCycle(page, {...wide, route: "task"}, report);
    await showButterflyCatalogue(page);
    await measureButterflyCycle(page, {...wide, route: "all-tasks"}, report);

    for (const width of [390, 643, 644]) {
      await page.setViewportSize({width, height: 900});
      await settle(page);
      const scenario = {width, dpr: 2, route: "all-tasks", species: width < 644 ? ["copper"] : ["copper", "violet"]};
      const {frames} = await measureButterflyCycle(page, {...scenario, afterResize: true}, report);
      if (width !== 390) continue;

      const before = frames.at(-1).geometry;
      const scrollY = await page.evaluate(async () => {
        window.scrollTo({top: 48, behavior: "instant"});
        await new Promise(requestAnimationFrame);
        return window.scrollY;
      });
      assert.ok(scrollY > 0, "390px catalogue reaches an actual nonzero document scroll position");
      const after = await measureButterflyCycle(page, {...scenario, duration: 2_500, scrollY}, report);
      assert.ok(after.frames.some(frame => frame.geometry.workspace.y !== before.workspace.y), "catalogue scroll changes the real measured panel geometry");
      await page.evaluate(() => window.scrollTo({top: 0, behavior: "instant"}));
      await settle(page);
    }
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

function joinPigmentPair(left, right) {
  const count = left.count + right.count;
  const minX = Math.min(left.minX, right.minX), maxX = Math.max(left.maxX, right.maxX);
  const minY = Math.min(left.minY, right.minY), maxY = Math.max(left.maxY, right.maxY);
  return {
    count,
    x: (left.x * left.count + right.x * right.count) / count,
    y: (left.y * left.count + right.y * right.count) / count,
    minX, maxX, minY, maxY,
    width: maxX - minX,
    height: maxY - minY,
    alphaSamples: [...left.alphaSamples, ...right.alphaSamples],
  };
}

function catbeetleCandidates(frame) {
  // A catbeetle must expose both the warm star-shell and lavender cat fur in
  // one local painted island. This intentionally cannot be satisfied by the
  // amber bee, copper butterfly, violet butterfly, or static Capybara art.
  const pairs = [];
  for (const amber of frame.catbeetleAmber) for (const lavender of frame.catbeetleLavender) {
    if (distance(amber, lavender) > 58) continue;
    const candidate = joinPigmentPair(amber, lavender);
    if (candidate.count >= 7 && candidate.width >= 12 && candidate.width <= 88 && candidate.height >= 10 && candidate.height <= 82) pairs.push(candidate);
  }
  return pairs;
}

async function observeCatbeetleSheets(page, delayedPath) {
  const watched = [beeAtlasPath, ...catbeetleAtlasPaths];
  const requests = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin === new URL(baseUrl).origin && watched.includes(url.pathname)) {
      requests.push({method: request.method(), path: `${url.pathname}${url.search}`});
    }
  });
  await page.addInitScript(({watched, delayedPath, beeAtlasPath}) => {
    const pathsByBlob = new WeakMap();
    const pathsByBitmap = new WeakMap();
    const beeUploadCanvases = new WeakSet();
    let release;
    const delayedDecode = new Promise(resolve => { release = resolve; });
    const started = [], decoded = [], uploads = [], closed = [];
    window.__ambientCatbeetleSheets = {started, decoded, uploads, closed, release, beeUploadCanvases};
    const blob = Response.prototype.blob;
    Response.prototype.blob = async function () {
      const result = await blob.call(this);
      if (this.url) {
        const url = new URL(this.url);
        if (url.origin === location.origin && watched.includes(url.pathname)) pathsByBlob.set(result, url.pathname);
      }
      return result;
    };
    const decode = window.createImageBitmap;
    window.createImageBitmap = async function (...args) {
      const path = pathsByBlob.get(args[0]);
      if (path) started.push(path);
      const result = await decode.apply(this, args);
      if (!path) return result;
      decoded.push(path);
      pathsByBitmap.set(result, path);
      // Hold only the already decoded real bitmap. The network, decoder and
      // renderer still run against their normal inputs and browser APIs.
      if (path === delayedPath) await delayedDecode;
      return result;
    };
    if (delayedPath) {
      const close = ImageBitmap.prototype.close;
      ImageBitmap.prototype.close = function (...args) {
        const result = close.apply(this, args);
        const path = pathsByBitmap.get(this);
        if (path) closed.push(path);
        return result;
      };
      for (const prototype of [WebGLRenderingContext.prototype, WebGL2RenderingContext.prototype]) {
        for (const name of ["texImage2D", "texSubImage2D"]) {
          const original = prototype[name];
          prototype[name] = function (...args) {
            const host = this.canvas?.closest?.("[data-cattasks-ambient]");
            if (host) for (const value of args) {
              const path = pathsByBitmap.get(value);
              if (path === beeAtlasPath) beeUploadCanvases.add(this.canvas);
              if (path) uploads.push({path, theme: host.getAttribute("data-ambient-theme")});
            }
            return original.apply(this, args);
          };
        }
      }
    }
  }, {watched, delayedPath, beeAtlasPath});
  return async () => ({requests: [...requests], ...await page.evaluate(() => {
    const {started, decoded, uploads, closed} = window.__ambientCatbeetleSheets;
    return {started, decoded, uploads, closed};
  })});
}

function assertCatbeetleSheetWork(observation, catbeetlePaths, label) {
  const paths = [beeAtlasPath, ...catbeetlePaths].sort();
  assert.deepEqual(observation.requests.map(({method, path}) => `${method} ${path}`).sort(), paths.map(path => `GET ${path}`), `${label}: exact bee and eligible catbeetle requests`);
  assert.deepEqual([...observation.started].sort(), paths, `${label}: exact bee and eligible catbeetle decode attempts`);
  assert.deepEqual([...observation.decoded].sort(), paths, `${label}: exact bee and eligible catbeetle decode results`);
}

async function waitForCatbeetlePaint(page, width) {
  const deadline = Date.now() + 10_000;
  do {
    const frame = await renderedAmbientFrame(page);
    if (frame.bufferWidth !== width) continue;
    const sprite = catbeetleCandidates(frame).find(candidate => candidate.x >= width * .58 && candidate.y <= frame.bufferHeight * .86);
    if (sprite) {
      assert.ok(sprite.minX > 0 && sprite.maxX < width - 1 && sprite.minY > 0 && sprite.maxY < frame.bufferHeight - 1, "the returned catbeetle paint fits fully inside the wide drawing surface");
      return frame;
    }
  } while (Date.now() < deadline);
  assert.fail(`${width}px Light visibly paints the restored catbeetle`);
}

test("Capybara Light loads catbeetle sheets only when a resize makes it visible and reuses them", {timeout: 55_000}, async report => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 390, height: 900}, deviceScaleFactor: 1, reducedMotion: "no-preference"});
    try {
      const page = await context.newPage();
      const readSheets = await observeCatbeetleSheets(page);
      await installAmbientFramebufferProbe(page, true);
      const diagnostics = await prepare(page);
      await expectAmbient(page, "light", "running");
      await page.waitForFunction(path => window.__ambientCatbeetleSheets.decoded.includes(path), beeAtlasPath);
      const geometry = await protectedButterflyGeometry(page);
      assert.deepEqual([geometry.page, geometry.viewport.width, geometry.compact], ["task", 390, "true"], "cold Light reaches the real compact Task layout");
      const compact = await renderedAmbientFrame(page);
      assert.equal(compact.bufferWidth, 390, "the measured compact frame belongs to the 390px canvas");
      assert.equal(catbeetleCandidates(compact).length, 0, "no catbeetle pigments form a body in the compact frame");
      // Giving the settled scene more than one paint catches post-mount eager
      // loads as well as eager preloads before the first measurable frame.
      await renderedAmbientFrame(page);
      const cold = await readSheets();
      report.diagnostic(JSON.stringify({phase: "390px cold Light", ...cold}));
      assertDiagnostics(diagnostics);
      assertCatbeetleSheetWork(cold, [], "390px cold Light");

      await page.setViewportSize({width: 1440, height: 900});
      const expanded = await waitForCatbeetlePaint(page, 1440);
      assert.equal(expanded.bufferHeight, 900, "wide Light paints on the resized canvas");
      await page.waitForFunction(paths => paths.every(path => window.__ambientCatbeetleSheets.decoded.includes(path)), catbeetleAtlasPaths);
      const firstWide = await readSheets();
      report.diagnostic(JSON.stringify({phase: "1440px expanded Light", ...firstWide}));
      assertCatbeetleSheetWork(firstWide, catbeetleAtlasPaths, "first eligible width");

      await page.setViewportSize({width: 390, height: 900});
      await page.waitForFunction(() => document.querySelector("[data-cattasks-ambient] canvas")?.width === 390);
      for (let index = 0; index < 3; index++) {
        const frame = await renderedAmbientFrame(page);
        assert.equal(frame.bufferWidth, 390, "shrink reaches a fresh compact frame");
        assert.equal(catbeetleCandidates(frame).length, 0, "shrinking hides the entire catbeetle on each observed frame");
      }
      await page.setViewportSize({width: 1440, height: 900});
      await waitForCatbeetlePaint(page, 1440);
      await renderedAmbientFrame(page);
      const reopened = await readSheets();
      report.diagnostic(JSON.stringify({phase: "1440px re-expanded Light", ...reopened}));
      assertCatbeetleSheetWork(reopened, catbeetleAtlasPaths, "shrink and re-expansion reuse the sheets");
      assert.equal(await page.locator("[data-cattasks-ambient] canvas").count(), 1, "resizing keeps one ambient canvas");
      assertDiagnostics(diagnostics);
    } finally { await context.close(); }
  } finally { await browser.close(); }
});

test("Capybara Light keeps pending catbeetle requests across a compact view round trip", {timeout: 55_000}, async report => {
  const base = new URL(baseUrl);
  assert.ok(["127.0.0.1", "[::1]", "localhost"].includes(base.hostname), "the gate forwards only to the isolated loopback app");
  const urls = catbeetleAtlasPaths.map(path => new URL(path, base).href);
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, deviceScaleFactor: 1, reducedMotion: "no-preference"});
  const page = await context.newPage();
  const isSheet = request => urls.includes(request.url());
  const requests = [], responses = [], routeErrors = [];
  const gates = new Map(urls.map(url => [url, Promise.withResolvers()]));
  const release = Promise.withResolvers();
  page.on("request", request => { if (isSheet(request)) requests.push(request); });
  page.on("response", response => { if (isSheet(response.request())) responses.push(response); });

  try {
    for (const [url, gate] of gates) {
      await page.route(url, async route => {
        gate.resolve(route.request());
        await release.promise;
        try {
          await route.continue();
        } catch (error) {
          routeErrors.push(`${route.request().url()}: ${error.message}`);
        }
      });
    }
    await installAmbientFramebufferProbe(page, true);
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    const originalRequests = await Promise.race([
      Promise.all([...gates.values()].map(gate => gate.promise)),
      page.waitForTimeout(10_000).then(() => assert.fail("wide Light starts both real catbeetle GETs before the round trip")),
    ]);
    assert.deepEqual(originalRequests.map(request => `${request.method()} ${request.url()}`), urls.map(url => `GET ${url}`));
    assert.deepEqual(responses, [], "both atlas responses are pending before the layout changes");
    const surface = page.locator("[data-cattasks-ambient] canvas");
    const originalCanvas = await surface.elementHandle();
    const assertSameCanvas = async layout => {
      assert.equal(await surface.count(), 1, `${layout} owns one ambient canvas`);
      assert.equal(await originalCanvas.evaluate(canvas => canvas.isConnected && canvas === document.querySelector("[data-cattasks-ambient] canvas")), true, `${layout} retains the original Light canvas`);
    };
    const assertCompactFrame = async layout => {
      const frame = await renderedCompactCatbeetleFrame(page);
      assert.deepEqual([frame.bufferWidth, frame.bufferHeight], [390, 900], `${layout} reaches a fresh compact framebuffer`);
      assert.equal(catbeetleCandidates(frame).length, 0, `${layout} has no catbeetle paint`);
      await assertSameCanvas(layout);
    };

    await page.setViewportSize({width: 390, height: 900});
    await page.waitForFunction(() => document.querySelector("[data-cattasks-ambient] canvas")?.width === 390);
    await assertCompactFrame("compact Task");
    await showButterflyCatalogue(page);
    await assertCompactFrame("compact All tasks");
    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    await page.getByRole("heading", {name: "Ambient fixture", exact: true}).waitFor({state: "visible"});
    await expectAmbient(page, "light", "running");
    await assertCompactFrame("returned compact Task");
    assert.deepEqual(responses, [], "neither response is released during the compact round trip");

    release.resolve();
    await page.unrouteAll({behavior: "wait"});
    for (const request of originalRequests) {
      const response = await request.response();
      if (response) await response.finished();
    }
    await assertCompactFrame("compact Task after release");
    await page.setViewportSize({width: 1440, height: 900});
    const wide = await waitForCatbeetlePaint(page, 1440);
    assert.equal(wide.bufferHeight, 900, "the returned wide Task paints the actual catbeetle");
    await assertSameCanvas("returned wide Task");

    const traffic = requests.map(request => `${request.method()} ${request.url()}`).sort();
    const replyStatus = responses.map(response => `${response.status()} ${response.url()}`).sort();
    const failures = diagnostics.request.map(request => `${request.failure()?.errorText} ${request.url()}`);
    report.diagnostic(JSON.stringify({traffic, replyStatus, failures, routeErrors, compactFrames: 4, returnedWidePaint: true}));
    assertDiagnostics(diagnostics);
    assert.deepEqual(routeErrors, [], "both intercepted requests resume normally");
    assert.deepEqual(traffic, urls.map(url => `GET ${url}`).sort(), "the complete round trip keeps one GET per catbeetle sheet");
    assert.deepEqual(replyStatus, urls.map(url => `200 ${url}`).sort(), "each sheet finishes with one successful response");
    assert.ok(responses.every(response => originalRequests.includes(response.request())), "the original held requests deliver the successful responses");
  } finally {
    release.resolve();
    try {
      await page.unrouteAll({behavior: "wait"});
    } finally {
      try { await context.close(); } finally { await browser.close(); }
    }
  }
});

async function capturePausedLightResize(page, height) {
  await page.evaluate(() => {
    window.__cattasksAmbientFramebuffer = undefined;
    window.__cattasksAmbientCaptureRequested = true;
  });
  await page.setViewportSize({width: 1440, height});
  await page.waitForFunction(expectedHeight => window.__cattasksAmbientFramebuffer?.bufferHeight === expectedHeight, height);
  return page.evaluate(() => window.__cattasksAmbientFramebuffer);
}

test("wide Capybara Light retains the static catbeetle with Motion off", {timeout: 35_000}, async report => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1440, height: 900}, deviceScaleFactor: 1, reducedMotion: "no-preference"});
    try {
      const page = await context.newPage();
      await page.addInitScript(() => localStorage.setItem("cattasks-ambient-motion", "false"));
      const readSheets = await observeCatbeetleSheets(page);
      await installAmbientFramebufferProbe(page, true);
      const diagnostics = await prepare(page);
      assert.equal(await (await motionButton(page)).getAttribute("aria-pressed"), "false", "the real Motion control is off on cold Light entry");
      await page.keyboard.press("Escape");
      await expectAmbient(page, "light", "paused");
      await page.waitForFunction(paths => paths.every(path => window.__ambientCatbeetleSheets.decoded.includes(path)), [beeAtlasPath, ...catbeetleAtlasPaths]);
      await settle(page);
      await capturePausedLightResize(page, 901);
      const frame = await capturePausedLightResize(page, 900);
      const sprites = catbeetleCandidates(frame).filter(sprite => sprite.x >= frame.bufferWidth * .58 && sprite.y <= frame.bufferHeight * .86);
      assert.equal(frame.bufferWidth, 1440, "the paused frame uses the actual 1440px drawing surface");
      assert.ok(sprites.length, "wide Light paints the static catbeetle with Motion off");
      assert.equal((await ambientSurface(page)).state, "paused", "painting the static scene does not enable Motion");
      const sheets = await readSheets();
      report.diagnostic(JSON.stringify({phase: "1440px paused Light", sprite: sprites[0], ...sheets}));
      assertCatbeetleSheetWork(sheets, catbeetleAtlasPaths, "wide Motion off retains its eligible art");
      assertDiagnostics(diagnostics);
    } finally { await context.close(); }
  } finally { await browser.close(); }
});

test("a delayed catbeetle bitmap stays out of the new ambient scene after a shrink and theme change", {timeout: 45_000}, async report => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1440, height: 900}, deviceScaleFactor: 1, reducedMotion: "no-preference"});
    try {
      const page = await context.newPage();
      const heldPath = catbeetleAtlasPaths[0];
      const readSheets = await observeCatbeetleSheets(page, heldPath);
      await installAmbientFramebufferProbe(page, true);
      const diagnostics = await prepare(page);
      await expectAmbient(page, "light", "running");
      await page.waitForFunction(heldPath => {
        const sheets = window.__ambientCatbeetleSheets;
        const host = document.querySelector("[data-cattasks-ambient]");
        // The live canvas can upload the bee before the host publishes Light.
        return host?.getAttribute("data-ambient-theme") === "light"
          && host.getAttribute("data-ambient-state") === "running"
          && sheets.decoded.includes(heldPath)
          && sheets.beeUploadCanvases.has(host.querySelector("canvas"));
      }, heldPath, {timeout: 10_000});
      const held = await readSheets();
      assert.equal(held.requests.filter(request => request.method === "GET" && request.path === heldPath).length, 1, "the real wide Light scene requests the exact held catbeetle sheet once");
      assert.equal(held.decoded.filter(path => path === heldPath).length, 1, "the controlled decoder has produced exactly one real bitmap for the held sheet");
      assert.ok(!held.closed.includes(heldPath), "the held bitmap has not been closed before it is released to the renderer");
      assert.ok(!held.uploads.some(({path}) => path === heldPath), "the delayed real bitmap has not reached the GPU upload boundary");
      const canvas = await page.locator("[data-cattasks-ambient] canvas").elementHandle();
      assert.ok(canvas, "the wide Light renderer has a connected canvas before the handoff");

      await page.setViewportSize({width: 390, height: 900});
      await page.waitForFunction(() => document.querySelector("[data-cattasks-ambient] canvas")?.width === 390);
      await chooseTheme(page, "Dark");
      await expectAmbient(page, "dark", "running");
      await page.evaluate(() => window.__ambientCatbeetleSheets.release());
      await page.waitForFunction(path => window.__ambientCatbeetleSheets.closed.includes(path), heldPath, {timeout: 10_000});
      await settle(page);
      assert.equal((await ambientSurface(page)).theme, "dark", "settling stale work leaves the new Dark ambient scene current");
      assert.equal(catbeetleCandidates(await renderedAmbientFrame(page)).length, 0, "the new Dark scene paints without a late Light catbeetle");

      const afterThemeChange = await readSheets();
      await chooseTheme(page, "Light");
      await expectAmbient(page, "light", "running");
      assert.equal(catbeetleCandidates(await renderedAmbientFrame(page)).length, 0, "returning to compact Light does not expose the delayed wide actor");
      const compact = await readSheets();
      const catbeetleRequests = ({requests}) => requests.filter(({path}) => catbeetleAtlasPaths.includes(path));
      const catbeetleDecodes = ({started}) => started.filter(path => catbeetleAtlasPaths.includes(path));
      report.diagnostic(JSON.stringify({phase: "stale wide Light work after Dark and compact Light", before: afterThemeChange, after: compact}));
      assert.deepEqual(catbeetleRequests(compact), catbeetleRequests(afterThemeChange), "returning to compact Light starts no new catbeetle request after the handoff");
      assert.deepEqual(catbeetleDecodes(compact), catbeetleDecodes(afterThemeChange), "returning to compact Light starts no new catbeetle decode after the handoff");
      assert.deepEqual(compact.closed.filter(path => path === heldPath), [heldPath], "the single stale bitmap is closed exactly once after release");
      assert.deepEqual(compact.uploads.filter(({path}) => path === heldPath), [], "the released wide bitmap is never uploaded by either compact scene");
      assert.equal((await ambientSurface(page)).canvasCount, 1, "the compact theme handoff retains one renderer canvas");
      assert.equal(await canvas.evaluate(element => element.isConnected && element === document.querySelector("[data-cattasks-ambient] canvas")), true, "compact Light uses the original renderer canvas after the Dark handoff");
      assert.equal(compact.decoded.filter(path => path === beeAtlasPath).length, 1, "the compatible resize and theme handoff retain the original ready bee bitmap");
      assert.ok(!compact.closed.includes(beeAtlasPath), "the ready bee bitmap stays open while its renderer is reused");

      // Compact Khorne makes the live renderer ineligible without unloading
      // the document, so the teardown remains directly observable.
      await chooseTheme(page, "Khorne");
      await expectAmbient(page, "khorne", "paused");
      await page.locator("[data-cattasks-ambient] canvas").waitFor({state: "detached", timeout: 10_000});
      await page.waitForFunction(path => window.__ambientCatbeetleSheets.closed.includes(path), beeAtlasPath, {timeout: 10_000});
      await settle(page);
      const retired = await readSheets();
      assert.equal(await canvas.evaluate(element => element.isConnected), false, "the original canvas detaches when the renderer becomes ineligible");
      assert.equal((await ambientSurface(page)).canvasCount, 0, "the ineligible theme does not attach a replacement canvas");
      assert.deepEqual(retired.closed.filter(path => path === beeAtlasPath), [beeAtlasPath], "renderer teardown closes the previously uploaded bee bitmap exactly once");
      assert.deepEqual(retired.closed.filter(path => path === heldPath), [heldPath], "renderer teardown does not close the already-discarded catbeetle bitmap again");
      assertDiagnostics(diagnostics);
    } finally { await context.close(); }
  } finally { await browser.close(); }
});

function catbeetleTorsoCandidates(frame) {
  // Alpha is measured only after two visible pigments establish a local
  // catbeetle body. A transparent wing alone, a warm bee, or a violet
  // butterfly cannot therefore satisfy this torso observation.
  return catbeetleCandidates(frame).map(candidate => {
    const samples = [...candidate.alphaSamples].sort((left, right) => left - right);
    return {...candidate, torsoAlpha90: samples[Math.floor((samples.length - 1) * .9)]};
  });
}

function trackCatbeetle(frames) {
  // The approved route owns the outer-right lower bay. Restricting selection
  // to its measured visual bank prevents a retained upper butterfly from
  // becoming a nearest-neighbour substitute during a folded pose.
  return trackBody(frames.map(frame => catbeetleTorsoCandidates(frame)
    .filter(candidate => candidate.x >= frame.bufferWidth * .58 && candidate.y <= frame.bufferHeight * .86)
    .map(candidate => ({...candidate, observedAt: frame.observedAt}))));
}

async function renderedCatbeetleFrame(page) {
  for (let attempt = 0; attempt < 4; attempt++) {
    // A 120ms sample can consistently alias a narrow real yaw/wake fringe:
    // the prior 40ms public-frame control exposes the same sub-230 torso
    // alpha that the normal cadence sometimes misses. Keep this local to the
    // Catbeetle cycle; other ambient contracts retain their 120ms cadence.
    const frame = await renderedAmbientFrame(page, 40);
    if (catbeetleCandidates(frame).length) return frame;
  }
  assert.fail("a real ambient frame contains a paired lavender-and-orange catbeetle paint island");
}

async function renderedCompactCatbeetleFrame(page) {
  const requestedAt = await page.evaluate(() => {
    window.__cattasksAmbientFramebuffer = undefined;
    window.__cattasksAmbientCaptureRequested = true;
    return performance.now();
  });
  // Keep the compact observation cadence and leave this request armed while
  // the resized surface produces its next readable framebuffer.
  await page.waitForTimeout(120);
  const capture = await page.waitForFunction(requestedAt => {
    const frame = window.__cattasksAmbientFramebuffer;
    return frame?.observedAt > requestedAt ? frame : null;
  }, requestedAt, {timeout: 5_000});
  try {
    return await capture.jsonValue();
  } finally {
    await capture.dispose();
  }
}

async function collectCatbeetleFrames(page, minimumDurationMs) {
  const frames = [];
  const started = Date.now();
  // The visible cycle lasts 26 seconds.  A fixed 145-frame collection only
  // observes about 17.4 seconds at the former 120ms real-frame
  // cadence, which can end during shelf sleep before a later wake/takeoff.
  // Keep sampling actual framebuffer paint past a complete cycle on every
  // wide page; the outer test timeout remains the hard execution bound.
  do frames.push({...await renderedCatbeetleFrame(page), observedAt: Date.now() - started}); while (Date.now() - started < minimumDurationMs);
  assert.ok(Date.now() - started >= minimumDurationMs, `catbeetle frame collection reaches its ${minimumDurationMs}ms real-time cycle window`);
  return frames;
}

async function catbeetleGeometry(page) {
  const geometry = await protectedButterflyGeometry(page);
  const support = await page.locator("[data-cato-sleep-support='shelf']").evaluate(node => {
    const rect = node.getBoundingClientRect();
    return {x: rect.x, y: rect.y, width: rect.width, height: rect.height};
  });
  return {...geometry, support};
}

function catbeetleInPage(sprite, canvas) {
  return spriteInPage(sprite, canvas);
}

function isSupportedCatbeetle(sprite, geometry) {
  const painted = catbeetleInPage(sprite, geometry.canvas);
  const feet = painted.y + painted.height;
  const horizontalOverlap = painted.x < geometry.support.x + geometry.support.width
    && painted.x + painted.width > geometry.support.x;
  return horizontalOverlap && Math.abs(feet - geometry.support.y) <= 8;
}

function elapsedWindow(track, anchor, afterMs, beforeMs) {
  return track.filter(sprite => sprite.observedAt >= anchor.observedAt + afterMs && sprite.observedAt <= anchor.observedAt + beforeMs);
}

function elapsedSpan(samples) {
  return samples.length > 1 ? samples.at(-1).observedAt - samples[0].observedAt : 0;
}

function firstStableCatbeetleRest(track, geometry, label) {
  for (let index = 0; index < track.length; index++) {
    const rest = elapsedWindow(track, track[index], 0, 360);
    const approach = elapsedWindow(track, track[index], -1_920, -1);
    // A real All-tasks navigation intentionally preserves the active cycle.
    // Its first capture can therefore begin during an already-established
    // sleep. That cluster proves neither a descent nor its onset, so do not
    // let it commit the later descent and wake checks to truncated evidence.
    if (elapsedSpan(rest) < 240 || !rest.every(sprite => isSupportedCatbeetle(sprite, geometry) && distance(sprite, track[index]) <= 2)) continue;
    if (elapsedSpan(approach) < 1_680 || !approach.some(sprite => !isSupportedCatbeetle(sprite, geometry))) continue;
    return index;
  }
  assert.fail(`${label} establishes a stable painted shelf-sleep cluster`);
}

function assertCatbeetleWakesAfterRest(track, restIndex, geometry, label) {
  // Keep wake/takeoff independent of selecting the shelf-contact onset. The
  // planned six-second sleep and gradual wake can put a visible >10px
  // departure beyond the former 6.96s sample horizon; it must still happen
  // before the active 26s cycle can wrap into another sleep.
  const departure = elapsedWindow(track, track[restIndex], 240, 10_000)
    .some(sprite => !isSupportedCatbeetle(sprite, geometry) && distance(sprite, track[restIndex]) > 10);
  assert.ok(departure, `${label} leaves its stable shelf sleep during the same bounded animation cycle`);
}

function assertCatbeetleCycle(track, geometry, label) {
  assert.ok(track.length >= 105, `${label} retains the original minimum count of directly observed catbeetle frames`);
  assert.ok(elapsedSpan(track) >= 12_480, `${label} sustains one visibly distinct lavender-and-orange catbeetle through the observed full cycle`);
  assertSpriteClearance(track, geometry, label);
  const restIndex = firstStableCatbeetleRest(track, geometry, label);
  assertCatbeetleWakesAfterRest(track, restIndex, geometry, label);
  const steps = track.slice(1).map((sprite, index) => distance(sprite, track[index]));
  assert.ok(steps.some(step => step > 2.5), `${label} includes genuine flight between hover and sleep`);
  assert.ok(steps.some(step => step > .15 && step < 1.45), `${label} includes a visibly slow aerial fatigue/hover interval rather than only fixed or fast motion`);
  const resting = elapsedWindow(track, track[restIndex], 0, 360);
  assert.ok(resting.length >= 3, `${label} retains the original three-sample stable shelf cluster`);
  const flight = track.filter(sprite => !isSupportedCatbeetle(sprite, geometry));
  const sleepingArea = resting.reduce((sum, sprite) => sum + sprite.width * sprite.height, 0) / resting.length;
  const flightArea = flight.reduce((sum, sprite) => sum + sprite.width * sprite.height, 0) / Math.max(1, flight.length);
  assert.ok(Math.abs(sleepingArea - flightArea) > 8, `${label} paints a distinct curled resting silhouette instead of freezing its flying pose on the shelf`);
  const beforeRest = elapsedWindow(track, track[restIndex], -1_920, 0);
  const restingFeet = resting.map(sprite => {
    const painted = catbeetleInPage(sprite, geometry.canvas);
    return painted.y + painted.height;
  });
  // The broad shelf-proximity predicate deliberately accepts an 8px contact
  // envelope. It is right for locating a support, but it must not reclassify
  // a visibly descending painted body as already resting before its feet reach
  // the stable observed shelf pose. Measure descent against that actual pose.
  const restingContact = restingFeet.reduce((sum, feet) => sum + feet, 0) / restingFeet.length;
  assert.ok(Math.max(...restingFeet) - Math.min(...restingFeet) <= 2, `${label} establishes one stable painted shelf-contact cluster before comparing descent`);
  const lowerAerial = beforeRest.filter(sprite => {
    const painted = catbeetleInPage(sprite, geometry.canvas);
    return painted.y + painted.height <= restingContact - 3;
  });
  assert.ok(lowerAerial.length >= 4 && elapsedSpan(lowerAerial) >= 360, `${label} visibly descends through a lower aerial tired stage before shelf sleep`);
  const lowerFeet = lowerAerial.map(sprite => {
    const painted = catbeetleInPage(sprite, geometry.canvas);
    return painted.y + painted.height;
  });
  const earlierFlight = elapsedWindow(track, track[restIndex], -8_400, -3_000).filter(sprite => !isSupportedCatbeetle(sprite, geometry));
  if (earlierFlight.length) {
    const earlierFeet = earlierFlight.map(sprite => {
      const painted = catbeetleInPage(sprite, geometry.canvas);
      return painted.y + painted.height;
    });
    assert.ok(Math.max(...lowerFeet) >= Math.min(...earlierFeet) + 5, `${label} has a visibly lower tired descent before its supported rest`);
  }
  const footprint = spriteFootprintChanges(track);
  assert.ok(footprint.width > 2 || footprint.height > 2 || footprint.aspect > .1, `${label} visibly changes its articulated painted silhouette across flight, fatigue, sleep, and wake`);
  const airborne = track.filter(sprite => !isSupportedCatbeetle(sprite, geometry));
  const airborneFootprint = spriteFootprintChanges(airborne);
  assert.ok(airborne.length >= 12 && elapsedSpan(airborne) >= 1_320, `${label} observes enough real airborne torso samples to reject an endpoint-only opacity pass`);
  assert.ok(airborneFootprint.width > 2 || airborneFootprint.height > 2 || airborneFootprint.aspect > .1, `${label} observes the torso through materially different real airborne poses`);
  // A sampled fully painted torso core reaches 253–255 alpha.  230 leaves
  // room for framebuffer sampling yet rejects the observed 185–191 alpha
  // source-over midpoint from two half-alpha body cells.
  assert.ok(airborne.every(sprite => sprite.torsoAlpha90 >= 230), `${label} keeps the visible paired orange-and-lavender torso core opaque through every observed airborne pose, rather than source-over fading it at a turn`);
}

test("Capybara Light catbeetle visibly tires, sleeps on the real shelf, and wakes safely", {timeout: 165_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page);
    const catbeetleAsset = page.waitForResponse(response => new URL(response.url()).pathname === "/cattasks/ambient/catbeetle-flight-v2-atlas.webp");
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    assert.equal((await catbeetleAsset).status(), 200, "Light fetches its supplied catbeetle atlas before rendered-cycle evidence");
    await page.waitForTimeout(300);

    const taskGeometry = await catbeetleGeometry(page);
    assert.equal(taskGeometry.page, "task", "wide cycle starts on the real Task page");
    assert.equal(taskGeometry.compact, "false", "wide Task provides the measured shelf bank");
    assert.ok(taskGeometry.support.width > 0 && taskGeometry.support.height > 0, "wide Task exposes the actual decorative shelf support marker");
    assertCatbeetleCycle(trackCatbeetle(await collectCatbeetleFrames(page, 30_000)), taskGeometry, "wide Task catbeetle");

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    await expectAmbient(page, "light", "running");
    // All tasks navigation changes the layout and ambient scene.
    // Let the layout settle and prime one public framebuffer sample at the
    // default cadence before collecting Catbeetle frames at 40ms.
    await settle(page);
    await renderedAmbientFrame(page);
    const allTasksGeometry = await catbeetleGeometry(page);
    assert.equal(allTasksGeometry.page, "all-tasks", "wide cycle also visits the real All tasks page");
    assert.equal(allTasksGeometry.compact, "false", "wide All tasks provides the measured shelf bank");
    assert.ok(allTasksGeometry.support.width > 0 && allTasksGeometry.support.height > 0, "wide All tasks exposes the actual decorative shelf support marker");
    // The actor keeps its active phase across the real route change.  Thirty
    // seconds can start in sleep, then reach the next fully observed descent
    // too late to witness its wake; 34s bounds that one phase-dependent gap.
    assertCatbeetleCycle(trackCatbeetle(await collectCatbeetleFrames(page, 34_000)), allTasksGeometry, "wide All tasks catbeetle");

    await page.setViewportSize({width: 390, height: 900});
    await settle(page);
    const compactGeometry = await protectedButterflyGeometry(page);
    assert.equal(compactGeometry.compact, "true", "390px reaches a real compact Capybara header");
    await page.waitForFunction(() => {
      const canvas = document.querySelector("[data-cattasks-ambient] canvas");
      return canvas?.width === 390 && canvas.height === 900;
    }, undefined, {timeout: 5_000});
    const compactFrames = [];
    for (let index = 0; index < 18; index++) {
      const frame = await renderedCompactCatbeetleFrame(page);
      assert.deepEqual([frame.bufferWidth, frame.bufferHeight], [390, 900], "each compact observation comes from the resized drawing buffer");
      if (index > 0) assert.ok(frame.observedAt > compactFrames.at(-1).observedAt, "each compact observation reads a fresh framebuffer");
      compactFrames.push(frame);
    }
    assert.equal(compactFrames.some(frame => catbeetleCandidates(frame).length > 0), false, "compact non-fitting layout omits the catbeetle instead of clipping a partial flight or sleep in any independently observed frame");
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

// The bee route is deliberately identified from its visible header-sized
// honey/brown body, rather than actor state, a Pixi container, or a route
// waypoint. WebGL y grows upward: the upper shelf/header is therefore the
// high raw-y band, not raw y < 270.
function headerBeeCandidates(frame) {
  const parts = frame.bee.filter(component => (
    // The real bee can expose two narrow visible body/wing islands. Admit a
    // small raw island here, then require the public aggregate below to meet
    // the normal sprite footprint rather than losing a genuine split body.
    component.count >= 8 && component.width >= 6 && component.width <= 42
      && component.height >= 12 && component.height <= 40
      && component.y > frame.bufferHeight - 270
  ));
  const joined = [...parts];
  for (let leftIndex = 0; leftIndex < parts.length; leftIndex++) for (let rightIndex = leftIndex + 1; rightIndex < parts.length; rightIndex++) {
    const left = parts[leftIndex], right = parts[rightIndex];
    if (distance(left, right) > 22) continue;
    const count = left.count + right.count;
    const minX = Math.min(left.minX, right.minX), maxX = Math.max(left.maxX, right.maxX);
    const minY = Math.min(left.minY, right.minY), maxY = Math.max(left.maxY, right.maxY);
    const width = maxX - minX, height = maxY - minY;
    if (width > 42 || height > 40) continue;
    joined.push({count, x: (left.x * left.count + right.x * right.count) / count, y: (left.y * left.count + right.y * right.count) / count, minX, maxX, minY, maxY, width, height});
  }
  // A sprite can expose both a body island and a joined wing/body island in
  // one frame. Collapse only overlapping alternatives before looking for a
  // second distinct visible bee.
  const distinct = joined.sort((left, right) => right.count - left.count).reduce((unique, candidate) => (
    unique.some(current => distance(current, candidate) < 14) ? unique : [...unique, candidate]
  ), []);
  // `bee` is intentionally a permissive honey/brown framebuffer classifier.
  // Remove the other independently classified public paint islands before
  // deciding whether a second compatible bee exists; neither test metadata
  // nor a Pixi actor identity participates in this decision.
  const copper = joinedSpriteComponents(frame.butterflyCopper);
  return distinct.filter(candidate => (
    candidate.width >= 16 && candidate.width <= 42 && candidate.height >= 12 && candidate.height <= 40
      // A true bee can sit near copper-coloured wing paint: live captured
      // frames have bee honey count ~66–75 beside a 43–45 copper island.
      // Reject only an independently copper-dominant silhouette, whose close
      // copper pigment is at least 78% of the amber candidate (the observed
      // butterfly is 103–171 versus 97–149 copper pixels).
      && !copper.some(sprite => distance(sprite, candidate) < 30 && sprite.count >= candidate.count * .78)
  ));
}

async function publicBeeGeometry(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("[data-cattasks-ambient] canvas");
    if (!canvas) throw new Error("ambient canvas is unavailable for the public bee route observation");
    const rect = canvas.getBoundingClientRect();
    const anchor = name => {
      const node = name === "study" || name === "nook"
        ? document.querySelector(`[data-capybara-art='${name}']`)
        : document.querySelector(`[data-cattasks-bee-anchor='${name}']`);
      if (!node) return null;
      const art = node.getBoundingClientRect();
      if (!art.width || !art.height) return null;
      const contact = name === "sprout" ? {x: .49, y: .02}
        : name === "yarn" ? {x: .47, y: .062}
          : name === "study" ? {x: .60, y: .354} : {x: .75, y: .196};
      return {x: art.x + art.width * contact.x, y: art.y + art.height * contact.y};
    };
    return {canvas: {x: rect.x, y: rect.y, width: rect.width, height: rect.height, bufferWidth: canvas.width, bufferHeight: canvas.height}, sprout: anchor("sprout"), yarn: anchor("yarn"), study: anchor("study"), nook: anchor("nook")};
  });
}

function beePointInPage(candidate, canvas) {
  return {
    x: canvas.x + candidate.x * canvas.width / canvas.bufferWidth,
    y: canvas.y + (canvas.bufferHeight - candidate.y) * canvas.height / canvas.bufferHeight,
  };
}

function beeOverlapsCatbeetle(candidate, frame) {
  return catbeetleCandidates(frame).some(catbeetle => (
    candidate.minX < catbeetle.maxX + 4 && candidate.maxX > catbeetle.minX - 4
      && candidate.minY < catbeetle.maxY + 4 && candidate.maxY > catbeetle.minY - 4
  ));
}

async function capturePublicBee(page, reference, landing) {
  const [frame, geometry] = await Promise.all([renderedAmbientFrame(page), publicBeeGeometry(page)]);
  const catbeetles = catbeetleCandidates(frame);
  const candidates = headerBeeCandidates(frame);
  const target = reference ?? (landing ? geometry[landing] : null);
  const catBody = candidate => catbeetles.some(catbeetle => distance(candidate, catbeetle) < 14);
  const ordered = target ? [...candidates].sort((left, right) => distance(beePointInPage(left, geometry.canvas), target) - distance(beePointInPage(right, geometry.canvas), target)) : candidates;
  const candidate = ordered.find(item => !catBody(item)) ?? null;
  const compatible = candidates.filter(item => !catBody(item));
  assert.ok(compatible.length <= 1, "one visible honey-and-brown bee track is painted in the measured header band, not a second distinct bee");
  // A local orange Catbeetle shell can fall inside the broad honey classifier.
  // Do not silently remove a nearby candidate: an exact-centroid match is
  // ambiguous public paint and must fail rather than hide a true overlap;
  // any separately resolved body still proceeds to the bounds overlap check.
  if (target && ordered[0] && catBody(ordered[0]) && distance(beePointInPage(ordered[0], geometry.canvas), target) <= 48) {
    assert.fail("the public honey candidate is inseparable from a visible paired-pigment Catbeetle body; collision cannot be passed under ambiguous paint");
  }
  const point = candidate ? beePointInPage(candidate, geometry.canvas) : null;
  if (candidate) assert.equal(beeOverlapsCatbeetle(candidate, frame), false, "the visible bee never overlaps a visible paired-pigment Catbeetle");
  return {at: Date.now(), frame, geometry, candidate, point, catbeetleObserved: catbeetles.length > 0, referenceDistance: point && reference ? distance(point, reference) : null};
}

async function waitForCatalogueBeeContact(page, width, contactName, label) {
  await page.setViewportSize({width, height: 900});
  await settle(page);
  const started = Date.now();
  let previous = null;
  let sawCatbeetle = false;
  while (Date.now() - started < 37_000) {
    const sample = await capturePublicBee(page, previous?.point, contactName);
    sawCatbeetle ||= sample.catbeetleObserved;
    const contact = sample.geometry[contactName];
    assert.ok(contact, `${label} exposes its real ${contactName} catalogue-art contact`);
    if (sample.point) {
      const stable = previous?.point && distance(sample.point, previous.point) <= 4;
      if (distance(sample.point, contact) <= 32 && stable) return {...sample, contact, sawCatbeetle};
    }
    previous = sample;
  }
  assert.fail(`${label} visibly reaches and briefly rests on its real sprout or yarn contact`);
}

async function samplesAfterBeeLeaves(page, contact, label) {
  let previous = contact;
  const deadline = Date.now() + 24_000;
  // A 50ms-clipped ticker can stretch a nominal hold well beyond forty
  // framebuffer requests. Keep a real wall-clock ceiling as well as a hard
  // request cap; departure itself is still a >10px observed movement.
  for (let attempt = 0; attempt < 160 && Date.now() < deadline; attempt++) {
    const sample = await capturePublicBee(page, previous.point);
    if (!sample.point) continue;
    if (distance(sample.point, contact.point) > 10) {
      const flight = [previous, sample];
      for (let attempts = 0; flight.length < 4 && attempts < 16; attempts++) {
        const next = await capturePublicBee(page, flight.at(-1).point);
        if (next.point) flight.push(next);
      }
      assert.equal(flight.length, 4, `${label} reaches four bounded visible flight samples`);
      assert.ok(flight.slice(1).filter((entry, index) => distance(entry.point, flight[index].point) > 1).length >= 2, `${label} establishes two meaningful visible flight displacements before navigation`);
      return flight;
    }
    previous = sample;
  }
  assert.fail(`${label} leaves the measured catalogue contact within the bounded 24-second observation window`);
}

async function waitForTaskBeeContact(page, label, requiredPerch) {
  const started = Date.now();
  let previous = null;
  while (Date.now() - started < 37_000) {
    const sample = await capturePublicBee(page, previous?.point);
    const contacts = [sample.geometry.study, sample.geometry.nook].filter(Boolean);
    assert.equal(contacts.length, 2, `${label} exposes both real Task book and owl contacts`);
    if (sample.point) {
      const contact = contacts.sort((left, right) => distance(sample.point, left) - distance(sample.point, right))[0];
      // The resize fixture needs the left study perch even if the bee visits the owl first.
      if ((!requiredPerch || contact === sample.geometry[requiredPerch]) && distance(sample.point, contact) <= 32 &&
        previous?.point && distance(sample.point, previous.point) <= 4) return {...sample, contact};
    }
    previous = sample;
  }
  assert.fail(`${label} visibly reaches and briefly rests on its real ${requiredPerch ?? "books or owl"} contact`);
}

function assertBeeTransition(before, transition, label) {
  const {samples: after, observations, navigatedAt} = transition;
  assert.equal(after.length, 4, `${label} observes four post-navigation samples`);
  const unclassifiable = observations.filter(sample => !sample.point);
  assert.ok(unclassifiable.length <= 1, `${label} permits at most one independently unclassifiable post-navigation paint capture`);
  if (unclassifiable.length) {
    const missingIndex = observations.indexOf(unclassifiable[0]);
    const next = observations[missingIndex + 1];
    assert.ok(next?.point, `${label} resolves an unclassifiable paint capture on the immediately following real frame`);
    // A folded wing can alias the public honey/brown classifier for one
    // capture, but never authorizes dropping a longer disappearance. The
    // 360ms bound is three 120ms framebuffer samples, independent of actor
    // state, and preserves the missing observation for diagnosis.
    assert.ok(next.at - unclassifiable[0].at <= 360, `${label} limits one unclassifiable colour-alias frame to 360ms`);
  }
  assert.ok(after[0].at - navigatedAt <= 600, `${label} reaches its first classifiable post-navigation bee frame within 600ms of the real action`);
  assert.ok(new Set(after.map(sample => `${Math.round(sample.point.x)},${Math.round(sample.point.y)}`)).size >= 3, `${label} has at least three distinct post-navigation flight samples`);
  const all = [...before.slice(-2), ...after];
  for (let index = 1; index < all.length; index++) {
    const gapSeconds = (all[index].at - all[index - 1].at) / 1_000;
    const allowed = 24 + 260 * gapSeconds;
    assert.ok(distance(all[index].point, all[index - 1].point) <= allowed, `${label} has no unoccluded bee teleport or snap (step <= 24px + 260px/s × elapsed)`);
  }
  const incoming = before.slice(1).map((sample, index) => ({x: sample.point.x - before[index].point.x, y: sample.point.y - before[index].point.y})).filter(step => Math.hypot(step.x, step.y) > 1).at(-1);
  const outgoing = after.map((sample, index) => {
    const prior = index ? after[index - 1] : before.at(-1);
    return {x: sample.point.x - prior.point.x, y: sample.point.y - prior.point.y};
  }).find(step => Math.hypot(step.x, step.y) > 1);
  assert.ok(incoming && outgoing, `${label} has meaningful pre- and post-navigation direction evidence rather than stationary subpixel noise`);
  assert.ok(incoming.x * outgoing.x + incoming.y * outgoing.y >= -2, `${label} preserves the initial flight direction until a visible bank rather than reversing at navigation`);
}

async function captureBeeAfterRealNavigation(page, buttonName, headingName, reference) {
  const navigatedAt = Date.now();
  await page.getByRole("button", {name: buttonName, exact: true}).click();
  await page.getByRole("heading", {name: headingName, exact: true}).waitFor({state: "visible"});
  await expectAmbient(page, "light", "running");
  const samples = [], observations = [];
  for (let attempts = 0; samples.length < 4 && attempts < 5; attempts++) {
    const sample = await capturePublicBee(page, samples.at(-1)?.point ?? reference);
    observations.push(sample);
    if (sample.point) samples.push(sample);
  }
  assert.equal(samples.length, 4, `real ${buttonName} navigation reaches four bounded visible bee samples`);
  return {samples, observations, navigatedAt};
}

test("Capybara Light keeps the bee safely painted after a height-only resize with Motion paused", {timeout: 75_000}, async report => {
  const size = {width: 683, height: 900};
  const resizedHeight = 840;
  // Cover the measured left flight band while keeping the earlier study landing clear.
  const obstruction = {x: 172, y: 64, width: 142, height: 60};
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: size, deviceScaleFactor: 1, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page, true);
    await page.addInitScript(() => {
      const observation = window.__pausedBeePaint = {frames: null};
      Object.defineProperty(window, "__cattasksAmbientCaptureRequested", {
        get: () => observation.frames ? observation.frames.length < 8 : observation.requested,
        set: requested => { observation.requested = requested; },
      });
      Object.defineProperty(window, "__cattasksAmbientFramebuffer", {
        get: () => observation.latest,
        set: frame => {
          observation.latest = frame;
          const expected = observation.expectedBuffer;
          if (frame && observation.frames && (!expected || (frame.bufferWidth === expected.width && frame.bufferHeight === expected.height))) {
            observation.frames.push(frame);
          }
        },
      });
    });
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    const contact = await waitForTaskBeeContact(page, "683px Task before the paused resize", "study");
    assert.ok(distance(contact.point, contact.geometry.study) <= 32, "the running bee paints at the real left study perch before the observed flight");

    const deadline = Date.now() + 25_000;
    let flight;
    while (Date.now() < deadline) {
      const sample = await capturePublicBee(page);
      if (sample.point?.x > 190 && sample.point.x < 260) {
        flight = sample;
        break;
      }
    }
    assert.ok(flight, "the real bee leaves the study perch and enters the left half in flight");
    await page.evaluate(() => { window.__pausedBeePaint.frames = []; });
    await page.emulateMedia({reducedMotion: "reduce"});
    await expectAmbient(page, "light", "paused");
    await settle(page);

    const paused = await publicBeeGeometry(page);
    const pausedFrame = await page.evaluate(() => window.__pausedBeePaint.frames.at(-1));
    assert.deepEqual([pausedFrame?.bufferWidth, pausedFrame?.bufferHeight], [size.width, size.height], "pausing reaches a real WebGL paint at the original size");
    const pausedBees = headerBeeCandidates(pausedFrame);
    assert.equal(pausedBees.length, 1, "one bee is visibly painted before changing the paused geometry");
    const oldPaint = spriteInPage(pausedBees[0], paused.canvas);
    const perchPaint = spriteInPage(contact.candidate, contact.geometry.canvas);
    assert.ok(oldPaint.x + oldPaint.width < size.width / 2 && perchPaint.x + perchPaint.width < size.width / 2, "the observed flight and its already verified landing share the same canvas side");

    await page.evaluate(rect => {
      const obstacle = document.createElement("div");
      obstacle.id = "cattasks-test-paused-bee-obstacle";
      obstacle.setAttribute("role", "dialog");
      obstacle.setAttribute("aria-hidden", "true");
      Object.assign(obstacle.style, {position: "fixed", left: `${rect.x}px`, top: `${rect.y}px`,
        width: `${rect.width}px`, height: `${rect.height}px`, pointerEvents: "none"});
      const style = document.createElement("style");
      style.textContent = "#cattasks-test-paused-bee-obstacle{display:none}@media(max-height:850px){#cattasks-test-paused-bee-obstacle{display:block}}";
      document.head.append(style);
      document.querySelector("[data-cattasks-page]").append(obstacle);
    }, obstruction);
    const blocker = page.locator("#cattasks-test-paused-bee-obstacle");
    assert.equal(await blocker.evaluate(node => getComputedStyle(node).display), "none", "the controlled protected region is absent before the height change");

    const resizedSize = {width: size.width, height: resizedHeight};
    await page.evaluate(expectedBuffer => {
      const observation = window.__pausedBeePaint;
      // Arm before resizing so the first new frame is recorded and old-size draws cannot fill the capture budget.
      observation.expectedBuffer = expectedBuffer;
      observation.frames = [];
    }, resizedSize);
    await page.setViewportSize(resizedSize);
    await page.waitForFunction(() => window.__pausedBeePaint.frames.length > 0, null, {timeout: 5_000});
    await settle(page);
    await expectAmbient(page, "light", "paused");

    const geometry = await publicBeeGeometry(page);
    const obstacle = await blocker.evaluate(rectangle);
    const frames = await page.evaluate(() => {
      const observation = window.__pausedBeePaint;
      const frames = observation.frames;
      observation.frames = null;
      observation.requested = false;
      return frames;
    });
    assert.ok(frames.length > 0, "the resize records at least one real WebGL frame");
    assert.deepEqual(obstacle, obstruction, "the height change reveals the controlled rectangle in the measured flight band");
    assert.ok(oldPaint.x >= obstacle.x && oldPaint.y >= obstacle.y &&
      oldPaint.x + oldPaint.width <= obstacle.x + obstacle.width && oldPaint.y + oldPaint.height <= obstacle.y + obstacle.height,
      "the height change places the entire previous bee paint inside the newly protected geometry");
    assert.deepEqual(geometry.study, contact.geometry.study, "the real same-side study perch stays in its measured position");
    assert.equal(overlaps(perchPaint, obstacle), false, "the earlier painted study placement stays clear of the controlled obstacle");
    const paints = frames.map(frame => ({buffer: [frame.bufferWidth, frame.bufferHeight],
      positions: headerBeeCandidates(frame).map(bee => spriteInPage(bee, geometry.canvas))}));
    report.diagnostic(JSON.stringify({oldPaint, obstacle, perchPaint, frames: paints}));
    assertDiagnostics(diagnostics);
    for (const [index, {buffer, positions}] of paints.entries()) {
      const label = `resized WebGL frame ${index + 1}`;
      assert.deepEqual(buffer, [size.width, resizedHeight], `${label} is from a new GPU buffer with only the height changed`);
      assert.equal(positions.length, 1, `${label} already paints one bee while Motion stays paused`);
      const [paint] = positions;
      assert.equal(overlaps(paint, obstacle), false, `${label} clears the newly protected rectangle`);
      assert.ok(paint.x >= 0 && paint.y >= 0 && paint.x + paint.width <= geometry.canvas.width &&
        paint.y + paint.height <= geometry.canvas.height, `${label} fits the relocated bee paint inside the resized canvas`);
    }
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Capybara Light keeps one continuous bee through real Task and All tasks navigation", {timeout: 210_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page);
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    await expectAmbient(page, "light", "running");
    const contact1440 = await waitForCatalogueBeeContact(page, 1440, "sprout", "1440px All tasks");
    const allTasksFlight = await samplesAfterBeeLeaves(page, contact1440, "1440px All tasks");

    const back = await captureBeeAfterRealNavigation(page, "Back to task", "Ambient fixture", allTasksFlight.at(-1).point);
    assert.ok(back.samples[0].at >= back.navigatedAt, "Back transition measures its first rendered arrival after the real action");
    assertBeeTransition(allTasksFlight, back, "real All tasks → Back to task");

    const taskContact = await waitForTaskBeeContact(page, "1440px Task");
    const taskFlight = await samplesAfterBeeLeaves(page, taskContact, "1440px Task");
    const returned = await captureBeeAfterRealNavigation(page, "All tasks", "All tasks", taskFlight.at(-1).point);
    assert.ok(returned.samples[0].at >= returned.navigatedAt, "All tasks transition measures its first rendered arrival after the real action");
    assertBeeTransition(taskFlight, returned, "real Task → All tasks");

    const contact1440Yarn = await waitForCatalogueBeeContact(page, 1440, "yarn", "1440px All tasks");
    assert.ok(contact1440Yarn.point, "1440px catalogue also proves the distinct yarn rest");
    const contact1920 = await waitForCatalogueBeeContact(page, 1920, "sprout", "1920px All tasks");
    assert.ok(contact1920.point, "1920px catalogue contact has visible bee paint");

    const medium = await waitForCatalogueBeeContact(page, 820, "sprout", "820px medium All tasks");
    assert.ok(medium.point, "medium catalogue visibly rests at its real safe sprout contact when its wide pair conflicts");

    await page.setViewportSize({width: 390, height: 900});
    await settle(page);
    const compact = await capturePublicBee(page);
    assert.ok(headerBeeCandidates(compact.frame).length <= 1, "compact catalogue either keeps one quiet hover or omits the non-fitting bee");
    const wideSamples = [contact1440, ...allTasksFlight, ...back.samples, ...taskFlight, ...returned.samples, contact1440Yarn, contact1920];
    assert.ok(wideSamples.some(sample => sample.catbeetleObserved || sample.sawCatbeetle), "wide route evidence directly observes a visible paired-pigment Catbeetle while enforcing bee clearance");
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Capybara Light medium sprout flight survives both real page directions", {timeout: 180_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 820, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page);
    const diagnostics = await prepare(page);
    await expectAmbient(page, "light", "running");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    const sprout = await waitForCatalogueBeeContact(page, 820, "sprout", "820px All tasks");
    const catalogueFlight = await samplesAfterBeeLeaves(page, sprout, "820px All tasks");
    const back = await captureBeeAfterRealNavigation(page, "Back to task", "Ambient fixture", catalogueFlight.at(-1).point);
    assertBeeTransition(catalogueFlight, back, "820px All tasks → Back to task");
    const taskContact = await waitForTaskBeeContact(page, "820px Task");
    const taskFlight = await samplesAfterBeeLeaves(page, taskContact, "820px Task");
    const returned = await captureBeeAfterRealNavigation(page, "All tasks", "All tasks", taskFlight.at(-1).point);
    assertBeeTransition(taskFlight, returned, "820px Task → All tasks");
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});

async function installTaskOnlyBeeObstacle(page, point) {
  return page.evaluate(seed => {
    const root = document.querySelector("[data-cattasks-page]");
    if (!root) throw new Error("real CatTasks page root is unavailable for the controlled geometry fixture");
    const style = document.createElement("style");
    style.id = "cattasks-test-same-side-obstacle-style";
    style.textContent = "#cattasks-test-same-side-obstacle{display:none}[data-cattasks-page='task']>#cattasks-test-same-side-obstacle{display:block}";
    document.head.append(style);
    const obstacle = document.createElement("div");
    obstacle.id = "cattasks-test-same-side-obstacle";
    obstacle.setAttribute("role", "dialog");
    obstacle.setAttribute("aria-hidden", "true");
    Object.assign(obstacle.style, {position: "fixed", left: `${seed.x - 26}px`, top: `${seed.y - 22}px`, width: "52px", height: "44px", pointerEvents: "none"});
    root.append(obstacle);
    return true;
  }, point);
}

async function removeTaskOnlyBeeObstacle(page) {
  await page.evaluate(() => {
    document.querySelector("#cattasks-test-same-side-obstacle")?.remove();
    document.querySelector("#cattasks-test-same-side-obstacle-style")?.remove();
  });
}

test("Capybara Light handles a measured same-side reentry and rapid real-page reversal", {timeout: 210_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page);
    const diagnostics = await prepare(page);
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    const sprout = await waitForCatalogueBeeContact(page, 1440, "sprout", "fixture All tasks");
    await installTaskOnlyBeeObstacle(page, sprout.point);
    assert.equal(await page.locator("#cattasks-test-same-side-obstacle").evaluate(node => getComputedStyle(node).display), "none", "the controlled obstacle is hidden before the real Back action");
    const backStartedAt = Date.now();
    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    await page.getByRole("heading", {name: "Ambient fixture", exact: true}).waitFor({state: "visible"});
    const firstPostBack = await capturePublicBee(page, sprout.point);
    const obstacle = await page.locator("#cattasks-test-same-side-obstacle").evaluate(node => {
      const rect = node.getBoundingClientRect(); return {x: rect.x, y: rect.y, width: rect.width, height: rect.height, display: getComputedStyle(node).display};
    });
    assert.equal(obstacle.display, "block", "the controlled noninteractive obstacle becomes real geometry declaratively when Back reaches Task");
    const samples = [firstPostBack];
    for (let attempt = 0; attempt < 17; attempt++) samples.push(await capturePublicBee(page, sprout.point));
    const missing = samples.findIndex(sample => !sample.point);
    assert.ok(missing >= 0 && missing + 1 < samples.length, "the blocked same-side route has an actually observed missing paint interval");
    const reentry = samples.slice(missing + 1).find(sample => sample.point);
    const absentSince = missing ? samples[missing - 1].at : backStartedAt;
    assert.ok(reentry.at - absentSince <= 550, "same-side reentry remains within the bounded 0.55s observable slack");
    const centre = reentry.geometry.canvas.x + reentry.geometry.canvas.width / 2;
    assert.equal(Math.sign(sprout.point.x - centre), Math.sign(reentry.point.x - centre), "reentry remains on the same visible side of the workspace");
    const painted = spriteInPage(reentry.candidate, reentry.geometry.canvas);
    assert.equal(overlaps(painted, obstacle), false, "reentered bee paints outside the controlled blocked rectangle");
    await removeTaskOnlyBeeObstacle(page);

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    const moving = await samplesAfterBeeLeaves(page, await waitForCatalogueBeeContact(page, 1440, "sprout", "rapid-reversal All tasks"), "rapid-reversal All tasks");
    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    await page.getByRole("heading", {name: "Ambient fixture", exact: true}).waitFor({state: "visible"});
    const intermediateTask = await capturePublicBee(page, moving.at(-1).point);
    assert.ok(intermediateTask.point, "rapid reversal includes one real rendered Task frame before returning to All tasks");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    const reversal = [];
    for (let attempt = 0; reversal.length < 4 && attempt < 20; attempt++) {
      const sample = await capturePublicBee(page, reversal.at(-1)?.point ?? moving.at(-1).point);
      if (sample.point) reversal.push(sample);
    }
    assert.equal(reversal.length, 4, "rapid reversal retains four bounded visible bee observations");
    const rapidSequence = [moving.at(-1), intermediateTask, ...reversal];
    for (let index = 1; index < rapidSequence.length; index++) {
      const gap = (rapidSequence[index].at - rapidSequence[index - 1].at) / 1_000;
      assert.ok(distance(rapidSequence[index].point, rapidSequence[index - 1].point) <= 24 + 260 * gap, "rapid real-page reversal has no visible jump or duplicate track across its real page boundaries");
    }
    assertDiagnostics(diagnostics);
  } finally {
    await removeTaskOnlyBeeObstacle(page).catch(() => undefined);
    await context.close();
    await browser.close();
  }
});

// This deliberately samples the public composited canvas rather than PIXI
// containers, texture names, actors, or route waypoints.  The groups are wide
// enough to tolerate antialiasing/premultiplied alpha, but each later shape
// assertion requires a different observable geometry or phase outcome.
async function motifSamples(page, count = 4, delay = 280) {
  const samples = [];
  for (let index = 0; index < count; index++) {
    samples.push(await renderedAmbientFrame(page, delay));
    if (index + 1 < count) await page.waitForTimeout(delay);
  }
  return samples;
}

function nurgleBodyTracks(samples) {
  const compositions = samples.map(frame => frame.nurgleBodies ?? []);
  const visible = compositions.filter(bodies => bodies.every(Boolean));
  return visible.length ? [visible.map(bodies => bodies[0]), visible.map(bodies => bodies[1])] : [];
}

function horizontalTravel(track) {
  return Math.max(...track.map(body => body.x)) - Math.min(...track.map(body => body.x));
}

async function nurgleGpuUploads(page, route) {
  return page.evaluate(route => window.__cattasksNurgleGpuUploads
    .filter(upload => upload.page === route)
    .map(upload => upload.path), route);
}

function observeNurgleResponses(page) {
  const responses = new Map();
  const requests = new Set();
  const responseListener = response => {
    const path = new URL(response.url()).pathname;
    if (nurgleV2Assets.has(path)) responses.set(path, response);
  };
  const requestListener = request => requests.add(new URL(request.url()).pathname);
  page.on("response", responseListener);
  page.on("request", requestListener);
  return {
    responses,
    requests,
    dispose: () => {
      page.off("response", responseListener);
      page.off("request", requestListener);
    },
  };
}

function observeNurgleRequests(page) {
  const requests = new Set();
  const listener = request => requests.add(new URL(request.url()).pathname);
  page.on("request", listener);
  return {requests, dispose: () => page.off("request", listener)};
}

async function waitForObservedNurglePaths(page, observed, paths, label) {
  const deadline = Date.now() + 10_000;
  while (!paths.every(path => observed.has(path))) {
    if (Date.now() >= deadline) assert.fail(`${label} observes every requested Nurgle asset after its real theme trigger`);
    await page.waitForTimeout(50);
  }
}

test("Nurgle Motion loads the approved Mokhovik and Puzan v2 sheets across real Task and All tasks", {timeout: 75_000}, async () => {
  const startedAt = Date.now();
  // 40s Task / 72s All tasks absolute cutoffs reserve the final 3s of 75s for closeout.
  const taskDeadline = startedAt + 40_000;
  const allTasksDeadline = startedAt + 72_000;
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1799, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  const observed = observeNurgleResponses(page);
  try {
    // Observe from page creation so a future preload cannot evade the public
    // boundary, then start the bounded wait only after Nurgle is requested.
    // The isolated fixture prevents task-provided code from running while the
    // real route, canvas and navigation remain exercised.
    const assets = new Map();
    // Read in the draw wrapper: a static 1920px surface may only paint once,
    // so a later requested animation frame is not evidence that it rendered.
    await installAmbientFramebufferProbe(page, false, false, true);
    await installAmbientGpuUploadProbe(page);
    const diagnostics = await prepare(page);
    observed.requests.clear();
    observed.responses.clear();
    await page.evaluate(() => {
      window.__cattasksNurgleCaptureArmed = true;
      window.__cattasksNurglePaintHistory = [];
    });
    await chooseTheme(page, "Nurgle");
    await expectAmbient(page, "nurgle", "running");
    // Appearance occupies the right gutter while its chooser is open. Close
    // it before measuring the responsive surface, then request a frame only
    // for this enabled moving 1799px case. The 1920px assertion below uses
    // draw-time history and deliberately never asks for a later frame.
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("[role=dialog][data-state=open]"));
    await page.evaluate(() => new Promise(requestAnimationFrame));

    await waitForObservedNurglePaths(page, observed.responses, [...nurgleV2Assets.keys()], "1799px Nurgle idle selection");
    for (const [path, response] of observed.responses) {
      assert.equal(response.status(), 200, `Nurgle Motion serves ${path} to the real browser`);
      const body = await response.body();
      const hash = createHash("sha256").update(body).digest("hex").toUpperCase();
      assets.set(path, hash);
      const {width, height} = pngDimensions(body);
      const expectedSheet = nurgleV2SheetGeometry.get(path);
      assert.deepEqual({width, height}, {width: expectedSheet.width, height: expectedSheet.height}, `${path} retains its approved ${expectedSheet.frames}-frame ${expectedSheet.fps}fps idle-sheet geometry`);
      assert.ok(nurgleV2Assets.has(path), `1799px Nurgle does not preload a non-current action sheet: ${path}`);
    }
    assert.deepEqual(assets, nurgleV2Assets, "1799px Nurgle receives exactly the two approved currently displayed idle sheets");
    assert.ok([...observed.requests].every(path => !/\/(?:action|turn|walk|run)\.png$/i.test(path)), "1799px Nurgle never loads an action sheet that is not selected for the painted idle pair");
    const movingFrames = await nurglePaintSamples(page, 2_900, 3, true);
    const movingTracks = nurgleBodyTracks(movingFrames);
    assert.equal(movingTracks.length, 2, "1799px Nurgle paints exactly its two approved bodies");
    assert.ok(new Set(movingTracks[0].map(body => body.signature)).size > 1, "1799px Nurgle changes only the left painted idle signature");
    assert.equal(new Set(movingTracks[1].map(body => body.signature)).size, 1, "1799px Nurgle keeps the right painted idle signature stable");
    assertNurgleWorkspaceClearance(movingTracks.flat(), await protectedButterflyGeometry(page), "1799px Nurgle");
    await page.evaluate(() => {
      window.__cattasksNurgleCaptureArmed = true;
      window.__cattasksNurglePaintHistory = [];
    });
    await page.setViewportSize({width: 1920, height: 900});
    const staticFrames = await nurglePaintSamples(page, 500, 1);
    const staticTracks = nurgleBodyTracks(staticFrames);
    assert.equal(staticTracks.length, 2, "1920px Nurgle paints the approved pair in the same left-to-right order");
    assert.ok(staticTracks.every(track => horizontalTravel(track) <= 1), "1920px Nurgle keeps both wide-scene bodies static");
    assert.ok(staticTracks.every(track => new Set(track.map(body => body.signature)).size === 1), "1920px Nurgle keeps both wide-scene painted signatures stable");
    assertSpriteClearance(staticTracks.flat(), await protectedButterflyGeometry(page), "1920px Nurgle");
    assert.ok(Date.now() < taskDeadline, "1920px Nurgle Task completes its route verification before the absolute deadline");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    const surface = await ambientSurface(page);
    assert.equal(surface.canvasCount, 0, "catalogue suppresses Nurgle actors rather than retaining an ambient canvas");
    assertDiagnostics(diagnostics);
    assert.ok(Date.now() < allTasksDeadline, "1920px Nurgle All tasks completes its route verification before the absolute deadline");
  } finally {
    await page.evaluate(() => { window.__cattasksNurgleCaptureArmed = false; }).catch(() => {});
    observed.dispose();
    await context.close();
    await browser.close();
  }
});

test("Nurgle Motion keeps one nonblocking ambient surface when an approved turn sheet is unavailable", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1799, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  const observed = observeNurgleRequests(page);
  try {
    // A zero-content success response is a controlled, harmless decoder
    // failure: it exercises the renderer's response without a real network
    // outage or any production implementation knowledge.
    let interceptedTurn = false, interceptedIdle = false;
    await page.route(url => {
      const requestUrl = new URL(url);
      return requestUrl.pathname === "/cattasks/ambient/nurgle/mokhovik/turn.png"
        && requestUrl.searchParams.get("revision") === "20261201";
    }, route => {
      interceptedTurn = true;
      return route.fulfill({status: 204});
    });
    await page.route("**/cattasks/ambient/nurgle/puzan/idle.png*", route => {
      interceptedIdle = true;
      return route.fulfill({status: 204});
    });
    await installAmbientFramebufferProbe(page, true, true, true);
    await installAmbientGpuUploadProbe(page);
    const diagnostics = await prepare(page);
    observed.requests.clear();
    await chooseTheme(page, "Nurgle");
    await waitForObservedNurglePaths(page, observed.requests, ["/cattasks/ambient/nurgle/puzan/idle.png"], "current-idle fallback");
    assert.equal(interceptedIdle, true, "the actually selected Puzan idle decode failure is exercised at the browser boundary");
    assert.equal(interceptedTurn, false, "an unavailable turn sheet cannot break the scene because it is not preloaded");
    const uploads = await nurgleGpuUploads(page, "task");
    assert.ok(uploads.every(path => nurgleV2Assets.has(path)), "fallback never uploads a hidden action or turn sheet");
    let surface = await ambientSurface(page);
    assert.ok(surface.canvasCount <= 1, "a missing current idle sheet leaves at most one nonblocking fallback ambient canvas on Task");
    assert.equal(surface.pointerEvents, "none", "the fallback ambient layer cannot intercept Task controls");

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    surface = await ambientSurface(page);
    assert.ok(surface.canvasCount <= 1, "catalogue fallback retains at most one inert ambient surface");
    assert.equal(surface.pointerEvents, "none", "catalogue fallback surface cannot intercept controls");
    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    await page.getByRole("heading", {name: "Ambient fixture", exact: true}).waitFor({state: "visible"});
    assertDiagnostics(diagnostics);
  } finally {
    observed.dispose();
    await context.close();
    await browser.close();
  }
});

test("approved Dark halo and four deity motifs remain distinguishable across the representative responsive matrix", {timeout: 150_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  const ambientRequests = new Set();
  const requestListener = request => ambientRequests.add(new URL(request.url()).pathname);
  page.on("request", requestListener);
  try {
    await installAmbientFramebufferProbe(page, true, true);
    const diagnostics = await prepare(page);
    await page.setViewportSize({width: 1440, height: 900});
    await chooseTheme(page, "Dark");
    const darkFrames = await motifSamples(page, 4, 300);
    const cores = darkFrames.flatMap(frame => frame.fireflyCores);
    const halos = darkFrames.flatMap(frame => frame.fireflyHalos);
    assert.ok(cores.length >= 4, "1440px Dark exposes real bounded warm cores before evaluating their halo profile");
    assert.ok(cores.some(point => point.width >= 3 && point.width <= 18 && point.height >= 3 && point.height <= 18), "1440px Dark keeps a compact 3–5 CSS px-scale core rather than only broad ambient paint");
    // Main's old concentric Graphics rings produce a hollow/broad public
    // profile. A smooth radial halo must retain a locally balanced footprint
    // at this bounded scale; this is a geometry negative, not a PIXI-type
    // or texture implementation assertion.
    assert.ok(halos.some(halo => halo.shoulder >= 20 && halo.tail >= 22 && halo.shoulder > halo.tail * 1.3), "1440px Dark rejects the old hollow/concentric profile and retains a real-inner, smoothly decaying outer radial tail");
    // The responsive policy gates the observable browser surface, rather than
    // treating a width as sufficient. These ineligible Task, short and
    // catalogue cases must not quietly retain a hidden canvas or request art.
    const cases = [
      {theme: "Nurgle", construction: "Industrial", width: 390, height: 844, page: "task", eligible: false},
      {theme: "Khorne", construction: "Armor", width: 900, height: 900, page: "task", eligible: false},
      {theme: "Tzeentch", construction: "Industrial", width: 1151, height: 900, page: "task", eligible: false},
      {theme: "Slaanesh", construction: "Gothic", width: 1360, height: 900, page: "task", eligible: false},
      {theme: "Khorne", construction: "Armor", width: 1440, height: 900, page: "task", eligible: false},
      {theme: "Nurgle", construction: "Armor", width: 1600, height: 900, page: "task", eligible: false},
      {theme: "Khorne", construction: "Armor", width: 1360, height: 739, page: "task", eligible: false},
      {theme: "Tzeentch", construction: "Industrial", width: 1360, height: 740, page: "task", eligible: false},
      {theme: "Slaanesh", construction: "Gothic", width: 900, height: 900, page: "all", eligible: false},
    ];
    for (const entry of cases) {
      ambientRequests.clear();
      await page.setViewportSize({width: entry.width, height: entry.height});
      await chooseTheme(page, entry.theme);
      await chooseConstruction(page, entry.construction);
      const onAllTasks = await page.getByRole("heading", {name: "All tasks", exact: true}).count() > 0;
      if ((entry.page === "all") !== onAllTasks) {
        await page.getByRole("button", {name: entry.page === "all" ? "All tasks" : "Back to task", exact: true}).click();
        await page.getByRole("heading", {name: entry.page === "all" ? "All tasks" : "Ambient fixture", exact: true}).waitFor({state: "visible"});
      }
      const surface = await ambientSurface(page);
      if (!entry.eligible) {
        assert.ok(surface.canvasCount <= 1, `${entry.width}x${entry.height} ${entry.theme} ${entry.page} retains at most one inert non-actor canvas`);
        assert.equal(surface.pointerEvents, "none", `${entry.width}x${entry.height} ${entry.theme} ${entry.page} keeps any inert canvas noninteractive`);
        assert.equal([...ambientRequests].filter(path => path.includes("/cattasks/ambient/")).length, 0, `${entry.width}x${entry.height} ${entry.theme} ${entry.page} does not download suppressed decorative art`);
      }
    }

    assertDiagnostics(diagnostics);
  } finally {
    page.off("request", requestListener);
    await context.close();
    await browser.close();
  }
});

test("same-frame Motion recovery restores the settled Khorne Armor canvas while Appearance stays open", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1920, height: 900}, reducedMotion: "no-preference"});
  await context.addInitScript(() => {
    window.localStorage.setItem("cattasks-theme", "khorne");
    window.localStorage.setItem("cattasks-header-construction", "armor");
  });
  const page = await context.newPage();
  try {
    await installAmbientFramebufferProbe(page, true, true);
    const diagnostics = await prepare(page);
    await expectAmbient(page, "khorne", "paused");
    assert.equal(await page.locator("[data-v146-header]").getAttribute("data-v146-construction"), "armor", "the seeded header construction is live before the Motion interaction");
    await page.waitForFunction(() => {
      const canvas = document.querySelector("[data-cattasks-ambient] canvas");
      return Boolean(canvas && getComputedStyle(canvas).visibility === "visible");
    });
    const appearance = await openChooser(page);
    await expectAmbient(page, "khorne", "paused");
    await settle(page);
    await page.waitForFunction(() => {
      const canvas = document.querySelector("[data-cattasks-ambient] canvas");
      return Boolean(canvas && getComputedStyle(canvas).visibility === "visible");
    });
    const motion = await motionButton(page);
    assert.equal(await motion.getAttribute("aria-pressed"), "true", "Motion starts enabled before the rapid user interaction");
    const presses = await motion.evaluate(async button => {
      button.click();
      await Promise.resolve();
      const off = button.getAttribute("aria-pressed");
      // Discard the paused frame and arm the public framebuffer probe before
      // the actual ON event, so a later assertion cannot accept stale ink.
      window.__cattasksAmbientFramebuffer = null;
      window.__cattasksAmbientCaptureRequested = true;
      button.click();
      await Promise.resolve();
      return [off, button.getAttribute("aria-pressed")];
    });
    assert.deepEqual(presses, ["false", "true"], "the native Motion control commits OFF then ON in one user interaction turn");
    const recovered = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const canvas = document.querySelector("[data-cattasks-ambient] canvas");
      const framebuffer = window.__cattasksAmbientFramebuffer;
      return {
        canvasVisibility: canvas && getComputedStyle(canvas).visibility,
        chooserOpen: document.querySelector("button[aria-label*='Choose theme']")?.getAttribute("aria-expanded"),
        capturePending: Boolean(window.__cattasksAmbientCaptureRequested),
        freshLeftKhorneInk: Boolean(framebuffer?.khorneCopper?.some(component => component.x < framebuffer.bufferWidth / 2)),
      };
    });
    assert.equal(await appearance.isVisible(), true, "Appearance remains visible while its protected geometry permits only the left Khorne actor");
    assert.equal(recovered.chooserOpen, "true", "same-frame Motion recovery keeps Appearance open");
    assert.equal(recovered.canvasVisibility, "visible", "same-frame Motion recovery restores the settled canvas after the next frames");
    assert.equal(recovered.capturePending, false, "same-frame Motion recovery captures a newly drawn framebuffer rather than retaining the paused frame");
    assert.equal(recovered.freshLeftKhorneInk, true, "same-frame Motion recovery paints fresh public Khorne ink on the allowed left surface");
    assertDiagnostics(diagnostics);
  } finally {
    await context.close();
    await browser.close();
  }
});
