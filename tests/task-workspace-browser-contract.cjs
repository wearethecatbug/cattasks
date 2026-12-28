const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {selectTaskFromCatalogue} = require("./helpers/catalogue-selection.cjs");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43814";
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
    await page.getByRole("button", {name: "Task: Показать описание"}).click();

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
    const description = readerPanel.locator("pre[aria-label='Описание задачи']");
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
    await page.getByLabel(/Task: Показано описание|Task: Показать описание/).click();

    const hintButton = page.getByLabel(/Hints \(\d+\): Показать подсказки|Hints \(\d+\): Показаны подсказки/);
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

    await page.getByLabel(/Task: Показано описание|Task: Показать описание/).click();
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
    await hintButton.click();
    const secondTaskAction = page.getByRole("button", {name: /Reveal next hint/i});
    await secondTaskAction.waitFor({state: "visible"});
    await assertHintProgress(page, 0, 2, "a new selected task resets its own in-memory reveal count");
    assert.equal(await page.getByText("Read the input shape.", {exact: true}).isVisible(), false, "a newly selected task starts with no disclosed hint content");
    await selectTaskFromCatalogue(page, "One hint task");
    await hintButton.click();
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
    await hintButton.click();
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
    await page.getByLabel(/Hints \(3\): Показать подсказки|Hints \(3\): Показаны подсказки/).click();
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
      if (window.__blockDraftWrites && String(key).startsWith("cattasks:task-draft:v1:")) {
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
      .filter(([key]) => key.startsWith("cattasks:task-draft:v1:"))
      .map(([key, value]) => ({key, value: JSON.parse(value)})));
    assert.deepEqual(stored.map(({key, value}) => ({key, version: value.version, taskId: value.taskId, draft: value.draft})), [{
      key: `cattasks:task-draft:v1:${encodeURIComponent(catalog.tasks[0].id)}`,
      version: 1,
      taskId: catalog.tasks[0].id,
      draft: durableDraft,
    }], "the latest edited task owns one versioned durable draft envelope");

    await autosave.evaluate(node => {
      window.__autosaveNode = node;
      window.__autosaveMutated = false;
      new MutationObserver(() => { window.__autosaveMutated = true; }).observe(node, {childList: true, characterData: true, subtree: true});
    });
    const secondDurableDraft = "function echo(value) { return `latest:${value}`; }";
    await setActiveDraft(page, durableDraft, secondDurableDraft);
    await page.waitForFunction(({key, draft}) => JSON.parse(localStorage.getItem(key)).draft === draft, {
      key: `cattasks:task-draft:v1:${encodeURIComponent(catalog.tasks[0].id)}`,
      draft: secondDurableDraft,
    });
    assert.equal(await page.evaluate(() => window.__autosaveMutated), false, "another successful edit does not recreate or reannounce an unchanged saved state");

    await page.reload({waitUntil: "domcontentloaded"});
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
  const draftKey = `cattasks:task-draft:v1:${encodeURIComponent(catalog.tasks[0].id)}`;
  const malformed = "{not valid JSON";
  const savedKey = `cattasks:saved-solution:v1:${encodeURIComponent(catalog.tasks[0].id)}`;
  await context.addInitScript(({draftKey, malformed}) => localStorage.setItem(draftKey, malformed), {draftKey, malformed});
  await context.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the isolated CatTasks page with a malformed draft loads");
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
    assert.equal(await page.evaluate(key => localStorage.getItem(key), draftKey), malformed, "initial hydration leaves malformed browser data untouched");
    assert.equal((await visibleEditorText(page)).replace(/\s/g, ""), catalog.tasks[0].starterCode.replace(/\s/g, ""), "malformed initial data falls back to the selected task starter draft");

    const automaticDraft = "function echo(value) { return `manual-snapshot:${value}`; }";
    await setActiveDraft(page, catalog.tasks[0].starterCode, automaticDraft);
    await page.getByRole("status", {name: "Draft autosave status", exact: true}).filter({hasText: "Draft saved automatically"}).waitFor();
    await page.getByRole("button", {name: "Save", exact: true}).click();
    await page.getByRole("status").filter({hasText: "Solution saved."}).waitFor();
    const storage = await page.evaluate(({draftKey, savedKey}) => ({draft: JSON.parse(localStorage.getItem(draftKey)), saved: localStorage.getItem(savedKey)}), {draftKey, savedKey});
    assert.equal(storage.draft.draft, automaticDraft, "autosave keeps its own versioned envelope after the manual snapshot is saved");
    assert.equal(storage.saved, automaticDraft, "manual Save keeps its independent per-task snapshot key");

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
  const draftKey = `cattasks:task-draft:v1:${encodeURIComponent(catalog.tasks[0].id)}`;
  await context.addInitScript(() => {
    const storage = Storage.prototype;
    const originalGetItem = storage.getItem;
    storage.getItem = function(key) {
      if (window.__blockDraftReads && String(key).startsWith("cattasks:task-draft:v1:")) {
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
    assert.deepEqual({version: stored.version, taskId: stored.taskId, draft: stored.draft}, {version: 1, taskId: catalog.tasks[0].id, draft: recoveredDraft}, "the next user edit resumes durable autosave after browser storage recovers");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Start coding waits for a delayed Monaco editor, then respects a deliberate reader return", {timeout: 75_000, concurrency: false}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const results = [];

  async function exerciseDeferredFocus({reopenBeforeReady}) {
    const context = await browser.newContext({viewport: {width: 390, height: 844}, reducedMotion: "reduce"});
    await context.addInitScript(() => {
      localStorage.setItem("cattasks-theme", "tzeentch");
      localStorage.setItem("cattasks-header-construction", "armor");
    });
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
    await page.getByLabel(/Hints \(2\): Показать подсказки|Hints \(2\): Показаны подсказки/).click();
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
    await page.getByLabel(/Hints \(1\): Показать подсказки|Hints \(1\): Показаны подсказки/).click();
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
