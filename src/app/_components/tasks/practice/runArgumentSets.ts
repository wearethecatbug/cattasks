import {parseTaskRunArguments} from '../lib/IsolatedTaskRunner';

const MAX_RUN_ARGUMENT_SETS = 10;
const MAX_SET_NAME_LENGTH = 40;

type RunArgumentSetSource = 'builtin' | 'custom';

export type RunArgumentSet = {
    readonly name: string;
    readonly argumentsText: string;
};

export type RunArgumentSets = {
    readonly revision: string | null;
    readonly sets: readonly RunArgumentSet[];
};

export type RunArgumentSetChange =
    | {readonly kind: 'save'; readonly set: RunArgumentSet}
    | {readonly kind: 'delete'; readonly name: string};

type ReadResult =
    | {readonly kind: 'ready'; readonly snapshot: RunArgumentSets}
    | {readonly kind: 'unavailable'; readonly message: string};

type WriteResult =
    | {readonly kind: 'saved' | 'deleted' | 'unchanged' | 'changed'; readonly snapshot: RunArgumentSets}
    | {readonly kind: 'unavailable' | 'limit' | 'invalid'; readonly message: string};

export function runArgumentSetsKey(source: RunArgumentSetSource, canonicalId: string): string {
    return `cattasks:run-argument-sets:v1:${JSON.stringify([source, canonicalId])}`;
}

export function normalizeRunArgumentSetName(value: string): string | null {
    const name = value.trim();
    return name && !/[\r\n\u2028\u2029]/.test(name) && [...name].length <= MAX_SET_NAME_LENGTH ? name : null;
}

function isRunArgumentSet(value: unknown): value is RunArgumentSet {
    if (typeof value !== 'object' || !value || !('name' in value) || !('argumentsText' in value)) return false;
    const {name, argumentsText} = value;
    return typeof name === 'string' && normalizeRunArgumentSetName(name) === name &&
        typeof argumentsText === 'string' && !/[\r\n]/.test(argumentsText) && parseTaskRunArguments(argumentsText).ok;
}

function decodeRunArgumentSets(value: unknown): RunArgumentSets | null {
    if (typeof value !== 'object' || !value || !('revision' in value) || !('sets' in value)) return null;
    const {revision, sets} = value;
    if (typeof revision !== 'string' || revision.length !== 36 || !Array.isArray(sets) || sets.length > MAX_RUN_ARGUMENT_SETS) return null;
    if (!sets.every(isRunArgumentSet) || new Set(sets.map(set => set.name)).size !== sets.length) return null;
    return {revision, sets};
}

export function readRunArgumentSets(key: string): ReadResult {
    try {
        const value = window.localStorage.getItem(key);
        if (value === null) return {kind: 'ready', snapshot: {revision: null, sets: []}};
        const snapshot = decodeRunArgumentSets(JSON.parse(value));
        if (snapshot) return {kind: 'ready', snapshot};
    } catch {
        // Missing data and unreadable data have different write permissions.
    }
    return {kind: 'unavailable', message: 'Saved sets could not be read.'};
}

/** Return the current snapshot on a revision mismatch so the user can review it before another write. */
export async function writeRunArgumentSets(
    key: string,
    expectedRevision: string | null,
    change: RunArgumentSetChange,
    signal: AbortSignal,
): Promise<WriteResult> {
    try {
        const locks = window.navigator.locks;
        if (!locks) return {kind: 'unavailable', message: 'Safe storage for saved sets is unavailable.'};
        return await locks.request(key, {signal}, (): WriteResult => {
            signal.throwIfAborted();
            const current = readRunArgumentSets(key);
            if (current.kind === 'unavailable') return current;
            const snapshot = current.snapshot;
            if (snapshot.revision !== expectedRevision) return {kind: 'changed', snapshot};

            const name = change.kind === 'save' ? change.set.name : change.name;
            const index = snapshot.sets.findIndex(set => set.name === name);
            const sets = [...snapshot.sets];
            if (change.kind === 'delete') {
                if (index === -1) return {kind: 'changed', snapshot};
                sets.splice(index, 1);
            } else {
                if (!isRunArgumentSet(change.set)) return {kind: 'invalid', message: 'Enter a valid set name and JSON array.'};
                if (sets[index]?.argumentsText === change.set.argumentsText) return {kind: 'unchanged', snapshot};
                if (index === -1 && sets.length === MAX_RUN_ARGUMENT_SETS) {
                    return {kind: 'limit', message: 'This task already has 10 saved sets. Delete a set to make room.'};
                }
                sets[index === -1 ? sets.length : index] = change.set;
            }

            const next = {revision: window.crypto.randomUUID(), sets};
            window.localStorage.setItem(key, JSON.stringify(next));
            return {kind: change.kind === 'save' ? 'saved' : 'deleted', snapshot: next};
        });
    } catch {
        return {kind: 'unavailable', message: 'The change to saved sets could not be stored.'};
    }
}
