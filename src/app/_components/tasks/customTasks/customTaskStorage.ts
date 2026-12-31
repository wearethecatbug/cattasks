import {exportCustomTasks, parseCustomTask, readStoredCustomTasks, validateCustomTaskRecords} from './customTaskTransfer';
import type {CustomTaskRecord, CustomTaskResult} from './customTaskTypes';

export const CUSTOM_TASK_STORAGE_KEY = 'cattasks.custom-tasks.v1';
const CUSTOM_TASK_DATABASE = 'cattasks.custom-tasks';
const CUSTOM_TASK_STORE = 'documents';
export const CUSTOM_TASK_DOCUMENT_KEY = 'v1';
export const LAST_LEARNING_TASK_KEY = 'learning:last-task';
export const LEARNING_TASK_PREFIX = 'learning:task:';
export const learningTaskKey = (taskId: string) => `${LEARNING_TASK_PREFIX}${taskId}`;

type LegacyCustomTaskStorage = Pick<Storage, 'getItem'>;
type StoredDocument = { readonly exists: boolean; readonly result?: CustomTaskResult };

function storageFailure(error: unknown): CustomTaskResult {
    return {ok: false, message: error instanceof Error ? error.message : 'Custom task storage is unavailable'};
}

function cancelled(): CustomTaskResult {
    return {ok: false, message: 'Custom task save was cancelled'};
}

export function readLearningCustomTasks(raw: unknown, builtInIds: ReadonlySet<string>): CustomTaskResult {
    if (typeof raw !== 'string') return {ok: false, message: 'Custom task storage document is invalid'};
    const parsed = readStoredCustomTasks(raw);
    if (!parsed.ok) return parsed;
    const collision = parsed.tasks.find(task => builtInIds.has(task.id));
    return collision ? {ok: false, message: `custom tasks: id '${collision.id}' collides with a built-in task`, recoveryRaw: raw} : parsed;
}

const readDocument = readLearningCustomTasks;

function openDatabase(signal?: AbortSignal): Promise<IDBDatabase> {
    if (typeof indexedDB === 'undefined') return Promise.reject(new Error('Custom task storage is unavailable'));
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const request = indexedDB.open(CUSTOM_TASK_DATABASE, 1);
        let settled = false;
        const finish = () => {
            settled = true;
            signal?.removeEventListener('abort', abort);
        };
        const fail = (error: unknown) => {
            if (settled) return;
            finish();
            reject(error);
        };
        const abort = () => {
            fail(signal?.reason);
            // The open request can still finish later. Its handlers reject a late upgrade or close the connection.
            try {
                request.transaction?.abort();
            } catch {
                // The upgrade transaction may already be finishing.
            }
        };
        signal?.addEventListener('abort', abort, {once: true});
        request.onupgradeneeded = () => {
            if (settled) {
                try {
                    request.transaction?.abort();
                } catch {
                    request.result.close();
                }
                return;
            }
            try {
                if (!request.result.objectStoreNames.contains(CUSTOM_TASK_STORE)) {
                    request.result.createObjectStore(CUSTOM_TASK_STORE);
                }
            } catch (error) {
                fail(error instanceof Error ? error : new Error('Custom task storage is unavailable'));
                try {
                    request.transaction?.abort();
                } catch {
                    request.result.close();
                }
            }
        };
        request.onblocked = () => fail(new Error('Custom task storage is blocked'));
        request.onerror = () => fail(request.error ?? new Error('Custom task storage is unavailable'));
        request.onsuccess = () => {
            const database = request.result;
            database.onversionchange = () => database.close();
            if (settled) {
                database.close();
                return;
            }
            finish();
            resolve(database);
        };
    });
}

type LearningWrite = (key: string, value: unknown) => void;

/** Read and optionally update learning and custom records in one transaction. The callback runs synchronously before commit. */
export async function accessLearningData<T>(
    keys: readonly string[],
    read: (values: ReadonlyMap<string, unknown>, put: LearningWrite) => T,
    options: {readonly write?: boolean; readonly signal?: AbortSignal; readonly includeLearningTasks?: boolean} = {},
): Promise<T> {
    const {signal, write} = options;
    signal?.throwIfAborted();
    const database = await openDatabase(signal);
    try {
        signal?.throwIfAborted();
        return await new Promise<T>((resolve, reject) => {
            const transaction = database.transaction(CUSTOM_TASK_STORE, write ? 'readwrite' : 'readonly');
            const store = transaction.objectStore(CUSTOM_TASK_STORE);
            const values = new Map<string, unknown>();
            let remaining = 0;
            let result: T;
            let failure: unknown;
            const abort = () => {
                try {
                    transaction.abort();
                } catch {
                    // The result belongs to the transaction once it commits.
                }
            };
            signal?.addEventListener('abort', abort, {once: true});
            transaction.oncomplete = () => {
                signal?.removeEventListener('abort', abort);
                resolve(result);
            };
            transaction.onabort = () => {
                signal?.removeEventListener('abort', abort);
                reject(failure ?? transaction.error ?? signal?.reason ?? new Error('Learning data was not saved.'));
            };
            const finishReads = () => {
                try {
                    signal?.throwIfAborted();
                    // The final request callback is still inside the active transaction.
                    result = read(values, (key, value) => { store.put(value, key); });
                } catch (error) {
                    failure = error;
                    abort();
                }
            };
            const collect = (allKeys: readonly string[]) => {
                const selected = new Set(allKeys);
                remaining = selected.size;
                if (!remaining) finishReads();
                for (const key of selected) {
                    const request = store.get(key);
                    request.onsuccess = () => {
                        values.set(key, request.result);
                        remaining -= 1;
                        if (!remaining) finishReads();
                    };
                }
            };
            if (options.includeLearningTasks) {
                const request = store.getAllKeys();
                request.onsuccess = () => collect([...keys, ...request.result.filter((key): key is string =>
                    typeof key === 'string' && key.startsWith(LEARNING_TASK_PREFIX))]);
            } else {
                collect(keys);
            }
        });
    } finally {
        database.close();
    }
}

function readCurrentDocument(database: IDBDatabase, builtInIds: ReadonlySet<string>): Promise<StoredDocument> {
    return new Promise(resolve => {
        let result: StoredDocument = {exists: false};
        const transaction = database.transaction(CUSTOM_TASK_STORE, 'readonly');
        const request = transaction.objectStore(CUSTOM_TASK_STORE).get(CUSTOM_TASK_DOCUMENT_KEY);
        request.onsuccess = () => {
            result = request.result === undefined
                ? {exists: false}
                : {exists: true, result: readDocument(request.result, builtInIds)};
        };
        request.onerror = () => {
            result = {exists: true, result: storageFailure(request.error)};
        };
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => resolve({exists: true, result: storageFailure(transaction.error)});
        transaction.onerror = () => undefined;
    });
}

function initializeDocument(
    database: IDBDatabase,
    document: string,
    builtInIds: ReadonlySet<string>,
): Promise<CustomTaskResult> {
    return new Promise(resolve => {
        const prepared = readDocument(document, builtInIds);
        if (!prepared.ok) {
            resolve(prepared);
            return;
        }
        let success: CustomTaskResult | null = null;
        let failure: CustomTaskResult | null = null;
        const transaction = database.transaction(CUSTOM_TASK_STORE, 'readwrite');
        const store = transaction.objectStore(CUSTOM_TASK_STORE);
        const request = store.get(CUSTOM_TASK_DOCUMENT_KEY);
        request.onsuccess = () => {
            if (request.result !== undefined) {
                const existing = readDocument(request.result, builtInIds);
                if (existing.ok) success = existing;
                else failure = existing;
                return;
            }
            try {
                const write = store.put(document, CUSTOM_TASK_DOCUMENT_KEY);
                write.onsuccess = () => {
                    success = prepared;
                };
                write.onerror = () => {
                    failure = storageFailure(write.error);
                };
            } catch (error) {
                failure = storageFailure(error);
                try {
                    transaction.abort();
                } catch {
                    // The transaction may already be finishing.
                }
            }
        };
        request.onerror = () => {
            failure = storageFailure(request.error);
        };
        transaction.oncomplete = () => resolve(success ?? failure ?? storageFailure(new Error('Custom task storage is unavailable')));
        transaction.onabort = () => resolve(failure ?? storageFailure(transaction.error));
        transaction.onerror = () => undefined;
    });
}

export async function loadCustomTasks(
    getLegacyStorage: () => LegacyCustomTaskStorage,
    builtInIds: ReadonlySet<string>,
): Promise<CustomTaskResult> {
    let database: IDBDatabase | null = null;
    try {
        database = await openDatabase();
        const stored = await readCurrentDocument(database, builtInIds);
        if (stored.exists) return stored.result ?? storageFailure(new Error('Custom task storage is unavailable'));
        const raw = getLegacyStorage().getItem(CUSTOM_TASK_STORAGE_KEY);
        const document = raw ?? exportCustomTasks([]);
        const migrated = readDocument(document, builtInIds);
        if (!migrated.ok) return migrated;
        return await initializeDocument(database, document, builtInIds);
    } catch (error) {
        return storageFailure(error);
    } finally {
        database?.close();
    }
}

export async function getCustomTaskExport(builtInIds: ReadonlySet<string>): Promise<CustomTaskResult> {
    let database: IDBDatabase | null = null;
    try {
        database = await openDatabase();
        const stored = await readCurrentDocument(database, builtInIds);
        return stored.exists
            ? stored.result ?? storageFailure(new Error('Custom task storage is unavailable'))
            : {ok: false, message: 'Custom task storage is not initialized'};
    } catch (error) {
        return storageFailure(error);
    } finally {
        database?.close();
    }
}

export async function appendCustomTasks(
    incoming: readonly CustomTaskRecord[],
    builtInIds: ReadonlySet<string>,
    signal?: AbortSignal,
): Promise<CustomTaskResult> {
    if (signal?.aborted) return cancelled();
    if (incoming.length === 0) return getCustomTaskExport(builtInIds);
    let database: IDBDatabase | null = null;
    try {
        database = await openDatabase();
        if (signal?.aborted) return cancelled();
        const activeDatabase = database;
        return await new Promise<CustomTaskResult>(resolve => {
            let success: CustomTaskResult | null = null;
            let failure: CustomTaskResult | null = null;
            const transaction = activeDatabase.transaction(CUSTOM_TASK_STORE, 'readwrite');
            const store = transaction.objectStore(CUSTOM_TASK_STORE);
            const abort = () => {
                try {
                    transaction.abort();
                } catch {
                    // The transaction may already be finishing.
                }
            };
            signal?.addEventListener('abort', abort, {once: true});
            const finish = (value: CustomTaskResult) => {
                signal?.removeEventListener('abort', abort);
                resolve(value);
            };
            const request = store.get(CUSTOM_TASK_DOCUMENT_KEY);
            request.onsuccess = () => {
                if (signal?.aborted) {
                    failure = cancelled();
                    abort();
                    return;
                }
                const saved = request.result === undefined
                    ? {ok: false, message: 'Custom task storage is not initialized'} as CustomTaskResult
                    : readDocument(request.result, builtInIds);
                if (!saved.ok) {
                    failure = saved;
                    abort();
                    return;
                }
                try {
                    const savedIds = new Set(saved.tasks.map(task => task.id));
                    const validatedIncoming = incoming.map((task, index) => parseCustomTask(task, `custom tasks.tasks[${index}]`));
                    validateCustomTaskRecords(validatedIncoming, builtInIds, savedIds);
                    const tasks = [...saved.tasks, ...validatedIncoming];
                    const next = {ok: true, tasks} as const;
                    const write = store.put(exportCustomTasks(tasks), CUSTOM_TASK_DOCUMENT_KEY);
                    write.onsuccess = () => {
                        success = next;
                    };
                    write.onerror = () => {
                        failure = storageFailure(write.error);
                    };
                } catch (error) {
                    failure = storageFailure(error);
                    abort();
                }
            };
            request.onerror = () => {
                failure = storageFailure(request.error);
            };
            transaction.oncomplete = () => finish(success ?? failure ?? storageFailure(new Error('Custom task storage is unavailable')));
            transaction.onabort = () => finish(failure ?? (signal?.aborted ? cancelled() : storageFailure(transaction.error)));
            transaction.onerror = () => undefined;
        });
    } catch (error) {
        return storageFailure(error);
    } finally {
        database?.close();
    }
}
