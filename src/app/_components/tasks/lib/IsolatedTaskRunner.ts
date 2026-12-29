import {isTaskEntryPoint, type JsonValue, type TaskTestCase} from '../catalog/taskCatalog';

const RUN_TIMEOUT_MS = 1_500;
const PARENT_GRACE_MS = 200;
const MAX_ARGUMENT_TEXT_LENGTH = 12_000;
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
export type IsolatedTaskResult = { readonly requestId: string; readonly status: 'completed' | 'test-failed' | 'runtime-error' | 'timeout' | 'cancelled'; readonly message: string; readonly logs: readonly string[]; readonly passedCount?: number; readonly totalTests?: number; readonly run?: RunDetail; };
type WorkerResult = IsolatedTaskResult & { readonly nonce: string };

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

function isBoundedRunArguments(value: unknown): value is readonly JsonValue[] {
    return Array.isArray(value) && isBoundedJsonValue(value) &&
        JSON.stringify(value).length <= MAX_ARGUMENT_TEXT_LENGTH;
}

export function parseTaskRunArguments(text: string): TaskRunArgumentsResult {
    if (text.length > MAX_ARGUMENT_TEXT_LENGTH) return {ok: false, message: 'Arguments must be a smaller JSON array.'};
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
    if (result.run !== undefined && !isBoundedRunDetail(result.run)) return false;
    if (result.run && ((result.run.expectedText === undefined && result.run.matchesExpected !== undefined) ||
        (result.run.expectedText !== undefined && typeof result.run.matchesExpected !== 'boolean'))) return false;
    if (expectedTestCount !== undefined && result.run !== undefined) return false;
    if (expectedTestCount === undefined && (result.passedCount !== undefined || result.totalTests !== undefined)) return false;
    if (expectsRunDetail && result.status === 'completed' && result.run === undefined) return false;
    const size = result.message.length + result.logs.reduce((total, log) => total + log.length, 0) + (result.run?.inputText.length ?? 0) + (result.run?.actualText?.length ?? 0) + (result.run?.expectedText?.length ?? 0);
    return size <= MAX_RESULT_LENGTH;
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
    };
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
self.onmessage = ({data}) => {
  const {nonce, requestId, mode, code, entryPoint, args, tests, preserveInput} = data || {}, logs = [];
  const postMessage = self.postMessage.bind(self), arrayIsArray = Array.isArray, numberIsFinite = Number.isFinite, numberIsNaN = Number.isNaN, ownKeys = Reflect.ownKeys, objectNames = Object.getOwnPropertyNames, objectDescriptor = Object.getOwnPropertyDescriptor, objectPrototypeOf = Object.getPrototypeOf, objectPrototype = Object.prototype, isPrototypeOf = Object.prototype.isPrototypeOf, reflectApply = Reflect.apply, arrayPush = Array.prototype.push, arrayMap = Array.prototype.map, arrayJoin = Array.prototype.join, arrayFind = Array.prototype.find, string = String, stringSlice = String.prototype.slice, jsonStringify = JSON.stringify, mathMin = Math.min, mathMax = Math.max, mathRound = Math.round, promisePrototype = Promise.prototype, errorConstructor = Error, set = Set, now = performance.now.bind(performance);
  const cloneArguments = self.structuredClone;
  const hasOwnProperty = Object.prototype.hasOwnProperty;
  const objectConstructor = Object, promiseResolve = Promise.resolve, promiseThen = Promise.prototype.then;
  const errorIsError = Error.isError;
  const setHas = Set.prototype.has, setAdd = Set.prototype.add;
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
  const display = value => {
    const uninspectable = '[Uninspectable]';
    const seen = new set(), state = {nodes: 0}, cut = value => reflectApply(stringSlice, value, [0, MAX_DISPLAY_LENGTH]);
    const inspectProperty = (current, key, depth) => {
      const descriptor = objectDescriptor(current, key);
      if (!descriptor) return 'undefined';
      if (hasOwnValue(descriptor)) return inspect(descriptor.value, depth);
      return descriptor.get ? '[Getter]' : '[Setter]';
    };
    const inspect = (current, depth) => {
      if (++state.nodes > MAX_DISPLAY_NODES) return '[Truncated]';
      if (current === undefined) return 'undefined'; if (current === null) return 'null';
      const kind = typeof current;
      if (kind === 'string') return jsonStringify(cut(current)); if (kind === 'boolean') return current ? 'true' : 'false'; if (kind === 'number') return numberIsNaN(current) ? 'NaN' : current === Infinity ? 'Infinity' : current === -Infinity ? '-Infinity' : string(current); if (kind === 'bigint') return string(current) + 'n'; if (kind === 'symbol') return '[Symbol]'; if (kind === 'function') return '[Function]'; if (kind !== 'object') return '[Unsupported]';
      if (seen.has(current)) return '[Circular]'; if (depth >= MAX_DISPLAY_DEPTH) return arrayIsArray(current) ? '[Array]' : '[Object]'; seen.add(current);
      try {
        const values = [];
        if (arrayIsArray(current)) {
          const length = objectDescriptor(current, 'length').value, limit = mathMin(length, MAX_DISPLAY_ENTRIES);
          for (let index = 0; index < limit; index += 1) reflectApply(arrayPush, values, [inspectProperty(current, index, depth + 1)]);
          if (length > limit) reflectApply(arrayPush, values, ['…']);
          return '[' + reflectApply(arrayJoin, values, [', ']) + ']';
        }
        const names = objectNames(current), limit = mathMin(names.length, MAX_DISPLAY_ENTRIES);
        for (let index = 0; index < limit; index += 1) {
          const name = names[index];
          reflectApply(arrayPush, values, [jsonStringify(name) + ': ' + inspectProperty(current, name, depth + 1)]);
        }
        if (names.length > limit) reflectApply(arrayPush, values, ['…']);
        return '{' + reflectApply(arrayJoin, values, [', ']) + '}';
      } catch { return uninspectable; } finally { seen.delete(current); }
    };
    try { return cut(inspect(value, 0)); } catch { return uninspectable; }
  };
  const hasCloneSafeDescriptors = (value, seen, rootFields) => {
    if (value === null) return true;
    const kind = typeof value;
    if (kind !== 'object') return kind !== 'function' && kind !== 'symbol';
    if (reflectApply(setHas, seen, [value])) return true;
    if (!arrayIsArray(value) && (!hasRecordPrototype(value) || hasNonRecordBrand(value) || errorIsError(value))) return false;
    reflectApply(setAdd, seen, [value]);
    // Cloning can traverse existing own fields of a sparse array as well as a
    // dense one. Each field must be safe to inspect through its descriptor.
    const keys = ownKeys(value);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index], descriptor = objectDescriptor(value, key);
      if (typeof key !== 'string' || !descriptor || !hasOwnValue(descriptor) ||
          !hasCloneSafeDescriptors(descriptor.value, seen)) return false;
      if (rootFields && descriptor.enumerable) reflectApply(arrayPush, rootFields, [descriptor.value]);
    }
    return true;
  };
  const hasUncloneableRecordBrand = value => {
    const fields = [];
    if (typeof errorIsError !== 'function' || !hasCloneSafeDescriptors(value, new set(), fields)) return false;
    try {
      reflectApply(cloneArguments, self, [value]);
      return false;
    } catch {
      // A plain record can fail cloning because of a nested Promise. Verify
      // the fields independently before attributing the failure to the record.
      reflectApply(cloneArguments, self, [fields]);
      return true;
    }
  };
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
      if (constructor === objectConstructor) {
        // Resolve returns a Promise with this constructor unchanged. For other receivers,
        // Object cannot supply resolve/reject callbacks, so it fails before reading then.
        return reflectApply(promiseResolve, objectConstructor, [value]) === value;
      }
      // Other data constructors cannot safely provide a species for then.
      if (constructor !== undefined) return hasUncloneableRecordBrand(value);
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
        report('test-failed', 'Test ' + (index + 1) + reason, {passedCount, totalTests: tests.length});
        return;
      }
      passedCount += 1;
    }
    report('completed', 'All tests passed: ' + passedCount + '/' + tests.length, {passedCount, totalTests: tests.length});
  } catch (error) { report('runtime-error', 'Runtime error: ' + errorText(error)); }
};`;
    return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; img-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:"><script>
const expectedNonce = ${JSON.stringify(nonce)}, expectedRequestId = ${JSON.stringify(requestId)};
let worker, timer, started = false;
window.addEventListener('message', event => {
  const data = event.data;
  const hasNamedRunFields = data && typeof data === 'object' && (Object.prototype.hasOwnProperty.call(data, 'entryPoint') || Object.prototype.hasOwnProperty.call(data, 'args') || Object.prototype.hasOwnProperty.call(data, 'tests'));
  if (event.source !== parent || started || !data || typeof data !== 'object' || data.type !== 'start' || data.nonce !== expectedNonce || data.requestId !== expectedRequestId || typeof data.code !== 'string' || (data.mode !== 'run' && data.mode !== 'test') || (data.mode === 'test' && (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(data.entryPoint) || !Array.isArray(data.tests))) || (data.mode === 'run' && hasNamedRunFields && (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(data.entryPoint) || !Array.isArray(data.args) || !Array.isArray(data.tests)))) return;
  started = true;
  const blob = new Blob([${JSON.stringify(workerSource)}], {type: 'text/javascript'}), workerUrl = URL.createObjectURL(blob);
  const finish = result => { clearTimeout(timer); if (worker) worker.terminate(); URL.revokeObjectURL(workerUrl); parent.postMessage(result, '*'); };
  try { worker = new Worker(workerUrl); } catch (error) { finish({nonce: data.nonce, requestId: data.requestId, status: 'runtime-error', message: 'Runtime error: ' + error.message, logs: []}); return; }
  worker.onmessage = event => { const result = event.data; if (result && typeof result === 'object' && result.nonce === data.nonce && result.requestId === data.requestId) finish(result); }; worker.onerror = event => finish({nonce: data.nonce, requestId: data.requestId, status: 'runtime-error', message: 'Runtime error: ' + event.message, logs: []}); timer = setTimeout(() => finish({nonce: data.nonce, requestId: data.requestId, status: 'timeout', message: 'Execution timed out.', logs: []}), ${RUN_TIMEOUT_MS}); worker.postMessage(data);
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
        const finish = (result: IsolatedTaskResult) => { if (settled) return; settled = true; clearTimeout(watchdog); signal?.removeEventListener('abort', cancel); window.removeEventListener('message', receive); frame.remove(); resolve(result); };
        const cancel = () => finish({requestId: request.requestId, status: 'cancelled', message: 'Run cancelled.', logs: []});
        const expectedTestCount = request.mode === 'test' ? request.tests?.length : undefined;
        const expectsRunDetail = isPositionalRun(request);
        const receive = (event: MessageEvent<unknown>) => { if (event.source !== frame.contentWindow) return; if (isReady(event.data, nonce, request.requestId)) { frame.contentWindow?.postMessage({type: 'start', nonce, ...request}, '*'); return; } if (isWorkerResult(event.data, nonce, request.requestId, expectedTestCount, expectsRunDetail)) finish(projectWorkerResult(event.data)); };
        const watchdog = window.setTimeout(() => finish({requestId: request.requestId, status: 'timeout', message: 'Execution timed out.', logs: []}), RUN_TIMEOUT_MS + PARENT_GRACE_MS);
        window.addEventListener('message', receive); document.body.append(frame);
        if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, {once: true});
    });
}
