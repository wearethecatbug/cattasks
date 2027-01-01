const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {selectTaskFromCatalogue} = require("./helpers/catalogue-selection.cjs");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43814";
const appOrigin = new URL(baseUrl).origin;
const publishedTaskCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "public", "task-catalog.v1.json"), "utf8"));

function writeBrowserDiagnostics(name, diagnostics) {
  const outputDirectory = process.env.CATTASKS_BROWSER_DIAGNOSTICS_DIR;
  if (!outputDirectory) return;
  fs.mkdirSync(outputDirectory, {recursive: true});
  fs.writeFileSync(path.join(outputDirectory, `${name}.json`), `${JSON.stringify(diagnostics, null, 2)}\n`);
}

const catalog = {
  version: 1,
  tasks: [
    {
      id: "foo/../../solution-other",
      title: "Unsafe ID task",
      description: "First task.",
      entryPoint: "echo",
      starterCode: "function echo(value) { return value; }",
      solution: "function echo(value) { return value; }",
      tests: [{args: ["first"], expected: "first"}],
    },
    {
      id: "other",
      title: "Other task",
      description: "Second task.",
      entryPoint: "echo",
      starterCode: "function echo(value) { return value + '!'; }",
      solution: "function echo(value) { return value + '!'; }",
      tests: [{args: ["second"], expected: "second!"}],
    },
  ],
};

async function visibleEditorText(page) {
  return page.locator(".monaco-editor .view-lines").innerText();
}

async function setActiveDraft(page, starterCode, value) {
  await page.waitForFunction(expected => {
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(input));
    return editor?.getModel()?.getValue() === expected;
  }, starterCode);
  const changed = await page.evaluate(({starterCode, value}) => {
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(input));
    const current = editor?.getModel();
    if (!current || current.getValue() !== starterCode) return false;
    current.setValue(value);
    return true;
  }, {starterCode, value});
  assert.equal(changed, true, "the visible Monaco editor model must be available through its public API");
  await page.waitForFunction(expected => {
    const models = window.monaco?.editor.getModels() ?? [];
    return models.some(model => model.getValue() === expected);
  }, value);
}

async function waitForDraftWorker(page) {
  // Complete the real worker's in-flight CDN startup before replacing or closing its document.
  await page.waitForFunction(async () => {
    const input = document.querySelector('.monaco-editor textarea[aria-label="User JavaScript code"]');
    const monaco = window.monaco;
    const model = monaco?.editor.getEditors().find(editor => editor.getDomNode()?.contains(input))?.getModel();
    if (!model) return false;
    const connect = await monaco.languages.typescript.getJavaScriptWorker();
    const worker = await connect(model.uri);
    return Array.isArray(await worker.getSyntacticDiagnostics(model.uri.toString()));
  }, undefined, {timeout: 10_000});
}

async function reloadDraftTab(page) {
  await waitForDraftWorker(page);
  await page.reload({waitUntil: "domcontentloaded"});
}

async function assertHintProgress(page, revealed, total, message) {
  const progress = page.getByRole("status", {name: "Hint progress", exact: true});
  await progress.waitFor({state: "visible"});
  assert.match(await progress.innerText(), new RegExp(`${revealed}\\s*(?:\\/|of)\\s*${total}`, "i"), message);
}

async function waitForReferenceSolutionsLayout(page, expectedCodes, finalLineMarker) {
  await page.waitForFunction(({expectedCodes, finalLineMarker}) => {
    const editors = Array.from(document.querySelectorAll("[class*='editorHost'] .monaco-editor"));
    const monacoEditors = window.monaco?.editor.getEditors() ?? [];
    return editors.length === expectedCodes.length && editors.every((editor, index) => {
      const monacoEditor = monacoEditors.find(candidate => {
        const domNode = candidate.getDomNode();
        return domNode === editor || editor.contains(domNode);
      });
      const bounds = editor.getBoundingClientRect();
      const model = monacoEditor?.getModel();
      if (model?.getValue() !== expectedCodes[index] || bounds.width <= 0 || bounds.height <= 0) return false;
      if (!expectedCodes[index].endsWith(finalLineMarker)) return true;
      monacoEditor.revealLineInCenter(model.getLineCount());
      return Array.from(editor.querySelectorAll(".view-line")).some(line => line.textContent?.includes(finalLineMarker));
    });
  }, {expectedCodes, finalLineMarker});
}

async function assertReferenceSolutionsReachable(page, expectedCodes, expectedLabels, finalLineMarker, learnerDraft) {
  const learnerScrollBefore = await page.evaluate(learnerDraft => {
    const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getModel()?.getValue() === learnerDraft);
    return editor?.getScrollTop() ?? null;
  }, learnerDraft);
  const evidence = await page.evaluate(({expectedCodes, expectedLabels, finalLineMarker}) => {
    const scroller = document.querySelector("[class*='contentContainerFrame'][class*='taskSolutionContainer']");
    const host = scroller?.querySelector("[class*='editorHost']");
    const cards = host ? Array.from(host.children).filter(card => card.querySelector(".monaco-editor") && card.querySelector(":scope > dl")) : [];
    if (!scroller || !host || cards.length !== expectedCodes.length) return {ready: false};

    const verticalRoundingTolerance = 0.5;
    const monacoEditors = window.monaco?.editor.getEditors() ?? [];
    const cardsEvidence = cards.map((card, index) => {
      const editor = card.querySelector(".monaco-editor");
      const textarea = editor?.querySelector("textarea");
      const monacoEditor = monacoEditors.find(candidate => {
        const domNode = candidate.getDomNode();
        return domNode === editor || Boolean(domNode?.contains(textarea)) || Boolean(editor?.contains(domNode));
      });
      const analysis = card.querySelector(":scope > dl");
      const label = Array.from(card.children).find(child => child.textContent?.trim() === expectedLabels[index]);
      const precedingElement = analysis?.previousElementSibling;
      const codeImmediatelyBeforeAnalysis = precedingElement === editor || Boolean(precedingElement?.contains(editor));
      scroller.scrollTop = 0;
      analysis?.scrollIntoView({block: "nearest"});
      const analysisBounds = analysis?.getBoundingClientRect();
      const scrollerBounds = scroller.getBoundingClientRect();
      const editorBounds = editor?.getBoundingClientRect();
      const cardBounds = card.getBoundingClientRect();
      const contentHeight = monacoEditor?.getContentHeight() ?? 0;
      const editorLayoutHeight = monacoEditor?.getLayoutInfo().height ?? 0;
      return {
        editorHeight: editorBounds?.height ?? 0,
        cardHeight: cardBounds.height,
        contentHeight,
        editorLayoutHeight,
        editorScrolls: Boolean(monacoEditor && monacoEditor.getScrollHeight() > editorLayoutHeight),
        analysisGap: analysisBounds && editorBounds ? analysisBounds.top - editorBounds.bottom : null,
        readonly: textarea?.readOnly ?? false,
        codeMatches: monacoEditor?.getModel()?.getValue() === expectedCodes[index],
        renderedLinesNonblank: Boolean(editor?.querySelector(".view-lines")?.textContent?.trim()),
        label: label?.textContent?.trim() ?? null,
        labelVisible: Boolean(label?.getBoundingClientRect().width && label.getBoundingClientRect().height),
        labelPrecedesCode: Boolean(label && editor && label.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING),
        finalSourceLineVisible: !expectedCodes[index].endsWith(finalLineMarker) || Array.from(editor?.querySelectorAll(".view-line") ?? []).some(line => line.textContent?.includes(finalLineMarker)),
        codeImmediatelyBeforeAnalysis,
        parentScrolled: scroller.scrollTop > 0,
        analysisVisibleWithinParent: Boolean(analysisBounds && analysisBounds.top >= scrollerBounds.top - verticalRoundingTolerance && analysisBounds.bottom <= scrollerBounds.bottom + verticalRoundingTolerance),
        analysisVisibleInViewport: Boolean(analysisBounds && analysisBounds.top >= -verticalRoundingTolerance && analysisBounds.bottom <= window.innerHeight + verticalRoundingTolerance),
      };
    });
    return {
      ready: true,
      scrollable: scroller.scrollHeight > scroller.clientHeight,
      parentClientHeight: scroller.clientHeight,
      parentScrollHeight: scroller.scrollHeight,
      viewport: {width: window.innerWidth, height: window.innerHeight},
      noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth,
      cards: cardsEvidence,
    };
  }, {expectedCodes, expectedLabels, finalLineMarker});
  const learnerScrollAfter = await page.evaluate(learnerDraft => {
    const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getModel()?.getValue() === learnerDraft);
    return editor?.getScrollTop() ?? null;
  }, learnerDraft);

  assert.equal(evidence.ready, true, "two rendered reference-solution cards must be present before geometry assertions");
  const fixedWorkbenchViewport = evidence.viewport.width >= 768;
  if (fixedWorkbenchViewport) {
    assert.equal(evidence.scrollable, true, `the fixed desktop reference viewer's parent scrolls when multiple solution cards overflow: ${JSON.stringify(evidence)}`);
  }
  assert.equal(evidence.noHorizontalOverflow, true, "the reference viewer must not create horizontal page overflow");
  assert.deepEqual(evidence.cards.map(card => card.codeMatches), [true, true], "the ordered mounted Monaco editors retain their exact code payloads");
  assert.deepEqual(evidence.cards.map(card => card.renderedLinesNonblank), [true, true], "each mounted Monaco editor renders nonblank code lines");
  assert.deepEqual(evidence.cards.map(card => card.label), expectedLabels, "each reference solution exposes its correct label in source order");
  assert.deepEqual(evidence.cards.map(card => card.labelVisible), [true, true], "each reference solution label is visible");
  assert.deepEqual(evidence.cards.map(card => card.labelPrecedesCode), [true, true], "each reference solution label precedes its own editor");
  assert.deepEqual(evidence.cards.map(card => card.finalSourceLineVisible), [true, true], "the final long-reference source line is visible in its actual Monaco editor");
  assert.deepEqual(evidence.cards.map(card => card.readonly), [true, true], "both rendered reference editors retain native read-only semantics");
  assert.ok(evidence.cards[0].editorHeight > 100, "the long reference editor has meaningful visible height");
  assert.equal(evidence.cards[0].editorScrolls, true, "long reference code is capped and scrolls inside its own Monaco viewport");
  assert.ok(evidence.cards[1].editorHeight <= Math.max(130, evidence.cards[1].contentHeight + 72), "short reference code does not retain a large blank editor viewport");
  assert.ok(evidence.cards.every(card => card.analysisGap !== null && card.analysisGap >= 0 && card.analysisGap <= 24), "each complexity block follows its code editor directly");
  assert.deepEqual(evidence.cards.map(card => card.codeImmediatelyBeforeAnalysis), [true, true], "each reference code block is immediately followed by its own analysis");
  assert.deepEqual(evidence.cards.map(card => card.analysisVisibleWithinParent), [true, true], "each reference analysis is reachable inside the viewer's actual scroll parent");
  assert.deepEqual(evidence.cards.map(card => card.analysisVisibleInViewport), [true, true], "each reference analysis is brought into the user's viewport by its natural scroll owner");
  if (fixedWorkbenchViewport) {
    assert.equal(evidence.cards[1].parentScrolled, true, "the second desktop reference analysis cannot remain clipped outside an inert editor host");
  }
  assert.ok(learnerScrollBefore > 0, "the learner editor must have a meaningful nonzero scroll position before reference scrolling");
  assert.equal(learnerScrollAfter, learnerScrollBefore, "reference scrolling does not change the learner editor scroll position");
  return evidence;
}

test("CatTasks keeps drafts per catalog identity through catalogue and arrow navigation", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const requestFailures = [];
  const catalogRequests = [];
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("requestfailed", request => requestFailures.push({url: request.url(), method: request.method(), error: request.failure()?.errorText ?? null}));
  await context.route("**/task-catalog.v1.json", async route => {
    catalogRequests.push(route.request().url());
    await route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
  });

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200);
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
    await page.getByRole("heading", {name: /Unsafe ID task/}).waitFor({state: "visible"});

    const firstDraft = "// draft: first\nfunction echo(value) { return value; }";
    const secondDraft = "// draft: second\nfunction echo(value) { return value + '!'; }";
    await setActiveDraft(page, catalog.tasks[0].starterCode, firstDraft);
    const draftInput = page.getByLabel("User JavaScript code");
    assert.equal(await draftInput.evaluate(element => element.readOnly), false, "the user draft editor remains editable");
    await selectTaskFromCatalogue(page, "Other task");
    await setActiveDraft(page, catalog.tasks[1].starterCode, secondDraft);
    await selectTaskFromCatalogue(page, "Unsafe ID task");
    await page.waitForFunction(expected => document.querySelector(".monaco-editor .view-lines")?.textContent?.replace(/\s/g, "") === expected.replace(/\s/g, ""), firstDraft, {timeout: 10_000});
    assert.equal((await visibleEditorText(page)).replace(/\s/g, ""), firstDraft.replace(/\s/g, ""), "A→B→A restores the draft owned by the URI-unsafe stable ID");

    const reveal = page.getByRole("button", {name: "Reveal solution", exact: true});
    assert.equal(await reveal.getAttribute("aria-pressed"), "false", "Reveal solution initially reports its collapsed state");
    await reveal.click();
    assert.equal(await reveal.getAttribute("aria-pressed"), "true", "Reveal solution truthfully reports the shown reference state");
    const solutionInput = page.locator("[class*='taskSolutionContainer'] .monaco-editor textarea");
    await solutionInput.waitFor({state: "visible"});
    const solutionBeforeEdit = catalog.tasks[0].solution;
    assert.equal(await solutionInput.evaluate(element => element.readOnly), true, "the reference solution editor exposes native read-only semantics");
    await solutionInput.focus();
    await page.keyboard.type("// blocked");
    assert.equal(await page.evaluate(expected => (window.monaco?.editor.getModels() ?? []).some(model => model.getValue() === expected), solutionBeforeEdit), true, "typing cannot change the reference solution");
    await page.getByRole("button", {name: "Task", exact: true}).click();

    await page.getByRole("button", {name: "Select next task"}).click();
    await page.getByRole("heading", {name: /Other task/}).waitFor({state: "visible"});
    await page.waitForFunction(expected => document.querySelector(".monaco-editor .view-lines")?.textContent?.replace(/\s/g, "") === expected.replace(/\s/g, ""), secondDraft);
    assert.equal((await visibleEditorText(page)).replace(/\s/g, ""), secondDraft.replace(/\s/g, ""), "arrow navigation uses the same selection state and preserves B draft");

    assert.deepEqual(catalogRequests, [new URL("/task-catalog.v1.json", baseUrl).href], "the dashboard issues one catalog request in this isolated scenario");
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(requestFailures, []);
  } finally {
    writeBrowserDiagnostics("draft-isolation", {catalogRequests, consoleErrors, pageErrors, requestFailures});
    await context.close();
    await browser.close();
  }
});

async function openPublishedTwoSumInTzeentchArmor(page) {
  await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
  const appearance = page.getByRole("button", {name: /Choose theme.*current:/i});
  await appearance.click();
  const themes = page.getByRole("group", {name: "Themes", exact: true});
  await themes.getByRole("button", {name: "Tzeentch", exact: true}).click();
  // Selecting a theme closes this chooser. Construction remains a separate,
  // user-visible choice, so reopen it before choosing Armor.
  await appearance.click();
  const constructions = page.getByRole("group", {name: "Header construction", exact: true});
  await constructions.waitFor({state: "visible"});
  await constructions.getByRole("button", {name: "Armor", exact: true}).click();
  if (await constructions.isVisible()) await page.keyboard.press("Escape");
  await constructions.waitFor({state: "hidden"});
  await selectTaskFromCatalogue(page, "Two Sum");
  await page.getByRole("heading", {name: "Two Sum", exact: true}).waitFor({state: "visible"});
}

function workspaceReaderTablist(page) {
  return page.getByRole("tablist", {name: "Task panel", exact: true});
}

async function selectedWorkspaceTab(page) {
  const selected = workspaceReaderTablist(page).getByRole("tab", {selected: true});
  assert.equal(await selected.count(), 1, "one reader tab is selected");
  return selected;
}

async function workspaceTabName(page) {
  const selected = await selectedWorkspaceTab(page);
  return (await selected.getAttribute("aria-label")) || (await selected.innerText()).trim();
}

test("Tzeentch Armor keeps the published Two Sum reader readable and starts coding without losing its draft", {timeout: 75_000, concurrency: false}, async () => {
  const twoSum = publishedTaskCatalog.tasks.find(task => task.id === "ct-js-07");
  assert.ok(twoSum, "the public catalog contains the stable Two Sum fixture");
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 930, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const diagnostics = {console: [], page: [], failed: [], responses: [], http: null, widths: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(publishedTaskCatalog)}));

  try {
    diagnostics.http = (await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status() ?? null;
    assert.equal(diagnostics.http, 200, "the isolated workspace loads");
    await openPublishedTwoSumInTzeentchArmor(page);

    const readerTablist = workspaceReaderTablist(page);
    assert.equal(await readerTablist.count(), 1, "the reader owns one Task/Hints/My solution tablist");
    const readerPanel = page.getByRole("tabpanel", {name: "Task", exact: true});
    const readerText = await readerPanel.innerText();
    assert.match(readerText, /Given number array numbers and number target/, "the remaining built-in Two Sum prose stays visible");
    assert.doesNotMatch(readerText, /twoSum\(\[2,\s*7,\s*11,\s*15\],\s*9\)\s*returns\s*\[0,\s*1\]/i, "the first exact built-in example is not duplicated as prose");
    assert.doesNotMatch(readerText, /twoSum\(\[1,\s*2\],\s*9\)\s*returns\s*\[\]/i, "the second exact built-in example is not duplicated as prose");
    assert.match(readerText, /function\s+twoSum\s*\(\s*numbers\s*,\s*target\s*\)/, "the complete public function signature is readable");

    const inputMarkers = readerPanel.getByText(/^Input(?:\s+\d+|\s*\d+\.)?\s*:?$/i);
    const outputMarkers = readerPanel.getByText(/^Output(?:\s+\d+|\s*\d+\.)?\s*:?$/i);
    assert.equal(await inputMarkers.count(), 2, "both published examples expose an Input label");
    assert.equal(await outputMarkers.count(), 2, "both published examples expose an Output label");
    assert.equal(await readerPanel.getByLabel("Example 1", {exact: true}).count(), 1, "the first complete Input/Output pair keeps its visible number");
    assert.equal(await readerPanel.getByLabel("Example 2", {exact: true}).count(), 1, "the second complete Input/Output pair keeps its visible number");
    const exampleText = readerText.replace(/\s+/g, " ");
    const firstInput = exampleText.indexOf("[2,7,11,15]");
    const firstOutput = exampleText.indexOf("[0,1]");
    const secondInput = exampleText.indexOf("[1,2]");
    const secondOutput = exampleText.lastIndexOf("[]");
    assert.ok(firstInput >= 0 && firstOutput > firstInput && secondInput > firstOutput && secondOutput > secondInput, "the two complete Input/Output pairs stay in source order");

    const signature = readerPanel.getByText(/^function\s+twoSum\s*\(\s*numbers\s*,\s*target\s*\)$/);
    const description = readerPanel.locator("pre[aria-label='Task description']");
    assert.equal(await description.count(), 1, "the public reader exposes one owned description text surface");
    const editorInput = page.getByLabel("User JavaScript code");
    const [workspaceBox, readerBox, descriptionLayout, signatureLayout, editorBox, wideViewport] = await Promise.all([
      readerPanel.evaluate(panel => {
        const workspace = panel.closest("[data-cattasks-workspace]");
        const box = workspace?.getBoundingClientRect();
        return box && {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
      }),
      readerPanel.evaluate(panel => {
        const box = panel.getBoundingClientRect();
        return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
      }),
      description.evaluate(element => {
        const style = getComputedStyle(element);
        const box = element.getBoundingClientRect();
        const horizontalChrome = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight) + Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.borderRightWidth);
        return {borderBoxWidth: box.width, usableTextWidth: box.width - horizontalChrome};
      }),
      signature.evaluate(element => ({scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight})),
      editorInput.evaluate(input => {
        const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(input));
        const box = editor?.getDomNode()?.getBoundingClientRect();
        return box && {left: box.left, right: box.right, width: box.width};
      }),
      page.evaluate(() => ({width: window.innerWidth, height: window.innerHeight, overflow: document.documentElement.scrollWidth > window.innerWidth})),
    ]);
    const wideLayout = {workspace: workspaceBox, reader: readerBox, viewport: wideViewport, description: descriptionLayout, signature: signatureLayout, editor: editorBox};
    diagnostics.widths.push({requested: 930, ...wideLayout, descriptionReferenceDelta: descriptionLayout && descriptionLayout.usableTextWidth - 238});
    assert.ok(wideLayout.workspace && wideLayout.reader && wideLayout.description && wideLayout.editor, "the workspace, reader, owned description, and user editor all have measurable boxes");
    assert.ok(Math.abs(wideLayout.workspace.width - 900) <= 20, `the 930px viewport has a near-900px working workspace, received ${wideLayout.workspace.width}px`);
    assert.ok(wideLayout.description.usableTextWidth > 189, `the owned description recovers beyond the 189px baseline, received ${wideLayout.description.usableTextWidth}px`);
    assert.ok(wideLayout.signature.scrollWidth <= wideLayout.signature.clientWidth + 1 && wideLayout.signature.scrollHeight <= wideLayout.signature.clientHeight + 1, "the complete function signature is not clipped");
    assert.equal(wideLayout.viewport.overflow, false, "the 930px viewport has no horizontal page overflow");
    assert.ok(wideLayout.reader.right <= wideLayout.editor.left || wideLayout.editor.right <= wideLayout.reader.left, "the 930px reader and editor provide two usable horizontal columns");
    assert.ok(wideLayout.workspace.left <= wideLayout.reader.left && wideLayout.reader.right <= wideLayout.workspace.right && wideLayout.workspace.left <= wideLayout.editor.left && wideLayout.editor.right <= wideLayout.workspace.right, "the two measured columns remain inside the 930px workspace");

    await page.setViewportSize({width: 929, height: 900});
    const [stackedReader, stackedEditor] = await Promise.all([readerPanel.boundingBox(), editorInput.evaluate(input => {
      const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(input));
      const box = editor?.getDomNode()?.getBoundingClientRect();
      return box && {top: box.top, bottom: box.bottom};
    })]);
    const stackedLayout = {reader: stackedReader && {top: stackedReader.y, bottom: stackedReader.y + stackedReader.height}, editor: stackedEditor};
    diagnostics.widths.push({requested: 929, ...stackedLayout});
    assert.ok(stackedLayout.reader && stackedLayout.editor && (stackedLayout.reader.bottom <= stackedLayout.editor.top || stackedLayout.editor.bottom <= stackedLayout.reader.top), "the 929px viewport uses a stacked reader/editor layout");

    const hintsTab = readerTablist.getByRole("tab", {name: "Hints (2)", exact: true});
    await hintsTab.click();
    assert.equal(await workspaceTabName(page), "Hints (2)", "Start coding is entered from the selected Hints reader state");

    const drafted = `${twoSum.starterCode}\n// Retain this Monaco draft and cursor.\n`.repeat(8);
    await setActiveDraft(page, twoSum.starterCode, drafted);
    const beforeStartCoding = await editorInput.evaluate((input, draft) => {
      const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(input));
      const model = editor?.getModel();
      if (!editor || !model || model.getValue() !== draft) return null;
      const initialScrollTop = editor.getScrollTop();
      editor.setPosition({lineNumber: model.getLineCount(), column: 1});
      editor.setScrollTop(Math.max(0, editor.getScrollHeight() - editor.getLayoutInfo().height));
      return {value: model.getValue(), line: editor.getPosition()?.lineNumber, initialScrollTop, scrollTop: editor.getScrollTop()};
    }, drafted);
    assert.ok(beforeStartCoding?.scrollTop > beforeStartCoding?.initialScrollTop, "the focused draft has a nonzero Monaco scroll delta before collapsing the reader");
    const startCoding = page.getByRole("button", {name: "Start coding", exact: true});
    await startCoding.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", {name: "Show task", exact: true}).waitFor({state: "visible"});
    const afterStartCoding = await editorInput.evaluate(input => {
      const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(input));
      return {focused: document.activeElement === input, value: editor?.getModel()?.getValue(), line: editor?.getPosition()?.lineNumber, scrollTop: editor?.getScrollTop()};
    });
    assert.deepEqual({value: afterStartCoding.value, line: afterStartCoding.line}, {value: beforeStartCoding.value, line: beforeStartCoding.line}, "Start coding retains the existing Monaco draft and cursor");
    assert.ok(afterStartCoding.focused && Math.abs(afterStartCoding.scrollTop - beforeStartCoding.scrollTop) <= 1, "one keyboard activation focuses the existing Monaco editor without changing its scroll position");

    const showTask = page.getByRole("button", {name: "Show task", exact: true});
    await showTask.focus();
    await page.keyboard.press("Enter");
    const restoredTab = await selectedWorkspaceTab(page);
    assert.equal(await workspaceTabName(page), "Hints (2)", "Show task restores the selected Hints reader tab after Start coding");
    assert.equal(await restoredTab.evaluate(tab => tab === document.activeElement), true, "Show task returns focus to the restored selected reader tab after Start coding");
    assert.deepEqual(diagnostics.console, []);
    assert.deepEqual(diagnostics.page, []);
    assert.deepEqual(diagnostics.failed, []);
    assert.deepEqual(diagnostics.responses, []);
  } finally {
    writeBrowserDiagnostics("two-sum-tzeentch-armor-workspace", diagnostics);
    await context.close();
    await browser.close();
  }
});

test("a changed built-in example suffix remains visible prose instead of matching the declared example contract", {timeout: 45_000, concurrency: false}, async () => {
  const twoSum = publishedTaskCatalog.tasks.find(task => task.id === "ct-js-07");
  assert.ok(twoSum, "the public catalog contains the stable Two Sum fixture");
  const changedDescription = `${twoSum.description}\uD83D\uDE00`;
  const changedSuffixCatalog = {
    ...publishedTaskCatalog,
    tasks: publishedTaskCatalog.tasks.map(task => task.id === twoSum.id ? {...task, description: changedDescription} : task),
  };
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 900, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const diagnostics = {console: [], page: [], failed: [], responses: [], http: null};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(changedSuffixCatalog)}));

  try {
    diagnostics.http = (await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status() ?? null;
    assert.equal(diagnostics.http, 200, "the isolated changed-suffix fixture loads");
    await openPublishedTwoSumInTzeentchArmor(page);
    const readerPanel = page.getByRole("tabpanel", {name: "Task", exact: true});
    assert.equal(await readerPanel.getByText(changedDescription, {exact: true}).count(), 1, "a changed UTF-16 suffix keeps the complete built-in description as prose");
    assert.equal(await readerPanel.getByLabel("Example 1", {exact: true}).count(), 1, "a changed suffix does not claim the exact declared-example presentation contract");
    assert.equal(await readerPanel.getByLabel("Example 2", {exact: true}).count(), 0, "the exact two-example presentation remains reserved for its unchanged suffix");
    assert.deepEqual(diagnostics.console, []);
    assert.deepEqual(diagnostics.page, []);
    assert.deepEqual(diagnostics.failed, []);
    assert.deepEqual(diagnostics.responses, []);
  } finally {
    writeBrowserDiagnostics("changed-built-in-example-suffix", diagnostics);
    await context.close();
    await browser.close();
  }
});

test("Task, Hints, and My solution remain keyboard-ordered with normal reader collapse at responsive widths", {timeout: 90_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 390, height: 844}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const diagnostics = {console: [], page: [], failed: [], responses: [], widths: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(publishedTaskCatalog)}));

  try {
    assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200, "the isolated responsive workspace loads");
    await openPublishedTwoSumInTzeentchArmor(page);
    for (const width of [390, 430, 834, 900]) {
      await page.setViewportSize({width, height: width === 390 ? 844 : 900});
      const tabs = workspaceReaderTablist(page).getByRole("tab");
      assert.deepEqual(await Promise.all(Array.from({length: await tabs.count()}, (_, index) => tabs.nth(index).getAttribute("aria-label").then(label => label || tabs.nth(index).innerText()))), ["Task", "Hints (2)", "My solution"], `${width}px keeps the complete reader tab order and accessible Hints badge`);
      await tabs.nth(0).focus();
      await page.keyboard.press("ArrowRight");
      assert.equal(await workspaceTabName(page), "Hints (2)", `${width}px ArrowRight enters Hints`);
      await page.keyboard.press("ArrowRight");
      assert.equal(await workspaceTabName(page), "My solution", `${width}px ArrowRight enters My solution`);
      await page.keyboard.press("ArrowLeft");
      assert.equal(await workspaceTabName(page), "Hints (2)", `${width}px ArrowLeft returns to Hints`);
      const hideTask = page.getByRole("button", {name: "Hide task", exact: true});
      await hideTask.focus();
      await page.keyboard.press("Enter");
      const showTask = page.getByRole("button", {name: "Show task", exact: true});
      await showTask.waitFor({state: "visible"});
      const controls = await page.evaluate(() => ({
        viewport: {width: window.innerWidth, height: window.innerHeight},
        run: null,
        test: null,
      }));
      const runCode = page.getByRole("button", {name: "Run Code", exact: true});
      const testSolution = page.getByRole("button", {name: "Test solution", exact: true});
      controls.run = await runCode.boundingBox();
      controls.test = await testSolution.boundingBox();
      diagnostics.widths.push({requested: width, ...controls});
      if (width === 390) {
        const fullyVisible = box => box && box.x > 0 && box.y > 0 && box.width > 0 && box.height > 0 && box.x + box.width <= controls.viewport.width && box.y + box.height <= controls.viewport.height;
        assert.ok(fullyVisible(controls.run) && fullyVisible(controls.test), "390 by 844 keeps Run Code and Test solution fully visible with positive bounds after normal collapse without executing either action");
      }
      await showTask.focus();
      await page.keyboard.press("Enter");
      assert.equal(await workspaceTabName(page), "Hints (2)", `${width}px normal Hide task/Show task restores the non-default Hints tab`);
      assert.equal(await hideTask.evaluate(button => button === document.activeElement), true, `${width}px ordinary Show task returns focus to Hide task`);
    }
    assert.deepEqual(diagnostics.console, []);
    assert.deepEqual(diagnostics.page, []);
    assert.deepEqual(diagnostics.failed, []);
    assert.deepEqual(diagnostics.responses, []);
  } finally {
    writeBrowserDiagnostics("responsive-reader-tabs", diagnostics);
    await context.close();
    await browser.close();
  }
});

test("Task 06 Find the First Non-Repeating Character remains fully readable at 320 by 568", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 320, height: 568}});
  const page = await context.newPage();
  const diagnostics = {console: [], page: [], failed: [], responses: [], requests: [], http: null, overflow: null};
  const taskSixCatalog = {version: 1, tasks: [
    ...Array.from({length: 5}, (_, index) => ({id: `narrow-${index + 1}`, title: `Narrow fixture ${index + 1}`, description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]})),
    {id: "first-non-repeating", title: "Find the First Non-Repeating Character", description: "Inert task 06 reader fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  ]};
  try {
    page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
    page.on("pageerror", error => diagnostics.page.push(error.message));
    page.on("requestfailed", request => diagnostics.failed.push(request.url()));
    page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });
    page.on("request", request => diagnostics.requests.push(`${request.method()} ${request.url()}`));
    await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(taskSixCatalog)}));
    diagnostics.http = (await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status() ?? null;
    assert.equal(diagnostics.http, 200, "the isolated task workspace loads");
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    const appearance = page.getByRole("button", {name: /Choose theme.*current:/i});
    await appearance.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    // Theme selection closes the chooser; reopen it before selecting the
    // independently controlled header construction.
    await appearance.click();
    const constructions = page.getByRole("group", {name: "Header construction", exact: true});
    await constructions.getByRole("button", {name: "Armor", exact: true}).click();
    assert.equal(await constructions.getByRole("button", {name: "Armor", exact: true}).getAttribute("aria-pressed"), "true", "the real Tzeentch Armor construction is active before measuring Task 06");
    await appearance.click();
    await constructions.waitFor({state: "hidden"});
    for (let index = 0; index < 5; index += 1) await page.getByRole("button", {name: "Select next task", exact: true}).click();
    const heading = page.getByRole("heading", {name: "Find the First Non-Repeating Character", exact: true});
    await heading.waitFor({state: "visible"});
    assert.equal(await page.getByText("TASK 06", {exact: true}).count(), 1, "the real Task 06 title occupies the sixth public position");
    const reading = await heading.evaluate(node => ({text: node.textContent, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight}));
    assert.equal(reading.text, "Find the First Non-Repeating Character", "the complete Task 06 title remains semantic text");
    const horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    diagnostics.overflow = {...reading, horizontalOverflow};
    assert.ok(reading.scrollWidth <= reading.clientWidth + 1, "Task 06 has no horizontal title scroll area");
    assert.ok(reading.scrollHeight <= reading.clientHeight + 1, "Task 06 has no clipped title scroll area");
    assert.equal(horizontalOverflow, false, "Task 06 adds no narrow viewport horizontal overflow");
  } finally { writeBrowserDiagnostics("task-six-narrow-tzeentch-armor", diagnostics); await context.close(); await browser.close(); }
});

test("CatTasks shows a retryable catalog failure without claiming that it is still loading", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  let catalogAttempts = 0;
  await context.route("**/task-catalog.v1.json", async route => {
    catalogAttempts += 1;
    if (catalogAttempts === 1) {
      await route.fulfill({status: 503, contentType: "application/json", body: "{}"});
      return;
    }
    await route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
  });

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200);
    await page.getByRole("button", {name: "All tasks"}).click();
    const catalogError = page.getByRole("alert").filter({hasText: "Tasks could not be loaded."});
    await catalogError.waitFor({state: "visible"});

    await page.getByRole("button", {name: "Try again"}).click();
    await catalogError.waitFor({state: "hidden"});
    await page.getByRole("searchbox", {name: "Search tasks"}).waitFor({state: "visible"});
    await page.getByRole("heading", {name: "Unsafe ID task", exact: true}).waitFor({state: "visible"});
    assert.equal(await catalogError.count(), 0, "a successful retry clears the catalog failure alert");
    assert.equal(catalogAttempts, 2, "retry makes one additional catalog request");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Hint reveals only the next source-ordered fact and keeps its selected-task boundary without producing Output", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setViewportSize({width: 1536, height: 1024});
  const finalLineMarker = "LONG_REFERENCE_FINAL_MARKER";
  const longReferenceCode = [
    "function echo(value) {",
    `  // WRAPPED_REFERENCE_${"long-reference-content ".repeat(18)}`,
    ...Array.from({length: 70}, (_, index) => `  // reference line ${index + 1}`),
    "  return value;",
    "}",
    `// ${finalLineMarker}`,
  ].join("\n");
  const longLearnerDraft = [
    "function echo(value) {",
    ...Array.from({length: 70}, (_, index) => `  // learner line ${index + 1}`),
    "  return value;",
    "}",
  ].join("\n");
  const hintCatalog = {
    version: 1,
    tasks: [
      {id: "ct-js-01", slug: "first-hint-task", title: "First hint task", description: "First fixture.", hints: ["Identify the input first.", "Then keep the return value deterministic.", "Finally check the empty case."], entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["first"], expected: "first"}], solutions: [{id: "reference", label: "Reference", code: longReferenceCode, timeComplexity: "O(1)", spaceComplexity: "O(1)", rationale: "It returns one value."}, {id: "variant", label: "Variant", code: "function echo(value) { return String(value); }", timeComplexity: "O(n)", spaceComplexity: "O(n)", rationale: "String conversion copies the input representation."}], difficulty: "Easy"},
      {id: "ct-js-02", slug: "second-hint-task", title: "Second hint task", description: "Second fixture.", hints: ["Read the input shape.", "Use a direct comparison."], entryPoint: "echo", starterCode: "function echo(value) { return `${value}!`; }", solution: "function echo(value) { return `${value}!`; }", tests: [{args: ["second"], expected: "second!"}], solutions: [{id: "reference", label: "Reference", code: "function echo(value) { return `${value}!`; }", timeComplexity: "O(1)", spaceComplexity: "O(1)", rationale: "It appends one character."}], difficulty: "Easy"},
      {id: "fixture-one-hint", slug: "one-hint-task", title: "One hint task", description: "Third fixture.", hints: ["Use the single source fact."], entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["one"], expected: "one"}], difficulty: "Easy"},
      {id: "fixture-zero-hint", slug: "zero-hint-task", title: "Zero hint task", description: "Fourth fixture.", hints: [], entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["zero"], expected: "zero"}], difficulty: "Easy"},
    ],
  };
  const catalogRequests = [];
  await context.route("**/task-catalog.v1.json", route => {
    catalogRequests.push(route.request().method());
    return route.fulfill({contentType: "application/json", body: JSON.stringify(hintCatalog)});
  });

  try {
    await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
    const originalDraft = hintCatalog.tasks[0].starterCode;
    const editedDraft = "function echo(value) { return value; } // retained";
    await setActiveDraft(page, originalDraft, editedDraft);
    await setActiveDraft(page, editedDraft, longLearnerDraft);
    await page.waitForFunction(learnerDraft => {
      const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getModel()?.getValue() === learnerDraft);
      if (!editor) return false;
      editor.revealLineInCenter(editor.getModel().getLineCount());
      return editor.getScrollTop() > 0;
    }, longLearnerDraft);

    const reveal = page.getByRole("button", {name: "Reveal solution", exact: true});
    await reveal.click();
    assert.equal(await reveal.getAttribute("aria-pressed"), "true", "Reveal solution exposes its shown state after keyboard-operable activation");
    const referenceCodes = hintCatalog.tasks[0].solutions.map(solution => solution.code);
    const referenceLabels = hintCatalog.tasks[0].solutions.map(solution => solution.label);
    await waitForReferenceSolutionsLayout(page, referenceCodes, finalLineMarker);
    const desktopReference = await assertReferenceSolutionsReachable(page, referenceCodes, referenceLabels, finalLineMarker, longLearnerDraft);
    await page.setViewportSize({width: 390, height: 844});
    await waitForReferenceSolutionsLayout(page, referenceCodes, finalLineMarker);
    const compactReference = await assertReferenceSolutionsReachable(page, referenceCodes, referenceLabels, finalLineMarker, longLearnerDraft);
    assert.ok(compactReference.cards[0].contentHeight > desktopReference.cards[0].contentHeight, "wrapped reference code recomputes its real rendered height after compact reflow");
    await page.setViewportSize({width: 1536, height: 1024});
    await waitForReferenceSolutionsLayout(page, referenceCodes, finalLineMarker);
    await assertReferenceSolutionsReachable(page, referenceCodes, referenceLabels, finalLineMarker, longLearnerDraft);
    await setActiveDraft(page, longLearnerDraft, editedDraft);
    assert.equal(await page.evaluate(expected => (window.monaco?.editor.getModels() ?? []).some(model => model.getValue() === expected), editedDraft), true, "desktop-to-compact-to-desktop resizing retains the selected draft model");
    const analyses = page.locator("dl").filter({hasText: "Time complexity"});
    assert.equal(await analyses.count(), 2, "each ordered solution has its own visible analysis block");
    assert.deepEqual(await analyses.allInnerTexts(), ["Time complexity\nO(1)\nSpace complexity\nO(1)\nRationale\nIt returns one value.", "Time complexity\nO(n)\nSpace complexity\nO(n)\nRationale\nString conversion copies the input representation."], "each code block is followed by its own time, space, and rationale in source order");
    await page.getByRole("button", {name: "Task", exact: true}).click();

    const hintButton = page.getByRole("button", {name: "Hints (3): Task guidance", exact: true});
    await hintButton.click();
    const nextHint = page.getByRole("button", {name: /Reveal next hint/i});
    const firstHint = page.getByText("Identify the input first.", {exact: true});
    const secondHint = page.getByText("Then keep the return value deterministic.", {exact: true});
    const thirdHint = page.getByText("Finally check the empty case.", {exact: true});
    await nextHint.waitFor({state: "visible"});
    await assertHintProgress(page, 0, 3, "the one reachable action starts with truthful zero-of-three progress");
    assert.equal(await firstHint.isVisible(), false, "an unopened task exposes no first hint body");
    assert.equal(await secondHint.isVisible(), false, "an unopened task cannot expose Hint 2 first");
    assert.equal(await thirdHint.isVisible(), false, "an unopened task cannot expose Hint 3 first");
    await nextHint.focus();
    await page.keyboard.press("Enter");
    await firstHint.waitFor({state: "visible"});
    assert.equal(await secondHint.isVisible(), false, "the first activation reveals exactly one source-ordered hint");
    await assertHintProgress(page, 1, 3, "the reveal action advances truthful progress after keyboard activation");

    await page.getByRole("button", {name: "Task", exact: true}).click();
    await hintButton.click();
    await firstHint.waitFor({state: "visible"});
    await assertHintProgress(page, 1, 3, "the same selected task retains revealed progress across a tab round trip");
    const hideTask = page.getByRole("button", {name: /Hide task/, exact: false});
    await hideTask.click();
    await page.getByRole("button", {name: "Show task", exact: true}).click();
    await firstHint.waitFor({state: "visible"});
    await assertHintProgress(page, 1, 3, "reader collapse keeps the selected task's in-memory progress");

    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor({state: "visible"});
    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    await firstHint.waitFor({state: "visible"});
    await assertHintProgress(page, 1, 3, "catalogue round trip keeps the same selected task's progress");

    await nextHint.click();
    await secondHint.waitFor({state: "visible"});
    assert.equal(await thirdHint.isVisible(), false, "the second activation still withholds the third hint");
    await nextHint.click();
    await thirdHint.waitFor({state: "visible"});
    const completedControl = page.getByRole("button", {name: "All hints revealed", exact: true});
    await completedControl.waitFor({state: "visible"});
    assert.equal(await completedControl.isDisabled(), true, "the completed hint action is unavailable after the final source hint");
    await assertHintProgress(page, 3, 3, "the unavailable action retains its truthful completed count");
    assert.equal(await completedControl.evaluate(node => document.activeElement === node), true, "completion does not steal keyboard focus from the reveal action");

    for (const width of [320, 430, 834, 1600]) {
      await page.setViewportSize({width, height: 900});
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.equal(overflow, 0, `${width}px sequential hint view has no horizontal overflow`);
      const box = await completedControl.boundingBox();
      assert.ok(box && box.width >= 44 && box.height >= 40, `${width}px completed hint control remains a usable target`);
    }
    await page.setViewportSize({width: 1536, height: 1024});

    await selectTaskFromCatalogue(page, "Second hint task");
    await page.getByRole("button", {name: "Hints (2): Task guidance", exact: true}).click();
    const secondTaskAction = page.getByRole("button", {name: /Reveal next hint/i});
    await secondTaskAction.waitFor({state: "visible"});
    await assertHintProgress(page, 0, 2, "a new selected task resets its own in-memory reveal count");
    assert.equal(await page.getByText("Read the input shape.", {exact: true}).isVisible(), false, "a newly selected task starts with no disclosed hint content");
    await selectTaskFromCatalogue(page, "One hint task");
    await page.getByRole("button", {name: "Hints (1): Task guidance", exact: true}).click();
    const oneHintAction = page.getByRole("button", {name: /Reveal next hint/i});
    await oneHintAction.waitFor({state: "visible"});
    await assertHintProgress(page, 0, 1, "the dedicated one-hint task reports its exact source total");
    await oneHintAction.click();
    await page.getByText("Use the single source fact.", {exact: true}).waitFor({state: "visible"});
    const oneHintComplete = page.getByRole("button", {name: "All hints revealed", exact: true});
    await oneHintComplete.waitFor({state: "visible"});
    assert.equal(await oneHintComplete.isDisabled(), true, "the one-hint action becomes a truthful unavailable completion control");
    await assertHintProgress(page, 1, 1, "the one-hint task reaches its exact completed count");
    await selectTaskFromCatalogue(page, "Zero hint task");
    await page.getByRole("button", {name: "Hints (0): Task guidance", exact: true}).click();
    assert.equal(await page.getByRole("button", {name: /Reveal next hint/i}).count(), 0, "a zero-hint task has no inert reveal action");
    await page.getByText(/No hint available/i).waitFor({state: "visible"});
    await selectTaskFromCatalogue(page, "First hint task");
    await hintButton.click();
    await assertHintProgress(page, 0, 3, "switching away and back resets the selected task's local count");
    await page.waitForFunction(expected => document.querySelector(".monaco-editor .view-lines")?.textContent?.replace(/\s/g, "") === expected.replace(/\s/g, ""), editedDraft);
    assert.equal((await visibleEditorText(page)).replace(/\s/g, ""), editedDraft.replace(/\s/g, ""), "Hint interactions and task switches retain the independently owned Monaco draft");
    assert.equal(await page.getByRole("tabpanel").locator("pre").innerText(), "Run code or tests to see output.", "Hint ownership never writes result output");
    await page.reload({waitUntil: "domcontentloaded"});
    await page.getByRole("heading", {name: "First hint task", exact: true}).waitFor({state: "visible"});
    await page.getByRole("button", {name: "Hints (3): Task guidance", exact: true}).click();
    await assertHintProgress(page, 0, 3, "reload resets the selected task's in-memory hint count");
    assert.equal(await firstHint.isVisible(), false, "reload does not persist disclosed hint bodies");
    assert.deepEqual(catalogRequests, ["GET", "GET"]);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks restores the latest per-task draft and exposes one truthful autosave status", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  const diagnostics = {console: [], page: [], failed: [], responses: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });
  await context.addInitScript(() => {
    const storage = Storage.prototype;
    const originalSetItem = storage.setItem;
    storage.setItem = function(key, value) {
      if (window.__blockDraftWrites && String(key).startsWith("cattasks:task-draft:v2:")) {
        throw new DOMException("quota", "QuotaExceededError");
      }
      return originalSetItem.call(this, key, value);
    };
  });
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the isolated CatTasks page loads");
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));

    const autosave = page.getByRole("status", {name: "Draft autosave status", exact: true});
    await autosave.waitFor({state: "visible"});
    assert.equal(await autosave.count(), 1, "the editor has one persistently named autosave status region");
    assert.equal(await autosave.getAttribute("aria-live"), "polite", "autosave updates are politely announced");
    assert.equal(await autosave.getAttribute("aria-atomic"), "true", "each autosave update is announced as one message");
    assert.notEqual((await autosave.innerText()).trim(), "", "the initial unsaved autosave state is exposed before any edit");

    const durableDraft = "function echo(value) { return `durable:${value}`; }";
    await setActiveDraft(page, catalog.tasks[0].starterCode, durableDraft);
    await page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: "Draft saved automatically"}).waitFor();
    const stored = await page.evaluate(() => Object.entries(localStorage)
      .filter(([key]) => key.startsWith("cattasks:task-draft:"))
      .map(([key, value]) => ({key, value: JSON.parse(value)})));
    assert.deepEqual(stored.map(({key, value}) => ({key, version: value.version, taskId: value.taskId, draft: value.draft})), [{
      key: `cattasks:task-draft:v2:${encodeURIComponent(catalog.tasks[0].id)}`,
      version: 2,
      taskId: catalog.tasks[0].id,
      draft: durableDraft,
    }], "the latest edited task owns one versioned durable draft envelope");

    await autosave.evaluate(node => {
      window.__autosaveNode = node;
      window.__autosaveUpdates = [];
      new MutationObserver(() => {
        window.__autosaveUpdates.push(node.textContent.trim());
      }).observe(node, {childList: true, characterData: true, subtree: true});
    });
    const secondDurableDraft = "function echo(value) { return `latest:${value}`; }";
    await setActiveDraft(page, durableDraft, secondDurableDraft);
    await page.waitForFunction(({key, draft}) => JSON.parse(localStorage.getItem(key)).draft === draft, {
      key: `cattasks:task-draft:v2:${encodeURIComponent(catalog.tasks[0].id)}`,
      draft: secondDurableDraft,
    });
    await autosave.filter({hasText: "Draft saved automatically"}).waitFor();
    assert.equal(await autosave.evaluate(node => node === window.__autosaveNode), true, "a later save retains the same live region");
    assert.equal(await autosave.count(), 1, "a later save retains one autosave announcement surface");
    const updates = await page.evaluate(() => window.__autosaveUpdates);
    assert.ok(updates.every(text => /Saving draft|Draft saved automatically/.test(text)), "a later save announces only a real save transition");
    assert.ok(updates.filter(text => text.includes("Draft saved automatically")).length <= 1, "a later save never announces the same completed transition twice");

    await reloadDraftTab(page);
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(expected => (window.monaco?.editor.getModels() ?? []).some(model => model.getValue() === expected), secondDurableDraft);
    await page.waitForFunction(expected => document.querySelector(".monaco-editor .view-lines")?.textContent?.replace(/\s/g, "") === expected.replace(/\s/g, ""), secondDurableDraft);
    assert.equal((await visibleEditorText(page)).replace(/\s/g, ""), secondDurableDraft.replace(/\s/g, ""), "reload hydrates the latest valid draft before the visible editor becomes authoritative");

    await page.evaluate(() => { window.__blockDraftWrites = true; });
    const liveOnlyDraft = "function echo(value) { return `tab:${value}`; }";
    await setActiveDraft(page, secondDurableDraft, liveOnlyDraft);
    await page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: "Draft kept in this tab"}).waitFor();
    await selectTaskFromCatalogue(page, "Other task");
    await selectTaskFromCatalogue(page, "Unsafe ID task");
    await page.waitForFunction(expected => document.querySelector(".monaco-editor .view-lines")?.textContent?.replace(/\s/g, "") === expected.replace(/\s/g, ""), liveOnlyDraft);
    assert.equal((await visibleEditorText(page)).replace(/\s/g, ""), liveOnlyDraft.replace(/\s/g, ""), "a failed durable write retains the newer live draft through task navigation");
    assert.deepEqual(diagnostics, {console: [], page: [], failed: [], responses: []}, "the isolated autosave scenario has no browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks ignores a malformed initial draft without replacing it before the user edits", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  const draftKey = `cattasks:task-draft:v2:${encodeURIComponent(catalog.tasks[0].id)}`;
  const legacyKey = `cattasks:task-draft:v1:${encodeURIComponent(catalog.tasks[0].id)}`;
  const malformed = "{not valid JSON";
  const savedKey = `cattasks:saved-solution:v1:${encodeURIComponent(catalog.tasks[0].id)}`;
  await context.addInitScript(({origin, draftKey, legacyKey, malformed}) => {
    if (window !== window.top || location.origin !== origin) return;
    localStorage.setItem(draftKey, malformed);
    localStorage.setItem(legacyKey, malformed);
  }, {origin: appOrigin, draftKey, legacyKey, malformed});
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the isolated CatTasks page with a malformed draft loads");
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
    assert.equal(await page.evaluate(key => localStorage.getItem(key), draftKey), malformed, "initial hydration leaves malformed browser data untouched");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyKey), malformed, "initial hydration leaves malformed legacy data untouched");
    assert.equal((await visibleEditorText(page)).replace(/\s/g, ""), catalog.tasks[0].starterCode.replace(/\s/g, ""), "malformed initial data falls back to the selected task starter draft");

    const automaticDraft = "function echo(value) { return `manual-snapshot:${value}`; }";
    await setActiveDraft(page, catalog.tasks[0].starterCode, automaticDraft);
    await page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: "Draft saved automatically"}).waitFor();
    await page.getByRole("button", {name: "Save", exact: true}).click();
    await page.getByRole("status").filter({hasText: "Solution saved."}).waitFor();
    const storage = await page.evaluate(({draftKey, savedKey}) => ({draft: JSON.parse(localStorage.getItem(draftKey)), saved: localStorage.getItem(savedKey)}), {draftKey, savedKey});
    assert.equal(storage.draft.draft, automaticDraft, "autosave keeps its own versioned envelope after the manual snapshot is saved");
    assert.equal(storage.saved, automaticDraft, "manual Save keeps its independent per-task snapshot key");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyKey), malformed, "the explicit edit leaves malformed legacy data untouched");

    const argumentsInput = page.locator("#task-run-arguments");
    await argumentsInput.fill('["manual"]');
    await selectTaskFromCatalogue(page, "Other task");
    await page.waitForFunction(expected => document.querySelector("#task-run-arguments")?.value === expected, '["second"]');
    assert.equal(await page.locator("#task-run-arguments").inputValue(), '["second"]', "switching tasks resets Arguments JSON to the selected fixture");
    await selectTaskFromCatalogue(page, "Unsafe ID task");
    await page.waitForFunction(expected => document.querySelector("#task-run-arguments")?.value === expected, '["first"]');
    assert.equal(await page.locator("#task-run-arguments").inputValue(), '["first"]', "returning to a task restores its current fixture arguments rather than a previous input");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks retains a live draft while reads fail and resumes autosave after storage returns", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  const draftKey = `cattasks:task-draft:v2:${encodeURIComponent(catalog.tasks[0].id)}`;
  await context.addInitScript(() => {
    const storage = Storage.prototype;
    const originalGetItem = storage.getItem;
    storage.getItem = function(key) {
      if (window.__blockDraftReads && String(key).startsWith("cattasks:task-draft:")) {
        throw new DOMException("denied", "SecurityError");
      }
      return originalGetItem.call(this, key);
    };
    window.__blockDraftReads = true;
  });
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the isolated CatTasks page with denied draft reads loads");
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
    await page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: "Draft kept in this tab"}).waitFor();

    const liveDraft = "function echo(value) { return `read-denied:${value}`; }";
    await setActiveDraft(page, catalog.tasks[0].starterCode, liveDraft);
    await page.waitForFunction(expected => document.querySelector(".monaco-editor .view-lines")?.textContent?.replace(/\s/g, "") === expected.replace(/\s/g, ""), liveDraft);
    assert.equal((await visibleEditorText(page)).replace(/\s/g, ""), liveDraft.replace(/\s/g, ""), "a denied storage read does not discard the live editor draft");
    await page.evaluate(() => { window.__blockDraftReads = false; });
    const recoveredDraft = "function echo(value) { return `read-restored:${value}`; }";
    await setActiveDraft(page, liveDraft, recoveredDraft);
    await page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: "Draft saved automatically"}).waitFor();
    const stored = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), draftKey);
    assert.deepEqual({version: stored.version, taskId: stored.taskId, draft: stored.draft}, {version: 2, taskId: catalog.tasks[0].id, draft: recoveredDraft}, "the next user edit resumes durable autosave after browser storage recovers");
  } finally {
    await context.close();
    await browser.close();
  }
});

function draftStatus(page, message) {
  return page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: message});
}

async function openDraftTab(context, page) {
  page ??= await context.newPage();
  const diagnostics = [];
  page.on("pageerror", error => diagnostics.push(error.message));
  page.on("console", message => { if (message.type() === "error") diagnostics.push(message.text()); });
  page.on("requestfailed", request => diagnostics.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
  page.on("response", response => { if (response.status() >= 400) diagnostics.push(`${response.status()} ${response.url()}`); });
  const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
  assert.equal(response?.status(), 200, "each disposable same-origin tab loads the real application");
  await page.getByLabel("User JavaScript code", {exact: true}).waitFor();
  await page.waitForFunction(() => {
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    return Boolean(window.monaco?.editor.getEditors().find(editor => editor.getDomNode()?.contains(input))?.getModel());
  });
  return {page, diagnostics};
}

async function openDraftTabFromOpener(context, opener) {
  const [popup] = await Promise.all([
    opener.waitForEvent("popup", {timeout: 10_000}),
    opener.evaluate(() => {
      sessionStorage.setItem("draft-test:opener-probe", "copied from A");
      window.open("about:blank", "_blank");
    }),
  ]);
  const tab = await openDraftTab(context, popup);
  assert.equal(await popup.evaluate(() => sessionStorage.getItem("draft-test:opener-probe")), "copied from A", "the new tab inherits the opener's session storage");
  return tab;
}

async function draftCodeInView(page) {
  return page.getByLabel("User JavaScript code", {exact: true}).evaluate(input => {
    const editor = window.monaco?.editor.getEditors().find(candidate => candidate.getDomNode()?.contains(input));
    const model = editor?.getModel();
    if (!model) throw new Error("the active user editor has no Monaco model");
    return model.getValue();
  });
}

async function verifyDraftRecoveryControls(page, expected) {
  await draftStatus(page, "Draft conflict: multiple versions are saved.").waitFor();
  const disclosure = page.getByText("Draft versions", {exact: true});
  await disclosure.click();
  const recoveries = page.getByRole("button", {name: /^Use draft [0-9]+$/});
  assert.equal(await recoveries.count(), expected.length, "each retained version has exactly one accessible recovery control");
  const previews = await page.getByRole("region", {name: /^Draft [0-9]+$/}).locator("pre").allTextContents();
  assert.deepEqual(previews.sort(), [...expected].sort(), "both exact drafts remain discoverable after reload");
  let current = await draftCodeInView(page);
  assert.ok(expected.includes(current), "reload selects one of the exact retained versions");
  const startingCode = current;
  for (let index = 0; index < expected.length; index++) {
    const action = recoveries.and(page.locator("button:not([aria-disabled='true'])"));
    assert.equal(await action.count(), 1, "the user can choose the version outside the active editor");
    const next = expected.find(draft => draft !== current);
    await action.click();
    await page.waitForFunction(expectedCode => {
      const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
      const model = window.monaco?.editor.getEditors().find(editor => editor.getDomNode()?.contains(input))?.getModel();
      return model?.getValue() === expectedCode;
    }, next);
    current = await draftCodeInView(page);
    assert.equal(current, next, "the chosen version reaches the visible editor unchanged");
    assert.equal(await recoveries.count(), expected.length, "selecting a version leaves both recovery actions available");
  }
  assert.equal(current, startingCode, "selecting the other copy then returning does not remove a version");
}

async function editAndReadDraftSaveStatus(page, currentCode, newCode) {
  // Wait for a new announcement so the hydrated draft's saved status cannot satisfy this edit.
  await page.getByRole("status", {name: "Draft autosave status", exact: true}).evaluate(status => {
    window.__draftSaveAnnouncement = null;
    const observer = new MutationObserver(() => {
      const message = status.textContent.trim();
      if (message === "Draft saved automatically" || message === "Draft conflict: multiple versions are saved.") {
        window.__draftSaveAnnouncement = message;
        observer.disconnect();
      }
    });
    observer.observe(status, {childList: true, characterData: true, subtree: true});
  });
  await setActiveDraft(page, currentCode, newCode);
  const announcement = await page.waitForFunction(() => window.__draftSaveAnnouncement, undefined, {timeout: 10_000});
  return announcement.jsonValue();
}

test("CatTasks protects workspace status when another tab saves the untouched starter text", {timeout: 60_000}, async t => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const task = catalog.tasks[0];
  const draftKey = `cattasks:task-draft:v2:${encodeURIComponent(task.id)}`;
  const distinct = "// a different draft in the other tab\n" + task.starterCode;
  let live;
  let writer;
  try {
    await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
    live = await openDraftTab(context);
    writer = await openDraftTab(context);
    const autosave = live.page.getByRole("status", {name: "Draft autosave status", exact: true});
    const keep = live.page.getByRole("button", {name: "Keep this draft", exact: true});
    await draftStatus(live.page, "No saved draft yet").waitFor();
    assert.equal(await draftCodeInView(live.page), task.starterCode, "the live tab opens on the untouched starter");

    await setActiveDraft(writer.page, task.starterCode, distinct);
    await draftStatus(writer.page, "Draft saved automatically").waitFor();
    await draftStatus(live.page, "Current code is not saved. Another draft is available.").waitFor();
    await keep.waitFor();
    assert.equal(await draftCodeInView(live.page), task.starterCode, "a different foreign save leaves the untouched starter in the live editor");

    await setActiveDraft(writer.page, distinct, task.starterCode);
    await writer.page.waitForFunction(({key, code}) => JSON.parse(localStorage.getItem(key))?.draft === code,
      {key: draftKey, code: task.starterCode}, {timeout: 10_000});
    await draftStatus(live.page, "Draft saved automatically").waitFor({timeout: 10_000}).catch(async error => {
      const actual = await autosave.innerText({timeout: 1_000}).catch(() => "unavailable");
      t.diagnostic(`Live status after the other tab durably saved the matching starter: ${actual}`);
      throw error;
    });
    assert.equal(await draftCodeInView(live.page), task.starterCode, "the matching foreign save leaves the exact starter in the live editor");
    assert.equal(await keep.count(), 0, "matching saved text has no Keep this draft action");
    assert.deepEqual([...live.diagnostics, ...writer.diagnostics], []);
  } finally {
    writeBrowserDiagnostics("workspace-matching-foreign-starter", {live: live?.diagnostics, writer: writer?.diagnostics});
    await context.close();
    await browser.close();
  }
});

async function reloadObservingDraftWarning(page) {
  const controller = new AbortController();
  let observeDialog;
  const dialogOpened = new Promise(resolve => { observeDialog = resolve; });
  page.once("dialog", observeDialog);
  try {
    const outcome = await Promise.race([
      dialogOpened.then(dialog => ({dialog})),
      page.reload({waitUntil: "domcontentloaded", timeout: 10_000, signal: controller.signal})
        .then(response => ({http: response?.status() ?? null})),
    ]);
    if (outcome.dialog) {
      const type = outcome.dialog.type();
      await outcome.dialog.dismiss();
      return {dialog: type};
    }
    return outcome;
  } finally {
    page.off("dialog", observeDialog);
    // A dismissed beforeunload has no navigation for Playwright to finish waiting on.
    controller.abort();
  }
}

test("CatTasks protects workspace edits from reload while a draft write is pending on another task", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const [task, otherTask] = catalog.tasks;
  const draftKey = `cattasks:task-draft:v2:${encodeURIComponent(task.id)}`;
  const otherDraftKey = `cattasks:task-draft:v2:${encodeURIComponent(otherTask.id)}`;
  const durable = task.starterCode + "\n// previously saved";
  const pending = durable + "-a-b-c";
  const evidence = {catalogRequests: []};
  let tab;
  try {
    const catalogUrl = new URL("/task-catalog.v1.json", baseUrl).href;
    await context.route(catalogUrl, route => {
      evidence.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
      return route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
    });
    const holderUrl = new URL("/__test_draft_lock_holder", baseUrl).href;
    await context.route(holderUrl, route => route.fulfill({contentType: "text/html", body: "<!doctype html><title>Draft lock holder</title>"}));
    const holder = await context.newPage();
    assert.equal((await holder.goto(holderUrl))?.status(), 200, "the inert same-origin lock holder loads");
    tab = await openDraftTab(context);
    const {page} = tab;
    await waitForDraftWorker(page);
    await setActiveDraft(page, task.starterCode, durable);
    await draftStatus(page, "Draft saved automatically").waitFor();
    const previousRecord = await page.evaluate(key => localStorage.getItem(key), draftKey);
    assert.equal(JSON.parse(previousRecord)?.draft, durable, "the first edit is durable before the lock is held");

    const acquired = await holder.evaluate(key => new Promise((resolve, reject) => {
      navigator.locks.request(key, {ifAvailable: true}, lock => {
        resolve(Boolean(lock));
        // The browser releases this lock when the disposable holder page closes.
        if (lock) return new Promise(() => {});
      }).catch(reject);
    }), draftKey);
    assert.equal(acquired, true, "the holder acquires the real lock used for this task's storage write");
    const input = page.getByLabel("User JavaScript code", {exact: true});
    await input.focus();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText("-a");
    await draftStatus(page, "Saving draft…").waitFor();
    await page.waitForFunction(async key => {
      const {held, pending} = await navigator.locks.query();
      return held.some(lock => lock.name === key) && pending.some(lock => lock.name === key);
    }, draftKey, {timeout: 10_000});
    assert.equal(await draftCodeInView(page), durable + "-a", "the first input reaches Monaco and the real save queue before the lock is released");

    // Two more input events and Next run without a save or catalogue round trip between them.
    await page.keyboard.insertText("-b");
    await page.keyboard.insertText("-c");
    await page.getByRole("button", {name: "Select next task", exact: true}).click();
    await page.getByRole("heading", {name: otherTask.title, exact: true}).waitFor();
    await draftStatus(page, "No saved draft yet").waitFor();
    assert.equal(await draftCodeInView(page), otherTask.starterCode, "rapid input stays owned by the task now out of view");
    assert.equal(await page.evaluate(() => navigator.userActivation.hasBeenActive), true, "the real task selection supplies the browser activation needed to show a departure warning");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), draftKey), previousRecord, "the pending edit has not reached durable storage at the reload attempt");
    const originalDocument = await page.evaluate(() => performance.timeOrigin);

    evidence.pendingReload = await reloadObservingDraftWarning(page);
    assert.deepEqual(evidence.pendingReload, {dialog: "beforeunload"}, "a user reload warns before an outstanding edit on another task can be lost");
    assert.equal(await page.evaluate(() => performance.timeOrigin), originalDocument, "dismissing the warning keeps the same document");
    await selectTaskFromCatalogue(page, task.title);
    await draftStatus(page, "Saving draft…").waitFor();
    assert.equal(await draftCodeInView(page), pending, "after cancelling reload, the original task still contains the exact pending text");

    await holder.close();
    await draftStatus(page, "Draft saved automatically").waitFor();
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key))?.draft, draftKey), pending, "releasing the lock persists the exact retained edit");
    assert.equal(await page.evaluate(key => localStorage.getItem(key), otherDraftKey), null, "the next task never receives a stored draft from the originating queue");
    evidence.savedReload = await reloadObservingDraftWarning(page);
    assert.deepEqual(evidence.savedReload, {http: 200}, "a durable edit allows a normal reload without a stale beforeunload warning");
    assert.notEqual(await page.evaluate(() => performance.timeOrigin), originalDocument, "the normal reload creates a fresh document");
    await waitForDraftWorker(page);
    await draftStatus(page, "Draft saved automatically").waitFor();
    assert.equal(await draftCodeInView(page), pending, "the reloaded editor restores the exact latest durable text");
    assert.deepEqual(evidence.catalogRequests, [`GET ${catalogUrl}`, `GET ${catalogUrl}`], "only the original document and successful reload fetch the exact catalogue route");
    assert.deepEqual(tab.diagnostics, []);
  } finally {
    writeBrowserDiagnostics("workspace-pending-reload", {...evidence, browser: tab?.diagnostics});
    await context.close();
    await browser.close();
  }
});

for (const [scenario, dropDraftNotice] of [["without a storage notification", true], ["with copied session storage", false]]) {
  test(`CatTasks late-joining tab preserves both draft versions ${scenario}`, {timeout: 75_000}, async () => {
    const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
    const context = await browser.newContext({reducedMotion: "reduce"});
    const task = catalog.tasks[0];
    const initial = "// one-tab draft\n" + task.starterCode;
    const draftA = "// original tab's draft\n" + task.starterCode;
    const draftB = "// late-joining tab's draft\n" + task.starterCode;
    try {
      await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
      if (dropDraftNotice) {
        await context.addInitScript(() => {
          window.__suppressedDraftNotices = 0;
          window.addEventListener("storage", event => {
            if (event.storageArea !== localStorage) return;
            if (event.key?.startsWith("cattasks:task-draft:")) window.__suppressedDraftNotices++;
            event.stopImmediatePropagation();
          }, true);
        });
      }

      const tabA = await openDraftTab(context);
      await setActiveDraft(tabA.page, task.starterCode, initial);
      await draftStatus(tabA.page, "Draft saved automatically").waitFor();
      await reloadDraftTab(tabA.page);
      await draftStatus(tabA.page, "Draft saved automatically").waitFor();
      assert.equal(await draftCodeInView(tabA.page), initial, "the original tab restores its exact single saved draft");
      assert.equal(await editAndReadDraftSaveStatus(tabA.page, initial, draftA), "Draft saved automatically", "editing after a single-tab reload does not create a conflict");
      assert.equal(await tabA.page.getByText("Draft versions", {exact: true}).count(), 0, "one editing tab has no competing version to recover");

      const tabB = dropDraftNotice ? await openDraftTab(context) : await openDraftTabFromOpener(context, tabA.page);
      assert.equal(await draftCodeInView(tabB.page), draftA, "the late-joining tab first restores the original tab's exact code");
      await draftStatus(tabB.page, "Draft saved automatically").waitFor();
      const noticeCount = dropDraftNotice ? await tabA.page.evaluate(() => window.__suppressedDraftNotices) : 0;
      const announcement = await editAndReadDraftSaveStatus(tabB.page, draftA, draftB);
      if (dropDraftNotice) {
        await tabA.page.waitForFunction(count => window.__suppressedDraftNotices > count, noticeCount, {timeout: 10_000});
      }
      assert.equal(await draftCodeInView(tabA.page), draftA, "the second save leaves the original tab's active editor intact");
      assert.equal(await draftCodeInView(tabB.page), draftB, "the late joiner's exact edited code remains in its editor");

      await reloadDraftTab(tabA.page);
      await verifyDraftRecoveryControls(tabA.page, [draftA, draftB]);
      assert.equal(announcement, "Draft conflict: multiple versions are saved.", "the late-joining tab reports the conflict before any recovery action");
      assert.deepEqual([...tabA.diagnostics, ...tabB.diagnostics], []);
    } finally {
      await context.close();
      await browser.close();
    }
  });
}

for (const [scenario, {joinsBeforeReload, denyInitialSessionWrites, denyReloadSessionReads, useOpener}] of [
  ["B joins before reload", {joinsBeforeReload: true}],
  ["B joins after reload", {}],
  ["B joins after reload with A's initial session storage writes denied", {denyInitialSessionWrites: true}],
  ["B joins after reload with A's reload session storage reads denied", {denyReloadSessionReads: true}],
  ["B inherits A's session storage with A's reload session storage reads denied", {denyReloadSessionReads: true, useOpener: true}],
]) {
  test(`CatTasks keeps both drafts when a remote edit arrives after reload before task reselection (${scenario})`, {timeout: 75_000}, async () => {
    const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
    const context = await browser.newContext({reducedMotion: "reduce"});
    const [defaultTask, secondTask] = catalog.tasks;
    const draftA = "// Persisted from A\n" + secondTask.starterCode;
    const draftB = "// Later edit from B\n" + secondTask.starterCode;
    try {
      await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
      const pageA = await context.newPage();
      if (denyInitialSessionWrites) {
        await pageA.addInitScript(() => {
          if (window !== window.top || performance.getEntriesByType("navigation")[0]?.type === "reload") return;
          const setItem = Storage.prototype.setItem;
          window.__deniedSessionWrites = 0;
          Storage.prototype.setItem = function (key, value) {
            if (this === sessionStorage) {
              window.__deniedSessionWrites++;
              throw new DOMException("test session storage quota", "QuotaExceededError");
            }
            return setItem.call(this, key, value);
          };
        });
      }
      if (denyReloadSessionReads) {
        await pageA.addInitScript(() => {
          if (window !== window.top || performance.getEntriesByType("navigation")[0]?.type !== "reload") return;
          const getItem = Storage.prototype.getItem;
          window.__deniedSessionReads = 0;
          Storage.prototype.getItem = function (key) {
            if (this === sessionStorage) {
              window.__deniedSessionReads++;
              throw new DOMException("test session storage read denied", "SecurityError");
            }
            return getItem.call(this, key);
          };
        });
      }
      const tabA = await openDraftTab(context, pageA);
      if (denyInitialSessionWrites) {
        assert.ok(await pageA.evaluate(() => window.__deniedSessionWrites > 0), "A reaches the session storage fault during startup");
      }
      const defaultHeading = tabA.page.getByRole("heading", {level: 1, name: defaultTask.title, exact: true});
      const reloadToDefault = async () => {
        await reloadDraftTab(tabA.page);
        await defaultHeading.waitFor({state: "visible"});
        await tabA.page.getByLabel("User JavaScript code", {exact: true}).waitFor({state: "visible"});
      };

      await selectTaskFromCatalogue(tabA.page, secondTask.title);
      assert.equal(await editAndReadDraftSaveStatus(tabA.page, secondTask.starterCode, draftA), "Draft saved automatically", "A saves its exact task 02 edit before B opens");
      if (!joinsBeforeReload) await reloadToDefault();
      if (denyReloadSessionReads) {
        assert.ok(await pageA.evaluate(() => window.__deniedSessionReads > 0), "A reaches the session storage read fault on the default task reload");
      }
      if (denyInitialSessionWrites) {
        const recovered = await pageA.evaluate(() => {
          const probe = "draft-test:session-recovery";
          sessionStorage.setItem(probe, "available");
          return sessionStorage.getItem(probe);
        });
        assert.equal(recovered, "available", "A can write to session storage again after reload");
      }

      const tabB = useOpener ? await openDraftTabFromOpener(context, pageA) : await openDraftTab(context);
      await selectTaskFromCatalogue(tabB.page, secondTask.title);
      await draftStatus(tabB.page, "Draft saved automatically").waitFor();
      assert.equal(await draftCodeInView(tabB.page), draftA, "B restores A's exact task 02 draft before editing");
      if (joinsBeforeReload) await reloadToDefault();

      await editAndReadDraftSaveStatus(tabB.page, draftA, draftB);
      assert.equal(await draftCodeInView(tabB.page), draftB, "B completes its edit while A is on the default task");
      assert.equal(await defaultHeading.isVisible(), true, "A still shows the default task after B's save");
      await selectTaskFromCatalogue(tabA.page, secondTask.title);
      await verifyDraftRecoveryControls(tabA.page, [draftA, draftB]);
      assert.deepEqual([...tabA.diagnostics, ...tabB.diagnostics], []);
    } finally {
      await context.close();
      await browser.close();
    }
  });
}

test("CatTasks retains one draft across reloads while another tab edits a different task", {timeout: 75_000}, async t => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const [defaultTask, secondTask] = catalog.tasks;
  const unrelatedDraft = "// A's task 02 draft\n" + secondTask.starterCode;
  const revisions = ["first", "second", "third"].map(edit => "// B's " + edit + " edit\n" + defaultTask.starterCode);
  const saved = "Draft saved automatically";
  let tabA;
  let tabB;
  try {
    await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
    tabA = await openDraftTab(context);
    await selectTaskFromCatalogue(tabA.page, secondTask.title);
    assert.equal(await editAndReadDraftSaveStatus(tabA.page, secondTask.starterCode, unrelatedDraft), saved, "A saves task 02 before B opens");

    tabB = await openDraftTab(context);
    const draftVersions = tabB.page.getByText("Draft versions", {exact: true});
    let previous = defaultTask.starterCode;
    for (const [index, draft] of revisions.entries()) {
      const step = "B's task 01 edit " + (index + 1);
      assert.equal(await editAndReadDraftSaveStatus(tabB.page, previous, draft), saved, step + " announces a new save without a conflict");
      assert.equal(await draftCodeInView(tabB.page), draft, step + " stays in the active editor");
      assert.equal(await draftVersions.count(), 0, step + " adds no recoverable historical version");

      await reloadDraftTab(tabB.page);
      await draftStatus(tabB.page, saved).waitFor({state: "visible", timeout: 10_000});
      assert.equal(await draftCodeInView(tabB.page), draft, step + " is the exact draft restored after reloading B");
      assert.equal(await draftVersions.count(), 0, step + " still has a single draft after reload");
      previous = draft;
    }

    assert.equal(await tabA.page.getByRole("heading", {level: 1, name: secondTask.title, exact: true}).isVisible(), true, "A remains open on task 02");
    assert.equal(await draftCodeInView(tabA.page), unrelatedDraft, "B's reloads and edits preserve A's active draft");
    await selectTaskFromCatalogue(tabB.page, secondTask.title);
    await draftStatus(tabB.page, saved).waitFor({state: "visible", timeout: 10_000});
    assert.equal(await draftCodeInView(tabB.page), unrelatedDraft, "B can also restore A's exact durable task 02 draft");
    await waitForDraftWorker(tabB.page);
    assert.deepEqual(tabA.diagnostics, [], "tab A browser diagnostics");
    assert.deepEqual(tabB.diagnostics, [], "tab B browser diagnostics");
  } finally {
    if (tabA?.diagnostics.length) t.diagnostic("Tab A browser diagnostics: " + JSON.stringify(tabA.diagnostics));
    if (tabB?.diagnostics.length) t.diagnostic("Tab B browser diagnostics: " + JSON.stringify(tabB.diagnostics));
    await context.close();
    await browser.close();
  }
});

test("CatTasks saves a single draft in a fresh solo tab after the original tab closes", {timeout: 75_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const task = catalog.tasks[1];
  const firstDraft = "// Saved before closing\n" + task.starterCode;
  const nextDraft = "// Edited in a fresh solo tab\n" + task.starterCode;
  try {
    await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
    const original = await openDraftTab(context);
    await selectTaskFromCatalogue(original.page, task.title);
    assert.equal(await editAndReadDraftSaveStatus(original.page, task.starterCode, firstDraft), "Draft saved automatically");
    await waitForDraftWorker(original.page);
    await original.page.close();

    const reopened = await openDraftTab(context);
    await selectTaskFromCatalogue(reopened.page, task.title);
    await draftStatus(reopened.page, "Draft saved automatically").waitFor();
    assert.equal(await draftCodeInView(reopened.page), firstDraft, "the fresh solo tab restores the original exact draft");
    assert.equal(await editAndReadDraftSaveStatus(reopened.page, firstDraft, nextDraft), "Draft saved automatically", "a fresh solo edit saves without creating a competing version");
    assert.equal(await draftCodeInView(reopened.page), nextDraft, "the fresh solo editor keeps the exact edited code");
    assert.equal(await reopened.page.getByText("Draft versions", {exact: true}).count(), 0, "the solo edit has no competing draft to recover");
    assert.deepEqual([...original.diagnostics, ...reopened.diagnostics], []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks preserves both tabs' latest drafts from legacy code and keeps manual Save independent", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const task = catalog.tasks[0];
  const legacy = "// existing legacy code\n" + task.starterCode;
  const firstA = "// A first draft\n" + task.starterCode;
  const latestA = "// A newer draft\n" + task.starterCode;
  const onlyB = "// B separate draft\n" + task.starterCode;
  await context.addInitScript(({origin, id, draft}) => {
    if (window !== window.top || location.origin !== origin) return;
    const key = `cattasks:task-draft:v1:${encodeURIComponent(id)}`;
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, JSON.stringify({version: 1, taskId: id, draft, updatedAt: 1}));
    }
  }, {origin: appOrigin, id: task.id, draft: legacy});
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
  try {
    const tabA = await openDraftTab(context);
    const tabB = await openDraftTab(context);
    assert.equal(await draftCodeInView(tabA.page), legacy, "tab A hydrates the exact unmodified legacy envelope");
    assert.equal(await draftCodeInView(tabB.page), legacy, "tab B hydrates the same legacy code");

    await setActiveDraft(tabA.page, legacy, firstA);
    await draftStatus(tabA.page, "Draft saved automatically").waitFor();
    await tabA.page.getByRole("button", {name: "Save", exact: true}).click();
    await tabA.page.getByRole("status").filter({hasText: "Solution saved."}).waitFor();
    assert.equal(await draftCodeInView(tabB.page), legacy, "another tab's write cannot replace the current editor contents");
    await setActiveDraft(tabB.page, legacy, onlyB);
    await draftStatus(tabB.page, "Draft conflict: multiple versions are saved.").waitFor();
    await draftStatus(tabA.page, "Draft conflict: multiple versions are saved.").waitFor();
    assert.equal(await draftCodeInView(tabA.page), firstA, "the conflict is visible before either tab closes");
    assert.equal(await draftCodeInView(tabB.page), onlyB, "conflict detection preserves the live editor in B");

    await setActiveDraft(tabA.page, firstA, latestA);
    await draftStatus(tabA.page, "Draft conflict: multiple versions are saved.").waitFor();
    await tabA.page.getByText("Draft versions", {exact: true}).click();
    const published = tabA.page.getByRole("region", {name: /^Draft [0-9]+$/}).locator("pre").filter({hasText: "// A newer draft"});
    await published.waitFor({state: "visible"});
    assert.equal(await published.textContent(), latestA, "the exact newest A edit reaches conflict recovery before B reloads");
    await reloadDraftTab(tabB.page);
    await verifyDraftRecoveryControls(tabB.page, [latestA, onlyB]);
    await tabB.page.getByRole("button", {name: /^My solution/}).click();
    await tabB.page.getByRole("heading", {name: "Saved solution", exact: true}).waitFor();
    const snapshot = tabB.page.locator("pre").filter({hasText: "// A first draft"});
    await snapshot.waitFor({state: "visible", timeout: 10_000});
    assert.equal(await snapshot.count(), 1, "the manual snapshot remains available after concurrent autosaves and recovery");
    assert.equal(await snapshot.textContent(), firstA);
    assert.deepEqual([...tabA.diagnostics, ...tabB.diagnostics], []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks protects drafts from a legacy writer after two current tabs save", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const task = catalog.tasks[0];
  const draftA = "// current A draft\n" + task.starterCode;
  const draftB = "// current B draft\n" + task.starterCode;
  const legacyDraft = "// legacy writer late draft\n" + task.starterCode;
  const expected = [draftA, draftB, legacyDraft];
  const conflict = "Draft conflict: multiple versions are saved.";

  try {
    await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
    const legacyPage = await context.newPage();
    const legacyUrl = new URL("/__draft-contract-legacy-writer", baseUrl).href;
    await legacyPage.route(legacyUrl, route => route.fulfill({contentType: "text/html", body: "<!doctype html><title>Legacy draft writer</title>"}));
    assert.equal((await legacyPage.goto(legacyUrl))?.status(), 200, "the independent legacy writer opens on the application origin");
    const tabA = await openDraftTab(context);
    const tabB = await openDraftTab(context);
    assert.equal(await draftCodeInView(tabA.page), task.starterCode);
    assert.equal(await draftCodeInView(tabB.page), task.starterCode);

    assert.equal(await editAndReadDraftSaveStatus(tabA.page, task.starterCode, draftA), "Draft saved automatically");
    assert.equal(await editAndReadDraftSaveStatus(tabB.page, task.starterCode, draftB), conflict);
    await draftStatus(tabA.page, conflict).waitFor();
    const disclosureB = tabB.page.getByText("Draft versions", {exact: true});
    const previewsB = tabB.page.getByRole("region", {name: /^Draft [0-9]+$/}).locator("pre");
    await disclosureB.click();
    assert.deepEqual((await previewsB.allTextContents()).sort(), [draftA, draftB].sort(), "both current edits are recoverable before the older tab saves");
    await disclosureB.click();

    // The released writer replaces one v1 record unconditionally, with no lock or version check.
    const written = await legacyPage.evaluate(({taskId, draft}) => {
      const key = `cattasks:task-draft:v1:${encodeURIComponent(taskId)}`;
      const raw = JSON.stringify({version: 1, taskId, draft, updatedAt: Date.now()});
      localStorage.setItem(key, raw);
      return {key, raw};
    }, {taskId: task.id, draft: legacyDraft});
    assert.equal(await tabA.page.evaluate(key => localStorage.getItem(key), written.key), written.raw, "the old tab's exact unconditional write reaches shared storage");

    for (const [page, ownDraft] of [[tabA.page, draftA], [tabB.page, draftB]]) {
      await page.getByText("Draft versions", {exact: true}).click();
      const previews = page.getByRole("region", {name: /^Draft [0-9]+$/}).locator("pre");
      await previews.filter({hasText: "// legacy writer late draft"}).waitFor({timeout: 10_000});
      assert.deepEqual((await previews.allTextContents()).sort(), [...expected].sort(), "the live conflict includes all three exact drafts after the old writer saves");
      assert.equal(await draftCodeInView(page), ownDraft, "the old writer leaves the tab's live code intact");
    }

    await reloadDraftTab(tabB.page);
    await draftStatus(tabB.page, conflict).waitFor();
    await tabB.page.getByText("Draft versions", {exact: true}).click();
    const regions = tabB.page.getByRole("region", {name: /^Draft [0-9]+$/});
    assert.deepEqual((await regions.locator("pre").allTextContents()).sort(), [...expected].sort(), "reload exposes all three exact versions");
    assert.equal(await tabB.page.getByRole("button", {name: /^Use draft [0-9]+$/}).count(), expected.length);
    assert.ok(expected.includes(await draftCodeInView(tabB.page)), "reload selects one of the retained versions");
    for (const draft of expected) {
      const region = regions.filter({hasText: draft.split("\n")[0]});
      assert.equal(await region.count(), 1, "each retained text has its own recovery region");
      if (await draftCodeInView(tabB.page) !== draft) {
        await region.getByRole("button", {name: /^Use draft [0-9]+$/}).click();
        await tabB.page.waitForFunction(code => {
          const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
          return window.monaco?.editor.getEditors().find(editor => editor.getDomNode()?.contains(input))?.getModel()?.getValue() === code;
        }, draft);
      }
      assert.equal(await draftCodeInView(tabB.page), draft, "recovery restores the exact selected version after reload");
    }
    assert.deepEqual([...tabA.diagnostics, ...tabB.diagnostics], []);
  } finally {
    await context.close();
    await browser.close();
  }
});

async function installSelectedDraftWriteFault(context, taskId) {
  await context.addInitScript(id => {
    const original = Storage.prototype.setItem;
    const draftKey = `cattasks:task-draft:v2:${encodeURIComponent(id)}`;
    Storage.prototype.setItem = function (key, value) {
      const isSelectedDraft = this === localStorage && key === draftKey;
      if (isSelectedDraft && window.__denySelectedDraftWrite) {
        window.__deniedSelectedDraftWrites = (window.__deniedSelectedDraftWrites ?? 0) + 1;
        throw new DOMException("test draft quota", "QuotaExceededError");
      }
      const result = original.call(this, key, value);
      if (isSelectedDraft) window.__completedSelectedDraftWrites = (window.__completedSelectedDraftWrites ?? 0) + 1;
      return result;
    };
  }, taskId);
}

test("CatTasks retries the same unsaved tab draft beside an intervening foreign save", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const task = catalog.tasks[0];
  const pending = "// failed local draft\n" + task.starterCode;
  const foreign = "// foreign durable draft\n" + task.starterCode;
  await installSelectedDraftWriteFault(context, task.id);
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
  try {
    const tabA = await openDraftTab(context);
    const tabB = await openDraftTab(context);
    await tabA.page.evaluate(() => { window.__denySelectedDraftWrite = true; });
    await setActiveDraft(tabA.page, task.starterCode, pending);
    await draftStatus(tabA.page, "Draft kept in this tab.").waitFor();
    assert.ok(await tabA.page.evaluate(() => window.__deniedSelectedDraftWrites > 0), "the exact draft write reached the storage fault");
    assert.equal(await draftCodeInView(tabA.page), pending, "the failed write leaves exact live code in the editor");

    await setActiveDraft(tabB.page, task.starterCode, foreign);
    await draftStatus(tabB.page, "Draft saved automatically").waitFor();
    assert.equal(await draftCodeInView(tabA.page), pending, "a foreign save does not overwrite the volatile local editor");
    await draftStatus(tabA.page, "Draft kept in this tab.").waitFor();

    await tabA.page.evaluate(() => { window.__denySelectedDraftWrite = false; });
    await tabA.page.getByRole("button", {name: "Retry draft autosave", exact: true}).click();
    await draftStatus(tabA.page, "Draft conflict: multiple versions are saved.").waitFor();
    assert.equal(await draftCodeInView(tabA.page), pending, "retry saves the existing code without another edit");
    await reloadDraftTab(tabB.page);
    await verifyDraftRecoveryControls(tabB.page, [pending, foreign]);
    assert.deepEqual([...tabA.diagnostics, ...tabB.diagnostics], []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks keeps a newer foreign save when its text returns to the original draft", {timeout: 75_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const task = catalog.tasks[0];
  const original = "// shared saved draft\n" + task.starterCode + "\n";
  const pending = "// unsaved edit from A\n" + original;
  const foreign = "// intervening edit from B\n" + original;
  try {
    await installSelectedDraftWriteFault(context, task.id);
    await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
    const tabB = await openDraftTab(context);
    await setActiveDraft(tabB.page, task.starterCode, original);
    await draftStatus(tabB.page, "Draft saved automatically").waitFor();
    await reloadDraftTab(tabB.page);
    const tabA = await openDraftTab(context);
    await tabB.page.waitForFunction(() => Boolean(window.monaco?.editor.getEditors()[0]?.getModel()));
    assert.equal(await draftCodeInView(tabB.page), original, "B reopened the exact durable baseline");
    assert.equal(await draftCodeInView(tabA.page), original, "A opened on that same saved text");

    await tabA.page.evaluate(() => { window.__denySelectedDraftWrite = true; });
    await setActiveDraft(tabA.page, original, pending);
    await draftStatus(tabA.page, "Draft kept in this tab.").waitFor();
    assert.ok(await tabA.page.evaluate(() => window.__deniedSelectedDraftWrites > 0), "A's edit reached the storage fault");

    for (const [before, after] of [[original, foreign], [foreign, original]]) {
      const writes = await tabB.page.evaluate(() => window.__completedSelectedDraftWrites ?? 0);
      await setActiveDraft(tabB.page, before, after);
      await tabB.page.waitForFunction(previous => window.__completedSelectedDraftWrites > previous, writes);
      await draftStatus(tabB.page, "Draft saved automatically").waitFor();
      assert.equal(await draftCodeInView(tabB.page), after, "B completes each edit and its corresponding durable write");
    }
    await draftStatus(tabA.page, "Draft kept in this tab.").waitFor();
    assert.equal(await draftCodeInView(tabA.page), pending, "both foreign saves leave A's exact pending edit available");
    await tabA.page.evaluate(() => { window.__denySelectedDraftWrite = false; });
    await tabA.page.getByRole("button", {name: "Retry draft autosave", exact: true}).click();
    await draftStatus(tabA.page, "Draft conflict: multiple versions are saved.").waitFor({timeout: 10_000});
    assert.equal(await draftCodeInView(tabA.page), pending, "A retries the pending edit without changing the editor");

    for (const {page} of [tabA, tabB]) {
      await reloadDraftTab(page);
      await verifyDraftRecoveryControls(page, [pending, original]);
    }
    assert.deepEqual([...tabA.diagnostics, ...tabB.diagnostics], []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks recovery controls retain exactly the latest draft from each tab after a recovery round trip", {timeout: 60_000}, async t => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const task = catalog.tasks[0];
  const firstA = "// recovery A1\n" + task.starterCode;
  const latestA = "// recovery A2\n" + task.starterCode;
  const onlyB = "// recovery B1\n" + task.starterCode;
  let tabA;
  let tabB;
  try {
    await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
    tabA = await openDraftTab(context);
    tabB = await openDraftTab(context);

    await setActiveDraft(tabA.page, task.starterCode, firstA);
    await draftStatus(tabA.page, "Draft saved automatically").waitFor();
    assert.equal(await draftCodeInView(tabB.page), task.starterCode, "A's first save leaves B's editor untouched");
    await setActiveDraft(tabB.page, task.starterCode, onlyB);
    await draftStatus(tabB.page, "Draft conflict: multiple versions are saved.").waitFor();
    assert.equal(await draftCodeInView(tabA.page), firstA, "A starts recovery on its own exact draft");
    await verifyDraftRecoveryControls(tabA.page, [firstA, onlyB]);
    assert.equal(await draftCodeInView(tabA.page), firstA, "A uses B1 and then returns to A1");

    await setActiveDraft(tabA.page, firstA, latestA);
    const latestPreview = tabA.page.getByRole("region", {name: /^Draft [0-9]+$/})
      .locator("pre").filter({hasText: "// recovery A2"});
    await latestPreview.waitFor();
    assert.equal(await latestPreview.textContent(), latestA, "A2 reaches the saved recovery choices before B reloads");
    assert.equal(await draftCodeInView(tabB.page), onlyB, "A's recovery and edit preserve B's live code");

    await reloadDraftTab(tabB.page);
    await verifyDraftRecoveryControls(tabB.page, [latestA, onlyB]);
    await waitForDraftWorker(tabB.page);
    assert.deepEqual(tabA.diagnostics, [], "tab A browser diagnostics");
    assert.deepEqual(tabB.diagnostics, [], "tab B browser diagnostics");
  } finally {
    if (tabA?.diagnostics.length) t.diagnostic("Tab A browser diagnostics: " + JSON.stringify(tabA.diagnostics));
    if (tabB?.diagnostics.length) t.diagnostic("Tab B browser diagnostics: " + JSON.stringify(tabB.diagnostics));
    await context.close();
    await browser.close();
  }
});

test("CatTasks recovery controls retain keyboard focus after using the sole alternate draft", {timeout: 60_000}, async t => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({reducedMotion: "reduce"});
  const task = catalog.tasks[0];
  const onlyB = "// sole alternate from B\n" + task.starterCode;
  let tabA;
  let tabB;
  try {
    await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
    tabA = await openDraftTab(context);
    tabB = await openDraftTab(context);
    await setActiveDraft(tabB.page, task.starterCode, onlyB);
    await draftStatus(tabB.page, "Draft saved automatically").waitFor();
    await waitForDraftWorker(tabB.page);

    const page = tabA.page;
    await page.bringToFront();
    await waitForDraftWorker(page);
    assert.equal(await draftCodeInView(page), task.starterCode, "A is untouched while B saves its draft");
    const disclosure = page.getByText("Draft versions", {exact: true});
    await disclosure.click();
    const recoveries = page.getByRole("button", {name: /^Use draft [0-9]+$/});
    assert.equal(await recoveries.count(), 1, "there is one available recovery action before activation");
    const preview = page.getByRole("region", {name: "Draft 1", exact: true}).locator("pre");
    assert.equal(await preview.textContent(), onlyB, "the one recovery action previews B's exact draft");

    const useDraft = page.getByRole("button", {name: "Use draft 1", exact: true});
    await useDraft.focus();
    assert.equal(await useDraft.evaluate(button => document.activeElement === button), true, "Use draft 1 receives focus before Enter");
    await page.keyboard.press("Enter");
    await disclosure.waitFor({state: "detached"});
    await useDraft.waitFor({state: "detached"});
    const saved = draftStatus(page, "Draft saved automatically");
    await saved.waitFor();
    assert.equal(await draftCodeInView(page), onlyB, "keyboard activation restores B's exact code");

    const focus = await saved.evaluate(status => {
      const active = document.activeElement;
      const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
      return {
        retained: active !== null && (active === status || active === input),
        target: active?.tagName,
      };
    });
    assert.equal(focus.retained, true, `focus reaches the retained autosave status or editor after recovery (active element: ${focus.target})`);
    assert.deepEqual(tabA.diagnostics, [], "tab A browser diagnostics");
    assert.deepEqual(tabB.diagnostics, [], "tab B browser diagnostics");
  } finally {
    if (tabA?.diagnostics.length) t.diagnostic("Tab A browser diagnostics: " + JSON.stringify(tabA.diagnostics));
    if (tabB?.diagnostics.length) t.diagnostic("Tab B browser diagnostics: " + JSON.stringify(tabB.diagnostics));
    await context.close();
    await browser.close();
  }
});

test("CatTasks fits the full three-tab draft warning and recovery controls at 320px", {timeout: 75_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const task = catalog.tasks[0];
  const drafts = ["// distinct save from B\n" + task.starterCode, "// distinct save from C\n" + task.starterCode];
  const warning = "Current code is not saved. Multiple draft versions are available.";
  try {
    for (const theme of ["light", "dark"]) {
      const context = await browser.newContext({viewport: {width: 320, height: 568}, reducedMotion: "reduce"});
      try {
        await context.addInitScript(({origin, theme}) => {
          if (window !== window.top || location.origin !== origin) return;
          localStorage.setItem("cattasks-theme", theme);
        }, {origin: appOrigin, theme});
        await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
        const tabA = await openDraftTab(context);
        const tabB = await openDraftTab(context);
        const tabC = await openDraftTab(context);
        for (const {page} of [tabA, tabB, tabC]) {
          assert.equal(await draftCodeInView(page), task.starterCode, `${theme} tabs begin on the same task before either save`);
        }

        await setActiveDraft(tabB.page, task.starterCode, drafts[0]);
        await draftStatus(tabB.page, "Draft saved automatically").waitFor();
        await setActiveDraft(tabC.page, task.starterCode, drafts[1]);
        await draftStatus(tabC.page, "Draft conflict: multiple versions are saved.").waitFor();

        const page = tabA.page;
        await page.bringToFront();
        await page.locator(`[data-cattasks-theme='${theme}']`).waitFor({state: "visible"});
        const card = page.getByRole("region", {name: "Your solution", exact: true});
        const status = draftStatus(page, warning);
        await status.waitFor();
        assert.equal(await status.innerText(), warning);
        assert.equal(await draftCodeInView(page), task.starterCode, `${theme} A remains unedited while B and C save`);
        const cardBox = await card.boundingBox();
        assert.ok(cardBox, `${theme} the workbench card is visible`);
        const layout = await status.evaluate(element => {
          const text = document.createRange();
          text.selectNodeContents(element);
          return {
            viewport: window.innerWidth,
            documentWidth: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth,
            statusWidth: element.clientWidth,
            statusScrollWidth: element.scrollWidth,
            lines: Array.from(text.getClientRects(), ({top, left, right}) => ({top, left, right})),
          };
        });
        assert.equal(layout.viewport, 320, `${theme} uses the actual compact viewport`);
        assert.ok(new Set(layout.lines.map(line => line.top)).size > 1, `${theme} the longest message wraps onto multiple lines`);
        const leftEdge = Math.max(0, cardBox.x);
        const rightEdge = Math.min(layout.documentWidth, cardBox.x + cardBox.width);
        assert.ok(layout.lines.every(line => line.left >= leftEdge - 1 && line.right <= rightEdge + 1),
          `${theme} all warning text fits inside the solution card and the viewport`);
        assert.ok(layout.statusScrollWidth <= layout.statusWidth + 1, `${theme} the status itself has no horizontal overflow`);
        assert.ok(layout.scrollWidth <= layout.documentWidth + 1, `${theme} the document has no horizontal overflow`);

        const keep = card.getByRole("button", {name: "Keep this draft", exact: true});
        await keep.click({trial: true});
        await keep.focus();
        assert.equal(await keep.evaluate(button => document.activeElement === button), true, `${theme} the Keep action accepts keyboard focus`);
        await card.getByText("Draft versions", {exact: true}).click();
        const regions = card.getByRole("region", {name: /^Draft [0-9]+$/});
        assert.equal(await regions.count(), drafts.length);
        assert.deepEqual((await regions.locator("pre").allTextContents()).sort(), [...drafts].sort());
        for (const draft of drafts) {
          const region = regions.filter({hasText: draft.split("\n")[0]});
          const recover = region.getByRole("button", {name: /^Use draft [0-9]+$/});
          await recover.scrollIntoViewIfNeeded();
          const buttonBox = await recover.boundingBox();
          assert.ok(buttonBox && buttonBox.x >= leftEdge - 1 && buttonBox.x + buttonBox.width <= rightEdge + 1,
            `${theme} each recovery action fits inside the solution card and the viewport`);
          await recover.click();
          assert.equal(await draftCodeInView(page), draft, `${theme} the chosen recovery action restores the exact code`);
        }
        assert.deepEqual([...tabA.diagnostics, ...tabB.diagnostics, ...tabC.diagnostics], []);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("Start coding waits for a delayed Monaco editor, then respects a deliberate reader return", {timeout: 75_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const results = [];

  async function exerciseDeferredFocus({reopenBeforeReady}) {
    const context = await browser.newContext({viewport: {width: 390, height: 844}, reducedMotion: "reduce"});
    await context.addInitScript(origin => {
      if (window !== window.top || location.origin !== origin) return;
      localStorage.setItem("cattasks-theme", "tzeentch");
      localStorage.setItem("cattasks-header-construction", "armor");
    }, appOrigin);
    const page = await context.newPage();
    const diagnostics = {console: [], page: [], failed: [], responses: [], loaderRequests: 0, http: null};
    let releaseLoader;
    const release = new Promise(resolve => { releaseLoader = resolve; });
    let loaderRouteTimeout;
    let markLoaderRouteReached;
    const loaderRouteReached = new Promise((resolve, reject) => {
      markLoaderRouteReached = resolve;
      loaderRouteTimeout = setTimeout(() => reject(new Error("the precise Monaco loader route was not reached within 10 seconds")), 10_000);
    });
    loaderRouteReached.catch(() => {});
    page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
    page.on("pageerror", error => diagnostics.page.push(error.message));
    page.on("requestfailed", request => diagnostics.failed.push(request.url()));
    page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });

    // Register this exact external loader route only after the disposable page
    // exists. It pauses solely the loader until the scenario releases it.
    const monacoLoaderUrl = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs/loader.js";
    await page.route(monacoLoaderUrl, async route => {
      diagnostics.loaderRequests += 1;
      markLoaderRouteReached();
      await release;
      await route.fallback();
    });
    await page.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(publishedTaskCatalog)}));

    try {
      diagnostics.http = (await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status() ?? null;
      assert.equal(diagnostics.http, 200, "the isolated delayed-loader workspace loads");
      await page.locator("[data-cattasks-theme='tzeentch']").waitFor({state: "visible"});
      const armorHeader = page.locator("header[data-v146-construction='armor']");
      await armorHeader.waitFor({state: "visible"});
      assert.equal(await armorHeader.count(), 1, "the separately persisted Armor header is active under the Tzeentch owner");
      const startCoding = page.getByRole("button", {name: "Start coding", exact: true});
      await startCoding.waitFor({state: "visible"});
      await loaderRouteReached;
      assert.equal(diagnostics.loaderRequests, 1, "the exact Monaco loader route is reached once before Start coding");
      assert.equal(await page.getByLabel("User JavaScript code").count(), 0, "the editor is absent while the loader remains locally paused");

      await startCoding.focus();
      assert.equal(await startCoding.evaluate(button => button === document.activeElement), true, "one keyboard action begins from the real Start coding control");
      await page.keyboard.press("Enter");
      const showTask = page.getByRole("button", {name: "Show task", exact: true});
      await showTask.waitFor({state: "visible"});

      let preservedReaderFocus = null;
      if (reopenBeforeReady) {
        await showTask.focus();
        await page.keyboard.press("Enter");
        const readerTab = workspaceReaderTablist(page).getByRole("tab", {name: "Task", exact: true});
        await readerTab.waitFor({state: "visible"});
        await readerTab.focus();
        preservedReaderFocus = await readerTab.evaluate(tab => tab === document.activeElement);
        assert.equal(preservedReaderFocus, true, "the user can reopen the reader and deliberately move focus before Monaco is ready");
      }

      releaseLoader();
      const editor = page.getByLabel("User JavaScript code");
      await editor.waitFor({state: "visible"});
      if (reopenBeforeReady) {
        assert.equal(await workspaceReaderTablist(page).getByRole("tab", {name: "Task", exact: true}).evaluate(tab => tab === document.activeElement), true, "a delayed editor never steals focus after the user returns to the reader");
      } else {
        await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "User JavaScript code");
        assert.equal(await editor.evaluate(input => input === document.activeElement), true, "the delayed existing user editor receives focus after one Start coding keyboard action");
      }
      assert.deepEqual(diagnostics.console, []);
      assert.deepEqual(diagnostics.page, []);
      assert.deepEqual(diagnostics.failed, []);
      assert.deepEqual(diagnostics.responses, []);
      results.push({reopenBeforeReady, ...diagnostics});
    } finally {
      clearTimeout(loaderRouteTimeout);
      releaseLoader();
      await context.close();
    }
  }

  try {
    await exerciseDeferredFocus({reopenBeforeReady: false});
    await exerciseDeferredFocus({reopenBeforeReady: true});
  } finally {
    writeBrowserDiagnostics("start-coding-delayed-monaco-focus", results);
    await browser.close();
  }
});

test("CatTasks lets a revealed hint collapse without disclosing its successor", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 430, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const catalog = {version: 1, tasks: [{id: "hint-collapse", slug: "hint-collapse", title: "Hint collapse", description: "Inert hint fixture.", hints: ["First guarded hint.", "Second guarded hint."], entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["value"], expected: "value"}], difficulty: "Easy"}]};
  const diagnostics = {console: [], page: [], failed: [], responses: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
  await context.route("**/language/typescript/tsWorker.js", route => route.fulfill({contentType: "application/javascript", body: "self.onmessage = () => {};"}));
  try {
    assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200, "the isolated hint fixture route responds successfully");
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
    await page.getByRole("button", {name: "Hints (2): Task guidance", exact: true}).click();
    const nextHint = page.getByRole("button", {name: /Reveal next hint/i});
    await nextHint.focus();
    await page.keyboard.press("Enter");
    const firstHint = page.getByText("First guarded hint.", {exact: true});
    const secondHint = page.getByText("Second guarded hint.", {exact: true});
    await firstHint.waitFor({state: "visible"});
    await assertHintProgress(page, 1, 2, "revealing one hint records exactly one revealed source fact");
    assert.equal(await secondHint.isVisible(), false, "revealing Hint 1 never discloses Hint 2");
    const hideHint = page.getByRole("button", {name: /Hide hint 1/i});
    assert.equal(await hideHint.count(), 1, "a revealed hint exposes one keyboard-operable Hide hint 1 control");
    await hideHint.focus();
    await page.keyboard.press("Space");
    const showHint = page.getByRole("button", {name: /Show hint 1/i});
    assert.equal(await showHint.getAttribute("aria-expanded"), "false", "the collapsed revealed hint truthfully exposes its collapsed state");
    assert.equal(await showHint.evaluate(button => button === document.activeElement), true, "collapsing a revealed hint retains keyboard focus on its stable control");
    assert.equal(await firstHint.isVisible(), false, "collapsing Hint 1 hides its own body");
    assert.equal(await secondHint.isVisible(), false, "collapsing Hint 1 still withholds Hint 2");
    await assertHintProgress(page, 1, 2, "collapsing a hint does not advance or reset reveal progress");
    await page.keyboard.press("Enter");
    assert.equal(await hideHint.getAttribute("aria-expanded"), "true", "reopening a revealed hint truthfully exposes its expanded state");
    assert.equal(await hideHint.evaluate(button => button === document.activeElement), true, "reopening a revealed hint retains keyboard focus on its stable control");
    await firstHint.waitFor({state: "visible"});
    assert.equal(await secondHint.isVisible(), false, "reopening Hint 1 cannot disclose the still-unrevealed Hint 2");
    await assertHintProgress(page, 1, 2, "reopening preserves the exact revealed source count");
    assert.deepEqual(diagnostics, {console: [], page: [], failed: [], responses: []}, "the inert hint-collapse fixture has no browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks toggles the stable Reveal solution action back to its originating reader state", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 834, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const catalog = {version: 1, tasks: [{id: "solution-toggle", slug: "solution-toggle", title: "Solution toggle", description: "Inert solution fixture.", hints: ["Retained hint."], entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["value"], expected: "value"}], difficulty: "Easy", solutions: [{id: "reference", label: "Reference", code: "function echo(value) { return value; }", timeComplexity: "O(1)", spaceComplexity: "O(1)", rationale: "It returns the input."}]}]};
  const diagnostics = {console: [], page: [], failed: [], responses: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
  await context.route("**/language/typescript/tsWorker.js", route => route.fulfill({contentType: "application/javascript", body: "self.onmessage = () => {};"}));
  try {
    assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200, "the isolated solution-toggle fixture route responds successfully");
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
    const reveal = page.getByRole("button", {name: "Reveal solution", exact: true});
    assert.equal(await reveal.getAttribute("aria-expanded"), "false", "the stable Reveal solution action starts collapsed");
    const referenceId = await reveal.getAttribute("aria-controls");
    assert.ok(referenceId, "the stable Reveal solution action owns its reference with a public aria-controls relation");
    const reference = page.locator(`[id=${JSON.stringify(referenceId)}]`);
    assert.equal(await reference.count(), 1, "the public aria-controls target resolves to one stable reference element");
    assert.notEqual(await reference.getAttribute("hidden"), null, "the owned reference element remains in the collapsed DOM as hidden content");
    assert.equal(await reference.isVisible(), false, "the owned reference is hidden before Reveal solution is activated");
    assert.equal(await page.locator(".monaco-editor").count(), 1, "the collapsed reader retains only the live user-code Monaco editor");
    await page.getByRole("button", {name: "Hints (1): Task guidance", exact: true}).click();
    await page.getByRole("button", {name: /Reveal next hint/i}).click();
    await page.getByText("Retained hint.", {exact: true}).waitFor({state: "visible"});
    await reveal.focus();
    await page.keyboard.press("Enter");
    assert.equal(await reveal.getAttribute("aria-pressed"), "true", "the same Reveal solution action records its expanded state");
    assert.equal(await reveal.getAttribute("aria-expanded"), "true", "the same Reveal solution action truthfully exposes its expanded state");
    assert.equal(await reference.getAttribute("hidden"), null, "the same owned reference element becomes exposed when the action expands it");
    const referenceEditor = reference.locator(".monaco-editor");
    await referenceEditor.waitFor({state: "visible"});
    const referenceEditorState = await page.evaluate(({referenceId}) => {
      const reference = document.getElementById(referenceId);
      const domEditor = reference?.querySelector(".monaco-editor");
      const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => reference?.contains(candidate.getDomNode()));
      return {mounted: Boolean(domEditor), readOnly: domEditor?.querySelector("textarea")?.readOnly ?? false, value: editor?.getModel()?.getValue() ?? null};
    }, {referenceId});
    assert.deepEqual(referenceEditorState, {mounted: true, readOnly: true, value: catalog.tasks[0].solutions[0].code}, "the owned visible Monaco reference editor is read-only and retains the exact fixture model value");
    assert.equal(await page.locator(".monaco-editor").count(), 2, "revealing adds exactly one visible reference Monaco editor beside the user-code editor");
    await page.getByText(/Hide solution/i).waitFor({state: "visible"});
    await page.keyboard.press("Enter");
    assert.equal(await reveal.getAttribute("aria-pressed"), "false", "the same Reveal solution action reversibly returns to unpressed state");
    assert.equal(await reveal.getAttribute("aria-expanded"), "false", "the same Reveal solution action truthfully exposes its collapsed state after hiding");
    assert.notEqual(await reference.getAttribute("hidden"), null, "the owned reference remains mounted but hidden after collapsing");
    assert.equal(await reference.isVisible(), false, "the owned reference is hidden again after keyboard collapse");
    assert.equal(await page.locator(".monaco-editor").count(), 1, "collapsing removes the extra live reference Monaco instance");
    assert.equal(await reveal.evaluate(button => button === document.activeElement), true, "hiding reference solutions returns focus to the stable Reveal solution action");
    await page.getByText("Retained hint.", {exact: true}).waitFor({state: "visible"});
    await page.getByRole("button", {name: /^My solution/}).click();
    await page.getByRole("button", {name: "Save current code", exact: true}).waitFor({state: "visible"});
    await reveal.focus();
    await page.keyboard.press("Enter");
    assert.equal(await reveal.getAttribute("aria-expanded"), "true", "Reveal solution expands from My solution through the same public action");
    await page.keyboard.press("Enter");
    assert.equal(await reveal.getAttribute("aria-expanded"), "false", "Reveal solution collapses back through the same public action");
    assert.equal(await reveal.evaluate(button => button === document.activeElement), true, "the second toggle cycle preserves keyboard focus on the stable action");
    await page.getByRole("button", {name: "Save current code", exact: true}).waitFor({state: "visible"});
    assert.deepEqual(diagnostics, {console: [], page: [], failed: [], responses: []}, "the inert solution-toggle fixture has no browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});
