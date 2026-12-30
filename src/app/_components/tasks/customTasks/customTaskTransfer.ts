import {CatalogValidationError, parseTaskDefinition} from '../catalog/taskCatalog';
import {isBoundedCompactJsonValue} from '../lib/IsolatedTaskRunner';
import {CUSTOM_TASK_TOPICS, type CustomTaskRecord, type CustomTaskResult, type CustomTaskTopic} from './customTaskTypes';

export const MAX_CUSTOM_TASK_IMPORT_BYTES = 1_048_576;
export const CUSTOM_TASK_IMPORT_SIZE_ERROR = 'Import exceeds 1 MiB (1,048,576 bytes). Choose a smaller JSON file.';
const MAX_IMPORTED_TASKS = 100;
const MAX_TESTS_PER_TASK = 32;
const emptyTaskIds: ReadonlySet<string> = new Set();

type CustomTaskDocumentSource = 'import' | 'storage';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCustomTaskTopic(value: unknown): value is CustomTaskTopic {
    return typeof value === 'string' && CUSTOM_TASK_TOPICS.includes(value as CustomTaskTopic);
}

function readCustomTaskRecord(value: unknown, path: string): CustomTaskRecord {
    const task = parseTaskDefinition(value, path);
    if (!isRecord(value) || !('topic' in value) || value.topic === undefined) return task;
    if (!isCustomTaskTopic(value.topic)) {
        throw new CatalogValidationError(`${path}.topic: must be Arrays, Strings, Numbers, or Logic`);
    }
    return {...task, topic: value.topic};
}

function validateFixtureLimits(value: unknown, path: string): void {
    if (!isRecord(value) || !Array.isArray(value.tests)) return;
    if (value.tests.length > MAX_TESTS_PER_TASK) {
        throw new CatalogValidationError(`${path}.tests: use at most ${MAX_TESTS_PER_TASK} tests`);
    }
    for (const [index, fixture] of value.tests.entries()) {
        if (!isRecord(fixture)) continue;
        const fixturePath = `${path}.tests[${index}]`;
        if (Array.isArray(fixture.args) && !isBoundedCompactJsonValue(fixture.args)) {
            throw new CatalogValidationError(`${fixturePath}.args: must contain finite JSON values within Run size, depth and entry limits`);
        }
        if ('expected' in fixture && !isBoundedCompactJsonValue(fixture.expected)) {
            throw new CatalogValidationError(`${fixturePath}.expected: must be a finite JSON value within Run size, depth and entry limits`);
        }
    }
}

export function parseCustomTask(value: unknown, path = 'custom task'): CustomTaskRecord {
    // Bound fixtures before the catalog decoder walks their nested JSON values.
    validateFixtureLimits(value, path);
    return readCustomTaskRecord(value, path);
}

export function validateCustomTaskRecords(
    tasks: readonly CustomTaskRecord[],
    builtInIds: ReadonlySet<string>,
    savedIds: ReadonlySet<string>,
): void {
    const ids = new Set<string>();
    for (const [index, task] of tasks.entries()) {
        const path = `custom tasks.tasks[${index}].id`;
        if (ids.has(task.id)) throw new CatalogValidationError(`${path}: duplicate id '${task.id}'`);
        if (builtInIds.has(task.id)) throw new CatalogValidationError(`${path}: id '${task.id}' collides with a built-in task`);
        if (savedIds.has(task.id)) throw new CatalogValidationError(`${path}: id '${task.id}' already exists`);
        ids.add(task.id);
    }
}

function readCustomTaskDocument(
    text: string,
    source: CustomTaskDocumentSource,
    builtInIds: ReadonlySet<string>,
    savedIds: ReadonlySet<string>,
): CustomTaskResult {
    try {
        if (source === 'import' && (
            text.length > MAX_CUSTOM_TASK_IMPORT_BYTES || new TextEncoder().encode(text).length > MAX_CUSTOM_TASK_IMPORT_BYTES
        )) {
            throw new CatalogValidationError(CUSTOM_TASK_IMPORT_SIZE_ERROR);
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            throw new CatalogValidationError('custom tasks: JSON is invalid');
        }
        if (!isRecord(parsed)) throw new CatalogValidationError('custom tasks: must be an object');
        if (parsed.version !== 1) throw new CatalogValidationError('custom tasks.version: must equal 1');
        if (!Array.isArray(parsed.tasks)) throw new CatalogValidationError('custom tasks.tasks: must be an array');
        if (source === 'import' && parsed.tasks.length > MAX_IMPORTED_TASKS) {
            throw new CatalogValidationError(`custom tasks.tasks: use at most ${MAX_IMPORTED_TASKS} tasks per file`);
        }
        const readRecord = source === 'import' ? parseCustomTask : readCustomTaskRecord;
        const tasks = parsed.tasks.map((record, index) => readRecord(record, `custom tasks.tasks[${index}]`));
        validateCustomTaskRecords(tasks, builtInIds, savedIds);
        return {ok: true, tasks};
    } catch (error) {
        return {ok: false, message: error instanceof Error ? error.message : 'Custom task document could not be read'};
    }
}

export function preflightCustomTaskImport(
    text: string,
    builtInIds: ReadonlySet<string>,
    savedIds: ReadonlySet<string>,
): CustomTaskResult {
    return readCustomTaskDocument(text, 'import', builtInIds, savedIds);
}

// Existing collections can exceed intake limits and still load or export as an archive.
export function readStoredCustomTasks(text: string): CustomTaskResult {
    return readCustomTaskDocument(text, 'storage', emptyTaskIds, emptyTaskIds);
}

export function exportCustomTasks(tasks: readonly CustomTaskRecord[]): string {
    return JSON.stringify({version: 1, tasks});
}
