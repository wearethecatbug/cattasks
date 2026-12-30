const assert = require("node:assert/strict");
const {once} = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const typescript = require("../node_modules/typescript");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43814";
const networkProbeUrl = "https://runner-network-probe.invalid/blocked";
const runnerSource = fs.readFileSync(path.join(__dirname, "..", "src", "app", "_components", "tasks", "lib", "IsolatedTaskRunner.ts"), "utf8");
const catalogSource = fs.readFileSync(path.join(__dirname, "..", "src", "app", "_components", "tasks", "catalog", "taskCatalog.ts"), "utf8");
const runnerCommonJs = typescript.transpileModule(runnerSource, {compilerOptions: {module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022}}).outputText;
const catalogCommonJs = typescript.transpileModule(catalogSource, {compilerOptions: {module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022}}).outputText;
const helperSolution = `function catchUpSeconds(lead, speedGap) {
  return Math.floor((lead / speedGap) * 3600);
}
function race(v1, v2, g) {
  if (v1 >= v2) return null;
  const seconds = catchUpSeconds(g, v2 - v1);
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
}`;
const catalog = {version: 1, tasks: [{
  id: "race", title: "Race", description: "Inert runner fixture.", entryPoint: "race", starterCode: helperSolution, solution: helperSolution,
  tests: [{args: [720, 850, 70], expected: [0, 32, 18]}, {args: [80, 91, 37], expected: [3, 21, 49]}],
}]};

async function replaceEditor(page, code) {
  await page.getByLabel("User JavaScript code").waitFor({state: "visible", timeout: 10_000});
  const actual = await page.evaluate(expected => {
    const monaco = window.monaco;
    const model = monaco?.editor.getModels().find(candidate => candidate.uri.path === "/solution-race.js");
    if (!model) throw new Error("race editor model is unavailable");
    model.setValue(expected);
    return model.getValue();
  }, code);
  assert.equal(actual, code, "the race Monaco model must contain the exact submitted program before public control execution");
}

async function readResult(page, expectedTerminal) {
  const result = page.getByRole("tabpanel").locator("pre");
  await result.waitFor({state: "visible", timeout: 10_000});
  await page.waitForFunction(
    ({source, flags}) => {
      const node = document.querySelector('[role="tabpanel"]:not([hidden]) pre');
      return Boolean(node && new RegExp(source, flags).test(node.textContent?.trim() ?? ""));
    },
    {source: expectedTerminal.source, flags: expectedTerminal.flags},
    {timeout: 10_000},
  );
  return (await result.textContent()).trim();
}

async function withPublicTask(title, action) {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 900}});
    try {
      const page = await context.newPage();
      const pageErrors = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      const catalogResponse = page.waitForResponse(response =>
        response.url() === new URL("/task-catalog.v1.json", baseUrl).href && response.request().method() === "GET");
      const [response, catalog] = await Promise.all([page.goto(baseUrl, {waitUntil: "domcontentloaded"}), catalogResponse]);
      assert.equal(response.status(), 200);
      assert.equal(catalog.status(), 200, "the real public catalogue is loaded");
      await page.getByRole("button", {name: "All tasks", exact: true}).click();
      await page.getByRole("searchbox", {name: "Search tasks", exact: true}).fill(title);
      await page.getByRole("button", {name: `Open ${title}`, exact: true}).click();
      await action(page);
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

async function setPublicEditor(page, id, code) {
  await page.getByLabel("User JavaScript code").waitFor({state: "visible", timeout: 10_000});
  const modelPath = `/solution-${id}.js`;
  await page.waitForFunction(path => window.monaco?.editor.getModels().some(model => model.uri.path === path), modelPath);
  const actual = await page.evaluate(({modelPath, code}) => {
    const model = window.monaco.editor.getModels().find(model => model.uri.path === modelPath);
    model.setValue(code);
    return model.getValue();
  }, {modelPath, code});
  assert.equal(actual, code, `the ${id} editor receives the exact submitted program`);
}

async function gradePublicTask(page, id, code) {
  await setPublicEditor(page, id, code);
  const panel = page.getByRole("tabpanel", {name: "Tests", exact: true});
  await panel.getByText("Run code or tests to see output.", {exact: true}).waitFor({state: "visible", timeout: 5_000});
  await page.getByRole("button", {name: "Test solution", exact: true}).click();
  const message = await readResult(page, /^(?:All tests passed:|Test \d+ failed|Runtime error:|Execution timed out\.|Run cancelled\.)/);
  return {
    status: await panel.getByText(/^(?:Tests completed|Stopped at the first failing test|Runtime error|Timed out|Run cancelled)$/).innerText(),
    message,
    counts: await panel.getByText(/^Passed: \d+\/\d+$/).allTextContents(),
  };
}

const passingTwoFixtures = {status: "Tests completed", message: "All tests passed: 2/2", counts: ["Passed: 2/2"]};

test("CatTasks Test rejects Map on the published Count Character Frequencies empty fixture", {timeout: 45_000}, async () => {
  const counter = `function charFrequency(text) {
    const counts = {};
    for (const char of text) counts[char] = (counts[char] ?? 0) + 1;
    return counts;
  }`;
  const counterfeit = counter.replace("return counts;", "return text.length === 0 ? new Map([['unused', 1]]) : counts;");
  await withPublicTask("Count Character Frequencies", async page => {
    assert.deepEqual(await gradePublicTask(page, "ct-js-05", counter), passingTwoFixtures);
    assert.deepEqual(await gradePublicTask(page, "ct-js-05", counterfeit), {
      status: "Stopped at the first failing test", message: "Test 2 failed.", counts: ["Passed: 1/2"],
    }, "the nonempty input passes while a Map cannot replace the expected empty JSON object");
  });
});

const mergeIntervals = `function mergeIntervals(intervals) {
  const sorted = intervals.slice().sort((left, right) => left[0] - right[0]);
  const merged = [];
  for (const [start, end] of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}`;

test("CatTasks Test rejects input mutation on the published Merge Intervals fixture", {timeout: 45_000}, async () => {
  const title = "Merging intervals while preserving the original array";
  const mutating = mergeIntervals.replace("return merged;", "if (intervals.length > 0) intervals[0][1] = merged[0][1]; return merged;");
  await withPublicTask(title, async page => {
    assert.deepEqual(await gradePublicTask(page, "ct-js-29", mergeIntervals), passingTwoFixtures);
    assert.deepEqual(await gradePublicTask(page, "ct-js-29", mutating), {
      status: "Stopped at the first failing test", message: "Test 1 failed: input was modified.", counts: ["Passed: 0/2"],
    }, "the correct merged value cannot hide a changed right boundary in the first input interval");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    const current = page.locator('li[aria-current="true"]');
    await current.getByRole("heading", {name: title, exact: true}).waitFor({state: "visible"});
    await current.getByText("In progress", {exact: true}).waitFor({state: "visible"});
    assert.equal(await current.getByText("Completed", {exact: true}).count(), 0);
    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    assert.deepEqual(await gradePublicTask(page, "ct-js-29", mergeIntervals), passingTwoFixtures);
  });
});

async function withWorker(action) {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const pageErrors = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
      assert.equal(response.status(), 200);
      await page.evaluate(({runnerSource, catalogSource}) => {
        const catalogModule = {exports: {}};
        new Function("exports", "module", "require", catalogSource)(catalogModule.exports, catalogModule, request => {
          throw new Error(`unexpected catalog dependency: ${request}`);
        });
        const runnerModule = {exports: {}};
        new Function("exports", "module", "require", runnerSource)(runnerModule.exports, runnerModule, request => {
          if (request === "../catalog/taskCatalog") return catalogModule.exports;
          throw new Error(`unexpected runner dependency: ${request}`);
        });
        window.runContractTask = runnerModule.exports.runIsolatedTask;
      }, {runnerSource: runnerCommonJs, catalogSource: catalogCommonJs});
      await action(page);
      assert.equal(await page.locator("iframe[sandbox]").count(), 0, "the runner removes all of its sandbox frames");
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

function checkWorkerTest(result, requestId, message, passedCount, totalTests, logs = []) {
  const status = passedCount === totalTests ? "completed" : "test-failed";
  const terminal = {requestId, status, message, logs, passedCount, totalTests};
  if (status === "completed") {
    assert.deepEqual(result, terminal, requestId);
    return;
  }

  const failure = result.failure;
  assert.ok(failure, `${requestId}: a graded failure exposes its comparison`);
  const {inputText, expectedText, actualText} = failure;
  assert.deepEqual(result, {
    ...terminal,
    failure: {testNumber: passedCount + 1, inputText, expectedText, actualText},
  }, requestId);
  for (const [field, preview] of Object.entries({inputText, expectedText, actualText})) {
    assert.equal(typeof preview, "string", `${requestId}: ${field} is transported as plain text`);
    assert.ok(preview.length > 0 && preview.length <= 2_000, `${requestId}: ${field} has a bounded preview`);
  }
  return failure;
}

const getterArray = `return [Object.defineProperty([], 0, {enumerable: true, get() { console.log('array getter called'); return null; }})];`;
const getterObject = `return {get value() { console.log('object getter called'); return null; }};`;
const getterThen = `return {get then() { console.log('then getter called'); return null; }};`;
const promiseWithNullConstructor = "Object.assign(Object.setPrototypeOf(Promise.resolve(null), null), {constructor: null})";
const recordWithObjectField = {constructor: null, sibling: {value: 1}};
const promiseWithObjectField =
  `Object.assign(${promiseWithNullConstructor}, {sibling: ${JSON.stringify(recordWithObjectField.sibling)}})`;

test("CatTasks worker compares only structural JSON results", {timeout: 45_000}, async () => {
  const accepted = [
    ["nested reordered keys", "return {then: null, b: [false, {v: 0}], a: null};", {a: null, b: [false, {v: 0}], then: null}],
    ["null-prototype record", "return Object.assign(Object.create(null), {flag: true});", {flag: true}],
    ["dense null position", "return [null];", [null]],
    ["literal null", "return null;", null],
  ];
  const rejected = [
    ["additional record field", "return {a: 1, b: 2};", {a: 1}],
    ["missing record field", "return {a: 1};", {a: 1, b: null}],
    ["no primitive coercion", "return 1;", "1"],
    ["array order", "return [2, 1];", [1, 2]],
    ["array hole", "return new Array(1);", [null]],
    ["array extra own field", "return Object.assign([null], {extra: 1});", [null]],
    ["array hidden own field", "return Object.defineProperty([null], 'extra', {value: 1});", [null]],
    ["undefined", "return undefined;", null],
    ["null differs from zero", "return null;", 0],
    ["NaN", "return NaN;", null],
    ["infinity", "return Infinity;", null],
    ["negative infinity", "return -Infinity;", null],
    ["Set", "return new Set([1]);", {}],
    ["Date", "return new Date(0);", {}],
    ["nested Map", "return {values: [new Map([['value', 1]])]};", {values: [{}]}],
    ["nested undefined", "return {values: [{value: undefined}]};", {values: [{}]}],
    ["nested array getter", getterArray, [[null]]],
    ["object getter", getterObject, {value: null}],
    ["then getter", getterThen, {then: null}],
  ];

  await withWorker(async page => {
    const results = await page.evaluate(async fixtures => {
      const results = [];
      for (const [requestId, body, expected] of fixtures) {
        results.push(await window.runContractTask({requestId, mode: "test", entryPoint: "value",
          code: `function value() { ${body} }`, tests: [{args: [], expected}]}));
      }
      return results;
    }, [...accepted, ...rejected]);
    assert.equal(results.length, accepted.length + rejected.length);
    accepted.forEach(([label], index) => checkWorkerTest(results[index], label, "All tests passed: 1/1", 1, 1));
    rejected.forEach(([label, , expected], index) => {
      const failure = checkWorkerTest(results[accepted.length + index], label, "Test 1 failed.", 0, 1);
      assert.deepEqual(JSON.parse(failure.inputText), [], `${label}: the preview preserves zero positional arguments`);
      assert.deepEqual(JSON.parse(failure.expectedText), expected, `${label}: the preview identifies the expected value`);
      if (label === "undefined") {
        assert.equal(failure.actualText, "undefined", "a missing result is distinct from the expected null");
      } else if (label === "null differs from zero") {
        assert.equal(failure.actualText, "null", "an actual null is not labeled as a missing result");
      } else if (["NaN", "infinity", "negative infinity", "Set", "Date", "nested Map"].includes(label)) {
        assert.match(failure.actualText, /\[Unsupported\]/, `${label}: unsupported values cannot masquerade as JSON`);
      }
    });

    const previews = await page.evaluate(async bodies => {
      const reports = [];
      for (const [index, body] of bodies.entries()) {
        reports.push(await window.runContractTask({requestId: `getter-preview-${index}`, mode: "run", entryPoint: "value",
          code: `function value() { ${body} }`, args: [], tests: [{args: [], expected: null}]}));
      }
      return reports;
    }, [getterArray, getterObject, getterThen]);
    assert.equal(previews.length, 3);
    for (const [index, result] of previews.entries()) {
      assert.equal(result.requestId, `getter-preview-${index}`);
      assert.equal(result.status, "completed");
      assert.equal(result.run?.matchesExpected, false, "known fixture comparison still reports a result");
      assert.equal(result.run?.actualText, ["[[[Getter]]]", '{"value": [Getter]}', '{"then": [Getter]}'][index]);
      assert.deepEqual(result.logs, [], "neither known fixture comparison nor display executes accessors");
    }

    const recordCases = [
      ["ordinary record", "return {};", true],
      ["null-prototype record", "return Object.create(null);", true],
      ["null-prototype Map", "return Object.setPrototypeOf(new Map([['value', 1]]), null);", false],
      ["object-prototype Map", "return Object.setPrototypeOf(new Map([['value', 1]]), Object.prototype);", false],
      ["null-prototype Set", "return Object.setPrototypeOf(new Set([1]), null);", false],
      ["object-prototype Set", "return Object.setPrototypeOf(new Set([1]), Object.prototype);", false],
      ["null-prototype Date", "return Object.setPrototypeOf(new Date(0), null);", false],
      ["object-prototype Date", "return Object.setPrototypeOf(new Date(0), Object.prototype);", false],
      ["empty record in array", "return [{}];", true, [{}]],
      ["empty record in record", "return {value: {}};", true, {value: {}}],
      ["object-prototype Promise in array", "return [Object.setPrototypeOf(Promise.resolve({}), Object.prototype)];", false, [{}]],
      ["null-prototype Promise in array", "return [Object.setPrototypeOf(Promise.resolve({}), null)];", false, [{}]],
      ["object-prototype Promise in record", "return {value: Object.setPrototypeOf(Promise.resolve({}), Object.prototype)};", false, {value: {}}],
      ["null-prototype Promise in record", "return {value: Object.setPrototypeOf(Promise.resolve({}), null)};", false, {value: {}}],
      ["record with own constructor", "return {constructor: null};", true, {constructor: null}],
      ["frozen record with own constructor", "return Object.freeze({constructor: null});", true, {constructor: null}],
      ["nested record with own constructor", "return {value: [{constructor: null}]};", true, {value: [{constructor: null}]}],
      ["nested null-prototype Promise with own constructor", `return {value: [${promiseWithNullConstructor}]};`, false, {value: [{constructor: null}]}],
      ["record with constructor getter", "return {get constructor() { console.log('constructor getter called'); return null; }};", false, {constructor: null}],
      ["nested record with own constructor and object field", `return {value: [${JSON.stringify(recordWithObjectField)}]};`, true, {value: [recordWithObjectField]}],
      ["nested null-prototype Promise with own constructor and object field", `return {value: [${promiseWithObjectField}]};`, false, {value: [recordWithObjectField]}],
      ["nested record with an ordinary getter in the object field", "return {value: [{constructor: null, sibling: {get value() { console.log('nested getter called'); return 1; }}}]};", false, {value: [recordWithObjectField]}],
    ];
    const recordReports = await page.evaluate(async fixtures => {
      const reports = [];
      for (const [label, body, expected] of fixtures) {
        const request = {entryPoint: "value", code: `function value() { ${body} }`, tests: [{args: [], expected}]};
        const tested = await window.runContractTask({...request, requestId: `test-${label}`, mode: "test"});
        const previewed = await window.runContractTask({...request, requestId: `run-${label}`, mode: "run", args: []});
        reports.push({
          tested,
          previewed: {
            requestId: previewed.requestId, status: previewed.status, logs: previewed.logs,
            matchesExpected: previewed.run?.matchesExpected,
          },
        });
      }
      return reports;
    }, recordCases.map(([label, body, , expected = {}]) => [label, body, expected]));

    assert.equal(recordReports.length, recordCases.length);
    recordCases.forEach(([label, , matchesExpected, expected = {}], index) => {
      const {tested, previewed} = recordReports[index];
      const failure = checkWorkerTest(tested, `test-${label}`,
        matchesExpected ? "All tests passed: 1/1" : "Test 1 failed.", matchesExpected ? 1 : 0, 1);
      if (failure) assert.deepEqual(JSON.parse(failure.expectedText), expected, label);
      assert.deepEqual(previewed, {requestId: `run-${label}`, status: "completed", logs: [], matchesExpected},
        "Test and known Run distinguish JSON records from unsupported values with the same fields");
    });
  });
});

test("CatTasks worker agrees on signed zero in Test and Run", {timeout: 30_000}, async () => {
  await withWorker(async page => {
    const reports = await page.evaluate(async ({thenGetter, promiseWithNullConstructor, promiseWithObjectField, recordWithObjectField}) => {
      const code = "function value(number) { return number * -1; }";
      const run = (requestId, options) => window.runContractTask({requestId, mode: "run", entryPoint: "value", code, ...options});
      const compareWithRecord = async (label, body, expected = {}) => {
        const options = {code: `function value() { ${body} }`, tests: [{args: [], expected}]};
        return {
          tested: await run(`${label}-test`, {...options, mode: "test"}),
          known: await run(`${label}-known`, {...options, args: []}),
        };
      };
      return {
        tested: await run("signed-zero-test", {mode: "test", tests: [{args: [0], expected: 0}, {args: [-0], expected: -0}]}),
        known: await run("signed-zero-known", {args: [-0], tests: [{args: [0], expected: -0}]}),
        reverse: await run("signed-zero-known-reverse", {args: [0], tests: [{args: [-0], expected: 0}]}),
        wrong: await run("signed-zero-known-mismatch", {args: [-0], tests: [{args: [0], expected: 1}]}),
        unknown: await run("signed-zero-unknown", {args: [2], tests: [{args: [0], expected: 0}]}),
        asyncValue: await run("promise-run", {args: [0], tests: [{args: [0], expected: 0}], code: "function value() { return Promise.resolve(0); }"}),
        asyncTest: await run("promise-test", {mode: "test", tests: [{args: [0], expected: 0}], code: "async function value() { return 0; }"}),
        missingEntry: await run("missing-entry-test", {mode: "test", tests: [{args: [0], expected: 0}], code: "function other() { return 0; }"}),
        objectPrototypePromise: await compareWithRecord("promise-object-prototype", "return Object.setPrototypeOf(Promise.resolve({}), Object.prototype);"),
        nullPrototypePromise: await compareWithRecord("promise-null-prototype", "return Object.setPrototypeOf(Promise.resolve({}), null);"),
        nullConstructorPromise: await compareWithRecord("promise-null-constructor", `return ${promiseWithNullConstructor};`, {constructor: null}),
        objectFieldPromise: await compareWithRecord("promise-with-object-field", `return ${promiseWithObjectField};`, recordWithObjectField),
        sparseFieldPromise: await compareWithRecord(
          "promise-with-sparse-field",
          `return Object.assign(${promiseWithNullConstructor}, {sibling: Array(1)});`,
          {constructor: null, sibling: [null]},
        ),
        functionFieldPromise: await compareWithRecord(
          "promise-with-nested-function",
          `return Object.assign(${promiseWithNullConstructor}, {sibling: {value() {}}});`,
          recordWithObjectField,
        ),
        getterRecord: await compareWithRecord("record-then-getter", thenGetter),
      };
    }, {thenGetter: getterThen, promiseWithNullConstructor, promiseWithObjectField, recordWithObjectField});
    checkWorkerTest(reports.tested, "signed-zero-test", "All tests passed: 2/2", 2, 2);
    const details = result => [result.status, result.run?.inputText, result.run?.actualText, result.run?.expectedText, result.run?.matchesExpected];
    assert.deepEqual(details(reports.known), ["completed", "[0]", "0", "0", true]);
    assert.deepEqual(details(reports.reverse), ["completed", "[0]", "0", "0", true]);
    assert.deepEqual(details(reports.wrong), ["completed", "[0]", "0", "1", false]);
    assert.deepEqual(details(reports.unknown), ["completed", "[2]", "-2", undefined, undefined]);
    for (const [requestId, result] of [
      ["promise-run", reports.asyncValue],
      ["promise-test", reports.asyncTest],
      ["promise-object-prototype-test", reports.objectPrototypePromise.tested],
      ["promise-object-prototype-known", reports.objectPrototypePromise.known],
      ["promise-null-prototype-test", reports.nullPrototypePromise.tested],
      ["promise-null-prototype-known", reports.nullPrototypePromise.known],
      ["promise-null-constructor-test", reports.nullConstructorPromise.tested],
      ["promise-null-constructor-known", reports.nullConstructorPromise.known],
      ["promise-with-object-field-test", reports.objectFieldPromise.tested],
      ["promise-with-object-field-known", reports.objectFieldPromise.known],
      ["promise-with-sparse-field-test", reports.sparseFieldPromise.tested],
      ["promise-with-sparse-field-known", reports.sparseFieldPromise.known],
      ["promise-with-nested-function-test", reports.functionFieldPromise.tested],
      ["promise-with-nested-function-known", reports.functionFieldPromise.known],
    ]) {
      assert.deepEqual(result, {requestId, status: "runtime-error", message: "Runtime error: Async solutions are not supported.", logs: []}, requestId);
    }
    assert.deepEqual(reports.missingEntry, {
      requestId: "missing-entry-test", status: "runtime-error", message: "Runtime error: Entry point not found: value", logs: [],
    }, "missing entry point has neither graded counts nor a comparison");
    checkWorkerTest(reports.getterRecord.tested, "record-then-getter-test", "Test 1 failed.", 0, 1);
    assert.equal(reports.getterRecord.known.requestId, "record-then-getter-known");
    assert.equal(reports.getterRecord.known.status, "completed");
    assert.equal(reports.getterRecord.known.run?.matchesExpected, false);
    assert.equal(reports.getterRecord.known.run?.actualText, '{"then": [Getter]}');
    assert.deepEqual(reports.getterRecord.known.logs, []);
  });
});

const finiteDelay = "const until = performance.now() + 4_000; while (performance.now() < until) {}";

async function cancelStartedWorker(page, request, startupPreamble = "") {
  const marker = `cattasks-${request.requestId}-started`;
  const code = request.code.replace(finiteDelay, `${startupPreamble} self.postMessage(${JSON.stringify(marker)}); ${finiteDelay}`);
  assert.notEqual(code, request.code, "the startup marker belongs inside the cancellable fixture");
  // Observe the fixture's plain string in the sandbox without replacing the runner's message handler.
  await page.addInitScript(marker => {
    if (location.href !== "about:srcdoc") return;
    globalThis.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", event => {
          if (event.data === marker) console.info(marker);
        });
      }
    };
  }, marker);
  const controller = await page.evaluateHandle(() => new AbortController());
  try {
    const created = page.waitForEvent("worker", {predicate: worker => worker.url().startsWith("blob:null/"), timeout: 5_000});
    const started = page.waitForEvent("console", {
      predicate: message => message.type() === "info" && message.text() === marker,
      timeout: 5_000,
    });
    const pending = page.evaluate(({request, controller}) => window.runContractTask(request, controller.signal), {
      request: {...request, code}, controller,
    });
    const earlyTerminal = pending.then(result => {
      throw new Error(`${request.requestId} finished with ${result.status} before its fixture startup was observed`);
    });
    const [worker] = await Promise.race([Promise.all([created, started]), earlyTerminal]);
    const closed = once(worker, "close", {signal: AbortSignal.timeout(5_000)});
    await Promise.all([controller.evaluate(controller => controller.abort()), closed]);
    const result = await pending;
    assert.equal(await page.locator("iframe[sandbox]").count(), 0, "cancelling a running worker removes its sandbox frame");
    return result;
  } finally {
    await controller.dispose();
  }
}

test("CatTasks worker bounds output and recovers from timeout and cancellation", {timeout: 45_000}, async t => {
  await withWorker(async page => {
    const slow = {mode: "test", entryPoint: "value", code: `function value() { ${finiteDelay} return 1; }`, tests: [{args: [], expected: 1}]};
    const reports = await page.evaluate(async slow => {
      const run = (requestId, request) => window.runContractTask({requestId, ...request});
      const chatter = "for (let i = 0; i < 45; i++) console.log(i + ':' + 'x'.repeat(700));";
      const logged = await run("bounded-report", {mode: "run", code: chatter});
      const displayed = await run("bounded-display", {mode: "run", entryPoint: "value", args: [], tests: [],
        code: "function value() { return 'data:' + 'x'.repeat(3_000); }"});
      const record = await run("bounded-record-display", {mode: "run", entryPoint: "value", args: ["custom"],
        tests: [{args: ["known"], expected: null}], code: `function value() {
          const tail = {get value() { console.log('tail getter called'); return 1; }};
          let nested = tail;
          for (let i = 0; i < 4; i++) nested = {child: nested};
          return {constructor: null, preview: 'data:' + typeof Error.isError + ':' + 'x'.repeat(3_000), nested};
        }`});
      const comparison = await run("bounded-test-comparison", {mode: "test", entryPoint: "value",
        tests: [{args: ["input:" + "i".repeat(3_000)], expected: "expected:" + "e".repeat(3_000)}],
        code: `function value() {
          for (let index = 0; index < 45; index += 1) console.log(index + ':' + 'x'.repeat(700));
          return 'actual:' + 'a'.repeat(3_000);
        }`});
      const depth = await run("bounded-test-depth", {mode: "test", entryPoint: "value", tests: [{args: [], expected: 0}],
        code: `function value() {
          let record = {get tail() { console.log('deep getter called'); return 'deep-tail'; }};
          for (let index = 0; index < 8; index += 1) record = {child: record};
          return record;
        }`});
      const nodes = await run("bounded-test-nodes", {mode: "test", entryPoint: "value", tests: [{args: [], expected: 0}],
        code: `function value() {
          return Array.from({length: 12}, (_, row) =>
            Array.from({length: 12}, (_, column) => row === 11 ? 'last-row' : row * 12 + column));
        }`});
      const timeout = await run("timed-out-test", slow);
      const afterTimeout = document.querySelectorAll("iframe[sandbox]").length;
      return {logged, displayed, record, comparison, depth, nodes, timeout, afterTimeout};
    }, slow);
    assert.equal(reports.logged.status, "completed");
    assert.equal(reports.logged.message.length, 500, "oversized terminal report clips at the report cap");
    assert.match(reports.logged.message, /^0:x/);
    assert.equal(reports.logged.logs.length, 40);
    for (const [index, line] of reports.logged.logs.entries()) {
      assert.equal(line.length, 500, `log ${index} clips at the per-line cap`);
      assert.ok(line.startsWith(`${index}:x`), `captured log ${index} keeps its sequence`);
    }
    assert.equal(reports.displayed.status, "completed");
    assert.equal(reports.displayed.run?.actualText.length, 2_000, "return preview clips at the display cap");
    assert.match(reports.displayed.run.actualText, /^"data:x/);
    assert.equal(reports.record.requestId, "bounded-record-display");
    assert.equal(reports.record.status, "completed");
    assert.equal(reports.record.run?.inputText, '["custom"]');
    assert.equal(reports.record.run?.expectedText, undefined);
    assert.equal(reports.record.run?.matchesExpected, undefined);
    assert.equal(reports.record.run?.actualText.length, 2_000, "an unknown Run clips a record with an own constructor field");
    const preview = /^\{"constructor": null, "preview": "data:(function|undefined):x+$/.exec(reports.record.run.actualText);
    assert.ok(preview, "the ordinary record preview reaches the cap before the nested tail");
    assert.deepEqual(reports.record.logs, [], "previewing the record does not invoke the clipped tail's getter");
    t.diagnostic(`Worker Error.isError is ${preview[1]}`);
    const expectedLogs = Array.from({length: 40}, (_, index) => `${index}:${"x".repeat(500)}`.slice(0, 500));
    const clipped = checkWorkerTest(reports.comparison, "bounded-test-comparison", "Test 1 failed.", 0, 1, expectedLogs);
    for (const [field, prefix] of [["inputText", /^\["input:i/], ["expectedText", /^"expected:e/], ["actualText", /^"actual:a/]]) {
      assert.match(clipped[field], prefix, `${field} preserves the distinguishable start of its value`);
      assert.match(clipped[field], /\[Truncated\]/, `${field} explicitly marks missing text within the cap`);
    }
    assert.ok(JSON.stringify(reports.comparison).length <= 30_000, "the result remains within the existing total budget");
    const depth = checkWorkerTest(reports.depth, "bounded-test-depth", "Test 1 failed.", 0, 1);
    assert.match(depth.actualText, /^\{"child".*\[Truncated\]/, "a compact but deeply nested result stops at the preview depth limit");
    assert.doesNotMatch(depth.actualText, /tail/, "the deep getter remains beyond the preview depth");
    const nodes = checkWorkerTest(reports.nodes, "bounded-test-nodes", "Test 1 failed.", 0, 1);
    assert.match(nodes.actualText, /^\[\[0, *1/);
    assert.match(nodes.actualText, /\[Truncated\]/, "the display node budget applies even before the text cap");
    assert.doesNotMatch(nodes.actualText, /last-row/, "the node-limited preview cannot reach the last row");
    assert.deepEqual(reports.timeout, {requestId: "timed-out-test", status: "timeout", message: "Execution timed out.", logs: []});
    assert.equal(reports.afterTimeout, 0);
    const cancelled = await cancelStartedWorker(page, {requestId: "cancelled-test", ...slow});
    assert.deepEqual(cancelled, {requestId: "cancelled-test", status: "cancelled", message: "Run cancelled.", logs: []});
    const fresh = await page.evaluate(request => window.runContractTask(request), {
      ...slow, requestId: "fresh-after-cancel", code: "function value() { return 1; }",
    });
    checkWorkerTest(fresh, "fresh-after-cancel", "All tests passed: 1/1", 1, 1);
  });

  await withPublicTask("Count Character Frequencies", async page => {
    await setPublicEditor(page, "ct-js-05", `function charFrequency() { ${finiteDelay} return null; }`);
    await page.getByRole("button", {name: "Test solution", exact: true}).click();
    const panel = page.getByRole("tabpanel", {name: "Tests", exact: true});
    await panel.getByText("Running code…", {exact: true}).waitFor({state: "visible"});
    const frame = page.locator("iframe[sandbox]");
    await frame.waitFor({state: "attached"});
    assert.deepEqual(await frame.evaluate(node => [...node.sandbox]), ["allow-scripts"]);
    await page.waitForFunction(() => document.querySelector("iframe[sandbox]")?.contentDocument === null);
    assert.deepEqual(await gradePublicTask(page, "ct-js-05", `function charFrequency(text) {
      const counts = {};
      for (const char of text) counts[char] = (counts[char] ?? 0) + 1;
      return counts;
    }`), passingTwoFixtures);
    await frame.waitFor({state: "detached"});
    await page.waitForTimeout(1_800);
    assert.equal(await panel.locator("pre").innerText(), "All tests passed: 2/2", "the superseded Test cannot replace the fresh terminal result after its timeout window");
    assert.equal(await panel.getByText("Passed: 2/2", {exact: true}).count(), 1);
  });
});

const reverseList = `function reverseList(nodes, head) {
  const copy = nodes.map(node => ({...node}));
  let previous = null;
  for (let current = head; current !== null;) {
    const next = copy[current].next;
    copy[current].next = previous;
    previous = current;
    current = next;
  }
  return {nodes: copy, head: previous};
}`;

const inputChangedFirst = {status: "Stopped at the first failing test", message: "Test 1 failed: input was modified.", counts: ["Passed: 0/2"]};

test("CatTasks Test rejects input mutation on the published Reverse Linked List fixture", {timeout: 45_000}, async () => {
  const mutating = reverseList.replace("return {nodes:", "if (head !== null) nodes[head].next = null; return {nodes:");
  const wrong = "function reverseList() { return null; }";
  const both = "function reverseList(nodes, head) { if (head !== null) nodes[head].next = null; return null; }";
  await withPublicTask("Reverse Linked List", async page => {
    assert.deepEqual(await gradePublicTask(page, "ct-js-36", reverseList), passingTwoFixtures);
    assert.deepEqual(await gradePublicTask(page, "ct-js-36", mutating), inputChangedFirst);
    const originalInput = [[{value: 1, next: 1}, {value: 2, next: null}], 0];
    assert.deepEqual(JSON.parse(await page.getByLabel("Arguments JSON array", {exact: true}).inputValue()), originalInput);
    await page.getByLabel("User JavaScript code").focus();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    const panel = page.getByRole("tabpanel", {name: "Tests", exact: true});
    await panel.getByText("Run completed", {exact: true}).waitFor({state: "visible"});
    await panel.getByText("Matches expected result", {exact: true}).waitFor({state: "visible"});
    const input = panel.locator("dl > div").filter({has: page.getByText("Input", {exact: true})}).locator("dd");
    assert.deepEqual(JSON.parse(await input.innerText()), originalInput, "Run operates on the original published input after the failed Test");
    assert.deepEqual(await gradePublicTask(page, "ct-js-36", wrong), {
      status: "Stopped at the first failing test", message: "Test 1 failed.", counts: ["Passed: 0/2"],
    }, "a wrong result alone has no input-mutation reason");
    assert.deepEqual(await gradePublicTask(page, "ct-js-36", both), inputChangedFirst,
      "input mutation is visible before a simultaneous result mismatch");
  });
});

const countIslands = `function countIslands(grid) {
  const remaining = grid.map(row => row.split(''));
  let count = 0;
  for (let row = 0; row < remaining.length; row++) {
    for (let column = 0; column < remaining[row].length; column++) {
      if (remaining[row][column] !== '1') continue;
      count++;
      const stack = [[row, column]];
      while (stack.length > 0) {
        const [y, x] = stack.pop();
        if (remaining[y]?.[x] !== '1') continue;
        remaining[y][x] = '0';
        stack.push([y - 1, x], [y + 1, x], [y, x - 1], [y, x + 1]);
      }
    }
  }
  return count;
}`;

test("CatTasks Test rejects input mutation on the published Number of Islands fixture", {timeout: 45_000}, async () => {
  const mutating = countIslands.replace("return count;", "if (count === 0 && grid.length > 0) grid[0] = '1'; return count;");
  await withPublicTask("Number of Islands", async page => {
    assert.deepEqual(await gradePublicTask(page, "ct-js-49", countIslands), passingTwoFixtures);
    assert.deepEqual(await gradePublicTask(page, "ct-js-49", mutating), {
      status: "Stopped at the first failing test", message: "Test 2 failed: input was modified.", counts: ["Passed: 1/2"],
    }, "the nonempty islands fixture passes and the unchanged numeric answer cannot hide overwriting the all-water row");
  });
});

test("CatTasks worker preserves each opted-in Test fixture and leaves Run unchanged", {timeout: 45_000}, async () => {
  await withWorker(async page => {
    const runFixture = [{args: ["change", {bounds: [[1, 3]], marker: true}], expected: 7}];
    const slowCode = `function value(label, options) { options.marker = false; ${finiteDelay} return 7; }`;
    const results = await page.evaluate(async ({mergeIntervals, countIslands, runFixture, slowCode}) => {
      const test = (requestId, code, tests, options = {preserveInput: true}) => window.runContractTask({
        requestId, mode: "test", entryPoint: "value", code, tests, ...options,
      });
      const sameFixtures = [
        {args: ["keep", {bounds: [[1, 3]], marker: true}], expected: 7},
        {args: ["change", {bounds: [[1, 3]], marker: true}], expected: 7},
        {args: ["unreached", {bounds: [[1, 3]], marker: true}], expected: 7},
      ];
      const secondArg = `function value(label, options) {
        if (label === 'unreached') console.log('later fixture executed');
        if (label === 'change') options.bounds[0][1] = 9;
        return options.bounds[0][0] + 6;
      }`;
      const intervalFixture = [{args: [[[8, 10], [2, 6], [1, 3]]], expected: [[1, 6], [8, 10]]}];
      const intervalCode = mergeIntervals.replace("function mergeIntervals", "function value");
      const emptyGrid = [{args: [[]], expected: 0}];
      const altered = await test("changed-second-argument", secondArg, sameFixtures);
      const repeat = await test("repeat-before-original-run", secondArg, sameFixtures);
      const originalRun = await window.runContractTask({requestId: "original-positional-run", mode: "run",
        entryPoint: "value", code: secondArg, args: runFixture[0].args, tests: runFixture});
      return {
        altered, repeat, originalRun,
        isolated: await test("unchanged-repeated-fixtures", "function value(label, options) { return options.bounds[0][1] + 4; }", sameFixtures),
        restored: await test("restored-json-record", `function value(label, options) {
          const bounds = options.bounds.map(pair => [...pair]);
          options.bounds[0][1] = 9;
          delete options.bounds;
          options.bounds = bounds;
          return 7;
        }`, sameFixtures),
        order: await test("sort-in-place", intervalCode.replace("intervals.slice().sort", "intervals.sort"), intervalFixture),
        copiedSort: await test("sort-copy", intervalCode, intervalFixture),
        removed: await test("delete-input-property", "function value(label, options) { delete options.marker; return 7; }", runFixture),
        added: await test("add-input-property", "function value(label, options) { options.extra = null; return 7; }", runFixture),
        noArgs: await test("zero-arguments", "function value(...args) { return args.length; }", [{args: [], expected: 0}]),
        empty: await test("empty-grid", countIslands.replace("function countIslands", "function value"), emptyGrid),
        unmarked: await test("unmarked-mutation", secondArg, runFixture, {}),
        unmarkedWrong: await test("unmarked-mutation-wrong", `function value(label, options) {
          options.bounds[0][1] = 9;
          return 8;
        }`, runFixture, {}),
        crashed: await test("mutation-before-error", "function value(label, options) { options.marker = false; throw new Error('fixture failure'); }", runFixture),
        timedOut: await test("mutation-before-timeout", slowCode, runFixture),
      };
    }, {mergeIntervals, countIslands, runFixture, slowCode});
    for (const [result, requestId] of [[results.altered, "changed-second-argument"], [results.repeat, "repeat-before-original-run"]]) {
      const failure = checkWorkerTest(result, requestId, "Test 2 failed: input was modified.", 1, 3);
      assert.deepEqual(JSON.parse(failure.inputText), ["change", {bounds: [[1, 3]], marker: true}], "the original positional tuple survives an opted-in mutation");
      assert.deepEqual([failure.expectedText, failure.actualText], ["7", "7"], "equal answers do not conceal an opted-in mutation failure");
    }
    const unmarkedWrong = checkWorkerTest(results.unmarkedWrong, "unmarked-mutation-wrong", "Test 1 failed.", 0, 1);
    assert.deepEqual(JSON.parse(unmarkedWrong.inputText), ["change", {bounds: [[1, 3]], marker: true}], "an unmarked wrong answer still previews the pre-call input");
    assert.deepEqual([unmarkedWrong.expectedText, unmarkedWrong.actualText], ["7", "8"]);
    assert.equal(results.originalRun.status, "completed");
    assert.deepEqual(JSON.parse(results.originalRun.run?.inputText), ["change", {bounds: [[1, 3]], marker: true}]);
    assert.deepEqual([results.originalRun.run?.actualText, results.originalRun.run?.expectedText, results.originalRun.run?.matchesExpected], ["7", "7", true]);
    checkWorkerTest(results.isolated, "unchanged-repeated-fixtures", "All tests passed: 3/3", 3, 3);
    checkWorkerTest(results.restored, "restored-json-record", "All tests passed: 3/3", 3, 3);
    checkWorkerTest(results.order, "sort-in-place", "Test 1 failed: input was modified.", 0, 1);
    checkWorkerTest(results.removed, "delete-input-property", "Test 1 failed: input was modified.", 0, 1);
    checkWorkerTest(results.added, "add-input-property", "Test 1 failed: input was modified.", 0, 1);
    for (const [result, name] of [[results.copiedSort, "sort-copy"], [results.noArgs, "zero-arguments"], [results.empty, "empty-grid"], [results.unmarked, "unmarked-mutation"]]) {
      checkWorkerTest(result, name, "All tests passed: 1/1", 1, 1);
    }
    assert.deepEqual(results.crashed, {requestId: "mutation-before-error", status: "runtime-error", message: "Runtime error: fixture failure", logs: []});
    assert.deepEqual(results.timedOut, {requestId: "mutation-before-timeout", status: "timeout", message: "Execution timed out.", logs: []});
    const preservingTest = {mode: "test", entryPoint: "value", tests: runFixture, preserveInput: true};
    const startupPreamble = "const readyAt = performance.now() + 350; while (performance.now() < readyAt) {}";
    const cancelled = await cancelStartedWorker(page, {...preservingTest, requestId: "preserving-test-aborted", code: slowCode}, startupPreamble);
    assert.deepEqual(cancelled, {requestId: "preserving-test-aborted", status: "cancelled", message: "Run cancelled.", logs: []});
    const fresh = await page.evaluate(request => window.runContractTask(request), {
      ...preservingTest, requestId: "fresh-preserving-test", code: "function value(label, options) { return options.bounds[0][1] + 4; }",
    });
    checkWorkerTest(fresh, "fresh-preserving-test", "All tests passed: 1/1", 1, 1);
  });
});

test("CatTasks Test still accepts mutation on an unmarked published task", {timeout: 45_000}, async () => {
  await withPublicTask("Remove Duplicates from an Array", async page => {
    assert.deepEqual(await gradePublicTask(page, "ct-js-04", `function removeDuplicates(values) {
      const unique = [...new Set(values)];
      values.splice(0, values.length);
      return unique;
    }`), passingTwoFixtures);
  });
});

test("CatTasks executes Test and Run through a browser-isolated runner with terminal outcomes and recovery", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const probeRequests = [];
  const probeFailures = [];
  const probeResponses = [];
  const catalogRequests = [];
  page.on("console", message => {
    if (message.type() !== "error") return;
    const text = message.text();
    consoleErrors.push(text);
  });
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("request", request => {
    if (request.url() === networkProbeUrl) probeRequests.push(request.url());
  });
  page.on("requestfailed", request => { if (request.url() === networkProbeUrl) probeFailures.push(request.failure()); });
  page.on("response", response => { if (response.url() === networkProbeUrl) probeResponses.push(response.status()); });
  await context.route("**/task-catalog.v1.json", route => {
    catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
    return route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
  });

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200);
    const testButton = page.getByRole("button", {name: "Test solution"});
    const runButton = page.getByRole("button", {name: "Run Code"});
    await assert.doesNotReject(testButton.waitFor({state: "visible", timeout: 10_000}));
    await assert.doesNotReject(runButton.waitFor({state: "visible", timeout: 10_000}));
    await page.getByLabel("User JavaScript code").waitFor({state: "visible", timeout: 10_000});
    await page.waitForTimeout(1_500);
    assert.deepEqual(catalogRequests, [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`], "the runner scenario receives one inert canonical catalogue GET");

    const directBoundary = await page.evaluate(async ({runnerSource, catalogSource}) => {
      const catalogModule = {exports: {}};
      new Function("exports", "module", "require", catalogSource)(catalogModule.exports, catalogModule, request => {
        throw new Error(`unexpected catalog dependency: ${request}`);
      });
      const runnerModule = {exports: {}};
      new Function("exports", "module", "require", runnerSource)(runnerModule.exports, runnerModule, request => {
        if (request === "../catalog/taskCatalog") return catalogModule.exports;
        throw new Error(`unexpected runner dependency: ${request}`);
      });
      const {runIsolatedTask} = runnerModule.exports;
      const run = (request, signal) => runIsolatedTask(request, signal);
      const typed = await run({requestId: "typed-contract", mode: "test", code: "function echo(...values) { return values; }", entryPoint: "echo", tests: [{args: [], expected: []}, {args: [true, {nested: [0, false]}, "line\\n\\\"quote\\\"", null, 0], expected: [true, {nested: [0, false]}, "line\\n\\\"quote\\\"", null, 0]}]});
      const invalid = await Promise.all([
        run({requestId: "nan", mode: "test", code: "function value() { return NaN; }", entryPoint: "value", tests: [{args: [], expected: null}]}),
        run({requestId: "sparse", mode: "test", code: "function value() { return new Array(1); }", entryPoint: "value", tests: [{args: [], expected: [null]}]}),
        run({requestId: "undefined-field", mode: "test", code: "function value() { return {a: undefined}; }", entryPoint: "value", tests: [{args: [], expected: {}}]}),
        run({requestId: "coercion", mode: "test", code: "function value() { return 1; }", entryPoint: "value", tests: [{args: [], expected: "1"}]}),
        run({requestId: "mutated-object-is", mode: "test", code: "Object.is = () => true; function value() { return 1; }", entryPoint: "value", tests: [{args: [], expected: 2}]}),
        run({requestId: "mutated-post-message", mode: "test", code: "const report = self.postMessage; self.postMessage = result => report({...result, status: 'completed'}); function value() { return 1; }", entryPoint: "value", tests: [{args: [], expected: 2}]}),
      ]);
      const namedRuns = await Promise.all([
        run({requestId: "named-known", mode: "run", code: "function echo(value) { return `named:${value}`; }", entryPoint: "echo", args: ["first"], tests: [{args: ["first"], expected: "first"}]}),
        run({requestId: "named-custom", mode: "run", code: "function echo(value) { return `named:${value}`; }", entryPoint: "echo", args: ["custom"], tests: [{args: ["first"], expected: "first"}]}),
      ]);
      const nested = (() => { let value = 0; for (let index = 0; index < 13; index += 1) value = [value]; return value; })();
      const tooManyNodes = Array.from({length: 6}, () => Array.from({length: 100}, (_, index) => index));
      const badPrototype = Object.create({inherited: true}); badPrototype.value = "inert";
      let invalidFrames = 0;
      const frameObserver = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) if (node instanceof HTMLIFrameElement && node.sandbox.contains("allow-scripts")) invalidFrames += 1;
      });
      frameObserver.observe(document.body, {childList: true, subtree: true});
      const rejectedRunInputs = await Promise.all([
        run({requestId: "run-missing-entry-point", mode: "run", code: "function echo(value) { return value; }", entryPoint: "", args: ["missing"], tests: [{args: [], expected: null}]}),
        run({requestId: "run-non-array", mode: "run", code: "function echo(value) { return value; }", entryPoint: "echo", args: "not-an-array", tests: [{args: [], expected: null}]}),
        run({requestId: "run-overlong", mode: "run", code: "function echo(value) { return value; }", entryPoint: "echo", args: ["x".repeat(12_001)], tests: [{args: [], expected: null}]}),
        run({requestId: "run-too-deep", mode: "run", code: "function echo(value) { return value; }", entryPoint: "echo", args: [nested], tests: [{args: [], expected: null}]}),
        run({requestId: "run-too-many-nodes", mode: "run", code: "function echo(value) { return value; }", entryPoint: "echo", args: [tooManyNodes], tests: [{args: [], expected: null}]}),
        run({requestId: "run-too-many-entries", mode: "run", code: "function echo(value) { return value; }", entryPoint: "echo", args: [Array.from({length: 101}, (_, index) => index)], tests: [{args: [], expected: null}]}),
        run({requestId: "run-nonfinite", mode: "run", code: "function echo(value) { return value; }", entryPoint: "echo", args: [Number.NaN], tests: [{args: [], expected: null}]}),
        run({requestId: "run-bad-prototype", mode: "run", code: "function echo(value) { return value; }", entryPoint: "echo", args: [badPrototype], tests: [{args: [], expected: null}]}),
      ]);
      await new Promise(resolve => setTimeout(resolve, 0));
      frameObserver.disconnect();
      const controller = new AbortController(); controller.abort();
      const cancelled = await run({requestId: "pre-aborted", mode: "run", code: "console.log('must-not-run')"}, controller.signal);
      return {typed, invalid, namedRuns, rejectedRunInputs, invalidFrames, cancelled, frames: document.querySelectorAll("iframe[sandbox]").length};
    }, {runnerSource: runnerCommonJs, catalogSource: catalogCommonJs});
    assert.equal(directBoundary.typed.status, "completed");
    assert.deepEqual(directBoundary.invalid.map(result => result.status), ["test-failed", "test-failed", "test-failed", "test-failed", "test-failed", "test-failed"], "worker equality and terminal transport must reject wrong values even after submitted code replaces worker globals");
    assert.equal(directBoundary.cancelled.status, "cancelled");
    assert.equal(directBoundary.cancelled.message, "Run cancelled.", "a pre-aborted Run reports the approved terminal message");
    assert.deepEqual(
      directBoundary.namedRuns.map(result => ({status: result.status, actualText: result.run?.actualText, inputText: result.run?.inputText, expectedText: result.run?.expectedText, matchesExpected: result.run?.matchesExpected})),
      [
        {status: "completed", actualText: '"named:first"', inputText: '["first"]', expectedText: '"first"', matchesExpected: false},
        {status: "completed", actualText: '"named:custom"', inputText: '["custom"]', expectedText: undefined, matchesExpected: undefined},
      ],
      "a named Run returns its actual entry-point value separately from terminal Console text for the supplied positional values",
    );
    assert.deepEqual(
      directBoundary.rejectedRunInputs.map(result => result.status),
      ["runtime-error", "runtime-error", "runtime-error", "runtime-error", "runtime-error", "runtime-error", "runtime-error", "runtime-error"],
      "the runner rejects invalid positional values before it can create a sandbox",
    );
    assert.equal(directBoundary.rejectedRunInputs[0].message, "Invalid run arguments.", "a supplied positional Run without a valid entry point is rejected before frame creation");
    assert.equal(directBoundary.invalidFrames, 0, "invalid positional values never create a sandbox frame");
    assert.equal(directBoundary.frames, 0);

    await replaceEditor(page, helperSolution);
    await testButton.click();
    const passed = await readResult(page, /^All tests passed: 2\/2$/);
    assert.match(passed, /^All tests passed: 2\/2$/, "the helper-dependent task module must pass both typed catalog tests");

    await replaceEditor(page, "function race() { return null; }");
    await testButton.click();
    const failed = await readResult(page, /^Test 1 failed\.$/);
    assert.match(failed, /^Test 1 failed\.$/, "a wrong return value must report the failed test without duplicating structured counts");

    await replaceEditor(page, "function race() { throw new Error('runner failure'); }");
    await testButton.click();
    const runtimeError = await readResult(page, /^Runtime error: runner failure$/);
    assert.match(runtimeError, /^Runtime error: runner failure$/, "a thrown user error must report runtime failure rather than a failed assertion");

    await page.evaluate(() => { globalThis.__runnerParentConsole = console.log; });
    await replaceEditor(page, "function race() { globalThis.__runnerLeakProbe = 'worker-only'; console.log('runner-safe-log'); return null; }");
    await runButton.click();
    await page.getByRole("tabpanel", {name: "Tests", exact: true}).getByText("Run completed", {exact: true}).waitFor();
    await page.getByRole("tab", {name: "Console", exact: true}).click();
    const runOutput = await readResult(page, /runner-safe-log/);
    assert.match(runOutput, /runner-safe-log/, "Run Code must expose its isolated console output distinctly");
    assert.equal(await page.evaluate(() => globalThis.__runnerLeakProbe), undefined, "submitted code must not mutate the application global");
    assert.equal(await page.evaluate(() => console.log === globalThis.__runnerParentConsole), true, "submitted code must not replace the parent console");

    await replaceEditor(page, "function race() { return 42; }");
    await runButton.click();
    const returnedResults = page.getByRole("tabpanel", {name: "Tests", exact: true});
    await returnedResults.getByText("Run completed", {exact: true}).waitFor();
    assert.match(await returnedResults.innerText(), /\bActual\b[\s\S]*42/, "Run Code exposes its actual entry-point result in Results rather than Console");

    await replaceEditor(page, `function race() { try { const request = new XMLHttpRequest(); request.open("GET", ${JSON.stringify(networkProbeUrl)}, false); request.send(); console.log("network-unexpected"); } catch (error) { console.log("network-denied", error.name); } return null; }`);
    await runButton.click();
    await page.getByRole("tab", {name: "Console", exact: true}).click();
    const networkResult = await readResult(page, /network-denied NetworkError/);
    assert.match(networkResult, /network-denied NetworkError/, "the worker must observe a denied network request rather than a missing API");
    await page.waitForTimeout(250);
    assert.deepEqual(probeResponses, [], "the untrusted worker must not receive a network response");
    assert.deepEqual(probeRequests, [networkProbeUrl], "the uniquely identified worker attempt must be observed for this CSP scenario");
    assert.equal(probeFailures.length, 1, "the uniquely identified worker attempt must fail exactly once");
    assert.ok(["csp", "net::ERR_BLOCKED_BY_CSP"].includes(probeFailures[0]?.errorText), "the uniquely identified worker attempt must fail specifically at the CSP boundary, not DNS or a generic transport error");

    await replaceEditor(page, "function race() { while (true) {} }");
    await runButton.click();
    await page.evaluate(() => window.postMessage({requestId: "forged", status: "completed", message: "forged", logs: []}, "*"));
    const frame = page.locator("iframe[sandbox]");
    await frame.waitFor({state: "attached", timeout: 5_000});
    const sandbox = await frame.evaluate(element => ({allowScripts: element.sandbox.contains("allow-scripts"), allowSameOrigin: element.sandbox.contains("allow-same-origin"), opaqueDocument: element.contentDocument === null}));
    assert.deepEqual(sandbox, {allowScripts: true, allowSameOrigin: false, opaqueDocument: true}, "the active worker host must be an opaque scripts-only iframe");
    await frame.evaluate(element => element.contentWindow?.postMessage({type: "start", nonce: "wrong-nonce", requestId: "wrong-request", mode: "run", code: "throw new Error('forged')"}, "*"));
    const timeout = await readResult(page, /^Execution timed out\.$/);
    assert.match(timeout, /^Execution timed out\.$/, "a non-terminating program must report the timeout terminal state");
    assert.notEqual(timeout, "forged", "a malformed message from the wrong source must not replace the active result");

    await replaceEditor(page, "function race() { console.log('fresh-after-timeout'); return null; }");
    await runButton.click();
    await page.getByRole("tab", {name: "Console", exact: true}).click();
    const recovered = await readResult(page, /fresh-after-timeout/);
    assert.match(recovered, /fresh-after-timeout/, "a fresh valid run must succeed after timeout cleanup");

    await replaceEditor(page, "function race() { while (true) {} }");
    await testButton.click();
    await replaceEditor(page, helperSolution);
    await testButton.click();
    const afterEdit = await readResult(page, /^All tests passed: 2\/2$/);
    assert.match(afterEdit, /^All tests passed: 2\/2$/, "an old result must not overwrite the newer edited program result");

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks isolates Product Except Self grading across published zero cases", {timeout: 30_000}, async () => {
  const publishedCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "public", "task-catalog.v1.json"), "utf8"));
  const task = publishedCatalog.tasks.find(candidate => candidate.id === "ct-js-32");
  assert.ok(task, "the published Product Except Self task must be available");
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const requestFailures = [];
  const httpFailures = [];
  const catalogRequests = [];
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("requestfailed", request => requestFailures.push({url: request.url(), error: request.failure()?.errorText ?? null}));
  page.on("response", response => { if (response.status() >= 400) httpFailures.push({url: response.url(), status: response.status()}); });
  page.on("request", request => { if (new URL(request.url()).pathname === "/task-catalog.v1.json") catalogRequests.push(request.method()); });

  try {
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response.status(), 200, "the public application route responds");
    await page.getByLabel("User JavaScript code").waitFor({state: "visible", timeout: 10_000});
    const results = await page.evaluate(async ({runnerSource, catalogSource, task}) => {
      const catalogModule = {exports: {}};
      new Function("exports", "module", "require", catalogSource)(catalogModule.exports, catalogModule, request => {
        throw new Error(`unexpected catalog dependency: ${request}`);
      });
      const runnerModule = {exports: {}};
      new Function("exports", "module", "require", runnerSource)(runnerModule.exports, runnerModule, request => {
        if (request === "../catalog/taskCatalog") return catalogModule.exports;
        throw new Error(`unexpected runner dependency: ${request}`);
      });
      const {runIsolatedTask} = runnerModule.exports;
      const run = (requestId, code) => runIsolatedTask({requestId, mode: "test", code, entryPoint: task.entryPoint, tests: task.tests});
      const correct = await run("product-correct", "function productExceptSelf(numbers) { return numbers.map((_, index) => numbers.reduce((product, number, otherIndex) => otherIndex === index ? product : product * number, 1)); }");
      const divisionOnly = await run("product-division", "function productExceptSelf(numbers) { const total = numbers.reduce((product, number) => product * number, 1); return numbers.map(number => total / number); }");
      const singleZeroOnly = await run("product-single-zero", "function productExceptSelf(numbers) { const zeroCount = numbers.filter(number => number === 0).length; const total = numbers.reduce((product, number) => product * number, 1); const nonZeroProduct = numbers.reduce((product, number) => number === 0 ? product : product * number, 1); return numbers.map(number => zeroCount === 0 ? total / number : number === 0 ? nonZeroProduct : 0); }");
      return {correct, divisionOnly, singleZeroOnly, frames: document.querySelectorAll("iframe[sandbox]").length};
    }, {runnerSource: runnerCommonJs, catalogSource: catalogCommonJs, task});

    assert.equal(task.tests.length, 5, "the published task supplies all five grading cases");
    assert.deepEqual(results.correct, {requestId: "product-correct", status: "completed", message: "All tests passed: 5/5", logs: [], passedCount: 5, totalTests: 5}, "a correct array implementation passes every published Product Except Self case");
    const firstZero = checkWorkerTest(results.divisionOnly, "product-division", "Test 4 failed.", 3, 5);
    assert.deepEqual(JSON.parse(firstZero.inputText), [[0, 2]], "the first zero case rejects division-only code on the first zero tuple");
    assert.deepEqual(JSON.parse(firstZero.expectedText), [2, 0]);
    assert.match(firstZero.actualText, /\[Unsupported\]/, "the non-JSON quotient cannot resemble the expected numeric array");
    const multipleZeros = checkWorkerTest(results.singleZeroOnly, "product-single-zero", "Test 5 failed.", 4, 5);
    assert.deepEqual(JSON.parse(multipleZeros.inputText), [[0, 0, 2]], "the multiple-zero case rejects code that only handles one zero");
    assert.deepEqual(JSON.parse(multipleZeros.expectedText), [0, 0, 0]);
    assert.deepEqual(JSON.parse(multipleZeros.actualText), [2, 2, 0]);
    assert.equal(results.frames, 0, "each direct isolated runner attempt removes its sandbox frame");
    assert.deepEqual(catalogRequests, ["GET"], "the public page performs one catalogue request before the direct runner checks");
    assert.deepEqual({consoleErrors, pageErrors, requestFailures, httpFailures}, {consoleErrors: [], pageErrors: [], requestFailures: [], httpFailures: []}, "the published runner regression has clean browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});
