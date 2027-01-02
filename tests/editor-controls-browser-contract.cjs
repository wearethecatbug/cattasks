const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43850";
const testLabel = "Test solution";
const runLabel = "Run Code";
const catalog = {version: 1, tasks: [{
  id: "editor-fixture",
  title: "Editor fixture",
  description: "An inert catalog task for editor presentation checks.",
  entryPoint: "echo",
  starterCode: "function echo(value) { return value; }",
  solution: "function echo(value) { return value; }",
  tests: [{args: ["fixture"], expected: "fixture"}],
}, {
  id: "editor-second-fixture",
  title: "Second editor fixture",
  description: "A second inert task used only to prove current Monaco context.",
  entryPoint: "echo",
  starterCode: "function echo(value) { return value + '!'; }",
  solution: "function echo(value) { return value + '!'; }",
  tests: [{args: ["fixture"], expected: "fixture!"}],
}]};

function contrastRatio(foreground, background) {
  const rgb = value => (value.match(/\d+(?:\.\d+)?/g) ?? []).slice(0, 3).map(Number);
  const luminance = channels => {
    const linear = channels.map(channel => {
      const normalized = channel / 255;
      return normalized <= .04045 ? normalized / 12.92 : ((normalized + .055) / 1.055) ** 2.4;
    });
    return .2126 * linear[0] + .7152 * linear[1] + .0722 * linear[2];
  };
  const [lighter, darker] = [luminance(rgb(foreground)), luminance(rgb(background))].sort((a, b) => b - a);
  return (lighter + .05) / (darker + .05);
}

function assertPaintedRunContrast(face, label) {
  const colors = face.backgroundImage.match(/rgba?\([^)]*\)/g) ?? [];
  assert.ok(colors.length >= 2, `${label} exposes an opaque gradient face in the effective paint layer`);
  assert.ok(colors.every(color => !/rgba\([^,]+,[^,]+,[^,]+,\s*(?:0(?:\.\d+)?|\.\d+)\s*\)/.test(color)), `${label} does not substitute a transparent face for its rendered background`);
  if (face.transparentTexture) {
    assert.notEqual(face.transparentTexture.backgroundImage, "none", `${label} retains a separate decorative texture layer`);
    assert.ok(Number.parseFloat(face.transparentTexture.opacity) < 1, `${label} texture remains translucent and is not treated as the face itself`);
  }
  assert.ok(colors.every(color => contrastRatio(face.color, color) >= 4.5), `${label} foreground meets the normal-text 4.5:1 contrast minimum against every opaque stop of its painted face`);
}

async function paintedRunFace(runButton) {
  return runButton.evaluate(node => {
    const button = getComputedStyle(node);
    const before = getComputedStyle(node, "::before");
    const after = getComputedStyle(node, "::after");
    const topmostOpaqueFace = [after, before].find(style => style.backgroundImage !== "none" && style.opacity === "1" && style.mixBlendMode === "normal");
    const face = topmostOpaqueFace ?? button;
    return {
      color: button.color,
      backgroundImage: face.backgroundImage,
      // The ordinary themes retain this translucent texture above the opaque
      // button gradient. It is recorded rather than treated as a black fill.
      transparentTexture: topmostOpaqueFace ? null : {backgroundImage: before.backgroundImage, opacity: before.opacity, mixBlendMode: before.mixBlendMode},
    };
  });
}

test("CatTasks painted Run contrast oracle rejects an insufficient opaque face", () => {
  assert.throws(
    () => assertPaintedRunContrast({color: "rgb(255, 255, 255)", backgroundImage: "linear-gradient(rgb(255, 255, 255), rgb(250, 250, 250))", transparentTexture: null}, "negative control"),
    /4\.5:1/,
    "the painted-face oracle rejects a plausible low-contrast regression",
  );
});

function diagnosticsFor(page) {
  const diagnostics = {console: [], page: [], request: [], response: [], catalogRequests: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.request.push(`${request.method()} ${request.url()}`));
  page.on("response", response => {
    if (response.status() >= 400) diagnostics.response.push(`${response.request().method()} ${response.status()} ${response.url()}`);
  });
  return diagnostics;
}

async function prepare(page) {
  const diagnostics = diagnosticsFor(page);
  await page.route("**/task-catalog.v1.json", route => {
    diagnostics.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
    return route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
  });
  const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
  assert.equal(response?.status(), 200, "the isolated dashboard route responds successfully");
  await page.getByRole("button", {name: testLabel, exact: true}).waitFor();
  await page.getByRole("button", {name: runLabel, exact: true}).waitFor();
  await page.getByLabel("User JavaScript code").waitFor();
  return diagnostics;
}

async function visibleCursor(page, text) {
  const cursor = page.getByText(text, {exact: true}).filter({visible: true});
  await cursor.waitFor({state: "visible"});
  assert.equal(await cursor.count(), 1, `one visible cursor context reports ${text}`);
  return cursor;
}

async function measuredControls(page) {
  return page.evaluate(() => {
    const heading = document.getElementById("taskSolutionHeading");
    const editorContext = heading?.parentElement?.querySelector("[role='group'][aria-label='Editor context']");
    const language = [...(editorContext?.querySelectorAll("span") ?? [])].find(node => node.textContent?.trim() === "JavaScript");
    const output = document.getElementById("taskOutputHeading");
    const test = document.querySelector("button[aria-label='Test solution']");
    const run = document.querySelector("button[aria-label='Run Code']");
    if (!heading || !language || !output || !test || !run) throw new Error("editor controls unavailable");
    const read = node => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {width: rect.width, height: rect.height, fontSize: style.fontSize, fontWeight: style.fontWeight, color: style.color, backgroundColor: style.backgroundColor, backgroundImage: style.backgroundImage, border: style.border, boxShadow: style.boxShadow};
    };
    const decoration = (node, pseudo) => {
      const style = getComputedStyle(node, pseudo);
      return {
        content: style.content,
        width: style.width,
        height: style.height,
        color: style.color,
        backgroundColor: style.backgroundColor,
        borderLeftColor: style.borderLeftColor,
        borderLeftWidth: style.borderLeftWidth,
        borderTopWidth: style.borderTopWidth,
        borderBottomWidth: style.borderBottomWidth,
        clipPath: style.clipPath,
        display: style.display,
      };
    };
    const hiddenDecoration = node => [...node.querySelectorAll("[aria-hidden='true']")].flatMap(child => {
      const rect = child.getBoundingClientRect();
      const style = getComputedStyle(child);
      const own = {text: child.textContent ?? "", width: `${rect.width}px`, height: `${rect.height}px`, color: style.color, backgroundColor: style.backgroundColor, borderLeftColor: style.borderLeftColor, borderLeftWidth: style.borderLeftWidth, borderTopWidth: style.borderTopWidth, borderBottomWidth: style.borderBottomWidth, clipPath: style.clipPath};
      return [own, decoration(child, "::before"), decoration(child, "::after")];
    });
    const solutionCard = heading.closest("section");
    const headingGroup = heading.parentElement;
    const header = heading.closest("header");
    if (!solutionCard || !headingGroup || !header) throw new Error("solution card or semantic header unavailable");
    const rect = node => { const value = node.getBoundingClientRect(); return {left: value.left, top: value.top, right: value.right, bottom: value.bottom, width: value.width, height: value.height}; };
    return {
      heading: read(heading), language: read(language), output: read(output), test: read(test), run: read(run),
      solutionCard: rect(solutionCard), header: rect(header), headingGroup: rect(headingGroup), languageBox: rect(language), headingBox: rect(heading),
      buttonPadding: {test: getComputedStyle(test).padding, run: getComputedStyle(run).padding},
      materials: [test, run].map(node => {
        const materialOwner = node.closest("[data-material]") ?? node.parentElement?.closest("[data-material]");
        return materialOwner?.getAttribute("data-material") ?? null;
      }),
      textureLayers: [test, run].map(node => {
        const style = getComputedStyle(node, "::before");
        return {backgroundImage: style.backgroundImage, opacity: style.opacity, pointerEvents: style.pointerEvents};
      }),
      labels: [test, run].map(node => [...node.children].filter(child => child.getAttribute("aria-hidden") !== "true").map(child => child.textContent?.trim() ?? "")),
      icons: [test, run].map(node => [...node.querySelectorAll("[aria-hidden='true']")].map(child => ({tagName: child.tagName, text: child.textContent?.trim() ?? ""}))),
      headingMarkers: [decoration(heading, "::before"), decoration(heading, "::after"), ...hiddenDecoration(heading)],
      triangles: [decoration(run, "::before"), decoration(run, "::after"), ...hiddenDecoration(run)],
    };
  });
}

async function replaceEditor(page, code) {
  const actual = await page.evaluate(expected => {
    const model = window.monaco?.editor.getModels().find(candidate => candidate.uri.path === "/solution-editor-fixture.js");
    if (!model) throw new Error("editor fixture model is unavailable");
    model.setValue(expected);
    return model.getValue();
  }, code);
  assert.equal(actual, code, "the editor fixture must contain the exact submitted inert program");
}

async function readTerminalOutput(page, expected) {
  const output = page.getByRole("tabpanel").locator("pre[aria-live='polite']");
  await page.waitForFunction(
    ({source, flags}) => {
      const node = document.querySelector("[role='tabpanel']:not([hidden]) pre[aria-live='polite']");
      return Boolean(node && new RegExp(source, flags).test(node.textContent?.trim() ?? ""));
    },
    {source: expected.source, flags: expected.flags},
    {timeout: 5_000},
  );
  return (await output.textContent()).trim();
}

async function readRunDetail(panel, label) {
  return panel.locator("dt").evaluateAll((terms, expectedLabel) => {
    const term = terms.find(node => node.textContent?.trim() === expectedLabel);
    const definition = term?.nextElementSibling;
    if (!term || definition?.tagName !== "DD") throw new Error(`missing ${expectedLabel} detail row`);
    return definition.textContent?.trim() ?? "";
  }, label);
}

async function assertNamedRunResult(page, actual) {
  const results = page.getByRole("tabpanel", {name: "Tests", exact: true});
  await results.getByText("Run completed", {exact: true}).waitFor({state: "visible"});
  assert.equal(await readRunDetail(results, "Actual"), JSON.stringify(actual), "Run Results serialize the entry-point value in the Actual detail row");
}

const monacoLoaderUrl = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs/loader.js";
const monacoEditorModuleUrl = new URL("editor/editor.main.js", monacoLoaderUrl).href;
const monacoEditorStylesheetUrl = new URL("editor/editor.main.css", monacoLoaderUrl).href;
const userCodeLabel = "User JavaScript code";
const retryEditorLabel = "Retry editor";

const scrollPaneLabels = [userCodeLabel, "Reference JavaScript code"];

async function observeEditorScroll(page) {
  await page.evaluate(labels => {
    const inputEvents = [];
    for (const type of ["wheel", "touchstart", "touchmove", "touchend", "touchcancel"]) {
      document.addEventListener(type, event => {
        const pane = event.target instanceof Element
          ? event.target.closest(".monaco-editor")?.querySelector("textarea")?.getAttribute("aria-label")
          : null;
        const receipt = {type, pane: labels.includes(pane) ? pane : null, trusted: event.isTrusted,
          cancelable: event.cancelable, delta: type === "wheel" ? event.deltaY : null,
          y: type.startsWith("touch") ? event.changedTouches[0]?.clientY ?? null : null, prevented: false};
        inputEvents.push(receipt);
        setTimeout(() => { receipt.prevented = event.defaultPrevented; }, 0);
      }, {capture: true, passive: true});
    }
    window.__editorScrollEvents = inputEvents;
  }, scrollPaneLabels);
}

async function editorScrollState(input) {
  return input.evaluate(node => {
    const editor = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(node));
    const text = editor?.getDomNode()?.querySelector(".view-lines");
    const model = editor?.getModel();
    const root = document.scrollingElement;
    const output = document.getElementById("taskOutputHeading");
    if (!text || !model || !root || !output) throw new Error("Live Monaco, document scroller and Output are required");
    const box = editor.getDomNode().getBoundingClientRect();
    const textBox = text.getBoundingClientRect();
    const outputBox = output.getBoundingClientRect();
    const active = document.activeElement;
    const touchX = Math.round(Math.min(box.right - 16, textBox.left + 55));
    const touchY = Math.round((Math.max(0, box.top + 8) + Math.min(innerHeight, box.bottom - 8)) / 2);
    const hit = document.elementFromPoint(touchX, touchY);
    return {
      inner: editor.getScrollTop(),
      innerMax: editor.getScrollHeight() - editor.getLayoutInfo().height,
      lines: editor.getVisibleRanges().map(range => [range.startLineNumber, range.endLineNumber]),
      outer: root.scrollTop,
      outerMax: root.scrollHeight - root.clientHeight,
      output: outputBox.top >= 0 && outputBox.bottom <= innerHeight,
      outputTop: outputBox.top,
      outputBottom: outputBox.bottom,
      viewport: {width: innerWidth, height: innerHeight, dpr: devicePixelRatio},
      focus: active === node ? "editor" : active?.getAttribute("aria-label") ?? active?.tagName,
      point: {x: touchX, y: touchY},
      hitsText: text.contains(hit),
      events: window.__editorScrollEvents.length,
    };
  });
}

async function positionMonacoScroll(page, input, position, short, outer = null) {
  await input.evaluate((node, fraction) => {
    const editor = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(node));
    const max = editor.getScrollHeight() - editor.getLayoutInfo().height;
    editor.setScrollTop(fraction * max, window.monaco.editor.ScrollType.Immediate);
  }, position);
  await settledEditorScroll(page, input);
  await input.evaluate((node, {short, outer}) => {
    const root = document.scrollingElement;
    const outputBottom = document.getElementById("taskOutputHeading").getBoundingClientRect().bottom;
    const editorTop = node.closest(".monaco-editor").getBoundingClientRect().top;
    const top = short ? window.scrollY + outputBottom - (innerHeight + 12)
      : Math.min(root.scrollHeight - root.clientHeight - 96, Math.max(96, window.scrollY + editorTop - 140));
    window.scrollTo({top: outer ?? top, behavior: "instant"});
  }, {short, outer});
  return settledEditorScroll(page, input);
}

async function scrollEditorInput(page, cdp, kind, point, direction) {
  if (kind === "touch") {
    const send = (type, y) => cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{x: point.x, y}],
    });
    await send("touchStart", point.y);
    for (const distance of [22, 40, 60, 80]) {
      await page.waitForTimeout(35);
      await send("touchMove", point.y - direction * distance);
    }
    // Finish after a pause so a single gesture is comparable without a fling.
    await page.waitForTimeout(120);
    await send("touchEnd");
  } else {
    await page.mouse.move(point.x, point.y);
    const deltas = kind === "wheel" ? [64] : [4, 4, 4, 4, 4, 4];
    for (const delta of deltas) {
      await page.mouse.wheel(0, direction * delta);
      await page.waitForTimeout(34);
    }
  }
}

async function settledEditorScroll(page, input) {
  let previous = await editorScrollState(input);
  let unchanged = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    await page.waitForTimeout(40);
    const current = await editorScrollState(input);
    unchanged = previous.inner === current.inner && previous.outer === current.outer ? unchanged + 1 : 0;
    if (unchanged === 4) return current;
    previous = current;
  }
  assert.fail("The editor and page scroll offsets did not settle");
}

async function sendOverEditor(page, cdp, input, kind, before, direction, scenario) {
  assert.equal(before.hitsText, true, `${scenario} hits visible Monaco text (${JSON.stringify(before)})`);
  await scrollEditorInput(page, cdp, kind, before.point, direction);
  const after = await settledEditorScroll(page, input);
  const label = await input.getAttribute("aria-label");
  const events = await page.evaluate(start => window.__editorScrollEvents.slice(start), before.events);
  const trustedInside = events.filter(event => event.trusted && event.pane === label);
  if (kind === "touch") {
    const [start] = trustedInside;
    const move = trustedInside.find(event => event.type === "touchmove");
    const end = trustedInside.at(-1);
    // Native panning can cancel the DOM touch stream before the sent touchEnd.
    assert.ok(start?.type === "touchstart" && move && (start.y - move.y) * direction > 0
      && ["touchend", "touchcancel"].includes(end?.type),
    `${scenario} receives trusted touch start, motion and termination (${JSON.stringify(events)})`);
  } else {
    const expected = kind === "wheel" ? [64] : [4, 4, 4, 4, 4, 4];
    assert.deepEqual(trustedInside.filter(event => event.type === "wheel").map(event => event.delta),
      expected.map(delta => delta * direction), `${scenario} receives each trusted wheel delta`);
  }
  return {after, events};
}

async function observeContinuousTouch(page, cdp, input, before, direction, output) {
  const send = (type, distance) => cdp.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: type === "touchEnd" ? [] : [{id: 0, x: before.point.x, y: before.point.y - direction * distance}],
  });
  const snapshot = async () => ({...await settledEditorScroll(page, input), feedback: await output.textContent()});
  const steps = [];
  await send("touchStart", 0);
  try {
    for (const distance of [28, 66, 88, 110, 76]) {
      await send("touchMove", distance);
      steps.push(await snapshot());
    }
  } finally {
    await send("touchEnd");
  }
  return {steps, released: await snapshot(),
    events: await page.evaluate(start => window.__editorScrollEvents.slice(start), before.events)};
}

test("CatTasks hands off wheel and touch scrolling at both real Monaco panes", {timeout: 120_000}, async t => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    for (const kind of ["wheel", "small wheel deltas", "touch"]) {
      await t.test(kind, async () => {
        const context = await browser.newContext({viewport: {width: 390, height: 1060}, hasTouch: kind === "touch", reducedMotion: "reduce"});
        try {
          const page = await context.newPage();
          const diagnostics = diagnosticsFor(page);
          const cdp = kind === "touch" ? await context.newCDPSession(page) : null;
          const short = "function echo(value) { return value; }";
          const long = [short, ...Array.from({length: 199}, (_, index) => `// Inert line ${index + 2}`)].join("\n");
          const tasks = [short, long].map((code, index) => ({
            ...catalog.tasks[0], id: `editor-scroll-${index}`, title: `Scroll fixture ${index + 1}`,
            starterCode: code, solution: code.replace("return value", "return (value)"),
          }));
          await page.route("**/task-catalog.v1.json", route => {
            diagnostics.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
            return route.fulfill({contentType: "application/json", json: {version: 1, tasks}});
          });
          assert.equal((await page.goto(baseUrl))?.status(), 200);
          await observeEditorScroll(page);
          const failures = [];
          const check = (condition, description, label, name) => {
            if (!condition) failures.push(`${label} ${name}: ${description}`);
          };
          for (const [index, task] of tasks.entries()) {
            if (index === 1) await page.getByRole("button", {name: /next task/i}).click();
            await page.getByRole("heading", {name: task.title, exact: true}).waitFor();
            const reference = page.locator(`.monaco-editor textarea[aria-label="${scrollPaneLabels[1]}"]`);
            if (!await reference.isVisible()) await page.getByRole("button", {name: "Reveal solution", exact: true}).click();
            for (const [pane, label] of scrollPaneLabels.entries()) {
              const input = page.locator(`.monaco-editor textarea[aria-label="${label}"]`);
              await input.waitFor();
              const inspect = () => input.evaluate(node => {
                const editor = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(node));
                if (!editor?.getModel()) throw new Error("The matching real editor and model are required");
                return {value: editor.getModel().getValue(), readOnly: node.readOnly, position: editor.getPosition()};
              });
              const original = pane === 0 ? task.starterCode : task.solution;
              assert.equal((await inspect()).value, original);
              assert.equal((await inspect()).readOnly, pane === 1);
              await input.press("Control+Home");
              await input.press("ArrowRight");
              assert.deepEqual((await inspect()).position, {lineNumber: 1, column: 2}, "keyboard navigates the live editor");
              await page.keyboard.type("x");
              assert.equal((await inspect()).value, pane === 0 ? original.slice(0, 1) + "x" + original.slice(1) : original);
              if (pane === 0) await page.keyboard.press("Backspace");
              assert.equal((await inspect()).value, original, "the keyboard probe leaves the original fixture intact");
              const cases = index === 0 ? [["short", 0, 1]] : [["middle", .4, 1], ["top", 0, -1], ["bottom", 1, 1]];
              for (const [name, position, direction] of cases) {
                const before = await positionMonacoScroll(page, input, position, name === "short");
                assert.equal(before.focus, "editor", "keyboard focus starts in the intended Monaco pane");
                const room = direction > 0 ? before.outerMax - before.outer : before.outer;
                assert.ok(room >= 80, `${label} ${name} has outside scroll room (${JSON.stringify(before)})`);
                if (name === "short") assert.equal(before.output, false, "Output starts just beyond the viewport");
                if (name === "short" || name === "top") assert.equal(before.inner, 0);
                if (name === "bottom") assert.ok(Math.abs(before.inner - before.innerMax) <= 1);
                if (name === "middle") assert.ok(before.inner >= 100 && before.innerMax - before.inner >= 100);
                const {after, events: insideEvents} = await sendOverEditor(page, cdp, input, kind, before, direction, `${label} ${name}`);
                if (name === "top" || name === "bottom") {
                  const reverse = await sendOverEditor(page, cdp, input, kind, after, -direction, `${label} ${name} reverse`);
                  t.diagnostic(JSON.stringify({label, name: `${name} reverse`, kind, before: after, ...reverse}));
                  check((reverse.after.inner - after.inner) * -direction > 0 && reverse.after.outer === after.outer
                    && reverse.after.focus === after.focus, "reversing immediately returns scrolling to the focused editor", label, name);
                }
                const controlBefore = await positionMonacoScroll(page, input, position, name === "short", before.outer);
                assert.equal(controlBefore.outer, before.outer, "outside control starts from the same page offset");
                const controlPoint = {x: 2, y: controlBefore.point.y};
                assert.ok(await page.evaluate(({x, y}) => {
                  const hit = document.elementFromPoint(x, y);
                  return hit != null && !hit.closest(".monaco-editor");
                }, controlPoint), "the separate outside scroll control hits the page");
                await scrollEditorInput(page, cdp, kind, controlPoint, direction);
                const controlAfter = await settledEditorScroll(page, input);
                const outer = (after.outer - before.outer) * direction;
                const inner = (after.inner - before.inner) * direction;
                const control = (controlAfter.outer - controlBefore.outer) * direction;
                const detail = {label, name, kind, before, after, controlBefore, controlAfter, insideEvents};
                t.diagnostic(JSON.stringify(detail));
                assert.ok(control > 0, `${label} ${name} outside control moves the page in the required direction`);
                assert.equal(controlAfter.inner, controlBefore.inner, "outside control leaves Monaco stationary");
                check(after.focus === before.focus, "the gesture preserves editor focus", label, name);
                if (name === "middle") {
                  check(outer === 0 && inner > 0 && JSON.stringify(after.lines) !== JSON.stringify(before.lines),
                    "mid-document input advances only Monaco", label, name);
                } else {
                  const travel = kind === "touch" ? 80 : control;
                  check(inner === 0 && outer > 0 && outer <= travel + 2,
                    "outward input moves only the page with no duplicate jump", label, name);
                  if (name === "short") check(after.output, "short-document input over Monaco reaches Output", label, name);
                }
              }
              if (index === 1 && kind === "touch") {
                const output = page.getByRole("region", {name: "Output", exact: true});
                const innerMax = (await editorScrollState(input)).innerMax;
                for (const direction of [-1, 1]) {
                  const name = `continuous touch across ${direction < 0 ? "top" : "bottom"}`;
                  const edge = direction < 0 ? 0 : innerMax;
                  const before = await positionMonacoScroll(page, input, (edge - direction * 50) / innerMax, false);
                  assert.ok(before.hitsText && before.focus === "editor", `${label} ${name} starts on visible code with editor focus`);
                  assert.ok(Math.abs(Math.abs(before.inner - edge) - 50) <= 1, `${label} ${name} starts 50 pixels inside the editor edge`);
                  const room = direction < 0 ? before.outer : before.outerMax - before.outer;
                  assert.ok(room >= 90 && before.point.y - direction * 110 > 0 && before.point.y - direction * 110 < before.viewport.height,
                    `${label} ${name} has room for page motion and the full touch path`);
                  const feedback = await output.textContent();
                  assert.match(feedback, /Run code or tests to see output\./, "the idle Output feedback is present before touching");
                  const {steps, released, events} = await observeContinuousTouch(page, cdp, input, before, direction, output);
                  const [interior, boundary, outward, further, reverse] = steps;
                  t.diagnostic(JSON.stringify({label, name, before, interior, boundary, outward, further, reverse, released, events}));
                  const starts = events.filter(event => event.type === "touchstart");
                  assert.equal(starts.length, 1, `${label} ${name} sends one contact`);
                  assert.ok(starts[0].trusted && starts[0].pane === label
                    && events.some(event => event.type === "touchmove" && event.trusted && event.pane === label),
                  `${label} ${name} delivers trusted touch input to live Monaco`);
                  check((interior.inner - before.inner) * direction > 0 && interior.inner !== edge && interior.outer === before.outer,
                    "the first move scrolls only Monaco before the edge", label, name);
                  check(Math.abs(boundary.inner - edge) <= 1 && (boundary.outer - interior.outer) * direction >= 0
                    && (boundary.outer - interior.outer) * direction <= 40, "the next move reaches the editor edge without a page jump", label, name);
                  for (const [previous, next] of [[boundary, outward], [outward, further]]) {
                    const pageTravel = (next.outer - previous.outer) * direction;
                    check(next.inner === previous.inner && pageTravel > 0 && pageTravel <= 24,
                      "each further outward move scrolls only the page within the movement distance", label, name);
                  }
                  check((reverse.inner - further.inner) * -direction > 0 && reverse.outer === further.outer,
                    "reversing in the same contact scrolls only Monaco", label, name);
                  check(released.inner === reverse.inner && released.outer === reverse.outer,
                    "lifting the finger leaves both offsets fixed", label, name);
                  check([...steps, released].every(state => state.focus === before.focus && state.feedback === feedback),
                    "the full contact preserves editor focus and idle Output feedback", label, name);
                }
              }
            }
          }
          assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [],
            catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]});
          assert.deepEqual(failures, []);
        } finally {
          await context.close();
        }
      });
    }
  } finally {
    await browser.close();
  }
});

function userFallback(page) {
  return page.getByRole("textbox", {name: userCodeLabel, exact: true});
}

async function assertSingleOnscreenMonaco(page, code) {
  const editor = page.locator(`.monaco-editor textarea[aria-label="${userCodeLabel}"]`);
  await editor.waitFor({state: "visible"});
  await page.waitForFunction(expected => {
    const input = document.querySelector('.monaco-editor textarea[aria-label="User JavaScript code"]');
    const api = window.monaco?.editor;
    const models = api?.getModels().filter(model => model.uri.path === "/solution-editor-fixture.js") ?? [];
    const editors = api?.getEditors().filter(candidate => candidate.getModel() === models[0]) ?? [];
    return Boolean(input && models.length === 1 && editors.length === 1
      && editors[0].getDomNode()?.contains(input) && models[0].getValue() === expected);
  }, code);
  return editor;
}

async function assertRecoveredEditor(page, code) {
  const editor = await assertSingleOnscreenMonaco(page, code);
  await page.getByRole("button", {name: retryEditorLabel, exact: true}).waitFor({state: "hidden"});
  return editor;
}

test("CatTasks uses exact fallback code for Run and Test and retains late edits through loader retry", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  let releaseLoader;
  const release = new Promise(resolve => { releaseLoader = resolve; });
  const requests = [];
  const responses = [];
  try {
    page.on("response", response => {
      if (response.url() === monacoLoaderUrl) responses.push(response.status());
    });
    await page.route(monacoLoaderUrl, async route => {
      requests.push(`${route.request().method()} ${route.request().url()}`);
      if (requests.length === 1) {
        // The transport and script execution succeed. This fixture omits only the AMD loader interface.
        await route.fulfill({status: 200, contentType: "application/javascript",
          body: "globalThis.__controlledLoaderExecutions = (globalThis.__controlledLoaderExecutions ?? 0) + 1;"});
        return;
      }
      await release;
      await route.fallback();
    });
    const diagnostics = await prepare(page);
    const fallback = userFallback(page);
    await page.getByRole("status").filter({hasText: "Code editor failed to load. You can keep editing here."}).waitFor();
    assert.deepEqual(requests, [`GET ${monacoLoaderUrl}`], "the loader fault is reached once before Retry");
    assert.deepEqual(responses, [200], "the missing interface is delivered as executable JavaScript");
    assert.equal(await page.evaluate(() => window.__controlledLoaderExecutions), 1, "the script loaded and executed without installing a usable AMD loader");
    assert.equal(await fallback.inputValue(), catalog.tasks[0].starterCode, "the fallback exposes the exact starter");
    assert.equal(await fallback.evaluate(input => input instanceof HTMLTextAreaElement && !input.readOnly), true, "the fallback is an editable native textarea");
    assert.equal(await page.locator(".monaco-editor").count(), 0, "there is no live Monaco surface after the loader failure");

    const fallbackCode = "// typed in the fallback\nfunction echo(value) { return 'fallback:' + value; }\n";
    await fallback.fill(fallbackCode);
    await page.locator("#task-run-arguments").fill('["from-run"]');
    await page.getByRole("button", {name: runLabel, exact: true}).click();
    await assertNamedRunResult(page, "fallback:from-run");
    await page.getByRole("button", {name: testLabel, exact: true}).click();
    assert.match(await readTerminalOutput(page, /^Test 1 failed\.$/), /^Test 1 failed\.$/, "Test evaluates the fallback edit and rejects its distinct answer");

    const retry = page.getByRole("button", {name: retryEditorLabel, exact: true});
    await Promise.all([
      page.waitForRequest(request => request.url() === monacoLoaderUrl && request.method() === "GET"),
      retry.click(),
    ]);
    assert.equal(await fallback.inputValue(), fallbackCode, "the pending retry leaves the current fallback value available");
    const newestCode = "// typed while the retry was held\nfunction echo(value) { return 'latest:' + value; }\n";
    await fallback.fill(newestCode);
    assert.equal(await fallback.inputValue(), newestCode);
    releaseLoader();
    const editor = await assertRecoveredEditor(page, newestCode);

    await page.evaluate(() => {
      const observed = {frames: 0};
      const observer = new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node instanceof HTMLIFrameElement && node.hidden && node.sandbox.contains("allow-scripts")) observed.frames++;
          }
        }
      });
      observer.observe(document.body, {childList: true});
      window.__recoveredEditorRun = {observed, observer};
    });
    await editor.focus();
    await editor.press("Control+Enter");
    await assertNamedRunResult(page, "latest:from-run");
    const submittedRuns = await page.evaluate(() => {
      const {observer, observed} = window.__recoveredEditorRun;
      observer.disconnect();
      return observed.frames;
    });
    assert.equal(submittedRuns, 1, "one recovered editor shortcut submits one actual runner action");
    assert.deepEqual(requests, [`GET ${monacoLoaderUrl}`, `GET ${monacoLoaderUrl}`], "retry requests the same loader once");
    assert.deepEqual(responses, [200, 200], "both the inert original response and real retry are delivered");
    assert.equal(await page.evaluate(() => window.__controlledLoaderExecutions), 1, "retry uses the real loader after exactly one inert script execution");
    assert.deepEqual(diagnostics.response, []);
    assert.deepEqual(diagnostics.request, []);
    assert.deepEqual(diagnostics.page, []);
    assert.deepEqual(diagnostics.console, []);
  } finally {
    releaseLoader();
    await page.unrouteAll({behavior: "wait"});
    await context.close();
    await browser.close();
  }
});

test("CatTasks retries Monaco while the original loader request is still unresolved", {timeout: 90_000}, async () => {
  await assertUnresolvedMonacoRetry(monacoLoaderUrl, "loader");
});

test("CatTasks retries the Monaco editor module while its original request is still unresolved", {timeout: 90_000}, async () => {
  await assertUnresolvedMonacoRetry(monacoEditorModuleUrl, "editor module");
});

test("CatTasks retries the Monaco editor stylesheet while its original request is still unresolved", {timeout: 90_000}, async () => {
  await assertUnresolvedMonacoRetry(monacoEditorStylesheetUrl, "editor stylesheet");
});

async function assertSingleAppliedMonacoStylesheet(input) {
  const actual = await input.evaluate((element, stylesheetUrl) => {
    const expected = new URL(stylesheetUrl);
    const sheets = [...document.styleSheets, ...document.adoptedStyleSheets];
    const activeMonacoSheets = sheets.filter(sheet => {
      if (sheet.disabled || (sheet.media.length && !matchMedia(sheet.media.mediaText).matches)) return false;
      if (sheet.href) {
        const url = new URL(sheet.href);
        return url.origin === expected.origin && url.pathname === expected.pathname;
      }
      return [...sheet.cssRules].some(rule => rule instanceof CSSStyleRule
        && rule.selectorText === ".monaco-editor .view-lines" && rule.style.whiteSpace === "nowrap");
    });
    const viewLines = element.closest(".monaco-editor")?.querySelector(".view-lines");
    return {count: activeMonacoSheets.length, whiteSpace: viewLines && getComputedStyle(viewLines).whiteSpace};
  }, monacoEditorStylesheetUrl);
  assert.deepEqual(actual, {count: 1, whiteSpace: "nowrap"}, "one active Monaco stylesheet applies the editor line layout");
}

async function assertUnresolvedMonacoRetry(heldUrl, assetName) {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const loader = new URL(monacoLoaderUrl);
  const isLoader = url => url.origin === loader.origin && url.pathname === loader.pathname;
  const editorModule = new URL(monacoEditorModuleUrl);
  const heldAsset = new URL(heldUrl);
  const isHeldAsset = url => url.origin === heldAsset.origin && url.pathname === heldAsset.pathname;
  const holdsLoader = heldUrl === monacoLoaderUrl;
  const holdsStylesheet = heldUrl === monacoEditorStylesheetUrl;
  const requests = [];
  const failures = [];
  const responses = new Map();
  let loaderBeforeModule;
  let editorModuleResponse;
  let releaseFirst;
  let releaseRetry;
  let settleFirstRoute;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const retryGate = new Promise(resolve => { releaseRetry = resolve; });
  const firstRouteDone = new Promise(resolve => { settleFirstRoute = resolve; });
  try {
    page.on("requestfailed", request => failures.push(request));
    page.on("response", response => {
      const url = new URL(response.url());
      if (isHeldAsset(url)) responses.set(response.request(), response.status());
      if (!holdsLoader && requests.length === 0 && isLoader(url) && response.status() === 200) {
        loaderBeforeModule = response;
      }
      if (holdsStylesheet && url.origin === editorModule.origin && url.pathname === editorModule.pathname && response.status() === 200) {
        editorModuleResponse = response;
      }
    });
    await page.route(isHeldAsset, async route => {
      const request = route.request();
      const attempt = requests.push(request);
      const gate = attempt === 1 ? firstGate : retryGate;
      try {
        if (await gate) await route.fallback();
        else await route.abort();
      } catch (error) {
        if (attempt === 1) settleFirstRoute(error);
        else throw error;
      } finally {
        if (attempt === 1) settleFirstRoute(null);
      }
    });
    const diagnostics = await prepare(page);
    const fallback = userFallback(page);
    await page.getByRole("status").filter({hasText: "Code editor failed to load. You can keep editing here."}).waitFor();
    assert.equal(requests.length, 1, `the first real ${assetName} request reaches the held route before the timeout`);
    const [first] = requests;
    assert.equal(first.method(), "GET");
    if (holdsLoader) {
      assert.equal(first.url(), monacoLoaderUrl);
    } else {
      assert.ok(loaderBeforeModule, `the genuine loader receives HTTP 200 before the ${assetName} request starts`);
      assert.equal(await loaderBeforeModule.finished(), null, "the genuine loader response completes successfully");
    }
    if (holdsStylesheet) {
      // The module and stylesheet can be requested in parallel.
      assert.ok(editorModuleResponse, "the genuine editor module receives HTTP 200 during the stalled stylesheet attempt");
      assert.equal(await editorModuleResponse.finished(), null, "only the required stylesheet download is stalled");
    }
    assert.equal(responses.has(first), false, `the first attempt times out before receiving any ${assetName} response`);
    assert.equal(await fallback.inputValue(), catalog.tasks[0].starterCode);
    const earlierCode = `// typed after the ${assetName} timed out\n` + catalog.tasks[0].starterCode;
    await fallback.fill(earlierCode);

    const retry = page.getByRole("button", {name: retryEditorLabel, exact: true});
    const [second] = await Promise.all([
      page.waitForRequest(request => request !== first && isHeldAsset(new URL(request.url())), {timeout: 10_000}),
      retry.click(),
    ]);
    assert.equal(second.method(), "GET");
    assert.equal(responses.has(first), false, `Retry starts a new ${assetName} request while the first response remains withheld`);
    assert.equal(await fallback.inputValue(), earlierCode, "the pending Retry exposes the existing draft for more edits");
    const latestCode = "// typed while the fresh request was held\n" + catalog.tasks[0].starterCode + "\n";
    await fallback.fill(latestCode);
    assert.equal(await fallback.inputValue(), latestCode);
    const secondResponse = page.waitForResponse(response => response.request() === second);
    releaseRetry(true);
    const recoveredResponse = await secondResponse;
    assert.equal(recoveredResponse.status(), 200, `the fresh request receives the real ${assetName}`);
    const editor = await assertRecoveredEditor(page, latestCode);
    const input = await editor.elementHandle();
    assert.ok(input, "the recovered Monaco exposes its one actual code input");
    await page.waitForFunction(element => document.activeElement === element, input);
    let recoveredModel;
    if (holdsStylesheet) {
      assert.equal(await recoveredResponse.finished(), null, "the real stylesheet download completes on Retry");
      await assertSingleAppliedMonacoStylesheet(input);
      recoveredModel = await input.evaluateHandle(element => window.monaco.editor.getEditors()
        .find(candidate => candidate.getDomNode()?.contains(element))?.getModel());
    }

    releaseFirst(true);
    const firstRouteError = await firstRouteDone;
    const firstResponse = await first.response();
    if (firstResponse) {
      assert.equal(firstRouteError, null);
      assert.equal(firstResponse.status(), 200, "the originally held request can only complete after the retry has recovered");
      assert.equal(await firstResponse.finished(), null);
    } else {
      assert.equal(first.failure()?.errorText, "net::ERR_ABORTED", "the unresolved request may be retired by canceling that exact attempt");
      assert.deepEqual(failures, [first], "only the originally held request may be canceled");
      assert.deepEqual(diagnostics.request, [`GET ${first.url()}`]);
    }
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await assertRecoveredEditor(page, latestCode);
    assert.equal(await input.evaluate(element => element.isConnected && document.activeElement === element), true,
      "the late original attempt cannot replace the recovered editor or move its focus");
    if (recoveredModel) {
      await assertSingleAppliedMonacoStylesheet(input);
      assert.equal(await input.evaluate((element, model) => window.monaco.editor.getEditors()
        .find(candidate => candidate.getDomNode()?.contains(element))?.getModel() === model, recoveredModel), true,
      "the recovered input retains the same live model after the original stylesheet settles");
    }
    assert.deepEqual(requests, [first, second], `recovery uses one fresh request and leaves no duplicate ${assetName} initialization`);
    if (firstResponse) {
      assert.deepEqual(failures, []);
      assert.deepEqual(diagnostics.request, []);
    }
    assert.deepEqual(diagnostics.response, []);
    assert.deepEqual(diagnostics.page, []);
    assert.deepEqual(diagnostics.console, []);
  } finally {
    releaseFirst(false);
    releaseRetry(false);
    await page.unrouteAll({behavior: "wait"});
    await context.close();
    await browser.close();
  }
}

test("CatTasks recovers separately from an unresponsive JavaScript worker and keeps reference code read-only", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const workerMarker = "Controlled JavaScript worker is running";
  try {
    await page.addInitScript(marker => {
      const NativeWorker = window.Worker;
      const state = {enabled: true, injected: 0, started: 0, realStarts: 0};
      window.__monacoWorkerFault = state;
      window.Worker = class extends NativeWorker {
        constructor(url, options) {
          if (options?.name !== "javascript" || !state.enabled) {
            super(url, options);
            if (options?.name === "javascript") state.realStarts++;
            return;
          }
          // Prove the native worker ran using a test-only port. Leave the Monaco protocol unanswered.
          const fault = URL.createObjectURL(new Blob([`
            self.onmessage = event => {
              if (event.data === ${JSON.stringify(marker)} && event.ports.length === 1) {
                event.ports[0].postMessage(event.data);
                event.ports[0].close();
              }
            };
          `], {type: "application/javascript"}));
          try {
            super(fault, options);
          } catch (error) {
            URL.revokeObjectURL(fault);
            throw error;
          }
          state.injected++;
          const {port1, port2} = new MessageChannel();
          port1.onmessage = event => {
            URL.revokeObjectURL(fault);
            port1.close();
            if (event.data === marker) state.started++;
          };
          this.postMessage(marker, [port2]);
        }
      };
    }, workerMarker);
    const loaderResponse = page.waitForResponse(response => response.url() === monacoLoaderUrl);
    const diagnostics = await prepare(page);
    assert.equal((await loaderResponse).status(), 200, "the real loader succeeds in the independent worker failure case");
    await page.getByRole("status").filter({hasText: "Code editor worker failed to start. You can keep editing here."}).waitFor();
    const reachedFault = await page.evaluate(() => window.__monacoWorkerFault);
    assert.ok(reachedFault.injected >= 1 && reachedFault.started >= 1, "a real named JavaScript worker started and left Monaco unable to finish startup");

    await assertSingleOnscreenMonaco(page, catalog.tasks[0].starterCode);
    assert.equal(await page.locator('textarea[aria-label="User JavaScript code"]:not(.monaco-editor textarea)').count(), 0,
      "a language worker failure keeps the real Monaco surface available");
    const edited = "// before Monaco worker recovery\nfunction echo(value) { return 'worker:' + value; }\n";
    await replaceEditor(page, edited);
    const reveal = page.getByRole("button", {name: "Reveal solution", exact: true});
    await reveal.click();
    const reference = page.locator('.monaco-editor textarea[aria-label="Reference JavaScript code"]');
    await reference.waitFor({state: "visible"});
    const referenceCode = () => reference.evaluate(input => window.monaco.editor.getEditors()
      .find(editor => editor.getDomNode()?.contains(input))?.getModel()?.getValue());
    assert.equal(await referenceCode(), catalog.tasks[0].solution, "the reference Monaco model exposes the exact separate solution");
    assert.equal(await reference.evaluate(input => input.readOnly), true, "the real reference editor remains natively read-only");
    await reference.press("End");
    await reference.press("x");
    assert.equal(await referenceCode(), catalog.tasks[0].solution, "typing cannot alter the read-only reference");
    await assertSingleOnscreenMonaco(page, edited);
    await reveal.click();
    await reference.waitFor({state: "hidden"});

    const learnerEditor = await assertSingleOnscreenMonaco(page, edited);
    await learnerEditor.evaluate(input => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
      editor.setSelection(new window.monaco.Range(2, 10, 2, 14));
      window.__monacoBeforeWorkerRetry = {editor, model: editor.getModel(), selection: editor.getSelection()?.toString()};
    });
    await page.evaluate(() => { window.__monacoWorkerFault.enabled = false; });
    await page.getByRole("button", {name: retryEditorLabel, exact: true}).click();
    const recovered = await assertRecoveredEditor(page, edited);
    const identity = await recovered.evaluate(input => {
      const current = window.monaco.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
      const previous = window.__monacoBeforeWorkerRetry;
      return {sameEditor: current === previous.editor, sameModel: current?.getModel() === previous.model,
        selection: current?.getSelection()?.toString(), previousSelection: previous.selection};
    });
    assert.ok(identity.sameEditor && identity.sameModel && identity.previousSelection, "worker retry retains the real editor and its one live model");
    assert.equal(identity.selection, identity.previousSelection, "worker retry leaves the selected code in place");
    const recoveredWorker = await page.evaluate(() => window.__monacoWorkerFault);
    assert.ok(recoveredWorker.realStarts >= 1, "retry constructs the real JavaScript worker before exposing Monaco");
    await page.locator("#task-run-arguments").fill('["recovered"]');
    await page.getByRole("button", {name: runLabel, exact: true}).click();
    await assertNamedRunResult(page, "worker:recovered");
    assert.deepEqual(diagnostics.request, [], "only the constructed JavaScript worker is faulted");
    assert.deepEqual(diagnostics.response, [], "the Worker fault leaves every HTTP response successful");
    assert.deepEqual(diagnostics.page, []);
    assert.deepEqual(diagnostics.console, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

async function assertDesktopButtonGeometry(page, width, expectedWidth, expectedHeight) {
  await page.setViewportSize({width, height: 900});
  const geometry = await page.evaluate(() => [...document.querySelectorAll("button[aria-label='Test solution'], button[aria-label='Run Code']")].map(node => {
    const rect = node.getBoundingClientRect();
    return {width: rect.width, height: rect.height, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
  }));
  assert.equal(geometry.length, 2, `both editor actions render at ${width}px`);
  for (const action of geometry) {
    assert.equal(action.width, expectedWidth, `editor action is ${expectedWidth}px wide at ${width}px`);
    assert.equal(action.height, expectedHeight, `editor action is ${expectedHeight}px tall at ${width}px`);
    assert.ok(action.left >= 0 && action.right <= width, `editor action fits horizontally at ${width}px`);
  }
  assert.equal(geometry[0].top, geometry[1].top, `editor actions stay on one row at ${width}px`);
  assert.ok(geometry[0].right <= geometry[1].left || geometry[1].right <= geometry[0].left, `editor actions stay disjoint at ${width}px`);
}

async function measuredTestFace(testButton) {
  return testButton.evaluate(node => {
    const style = getComputedStyle(node);
    return {
      hovered: node.matches(":hover"),
      borderColor: style.borderColor,
      color: style.color,
      backgroundImage: style.backgroundImage,
    };
  });
}

async function pendingVisualState(button) {
  return button.locator("[aria-hidden='true']").evaluate(icon => {
    const svg = icon.querySelector("svg");
    if (!svg) throw new Error("pending action icon SVG is unavailable");
    const ring = getComputedStyle(icon, "::after");
    return {
      svgOpacity: getComputedStyle(svg).opacity,
      ringContent: ring.content,
      ringOpacity: ring.opacity,
      ringBorderTopWidth: ring.borderTopWidth,
      ringBorderTopColor: ring.borderTopColor,
      ringTransform: ring.transform,
      animationName: ring.animationName,
      animations: icon.getAnimations({subtree: true}).map(animation => {
        const effect = animation.effect;
        return {
          playState: animation.playState,
          pseudoElement: effect?.pseudoElement ?? null,
          targetIsIcon: effect?.target === icon,
          transforms: effect?.getKeyframes().map(keyframe => keyframe.transform ?? "none") ?? [],
        };
      }),
    };
  });
}

function assertRotatingLoadingPseudo(animations, label) {
  const rings = animations.filter(animation => animation.pseudoElement === "::after" && animation.targetIsIcon);
  assert.equal(rings.length, 1, `${label} has exactly one icon ::after animation effect`);
  const [ring] = rings;
  assert.equal(ring.playState, "running", `${label} icon ::after effect is actively running`);
  assert.deepEqual(ring.transforms, ["none", "rotate(360deg)"], `${label} icon ::after effect rotates from none through one full turn`);
}

async function waitForBusyState(page, label, expected) {
  await page.waitForFunction(
    ({label, expected}) => (document.querySelector(`button[aria-label='${label}']`)?.getAttribute("aria-busy") === "true") === expected,
    {label, expected},
    {timeout: 5_000},
  );
}

async function assertLoadingVisual(button, {visible, motion, label}) {
  const visual = await pendingVisualState(button);
  assert.equal(visual.ringContent, '""', `${label} keeps the loading-ring pseudo-element available`);
  assert.equal(visual.ringBorderTopWidth, "2px", `${label} loading ring keeps its visible border`);
  assert.notEqual(visual.ringBorderTopColor, "rgba(0, 0, 0, 0)", `${label} loading ring border is not transparent`);
  assert.equal(visual.svgOpacity, visible ? "0" : "1", `${label} ${visible ? "hides" : "retains"} its icon at this loading phase`);
  assert.equal(visual.ringOpacity, visible ? "1" : "0", `${label} ${visible ? "shows" : "hides"} its loading ring at this loading phase`);
  if (visible) {
    if (motion) {
      assert.notEqual(visual.animationName, "none", `${label} exposes ordinary-motion loading feedback`);
      assertRotatingLoadingPseudo(visual.animations, label);
    } else {
      assert.equal(visual.animationName, "none", `${label} keeps a static loading ring when motion is reduced`);
      assert.equal(visual.ringTransform, "none", `${label} keeps the reduced-motion loading ring unrotated`);
      assert.equal(visual.animations.filter(animation => animation.pseudoElement === "::after" && animation.targetIsIcon).length, 0, `${label} has no rotating icon ::after effect when motion is reduced`);
    }
  }
}

async function exerciseDelayedAction(page, button, {key, label, motion}) {
  await button.focus();
  await page.keyboard.press(key);
  await waitForBusyState(page, label, true);
  assert.equal(await button.isDisabled(), true, `${label} is natively disabled immediately while pending`);
  assert.equal(await button.getAttribute("aria-busy"), "true", `${label} announces busy immediately while pending`);
  await assertLoadingVisual(button, {visible: false, motion, label: `${label} before the 200ms threshold`});
  await page.waitForTimeout(235);
  assert.equal(await button.getAttribute("aria-busy"), "true", `${label} remains pending after the visual delay`);
  await assertLoadingVisual(button, {visible: true, motion, label: `${label} after the 200ms threshold`});
  await waitForBusyState(page, label, false);
  assert.equal(await button.isDisabled(), false, `${label} restores native availability as soon as it completes`);
  await assertLoadingVisual(button, {visible: false, motion, label: `${label} after completion`});
}

async function traceFastPendingVisual(page, label) {
  return page.evaluate(label => new Promise(resolve => {
    const button = document.querySelector(`button[aria-label='${label}']`);
    const icon = button?.querySelector("[aria-hidden='true']");
    const svg = icon?.querySelector("svg");
    if (!button || !icon || !svg) throw new Error(`${label} loading visual is unavailable`);
    const samples = [];
    const capture = reason => {
      const ring = getComputedStyle(icon, "::after");
      samples.push({
        reason,
        busy: button.getAttribute("aria-busy"),
        disabled: button.disabled,
        svgOpacity: getComputedStyle(svg).opacity,
        ringOpacity: ring.opacity,
      });
    };
    capture("before-action");
    const observer = new MutationObserver(() => capture("attribute-change"));
    observer.observe(button, {attributes: true, attributeFilter: ["aria-busy", "disabled"]});
    const timer = window.setInterval(() => capture("sample"), 4);
    window.setTimeout(() => {
      window.clearInterval(timer);
      observer.disconnect();
      capture("after-window");
      resolve(samples);
    }, 280);
  }), label);
}

function assertFastTrace(samples, label) {
  const pendingSamples = samples.filter(sample => sample.busy === "true" || sample.disabled);
  assert.ok(pendingSamples.length > 0, `${label} trace observes its complete pending interval`);
  assert.ok(samples.every(sample => sample.svgOpacity === "1" && sample.ringOpacity === "0"), `${label} never flashes its loading ring during a fast completion`);
}

async function exerciseFastActions(page, testButton, runButton) {
  await replaceEditor(page, "function echo(value) { console.log('fast-run'); return value; }");
  const testTrace = traceFastPendingVisual(page, testLabel);
  await testButton.focus();
  await page.keyboard.press("Space");
  assert.match(await readTerminalOutput(page, /^All tests passed: 1\/1$/), /^All tests passed: 1\/1$/, "fast Test completes with its ordinary result");
  assertFastTrace(await testTrace, "fast Test");
  assert.equal(await testButton.getAttribute("aria-busy"), null, "fast Test no longer announces busy after its ordinary result");
  assert.equal(await testButton.evaluate(node => document.activeElement === node), true, "terminal keyboard Test completion preserves focus on its enabled action");
  await assertLoadingVisual(testButton, {visible: false, motion: false, label: "fast Test after completion"});

  const runTrace = traceFastPendingVisual(page, runLabel);
  await runButton.focus();
  await page.keyboard.press("Enter");
  await assertNamedRunResult(page, "fixture");
  assert.equal(await runButton.evaluate(node => document.activeElement === node), true, "terminal keyboard Run completion preserves focus on its enabled action before intentional tab navigation");
  const consoleTab = page.getByRole("tab", {name: "Console", exact: true});
  await consoleTab.click();
  assert.equal(await consoleTab.evaluate(node => document.activeElement === node), true, "intentional Console navigation receives focus after the completed Run assertion");
  const consolePanel = page.getByRole("tabpanel", {name: "Console", exact: true});
  assert.match(await consolePanel.innerText(), /fast-run/, "fast Run keeps its log distinct in Console");
  assert.doesNotMatch(await consolePanel.innerText(), /\bActual\b|\bFixture\b/, "fast Run Console does not duplicate Result fields");
  assertFastTrace(await runTrace, "fast Run");
  assert.equal(await runButton.getAttribute("aria-busy"), null, "fast Run no longer announces busy after its ordinary result");
  await assertLoadingVisual(runButton, {visible: false, motion: false, label: "fast Run after completion"});
}

async function assertToolbarFits(page, width) {
  await page.setViewportSize({width, height: 900});
  await page.getByRole("button", {name: testLabel, exact: true}).scrollIntoViewIfNeeded();
  await page.getByRole("button", {name: runLabel, exact: true}).scrollIntoViewIfNeeded();
  const result = await page.evaluate(() => {
    const actionable = [...document.querySelectorAll("button:not([disabled])")];
    const controls = [
      document.querySelector("button[aria-label='Test solution']"),
      document.querySelector("button[aria-label='Run Code']"),
    ];
    const heading = document.getElementById("taskSolutionHeading");
    const editorContext = heading?.parentElement?.querySelector("[role='group'][aria-label='Editor context']");
    const language = [...(editorContext?.querySelectorAll("span") ?? [])].find(node => node.textContent?.trim() === "JavaScript");
    const headingGroup = heading?.parentElement;
    const header = heading?.closest("header");
    const marker = heading?.querySelector("[aria-hidden='true']");
    if (!heading || !language || !headingGroup || !header || controls.some(control => !control)) throw new Error("responsive editor header unavailable");
    const rect = node => {
      const value = node.getBoundingClientRect();
      return {left: value.left, right: value.right, top: value.top, bottom: value.bottom, width: value.width, height: value.height};
    };
    const docWidth = document.documentElement.scrollWidth;
    return {
      docWidth,
      bodyWidth: document.body.scrollWidth,
      viewport: window.innerWidth,
      controls: controls.map(control => {
        const rect = control.getBoundingClientRect();
        return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height, hit: control.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))};
      }),
      actionableOffscreen: actionable.some(control => {
        const rect = control.getBoundingClientRect();
        return rect.width > 0 && (rect.left < 0 || rect.right > window.innerWidth);
      }),
      header: rect(header),
      headingGroup: rect(headingGroup),
      heading: rect(heading),
      markerAnchor: rect(marker || heading),
      language: rect(language),
      semanticHeaderMembership: header.contains(heading) && header.contains(language),
    };
  });
  assert.ok(result.docWidth <= result.viewport, `document has no horizontal overflow at ${width}px`);
  assert.ok(result.bodyWidth <= result.viewport, `body has no horizontal overflow at ${width}px`);
  assert.equal(result.actionableOffscreen, false, `no actionable control is offscreen at ${width}px`);
  for (const control of result.controls) {
    assert.ok(control.left >= 0 && control.right <= width, `editor control fits at ${width}px`);
    assert.equal(control.hit, true, `editor control remains hit-testable at ${width}px`);
  }
  if (width === 320) {
    const [test, run] = result.controls;
    assert.equal(test.width, run.width, "Test and Run keep equal outer widths at 320px");
    assert.equal(test.height, run.height, "Test and Run keep equal outer heights at 320px");
    assert.equal(test.top, run.top, "Test and Run stay in one compact row at 320px");
    assert.ok(test.right <= run.left || run.right <= test.left, "Test and Run stay disjoint at 320px");
    assert.ok(test.height >= 44, "compact controls retain a 44px minimum hit height");
  }
  if (width === 390) {
    const [test, run] = result.controls;
    assert.equal(test.width, run.width, "Test and Run keep equal flexible widths at 390px");
    assert.equal(test.top, run.top, "Test and Run stay in one compact row at 390px");
    assert.ok(test.right <= run.left || run.right <= test.left, "Test and Run stay disjoint at 390px");
    assert.ok(test.width >= 44 && run.width >= 44 && test.height >= 44 && run.height >= 44, "390px compact controls retain 44px minimum hit areas");
  }
  if ([1250, 1220, 1151, 600, 601].includes(width)) {
    const contains = (outer, inner) => inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;
    const overlaps = (first, second) => first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top;
    assert.equal(result.semanticHeaderMembership, true, `heading and JavaScript remain in the semantic editor header at ${width}px`);
    for (const [label, box] of [["heading group", result.headingGroup], ["heading", result.heading], ["code marker anchor", result.markerAnchor], ["JavaScript", result.language]]) {
      assert.equal(contains(result.header, box), true, `${label} stays within the semantic editor header at ${width}px`);
      for (const [action, control] of [["Test", result.controls[0]], ["Run", result.controls[1]]]) {
        assert.equal(overlaps(box, control), false, `${label} does not overlap ${action} at ${width}px`);
      }
    }
  }
}

function hasCodeMarker(decoration) {
  return decoration.content?.includes("</>") || decoration.text?.includes("</>");
}

assert.equal(hasCodeMarker({content: '"</>"'}), true, "code-marker classifier accepts a generated marker");
assert.equal(hasCodeMarker({content: "none", text: ""}), false, "code-marker classifier rejects absent decoration");
assert.throws(() => assertRotatingLoadingPseudo([], "absent animation control"), /exactly one icon ::after/, "loading-motion oracle rejects an absent pseudo animation");
assert.throws(() => assertRotatingLoadingPseudo([{pseudoElement: "::after", targetIsIcon: false, playState: "running", transforms: ["none", "rotate(360deg)"]}], "wrong target control"), /::after/, "loading-motion oracle rejects an animation attached to a different target");
assert.throws(() => assertRotatingLoadingPseudo([{pseudoElement: "::after", targetIsIcon: true, playState: "finished", transforms: ["none", "rotate(360deg)"]}], "static animation control"), /actively running/, "loading-motion oracle rejects a static icon ring");

async function assertWorkbenchRails(page, width, {stacked}) {
  await page.setViewportSize({width, height: 1024});
  const layout = await page.evaluate(() => {
    const solution = document.getElementById("taskSolutionHeading")?.closest("section");
    const output = document.getElementById("taskOutputHeading")?.closest("section");
    const editorRail = solution?.parentElement;
    const main = editorRail?.parentElement;
    const readerRail = main && [...main.children].find(child => child !== editorRail);
    if (!solution || !output || !editorRail || !main || !readerRail) throw new Error("workbench rails unavailable");
    const rect = node => { const box = node.getBoundingClientRect(); return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height}; };
    return {main: rect(main), reader: rect(readerRail), editor: rect(editorRail), solution: rect(solution), output: rect(output)};
  });
  const contains = (outer, inner) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
  const overlaps = (first, second) => first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top;
  assert.equal(contains(layout.main, layout.reader), true, `reader rail remains contained at ${width}px`);
  assert.equal(contains(layout.main, layout.editor), true, `editor rail remains contained at ${width}px`);
  assert.equal(overlaps(layout.reader, layout.editor), false, `reader and editor rails do not overlap at ${width}px`);
  if (stacked) assert.ok(layout.editor.top >= layout.reader.bottom - 1, `Light workbench stacks the editor after the reader at ${width}px`);
  else assert.ok(layout.reader.right <= layout.editor.left + 1, `desktop reader and editor retain distinct horizontal rails at ${width}px`);
  assert.equal(contains(layout.editor, layout.solution), true, `solution stays in the editor rail at ${width}px`);
  assert.equal(contains(layout.editor, layout.output), true, `Output stays in the editor rail at ${width}px`);
  assert.ok(Math.abs(layout.solution.left - layout.output.left) <= 1 && Math.abs(layout.solution.right - layout.output.right) <= 1, `solution and Output share editor-rail edges at ${width}px`);
  assert.ok(layout.output.top >= layout.solution.bottom, `Output follows the solution without overlapping it at ${width}px`);
}

async function assertVisibleFocusAndReducedMotion(button, label) {
  await button.focus();
  const focus = await button.evaluate(node => {
    const style = getComputedStyle(node);
    return {active: document.activeElement === node, outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, duration: style.transitionDuration};
  });
  assert.equal(focus.active, true, `${label} receives keyboard focus`);
  assert.notEqual(focus.outlineStyle, "none", `${label} has a visible focus style`);
  assert.ok(Number.parseFloat(focus.outlineWidth) > 0, `${label} focus style has positive width`);
  assert.ok(focus.duration.split(",").every(value => Number.parseFloat(value) === 0), `reduced-motion removes ${label} decoration motion`);
}

test("CatTasks renders accessible editor controls and Output across responsive widths without executing fixture code", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1536, height: 1024}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const testButton = page.getByRole("button", {name: testLabel, exact: true});
    const runButton = page.getByRole("button", {name: runLabel, exact: true});
    const solutionHeading = page.getByRole("heading", {name: "Your solution", exact: true});
    const outputMessage = page.getByRole("tabpanel").locator("pre[aria-live='polite']");

    assert.equal(await testButton.isDisabled(), false, "valid inert catalog selection enables Test");
    assert.equal(await runButton.isDisabled(), false, "valid inert catalog selection enables Run");
    assert.equal(await solutionHeading.count(), 1, "solution accessible name excludes the code marker");
    assert.equal(await runButton.count(), 1, "Run accessible name excludes its decorative triangle");
    assert.equal(await outputMessage.textContent(), "Run code or tests to see output.", "Output keeps its initial live result message");
    const flask = testButton.locator("[aria-hidden='true'] svg");
    assert.equal(await flask.count(), 1, "Test contains one decorative inline FlaskConical SVG inside its separate icon element");
    assert.deepEqual(await flask.evaluate(node => ({
      paths: [...node.querySelectorAll("path")].map(path => path.getAttribute("d")),
    })), {
      paths: ["M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2", "M6.453 15h11.094", "M8.5 2h7"],
    }, "Test renders the official decorative FlaskConical path set before its visible label");

    const desktop = await measuredControls(page);
    assert.deepEqual([desktop.heading.fontSize, desktop.heading.fontWeight, desktop.heading.color], ["22px", "650", "rgb(35, 75, 54)"], "solution heading matches accepted desktop type and ink");
    assert.deepEqual([desktop.language.fontSize, desktop.language.fontWeight, desktop.language.color], ["14px", "400", "rgb(35, 75, 54)"], "language label matches accepted desktop type and ink");
    assert.equal(desktop.headingMarkers.some(hasCodeMarker), true, "solution heading draws a decorative code marker through CSS or aria-hidden decoration");
    assert.ok(desktop.headingMarkers.filter(hasCodeMarker).every(marker => marker.text === undefined || marker.text.includes("</>")), "code marker is either CSS-generated or contained by aria-hidden decoration");
    assert.equal((await testButton.innerText()).trim(), testLabel, "Test solution keeps a real visible text label after its decorative icon");
    assert.equal((await runButton.innerText()).trim(), "Run", "Run keeps a real visible text label after its decorative icon");
    assert.deepEqual(desktop.labels, [[testLabel], ["Run"]], "Test solution and Run labels remain ordinary interactive DOM content, not CSS-generated text while Run Code remains its accessible name");
    assert.deepEqual(desktop.icons.map(icons => icons.length), [1, 1], "each editor action has one separate aria-hidden decorative icon");
    assert.ok(desktop.icons.flat().every(icon => icon.tagName === "SPAN" || icon.tagName === "SVG"), "decorative editor icons remain DOM elements instead of button-image text");
    assert.deepEqual(desktop.materials, ["wood", "wood"], "the paired editor actions share the approved painted-wood material");
    assert.ok(desktop.textureLayers.every(layer => /painted-wood-grain\.png/.test(layer.backgroundImage)), "both actions load only the painted wood PNG through their texture pseudo-layer");
    assert.ok(desktop.textureLayers.every(layer => layer.pointerEvents === "none"), "texture pseudo-layers cannot intercept action clicks");
    assert.deepEqual(desktop.textureLayers.map(layer => Number.parseFloat(layer.opacity)), [0.69, 0.46], "Test and Run retain the approved moderate wood texture strengths");
    assert.match(desktop.test.backgroundImage, /rgb\(75, 116, 73\).*rgb\(53, 92, 56\)/, "Test retains the accepted green CSS face beneath wood texture");
    assert.match(desktop.run.backgroundImage, /rgb\(251, 246, 233\).*rgb\(236, 229, 208\)/, "Run retains the accepted cream CSS face beneath wood texture");
    assertPaintedRunContrast(await paintedRunFace(runButton), "desktop Run");
    assert.match(desktop.test.border, /solid/, "Test keeps its visible CSS border");
    assert.match(desktop.test.boxShadow, /rgba/, "Test keeps its soft CSS shadow");
    const outputDisclosure = page.getByRole("button", {name: /Output.*Check result/i});
    assert.equal(await outputDisclosure.count(), 1, "Output is exposed by one keyboard-operable disclosure");
    assert.ok(await outputDisclosure.getAttribute("aria-controls"), "Output disclosure identifies its controlled details region");
    assert.ok((await outputDisclosure.boundingBox()).height >= 46, "the actual Output disclosure meets its 46px minimum hit height");
    await outputDisclosure.focus();
    await page.keyboard.press("Space");
    assert.equal(await outputDisclosure.getAttribute("aria-expanded"), "false", "Output disclosure responds to keyboard activation");
    await page.keyboard.press("Space");
    assert.equal(await outputDisclosure.getAttribute("aria-expanded"), "true", "Output disclosure restores its expanded state after keyboard activation");
    assert.deepEqual([desktop.output.fontSize, desktop.output.color], ["18px", "rgb(35, 75, 54)"], "Output title matches accepted type and ink");
    assert.ok(desktop.languageBox.left > desktop.headingBox.right, "JavaScript stays inline after Your solution on desktop");
    assert.ok(desktop.languageBox.top >= desktop.header.top && desktop.languageBox.bottom <= desktop.header.bottom, "JavaScript remains inside the desktop editor header");
    await assertWorkbenchRails(page, 1536, {stacked: false});
    await assertWorkbenchRails(page, 1151, {stacked: false});
    await assertWorkbenchRails(page, 1150, {stacked: true});
    await assertWorkbenchRails(page, 390, {stacked: true});

    await assertVisibleFocusAndReducedMotion(testButton, "Test");
    await assertVisibleFocusAndReducedMotion(runButton, "Run");

    await assertDesktopButtonGeometry(page, 1440, 124, 48);
    await assertDesktopButtonGeometry(page, 1268, 124, 48);
    for (const width of [1536, 1250, 1220, 1151, 780, 768, 601, 600, 390, 320, 768, 780, 1151, 1220, 1250, 1536]) await assertToolbarFits(page, width);
    assert.equal(await outputMessage.getAttribute("aria-live"), "polite", "Output retains its live result semantics after selection changes");
    assert.match(await outputMessage.evaluate(node => getComputedStyle(node).overflowY), /auto|scroll/, "Output retains vertical overflow handling");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "inert presentation checks finish without browser diagnostics and make one catalogue request");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks keeps both editor actions and Output in the unscrolled first fold across the supported theme envelope", {timeout: 75_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    for (const theme of ["Light", "Dark", "Khorne", "Nurgle", "Slaanesh", "Tzeentch"]) {
      const context = await browser.newContext({viewport: {width: 1366, height: 768}, reducedMotion: "reduce"});
      try {
        const page = await context.newPage();
        await page.addInitScript(selectedTheme => {
          if (window.top === window) localStorage.setItem("cattasks-theme", selectedTheme);
        }, theme.toLowerCase());
        const diagnostics = await prepare(page);
        await page.locator(`[data-cattasks-theme='${theme.toLowerCase()}']`).waitFor({state: "visible"});
        await page.waitForFunction(() => window.monaco?.editor.getModels().some(model => model.uri.path === "/solution-editor-fixture.js") === true);
        for (const [width, height] of [[1366, 768], [1440, 900]]) {
          await page.setViewportSize({width, height});
          const fold = await page.evaluate(() => ({scrollY: window.scrollY, controls: ["Test solution", "Run Code", "taskOutputHeading"].map(key => {
            const node = key === "taskOutputHeading" ? document.getElementById(key) : document.querySelector(`button[aria-label='${key}']`);
            const rect = node?.getBoundingClientRect();
            return rect && {left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height};
          })}));
          assert.equal(fold.scrollY, 0, `${theme} does not require document scrolling to expose the initial workspace at ${width}×${height}`);
          assert.equal(fold.controls.length, 3, `${theme} exposes both actions and Output at ${width}×${height}`);
          assert.ok(fold.controls.every(rect => rect && rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0 && rect.right <= width && rect.bottom <= height), `${theme} keeps Test, Run, and Output fully visible in the actual first viewport at ${width}×${height}`);
        }
        assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, `${theme} first-fold checks stay within the inert catalogue route without browser diagnostics and make one catalogue request`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("CatTasks keeps full Test solution and Run labels rendered, focusable, and contrast-safe in the approved theme envelope", {timeout: 120_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1600, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const selectTheme = async name => {
      const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
      if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
      await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name, exact: true}).click();
      await page.locator(`[data-cattasks-theme='${name.toLowerCase()}']`).waitFor({state: "visible"});
    };
    const selectGothic = async () => {
      const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
      if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
      await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Gothic", exact: true}).click();
      await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Gothic", exact: true}).waitFor();
    };
    for (const theme of ["Light", "Dark", "Nurgle"]) {
      await selectTheme(theme);
      if (theme === "Nurgle") await selectGothic();
      for (const width of [320, 430, 834, 1600]) {
        await page.setViewportSize({width, height: 1000});
        const controls = [page.getByRole("button", {name: testLabel, exact: true}), page.getByRole("button", {name: runLabel, exact: true})];
        assertPaintedRunContrast(await paintedRunFace(controls[1]), `${theme} ${width}px Run`);
        for (const [name, control] of [[testLabel, controls[0]], [runLabel, controls[1]]]) {
          await control.focus();
          // Run is first in DOM order; Test solution is second. Move through
          // the adjacent real keyboard stop and back, rather than letting
          // pointer modality make programmatic focus look keyboard-visible.
          if (name === runLabel) {
            await page.keyboard.press("Tab");
            await page.keyboard.press("Shift+Tab");
          } else {
            await page.keyboard.press("Shift+Tab");
            await page.keyboard.press("Tab");
          }
          const measured = await control.evaluate(node => {
            const box = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return {active: document.activeElement === node, focusVisible: node.matches(":focus-visible"), text: node.innerText.trim(), clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, box: {left: box.left, right: box.right, width: box.width, height: box.height}, color: style.color, backgroundColor: style.backgroundColor, outline: style.outlineStyle};
          });
          assert.equal(measured.text, name === runLabel ? "Run" : name, `${theme} ${width}px ${name} renders its approved visible label`);
          assert.ok(measured.scrollWidth <= measured.clientWidth, `${theme} ${width}px ${name} label is not clipped`);
          assert.ok(measured.box.left >= 0 && measured.box.right <= width && measured.box.width >= 44 && measured.box.height >= 44, `${theme} ${width}px ${name} remains a fully visible 44px hit target`);
          assert.equal(measured.active, true, `${theme} ${width}px ${name} remains keyboard focusable`);
          assert.equal(measured.focusVisible, true, `${theme} ${width}px ${name} receives real keyboard-visible focus`);
          assert.notEqual(measured.outline, "none", `${theme} ${width}px ${name} retains a visible keyboard focus indication`);
        }
      }
    }
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "theme-envelope presentation checks remain isolated to the inert catalogue");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks keeps Khorne Hide task inside its real reader-control owner at compact and desktop widths", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
    await trigger.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Khorne", exact: true}).click();
    await page.locator("[data-cattasks-theme='khorne']").waitFor({state: "visible"});
    for (const width of [430, 1440]) {
      await page.setViewportSize({width, height: 900});
      const hide = page.getByRole("button", {name: /Hide task/, exact: false});
      await hide.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      const measured = await hide.evaluate(node => {
        const box = node.getBoundingClientRect();
        const owner = node.parentElement;
        const ownerBox = owner?.getBoundingClientRect();
        return {focused: document.activeElement === node, focusVisible: node.matches(":focus-visible"), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, box: {left: box.left, right: box.right, width: box.width, height: box.height}, owner: ownerBox && {left: ownerBox.left, right: ownerBox.right, width: ownerBox.width}};
      });
      assert.ok(measured.owner, `Khorne ${width}px Hide task has a real control owner`);
      assert.ok(measured.box.width >= 44 && measured.box.height >= 44, `Khorne ${width}px Hide task retains a 44px hit target`);
      assert.ok(measured.box.left >= measured.owner.left - 1 && measured.box.right <= measured.owner.right + 1, `Khorne ${width}px Hide task stays inside its own rendered control owner`);
      assert.equal(measured.overflow, 0, `Khorne ${width}px Hide task does not create horizontal spill`);
      assert.equal(measured.focused, true, `Khorne ${width}px Hide task is reached through native keyboard traversal`);
      assert.equal(measured.focusVisible, true, `Khorne ${width}px Hide task exposes keyboard focus`);
    }
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Khorne fit checks remain isolated to the inert catalogue");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks delays loading visuals for fast and slow Test and Run actions", {timeout: 35_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const finiteSlowFixture = "const until = performance.now() + 750; while (performance.now() < until) {} function echo(value) { return value; }";
    for (const [reducedMotion, motion] of [["no-preference", true], ["reduce", false]]) {
      const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion});
      const page = await context.newPage();
      try {
        const diagnostics = await prepare(page);
        const testButton = page.getByRole("button", {name: testLabel, exact: true});
        const runButton = page.getByRole("button", {name: runLabel, exact: true});

        await exerciseFastActions(page, testButton, runButton);

        await replaceEditor(page, finiteSlowFixture);
        const initialTestBox = await testButton.boundingBox();
        await exerciseDelayedAction(page, testButton, {key: "Space", label: testLabel, motion});
        assert.deepEqual(await testButton.boundingBox(), initialTestBox, `${reducedMotion} pending Test preserves its button geometry and label slot`);
        assert.equal((await testButton.innerText()).trim(), testLabel, `${reducedMotion} pending Test solution preserves its visible label`);

        await replaceEditor(page, finiteSlowFixture);
        await exerciseDelayedAction(page, runButton, {key: "Enter", label: runLabel, motion});
        assert.equal(await testButton.isDisabled(), false, `${reducedMotion} completed Run does not disable Test`);
        assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, `${reducedMotion} delayed-loading checks make one inert catalogue request without browser diagnostics`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("CatTasks keeps pending state with the newest Test or Run action", {timeout: 20_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const testButton = page.getByRole("button", {name: testLabel, exact: true});
    const runButton = page.getByRole("button", {name: runLabel, exact: true});
    const finiteSlowFixture = "const until = performance.now() + 750; while (performance.now() < until) {} function echo(value) { return value; }";

    await replaceEditor(page, finiteSlowFixture);
    await testButton.focus();
    await page.keyboard.press("Space");
    await waitForBusyState(page, testLabel, true);
    assert.equal(await runButton.isDisabled(), false, "Run remains available to supersede a pending Test action");
    assert.equal(await runButton.getAttribute("aria-busy"), null, "the inactive Run action is not announced busy");

    await runButton.focus();
    await page.keyboard.press("Enter");
    await waitForBusyState(page, runLabel, true);
    await page.waitForTimeout(120);
    assert.equal(await testButton.getAttribute("aria-busy"), null, "the superseded Test action clears its own busy state");
    assert.equal(await testButton.isDisabled(), false, "the superseded Test action becomes available again");
    assert.equal(await runButton.isDisabled(), true, "the newer Run action is natively disabled while pending");
    assert.equal(await runButton.getAttribute("aria-busy"), "true", "a stale Test finalizer cannot clear newer Run busy state");

    await replaceEditor(page, "function echo(value) { console.log('fresh-after-edit'); return value; }");
    await waitForBusyState(page, runLabel, false);
    assert.equal(await runButton.isDisabled(), false, "editing cancels the active Run action and restores native availability");
    await assertLoadingVisual(runButton, {visible: false, motion: false, label: "Run after editing cancellation"});

    await runButton.focus();
    await page.keyboard.press("Enter");
    await assertNamedRunResult(page, "fixture");
    await page.getByRole("tab", {name: "Console", exact: true}).click();
    assert.match(await page.getByRole("tabpanel", {name: "Console", exact: true}).innerText(), /fresh-after-edit/, "keyboard Run retains the newest inert log in Console after pending cancellation");
    assert.equal(await runButton.getAttribute("aria-busy"), null, "completed Run no longer announces busy");
    assert.equal(await runButton.isDisabled(), false, "completed Run restores native availability");
    assert.equal(await testButton.isDisabled(), false, "completed Run does not disable Test");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "bounded newest-wins checks make one inert catalogue request without browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});

async function captureTestFeedback(page, button, expected) {
  const bounds = await button.boundingBox();
  assert.ok(bounds?.width > 0 && bounds.height > 0, "Test is visible with a measurable hit area");
  const capture = async state => {
    assert.deepEqual(await button.boundingBox(), bounds, state + " preserves the Test hit area");
    if (expected) {
      const visibleCounts = page.getByText(/^Passed: [01]\/1$/).filter({visible: true});
      assert.deepEqual(await visibleCounts.allTextContents(), [expected.label], state + " retains the single correct structured count");
      if (expected.lightColors) {
        const {borderColor, color} = await measuredTestFace(button);
        assert.deepEqual([borderColor, color], expected.lightColors, state + " retains the completed Light border and ink");
      }
    }
    // Capture the composed face, including painted pseudo-elements and icons.
    return button.screenshot({animations: "disabled", scale: "css"});
  };
  const hovered = await measuredTestFace(button);
  assert.equal(hovered.hovered, true, "the pointer is over Test at the start of the probe");
  const paint = {hover: await capture("Hovered Test")};
  await page.mouse.move(0, 0);
  const resting = await measuredTestFace(button);
  assert.equal(resting.hovered, false, "moving the pointer away removes hover state");
  paint.rest = await capture("Resting Test");
  try {
    await button.hover();
    await page.mouse.down();
    assert.equal(await button.evaluate(node => node.matches(":active")), true, "Test receives a held pointer press");
    paint.press = await capture("Pressed Test");
  } finally {
    // Avoid re-running Test during the presentation probe.
    await page.mouse.move(0, 0);
    await page.mouse.up();
  }
  await button.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert.equal(await button.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "native traversal reaches keyboard-visible Test focus");
  paint.focus = await capture("Keyboard-focused Test");
  await button.blur();
  return {bounds, paint, hovered, resting};
}

function assertDistinctTestFeedback(actual, reference, label) {
  assert.deepEqual(actual.bounds, reference.bounds, label + " without moving or resizing Test");
  for (const state of ["rest", "hover", "press", "focus"]) {
    assert.ok(!actual.paint[state].equals(reference.paint[state]), label + " at " + state);
  }
}

async function verifyCompletedTestFeedback(theme, construction) {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    await page.addInitScript(([theme, construction]) => {
      if (window.top !== window) return;
      localStorage.setItem("cattasks-theme", theme);
      localStorage.setItem("cattasks-header-construction", construction);
    }, [theme, construction]);
    const diagnostics = await prepare(page);
    await page.locator('[data-cattasks-theme="' + theme + '"]').waitFor({state: "visible"});
    if (theme === "tzeentch") await page.locator('[data-v146-header][data-v146-construction="' + construction + '"]').waitFor();
    const testButton = page.getByRole("button", {name: testLabel, exact: true});
    await page.waitForFunction(() => window.monaco?.editor.getModels().some(model => model.uri.path === "/solution-editor-fixture.js"));
    await testButton.hover();
    const idle = await captureTestFeedback(page, testButton);
    assert.ok(idle.paint.rest.equals(await testButton.screenshot({animations: "disabled", scale: "css"})), "unchanged resting Test has stable composed paint");

    await testButton.click();
    assert.match(await readTerminalOutput(page, /^All tests passed: 1\/1$/), /^All tests passed: 1\/1$/, "the inert default fixture completes Test successfully");
    const success = await captureTestFeedback(page, testButton, {
      label: "Passed: 1/1",
      lightColors: theme === "light" ? ["rgb(77, 139, 89)", "rgb(36, 75, 51)"] : null,
    });

    await replaceEditor(page, "function echo() { return 'wrong'; }");
    await testButton.click();
    assert.match(await readTerminalOutput(page, /^Test 1 failed\.$/), /^Test 1 failed\.$/, "the trusted wrong-value fixture completes Test with failure feedback without duplicating the structured count");
    const failure = await captureTestFeedback(page, testButton, {
      label: "Passed: 0/1",
      lightColors: theme === "light" ? ["rgb(173, 99, 78)", "rgb(105, 52, 38)"] : null,
    });

    if (theme === "light") {
      for (const result of [success, failure]) {
        assert.notEqual(result.hovered.borderColor, idle.resting.borderColor, "the completed Light border stays visibly distinct from idle Test");
        assert.notEqual(result.resting.backgroundImage, result.hovered.backgroundImage, "hover changes the Test face without masking the result");
      }
      assert.notEqual(failure.hovered.borderColor, success.hovered.borderColor, "completed Light failure and success retain different border cues");
    }
    assertDistinctTestFeedback(success, idle, "completed success stays distinct from idle Test");
    assertDistinctTestFeedback(failure, idle, "completed failure stays distinct from idle Test");
    assertDistinctTestFeedback(failure, success, "completed failure and success have different cues");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: ["GET " + new URL("/task-catalog.v1.json", baseUrl).href]}, "terminal interaction checks make one inert catalogue request without browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
}

test("CatTasks retains completed Test success and failure feedback during interaction", {timeout: 120_000}, async t => {
  for (const [theme, construction] of [
    ["light", "industrial"], ["dark", "industrial"], ["khorne", "industrial"],
    ["nurgle", "industrial"], ["slaanesh", "industrial"], ["tzeentch", "industrial"],
    ["tzeentch", "gothic"], ["tzeentch", "armor"],
  ]) {
    await t.test(theme + " " + construction, () => verifyCompletedTestFeedback(theme, construction));
  }
});

test("CatTasks enlarges compact Arguments and toolbar Save for coarse input while preserving their neighboring actions", {timeout: 60_000}, async t => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    for (const theme of ["light", "tzeentch"]) {
      await t.test(theme, async () => {
        const sizes = [];
        for (const hasTouch of [false, true]) {
          const context = await browser.newContext({viewport: {width: 320, height: 844}, hasTouch, reducedMotion: "reduce"});
          try {
            const page = await context.newPage();
            await page.addInitScript(theme => {
              if (window.top !== window) return;
              localStorage.setItem("cattasks-theme", theme);
              localStorage.setItem("cattasks-header-construction", "industrial");
            }, theme);
            const diagnostics = await prepare(page);
            await page.locator(`[data-cattasks-theme="${theme}"]`).waitFor({state: "visible"});
            if (theme === "tzeentch") await page.locator('[data-v146-header][data-v146-construction="industrial"]').waitFor();
            assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), hasTouch, "the context reaches the intended primary pointer media mode");
            const saved = page.getByLabel("Saved solution controls", {exact: true});
            const argumentsInput = page.getByLabel("Arguments JSON array", {exact: true});
            const save = saved.getByRole("button", {name: "Save", exact: true});
            const restore = saved.getByRole("button", {name: "Restore", exact: true});
            const run = page.getByRole("button", {name: runLabel, exact: true});
            const testSolution = page.getByRole("button", {name: testLabel, exact: true});

            assert.equal(await restore.isDisabled(), true, "the untouched fixture retains disabled starter Restore");
            const dimensions = {};
            for (const [name, action] of Object.entries({Arguments: argumentsInput, Save: save, Restore: restore, Run: run, Test: testSolution})) {
              assert.equal(await action.count(), 1, `one accessible ${name} target exists`);
              await action.scrollIntoViewIfNeeded();
              const {width, height, hit} = await action.evaluate(node => {
                const {left, right, top, bottom, width, height} = node.getBoundingClientRect();
                const x = (left + right) / 2, y = (top + bottom) / 2;
                const points = [[x, y], [left + 1, y], [right - 1, y], [x, top + 1], [x, bottom - 1]];
                return {width, height, hit: points.every(([x, y]) => node.contains(document.elementFromPoint(x, y)))};
              });
              assert.ok(width > 0 && height > 0 && hit, `${name} and its four inside edges belong to the correct target`);
              dimensions[name] = {width, height};
            }
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320, "compact editor and expanded targets fit without horizontal overflow");
            assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]});
            sizes.push(dimensions);
          } finally {
            await context.close();
          }
        }
        const [fine, coarse] = sizes;
        for (const name of ["Restore", "Run", "Test"]) assert.deepEqual(coarse[name], fine[name], `${name} dimensions are unchanged on coarse input`);
        for (const name of ["Arguments", "Save"]) assert.ok(coarse[name].width >= 44 && coarse[name].height >= 44, `${name} coarse target is at least 44 × 44 CSS px: ${JSON.stringify(coarse[name])}`);
      });
    }
  } finally {
    await browser.close();
  }
});

test("CatTasks Tzeentch controls keep their violet slate treatment, tab state, and compact reader geometry", {timeout: 75_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 900, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
    await trigger.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    await page.locator("[data-cattasks-theme='tzeentch']").waitFor({state: "visible"});
    const industrialHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial']");
    await industrialHeader.waitFor({state: "visible"});

    for (const width of [320, 430, 622, 623, 834, 900, 1440]) {
      await page.setViewportSize({width, height: 1000});
      const task = page.getByRole("tab", {name: "Task", exact: true});
      await task.click();
      await task.hover();
      const selected = await task.evaluate(node => {
        const style = getComputedStyle(node);
        const before = getComputedStyle(node, "::before");
        const after = getComputedStyle(node, "::after");
        return {
          selected: node.getAttribute("aria-selected"),
          paint: [style.backgroundImage, style.backgroundColor, before.backgroundImage, before.backgroundColor, after.backgroundImage, after.backgroundColor].join(" "),
        };
      });
      assert.equal(selected.selected, "true", `Tzeentch ${width}px Task click selects the real tab before its hover paint is read`);
      assert.doesNotMatch(selected.paint, /rgb\(171,\s*43,\s*34\)|rgb\(90,\s*26,\s*22\)/, `Tzeentch ${width}px selected Task hover does not regress to the Khorne red face`);

      const hide = page.getByRole("button", {name: /Hide task/, exact: false});
      const hideGeometry = await hide.evaluate(node => {
        const box = node.getBoundingClientRect();
        const owner = node.parentElement?.getBoundingClientRect();
        const workspace = document.querySelector("[data-cattasks-workspace]")?.getBoundingClientRect();
        const labelNode = node.querySelector("span:not([aria-hidden='true'])");
        const label = labelNode?.getBoundingClientRect();
        const labelRange = labelNode && document.createRange();
        labelRange?.selectNodeContents(labelNode);
        const paintedText = labelRange?.getBoundingClientRect();
        const icon = node.querySelector("[aria-hidden='true']")?.getBoundingClientRect();
        const isDeliberatelyHidden = (rect, target) => {
          if (!rect || !target || rect.width > 1.5 || rect.height > 1.5) return false;
          const style = getComputedStyle(target);
          return style.position === "absolute" && style.overflow === "hidden"
            && style.whiteSpace === "nowrap"
            && (style.clip !== "auto" || style.clipPath !== "none");
        };
        const isFullyPainted = (rect, target, text = rect) => {
          if (!rect || rect.width <= .5 || rect.height <= .5) return false;
          const style = getComputedStyle(target);
          const clipped = style.clip !== "auto" || style.clipPath !== "none" || style.overflow === "hidden" || style.textOverflow === "ellipsis";
          return !clipped && target.scrollWidth <= target.clientWidth
            && style.visibility !== "hidden" && Number.parseFloat(style.opacity) > 0
            // Range exposes the actual text line box, which can legitimately
            // exceed an inline span's content-box height by font leading.
            && text && text.width > .5 && text.height > .5;
        };
        const inside = (rect, target, text = rect) => !rect || !isFullyPainted(rect, target, text) || (text.left >= box.left - 1 && text.right <= box.right + 1 && text.top >= box.top - 1 && text.bottom <= box.bottom + 1);
        return {
          box: {left: box.left, right: box.right, width: box.width, height: box.height},
          owner: owner && {left: owner.left, right: owner.right},
          workspace: workspace && {width: workspace.width},
          label: label && {
            state: isDeliberatelyHidden(label, labelNode) ? "deliberately-hidden" : isFullyPainted(label, labelNode, paintedText) && inside(label, labelNode, paintedText) ? "painted" : "clipped",
            paintedText: paintedText && {left: paintedText.left, right: paintedText.right, width: paintedText.width, height: paintedText.height},
          },
          icon: icon && {visible: isFullyPainted(icon, node.querySelector("[aria-hidden='true']")), inside: inside(icon, node.querySelector("[aria-hidden='true']"))},
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      assert.ok(hideGeometry.box.width >= 44 && hideGeometry.box.height >= 44, `Tzeentch ${width}px Hide task retains a 44px target`);
      assert.ok(hideGeometry.owner && hideGeometry.box.left >= hideGeometry.owner.left - 1 && hideGeometry.box.right <= hideGeometry.owner.right + 1, `Tzeentch ${width}px Hide task stays in its reader-control owner`);
      assert.equal(hideGeometry.overflow, 0, `Tzeentch ${width}px Hide task creates no horizontal spill`);
      assert.ok(hideGeometry.icon?.visible && hideGeometry.icon.inside, `Tzeentch ${width}px Hide task keeps its chevron entirely inside the hit target`);
      assert.ok(hideGeometry.workspace, `Tzeentch ${width}px exposes a measured workspace for its responsive reader contract`);
      assert.equal(await industrialHeader.count(), 1, `Tzeentch ${width}px verifies the Industrial-specific reader composition`);
      assert.equal(Math.round(hideGeometry.box.width), 44, `Tzeentch Industrial ${width}px keeps Hide task as one compact 44px target`);
      assert.equal(hideGeometry.label?.state, "deliberately-hidden", `Tzeentch Industrial ${width}px keeps the accessible Hide task label visually clipped beside its chevron`);

      const run = page.getByRole("button", {name: runLabel, exact: true});
      const testButton = page.getByRole("button", {name: testLabel, exact: true});
      assertPaintedRunContrast(await paintedRunFace(run), `Tzeentch ${width}px Run`);
      const actionPaint = await page.evaluate(() => [...document.querySelectorAll("button[aria-label='Run Code'], button[aria-label='Test solution']")].map(node => {
        const style = getComputedStyle(node);
        const box = node.getBoundingClientRect();
        return {name: node.getAttribute("aria-label"), radius: style.borderTopLeftRadius, color: style.color, paint: `${style.backgroundImage} ${style.backgroundColor}`, text: node.innerText.trim(), clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, box: {left: box.left, right: box.right, width: box.width, height: box.height}};
      }));
      const tzeentchRun = actionPaint.find(action => action.name === runLabel);
      const tzeentchTest = actionPaint.find(action => action.name === testLabel);
      for (const action of [tzeentchRun, tzeentchTest]) {
        assert.ok(action && action.box.width >= 44 && action.box.height >= 44 && action.box.left >= 0 && action.box.right <= width, `Tzeentch ${width}px ${action?.name ?? "action"} remains a visible 44px target`);
        assert.ok(action.scrollWidth <= action.clientWidth, `Tzeentch ${width}px ${action.name} visible label is not clipped`);
        assert.ok(Number.parseFloat(action.radius) <= 3.1, `Tzeentch ${width}px ${action.name} keeps the approved near-square control geometry`);
      }
      assert.equal(tzeentchRun.text, "Run", `Tzeentch ${width}px Run remains ordinary visible DOM text`);
      assert.equal(tzeentchTest.text, testLabel, `Tzeentch ${width}px Test solution remains ordinary visible DOM text`);
      assert.match(tzeentchRun.paint, /rgb\(.*\)/, `Tzeentch ${width}px Run exposes a rendered slate/gold CSS face`);
      assert.match(tzeentchTest.paint, /rgb\(.*\)/, `Tzeentch ${width}px Test solution exposes a rendered violet CSS face`);
    }

    // Gothic deliberately retains the roomy labelled control. Armor has its
    // own compact, icon-only contract below; grouping the two variants used
    // to preserve the obsolete Armor appearance by accident.
    for (const construction of ["Gothic"]) {
      if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
      await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: construction, exact: true}).click();
      await page.locator(`[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='${construction.toLowerCase()}']`).waitFor({state: "visible"});
      const alternativeHide = page.getByRole("button", {name: /Hide task/, exact: false});
      const alternative = await alternativeHide.evaluate(node => {
        const box = node.getBoundingClientRect();
        const label = node.querySelector("span:not([aria-hidden='true'])");
        const labelBox = label?.getBoundingClientRect();
        return {width: box.width, labelWidth: labelBox?.width ?? 0, labelText: label?.textContent?.trim() ?? ""};
      });
      assert.ok(alternative.width >= 96, `Tzeentch ${construction} retains its roomy Hide task control`);
      assert.ok(alternative.labelWidth > 1 && alternative.labelText === "Hide task", `Tzeentch ${construction} retains its painted Hide task label`);
    }

    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
    await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Industrial", exact: true}).click();
    await industrialHeader.waitFor({state: "visible"});
    await page.keyboard.press("Escape");

    const hide = page.getByRole("button", {name: /Hide task/, exact: false});
    await hide.focus();
    await page.keyboard.press("Enter");
    const show = page.getByRole("button", {name: "Show task", exact: true});
    await show.waitFor({state: "visible"});
    assert.equal(await show.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Tzeentch collapse restores keyboard focus to the replacement Show task control");
    await page.keyboard.press("Enter");
    const restored = page.getByRole("button", {name: /Hide task/, exact: false});
    await restored.waitFor({state: "visible"});
    assert.equal(await restored.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Tzeentch expansion restores keyboard focus to Hide task");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Tzeentch control regression checks use only the inert catalogue and never execute editor code");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks Tzeentch Armor keeps reader and Output controls semantic across compact collapse", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const chooser = page.getByRole("button", {name: /Choose theme.*current:/i});
    await chooser.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    await chooser.click();
    await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Armor", exact: true}).click();
    await page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='armor']").waitFor({state: "visible"});
    await page.keyboard.press("Escape");

    const output = page.getByRole("region", {name: "Output", exact: true});
    const disclosure = output.getByRole("button", {name: /Output/i});
    const tests = output.getByRole("tab", {name: "Tests", exact: true});
    const consoleTab = output.getByRole("tab", {name: "Console", exact: true});
    await Promise.all([disclosure.waitFor(), tests.waitFor(), consoleTab.waitFor()]);
    assert.ok(await disclosure.getAttribute("aria-controls"), "Armor Output disclosure identifies its details region");
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true", "Armor Output starts expanded for its tab controls");
    assert.equal(await tests.getAttribute("aria-selected"), "true", "Armor Output starts with Tests selected");
    await consoleTab.click();
    assert.equal(await consoleTab.getAttribute("aria-selected"), "true", "pointer activation selects Armor Console");
    assert.equal(await tests.getAttribute("aria-selected"), "false", "pointer activation clears the inactive Armor Tests selection");
    await consoleTab.focus();
    await page.keyboard.press("Home");
    assert.equal(await tests.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Armor Output Home moves keyboard-visible focus to Tests");
    assert.equal(await tests.getAttribute("aria-selected"), "true", "Armor Output Home selects Tests rather than only moving focus");
    await page.keyboard.press("End");
    assert.equal(await consoleTab.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Armor Output End moves keyboard-visible focus to Console");
    assert.equal(await consoleTab.getAttribute("aria-selected"), "true", "Armor Output End selects Console rather than only moving focus");
    await disclosure.focus();
    await page.keyboard.press("Space");
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false", "Armor Output disclosure collapses through Space");
    await page.keyboard.press("Space");
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true", "Armor Output disclosure restores through Space");
    assert.equal(await consoleTab.getAttribute("aria-selected"), "true", "Armor Output preserves the independently selected Console tab across disclosure collapse");

    for (const width of [1440, 430, 320]) {
      await page.setViewportSize({width, height: 1000});
      const task = page.getByRole("tab", {name: "Task", exact: true});
      const hints = page.getByRole("tab", {name: /Hints/, exact: false});
      const solution = page.getByRole("tab", {name: "My solution", exact: true});
      const hide = page.getByRole("button", {name: "Hide task", exact: true});
      await Promise.all([task.waitFor(), hints.waitFor(), solution.waitFor(), hide.waitFor()]);
      const expanded = await page.evaluate(() => {
        const read = node => {
          const box = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return {left: box.left, right: box.right, width: box.width, height: box.height, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, text: node.textContent?.trim() ?? "", overflow: style.overflow};
        };
        const tabs = [...document.querySelectorAll("[role='tab']")].filter(node => ["Task", "My solution"].includes(node.textContent?.trim() ?? "") || /^Hints/.test(node.textContent?.trim() ?? ""));
        const hide = [...document.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === "Hide task");
        const editor = document.querySelector("textarea[aria-label='User JavaScript code']");
        const hintLabel = tabs.find(node => /^Hints/.test(node.textContent?.trim() ?? ""));
        const badge = hintLabel && [...hintLabel.querySelectorAll("span")].find(node => /^\d+$/.test(node.textContent?.trim() ?? ""));
        const hideLabel = hide && [...hide.querySelectorAll("span")].find(node => node.textContent?.trim() === "Hide task");
        const hideLabelBox = hideLabel?.getBoundingClientRect();
        const hideLabelStyle = hideLabel && getComputedStyle(hideLabel);
        const panelGlyph = hide?.querySelector("svg[aria-hidden='true']");
        const panelGlyphBox = panelGlyph?.getBoundingClientRect();
        const panelGlyphStyle = panelGlyph && getComputedStyle(panelGlyph);
        if (tabs.length !== 3 || !hide || !editor || !hintLabel) throw new Error("Armor reader controls unavailable");
        return {
          tabs: tabs.map(read), hide: read(hide), hintLabel: read(hintLabel), badge: badge && read(badge), editor: read(editor), spill: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          hideLabelIsVisuallyHidden: Boolean(hideLabelBox && hideLabelStyle && hideLabelBox.width <= 1.5 && hideLabelBox.height <= 1.5 && hideLabelStyle.position === "absolute" && hideLabelStyle.overflow === "hidden" && (hideLabelStyle.clip !== "auto" || hideLabelStyle.clipPath !== "none")),
          panelGlyph: panelGlyph && {
            ariaHidden: panelGlyph.getAttribute("aria-hidden"),
            visible: panelGlyphBox.width > 0 && panelGlyphBox.height > 0 && panelGlyphStyle.display !== "none" && panelGlyphStyle.visibility !== "hidden",
            meaningfulShapeCount: panelGlyph.querySelectorAll("rect, line, path, polyline, polygon").length,
          },
        };
      });
      assert.equal(expanded.spill, 0, `Armor ${width}px reader controls create no document horizontal overflow`);
      assert.ok(expanded.tabs.every(tab => tab.width > 0 && tab.scrollWidth <= tab.clientWidth), `Armor ${width}px renders every reader-tab label without clipping`);
      assert.ok(expanded.hide.width >= 44 && expanded.hide.height >= 44, `Armor ${width}px Hide task keeps an adequate target`);
      assert.ok(expanded.hide.width <= 48, `Armor ${width}px keeps expanded Hide task icon-only rather than a roomy text button`);
      assert.equal(expanded.hideLabelIsVisuallyHidden, true, `Armor ${width}px exposes no painted Hide task text while retaining its accessible name`);
      assert.ok(expanded.panelGlyph?.visible && expanded.panelGlyph.meaningfulShapeCount >= 2, `Armor ${width}px Hide task renders a visible panel-collapse glyph, not a bare chevron`);
      assert.equal(expanded.panelGlyph?.ariaHidden, "true", `Armor ${width}px Hide task keeps the decorative panel glyph out of its accessible name`);
      assert.ok(expanded.badge && expanded.badge.width > 0 && expanded.badge.text === "0", `Armor ${width}px renders the real hint count as a separate compact badge`);
      assert.equal(await hide.getAttribute("aria-expanded"), "true", `Armor ${width}px Hide task reports the expanded reader state`);
      assert.ok(await hide.getAttribute("aria-controls"), `Armor ${width}px Hide task identifies its controlled reader content`);

      await hide.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      assert.equal(await hide.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, `Armor ${width}px reaches Hide task through native Tab traversal`);
      await page.keyboard.press("Enter");
      const show = page.getByRole("button", {name: "Show task", exact: true});
      await show.waitFor({state: "visible"});
      const collapsed = await show.evaluate((node, beforeWidth) => {
        const box = node.getBoundingClientRect();
        const editor = document.querySelector("textarea[aria-label='User JavaScript code']")?.getBoundingClientRect();
        return {text: node.textContent?.trim(), focus: document.activeElement === node && node.matches(":focus-visible"), width: box.width, height: box.height, editorWidth: editor?.width ?? 0, beforeWidth};
      }, expanded.editor.width);
      assert.equal(collapsed.text, "Show task", `Armor ${width}px collapsed control keeps the exact visible Show task text`);
      assert.equal(collapsed.focus, true, `Armor ${width}px collapse returns keyboard focus to Show task`);
      assert.ok(collapsed.width >= 44 && collapsed.height >= 44, `Armor ${width}px Show task remains an adequate keyboard target`);
      assert.ok(collapsed.editorWidth >= collapsed.beforeWidth - 1, `Armor ${width}px collapse does not take usable width from the code editor`);
      assert.equal(await show.getAttribute("aria-expanded"), "false", `Armor ${width}px Show task reports the collapsed reader state`);
      assert.ok(await show.getAttribute("aria-controls"), `Armor ${width}px Show task identifies its controlled reader content`);
      const showBox = await show.boundingBox();
      assert.ok(showBox, `Armor ${width}px Show task is pointer-visible`);
      await page.mouse.click(showBox.x + Math.max(3, Math.min(showBox.width - 3, showBox.width * .2)), showBox.y + showBox.height / 2);
      await hide.waitFor({state: "visible"});
      await hide.focus();
      await page.keyboard.press("Space");
      await show.waitFor({state: "visible"});
      await page.keyboard.press("Space");
      await hide.waitFor({state: "visible"});
      assert.equal(await hide.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, `Armor ${width}px keyboard expansion returns focus to Hide task`);
    }
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Armor reader and Output checks use only the inert catalogue and never execute editor code");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks Tzeentch Industrial keeps the registered header art exposed through real inert task navigation", {timeout: 60_000}, async () => {
  const navigationCatalog = {
    version: 1,
    tasks: [catalog.tasks[0], {
      ...catalog.tasks[0],
      id: "editor-navigation-fixture",
      title: "Second inert editor fixture",
      description: "A second inert catalog task used only to prove native header navigation.",
    }],
  };
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 900, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = diagnosticsFor(page);
    await page.route("**/task-catalog.v1.json", route => {
      diagnostics.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
      return route.fulfill({contentType: "application/json", body: JSON.stringify(navigationCatalog)});
    });
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response?.status(), 200, "the inert Tzeentch navigation route responds successfully");
    await page.getByRole("button", {name: runLabel, exact: true}).waitFor();

    const chooser = page.getByRole("button", {name: /Choose theme.*current:/i});
    await chooser.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    await chooser.click();
    await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Industrial", exact: true}).click();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("button[aria-label*='Choose theme']")?.getAttribute("aria-expanded") === "false");
    const header = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='task']");
    await header.waitFor({state: "visible"});

    for (const width of [430, 900]) {
      await page.setViewportSize({width, height: 1000});
      const controls = await header.evaluate(node => {
        const headerBox = node.getBoundingClientRect();
        const read = (nativeSelector, artworkSelector) => {
          const native = node.querySelector(nativeSelector);
          const artwork = node.querySelector(artworkSelector);
          if (!native || !artwork) throw new Error(`missing ${nativeSelector} or ${artworkSelector}`);
          const style = getComputedStyle(native);
          const box = native.getBoundingClientRect();
          const art = artwork.getBoundingClientRect();
          const center = {x: box.left + box.width / 2, y: box.top + box.height / 2};
          const centerHit = document.elementFromPoint(center.x, center.y);
          return {
            backgroundColor: style.backgroundColor,
            backgroundImage: style.backgroundImage,
            borderColor: style.borderColor,
            focusOutline: style.outlineStyle,
            disabled: native.hasAttribute("disabled"),
            centerHitsNative: centerHit !== null && native.contains(centerHit),
            centerHit: centerHit?.getAttribute("aria-label") ?? centerHit?.tagName ?? null,
            nativeCenterWithinArt: center.x >= art.left - 1 && center.x <= art.right + 1 && center.y >= art.top - 1 && center.y <= art.bottom + 1,
            native: {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height},
            art: {left: art.left, right: art.right, top: art.top, bottom: art.bottom, width: art.width, height: art.height},
          };
        };
        return {
          header: {top: headerBox.top, bottom: headerBox.bottom},
          back: read("[data-v146-back]", "[data-wh7-control='back']"),
          previous: read("[data-v146-nav='previous']", "[data-wh7-control='previous']"),
          next: read("[data-v146-nav='next']", "[data-wh7-control='next']"),
        };
      });
      for (const [name, control] of Object.entries(controls).filter(([name]) => name !== "header")) {
        assert.equal(control.backgroundImage, "none", `Tzeentch Industrial ${width}px ${name} leaves the registered control painting visible`);
        assert.match(control.backgroundColor, /rgba?\(0,\s*0,\s*0,\s*0\)/, `Tzeentch Industrial ${width}px ${name} keeps a transparent native face`);
        assert.match(control.borderColor, /rgba?\(0,\s*0,\s*0,\s*0\)/, `Tzeentch Industrial ${width}px ${name} keeps a transparent native border`);
        assert.ok(control.native.width >= 44 && control.native.height >= 44, `Tzeentch Industrial ${width}px ${name} retains a 44px native hit target`);
        assert.ok(control.art.width > 0 && control.art.height > 0, `Tzeentch Industrial ${width}px ${name} retains its registered decorative art`);
        assert.ok(control.nativeCenterWithinArt, `Tzeentch Industrial ${width}px ${name} centers its native hit target within the registered art bounds`);
        assert.ok(control.centerHitsNative, `Tzeentch Industrial ${width}px ${name} receives pointer hit testing at the native target center instead of ${control.centerHit}`);
      }
      assert.equal(controls.previous.disabled, true, `Tzeentch Industrial ${width}px first task disables Previous`);
      const nextControl = page.getByRole("button", {name: "Select next task", exact: true});
      await nextControl.focus();
      assert.equal(await nextControl.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, `Tzeentch Industrial ${width}px enabled Next exposes keyboard focus`);
    }

    const next = page.getByRole("button", {name: "Select next task", exact: true});
    await next.click();
    await page.getByRole("heading", {name: "Second inert editor fixture", exact: true}).waitFor({state: "visible"});
    assert.equal(await page.getByRole("button", {name: "Select previous task", exact: true}).isDisabled(), false, "Second inert task enables Previous through the native header route");
    await page.getByRole("button", {name: "Select previous task", exact: true}).click();
    await page.getByRole("heading", {name: "Editor fixture", exact: true}).waitFor({state: "visible"});

    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    await allTasks.focus();
    const taskHeaderBottom = await header.evaluate(node => node.getBoundingClientRect().bottom);
    await page.keyboard.press("Enter");
    const back = page.getByRole("button", {name: "Back to task", exact: true});
    await back.waitFor({state: "visible"});
    await page.mouse.move(0, 0);
    const catalogueHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='catalogue']");
    const catalogueHeaderBottom = await catalogueHeader.evaluate(node => node.getBoundingClientRect().bottom);
    assert.ok(Math.abs(catalogueHeaderBottom - taskHeaderBottom) <= 1, "Tzeentch Industrial Task and catalogue share one aligned header baseline");
    const catalogueBack = await catalogueHeader.evaluate(node => {
      const native = node.querySelector("[data-v146-back]");
      const artwork = node.querySelector("[data-wh7-control='back']");
      if (!native || !artwork) throw new Error("catalogue Back control or art unavailable");
      const style = getComputedStyle(native);
      const box = native.getBoundingClientRect();
      const art = artwork.getBoundingClientRect();
      const center = {x: box.left + box.width / 2, y: box.top + box.height / 2};
      const centerHit = document.elementFromPoint(center.x, center.y);
      return {
        hovered: native.matches(":hover"),
        backgroundColor: style.backgroundColor,
        backgroundImage: style.backgroundImage,
        borderColor: style.borderColor,
        centerHitsNative: centerHit !== null && native.contains(centerHit),
        centerHit: centerHit?.getAttribute("aria-label") ?? centerHit?.tagName ?? null,
        nativeCenterWithinArt: center.x >= art.left - 1 && center.x <= art.right + 1 && center.y >= art.top - 1 && center.y <= art.bottom + 1,
        native: {width: box.width, height: box.height},
        art: {width: art.width, height: art.height},
      };
    });
    assert.equal(catalogueBack.hovered, false, "Tzeentch Industrial catalogue Back is unhovered before its resting native face is read");
    assert.equal(catalogueBack.backgroundImage, "none", "Tzeentch Industrial catalogue Back leaves the registered control painting visible");
    assert.match(catalogueBack.backgroundColor, /rgba?\(0,\s*0,\s*0,\s*0\)/, "Tzeentch Industrial catalogue Back keeps a transparent native face");
    assert.match(catalogueBack.borderColor, /rgba?\(0,\s*0,\s*0,\s*0\)/, "Tzeentch Industrial catalogue Back keeps a transparent native border");
    assert.ok(catalogueBack.native.width >= 44 && catalogueBack.native.height >= 44, "Tzeentch Industrial catalogue Back retains a 44px native hit target");
    assert.ok(catalogueBack.art.width > 0 && catalogueBack.art.height > 0, "Tzeentch Industrial catalogue Back retains its registered decorative art");
    assert.ok(catalogueBack.nativeCenterWithinArt, "Tzeentch Industrial catalogue Back centers its native hit target within the registered art bounds");
    assert.ok(catalogueBack.centerHitsNative, `Tzeentch Industrial catalogue Back receives pointer hit testing at the native target center instead of ${catalogueBack.centerHit}`);
    await back.focus();
    assert.equal(await back.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Tzeentch Industrial catalogue Back exposes keyboard focus");
    await page.keyboard.press("Enter");
    await page.getByRole("heading", {name: "Editor fixture", exact: true}).waitFor({state: "visible"});
    const restoredAllTasks = page.getByRole("button", {name: "All tasks", exact: true});
    assert.equal(await restoredAllTasks.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Tzeentch catalogue Back returns keyboard focus to All tasks on the selected task");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Tzeentch Industrial navigation stays on the inert catalogue and never executes editor code");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks reports the live active Monaco filename, language, and cursor after keyboard and task-model changes", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 900, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const editor = page.getByLabel("User JavaScript code");
    await page.getByText("solution.js", {exact: true}).waitFor({state: "visible"});
    await page.getByText("JavaScript", {exact: true}).first().waitFor({state: "visible"});
    await visibleCursor(page, "Ln 1, Col 1");
    await editor.focus();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("ArrowRight");
    await visibleCursor(page, "Ln 1, Col 2");

    await page.getByRole("button", {name: "Select next task", exact: true}).click();
    await page.getByRole("heading", {name: "Second editor fixture", exact: true}).waitFor({state: "visible"});
    await visibleCursor(page, "Ln 1, Col 1");
    const active = await page.evaluate(() => {
      const textarea = document.querySelector("textarea[aria-label='User JavaScript code']");
      const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(textarea));
      return {uri: editor?.getModel()?.uri.path ?? null, position: editor?.getPosition() ?? null};
    });
    assert.match(active.uri ?? "", /editor-second-fixture/, "the displayed cursor belongs to the newly selected task's actual Monaco model");
    assert.deepEqual(active.position, {lineNumber: 1, column: 1}, "the current editor model position agrees with the visible reset cursor context");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "cursor context checks use only the inert catalogue and never execute editor code");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks Tzeentch Industrial keeps the editor workbench truthful and responsive without running fixture code", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 834, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const chooser = page.getByRole("button", {name: /Choose theme.*current:/i});
    await chooser.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    await chooser.click();
    await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Industrial", exact: true}).click();
    await page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial']").waitFor();

    const argumentsField = page.getByLabel("Arguments JSON array", {exact: true});
    const run = page.getByRole("button", {name: runLabel, exact: true});
    const testButton = page.getByRole("button", {name: testLabel, exact: true});
    const editorContext = page.getByRole("group", {name: "Editor context", exact: true});
    const draftStatus = page.getByRole("status", {name: "Draft autosave status", exact: true});
    const cursor = page.locator("[role='status'][aria-label='Draft autosave status'] + *").filter({hasText: /^Ln 1, Col 1$/});
    const savedControls = page.locator("[aria-label='Saved solution controls']");
    const starterRestore = savedControls.getByRole("button", {name: "Restore", exact: true});
    const save = savedControls.getByRole("button", {name: "Save", exact: true});
    const output = page.getByRole("region", {name: "Output", exact: true});

    await Promise.all([
      argumentsField.waitFor(), run.waitFor(), testButton.waitFor(), editorContext.waitFor(), draftStatus.waitFor(), cursor.waitFor(), starterRestore.waitFor(), save.waitFor(), output.waitFor(),
    ]);
    assert.equal(await editorContext.getByText("solution.js", {exact: true}).count(), 1, "the active editor truthfully identifies solution.js");
    assert.equal(await editorContext.getByText("JavaScript", {exact: true}).count(), 1, "the active editor truthfully identifies its language");
    assert.match((await draftStatus.innerText()).trim(), /\S/, "the lower metadata row retains its distinct draft autosave label");
    assert.equal(await cursor.count(), 1, "the active editor exposes one visible lower cursor context beside autosave");
    assert.equal(await cursor.innerText(), "Ln 1, Col 1", "the lower cursor context starts at the actual Monaco position");
    for (const width of [622, 700, 834, 1600]) {
      await page.setViewportSize({width, height: 1000});
      const geometry = await page.evaluate(() => {
        const read = selector => {
          const node = document.querySelector(selector);
          if (!node) throw new Error(`missing ${selector}`);
          const box = node.getBoundingClientRect();
          return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
        };
        const context = document.querySelector("[role='group'][aria-label='Editor context']");
        const autosave = document.querySelector("[role='status'][aria-label='Draft autosave status']");
        const cursor = autosave?.nextElementSibling;
        const saved = document.querySelector("[aria-label='Saved solution controls']");
        if (!context || !autosave || !cursor || !saved || cursor.textContent?.trim() !== "Ln 1, Col 1") throw new Error("editor metadata controls unavailable");
        const rect = node => { const box = node.getBoundingClientRect(); return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height}; };
        return {
          arguments: read("#task-run-arguments"), run: read("button[aria-label='Run Code']"), test: read("button[aria-label='Test solution']"),
          context: rect(context), autosave: rect(autosave), cursor: rect(cursor), saved: rect(saved), spill: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      for (const [label, control] of [["Run", geometry.run], ["Test", geometry.test]]) {
        assert.ok(control.height >= 44 && control.left >= 0 && control.right <= width, `Tzeentch Industrial ${width}px ${label} remains a visible 44px action target`);
      }
      assert.ok(geometry.arguments.height >= 44, `Tzeentch Industrial ${width}px Arguments has the desktop 44px control height`);
      assert.ok(Math.abs((geometry.arguments.top + geometry.arguments.bottom) / 2 - (geometry.run.top + geometry.run.bottom) / 2) <= 1, `Tzeentch Industrial ${width}px Arguments and Run share one control row`);
      assert.ok(Math.abs(geometry.run.top - geometry.test.top) <= 1, `Tzeentch Industrial ${width}px Run and Test share one control row`);
      assert.ok(geometry.arguments.right <= geometry.run.left || geometry.run.right <= geometry.arguments.left, `Tzeentch Industrial ${width}px Arguments and Run remain disjoint`);
      assert.ok(geometry.run.right <= geometry.test.left || geometry.test.right <= geometry.run.left, `Tzeentch Industrial ${width}px Run and Test remain disjoint`);
      assert.ok(geometry.saved.left >= geometry.context.right - 1, `Tzeentch Industrial ${width}px snapshot controls stay to the right of truthful editor metadata`);
      assert.ok(Math.abs((geometry.cursor.top + geometry.cursor.bottom) / 2 - (geometry.autosave.top + geometry.autosave.bottom) / 2) <= 1, `Tzeentch Industrial ${width}px Ln/Col shares the lower metadata row with draft autosave`);
      assert.ok(geometry.cursor.left >= geometry.autosave.right - 1, `Tzeentch Industrial ${width}px cursor context stays beside rather than inside the draft autosave live region`);
      assert.equal(geometry.spill, 0, `Tzeentch Industrial ${width}px editor controls create no document horizontal overflow`);
    }

    for (const width of [320, 360, 430]) {
      await page.setViewportSize({width, height: 1000});
      const geometry = await page.evaluate(() => {
        const read = selector => {
          const node = document.querySelector(selector);
          if (!node) throw new Error(`missing ${selector}`);
          const box = node.getBoundingClientRect();
          return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
        };
        return {arguments: read("#task-run-arguments"), run: read("button[aria-label='Run Code']"), test: read("button[aria-label='Test solution']"), spill: document.documentElement.scrollWidth - document.documentElement.clientWidth};
      });
      for (const [label, control] of [["Run", geometry.run], ["Test", geometry.test]]) {
        assert.ok(control.height >= 44 && control.left >= 0 && control.right <= width, `Tzeentch Industrial ${width}px ${label} remains a visible 44px compact action target`);
      }
      assert.ok(geometry.run.top >= geometry.arguments.bottom, `Tzeentch Industrial ${width}px moves Run below Arguments`);
      assert.ok(Math.abs(geometry.run.top - geometry.test.top) <= 1, `Tzeentch Industrial ${width}px keeps Run and Test together on their compact action row`);
      assert.equal(geometry.spill, 0, `Tzeentch Industrial ${width}px editor controls create no document horizontal overflow`);
    }

    await page.setViewportSize({width: 834, height: 1000});
    const constrainedWorkspace = await page.evaluate(() => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace) throw new Error("editor workspace owner is unavailable");
      Object.assign(workspace.style, {width: "320px", maxWidth: "320px", inlineSize: "320px", maxInlineSize: "320px", minInlineSize: "0px", marginInline: "0px"});
      const read = selector => {
        const node = document.querySelector(selector);
        if (!node) throw new Error(`missing ${selector}`);
        const box = node.getBoundingClientRect();
        return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth};
      };
      const workspaceBox = workspace.getBoundingClientRect();
      return {
        workspace: {width: workspaceBox.width},
        arguments: read("#task-run-arguments"),
        run: read("button[aria-label='Run Code']"),
        test: read("button[aria-label='Test solution']"),
      };
    });
    assert.ok(Math.abs(constrainedWorkspace.workspace.width - 320) <= 2, "the desktop-viewport case measures a real 320px editor workspace");
    assert.ok(constrainedWorkspace.arguments.width >= 260, "a 320px workspace retains a usable full-width Arguments field rather than shrinking it beside fixed actions");
    assert.equal(constrainedWorkspace.arguments.scrollWidth <= constrainedWorkspace.arguments.clientWidth, true, "the constrained Arguments field keeps its text inside the visible input");
    assert.ok(constrainedWorkspace.run.top >= constrainedWorkspace.arguments.bottom, "a constrained workspace moves Run below Arguments even when the outer viewport is wide");
    assert.ok(Math.abs(constrainedWorkspace.run.top - constrainedWorkspace.test.top) <= 1, "the constrained workspace keeps Run and Test together on their compact action row");
    assert.ok(constrainedWorkspace.run.height >= 44 && constrainedWorkspace.test.height >= 44, "the constrained workspace preserves 44px Run and Test targets");
    await page.evaluate(() => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace) throw new Error("editor workspace owner is unavailable for restoration");
      Object.assign(workspace.style, {width: "", maxWidth: "", inlineSize: "", maxInlineSize: "", minInlineSize: "", marginInline: ""});
    });

    assert.match(await output.getByRole("button").innerText(), /\bReady\b/, "idle Output uses the concise Ready state rather than an imperative placeholder");
    assert.match(await output.getByRole("tabpanel", {name: "Tests", exact: true}).innerText(), /Run code or tests to see output\./, "idle Output gives meaningful next-step guidance");
    const consoleTab = output.getByRole("tab", {name: "Console", exact: true});
    const testsTab = output.getByRole("tab", {name: "Tests", exact: true});
    await consoleTab.click();
    const consolePanel = output.getByRole("tabpanel", {name: "Console", exact: true});
    const consoleMessage = consolePanel.getByText("No console output captured.", {exact: true}).filter({visible: true});
    await consoleMessage.waitFor({state: "visible"});
    assert.equal(await consoleMessage.count(), 1, "idle Console exposes one meaningful empty-state message");
    assert.equal(await consoleMessage.innerText(), "No console output captured.", "idle Console names the absent console output directly");
    assert.equal(await output.getByText("No result", {exact: true}).filter({visible: true}).count(), 0, "idle Console does not expose the superseded No result placeholder");
    assert.equal(await consoleTab.getAttribute("aria-selected"), "true", "the Console tab reports its active state");
    await testsTab.click();
    assert.equal(await testsTab.getAttribute("aria-selected"), "true", "the Tests tab remains available after inspecting idle Console");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Tzeentch Industrial editor presentation checks use only the inert catalogue and never execute fixture code");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks keeps Run set controls keyboard reachable with a long name at compact and wide widths", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 320, height: 860}, reducedMotion: "reduce"});
    try {
      const page = await context.newPage();
      const diagnostics = await prepare(page);
      const trigger = page.getByRole("button", {name: "Saved sets", exact: true});
      const args = page.getByLabel("Arguments JSON array", {exact: true});
      const name = page.getByLabel("Set name", {exact: true});
      const save = page.getByRole("button", {name: "Save set", exact: true});
      const longName = "W".repeat(40);
      const use = page.getByRole("button", {name: "Use " + longName, exact: true});
      const remove = page.getByRole("button", {name: "Delete " + longName, exact: true});
      const isFocused = locator => locator.evaluate(node => document.activeElement === node);
      const waitForNameFocus = () => name.and(page.locator(":focus")).waitFor({state: "visible", timeout: 5_000});
      const openSets = async () => {
        if (!await name.isVisible()) {
          await trigger.press("Enter");
          await waitForNameFocus();
        }
        await name.waitFor({state: "visible"});
      };
      const saveNameWithKeyboard = async setName => {
        await name.fill(setName);
        const enabledSave = page.getByRole("button", {name: "Save set", exact: true, disabled: false});
        await enabledSave.waitFor({state: "visible", timeout: 5_000});
        await enabledSave.press("Enter");
      };
      const assertExposedFocus = async (control, label) => {
        assert.equal(await isFocused(control), true, label + " receives keyboard focus");
        const centerIsExposed = await control.evaluate(node => {
          const {left, top, width, height} = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
        });
        assert.equal(centerIsExposed, true, label + " remains visible and unobscured at its center");
      };

      await args.fill('["compact"]');
      await openSets();
      await page.getByText("Stored in this browser for this task. Learning Backup excludes saved sets.", {exact: true}).waitFor({state: "visible"});
      await saveNameWithKeyboard(longName);
      await openSets();
      await use.waitFor({state: "visible"});

      for (const width of [320, 1440]) {
        await page.setViewportSize({width, height: 860});
        for (const [label, control] of [["Saved sets", trigger], ["Set name", name], ["Save set", save], ["Use", use], ["Delete", remove]]) {
          await control.waitFor({state: "visible"});
          const {left, right, height} = await control.boundingBox().then(box => {
            assert.ok(box, label + " exposes a rendered control");
            return {left: box.x, right: box.x + box.width, height: box.height};
          });
          assert.ok(left >= -1 && right <= width + 1 && height > 0, label + " fits inside the viewport at " + width + "px");
        }
        const spill = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.equal(spill, 0, "a 40-character run set does not cause page overflow at " + width + "px");
      }

      await name.focus();
      await page.keyboard.press("Escape");
      await name.waitFor({state: "hidden"});
      assert.equal(await isFocused(trigger), true, "Escape closes the panel and returns focus to Saved sets");
      await page.keyboard.press("Enter");
      await waitForNameFocus();
      await use.waitFor({state: "visible"});
      await use.press("Enter");
      await name.waitFor({state: "hidden"});
      assert.equal(await isFocused(args), true, "keyboard Use closes the panel and focuses Arguments");
      assert.equal(await args.inputValue(), '["compact"]');

      await page.setViewportSize({width: 320, height: 568});
      for (let number = 2; number <= 8; number += 1) {
        const setName = "Set " + number;
        await args.fill("[" + number + "]");
        await openSets();
        await saveNameWithKeyboard(setName);
        await openSets();
        await page.getByRole("button", {name: "Delete " + setName, exact: true}).waitFor({state: "visible"});
      }
      await remove.waitFor({state: "visible"});
      const deletes = page.getByRole("button", {name: /^Delete (?:W{40}|Set [2-8])$/});
      assert.equal(await deletes.count(), 8, "the short viewport has eight saved sets before tabbing out");
      const lastDelete = deletes.last();
      await lastDelete.focus();
      assert.equal(await isFocused(lastDelete), true, "forward navigation starts at the last Delete button");
      await page.keyboard.press("Tab");
      await assertExposedFocus(args, "Arguments after Tab from the last Delete at 320 × 568");
      await name.waitFor({state: "hidden"});

      await openSets();
      await name.focus();
      assert.equal(await isFocused(name), true, "reverse navigation starts at Set name");
      await page.keyboard.press("Shift+Tab");
      await assertExposedFocus(trigger, "Saved sets after Shift+Tab from Set name at 320 × 568");
      assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [],
        catalogRequests: ["GET " + new URL("/task-catalog.v1.json", baseUrl).href]});
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
