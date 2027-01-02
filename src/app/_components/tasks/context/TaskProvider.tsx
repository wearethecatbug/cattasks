'use client';
import React, {createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import type {CatalogTask} from '../catalog/taskCatalog';
import {getTaskCatalogueRow, getTaskProgressStatus, type TaskCatalogueRow, type TaskProgressStatus} from '../catalog/taskCatalogueRows';
import {accessLearningData, appendCustomTasks, getCustomTaskExport, LAST_LEARNING_TASK_KEY, learningTaskKey, loadCustomTasks} from '../customTasks/customTaskStorage';
import {exportCustomTasks as serializeCustomTasks, preflightCustomTaskImport} from '../customTasks/customTaskTransfer';
import type {CustomTaskRecord, CustomTaskResult, CustomTaskTopic} from '../customTasks/customTaskTypes';
import {useTasksArr} from '../hooks/UseTasks';
import {
    beginTaskRun,
    changeTaskDraftBranch,
    clearTaskSelection,
    completeTaskRun,
    createTaskWorkspaceState,
    getCurrentTestReplay,
    hasMeaningfulTaskDraft,
    hydrateTaskDraft,
    isFullTestPass,
    matchesCompletion,
    readTaskLearningRecord,
    taskCodeDigest,
    taskTestContract,
    type CompletionIdentity,
    type LearningProgress,
    type TaskLearningRecord,
    type ContentTab,
    type TaskRunRecord,
    type TaskRunToken,
    type TaskTestReplay,
    type TaskWorkspace,
    type TaskWorkspaceState,
    selectTask as selectTaskState,
    setTaskDraft as setTaskDraftState,
} from './taskWorkspaceState';
import type {IsolatedTaskRequest, IsolatedTaskResult} from '../lib/IsolatedTaskRunner';
import {exportLearningBackup, previewLearningRestore, restoreLearningBackup, type LearningBackupExport, type LearningBackupPayload, type LearningRestorePreview} from '../learningData/learningDataTransfer';
import {
    getTaskDraftOwner,
    getTaskIdFromDraftStorageKey,
    hasUntouchedStarter,
    isSameDraftVersion,
    readTaskDraft,
    readTaskDraftFacts,
    rememberTaskDraftVersion,
    writeTaskDraft,
    withTaskDraftLocks,
    type DraftReplacementPolicy,
    type DraftStorageState,
    type TaskDraftReadResult,
    type TaskDraftFacts,
    type TaskDraftVersion,
} from './taskDraftStorage';

type TaskDraftView = {
    readonly storage: DraftStorageState;
    readonly versions: readonly TaskDraftVersion[];
};

type TaskDraftSession = {
    base: TaskDraftVersion | null;
    replacementPolicy: DraftReplacementPolicy;
    versions: readonly TaskDraftVersion[];
    lastReadRecord?: TaskLearningRecord;
    pending: string | null;
    request: AbortController | null;
    storage: DraftStorageState;
    write?: Promise<void>;
};

type ProgressIssue = {readonly taskId: string; readonly blocked?: true; readonly retry?: () => Promise<void>};
type PreparedTest = {
    readonly contract: string;
    readonly suspended?: CompletionIdentity;
    readonly fenced: boolean;
    readonly previousTestId?: string;
    readonly previousPendingId?: string;
};
type ActiveTest = {
    readonly id: string;
    readonly task: CatalogTask;
    readonly token: TaskRunToken;
    readonly code: string;
    readonly abort: () => void;
    prepared: Promise<PreparedTest | null>;
    acceptedAt?: number;
};

type TaskDraftProjection = {
    readonly record?: TaskLearningRecord;
    readonly selected: TaskDraftReadResult;
};

type DurableTaskView = TaskDraftProjection & {
    readonly task: CatalogTask;
    readonly status: TaskProgressStatus;
};

type CatalogueDefinition = {
    readonly tasks: readonly CatalogTask[];
    readonly positionById: ReadonlyMap<string, number>;
    readonly customTopics: ReadonlyMap<string, CustomTaskTopic | undefined>;
};

type CatalogueRows = {
    readonly definition: CatalogueDefinition;
    readonly rows: readonly TaskCatalogueRow[];
};

type LearningChange = {readonly kind: 'task'; readonly id: string} | {readonly kind: 'pointer' | 'restore'};
type TaskSelectionCommit = (isCurrent: () => boolean) => void;
type TaskSelectionOptions = {
    readonly beforeCommit?: TaskSelectionCommit;
    readonly fromFocusNavigation?: boolean;
};

export type TaskNavigationDirection = 'previous' | 'next';

type TaskNavigation = {
    tasks: readonly CatalogTask[];
    catalogError: Error | null;
    selectedTask: CatalogTask | null;
    selectedFromFocusNavigation: boolean;
    hasPendingSelection: boolean;
    selectPreviousTask: () => void;
    selectNextTask: () => void;
    selectFocusAdjacentTask: (direction: TaskNavigationDirection) => void;
    previousTaskDisabled: boolean;
    nextTaskDisabled: boolean;
};

type TaskCatalogue = {
    catalogueRows: readonly TaskCatalogueRow[];
    catalogError: Error | null;
    retryCatalog: () => void;
    selectTask: (id: string, beforeCommit?: TaskSelectionCommit) => void;
    customTasks: readonly CustomTaskRecord[];
};

type LearningBackup = {
    hasSessionOnlyLearning: boolean;
    buildLearningBackup: (signal: AbortSignal) => Promise<LearningBackupExport>;
    previewLearningBackup: (payload: LearningBackupPayload) => Promise<LearningRestorePreview>;
    applyLearningBackup: (preview: LearningRestorePreview, payload: LearningBackupPayload, signal: AbortSignal) => Promise<'restored' | 'changed'>;
};

type CustomTaskManagement = {
    customStorageError: string | null;
    customStorageReady: boolean;
    addCustomTasks: (incoming: readonly CustomTaskRecord[], signal?: AbortSignal) => Promise<boolean>;
    prepareCustomTaskImport: (text: string) => CustomTaskResult;
    exportCustomTasks: () => Promise<string | null>;
    retryCustomStorage: () => void;
    recoveryCustomTaskExport: string | null;
};

type TaskContextValue = TaskNavigation & TaskCatalogue & LearningBackup & CustomTaskManagement & {
    selectedId: string | null;
    selectedWorkspace: TaskWorkspace | null;
    selectedTestReplay: TaskTestReplay | undefined;
    isCurrentTestReplay: (replay: TaskTestReplay) => boolean;
    activeContentTab: ContentTab;
    selectContentTab: (tab: ContentTab) => void;
    setSelectedDraft: (draft: string, taskId?: string) => boolean;
    selectedDraftStorage: DraftStorageState;
    selectedDraftBase: TaskDraftVersion | null;
    selectedDraftVersions: readonly TaskDraftVersion[];
    persistSelectedDraft: () => void;
    selectDraftVersion: (version: TaskDraftVersion) => boolean;
    beginSelectedRun: (mode: TaskRunRecord['mode'], requestId: string, code: string, abort: () => void) => Promise<TaskRunToken | null>;
    cancelRun: (token?: TaskRunToken) => void;
    completeRun: (token: TaskRunToken, result: IsolatedTaskResult, request: IsolatedTaskRequest) => void;
    continueTask: CatalogTask | null;
    pointerSessionOnly: boolean;
    progressIssue: ProgressIssue | null;
    retryProgress: () => void;
    learningReadError: boolean;
    retryLearningRead: () => void;
    learningRevision: number;
};

const TaskContext = createContext<TaskContextValue | undefined>(undefined);
const TaskNavigationContext = createContext<TaskNavigation | undefined>(undefined);
const TaskCatalogueContext = createContext<TaskCatalogue | undefined>(undefined);
const LearningBackupContext = createContext<LearningBackup | undefined>(undefined);
const CustomTaskManagementContext = createContext<CustomTaskManagement | undefined>(undefined);
const EMPTY_DRAFT_VIEW: TaskDraftView = {storage: {kind: 'ready'}, versions: []};
const EMPTY_CATALOGUE_ROWS: readonly TaskCatalogueRow[] = [];

function adjacentTasks({tasks, positionById}: CatalogueDefinition, selectedId: string | null, pendingId: string | null) {
    const pendingIndex = pendingId === null ? undefined : positionById.get(pendingId);
    const index = pendingIndex ?? (selectedId === null ? undefined : positionById.get(selectedId)) ?? -1;
    return {previous: tasks[index - 1], next: tasks[index + 1]};
}

function catalogueTask({tasks, positionById}: CatalogueDefinition, id: string | null): CatalogTask | undefined {
    const index = id === null ? undefined : positionById.get(id);
    return index === undefined ? undefined : tasks[index];
}

function hasPendingDrafts(sessions: ReadonlyMap<string, TaskDraftSession>): boolean {
    for (const session of sessions.values()) {
        if (session.pending !== null) return true;
    }
    return false;
}

function hasSavedDraftProgress(task: CatalogTask, restored: TaskDraftReadResult): boolean {
    return restored.kind === 'found' && hasMeaningfulTaskDraft(restored.draft, task.starterCode);
}

const LEARNING_CHANNEL = 'cattasks.learning-data.v1';

function identityFor(task: CatalogTask, code: string, contract: string, digest: string, facts: TaskDraftFacts,
                     session?: TaskDraftSession): CompletionIdentity | undefined {
    const {selected} = facts;
    if (selected.kind === 'found') {
        if (selected.draft !== code || session && !isSameDraftVersion(session.base, selected.version)) return undefined;
        return {contract, code: digest, revision: selected.version.revision};
    }
    return code === task.starterCode && !session?.base && !session?.pending && hasUntouchedStarter(facts)
        ? {contract, code: digest} : undefined;
}

function readLearningTask(id: string) {
    const key = learningTaskKey(id);
    return accessLearningData([key], values => readTaskLearningRecord(values.get(key)));
}

async function projectLearning(task: CatalogTask, record?: TaskLearningRecord): Promise<DurableTaskView> {
    const facts = readTaskDraftFacts(task.id, record?.recovery);
    const progress = record?.progress;
    const {selected} = facts;
    let status: TaskProgressStatus = hasSavedDraftProgress(task, selected) || progress?.pending ||
        progress?.attempted || progress?.lastPracticeAt !== undefined ? 'In progress' : 'Not started';
    if (progress?.completion && !progress.pending) {
        const code = selected.kind === 'found' ? selected.draft : task.starterCode;
        const [contract, digest] = await Promise.all([taskTestContract(task), taskCodeDigest(code)]);
        if (matchesCompletion(progress.completion, identityFor(task, code, contract, digest, facts))) status = 'Completed';
    }
    return {task, status, record, selected};
}

function eligibleDurableStatus(task: CatalogTask, workspace: TaskWorkspace | undefined, isCurrent: boolean,
                               view: DurableTaskView | undefined, base: TaskDraftVersion | null | undefined): TaskProgressStatus | undefined {
    if (!view || view.task !== task) return undefined;
    const sameBranch = view.selected.kind === 'found' ? isSameDraftVersion(base, view.selected.version) : !base;
    if (!workspace) return isCurrent && !sameBranch && view.status === 'Completed' ? 'In progress' : view.status;
    // A Run preserves only verified durable completion. Other Run status comes from live practice.
    if (workspace.draftGeneration === 0 && !workspace.hasStartedTest && sameBranch &&
        workspace.draft === (view.selected.kind === 'found' ? view.selected.draft : task.starterCode) &&
        (workspace.runGeneration === 0 || view.status === 'Completed')) return view.status;
    return undefined;
}

function updateLearningProgress(
    id: string, update: (progress: LearningProgress, record: TaskLearningRecord) => LearningProgress,
): Promise<LearningProgress> {
    const key = learningTaskKey(id);
    return accessLearningData([key], (values, put) => {
        const record = readTaskLearningRecord(values.get(key)) ?? {};
        const previous = record.progress ?? {};
        const progress = update(previous, record);
        if (progress !== previous) put(key, {...record, progress});
        return progress;
    }, {write: true});
}

export function TaskProvider({children}: { children: React.ReactNode }) {
    const {tasks, error: catalogError, retry: retryCatalog} = useTasksArr();
    const [workspaceState, setWorkspaceState] = useState<TaskWorkspaceState>(createTaskWorkspaceState);
    const [focusSelectionGeneration, setFocusSelectionGeneration] = useState<number | null>(null);
    const [draftViews, setDraftViews] = useState<ReadonlyMap<string, TaskDraftView>>(new Map());
    const savedDraftProgress = useRef(new Set<string>());
    const durableViews = useRef(new Map<string, DurableTaskView>());
    const [publishedCatalogue, setPublishedCatalogue] = useState<CatalogueRows | null>(null);
    const [learningReadError, setLearningReadError] = useState(false);
    const [initialReadError, setInitialReadError] = useState(false);
    const [learningRevision, setLearningRevision] = useState(0);
    const [lastTaskId, setLastTaskId] = useState<string | null>(null);
    const [pointerSessionOnly, setPointerSessionOnly] = useState(false);
    const [pendingSelectionId, setPendingSelectionId] = useState<string | null>(null);
    const [progressIssues, setProgressIssues] = useState<ReadonlyMap<string, ProgressIssue>>(() => new Map());
    const [practiceWriteFailures, setPracticeWriteFailures] = useState<ReadonlySet<string>>(() => new Set());
    const pendingPractice = useRef(new Map<string, number>());
    const activeTest = useRef<ActiveTest | null>(null);
    const cancelledTests = useRef(new Map<string, ActiveTest>());
    const latestTests = useRef(new Map<string, string>());
    const learningChannel = useRef<BroadcastChannel | null>(null);
    const readGeneration = useRef(0);
    const viewGeneration = useRef(0);
    const viewRequests = useRef(new Map<string, number>());
    const onLearningChange = useRef<(change: LearningChange) => void>(() => undefined);
    const selectionRequest = useRef(0);
    const pendingSelectionIdRef = useRef<string | null>(null);
    const failedInitialRead = useRef<string | null>(null);
    const pointerWrite = useRef(0);
    const pointerRead = useRef(0);
    const pointerOverride = useRef(false);
    const draftSessions = useRef(new Map<string, TaskDraftSession>());
    const workspaceStateRef = useRef(workspaceState);
    const [customTasks, setCustomTasks] = useState<readonly CustomTaskRecord[]>([]);
    const [customStorageError, setCustomStorageError] = useState<string | null>(null);
    const [customStorageReady, setCustomStorageReady] = useState(false);
    const [recoveryCustomTaskExport, setRecoveryCustomTaskExport] = useState<string | null>(null);
    const tasksRef = useRef(tasks);
    const customTasksRef = useRef(customTasks);
    const catalogErrorRef = useRef(catalogError);
    const customStorageReadyRef = useRef(customStorageReady);
    const storageOperationTail = useRef<Promise<void>>(Promise.resolve());
    const didInitializeSelection = useRef(false);

    const builtInIds = useMemo(() => new Set(tasks.map(task => task.id)), [tasks]);
    const catalogue = useMemo<CatalogueDefinition>(() => {
        const combined = [...tasks, ...customTasks.filter(task => !builtInIds.has(task.id))
            .map((task, index) => ({...task, ordinal: tasks.length + index + 1}))];
        return {
            tasks: combined,
            positionById: new Map(combined.map((task, index) => [task.id, index])),
            customTopics: new Map(customTasks.map(task => [task.id, task.topic])),
        };
    }, [builtInIds, customTasks, tasks]);
    const catalogueRef = useRef(catalogue);
    const allTasks = catalogue.tasks;
    const selectedTask = catalogueTask(catalogue, workspaceState.selectedId) ?? null;
    const selectedWorkspace = selectedTask
        ? workspaceState.workspaces.get(selectedTask.id) ?? {draft: selectedTask.starterCode, draftGeneration: 0, runGeneration: 0}
        : null;
    const selectedTestReplay = selectedTask && pendingSelectionId === null
        ? getCurrentTestReplay(workspaceState, selectedTask) : undefined;
    // Recheck live state because a rendered action can outlive its result.
    const isCurrentTestReplay = useCallback((replay: TaskTestReplay) => {
        const state = workspaceStateRef.current;
        const task = catalogueTask(catalogueRef.current, state.selectedId);
        return Boolean(task && pendingSelectionIdRef.current === null && getCurrentTestReplay(state, task) === replay);
    }, []);
    const selectedDraftView = (selectedTask && draftViews.get(selectedTask.id)) || EMPTY_DRAFT_VIEW;
    const continueTask = lastTaskId && lastTaskId !== workspaceState.selectedId &&
        (builtInIds.has(lastTaskId) || customStorageReady) ? catalogueTask(catalogue, lastTaskId) ?? null : null;
    const catalogueRows = publishedCatalogue?.rows ?? EMPTY_CATALOGUE_ROWS;

    const publishCatalogueRows = useCallback((ids?: readonly (string | null)[]) => {
        const definition = catalogueRef.current;
        const state = workspaceStateRef.current;
        const project = (task: CatalogTask, index: number) => {
            const {id} = task;
            const isCurrent = state.selectedId === id;
            const workspace = state.workspaces.get(id);
            const stored = eligibleDurableStatus(task, workspace, isCurrent, durableViews.current.get(id), draftSessions.current.get(id)?.base);
            return {index, isCurrent, status: getTaskProgressStatus(task, workspace, savedDraftProgress.current.has(id), stored)};
        };
        // Snapshot the affected inputs before enqueueing. React may replay the pure row update.
        const updates = ids ? ids.flatMap(id => {
            const index = id === null ? undefined : definition.positionById.get(id);
            return index === undefined ? [] : [project(definition.tasks[index], index)];
        }) : definition.tasks.map(project);
        setPublishedCatalogue(current => {
            if (current?.definition !== definition) {
                if (ids) return current;
                return {definition, rows: updates.map(({index, status, isCurrent}) =>
                    getTaskCatalogueRow(definition.tasks[index], definition.customTopics, status, isCurrent))};
            }
            let rows: TaskCatalogueRow[] | undefined;
            for (const {index, status, isCurrent} of updates) {
                const row = current.rows[index];
                if (row.status === status && row.isCurrent === isCurrent) continue;
                rows ??= current.rows.slice();
                rows[index] = {...row, status, isCurrent};
            }
            return rows ? {definition, rows} : current;
        });
    }, []);

    useLayoutEffect(() => {
        tasksRef.current = tasks;
        catalogErrorRef.current = catalogError;
    }, [catalogError, tasks]);

    useLayoutEffect(() => {
        catalogueRef.current = catalogue;
        // Replace the positions and row snapshot together before the changed catalogue is painted.
        publishCatalogueRows();
    }, [catalogue, publishCatalogueRows]);

    const enqueueStorageOperation = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
        const queued = storageOperationTail.current.then(operation, operation);
        storageOperationTail.current = queued.then(() => undefined, () => undefined);
        return queued;
    }, []);

    const commitState = useCallback((nextState: TaskWorkspaceState) => {
        workspaceStateRef.current = nextState;
        setWorkspaceState(nextState);
    }, []);

    const publishLearningChange = useCallback((change: LearningChange) => {
        onLearningChange.current(change);
        learningChannel.current?.postMessage(change);
    }, []);

    const setProgressIssue = useCallback((id: string, issue?: ProgressIssue, blockedOnly = false) => {
        setProgressIssues(current => {
            if (!issue && !current.has(id)) return current;
            if (blockedOnly && !current.get(id)?.blocked) return current;
            const next = new Map(current);
            if (issue) next.set(id, issue);
            else next.delete(id);
            return next;
        });
    }, []);

    const acknowledgePractice = useCallback((id: string, committedAt: number | undefined) => {
        const pendingAt = pendingPractice.current.get(id);
        if (pendingAt === undefined || committedAt === undefined || committedAt < pendingAt) return;
        pendingPractice.current.delete(id);
        setPracticeWriteFailures(current => {
            if (!current.has(id)) return current;
            const next = new Set(current);
            next.delete(id);
            return next;
        });
    }, []);

    const settleTest = useCallback(async (attempt: ActiveTest, outcome: 'pass' | 'failure' | 'cancelled') => {
        const prepared = await attempt.prepared;
        if (!prepared || !prepared.fenced && outcome === 'cancelled') {
            if (cancelledTests.current.get(attempt.task.id) === attempt) cancelledTests.current.delete(attempt.task.id);
            return;
        }
        const {task, token, code, id} = attempt;
        const session = draftSessions.current.get(task.id);
        const settle = async () => {
            if (outcome === 'pass') await session?.write;
            const latestTask = tasksRef.current.find(item => item.id === task.id) ?? customTasksRef.current.find(item => item.id === task.id);
            const contract = latestTask ? await taskTestContract({...latestTask, ordinal: 0}) : undefined;
            const digest = await taskCodeDigest(code);
            const settled = await withTaskDraftLocks([task.id], () => updateLearningProgress(task.id, (progress, record) => {
                // Cancellation follows the original durable fence, even after a different task opens.
                if (prepared.fenced ? progress.pending?.id !== id :
                    progress.pending?.id !== prepared.previousPendingId || progress.testId !== prepared.previousTestId) return progress;
                const workspace = workspaceStateRef.current.workspaces.get(task.id);
                const sameGeneration = (workspace?.draftGeneration ?? 0) === token.draftGeneration && contract === prepared.contract;
                let identity: CompletionIdentity | undefined;
                if (outcome !== 'failure' && sameGeneration && contract !== undefined) {
                    const facts = readTaskDraftFacts(task.id, record.recovery);
                    identity = identityFor(task, code, contract, digest, facts, session);
                }
                if (outcome === 'pass' && sameGeneration && !identity) throw new Error('The tested draft has not been saved.');
                const suspended = progress.pending?.suspended;
                const completion = outcome === 'pass' ? identity :
                    outcome === 'cancelled' && matchesCompletion(suspended, identity) ? suspended : undefined;
                const lastPracticeAt = attempt.acceptedAt === undefined ? progress.lastPracticeAt :
                    Math.max(progress.lastPracticeAt ?? 0, attempt.acceptedAt);
                return {...progress, lastPracticeAt, testId: id, pending: undefined, completion};
            }));
            acknowledgePractice(task.id, settled.lastPracticeAt);
            if (latestTests.current.get(task.id) === id) setProgressIssue(task.id);
            if (cancelledTests.current.get(task.id) === attempt) cancelledTests.current.delete(task.id);
            publishLearningChange({kind: 'task', id: task.id});
        };
        const retry = async () => {
            try {
                await settle();
            } catch {
                if (latestTests.current.get(task.id) === id) setProgressIssue(task.id, {taskId: task.id, retry});
            }
        };
        await retry();
    }, [acknowledgePractice, publishLearningChange, setProgressIssue]);

    const revokeTest = useCallback((defer = false, token?: TaskRunToken) => {
        const attempt = activeTest.current;
        if (!attempt || token && token !== attempt.token) return null;
        activeTest.current = null;
        cancelledTests.current.set(attempt.task.id, attempt);
        attempt.abort();
        if (!defer) void settleTest(attempt, 'cancelled');
        return attempt;
    }, [settleTest]);

    const cancelRun = useCallback((token?: TaskRunToken) => {
        revokeTest(false, token);
    }, [revokeTest]);

    const updatePendingSelection = useCallback((id: string | null) => {
        // Keep activation current before React renders the corresponding button availability.
        pendingSelectionIdRef.current = id;
        setPendingSelectionId(id);
    }, []);

    const cancelSelectionRequest = useCallback(() => {
        selectionRequest.current += 1;
        updatePendingSelection(null);
    }, [updatePendingSelection]);

    // Failed storage reads invalidate the projection, but workspace history stays inert until the normal session reset.
    const quarantineCustomTasks = useCallback((message: string, recoveryRaw: string | null) => {
        const removedCustomIds = new Set(customTasksRef.current.map(task => task.id));
        const selectedId = workspaceStateRef.current.selectedId;
        customTasksRef.current = [];
        customStorageReadyRef.current = false;
        setCustomTasks([]);
        setCustomStorageReady(false);
        // Only validated collision reads provide raw recovery bytes; other failures remain non-exportable.
        setRecoveryCustomTaskExport(recoveryRaw);
        const selectedTaskRemoved = selectedId !== null && removedCustomIds.has(selectedId);
        const pendingId = pendingSelectionIdRef.current;
        if (selectedTaskRemoved || (pendingId !== null && removedCustomIds.has(pendingId))) cancelSelectionRequest();
        if (selectedTaskRemoved) {
            revokeTest();
            commitState(clearTaskSelection(workspaceStateRef.current));
        }
        setCustomStorageError(message);
    }, [cancelSelectionRequest, commitState, revokeTest]);

    const readCustomStorage = useCallback(() => {
        if (tasks.length === 0 || catalogError) return;
        customStorageReadyRef.current = false;
        // A pending reread blocks writes without discarding the last validated projection.
        setCustomStorageReady(false);
        void enqueueStorageOperation(() => loadCustomTasks(() => window.localStorage, builtInIds))
            .then(saved => {
            if (saved.ok) {
                customTasksRef.current = saved.tasks;
                customStorageReadyRef.current = true;
                setCustomTasks(saved.tasks);
                setCustomStorageReady(true);
                setCustomStorageError(null);
                setRecoveryCustomTaskExport(null);
            } else {
                quarantineCustomTasks(saved.message, saved.recoveryRaw ?? null);
            }
        })
            .catch(error => {
                quarantineCustomTasks(error instanceof Error ? error.message : 'Custom task storage is unavailable', null);
            });
    }, [builtInIds, catalogError, enqueueStorageOperation, quarantineCustomTasks, tasks.length]);

    useEffect(() => {
        readCustomStorage();
    }, [readCustomStorage]);

    const publishDraftView = useCallback((id: string, session: TaskDraftSession) => {
        const view: TaskDraftView = {storage: session.storage, versions: session.versions};
        setDraftViews(current => new Map(current).set(id, view));
    }, []);

    const refreshDraft = useCallback((task: CatalogTask, projection?: TaskDraftProjection,
                                      restored = projection?.selected ?? readTaskDraft(task.id)) => {
        if (hasSavedDraftProgress(task, restored)) savedDraftProgress.current.add(task.id);
        else savedDraftProgress.current.delete(task.id);
        const session = draftSessions.current.get(task.id);
        if (!session) return;
        if (projection) session.lastReadRecord = projection.record;
        const recovery = session.lastReadRecord?.recovery;
        // A native-only read after a denial leaves previously verified recovery options available.
        // These cached options never supply the durable completion projection.
        if (restored.storage.kind !== 'session') {
            session.versions = projection || !recovery
                ? restored.versions : [...restored.versions, ...recovery.versions];
        }
        if (!session.request && session.pending === null) {
            const liveDraft = workspaceStateRef.current.workspaces.get(task.id)?.draft ?? task.starterCode;
            // Durable text determines the autosave label. Completion still requires the exact branch.
            const hasSavedText = session.versions.some(version => version.draft === liveDraft);
            session.storage = restored.storage.kind === 'session' ? restored.storage : {
                kind: hasSavedText ? 'saved' : session.versions.length ? 'available' : 'ready',
            };
        }
        publishDraftView(task.id, session);
    }, [publishDraftView]);

    const warnBeforeDraftUnload = useCallback((event: BeforeUnloadEvent) => {
        event.preventDefault();
        event.returnValue = true;
    }, []);

    useEffect(() => {
        const sessions = draftSessions.current;
        const pendingViewReads = viewRequests.current;
        getTaskDraftOwner();
        if (hasPendingDrafts(sessions)) window.addEventListener('beforeunload', warnBeforeDraftUnload);
        return () => {
            window.removeEventListener('beforeunload', warnBeforeDraftUnload);
            cancelSelectionRequest();
            pendingViewReads.clear();
            pointerRead.current += 1;
            if (!workspaceStateRef.current.selectedId) didInitializeSelection.current = false;
            revokeTest();
            for (const session of sessions.values()) {
                session.request?.abort();
                session.request = null;
            }
        };
    }, [cancelSelectionRequest, revokeTest, warnBeforeDraftUnload]);

    const refreshLearning = useCallback(async () => {
        const generation = ++readGeneration.current;
        const pointerVersion = ++pointerRead.current;
        const stamp = ++viewGeneration.current;
        // A denied initial read is user-retryable, even if an automatic refresh could now succeed.
        const readableTasks = allTasks.filter(task => task.id !== failedInitialRead.current);
        readableTasks.forEach(task => viewRequests.current.set(task.id, stamp));
        const ids = readableTasks.map(task => learningTaskKey(task.id));
        try {
            const values = await accessLearningData([...ids, LAST_LEARNING_TASK_KEY], records => records);
            let failedRead = false;
            const entries = await Promise.all(readableTasks.map(async (task): Promise<[string, DurableTaskView] | null> => {
                try {
                    const record = readTaskLearningRecord(values.get(learningTaskKey(task.id)));
                    return [task.id, await projectLearning(task, record)];
                } catch {
                    failedRead = true;
                    return null;
                }
            }));
            if (generation !== readGeneration.current || catalogueRef.current.tasks !== allTasks) return;
            const views = new Map(entries.filter(entry => entry !== null));
            const current = durableViews.current;
            for (const id of current.keys()) {
                if (!catalogueRef.current.positionById.has(id)) current.delete(id);
            }
            setLearningReadError(failedRead);
            for (const task of allTasks) {
                if (viewRequests.current.get(task.id) !== stamp) continue;
                const view = views.get(task.id);
                if (view) current.set(task.id, view);
                else current.delete(task.id);
                refreshDraft(task, view);
            }
            publishCatalogueRows();
            const pointer = values.get(LAST_LEARNING_TASK_KEY);
            if (!pointerOverride.current && pointerRead.current === pointerVersion) {
                setLastTaskId(typeof pointer === 'string' ? pointer : null);
            }
        } catch {
            if (generation !== readGeneration.current || catalogueRef.current.tasks !== allTasks) return;
            setLearningReadError(true);
            for (const task of allTasks) {
                if (viewRequests.current.get(task.id) !== stamp) continue;
                durableViews.current.delete(task.id);
                refreshDraft(task);
            }
            publishCatalogueRows();
        }
    }, [allTasks, publishCatalogueRows, refreshDraft]);

    const refreshLearningTask = useCallback(async (id: string, retryInitial = false) => {
        const task = catalogueTask(catalogueRef.current, id);
        if (!task || id === failedInitialRead.current && !retryInitial) return;
        const stamp = ++viewGeneration.current;
        viewRequests.current.set(id, stamp);
        const isCurrent = () => viewRequests.current.get(id) === stamp && catalogueTask(catalogueRef.current, id) === task;
        try {
            const view = await projectLearning(task, await readLearningTask(id));
            if (!isCurrent()) return;
            durableViews.current.set(id, view);
            refreshDraft(task, view);
            publishCatalogueRows([id]);
            if (retryInitial && failedInitialRead.current === id) {
                failedInitialRead.current = null;
                setInitialReadError(false);
            }
        } catch {
            if (!isCurrent()) return;
            if (failedInitialRead.current !== id) setLearningReadError(true);
            durableViews.current.delete(id);
            refreshDraft(task);
            publishCatalogueRows([id]);
        }
    }, [publishCatalogueRows, refreshDraft]);

    useLayoutEffect(() => {
        onLearningChange.current = change => {
            if (change.kind === 'task') void refreshLearningTask(change.id);
            if (change.kind === 'restore') {
                readCustomStorage();
                setLearningRevision(revision => revision + 1);
            }
            if (change.kind === 'pointer') {
                const expected = ++pointerRead.current;
                void accessLearningData([LAST_LEARNING_TASK_KEY], values => values.get(LAST_LEARNING_TASK_KEY)).then(pointer => {
                    if (!pointerOverride.current && expected === pointerRead.current) setLastTaskId(typeof pointer === 'string' ? pointer : null);
                }, () => setLearningReadError(true));
            }
        };
    }, [readCustomStorage, refreshLearningTask]);

    useEffect(() => {
        const refreshAll = () => { void refreshLearning(); };
        const onStorage = (event: StorageEvent) => {
            if (event.key === null) refreshAll();
            else {
                const id = getTaskIdFromDraftStorageKey(event.key);
                if (id !== null) void refreshLearningTask(id);
            }
        };
        const onVisibility = () => {
            if (!document.hidden) refreshAll();
        };
        window.addEventListener('storage', onStorage);
        window.addEventListener('focus', refreshAll);
        window.addEventListener('pageshow', refreshAll);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            window.removeEventListener('storage', onStorage);
            window.removeEventListener('focus', refreshAll);
            window.removeEventListener('pageshow', refreshAll);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [refreshLearning, refreshLearningTask]);

    useEffect(() => {
        if (typeof BroadcastChannel !== 'function') return;
        const channel = new BroadcastChannel(LEARNING_CHANNEL);
        learningChannel.current = channel;
        channel.onmessage = ({data}: MessageEvent<LearningChange>) => {
            if (data && (data.kind === 'restore' || data.kind === 'pointer' || data.kind === 'task' && typeof data.id === 'string')) {
                onLearningChange.current(data);
            }
        };
        return () => {
            learningChannel.current = null;
            channel.close();
        };
    }, []);

    const hasSelection = workspaceState.selectedId !== null;
    useEffect(() => {
        if (hasSelection) void refreshLearning();
        return () => { readGeneration.current += 1; };
    }, [hasSelection, learningRevision, refreshLearning]);

    const rememberLastTask = useCallback((id: string) => {
        const write = ++pointerWrite.current;
        pointerRead.current += 1;
        pointerOverride.current = true;
        setLastTaskId(id);
        void enqueueStorageOperation(() => accessLearningData([], (_values, put) => put(LAST_LEARNING_TASK_KEY, id), {write: true}))
            .then(() => {
                if (write !== pointerWrite.current) return;
                pointerOverride.current = false;
                setPointerSessionOnly(false);
                publishLearningChange({kind: 'pointer'});
            }, () => {
                if (write === pointerWrite.current) setPointerSessionOnly(true);
            });
    }, [enqueueStorageOperation, publishLearningChange]);

    const openTask = useCallback(async (id: string, explicit: boolean, options?: TaskSelectionOptions) => {
        const task = catalogueTask(catalogueRef.current, id);
        if (!task) return;
        const request = ++selectionRequest.current;
        if (workspaceStateRef.current.selectedId === id) {
            updatePendingSelection(null);
            if (explicit) rememberLastTask(id);
            return;
        }
        updatePendingSelection(explicit ? id : null);
        revokeTest();
        const finishSelectionRead = () => {
            if (request !== selectionRequest.current) return false;
            updatePendingSelection(null);
            return tasksRef.current.some(item => item.id === id) || customTasksRef.current.some(item => item.id === id);
        };
        let restored: TaskDraftReadResult;
        let projection: DurableTaskView | undefined;
        try {
            const record = await readLearningTask(task.id);
            const view = await projectLearning(task, record);
            if (!finishSelectionRead()) return;
            projection = view;
            restored = view.selected;
            durableViews.current.set(id, view);
            if (explicit && failedInitialRead.current === id) {
                failedInitialRead.current = null;
                setInitialReadError(false);
            }
        } catch {
            if (!finishSelectionRead()) return;
            if (explicit) setLearningReadError(true);
            else {
                failedInitialRead.current = id;
                viewRequests.current.delete(id);
                setInitialReadError(true);
            }
            durableViews.current.delete(id);
            restored = readTaskDraft(task.id);
        }
        const previousId = workspaceStateRef.current.selectedId;
        const selection = selectTaskState(workspaceStateRef.current, task.id, task.starterCode);
        const known = draftSessions.current.has(task.id);
        if (!known) {
            draftSessions.current.set(task.id, {
                base: restored.kind === 'found' ? restored.version : null,
                replacementPolicy: restored.kind === 'found' ? restored.replacementPolicy : 'observed',
                versions: restored.versions,
                pending: null,
                request: null,
                storage: restored.storage,
            });
        }
        // A later foreign save is available through recovery after the first visit.
        options?.beforeCommit?.(() => request === selectionRequest.current);
        // Only the committed selection carries its Focus origin through a mode change.
        if (options?.fromFocusNavigation) setFocusSelectionGeneration(selection.selectionGeneration);
        commitState(!known && restored.kind === 'found'
            ? hydrateTaskDraft(selection, task.id, task.starterCode, restored.draft)
            : selection);
        refreshDraft(task, projection, restored);
        publishCatalogueRows([previousId, id]);
        if (explicit) rememberLastTask(id);
    }, [commitState, publishCatalogueRows, refreshDraft, rememberLastTask, revokeTest, updatePendingSelection]);

    const selectTask = useCallback((id: string, beforeCommit?: TaskSelectionCommit) => {
        void openTask(id, true, {beforeCommit});
    }, [openTask]);

    useEffect(() => {
        if (didInitializeSelection.current || tasks.length === 0) return;
        didInitializeSelection.current = true;
        void openTask(tasks[0].id, false);
    }, [openTask, tasks]);

    useEffect(() => {
        const pendingId = pendingSelectionIdRef.current;
        if (pendingId !== null && !catalogue.positionById.has(pendingId)) cancelSelectionRequest();
    }, [catalogue, cancelSelectionRequest]);

    const selectAdjacentTask = useCallback((direction: TaskNavigationDirection, options?: TaskSelectionOptions) => {
        // Another activation can arrive before React commits the pending button states.
        const adjacent = adjacentTasks(catalogueRef.current, workspaceStateRef.current.selectedId, pendingSelectionIdRef.current)[direction];
        if (adjacent) void openTask(adjacent.id, true, options);
    }, [openTask]);
    const selectPreviousTask = useCallback(() => selectAdjacentTask('previous'), [selectAdjacentTask]);
    const selectNextTask = useCallback(() => selectAdjacentTask('next'), [selectAdjacentTask]);
    const selectFocusAdjacentTask = useCallback((direction: TaskNavigationDirection) =>
        selectAdjacentTask(direction, {fromFocusNavigation: true}), [selectAdjacentTask]);
    const navigation = useMemo(() => adjacentTasks(catalogue, workspaceState.selectedId, pendingSelectionId),
        [catalogue, workspaceState.selectedId, pendingSelectionId]);

    const selectContentTab = useCallback((activeContentTab: ContentTab) => {
        const current = workspaceStateRef.current;
        if (current.activeContentTab === activeContentTab) return;
        commitState({...current, activeContentTab});
    }, [commitState]);

    const persistDraft = useCallback((task: CatalogTask, session: TaskDraftSession): Promise<void> => {
        if (session.request || session.pending === null) return session.write ?? Promise.resolve();
        // Protect the live text before the save can wait on another tab's lock.
        window.addEventListener('beforeunload', warnBeforeDraftUnload);
        const {id} = task;
        const controller = new AbortController();
        const owner = getTaskDraftOwner();
        session.request = controller;
        session.storage = {kind: 'saving'};
        publishDraftView(id, session);

        // Each task advances its base only after persistence. Edits during a
        // pending write replace the queued text, never its last durable base.
        const save = async () => {
            while (session.pending !== null) {
                const draft: string = session.pending;
                let record: TaskLearningRecord | undefined;
                const result = await writeTaskDraft(id, draft, session.base, controller.signal, owner, session.replacementPolicy,
                    async () => {
                        record = await readLearningTask(id);
                        return record?.recovery;
                    });
                if (controller.signal.aborted) return;
                if (result.kind === 'session') {
                    if (session.pending !== draft) continue;
                    session.request = null;
                    session.storage = result;
                    publishDraftView(id, session);
                    publishCatalogueRows([id]);
                    return;
                }
                session.base = result.version;
                session.replacementPolicy = 'owner-only';
                // Keep previously verified imports selectable when only the native write was possible.
                session.versions = result.recoveryKnown ? result.versions :
                    [...result.versions, ...(session.lastReadRecord?.recovery?.versions ?? [])];
                if (result.recoveryKnown) {
                    session.lastReadRecord = record;
                    rememberTaskDraftVersion(id, result.version.id);
                }
                if (session.pending === draft) session.pending = null;
            }
            session.request = null;
            session.storage = {kind: 'saved'};
            if (!hasPendingDrafts(draftSessions.current)) window.removeEventListener('beforeunload', warnBeforeDraftUnload);
            publishDraftView(id, session);
            publishCatalogueRows([id]);
            void refreshLearningTask(id);
        };
        session.write = save();
        return session.write;
    }, [publishCatalogueRows, publishDraftView, refreshLearningTask, warnBeforeDraftUnload]);

    const setSelectedDraft = useCallback((draft: string, expectedTaskId?: string) => {
        const task = catalogueTask(catalogueRef.current, workspaceStateRef.current.selectedId);
        if (!task || expectedTaskId !== undefined && task.id !== expectedTaskId) return false;
        const session = draftSessions.current.get(task.id);
        if (!session) return false;
        const next = setTaskDraftState(workspaceStateRef.current, task.id, draft, task.starterCode);
        if (next === workspaceStateRef.current) return false;
        revokeTest();
        setProgressIssue(task.id, undefined, true);
        commitState(next);
        session.pending = draft;
        void persistDraft(task, session);
        publishCatalogueRows([task.id]);
        return true;
    }, [commitState, persistDraft, publishCatalogueRows, revokeTest, setProgressIssue]);

    const persistSelectedDraft = useCallback(() => {
        const id = workspaceStateRef.current.selectedId;
        if (!id) return;
        const session = draftSessions.current.get(id);
        if (!session || session.request) return;
        const task = catalogueTask(catalogueRef.current, id);
        if (!task) return;
        if (session.storage.kind === 'available') {
            session.pending = workspaceStateRef.current.workspaces.get(id)?.draft ?? task.starterCode;
        }
        if (session.pending === null) void refreshLearning();
        else void persistDraft(task, session);
    }, [persistDraft, refreshLearning]);

    const selectDraftVersion = useCallback((version: TaskDraftVersion) => {
        const task = catalogueTask(catalogueRef.current, workspaceStateRef.current.selectedId);
        if (!task) return false;
        const session = draftSessions.current.get(task.id);
        if (!session || session.pending !== null) return false;

        const record = session.lastReadRecord;
        let restored: TaskDraftReadResult;
        try {
            restored = readTaskDraftFacts(task.id, record?.recovery).selected;
        } catch {
            void refreshLearning();
            return false;
        }
        const durable = restored.versions.find(candidate => candidate.id === version.id);
        if (!durable || !isSameDraftVersion(durable, version)) {
            refreshDraft(task, {selected: restored, record});
            publishCatalogueRows([task.id]);
            return false;
        }
        if (isSameDraftVersion(session.base, durable)) return false;
        revokeTest();
        setProgressIssue(task.id, undefined, true);
        const prior = record?.progress;
        const priorPass = prior?.completion;
        if (priorPass && priorPass.revision === session.base?.revision) {
            const retry = async () => {
                try {
                    await withTaskDraftLocks([task.id], () => updateLearningProgress(task.id, progress =>
                        progress.testId === prior.testId && matchesCompletion(progress.completion, priorPass)
                            ? {...progress, completion: undefined} : progress));
                    setProgressIssues(current => {
                        if (current.get(task.id)?.retry !== retry) return current;
                        const next = new Map(current);
                        next.delete(task.id);
                        return next;
                    });
                    publishLearningChange({kind: 'task', id: task.id});
                } catch {
                    setProgressIssues(current => current.has(task.id) ? current :
                        new Map(current).set(task.id, {taskId: task.id, retry}));
                }
            };
            void retry();
        }
        session.base = durable;
        session.replacementPolicy = 'owner-only';
        rememberTaskDraftVersion(task.id, durable.id);
        commitState(changeTaskDraftBranch(workspaceStateRef.current, task.id, durable.draft, task.starterCode));
        refreshDraft(task, {selected: restored, record});
        publishCatalogueRows([task.id]);
        return true;
    }, [commitState, publishCatalogueRows, publishLearningChange, refreshDraft, refreshLearning, revokeTest, setProgressIssue]);

    const persistPractice = useCallback(async (id: string) => {
        if (!pendingPractice.current.has(id)) return;
        try {
            const committed = await withTaskDraftLocks([id], () => updateLearningProgress(id, progress => {
                const newest = pendingPractice.current.get(id);
                if (newest === undefined || (progress.lastPracticeAt ?? -1) >= newest) return progress;
                return {...progress, lastPracticeAt: newest};
            }));
            acknowledgePractice(id, committed.lastPracticeAt);
            publishLearningChange({kind: 'task', id});
        } catch {
            if (pendingPractice.current.has(id)) {
                setPracticeWriteFailures(current => current.has(id) ? current : new Set(current).add(id));
            }
        }
    }, [acknowledgePractice, publishLearningChange]);

    const recordPractice = useCallback((id: string, time: number) => {
        // Practice retry owns only the newest accepted timestamp. Test and branch outcomes keep their own guards.
        pendingPractice.current.set(id, Math.max(time, pendingPractice.current.get(id) ?? 0));
        void persistPractice(id);
    }, [persistPractice]);

    const beginSelectedRun = useCallback(async (mode: TaskRunRecord['mode'], requestId: string, code: string, abort: () => void) => {
        const task = catalogueTask(catalogueRef.current, workspaceStateRef.current.selectedId);
        if (!task || (workspaceStateRef.current.workspaces.get(task.id)?.draft ?? task.starterCode) !== code) return null;
        const request = selectionRequest.current;
        const takeover = mode === 'test' && activeTest.current?.task.id === task.id;
        const older = revokeTest(takeover);
        const started = beginTaskRun(workspaceStateRef.current, task.id, task.starterCode, mode);
        if (!started) return null;
        const {token} = started;
        if (mode === 'run') {
            commitState(started.state);
            publishCatalogueRows([task.id]);
            recordPractice(task.id, Date.now());
            return token;
        }
        setProgressIssue(task.id);
        const attempt: ActiveTest = {id: requestId, task, token, code, abort, prepared: Promise.resolve(null)};
        activeTest.current = attempt;
        latestTests.current.set(task.id, attempt.id);
        attempt.prepared = (async () => {
            await older?.prepared;
            try {
                const [contract, digest] = await Promise.all([taskTestContract(task), taskCodeDigest(code)]);
                const prepareUnfenced = async (holdingLock: boolean): Promise<PreparedTest | null> => {
                    if (activeTest.current !== attempt) return null;
                    const record = await readLearningTask(task.id);
                    if (activeTest.current !== attempt) return null;
                    const progress = record?.progress;
                    const completion = progress?.completion;
                    const suspended = progress?.pending?.suspended;
                    if (completion || suspended) {
                        // Only a fully saved, readable identity can rule out an existing pass.
                        const session = draftSessions.current.get(task.id);
                        if (!holdingLock || !session || session.request || session.pending !== null) return null;
                        const facts = readTaskDraftFacts(task.id, record?.recovery);
                        const identity = identityFor(task, code, contract, digest, facts, session);
                        if (facts.incompatible || !identity ||
                            matchesCompletion(completion, identity) || matchesCompletion(suspended, identity)) return null;
                    }
                    return {contract, fenced: false, previousTestId: progress?.testId, previousPendingId: progress?.pending?.id};
                };

                let acquiredLock = false;
                try {
                    return await withTaskDraftLocks([task.id], async () => {
                        acquiredLock = true;
                        if (activeTest.current !== attempt) return null;
                        let placed = false;
                        let suspended: CompletionIdentity | undefined;
                        try {
                            await updateLearningProgress(task.id, (progress, record) => {
                                if (activeTest.current !== attempt) return progress;
                                const cancelled = cancelledTests.current.get(task.id);
                                // A pending attempt from an earlier session or a failed settlement is not a live pass.
                                const prior = progress.pending ? cancelled?.id === progress.pending.id &&
                                    cancelled.token.draftGeneration === token.draftGeneration ? progress.pending.suspended : undefined :
                                    progress.completion;
                                let identity: CompletionIdentity | undefined;
                                try {
                                    const facts = readTaskDraftFacts(task.id, record.recovery);
                                    identity = identityFor(task, code, contract, digest, facts, draftSessions.current.get(task.id));
                                } catch {
                                    // Missing native evidence cannot authorize reattaching a pass.
                                }
                                suspended = matchesCompletion(prior, identity) ? prior : undefined;
                                placed = true;
                                return {...progress, completion: undefined, testId: requestId, pending: {id: requestId, suspended}};
                            });
                        } catch {
                            // The failed transaction cannot authorize a launch. Recheck under this task lock.
                            return prepareUnfenced(true);
                        }
                        return placed ? {contract, fenced: true, suspended} : null;
                    });
                } catch {
                    return acquiredLock ? null : await prepareUnfenced(false);
                }
            } catch {
                return null;
            }
        })();
        const prepared = await attempt.prepared;
        if (older && takeover) void settleTest(older, 'cancelled');
        const state = workspaceStateRef.current;
        if (activeTest.current !== attempt || selectionRequest.current !== request ||
            (state.workspaces.get(task.id)?.draftGeneration ?? 0) !== token.draftGeneration) {
            if (activeTest.current === attempt) revokeTest();
            return null;
        }
        if (!prepared) {
            activeTest.current = null;
            setProgressIssue(task.id, {taskId: task.id, blocked: true});
            return null;
        }
        const launch = beginTaskRun(state, task.id, task.starterCode, mode);
        if (!launch) {
            revokeTest();
            return null;
        }
        const workspace = launch.state.workspaces.get(task.id)!;
        commitState(prepared.suspended ? {...launch.state, workspaces: new Map(launch.state.workspaces).set(task.id,
            {...workspace, completedTestGeneration: workspace.draftGeneration})} : launch.state);
        publishCatalogueRows([task.id]);
        attempt.acceptedAt = Date.now();
        recordPractice(task.id, attempt.acceptedAt);
        return token;
    }, [commitState, publishCatalogueRows, recordPractice, revokeTest, setProgressIssue, settleTest]);

    const addCustomTasks = useCallback(async (incoming: readonly CustomTaskRecord[], signal?: AbortSignal) => {
        if (signal?.aborted) return false;
        if (tasksRef.current.length === 0 || catalogErrorRef.current || !customStorageReadyRef.current) {
            setCustomStorageError('Tasks must finish loading before custom tasks can be saved.');
            return false;
        }
        return enqueueStorageOperation(async () => {
            if (signal?.aborted) return false;
            if (tasksRef.current.length === 0 || catalogErrorRef.current || !customStorageReadyRef.current) {
                setCustomStorageError('Tasks must finish loading before custom tasks can be saved.');
                return false;
            }
            const saved = await appendCustomTasks(
                incoming,
                new Set(tasksRef.current.map(task => task.id)),
                signal,
            );
            if (!saved.ok) {
                if (!signal?.aborted) setCustomStorageError(saved.message);
                return false;
            }
            customTasksRef.current = saved.tasks;
            setCustomTasks(saved.tasks);
            setCustomStorageError(null);
            return !signal?.aborted;
        }).catch(error => {
            if (signal?.aborted) return false;
            setCustomStorageError(error instanceof Error ? error.message : 'Custom task storage is unavailable');
            return false;
        });
    }, [enqueueStorageOperation]);

    const prepareCustomTaskImport = useCallback((text: string): CustomTaskResult => {
        if (tasksRef.current.length === 0 || catalogErrorRef.current || !customStorageReadyRef.current) {
            return {ok: false, message: 'Tasks must finish loading before custom tasks can be imported.'};
        }
        return preflightCustomTaskImport(
            text,
            new Set(tasksRef.current.map(task => task.id)),
            new Set(customTasksRef.current.map(task => task.id)),
        );
    }, []);

    const exportCustomTasks = useCallback(() => {
        return enqueueStorageOperation(async () => {
            const saved = await getCustomTaskExport(new Set(tasksRef.current.map(task => task.id)));
            if (!saved.ok) {
                quarantineCustomTasks(saved.message, saved.recoveryRaw ?? null);
                return null;
            }
            return serializeCustomTasks(saved.tasks);
        }).catch(error => {
            quarantineCustomTasks(error instanceof Error ? error.message : 'Custom task storage is unavailable', null);
            return null;
        });
    }, [enqueueStorageOperation, quarantineCustomTasks]);

    const readyBuiltIns = useCallback(() => {
        if (!tasksRef.current.length || catalogErrorRef.current) throw new Error('Tasks must finish loading before learning data can be transferred.');
        return tasksRef.current;
    }, []);

    const buildLearningBackup = useCallback(async (signal: AbortSignal) => exportLearningBackup(readyBuiltIns(), signal), [readyBuiltIns]);
    const previewLearningBackup = useCallback(async (payload: LearningBackupPayload) =>
        previewLearningRestore(payload, readyBuiltIns()), [readyBuiltIns]);
    const applyLearningBackup = useCallback(async (preview: LearningRestorePreview, payload: LearningBackupPayload, signal: AbortSignal) => {
        const outcome = await restoreLearningBackup(preview, payload, readyBuiltIns(), signal);
        if (outcome === 'restored') publishLearningChange({kind: 'restore'});
        return outcome;
    }, [publishLearningChange, readyBuiltIns]);

    const completeRun = useCallback((token: TaskRunToken, result: IsolatedTaskResult, request: IsolatedTaskRequest) => {
        const attempt = activeTest.current;
        if (token.mode === 'test' && (!attempt || attempt.token !== token || result.requestId !== attempt.id)) return;
        const current = workspaceStateRef.current;
        // Only a request matching the active test's definitions and options can supply replay arguments.
        const tests = token.mode === 'test' && attempt && request.mode === 'test' && request.requestId === attempt.id &&
            request.tests === attempt.task.tests && request.entryPoint === attempt.task.entryPoint &&
            request.preserveInput === attempt.task.preserveInput ? request.tests : undefined;
        const next = completeTaskRun(current, token, result, tests);
        if (next === current) return;
        commitState(next);
        publishCatalogueRows([token.taskId]);
        if (token.mode === 'test' && attempt) {
            activeTest.current = null;
            const outcome = result.status === 'cancelled' ? 'cancelled' : isFullTestPass(result) ? 'pass' : 'failure';
            if (outcome === 'cancelled') cancelledTests.current.set(attempt.task.id, attempt);
            void settleTest(attempt, outcome);
        }
    }, [commitState, publishCatalogueRows, settleTest]);

    const selectedId = workspaceState.selectedId;
    const progressIssue = useMemo<ProgressIssue | null>(() => {
        const selectedIssue = selectedId ? progressIssues.get(selectedId) : undefined;
        if (selectedIssue) return selectedIssue;
        if (selectedId && practiceWriteFailures.has(selectedId)) return {taskId: selectedId};
        const practiceFailure = practiceWriteFailures.values().next().value;
        return [...progressIssues.values()].find(issue => !issue.blocked) ??
            (practiceFailure ? {taskId: practiceFailure} : null);
    }, [practiceWriteFailures, progressIssues, selectedId]);

    const retryProgress = useCallback(() => {
        if (!progressIssue || progressIssue.blocked) return;
        const {taskId, retry} = progressIssue;
        const task = catalogueTask(catalogueRef.current, taskId);
        const session = draftSessions.current.get(taskId);
        if (task && session && session.pending !== null) void persistDraft(task, session);
        void retry?.();
        void persistPractice(taskId);
    }, [persistDraft, persistPractice, progressIssue]);

    const selectedFromFocusNavigation = workspaceState.selectionGeneration === focusSelectionGeneration;
    const hasPendingSelection = pendingSelectionId !== null;
    const navigationValue = useMemo<TaskNavigation>(() => ({
        tasks: allTasks,
        catalogError,
        selectedTask,
        selectedFromFocusNavigation,
        hasPendingSelection,
        selectPreviousTask,
        selectNextTask,
        selectFocusAdjacentTask,
        previousTaskDisabled: !navigation.previous,
        nextTaskDisabled: !navigation.next,
    }), [allTasks, catalogError, hasPendingSelection, navigation, selectedFromFocusNavigation, selectFocusAdjacentTask, selectNextTask, selectPreviousTask, selectedTask]);
    const catalogueValue = useMemo<TaskCatalogue>(() => ({
        catalogueRows, catalogError, retryCatalog, selectTask, customTasks,
    }), [catalogueRows, catalogError, customTasks, retryCatalog, selectTask]);
    const customTaskManagement = useMemo<CustomTaskManagement>(() => ({
        customStorageError, customStorageReady, addCustomTasks, prepareCustomTaskImport, exportCustomTasks,
        retryCustomStorage: readCustomStorage, recoveryCustomTaskExport,
    }), [addCustomTasks, customStorageError, customStorageReady, exportCustomTasks, prepareCustomTaskImport,
        readCustomStorage, recoveryCustomTaskExport]);
    const hasSessionOnlyLearning = hasPendingDrafts(draftSessions.current) || pointerSessionOnly ||
        practiceWriteFailures.size > 0 || [...progressIssues.values()].some(issue => !issue.blocked);
    const learningBackup = useMemo<LearningBackup>(() => ({
        hasSessionOnlyLearning, buildLearningBackup, previewLearningBackup, applyLearningBackup,
    }), [applyLearningBackup, buildLearningBackup, hasSessionOnlyLearning, previewLearningBackup]);

    const value: TaskContextValue = {
        ...navigationValue,
        ...catalogueValue,
        ...customTaskManagement,
        ...learningBackup,
        selectedId,
        selectedWorkspace,
        selectedTestReplay,
        isCurrentTestReplay,
        activeContentTab: workspaceState.activeContentTab,
        selectContentTab,
        setSelectedDraft,
        selectedDraftStorage: selectedDraftView.storage,
        selectedDraftBase: selectedTask ? draftSessions.current.get(selectedTask.id)?.base ?? null : null,
        selectedDraftVersions: selectedDraftView.versions,
        persistSelectedDraft,
        selectDraftVersion,
        beginSelectedRun,
        cancelRun,
        completeRun,
        continueTask,
        pointerSessionOnly,
        progressIssue,
        retryProgress,
        learningReadError: learningReadError || initialReadError,
        retryLearningRead: () => {
            const failedId = failedInitialRead.current;
            if (failedId) void refreshLearningTask(failedId, true);
            else void refreshLearning();
        },
        learningRevision,
    };

    return (
        <TaskContext.Provider value={value}>
            <TaskNavigationContext.Provider value={navigationValue}>
                <TaskCatalogueContext.Provider value={catalogueValue}>
                    <CustomTaskManagementContext.Provider value={customTaskManagement}>
                        <LearningBackupContext.Provider value={learningBackup}>
                            {children}
                        </LearningBackupContext.Provider>
                    </CustomTaskManagementContext.Provider>
                </TaskCatalogueContext.Provider>
            </TaskNavigationContext.Provider>
        </TaskContext.Provider>
    );
}

function useTaskProviderValue<T>(context: React.Context<T | undefined>): T {
    const value = useContext(context);
    if (value === undefined) throw new Error('Task context must be used inside TaskProvider');
    return value;
}

export function useTaskContext() {
    return useTaskProviderValue(TaskContext);
}

export function useTaskNavigation() {
    return useTaskProviderValue(TaskNavigationContext);
}

export function useTaskCatalogue() {
    return useTaskProviderValue(TaskCatalogueContext);
}

export function useCustomTaskManagement() {
    return useTaskProviderValue(CustomTaskManagementContext);
}

export function useLearningBackup() {
    return useTaskProviderValue(LearningBackupContext);
}
