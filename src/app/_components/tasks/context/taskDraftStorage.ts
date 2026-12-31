const DRAFT_STORAGE_VERSION = 2;
const DRAFT_STORAGE_PREFIX = 'cattasks:task-draft:v2:';
const LEGACY_DRAFT_STORAGE_PREFIX = 'cattasks:task-draft:v1:';
const DRAFT_AUTHOR_KEY = 'cattasks:task-draft-author:v1';
const DRAFT_WORKSPACE_GATE = 'cattasks:task-draft-workspace:v1';
const DRAFT_PRESENCE_PREFIX = `${DRAFT_WORKSPACE_GATE}:presence:`;
const DRAFT_SOLO_PREFIX = `${DRAFT_WORKSPACE_GATE}:solo:`;
import type {RecoveredTask} from './taskWorkspaceState';

export const MAX_DRAFT_LENGTH = 200_000;
// One draft character can grow to six characters in JSON.
const MAX_STORED_RECORD_LENGTH = MAX_DRAFT_LENGTH * 6 + 1_000;
export const MAX_DRAFT_VERSIONS = 16;
const LEGACY_DRAFT_ID = MAX_DRAFT_VERSIONS;
export const FIRST_RECOVERED_DRAFT_ID = LEGACY_DRAFT_ID + 1;

const SESSION_ONLY = {kind: 'session', message: 'Draft kept in this tab.'} as const;

export type DraftStorageState =
    | { readonly kind: 'ready' | 'saved' | 'saving' | 'available' }
    | typeof SESSION_ONLY;

export type TaskDraftVersion = {
    readonly id: number;
    readonly revision: string;
    readonly draft: string;
    readonly authorId?: string;
    readonly requiresAuthor?: true;
    readonly legacy?: true;
};

type ProtectedDraftAuthor = {
    readonly authorId: string;
    readonly requiresAuthor: true;
};

type DraftAuthorPreference = {
    readonly authorId: string;
    readonly entryKey?: string;
};

type DraftAuthor = DraftAuthorPreference & {
    readonly documentId: string;
};

// The installed TypeScript DOM library does not yet declare the Navigation API.
type DraftNavigationWindow = Window & {
    readonly navigation?: {readonly currentEntry: {readonly key: string} | null};
};

type StoredDraftAuthor = string | ProtectedDraftAuthor | null;

type DraftSnapshot = {
    readonly draft: string;
    readonly updatedAt: number;
};

type StoredTaskDraft = DraftSnapshot & {
    readonly version: typeof DRAFT_STORAGE_VERSION;
    readonly taskId: string;
    readonly alternateDrafts?: readonly string[];
    readonly draftRevisions: readonly string[];
    readonly draftAuthors?: readonly StoredDraftAuthor[];
    readonly migratedLegacy?: DraftSnapshot;
};

type StoredDraftVersions = {
    readonly versions: readonly TaskDraftVersion[];
    readonly migratedLegacy?: DraftSnapshot;
};

type DraftPreference = {
    readonly versionId: number;
};

export type DraftReplacementPolicy = 'observed' | 'owner-only';

export type TaskDraftReadResult =
    | { readonly kind: 'missing'; readonly storage: {readonly kind: 'ready'} | typeof SESSION_ONLY; readonly versions: readonly TaskDraftVersion[] }
    | { readonly kind: 'found'; readonly draft: string; readonly storage: {readonly kind: 'saved'}; readonly version: TaskDraftVersion; readonly versions: readonly TaskDraftVersion[]; readonly replacementPolicy: DraftReplacementPolicy };

type TaskDraftWriteResult =
    | { readonly kind: 'saved'; readonly version: TaskDraftVersion; readonly versions: readonly TaskDraftVersion[]; readonly recoveryKnown: boolean }
    | typeof SESSION_ONLY;

export function taskDraftStorageKey(taskId: string): string {
    return `${DRAFT_STORAGE_PREFIX}${encodeURIComponent(taskId)}`;
}

export function legacyTaskDraftStorageKey(taskId: string): string {
    return `${LEGACY_DRAFT_STORAGE_PREFIX}${encodeURIComponent(taskId)}`;
}

const SAVED_SOLUTION_PREFIX = 'cattasks:saved-solution:v1:';
export const savedSolutionStorageKey = (taskId: string) => `${SAVED_SOLUTION_PREFIX}${encodeURIComponent(taskId)}`;

/** Draft, solution and restore writers take the same task locks in key order. */
export function withTaskDraftLocks<T>(taskIds: readonly string[], work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const locks = window.navigator?.locks;
    const keys = [...new Set(taskIds.map(taskDraftStorageKey))].sort();
    if (keys.length && !locks) return Promise.reject(new Error('Task storage locks are unavailable.'));
    const acquire = (index: number): Promise<T> => {
        signal?.throwIfAborted();
        return index === keys.length ? work() : locks.request(keys[index], {signal}, () => acquire(index + 1));
    };
    return acquire(0);
}

function getTaskIdFromStorageKey(key: string, prefixes: readonly string[]): string | null {
    const prefix = prefixes.find(candidate => key.startsWith(candidate));
    if (!prefix) return null;
    try {
        return decodeURIComponent(key.slice(prefix.length));
    } catch {
        return null;
    }
}

export const getTaskIdFromDraftStorageKey = (key: string) =>
    getTaskIdFromStorageKey(key, [DRAFT_STORAGE_PREFIX, LEGACY_DRAFT_STORAGE_PREFIX]);

export const getTaskIdFromSavedSolutionKey = (key: string) => getTaskIdFromStorageKey(key, [SAVED_SOLUTION_PREFIX]);

function isDraft(value: unknown): value is string {
    return typeof value === 'string' && value.length <= MAX_DRAFT_LENGTH;
}

function isDraftSnapshot(value: unknown): value is DraftSnapshot {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const {draft, updatedAt} = value as Partial<DraftSnapshot>;
    return isDraft(draft) && typeof updatedAt === 'number' && Number.isSafeInteger(updatedAt) && updatedAt >= 0;
}

function isDraftRevision(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function isDraftAuthorId(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

function isStoredDraftAuthor(value: unknown): value is StoredDraftAuthor {
    if (value === null || isDraftAuthorId(value)) return true;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const author = value as Partial<ProtectedDraftAuthor>;
    return isDraftAuthorId(author.authorId) && author.requiresAuthor === true;
}

export function isSameDraftVersion(version: TaskDraftVersion | undefined | null, expected: TaskDraftVersion): boolean {
    return version?.id === expected.id && version.revision === expected.revision &&
        version.draft === expected.draft && version.authorId === expected.authorId &&
        version.requiresAuthor === expected.requiresAuthor;
}

function parseDraftRecord(raw: string): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        return parsed as Record<string, unknown>;
    } catch {
        return null;
    }
}

function readLegacyDraft(storage: Pick<Storage, 'getItem'>, taskId: string): DraftSnapshot | null {
    const raw = storage.getItem(legacyTaskDraftStorageKey(taskId));
    if (raw === null || raw.length > MAX_STORED_RECORD_LENGTH) return null;
    const candidate = parseDraftRecord(raw);
    if (candidate?.version !== 1 || candidate.taskId !== taskId || !isDraftSnapshot(candidate)) return null;
    return {draft: candidate.draft, updatedAt: candidate.updatedAt};
}

function legacyDraftVersion({draft, updatedAt}: DraftSnapshot): TaskDraftVersion {
    return {id: LEGACY_DRAFT_ID, draft, revision: `legacy:${updatedAt}`};
}

function includeLegacyDraft(
    versions: readonly TaskDraftVersion[],
    legacy: DraftSnapshot | null,
    migratedLegacy: DraftSnapshot | undefined,
): readonly TaskDraftVersion[] {
    if (!legacy || (legacy.updatedAt === migratedLegacy?.updatedAt && legacy.draft === migratedLegacy.draft)) {
        return versions;
    }
    return [...versions, legacyDraftVersion(legacy)];
}

function readStoredDrafts(storage: Pick<Storage, 'getItem'>, key: string, taskId: string): StoredDraftVersions | null {
    const raw = storage.getItem(key);
    if (raw === null || raw.length > MAX_STORED_RECORD_LENGTH * (MAX_DRAFT_VERSIONS + 1)) return null;
    const candidate = parseDraftRecord(raw);
    if (candidate?.version !== DRAFT_STORAGE_VERSION || candidate.taskId !== taskId) return null;

    const {alternateDrafts, draftRevisions, draftAuthors, migratedLegacy} = candidate;
    if (!isDraftSnapshot(candidate)) return null;
    if (migratedLegacy !== undefined && !isDraftSnapshot(migratedLegacy)) {
        throw new Error('Invalid migrated legacy draft');
    }
    if (alternateDrafts === undefined && raw.length > MAX_STORED_RECORD_LENGTH * (migratedLegacy ? 2 : 1)) return null;
    if (alternateDrafts !== undefined && (!Array.isArray(alternateDrafts) ||
        alternateDrafts.length >= MAX_DRAFT_VERSIONS || !alternateDrafts.every(isDraft))) {
        // A malformed recovery envelope may still hold durable code. Leave it intact.
        throw new Error('Invalid draft versions');
    }
    const drafts = [candidate.draft, ...(alternateDrafts ?? [])];
    if (draftRevisions === undefined && alternateDrafts === undefined &&
        draftAuthors === undefined && migratedLegacy === undefined) return null;
    if (!Array.isArray(draftRevisions) || draftRevisions.length !== drafts.length || !draftRevisions.every(isDraftRevision)) {
        throw new Error('Invalid draft revisions');
    }
    if (draftAuthors !== undefined && (!Array.isArray(draftAuthors) ||
        draftAuthors.length !== drafts.length || !draftAuthors.every(isStoredDraftAuthor))) {
        throw new Error('Invalid draft authors');
    }
    const versions = drafts.map<TaskDraftVersion>((draft, id) => {
        const version = {id, draft, revision: draftRevisions[id]};
        const author = draftAuthors?.[id];
        if (typeof author === 'string') return {...version, authorId: author};
        if (author) return {...version, authorId: author.authorId, requiresAuthor: true};
        return version;
    });
    return {versions, migratedLegacy};
}

function readPreference(key: string): DraftPreference | null {
    try {
        const value: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? 'null');
        if (!value || typeof value !== 'object') return null;
        const preference = value as Partial<DraftPreference>;
        if (typeof preference.versionId !== 'number' || !Number.isInteger(preference.versionId)) return null;
        return {versionId: preference.versionId};
    } catch {
        return null;
    }
}

export function rememberTaskDraftVersion(taskId: string, versionId: number): void {
    try {
        const preference: DraftPreference = {versionId};
        window.sessionStorage.setItem(taskDraftStorageKey(taskId), JSON.stringify(preference));
    } catch {
        // Reload affinity is optional. The actual versions are in the shared record.
    }
}

export function readTaskDraft(taskId: string): TaskDraftReadResult {
    try {
        const key = taskDraftStorageKey(taskId);
        const storage = window.localStorage;
        const stored = readStoredDrafts(storage, key, taskId);
        let legacy: DraftSnapshot | null = null;
        try {
            legacy = readLegacyDraft(storage, taskId);
        } catch (error) {
            // An unavailable legacy key does not invalidate the readable v2 drafts.
            if (!stored) throw error;
        }
        const versions = includeLegacyDraft(stored?.versions ?? [], legacy, stored?.migratedLegacy);
        if (versions.length === 0) return {kind: 'missing', storage: {kind: 'ready'}, versions};
        const preference = readPreference(key);
        const preferred = versions.find(version => version.id === preference?.versionId);
        const version = preferred ?? versions[0];
        return {
            kind: 'found',
            draft: version.draft,
            storage: {kind: 'saved'},
            version,
            versions,
            // Reload affinity identifies a slot. Replacement still requires its author proof.
            replacementPolicy: preference ? 'owner-only' : 'observed',
        };
    } catch {
        return {kind: 'missing', storage: SESSION_ONLY, versions: []};
    }
}

export type TaskDraftFacts = {
    readonly selected: TaskDraftReadResult;
    readonly nativeV1: string | null;
    readonly nativeV2: string | null;
    readonly incompatible: boolean;
};

/** Keep native occupancy separate from the selected branch so unreadable or malformed data cannot prove a clean starter. */
export function readTaskDraftFacts(taskId: string, recovery?: RecoveredTask): TaskDraftFacts {
    const key = taskDraftStorageKey(taskId);
    const legacyKey = legacyTaskDraftStorageKey(taskId);
    const nativeV2 = window.localStorage.getItem(key);
    const nativeV1 = window.localStorage.getItem(legacyKey);
    const native = {getItem: (name: string) => name === key ? nativeV2 : nativeV1};
    const legacy = readLegacyDraft(native, taskId);
    let stored: StoredDraftVersions | null = null;
    try {
        stored = readStoredDrafts(native, key, taskId);
    } catch {
        // Preserve the raw envelope for archive export and avoid claiming an untouched starter.
    }
    const nativeVersions = includeLegacyDraft(stored?.versions ?? [], legacy, stored?.migratedLegacy);
    const versions = [...nativeVersions, ...(recovery?.versions ?? [])];
    const preference = readPreference(key);
    const version = versions.find(item => item.id === preference?.versionId) ?? nativeVersions[0] ??
        recovery?.versions.find(item => item.id === recovery.effectiveId);
    const selected: TaskDraftReadResult = version
        ? {kind: 'found', draft: version.draft, storage: {kind: 'saved'}, version, versions,
            replacementPolicy: preference || version.id > LEGACY_DRAFT_ID ? 'owner-only' : 'observed'}
        : {kind: 'missing', storage: {kind: 'ready'}, versions};
    return {selected, nativeV1, nativeV2, incompatible: nativeV2 !== null && !stored || nativeV1 !== null && !legacy};
}

export function hasUntouchedStarter(facts: TaskDraftFacts): boolean {
    return facts.nativeV1 === null && facts.nativeV2 === null && facts.selected.kind === 'missing';
}

export function isLegacyDraftVersion(version: TaskDraftVersion): boolean {
    return version.id === LEGACY_DRAFT_ID || version.legacy === true;
}

function readDraftAuthorPreference(): DraftAuthorPreference | null | undefined {
    let value: string | null;
    try {
        value = window.sessionStorage.getItem(DRAFT_AUTHOR_KEY);
    } catch {
        return undefined;
    }
    if (isDraftAuthorId(value)) return {authorId: value};
    if (!value) return null;
    try {
        const parsed: unknown = JSON.parse(value);
        if (!parsed || typeof parsed !== 'object') return null;
        const {authorId, entryKey} = parsed as Partial<DraftAuthorPreference>;
        if (!isDraftAuthorId(authorId) || (entryKey !== undefined && (typeof entryKey !== 'string' || !entryKey))) return null;
        return {authorId, entryKey};
    } catch {
        return null;
    }
}

function canResumeDraftAuthor(
    preference: DraftAuthorPreference,
    entryKey: string | undefined,
    activeWorkspaces: readonly string[],
    hasPeer: boolean,
): boolean {
    const sameEntry = entryKey !== undefined && entryKey === preference.entryKey;
    if (entryKey && preference.entryKey && !sameEntry) return false;
    if (hasPeer) {
        // A copied preference needs corroboration from the browser's own navigation history.
        if (!sameEntry) return false;
        const timing = window.performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        if (timing?.type !== 'reload') return false;
    }
    const authorPrefix = `${DRAFT_PRESENCE_PREFIX}${preference.authorId}:`;
    const entrySuffix = `:${encodeURIComponent(entryKey ?? '')}`;
    return !activeWorkspaces.some(name => name.startsWith(authorPrefix) || (entryKey !== undefined && name.endsWith(entrySuffix)));
}

function holdWorkspaceLock(locks: LockManager, name: string): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
        void locks.request(name, {ifAvailable: true}, lock => {
            resolve(Boolean(lock));
            // The browser releases this grant on document teardown or explicit revocation.
            if (lock) return new Promise<void>(() => {});
        }).catch(reject);
    });
}

class TaskDraftOwner {
    private author: Promise<DraftAuthor | null> | null = null;
    private previousAuthor: DraftAuthorPreference | null | undefined;

    constructor(private readonly locks: LockManager | undefined) {
        void this.getAuthor();
    }

    getAuthor(): Promise<DraftAuthor | null> {
        this.author ??= this.claimAuthor().then(author => {
            if (author === null) this.author = null;
            return author;
        });
        return this.author;
    }

    private async claimAuthor(): Promise<DraftAuthor | null> {
        const locks = this.locks;
        if (!locks) return null;
        try {
            return await locks.request(DRAFT_WORKSPACE_GATE, async () => {
                const {held} = await locks.query();
                if (!held) return null;
                const solo = held.find(({name}) => name?.startsWith(DRAFT_SOLO_PREFIX));
                const activeWorkspaces = held.flatMap(({name}) => name?.startsWith(DRAFT_PRESENCE_PREFIX) ? [name] : []);
                const hasPeer = Boolean(solo) || activeWorkspaces.length > 0;
                // A later admission revokes solo proof even if this peer subsequently closes.
                // The stolen lock is only a token. It never protects work in progress.
                if (solo?.name) await locks.request(solo.name, {steal: true}, () => undefined);

                const documentId = crypto.randomUUID();
                const entryKey = (window as DraftNavigationWindow).navigation?.currentEntry?.key || undefined;
                const preference = readDraftAuthorPreference();
                const authorId = preference && canResumeDraftAuthor(preference, entryKey, activeWorkspaces, hasPeer)
                    ? preference.authorId : documentId;
                const presence = `${DRAFT_PRESENCE_PREFIX}${authorId}:${documentId}:${encodeURIComponent(entryKey ?? '')}`;
                if (!await holdWorkspaceLock(locks, presence)) return null;
                if (!hasPeer) await holdWorkspaceLock(locks, `${DRAFT_SOLO_PREFIX}${documentId}`).catch(() => false);

                const author = {authorId, documentId, entryKey};
                this.previousAuthor = preference;
                this.confirmAuthorPreference(author);
                return author;
            });
        } catch {
            return null;
        }
    }

    confirmAuthorPreference({authorId, entryKey}: DraftAuthorPreference): boolean {
        const preference = readDraftAuthorPreference();
        if (preference?.authorId === authorId && preference.entryKey === entryKey) return true;
        // An unreadable key may hold the tab's previous identity.
        if (preference === undefined) return false;
        if (preference && (preference.authorId !== this.previousAuthor?.authorId ||
            preference.entryKey !== this.previousAuthor?.entryKey)) return false;
        try {
            window.sessionStorage.setItem(DRAFT_AUTHOR_KEY, JSON.stringify({authorId, entryKey}));
            const saved = readDraftAuthorPreference();
            return saved?.authorId === authorId && saved.entryKey === entryKey;
        } catch {
            return false;
        }
    }

    async tryReplace(
        version: TaskDraftVersion,
        author: DraftAuthor,
        replacementPolicy: DraftReplacementPolicy,
        replace: () => TaskDraftWriteResult,
        signal?: AbortSignal,
    ): Promise<TaskDraftWriteResult | null> {
        if (version.requiresAuthor) return version.authorId === author.documentId ? replace() : null;
        if (version.authorId === author.authorId) return replace();
        const locks = this.locks;
        if (replacementPolicy === 'owner-only' || !locks) return null;
        // Hold the admission gate through the write. Checking the native token avoids
        // relying on when a suspended document receives the revocation notification.
        return locks.request(DRAFT_WORKSPACE_GATE, {signal}, async () => {
            const snapshot = await locks.query().catch(() => null);
            const hasSoloProof = snapshot?.held?.some(({name}) => name === `${DRAFT_SOLO_PREFIX}${author.documentId}`);
            return hasSoloProof ? replace() : null;
        });
    }
}

let documentDraftOwner: TaskDraftOwner | undefined;

export function getTaskDraftOwner(): TaskDraftOwner {
    documentDraftOwner ??= new TaskDraftOwner(window.navigator?.locks);
    return documentDraftOwner;
}

export async function writeTaskDraft(
    taskId: string,
    draft: string,
    base: TaskDraftVersion | null,
    signal?: AbortSignal,
    owner?: TaskDraftOwner,
    replacementPolicy: DraftReplacementPolicy = 'observed',
    readRecovery?: () => Promise<RecoveredTask | undefined>,
): Promise<TaskDraftWriteResult> {
    if (!isDraft(draft)) return SESSION_ONLY;
    try {
        const key = taskDraftStorageKey(taskId);
        const locks = window.navigator?.locks;
        if (!locks) return SESSION_ONLY;
        const author = await owner?.getAuthor();
        if (owner && !author) return SESSION_ONLY;
        // The read, comparison, and replacement must use one origin-wide lock.
        return await locks.request(key, {signal}, async (): Promise<TaskDraftWriteResult> => {
            if (signal?.aborted) return SESSION_ONLY;
            let recovered: RecoveredTask | undefined;
            let recoveryKnown = true;
            try {
                recovered = await readRecovery?.();
            } catch {
                recoveryKnown = false;
            }
            if (signal?.aborted) return SESSION_ONLY;
            const storage = window.localStorage;
            const stored = readStoredDrafts(storage, key, taskId);
            const versions = stored?.versions ?? [];
            const protectedVersions = recovered?.versions ?? [];
            const save = (id: number): TaskDraftWriteResult => {
                if (id >= MAX_DRAFT_VERSIONS || signal?.aborted) return SESSION_ONLY;
                // An append at capacity must keep the live edit in the tab and preserve every protected branch.
                if (id === versions.length && versions.length + protectedVersions.filter(branch => !isLegacyDraftVersion(branch)).length >= MAX_DRAFT_VERSIONS) {
                    return SESSION_ONLY;
                }
                const legacy = readLegacyDraft(storage, taskId);
                let migratedLegacy = stored?.migratedLegacy;
                // Consume the observed baseline on the first successful v2 edit only.
                // The old writer still owns the live v1 key and can change it at any time.
                if (!stored && base && legacy && isSameDraftVersion(legacyDraftVersion(legacy), base)) {
                    migratedLegacy = legacy;
                }
                const requiresAuthor = owner && author && !owner.confirmAuthorPreference(author);
                // Returning to the same code still creates a distinct save in this slot.
                const version: TaskDraftVersion = {
                    id, draft, revision: crypto.randomUUID(),
                    ...(author ? {authorId: requiresAuthor ? author.documentId : author.authorId} : {}),
                    ...(requiresAuthor ? {requiresAuthor: true} : {}),
                };
                const next = [...versions];
                next[id] = version;
                const draftAuthors = next.map<StoredDraftAuthor>(item => {
                    if (!item.authorId) return null;
                    return item.requiresAuthor ? {authorId: item.authorId, requiresAuthor: true} : item.authorId;
                });
                const record: StoredTaskDraft = {
                    version: DRAFT_STORAGE_VERSION,
                    taskId,
                    draft: next[0].draft,
                    updatedAt: Date.now(),
                    draftRevisions: next.map(item => item.revision),
                    ...(draftAuthors.some(Boolean) ? {draftAuthors} : {}),
                    ...(next.length > 1 ? {alternateDrafts: next.slice(1).map(item => item.draft)} : {}),
                    ...(migratedLegacy ? {migratedLegacy} : {}),
                };
                const raw = JSON.stringify(record);
                const maxLength = MAX_STORED_RECORD_LENGTH * (next.length + (migratedLegacy ? 1 : 0));
                if (raw.length > maxLength) return SESSION_ONLY;
                storage.setItem(key, raw);
                return {kind: 'saved', version, versions: [...includeLegacyDraft(next, legacy, migratedLegacy), ...protectedVersions], recoveryKnown};
            };

            const current = base && versions[base.id];
            if (base && current && isSameDraftVersion(current, base)) {
                if (replacementPolicy === 'observed' && !current.authorId) return save(current.id);
                if (owner && author) {
                    const replaced = await owner.tryReplace(current, author, replacementPolicy, () => save(current.id), signal);
                    if (replaced) return replaced;
                }
            }
            // An authorized native replacement keeps occupancy and native precedence intact.
            // An append needs a current recovery read to prove capacity and preserve every branch.
            return recoveryKnown ? save(versions.length) : SESSION_ONLY;
        });
    } catch {
        return SESSION_ONLY;
    }
}
