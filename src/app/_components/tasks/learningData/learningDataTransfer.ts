import type {CatalogTask} from '../catalog/taskCatalog';
import {
    accessLearningData,
    CUSTOM_TASK_DOCUMENT_KEY,
    LAST_LEARNING_TASK_KEY,
    LEARNING_TASK_PREFIX,
    learningTaskKey,
    readLearningCustomTasks,
} from '../customTasks/customTaskStorage';
import {exportCustomTasks, preflightCustomTaskImport, readStoredCustomTasks} from '../customTasks/customTaskTransfer';
import type {CustomTaskRecord} from '../customTasks/customTaskTypes';
import {
    getTaskIdFromDraftStorageKey,
    getTaskIdFromSavedSolutionKey,
    FIRST_RECOVERED_DRAFT_ID,
    hasUntouchedStarter,
    isLegacyDraftVersion,
    MAX_DRAFT_LENGTH,
    MAX_DRAFT_VERSIONS,
    readTaskDraftFacts,
    savedSolutionStorageKey,
    withTaskDraftLocks,
    type TaskDraftFacts,
} from '../context/taskDraftStorage';
import {
    isLearningDigest,
    learningDigest,
    matchesCompletion,
    readTaskLearningRecord,
    taskCodeDigest,
    taskTestContract,
    type CompletionIdentity,
    type LearningProgress,
    type TaskLearningRecord,
} from '../context/taskWorkspaceState';
import {readSavedSolutionOwner, type SavedSolutionOwner, type SolutionHistorySource} from '../practice/solutionHistory';

export const MAX_LEARNING_BACKUP_BYTES = 16_777_216;
const MAX_TASK_ENTRIES = 500;
const MAX_EXPORT_CAPTURE_ATTEMPTS = 3;
const BACKUP_FORMAT = 'cattasks-learning';
const emptyIds: ReadonlySet<string> = new Set();

type PortableDraft = {readonly id: string; readonly code: string; readonly legacy?: true};
type PortableCompletion = {readonly contract: string; readonly code: string; readonly draftId?: string};
type PortableProgress = {
    readonly lastPracticeAt?: number;
    readonly attempted?: true;
    readonly completion?: PortableCompletion;
};
type BackupEntry = {
    readonly taskId: string;
    readonly drafts: readonly PortableDraft[];
    readonly effectiveDraftId?: string;
    readonly savedSolution?: string;
    readonly progress?: PortableProgress;
    readonly archive?: {readonly nativeV1: string | null; readonly nativeV2: string | null};
};
export type LearningBackupPayload = {
    readonly customTasks: {readonly version: 1; readonly tasks: readonly CustomTaskRecord[]};
    readonly entries: readonly BackupEntry[];
    readonly lastTaskId?: string;
    readonly archiveOnly?: true;
};
export type LearningBackupExport = {
    readonly text: string;
    readonly archiveOnly: boolean;
    readonly taskIds: readonly string[];
    readonly customTaskIds: readonly string[];
    readonly lastTaskId?: string;
};

const byteLength = (text: string) => new TextEncoder().encode(text).length;
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function validId(value: unknown): value is string {
    if (typeof value !== 'string' || !value.trim()) return false;
    try {
        encodeURIComponent(value);
        return true;
    } catch {
        return false;
    }
}

export async function serializeLearningBackup(payload: LearningBackupPayload): Promise<string> {
    const checksum = await learningDigest(JSON.stringify(payload));
    return JSON.stringify({format: BACKUP_FORMAT, version: 1, checksum, payload});
}

/** Only file validation failures carry messages suitable for the preview alert. */
export class LearningBackupValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'LearningBackupValidationError';
    }
}

function validateEntry(entry: unknown, archiveOnly: boolean): asserts entry is BackupEntry {
    if (!isRecord(entry)) throw new LearningBackupValidationError('A learning backup task entry must be an object.');
    if (!validId(entry.taskId)) throw new LearningBackupValidationError('A learning backup task ID is invalid.');
    if (!Array.isArray(entry.drafts)) throw new LearningBackupValidationError('Learning backup drafts must be an array.');
    if (entry.savedSolution !== undefined && typeof entry.savedSolution !== 'string') {
        throw new LearningBackupValidationError('The saved solution must be text.');
    }
    const draftIds = new Set<string>();
    let legacy = 0;
    for (const branch of entry.drafts) {
        if (!isRecord(branch) || !validId(branch.id) || draftIds.has(branch.id) || typeof branch.code !== 'string' ||
            (!archiveOnly && branch.code.length > MAX_DRAFT_LENGTH) || branch.legacy !== undefined && branch.legacy !== true) {
            throw new LearningBackupValidationError('A learning backup draft branch is invalid.');
        }
        if (branch.legacy) legacy += 1;
        draftIds.add(branch.id);
    }
    if (!archiveOnly && (entry.drafts.length - legacy > MAX_DRAFT_VERSIONS || legacy > 1)) {
        throw new LearningBackupValidationError('A learning backup task has too many draft branches.');
    }
    if ((draftIds.size > 0 || entry.effectiveDraftId !== undefined) &&
        (typeof entry.effectiveDraftId !== 'string' || !draftIds.has(entry.effectiveDraftId))) {
        throw new LearningBackupValidationError('The effective draft reference is invalid.');
    }
    if (entry.archive !== undefined && (!archiveOnly || !isRecord(entry.archive) ||
        ![entry.archive.nativeV1, entry.archive.nativeV2].every(value => value === null || typeof value === 'string'))) {
        throw new LearningBackupValidationError('Raw draft records require an Archive only backup.');
    }
    const progress = entry.progress;
    if (progress === undefined) return;
    if (!isRecord(progress) || (progress.lastPracticeAt !== undefined &&
        (typeof progress.lastPracticeAt !== 'number' || !Number.isSafeInteger(progress.lastPracticeAt) || progress.lastPracticeAt < 0)) ||
        (progress.attempted !== undefined && progress.attempted !== true) ||
        (progress.lastPracticeAt === undefined && progress.attempted !== true) ||
        'pending' in progress || 'testId' in progress) throw new LearningBackupValidationError('Learning progress is invalid.');
    const completion = progress.completion;
    if (completion !== undefined && (!isRecord(completion) || !isLearningDigest(completion.code) ||
        !isLearningDigest(completion.contract) || (completion.draftId !== undefined &&
        (typeof completion.draftId !== 'string' || !draftIds.has(completion.draftId))))) {
        throw new LearningBackupValidationError('The tested draft reference is invalid.');
    }
}

export async function parseLearningBackup(text: string): Promise<LearningBackupPayload> {
    if (text.length > MAX_LEARNING_BACKUP_BYTES || byteLength(text) > MAX_LEARNING_BACKUP_BYTES) {
        throw new LearningBackupValidationError('Learning backup exceeds 16 MiB.');
    }
    let envelope: unknown;
    try {
        envelope = JSON.parse(text);
    } catch {
        throw new LearningBackupValidationError('Learning backup JSON is invalid.');
    }
    if (!isRecord(envelope) || envelope.format !== BACKUP_FORMAT || envelope.version !== 1 ||
        !isLearningDigest(envelope.checksum) || !isRecord(envelope.payload)) {
        throw new LearningBackupValidationError('This is not a supported learning backup.');
    }
    const {payload} = envelope;
    if (await learningDigest(JSON.stringify(payload)) !== envelope.checksum) throw new LearningBackupValidationError('Learning backup checksum does not match.');
    const archiveOnly = payload.archiveOnly === true;
    if (!Array.isArray(payload.entries)) throw new LearningBackupValidationError('Learning backup entries must be an array.');
    if (payload.archiveOnly !== undefined && !archiveOnly) throw new LearningBackupValidationError('The archiveOnly flag must be true when present.');
    if (payload.lastTaskId !== undefined && !validId(payload.lastTaskId)) throw new LearningBackupValidationError('The lastTaskId is invalid.');
    if (!archiveOnly && payload.entries.length > MAX_TASK_ENTRIES) throw new LearningBackupValidationError('Learning backup exceeds 500 task entries.');
    const customText = JSON.stringify(payload.customTasks);
    if (typeof customText !== 'string') throw new LearningBackupValidationError('The custom task document is missing.');
    const custom = archiveOnly ? readStoredCustomTasks(customText) : preflightCustomTaskImport(customText, emptyIds, emptyIds);
    if (!custom.ok) throw new LearningBackupValidationError(custom.message);
    if (!custom.tasks.every(task => validId(task.id))) throw new LearningBackupValidationError('A custom task ID is invalid.');
    const ids = new Set<string>();
    const entries: BackupEntry[] = [];
    for (const entry of payload.entries) {
        validateEntry(entry, archiveOnly);
        if (ids.has(entry.taskId)) throw new LearningBackupValidationError('Learning backup has duplicate task entries.');
        ids.add(entry.taskId);
        entries.push(entry);
    }
    if (!archiveOnly && new Set([...ids, ...custom.tasks.map(task => task.id)]).size > MAX_TASK_ENTRIES) {
        throw new LearningBackupValidationError('Learning backup exceeds 500 task entries.');
    }
    return {customTasks: {version: 1, tasks: custom.tasks}, entries,
        ...(payload.lastTaskId !== undefined ? {lastTaskId: payload.lastTaskId} : {}),
        ...(archiveOnly ? {archiveOnly: true} : {})};
}

type Destination = {
    readonly record?: TaskLearningRecord;
    readonly drafts: TaskDraftFacts;
    readonly nativeSnapshot: string | null;
    readonly snapshot?: string;
};

function readDestination(taskId: string, record?: TaskLearningRecord): Destination {
    const drafts = readTaskDraftFacts(taskId, record?.recovery);
    const nativeSnapshot = window.localStorage.getItem(savedSolutionStorageKey(taskId));
    return {record, drafts, nativeSnapshot, snapshot: nativeSnapshot ?? record?.recovery?.savedSolution};
}

function portableDrafts({selected}: TaskDraftFacts): Pick<BackupEntry, 'drafts' | 'effectiveDraftId'> {
    const drafts = selected.versions.map((version, index): PortableDraft => ({
        id: String(index + 1), code: version.draft, legacy: isLegacyDraftVersion(version) ? true : undefined,
    }));
    const effectiveDraftId = selected.kind === 'found'
        ? drafts[selected.versions.findIndex(version => version.id === selected.version.id)]?.id : undefined;
    return {drafts, effectiveDraftId};
}

async function describeTestedCode(task: CatalogTask, code: string): Promise<CompletionIdentity> {
    const [contract, digest] = await Promise.all([taskTestContract(task), taskCodeDigest(code)]);
    return {contract, code: digest};
}

function portableCompletion(dest: Destination, tested: CompletionIdentity | undefined, draftId?: string): PortableCompletion | undefined {
    const learned = dest.record?.progress;
    if (!tested || learned?.pending) return undefined;
    const {selected} = dest.drafts;
    if (selected.kind === 'missing' && !hasUntouchedStarter(dest.drafts)) return undefined;
    const revision = selected.kind === 'found' ? selected.version.revision : undefined;
    return matchesCompletion(learned?.completion, {...tested, revision})
        ? {code: tested.code, contract: tested.contract, draftId} : undefined;
}

function portableProgress(learned?: LearningProgress, completion?: PortableCompletion): PortableProgress | undefined {
    return learned?.lastPracticeAt !== undefined || learned?.pending || learned?.attempted ? {
        // Pending attempts carry practice history into a backup without transferring their write authority.
        lastPracticeAt: learned.lastPracticeAt,
        attempted: learned.lastPracticeAt === undefined ? true : undefined,
        completion,
    } : undefined;
}

async function exportEntry(id: string, task: CatalogTask | undefined, dest: Destination): Promise<BackupEntry | null> {
    const {record, drafts, snapshot} = dest;
    const branches = portableDrafts(drafts);
    const learned = record?.progress;
    const tested = task && learned?.completion && !learned.pending
        ? await describeTestedCode(task, drafts.selected.kind === 'found' ? drafts.selected.draft : task.starterCode)
        : undefined;
    const progress = portableProgress(learned, portableCompletion(dest, tested, branches.effectiveDraftId));
    const archive = drafts.incompatible ? {nativeV1: drafts.nativeV1, nativeV2: drafts.nativeV2} : undefined;
    if (!branches.drafts.length && snapshot === undefined && !progress && !archive) return null;
    return {taskId: id, ...branches, savedSolution: snapshot, progress, archive};
}

function customFrom(values: ReadonlyMap<string, unknown>, builtInIds: ReadonlySet<string>) {
    const custom = readLearningCustomTasks(values.get(CUSTOM_TASK_DOCUMENT_KEY), builtInIds);
    if (!custom.ok) throw new Error(custom.message);
    return custom.tasks;
}

function nativeTaskIds(): Set<string> {
    const ids = new Set<string>();
    const storage = window.localStorage;
    for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        const id = key && (getTaskIdFromDraftStorageKey(key) ?? getTaskIdFromSavedSolutionKey(key));
        if (id) ids.add(id);
    }
    return ids;
}

function exportCustomFrom(values: ReadonlyMap<string, unknown>): readonly CustomTaskRecord[] {
    const raw = values.get(CUSTOM_TASK_DOCUMENT_KEY);
    if (typeof raw !== 'string') throw new Error('Custom tasks could not be read for this backup.');
    const custom = readStoredCustomTasks(raw);
    if (!custom.ok) throw new Error(custom.message);
    return custom.tasks;
}

function exportTaskIds(builtInIds: ReadonlySet<string>, custom: readonly CustomTaskRecord[], values: ReadonlyMap<string, unknown>) {
    const ids = nativeTaskIds();
    custom.forEach(task => ids.add(task.id));
    builtInIds.forEach(id => ids.add(id));
    for (const key of values.keys()) {
        if (key.startsWith(LEARNING_TASK_PREFIX)) ids.add(key.slice(LEARNING_TASK_PREFIX.length));
    }
    return ids;
}

type ExportDestination = Destination & {readonly owner: SavedSolutionOwner | null | undefined};

export class LearningBackupOwnerConflictError extends Error {
    constructor() {
        super('The saved copy belongs to a task from a different catalogue source. Restore access to the original task to export it.');
        this.name = 'LearningBackupOwnerConflictError';
    }
}

async function validateExportOwner(
    {owner, nativeSnapshot, snapshot}: ExportDestination, source: SolutionHistorySource | undefined,
): Promise<void> {
    if (owner === null) return;
    if (owner === undefined) throw new Error('Saved copy ownership could not be read.');

    // A failed replacement can leave the previous native bytes. Null means there was no native copy.
    const digest = nativeSnapshot === null ? null : await taskCodeDigest(nativeSnapshot);
    if (digest !== owner.previousNativeDigest && digest !== owner.nextNativeDigest) {
        throw new Error('Saved copy ownership could not be verified.');
    }
    // A failed first Save in an empty slot does not claim a recovery copy imported later.
    if (digest === null && (snapshot === undefined || !owner.previousWasImported)) return;

    if (source === undefined) throw new Error('The saved copy’s catalogue source is unavailable.');
    if (source !== owner.source) throw new LearningBackupOwnerConflictError();
}

type ExportSnapshot = {
    readonly custom: readonly CustomTaskRecord[];
    readonly pointer: unknown;
    readonly entries: readonly (readonly [string, ExportDestination])[];
};

type ExportCapture = {readonly kind: 'captured'; readonly snapshot: ExportSnapshot} |
    {readonly kind: 'expand'; readonly uncovered: readonly string[]};

async function captureExport(builtInIds: ReadonlySet<string>, signal?: AbortSignal): Promise<ExportSnapshot> {
    const keys = [CUSTOM_TASK_DOCUMENT_KEY, LAST_LEARNING_TASK_KEY];
    const options = {includeLearningTasks: true, signal};
    const ids = await accessLearningData(keys,
        values => exportTaskIds(builtInIds, exportCustomFrom(values), values), options);
    for (let attempt = 0; attempt < MAX_EXPORT_CAPTURE_ATTEMPTS; attempt += 1) {
        const capture = await withTaskDraftLocks([...ids], () => accessLearningData<ExportCapture>(keys, values => {
            const custom = exportCustomFrom(values);
            const required = exportTaskIds(builtInIds, custom, values);
            const uncovered = [...required].filter(id => !ids.has(id));
            if (uncovered.length) return {kind: 'expand', uncovered};
            const snapshot: ExportSnapshot = {
                custom,
                pointer: values.get(LAST_LEARNING_TASK_KEY),
                entries: Array.from(required, id => {
                    const destination = readDestination(id, readTaskLearningRecord(values.get(learningTaskKey(id))));
                    return [id, {...destination, owner: readSavedSolutionOwner(id)}] as const;
                }),
            };
            return {kind: 'captured', snapshot};
        }, options), signal);
        if (capture.kind === 'captured') return capture.snapshot;
        // A disjoint writer can add an ID before capture. Release and reacquire the full set in lock order.
        capture.uncovered.forEach(id => ids.add(id));
    }
    throw new Error('Learning data changed during export.');
}

export async function exportLearningBackup(builtIns: readonly CatalogTask[], signal?: AbortSignal): Promise<LearningBackupExport> {
    const builtInIds = new Set(builtIns.map(task => task.id));
    const captured = await captureExport(builtInIds, signal);
    signal?.throwIfAborted();
    const tasks = new Map([...captured.custom.map(task => ({...task, ordinal: 0})), ...builtIns].map(task => [task.id, task]));
    await Promise.all(captured.entries.map(([id, dest]) => {
        const source = builtInIds.has(id) ? 'builtin' : tasks.has(id) ? 'custom' : undefined;
        return validateExportOwner(dest, source);
    }));
    signal?.throwIfAborted();
    const entries = (await Promise.all(captured.entries.map(([id, dest]) => exportEntry(id, tasks.get(id), dest))))
        .filter(entry => entry !== null);
    signal?.throwIfAborted();
    const customText = exportCustomTasks(captured.custom);
    const archiveOnly = new Set([...entries.map(entry => entry.taskId), ...captured.custom.map(task => task.id)]).size > MAX_TASK_ENTRIES ||
        entries.some(entry => entry.archive || entry.drafts.filter(draft => !draft.legacy).length > MAX_DRAFT_VERSIONS ||
            entry.drafts.filter(draft => draft.legacy).length > 1 || !validId(entry.taskId)) ||
        !preflightCustomTaskImport(customText, builtInIds, emptyIds).ok;
    const lastTaskId = typeof captured.pointer === 'string' && validId(captured.pointer) ? captured.pointer : undefined;
    const payload: LearningBackupPayload = {
        customTasks: {version: 1, tasks: captured.custom},
        entries,
        lastTaskId,
        archiveOnly: archiveOnly ? true : undefined,
    };
    const summary = {taskIds: entries.map(entry => entry.taskId), customTaskIds: captured.custom.map(task => task.id), lastTaskId};
    let text = await serializeLearningBackup(payload);
    signal?.throwIfAborted();
    const oversized = !archiveOnly && byteLength(text) > MAX_LEARNING_BACKUP_BYTES;
    if (oversized) text = await serializeLearningBackup({...payload, archiveOnly: true});
    signal?.throwIfAborted();
    return {...summary, text, archiveOnly: archiveOnly || oversized};
}

type RestoreComparison = {
    readonly additions: readonly string[];
    readonly duplicates: readonly string[];
    readonly conflicts: readonly string[];
    readonly unavailable: readonly string[];
    readonly pointer?: string;
};

type RestoreEntry = {
    readonly id: string;
    readonly custom?: CustomTaskRecord;
    readonly source?: BackupEntry;
    readonly completion?: PortableCompletion;
    readonly tested?: CompletionIdentity;
};

export type LearningRestorePreview = RestoreComparison & {
    readonly archiveOnly: boolean;
    readonly signature: string;
    readonly candidates: readonly RestoreEntry[];
};

function transferableCompletion(tested: CompletionIdentity | undefined, source?: BackupEntry): PortableCompletion | undefined {
    const completion = source?.progress?.completion;
    return tested && completion && completion.draftId === source?.effectiveDraftId &&
        completion.contract === tested.contract && completion.code === tested.code ? completion : undefined;
}

function sameEntry(dest: Destination, entry: RestoreEntry): boolean {
    if (!entry.source) return !hasLearningWork(dest);
    const {drafts, effectiveDraftId} = portableDrafts(dest.drafts);
    const source = entry.source;
    const sameDrafts = drafts.length === source.drafts.length && drafts.every((draft, index) =>
        draft.code === source.drafts[index].code && draft.legacy === source.drafts[index].legacy);
    if (dest.drafts.incompatible || !sameDrafts ||
        drafts.findIndex(draft => draft.id === effectiveDraftId) !== source.drafts.findIndex(draft => draft.id === source.effectiveDraftId) ||
        source.savedSolution !== dest.snapshot) return false;
    const stored = dest.record?.progress;
    if (stored?.pending) return false;
    // The effective code already matches the source, so its preview digests also verify the current destination revision.
    const actual = portableProgress(stored, portableCompletion(dest, entry.tested, effectiveDraftId));
    const expected = portableProgress(source.progress, entry.completion);
    return actual?.lastPracticeAt === expected?.lastPracticeAt && actual?.attempted === expected?.attempted &&
        actual?.completion?.code === expected?.completion?.code && actual?.completion?.contract === expected?.completion?.contract;
}

function hasLearningWork(dest: Destination): boolean {
    const {drafts, nativeSnapshot, record} = dest;
    const progress = record?.progress;
    return drafts.nativeV1 !== null || drafts.nativeV2 !== null || nativeSnapshot !== null ||
        record?.recovery !== undefined || progress?.pending !== undefined || progress?.attempted === true ||
        progress?.lastPracticeAt !== undefined || progress?.completion !== undefined;
}

function compareRestore(
    candidates: readonly RestoreEntry[], values: ReadonlyMap<string, unknown>, builtInIds: ReadonlySet<string>, lastTaskId?: string,
) {
    const tasks = customFrom(values, builtInIds);
    const custom = new Map(tasks.map(task => [task.id, task]));
    const additions: string[] = [];
    const duplicates: string[] = [];
    const conflicts: string[] = [];
    const unavailable: string[] = [];
    const evidence: unknown[] = [];
    for (const entry of candidates) {
        const {id} = entry;
        const existing = custom.get(id);
        if (!builtInIds.has(id) && !existing && !entry.custom) {
            unavailable.push(id);
            continue;
        }
        const dest = readDestination(id, readTaskLearningRecord(values.get(learningTaskKey(id))));
        evidence.push([id, existing, dest.drafts.nativeV1, dest.drafts.nativeV2, dest.nativeSnapshot, dest.record,
            portableDrafts(dest.drafts).effectiveDraftId]);
        if (entry.custom && (builtInIds.has(id) || existing && exportCustomTasks([existing]) !== exportCustomTasks([entry.custom]))) {
            conflicts.push(id);
        } else if (hasLearningWork(dest)) {
            if (sameEntry(dest, entry) && (!entry.custom || existing)) duplicates.push(id);
            else conflicts.push(id);
        } else if (!entry.source && existing) {
            duplicates.push(id);
        } else {
            additions.push(id);
        }
    }
    const priorPointer = values.get(LAST_LEARNING_TASK_KEY);
    const pointer = priorPointer === undefined && lastTaskId &&
        (builtInIds.has(lastTaskId) || custom.has(lastTaskId) || additions.includes(lastTaskId)) ? lastTaskId : undefined;
    const comparison: RestoreComparison = {additions, duplicates, conflicts, unavailable, pointer};
    return {comparison, signature: JSON.stringify([comparison, evidence, priorPointer]), tasks};
}

const restoreKeys = (candidates: readonly RestoreEntry[]) =>
    [CUSTOM_TASK_DOCUMENT_KEY, LAST_LEARNING_TASK_KEY, ...candidates.map(entry => learningTaskKey(entry.id))];

export async function previewLearningRestore(
    payload: LearningBackupPayload, builtIns: readonly CatalogTask[],
): Promise<LearningRestorePreview> {
    if (payload.archiveOnly) return {archiveOnly: true, signature: '', candidates: [], additions: [], duplicates: [], conflicts: [], unavailable: []};
    const builtInIds = new Set(builtIns.map(task => task.id));
    const sourceTasks = new Map(payload.customTasks.tasks.map(task => [task.id, task]));
    const sourceEntries = new Map(payload.entries.map(entry => [entry.taskId, entry]));
    const source = [...new Set([...sourceTasks.keys(), ...sourceEntries.keys()])].map(id =>
        ({id, custom: sourceTasks.get(id), source: sourceEntries.get(id)}));
    const values = await accessLearningData(restoreKeys(source), snapshot => snapshot);
    const destinationTasks = new Map(customFrom(values, builtInIds).map(task => [task.id, task]));
    const candidates = await Promise.all(source.map(async entry => {
        const {id, custom, source: backupEntry} = entry;
        const definition = custom ?? destinationTasks.get(id);
        const task = builtIns.find(item => item.id === id) ?? (definition && {...definition, ordinal: 0});
        const stored = task && backupEntry ? readTaskLearningRecord(values.get(learningTaskKey(id))) : undefined;
        const tested = task && backupEntry && (backupEntry.progress?.completion || stored?.progress?.completion)
            ? await describeTestedCode(task, backupEntry.drafts.find(branch => branch.id === backupEntry.effectiveDraftId)?.code ?? task.starterCode)
            : undefined;
        return {...entry, tested, completion: transferableCompletion(tested, backupEntry)};
    }));
    const {comparison, signature} = compareRestore(candidates, values, builtInIds, payload.lastTaskId);
    return {...comparison, signature, candidates, archiveOnly: false};
}

function makeRecovery(entry: RestoreEntry): TaskLearningRecord | undefined {
    const source = entry.source;
    if (!source) return undefined;
    const versions = source.drafts.map((draft, index) => ({
        id: FIRST_RECOVERED_DRAFT_ID + index,
        revision: crypto.randomUUID(),
        draft: draft.code,
        legacy: draft.legacy,
    }));
    // Bind the portable completion to the destination's effective revision, even when it is not first.
    const effective = versions[source.drafts.findIndex(draft => draft.id === source.effectiveDraftId)];
    const recovery = versions.length || source.savedSolution !== undefined
        ? {versions, effectiveId: effective?.id, savedSolution: source.savedSolution} : undefined;
    const progress: LearningProgress | undefined = source.progress && {
        lastPracticeAt: source.progress.lastPracticeAt,
        attempted: source.progress.attempted,
        completion: entry.completion && {contract: entry.completion.contract, code: entry.completion.code, revision: effective?.revision},
    };
    return recovery || progress ? {recovery, progress} : undefined;
}

export class LearningRestoreReadError extends Error {
    constructor(cause: unknown) {
        super('The learning restore destination could not be read.', {cause});
        this.name = 'LearningRestoreReadError';
    }
}

export async function restoreLearningBackup(
    preview: LearningRestorePreview, payload: LearningBackupPayload, builtIns: readonly CatalogTask[], signal: AbortSignal,
): Promise<'restored' | 'changed'> {
    if (preview.archiveOnly || payload.archiveOnly) throw new Error('Archive only backups cannot be restored.');
    const {candidates} = preview;
    const builtInIds = new Set(builtIns.map(task => task.id));
    const records = new Map(candidates.map(entry => [entry.id, makeRecovery(entry)]));
    let checkedDestination = false;
    return withTaskDraftLocks(candidates.map(entry => entry.id), () => accessLearningData(
        restoreKeys(candidates), (values, put) => {
            // This synchronous comparison sees both the locked native keys and the commit transaction's latest records.
            const {comparison, signature, tasks} = compareRestore(candidates, values, builtInIds, payload.lastTaskId);
            checkedDestination = true;
            if (preview.signature !== signature) return 'changed';
            const additions = new Set(comparison.additions);
            const custom = [...tasks];
            for (const entry of candidates) {
                if (!additions.has(entry.id)) continue;
                if (entry.custom && !custom.some(task => task.id === entry.id)) custom.push(entry.custom);
                const record = records.get(entry.id);
                if (record) put(learningTaskKey(entry.id), record);
            }
            if (custom.length !== tasks.length) put(CUSTOM_TASK_DOCUMENT_KEY, exportCustomTasks(custom));
            if (comparison.pointer !== undefined) put(LAST_LEARNING_TASK_KEY, comparison.pointer);
            return 'restored';
        }, {write: true, signal},
    ), signal).catch(cause => {
        if (!checkedDestination && !signal.aborted) throw new LearningRestoreReadError(cause);
        throw cause;
    });
}
