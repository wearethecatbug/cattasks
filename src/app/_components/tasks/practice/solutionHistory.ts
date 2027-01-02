import {isLearningDigest} from '../context/taskWorkspaceState';

const MAX_VERSIONS = 10;
export const MAX_SOLUTION_CODE_LENGTH = 200_000;
// A UTF-16 code unit can take six characters to represent in JSON.
const MAX_RECORD_LENGTH = MAX_VERSIONS * (MAX_SOLUTION_CODE_LENGTH * 6 + 128) + 2;
const MAX_OWNER_LENGTH = 256;

export type SolutionHistorySource = 'builtin' | 'custom';

export type SavedSolutionOwner = {
    readonly source: SolutionHistorySource;
    readonly previousNativeDigest: string | null;
    readonly previousWasImported: boolean;
    readonly nextNativeDigest: string;
};

export type SolutionVersion = {
    readonly id: string;
    readonly code: string;
    readonly archivedAt: number;
};

export type SolutionHistoryRead =
    | {readonly kind: 'ready'; readonly versions: readonly SolutionVersion[]}
    | {readonly kind: 'unavailable'};

type ArchiveResult =
    | {readonly kind: 'ready'; readonly versions: readonly SolutionVersion[]}
    | {readonly kind: 'full' | 'oversized' | 'unavailable'};

export function solutionHistoryStorageKey(source: SolutionHistorySource, canonicalId: string): string {
    return `cattasks:solution-history:v1:${JSON.stringify([source, canonicalId])}`;
}

export function savedSolutionOwnerStorageKey(canonicalId: string): string {
    return `cattasks:solution-history-owner:v1:${encodeURIComponent(canonicalId)}`;
}

/** Null means a legacy copy without owner evidence. Unreadable evidence must not fall back to legacy rules. */
export function readSavedSolutionOwner(canonicalId: string): SavedSolutionOwner | null | undefined {
    const raw = window.localStorage.getItem(savedSolutionOwnerStorageKey(canonicalId));
    if (raw === null) return null;
    if (raw.length > MAX_OWNER_LENGTH) return undefined;
    try {
        const record: unknown = JSON.parse(raw);
        if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
        const {source, previousNativeDigest, previousWasImported, nextNativeDigest} = record as Partial<SavedSolutionOwner>;
        if ((source === 'builtin' || source === 'custom') &&
            (previousNativeDigest === null || isLearningDigest(previousNativeDigest)) &&
            typeof previousWasImported === 'boolean' && (!previousWasImported || previousNativeDigest === null) &&
            isLearningDigest(nextNativeDigest)) {
            return {source, previousNativeDigest, previousWasImported, nextNativeDigest};
        }
    } catch {
        // Malformed evidence cannot authorize moving a saved copy into history.
    }
    return undefined;
}

/** Write under the task lock before replacing the raw v1 copy so either write outcome remains readable. */
export function writeSavedSolutionOwner(canonicalId: string, owner: SavedSolutionOwner): void {
    window.localStorage.setItem(savedSolutionOwnerStorageKey(canonicalId), JSON.stringify(owner));
}

function isSolutionVersion(value: unknown): value is SolutionVersion {
    if (!value || typeof value !== 'object' || !('id' in value) || !('code' in value) || !('archivedAt' in value)) return false;
    return typeof value.id === 'string' && value.id.length === 36 &&
        typeof value.code === 'string' && value.code.length <= MAX_SOLUTION_CODE_LENGTH &&
        typeof value.archivedAt === 'number' && Number.isInteger(value.archivedAt) && value.archivedAt >= 0 &&
        value.archivedAt <= 8_640_000_000_000_000;
}

export function readSolutionHistory(key: string): SolutionHistoryRead {
    try {
        const raw = window.localStorage.getItem(key);
        if (raw === null) return {kind: 'ready', versions: []};
        if (raw.length <= MAX_RECORD_LENGTH) {
            const versions: unknown = JSON.parse(raw);
            if (Array.isArray(versions) && versions.length <= MAX_VERSIONS && versions.every(isSolutionVersion) &&
                new Set(versions.map(version => version.id)).size === versions.length &&
                new Set(versions.map(version => version.code)).size === versions.length) {
                return {kind: 'ready', versions};
            }
        }
    } catch {
        // An unreadable record must not be treated as empty on the next write.
    }
    return {kind: 'unavailable'};
}

/** Under the manual copy and backup lock, preserve distinct previous copies and refuse to evict at the cap. */
export function archiveSolutionVersion(key: string, code: string): ArchiveResult {
    const current = readSolutionHistory(key);
    if (current.kind === 'unavailable') return current;
    const {versions} = current;
    if (versions.some(version => version.code === code)) return current;
    if (code.length > MAX_SOLUTION_CODE_LENGTH) return {kind: 'oversized'};
    if (versions.length === MAX_VERSIONS) return {kind: 'full'};
    const next = [{id: window.crypto.randomUUID(), code, archivedAt: Date.now()}, ...versions];
    window.localStorage.setItem(key, JSON.stringify(next));
    return {kind: 'ready', versions: next};
}

/** Re-read under the task lock and remove only the confirmed archive record. */
export function deleteSolutionVersion(key: string, versionId: string): SolutionHistoryRead {
    const current = readSolutionHistory(key);
    if (current.kind === 'unavailable') return current;
    const versions = current.versions.filter(version => version.id !== versionId);
    if (versions.length !== current.versions.length) window.localStorage.setItem(key, JSON.stringify(versions));
    return {kind: 'ready', versions};
}
