import {isTaskEntryPoint, type JsonValue, type TaskTestCase} from '../catalog/taskCatalog';

const RUN_TIMEOUT_MS = 1_500;
const PARENT_GRACE_MS = 200;
const FAILURE_PREVIEW_TIMEOUT_MS = 100;
const PREVIEW_UNAVAILABLE = 'Preview unavailable';
const MAX_JSON_TEXT_LENGTH = 12_000;
const MAX_JSON_DEPTH = 12;
const MAX_JSON_NODES = 500;
const MAX_JSON_ENTRIES = 100;
const MAX_LOGS = 40;
const MAX_LOG_LENGTH = 500;
const MAX_MESSAGE_LENGTH = 2_000;
const MAX_DISPLAY_LENGTH = 2_000;
const MAX_RESULT_LENGTH = 30_000;

type LegacyRunRequest = { readonly requestId: string; readonly mode: 'run'; readonly code: string; readonly entryPoint?: undefined; readonly args?: undefined; readonly tests?: undefined; };
type PositionalRunRequest = { readonly requestId: string; readonly mode: 'run'; readonly code: string; readonly entryPoint: string; readonly args: readonly JsonValue[]; readonly tests: readonly TaskTestCase[]; };
type TestRequest = { readonly requestId: string; readonly mode: 'test'; readonly code: string; readonly entryPoint?: string; readonly tests?: readonly TaskTestCase[]; readonly preserveInput?: true; };

export type IsolatedTaskRequest = LegacyRunRequest | PositionalRunRequest | TestRequest;
export type TaskRunArgumentsResult = { readonly ok: true; readonly args: readonly JsonValue[] } | { readonly ok: false; readonly message: string };
export type RunDetail = Readonly<{ inputText: string; actualText?: string; expectedText?: string; matchesExpected?: boolean; durationMs: number }>;
type TestFailureDetail = Readonly<{ testNumber: number; inputText: string; expectedText: string; actualText: string }>;
export type IsolatedTaskResult = { readonly requestId: string; readonly status: 'completed' | 'test-failed' | 'runtime-error' | 'timeout' | 'cancelled'; readonly message: string; readonly logs: readonly string[]; readonly passedCount?: number; readonly totalTests?: number; readonly run?: RunDetail; readonly failure?: TestFailureDetail; };
type WorkerResult = IsolatedTaskResult & { readonly nonce: string; readonly type?: 'test-failure-graded' };
type FailurePreviewMessage = Readonly<{ type: 'test-failure-preview'; nonce: string; requestId: string; actualText: string }>;
type GradedFailureCheckpoint = Readonly<{
    result: WorkerResult & { readonly failure: TestFailureDetail };
    previewDeadline: number;
}>;

function newToken(): string { return crypto.randomUUID(); }

function isBoundedJsonValue(value: unknown, depth = 0, nodes = {count: 0}): value is JsonValue {
    if (depth > MAX_JSON_DEPTH || ++nodes.count > MAX_JSON_NODES) return false;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) return value.length <= MAX_JSON_ENTRIES && Object.keys(value).length === value.length &&
        value.every(item => isBoundedJsonValue(item, depth + 1, nodes));
    if (!value || typeof value !== 'object') return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if (Object.getOwnPropertySymbols(value).length > 0) return false;
    const descriptors = Object.values(Object.getOwnPropertyDescriptors(value));
    return descriptors.length <= MAX_JSON_ENTRIES && descriptors.every(descriptor =>
        descriptor.enumerable && 'value' in descriptor && isBoundedJsonValue(descriptor.value, depth + 1, nodes));
}

/** Validates one Run value and measures its compact JSON in UTF-16 code units. */
export function isBoundedCompactJsonValue(value: unknown): value is JsonValue {
    return isBoundedJsonValue(value) && JSON.stringify(value).length <= MAX_JSON_TEXT_LENGTH;
}

function isBoundedRunArguments(value: unknown): value is readonly JsonValue[] {
    return Array.isArray(value) && isBoundedCompactJsonValue(value);
}

export function parseTaskRunArguments(text: string): TaskRunArgumentsResult {
    if (text.length > MAX_JSON_TEXT_LENGTH) return {ok: false, message: 'Arguments must be a smaller JSON array.'};
    try {
        const value: unknown = JSON.parse(text);
        if (!isBoundedRunArguments(value)) return {ok: false, message: 'Arguments must be a bounded JSON array.'};
        return {ok: true, args: value};
    } catch {
        return {ok: false, message: 'Arguments must be valid JSON array syntax.'};
    }
}

function isBoundedText(value: unknown, maxLength: number): value is string { return typeof value === 'string' && value.length <= maxLength; }

function isBoundedRunDetail(value: unknown): value is RunDetail {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const detail = value as Partial<RunDetail>;
    if (!isBoundedText(detail.inputText, MAX_DISPLAY_LENGTH) || typeof detail.durationMs !== 'number' || !Number.isInteger(detail.durationMs) || detail.durationMs < 0 || detail.durationMs > RUN_TIMEOUT_MS) return false;
    if (detail.actualText !== undefined && !isBoundedText(detail.actualText, MAX_DISPLAY_LENGTH)) return false;
    if (detail.expectedText !== undefined && !isBoundedText(detail.expectedText, MAX_DISPLAY_LENGTH)) return false;
    return detail.matchesExpected === undefined || typeof detail.matchesExpected === 'boolean';
}

function isBoundedFailureDetail(value: unknown, testNumber: number): value is TestFailureDetail {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const detail = value as Partial<TestFailureDetail>;
    return detail.testNumber === testNumber && isBoundedText(detail.inputText, MAX_DISPLAY_LENGTH) &&
        isBoundedText(detail.expectedText, MAX_DISPLAY_LENGTH) && isBoundedText(detail.actualText, MAX_DISPLAY_LENGTH);
}

function resultTextSize(message: string, logs: readonly string[], detail?: RunDetail | TestFailureDetail): number {
    return message.length + logs.reduce((total, log) => total + log.length, 0) +
        (detail?.inputText.length ?? 0) + (detail?.expectedText?.length ?? 0) + (detail?.actualText?.length ?? 0);
}

function isWorkerResult(value: unknown, nonce: string, requestId: string, expectedTestCount?: number, expectsRunDetail = false): value is WorkerResult {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const result = value as Partial<WorkerResult>;
    if (result.nonce !== nonce || result.requestId !== requestId || !['completed', 'test-failed', 'runtime-error', 'timeout'].includes(result.status ?? '') || !isBoundedText(result.message, MAX_MESSAGE_LENGTH) || !Array.isArray(result.logs) || result.logs.length > MAX_LOGS || !result.logs.every(log => isBoundedText(log, MAX_LOG_LENGTH))) return false;
    const hasPassedCount = result.passedCount !== undefined;
    const hasTotalTests = result.totalTests !== undefined;
    if (hasPassedCount !== hasTotalTests) return false;
    const passedCount = result.passedCount;
    const totalTests = result.totalTests;
    if (hasPassedCount) {
        if (typeof passedCount !== 'number' || typeof totalTests !== 'number' ||
            !Number.isInteger(passedCount) || passedCount < 0 ||
            !Number.isInteger(totalTests) || totalTests < 1 ||
            totalTests !== expectedTestCount || passedCount > totalTests) return false;
    }
    if (expectedTestCount !== undefined && (result.status === 'completed' || result.status === 'test-failed') &&
        (result.passedCount === undefined || result.totalTests === undefined)) return false;
    if (result.status === 'test-failed') {
        if (result.type !== 'test-failure-graded' || typeof passedCount !== 'number' || typeof totalTests !== 'number' ||
            passedCount >= totalTests || !isBoundedFailureDetail(result.failure, passedCount + 1)) return false;
    } else if (result.type !== undefined || result.failure !== undefined) return false;
    if (result.status === 'completed' && hasPassedCount && passedCount !== totalTests) return false;
    if (result.status !== 'completed' && result.status !== 'test-failed' && hasPassedCount) return false;
    if (result.run !== undefined && !isBoundedRunDetail(result.run)) return false;
    if (result.run && ((result.run.expectedText === undefined && result.run.matchesExpected !== undefined) ||
        (result.run.expectedText !== undefined && typeof result.run.matchesExpected !== 'boolean'))) return false;
    if (expectedTestCount !== undefined && result.run !== undefined) return false;
    if (expectedTestCount === undefined && (result.passedCount !== undefined || result.totalTests !== undefined)) return false;
    if (expectsRunDetail && result.status === 'completed' && result.run === undefined) return false;
    return resultTextSize(result.message, result.logs, result.run ?? result.failure) <= MAX_RESULT_LENGTH;
}

function projectWorkerResult(result: WorkerResult): IsolatedTaskResult {
    const run = result.run === undefined ? undefined : {
        inputText: result.run.inputText,
        durationMs: result.run.durationMs,
        ...(result.run.actualText === undefined ? {} : {actualText: result.run.actualText}),
        ...(result.run.expectedText === undefined ? {} : {expectedText: result.run.expectedText}),
        ...(result.run.matchesExpected === undefined ? {} : {matchesExpected: result.run.matchesExpected}),
    };
    return {
        requestId: result.requestId,
        status: result.status,
        message: result.message,
        logs: [...result.logs],
        ...(result.passedCount === undefined ? {} : {passedCount: result.passedCount, totalTests: result.totalTests}),
        ...(run === undefined ? {} : {run}),
        ...(result.failure === undefined ? {} : {failure: {
            testNumber: result.failure.testNumber,
            inputText: result.failure.inputText,
            expectedText: result.failure.expectedText,
            actualText: result.failure.actualText,
        }}),
    };
}

function readFailurePreview(value: unknown, nonce: string, requestId: string): string | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const preview = value as Partial<FailurePreviewMessage>;
    if (preview.type === 'test-failure-preview' && preview.nonce === nonce && preview.requestId === requestId &&
        isBoundedText(preview.actualText, MAX_DISPLAY_LENGTH)) return preview.actualText;
    return undefined;
}

function isReady(value: unknown, nonce: string, requestId: string): boolean {
    return Boolean(value && typeof value === 'object' && (value as {type?: unknown}).type === 'ready' && (value as {nonce?: unknown}).nonce === nonce && (value as {requestId?: unknown}).requestId === requestId);
}

function isPositionalRun(request: IsolatedTaskRequest): request is PositionalRunRequest {
    return request.mode === 'run' && typeof request.entryPoint === 'string' && isTaskEntryPoint(request.entryPoint) &&
        isBoundedRunArguments(request.args) &&
        Array.isArray(request.tests);
}

function sandboxDocument(nonce: string, requestId: string): string {
    const workerSource = `
const MAX_LOGS = ${MAX_LOGS}, MAX_LOG_LENGTH = ${MAX_LOG_LENGTH}, MAX_DISPLAY_LENGTH = ${MAX_DISPLAY_LENGTH}, MAX_DISPLAY_DEPTH = 5, MAX_DISPLAY_ENTRIES = 20, MAX_DISPLAY_NODES = 100;
const FAILURE_PREVIEW_TIMEOUT_MS = ${FAILURE_PREVIEW_TIMEOUT_MS}, PREVIEW_UNAVAILABLE = ${JSON.stringify(PREVIEW_UNAVAILABLE)};
self.onmessage = ({data}) => {
  const {nonce, requestId, mode, code, entryPoint, args, tests, preserveInput} = data || {}, logs = [];
  const postMessage = self.postMessage.bind(self), arrayIsArray = Array.isArray, numberIsFinite = Number.isFinite, numberIsNaN = Number.isNaN, ownKeys = Reflect.ownKeys, objectNames = Object.getOwnPropertyNames, objectDescriptor = Object.getOwnPropertyDescriptor, objectPrototypeOf = Object.getPrototypeOf, objectPrototype = Object.prototype, isPrototypeOf = Object.prototype.isPrototypeOf, reflectApply = Reflect.apply, arrayPush = Array.prototype.push, arrayMap = Array.prototype.map, arrayJoin = Array.prototype.join, arrayFind = Array.prototype.find, string = String, stringSlice = String.prototype.slice, jsonStringify = JSON.stringify, mathMin = Math.min, mathMax = Math.max, mathRound = Math.round, promisePrototype = Promise.prototype, errorConstructor = Error, set = Set, now = performance.now.bind(performance);
  const cloneArguments = self.structuredClone;
  const hasOwnProperty = Object.prototype.hasOwnProperty;
  const objectConstructor = Object, objectDefineProperty = Object.defineProperty;
  const promiseConstructor = Promise, promiseResolve = Promise.resolve, promiseThen = Promise.prototype.then;
  const setHas = Set.prototype.has, setAdd = Set.prototype.add, setDelete = Set.prototype.delete;
  const nonRecordBrandChecks = [Map.prototype.has, setHas, Date.prototype.getTime];
  const hasOwnValue = descriptor => reflectApply(hasOwnProperty, descriptor, ['value']);
  const text = value => { try { return reflectApply(stringSlice, string(value), [0, MAX_LOG_LENGTH]); } catch { return '[unprintable]'; } };
  const errorText = error => { try { return error && typeof error === 'object' && typeof error.message === 'string' ? reflectApply(stringSlice, error.message, [0, MAX_LOG_LENGTH]) : text(error); } catch { return 'Unknown error'; } };
  const hasRecordPrototype = value => {
    const prototype = objectPrototypeOf(value);
    return prototype === objectPrototype || prototype === null;
  };
  const hasNonRecordBrand = value => {
    for (let index = 0; index < nonRecordBrandChecks.length; index += 1) {
      try {
        reflectApply(nonRecordBrandChecks[index], value, []);
        return true;
      } catch {
        // This intrinsic rejected the receiver's brand.
      }
    }
    return false;
  };
  // Read data descriptors so comparing a solution result never calls its property getters.
  const equalDataProperty = (actual, expected, key, requireEnumerable) => {
    const actualProperty = objectDescriptor(actual, key), expectedProperty = objectDescriptor(expected, key);
    return actualProperty && expectedProperty && hasOwnValue(actualProperty) && hasOwnValue(expectedProperty) &&
      (!requireEnumerable || (actualProperty.enumerable && expectedProperty.enumerable)) &&
      equal(actualProperty.value, expectedProperty.value);
  };
  const equal = (actual, expected) => {
    const kind = typeof actual;
    if (kind !== typeof expected) return false;
    if (kind === 'number') return numberIsFinite(actual) && actual === expected;
    if (actual === null || expected === null || kind === 'string' || kind === 'boolean') return actual === expected;
    if (kind !== 'object') return false;
    const isArray = arrayIsArray(actual);
    if (isArray !== arrayIsArray(expected) || (!isArray && (!hasRecordPrototype(actual) || !hasRecordPrototype(expected)))) return false;
    const actualKeys = ownKeys(actual), expectedKeys = ownKeys(expected);
    if (actualKeys.length !== expectedKeys.length) return false;
    if (isArray) {
      const length = objectDescriptor(expected, 'length').value;
      if (objectDescriptor(actual, 'length').value !== length || actualKeys.length !== length + 1) return false;
      for (let index = 0; index < length; index += 1) {
        if (!equalDataProperty(actual, expected, index, false)) return false;
      }
      return true;
    }
    for (let index = 0; index < expectedKeys.length; index += 1) {
      const key = expectedKeys[index];
      if (typeof key !== 'string' || !equalDataProperty(actual, expected, key, true)) return false;
    }
    return !hasNonRecordBrand(actual) && !isNativePromise(actual);
  };
  const display = (value, forFailure = false) => {
    const uninspectable = forFailure ? PREVIEW_UNAVAILABLE : '[Uninspectable]';
    const unsupported = '[Unsupported]', truncated = '[Truncated]';
    const seen = new set(), state = {nodes: 0};
    const slice = (value, limit = MAX_DISPLAY_LENGTH) => reflectApply(stringSlice, value, [0, limit]);
    const quote = value => {
      const quoted = jsonStringify(slice(value));
      return forFailure && value.length > MAX_DISPLAY_LENGTH ? quoted + ' ' + truncated : quoted;
    };
    const bound = value => forFailure && value.length > MAX_DISPLAY_LENGTH
      ? slice(value, MAX_DISPLAY_LENGTH - truncated.length - 1) + ' ' + truncated
      : slice(value);
    const inspectProperty = (current, key, depth, requireEnumerable = false) => {
      const descriptor = objectDescriptor(current, key);
      if (!descriptor) return forFailure ? unsupported : 'undefined';
      if (requireEnumerable && !descriptor.enumerable) return unsupported;
      if (hasOwnValue(descriptor)) return inspect(descriptor.value, depth);
      if (forFailure) return unsupported;
      return descriptor.get ? '[Getter]' : '[Setter]';
    };
    const inspect = (current, depth) => {
      if (++state.nodes > MAX_DISPLAY_NODES) return truncated;
      if (current === undefined) return forFailure && depth > 0 ? unsupported : 'undefined';
      if (current === null) return 'null';
      const kind = typeof current;
      if (kind === 'string') return quote(current);
      if (kind === 'boolean') return current ? 'true' : 'false';
      if (kind === 'number') {
        if (forFailure && !numberIsFinite(current)) return unsupported;
        return numberIsNaN(current) ? 'NaN' : current === Infinity ? 'Infinity' : current === -Infinity ? '-Infinity' : string(current);
      }
      if (!forFailure && kind === 'bigint') return string(current) + 'n';
      if (!forFailure && kind === 'symbol') return '[Symbol]';
      if (!forFailure && kind === 'function') return '[Function]';
      if (kind !== 'object') return unsupported;
      const circular = forFailure ? reflectApply(setHas, seen, [current]) : seen.has(current);
      if (circular) return forFailure ? unsupported : '[Circular]';
      if (depth >= MAX_DISPLAY_DEPTH) return forFailure ? truncated : arrayIsArray(current) ? '[Array]' : '[Object]';
      if (forFailure) reflectApply(setAdd, seen, [current]);
      else seen.add(current);
      try {
        const values = [];
        const omitted = forFailure ? truncated : '…';
        if (arrayIsArray(current)) {
          const length = objectDescriptor(current, 'length').value, limit = mathMin(length, MAX_DISPLAY_ENTRIES);
          for (let index = 0; index < limit; index += 1) reflectApply(arrayPush, values, [inspectProperty(current, index, depth + 1)]);
          if (length > limit) reflectApply(arrayPush, values, [omitted]);
          if (forFailure && ownKeys(current).length > length + 1) reflectApply(arrayPush, values, [unsupported]);
          return '[' + reflectApply(arrayJoin, values, [', ']) + ']';
        }
        if (forFailure && (!hasRecordPrototype(current) || hasNonRecordBrand(current) || isNativePromise(current))) return unsupported;
        const names = forFailure ? ownKeys(current) : objectNames(current), limit = mathMin(names.length, MAX_DISPLAY_ENTRIES);
        for (let index = 0; index < limit; index += 1) {
          const name = names[index];
          if (forFailure && typeof name !== 'string') {
            reflectApply(arrayPush, values, [unsupported]);
            continue;
          }
          const label = forFailure ? quote(name) : jsonStringify(name);
          reflectApply(arrayPush, values, [label + ': ' + inspectProperty(current, name, depth + 1, forFailure)]);
        }
        if (names.length > limit) reflectApply(arrayPush, values, [omitted]);
        return '{' + reflectApply(arrayJoin, values, [', ']) + '}';
      } catch (error) {
        if (forFailure) throw error;
        return uninspectable;
      } finally {
        if (forFailure) reflectApply(setDelete, seen, [current]);
        else seen.delete(current);
      }
    };
    try { return bound(inspect(value, 0)); } catch { return uninspectable; }
  };
  const promiseThenErrorMessage = receiver => {
    try {
      reflectApply(promiseThen, receiver, []);
    } catch (error) {
      const message = objectDescriptor(error, 'message');
      if (message && hasOwnValue(message)) return message.value;
    }
  };
  // A primitive constructor makes then fail after the Promise brand check.
  // Engines may use the same diagnostic for both failures, so require distinct
  // native messages from this worker before using them to recognize the brand.
  const invalidPromiseConstructorMessage = (() => {
    const promise = reflectApply(promiseResolve, promiseConstructor, []);
    objectDefineProperty(promise, 'constructor', {value: null});
    const branded = promiseThenErrorMessage(promise);
    const unbranded = promiseThenErrorMessage({constructor: null});
    if (typeof branded === 'string' && branded && typeof unbranded === 'string' && unbranded && branded !== unbranded) {
      return branded;
    }
  })();
  const isNativePromise = value => {
    try {
      if (reflectApply(isPrototypeOf, promisePrototype, [value])) return true;
      if (value === null || typeof value !== 'object') return false;
      const prototype = objectPrototypeOf(value);
      if (prototype !== objectPrototype && prototype !== null) return false;
      const descriptor = objectDescriptor(value, 'constructor') ??
        (prototype === objectPrototype ? objectDescriptor(objectPrototype, 'constructor') : undefined);
      if (descriptor && !hasOwnValue(descriptor)) return false;
      const constructor = descriptor?.value;
      if (constructor === objectConstructor || (constructor !== null && typeof constructor === 'object')) {
        // Resolve returns a Promise with this constructor unchanged. For other receivers,
        // a noncallable constructor or Object fails before Resolve can read then.
        return reflectApply(promiseResolve, constructor, [value]) === value;
      }
      if (typeof constructor === 'function') return false;
      if (constructor !== undefined) {
        return invalidPromiseConstructorMessage !== undefined &&
          promiseThenErrorMessage(value) === invalidPromiseConstructorMessage;
      }
      // The intrinsic checks the brand first. An undefined constructor skips species
      // lookup, and neither handler forwards a value to the derived Promise.
      const ignore = () => undefined;
      reflectApply(promiseThen, value, [ignore, ignore]);
      return true;
    } catch { return false; }
  };
  const safeEqual = (actual, expected) => { try { return equal(actual, expected); } catch { return false; } };
  const report = (status, message, extra = {}) => postMessage({nonce, requestId, status, message: text(message), logs, ...extra});
  const capture = (...values) => { if (logs.length < MAX_LOGS) { const mapped = reflectApply(arrayMap, values, [text]); reflectApply(arrayPush, logs, [text(reflectApply(arrayJoin, mapped, [' ']))]); } };
  try {
    self.console = {log: capture, info: capture, warn: capture, error: capture, debug: capture};
    if (mode === 'run' && typeof entryPoint === 'string' && arrayIsArray(args) && arrayIsArray(tests)) {
      const known = reflectApply(arrayFind, tests, [test => test && arrayIsArray(test.args) && safeEqual(args, test.args)]), inputText = display(args), expectedText = known ? display(known.expected) : undefined;
      const entry = new Function('"use strict";\\n' + code + '\\nreturn typeof ' + entryPoint + ' === "function" ? ' + entryPoint + ' : undefined;')();
      if (typeof entry !== 'function') throw new errorConstructor('Entry point not found: ' + entryPoint);
      const startedAt = now(), actual = reflectApply(entry, undefined, args);
      if (isNativePromise(actual)) throw new errorConstructor('Async solutions are not supported.');
      const run = {inputText, actualText: display(actual), durationMs: mathMax(0, mathRound(now() - startedAt))};
      if (known) { run.expectedText = expectedText; run.matchesExpected = safeEqual(actual, known.expected); }
      report('completed', known && run.matchesExpected === false ? 'Result does not match the known fixture.' : 'Run completed.', {run}); return;
    }
    const entry = typeof entryPoint === 'string' ? new Function('"use strict";\\n' + code + '\\nreturn typeof ' + entryPoint + ' === "function" ? ' + entryPoint + ' : undefined;')() : undefined;
    if (mode === 'run') { const returnValue = new Function('"use strict";\\n' + code)(), logsText = logs.length ? reflectApply(arrayJoin, logs, ['\\n']) : '', returnText = returnValue === undefined ? '' : 'Return value: ' + text(returnValue); report('completed', logsText && returnText ? logsText + '\\n' + returnText : logsText || returnText || 'Code executed.'); return; }
    if (typeof entry !== 'function') throw new errorConstructor('Entry point not found: ' + entryPoint);
    // Keep the original tuples for feedback without changing the arguments graded by unmarked Tests.
    const originalTests = preserveInput === true ? tests : reflectApply(cloneArguments, self, [tests]);
    let passedCount = 0;
    for (let index = 0; index < tests.length; index += 1) {
      const test = tests[index];
      // Keep the fixture as a snapshot and compare the JSON argument state at synchronous return.
      const testArgs = preserveInput === true ? reflectApply(cloneArguments, self, [test.args]) : test.args;
      const actual = reflectApply(entry, undefined, testArgs);
      if (isNativePromise(actual)) throw new errorConstructor('Async solutions are not supported.');
      const inputChanged = preserveInput === true && !safeEqual(testArgs, test.args);
      if (inputChanged || !safeEqual(actual, test.expected)) {
        const reason = inputChanged ? ' failed: input was modified.' : ' failed.';
        const testNumber = index + 1, original = originalTests[index];
        const failure = {testNumber, inputText: display(original.args, true), expectedText: display(original.expected, true), actualText: PREVIEW_UNAVAILABLE};
        // Preserve the grade outside the worker before inspecting the learner's return value.
        report('test-failed', 'Test ' + testNumber + reason, {type: 'test-failure-graded', passedCount, totalTests: tests.length, failure});
        const previewStartedAt = now(), actualText = display(actual, true);
        postMessage({type: 'test-failure-preview', nonce, requestId, actualText: now() - previewStartedAt < FAILURE_PREVIEW_TIMEOUT_MS ? actualText : PREVIEW_UNAVAILABLE});
        return;
      }
      passedCount += 1;
    }
    report('completed', 'All tests passed: ' + passedCount + '/' + tests.length, {passedCount, totalTests: tests.length});
  } catch (error) { report('runtime-error', 'Runtime error: ' + errorText(error)); }
};`;
    return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; img-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:"><script>
const expectedNonce = ${JSON.stringify(nonce)}, expectedRequestId = ${JSON.stringify(requestId)};
let worker, timer, started = false, settled = false;
window.addEventListener('message', event => {
  const data = event.data;
  const hasNamedRunFields = data && typeof data === 'object' && (Object.prototype.hasOwnProperty.call(data, 'entryPoint') || Object.prototype.hasOwnProperty.call(data, 'args') || Object.prototype.hasOwnProperty.call(data, 'tests'));
  if (event.source !== parent || started || !data || typeof data !== 'object' || data.type !== 'start' || data.nonce !== expectedNonce || data.requestId !== expectedRequestId || typeof data.code !== 'string' || (data.mode !== 'run' && data.mode !== 'test') || (data.mode === 'test' && (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(data.entryPoint) || !Array.isArray(data.tests))) || (data.mode === 'run' && hasNamedRunFields && (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(data.entryPoint) || !Array.isArray(data.args) || !Array.isArray(data.tests)))) return;
  started = true;
  const blob = new Blob([${JSON.stringify(workerSource)}], {type: 'text/javascript'}), workerUrl = URL.createObjectURL(blob);
  const finish = result => {
    if (settled) return;
    settled = true; clearTimeout(timer); if (worker) worker.terminate(); URL.revokeObjectURL(workerUrl); parent.postMessage(result, '*');
  };
  try { worker = new Worker(workerUrl); } catch (error) { finish({nonce: data.nonce, requestId: data.requestId, status: 'runtime-error', message: 'Runtime error: ' + error.message, logs: []}); return; }
  worker.onmessage = event => {
    const result = event.data;
    if (settled || !result || typeof result !== 'object' || result.nonce !== data.nonce || result.requestId !== data.requestId) return;
    if (data.mode === 'test' && result.type === 'test-failure-graded') parent.postMessage(result, '*');
    else finish(result);
  };
  worker.onerror = event => finish({nonce: data.nonce, requestId: data.requestId, status: 'runtime-error', message: 'Runtime error: ' + event.message, logs: []});
  timer = setTimeout(() => finish({nonce: data.nonce, requestId: data.requestId, status: 'timeout', message: 'Execution timed out.', logs: []}), ${RUN_TIMEOUT_MS});
  worker.postMessage(data);
});
parent.postMessage({type: 'ready', nonce: ${JSON.stringify(nonce)}, requestId: ${JSON.stringify(requestId)}}, '*');</script>`;
}

function invalidResult(requestId: string, message: string): IsolatedTaskResult { return {requestId, status: 'runtime-error', message, logs: []}; }

export function runIsolatedTask(request: IsolatedTaskRequest, signal?: AbortSignal): Promise<IsolatedTaskResult> {
    if (!request.code.trim()) return Promise.resolve(invalidResult(request.requestId, 'Code is empty.'));
    if (request.mode === 'test' && (!request.entryPoint || !isTaskEntryPoint(request.entryPoint) || !request.tests?.length)) return Promise.resolve(invalidResult(request.requestId, 'Invalid task data.'));
    const untrustedRun = request as {readonly entryPoint?: unknown; readonly args?: unknown; readonly tests?: unknown};
    const hasNamedRunFields = Object.prototype.hasOwnProperty.call(untrustedRun, 'entryPoint') ||
        Object.prototype.hasOwnProperty.call(untrustedRun, 'args') ||
        Object.prototype.hasOwnProperty.call(untrustedRun, 'tests');
    if (request.mode === 'run' && hasNamedRunFields && !isPositionalRun(request)) return Promise.resolve(invalidResult(request.requestId, 'Invalid run arguments.'));
    const nonce = newToken(), frame = document.createElement('iframe');
    frame.sandbox.add('allow-scripts'); frame.hidden = true; frame.srcdoc = sandboxDocument(nonce, request.requestId);
    return new Promise(resolve => {
        let settled = false;
        let gradedFailure: GradedFailureCheckpoint | undefined;
        let previewTimer: number | undefined;
        const finish = (result: IsolatedTaskResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(watchdog);
            clearTimeout(previewTimer);
            signal?.removeEventListener('abort', cancel);
            window.removeEventListener('message', receive);
            frame.remove();
            resolve(result);
        };
        const cancel = () => finish({requestId: request.requestId, status: 'cancelled', message: 'Run cancelled.', logs: []});
        const expectedTestCount = request.mode === 'test' ? request.tests?.length : undefined;
        const expectsRunDetail = isPositionalRun(request);
        const receive = (event: MessageEvent<unknown>) => {
            if (event.source !== frame.contentWindow) return;
            if (gradedFailure) {
                const actualText = readFailurePreview(event.data, nonce, request.requestId);
                if (actualText === undefined) return;
                const {result, previewDeadline} = gradedFailure;
                const failure = {...result.failure, actualText};
                if (performance.now() < previewDeadline && resultTextSize(result.message, result.logs, failure) <= MAX_RESULT_LENGTH) {
                    finish(projectWorkerResult({...result, failure}));
                } else finish(projectWorkerResult(result));
                return;
            }
            if (isReady(event.data, nonce, request.requestId)) {
                frame.contentWindow?.postMessage({type: 'start', nonce, ...request}, '*');
                return;
            }
            if (!isWorkerResult(event.data, nonce, request.requestId, expectedTestCount, expectsRunDetail)) return;
            const result = event.data;
            if (result.type === 'test-failure-graded' && result.failure?.actualText === PREVIEW_UNAVAILABLE) {
                gradedFailure = {result: {...result, failure: result.failure}, previewDeadline: performance.now() + FAILURE_PREVIEW_TIMEOUT_MS};
                previewTimer = window.setTimeout(() => finish(projectWorkerResult(result)), FAILURE_PREVIEW_TIMEOUT_MS);
            } else if (result.type === undefined) finish(projectWorkerResult(result));
        };
        const watchdog = window.setTimeout(() => {
            if (gradedFailure) finish(projectWorkerResult(gradedFailure.result));
            else finish({requestId: request.requestId, status: 'timeout', message: 'Execution timed out.', logs: []});
        }, RUN_TIMEOUT_MS + PARENT_GRACE_MS);
        window.addEventListener('message', receive); document.body.append(frame);
        if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, {once: true});
    });
}
