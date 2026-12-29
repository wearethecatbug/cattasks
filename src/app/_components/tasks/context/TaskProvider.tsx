'use client';
import React, {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import type {CatalogTask} from '../catalog/taskCatalog';
import {getTaskCatalogueRows, type TaskCatalogueRow} from '../catalog/taskCatalogueRows';
import {appendCustomTasks, getCustomTaskExport, loadCustomTasks} from '../customTasks/customTaskStorage';
import {exportCustomTasks as serializeCustomTasks, preflightCustomTaskImport} from '../customTasks/customTaskTransfer';
import type {CustomTaskRecord, CustomTaskResult} from '../customTasks/customTaskTypes';
import {useTasksArr} from '../hooks/UseTasks';
import {
    beginTaskRun,
    clearTaskSelection,
    completeTaskRun,
    createTaskWorkspaceState,
    hydrateTaskDraft,
    type ContentTab,
    type TaskRunRecord,
    type TaskRunToken,
    type TaskWorkspace,
    type TaskWorkspaceState,
    selectTask as selectTaskState,
    setTaskDraft as setTaskDraftState,
} from './taskWorkspaceState';
import type {IsolatedTaskResult} from '../lib/IsolatedTaskRunner';
import {
    getTaskDraftOwner,
    isSameDraftVersion,
    legacyTaskDraftStorageKey,
    readTaskDraft,
    rememberTaskDraftVersion,
    taskDraftStorageKey,
    writeTaskDraft,
    type DraftReplacementPolicy,
    type DraftStorageState,
    type TaskDraftReadResult,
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
    pending: string | null;
    request: AbortController | null;
    storage: DraftStorageState;
};

type TaskContextValue = {
    tasks: readonly CatalogTask[];
    catalogueRows: readonly TaskCatalogueRow[];
    catalogError: Error | null;
    retryCatalog: () => void;
    selectedId: string | null;
    selectedTask: CatalogTask | null;
    selectedWorkspace: TaskWorkspace | null;
    selectTask: (id: string) => void;
    selectPreviousTask: () => void;
    selectNextTask: () => void;
    activeContentTab: ContentTab;
    selectContentTab: (tab: ContentTab) => void;
    setSelectedDraft: (draft: string, taskId?: string) => boolean;
    selectedDraftStorage: DraftStorageState;
    selectedDraftVersions: readonly TaskDraftVersion[];
    persistSelectedDraft: () => void;
    selectDraftVersion: (version: TaskDraftVersion) => boolean;
    beginSelectedRun: (mode: TaskRunRecord['mode']) => TaskRunToken | null;
    completeRun: (token: TaskRunToken, result: IsolatedTaskResult) => void;
    customTasks: readonly CustomTaskRecord[];
    customStorageError: string | null;
    customStorageReady: boolean;
    addCustomTasks: (incoming: readonly CustomTaskRecord[], signal?: AbortSignal) => Promise<boolean>;
    prepareCustomTaskImport: (text: string) => CustomTaskResult;
    exportCustomTasks: () => Promise<string | null>;
    retryCustomStorage: () => void;
    recoveryCustomTaskExport: string | null;
};

const TaskContext = createContext<TaskContextValue | undefined>(undefined);
const modulo = (value: number, divisor: number) => ((value % divisor) + divisor) % divisor;
const EMPTY_DRAFT_VIEW: TaskDraftView = {storage: {kind: 'ready'}, versions: []};

function hasPendingDrafts(sessions: ReadonlyMap<string, TaskDraftSession>): boolean {
    for (const session of sessions.values()) {
        if (session.pending !== null) return true;
    }
    return false;
}

export function TaskProvider({children}: { children: React.ReactNode }) {
    const {tasks, error: catalogError, retry: retryCatalog} = useTasksArr();
    const [workspaceState, setWorkspaceState] = useState<TaskWorkspaceState>(createTaskWorkspaceState);
    const [draftViews, setDraftViews] = useState<ReadonlyMap<string, TaskDraftView>>(new Map());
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
    tasksRef.current = tasks;
    customTasksRef.current = customTasks;
    catalogErrorRef.current = catalogError;
    customStorageReadyRef.current = customStorageReady;
    const didInitializeSelection = useRef(false);

    const allTasks = useMemo<readonly CatalogTask[]>(() => [
        ...tasks,
        ...customTasks.filter(task => !tasks.some(builtIn => builtIn.id === task.id)).map((task, index) => ({...task, ordinal: tasks.length + index + 1})),
    ], [customTasks, tasks]);
    const builtInIds = useMemo(() => new Set(tasks.map(task => task.id)), [tasks]);
    const customTopics = useMemo(
        () => new Map(customTasks.map(task => [task.id, task.topic] as const)),
        [customTasks],
    );
    const selectedTask = useMemo(() => {
        if (!workspaceState.selectedId) return null;
        return allTasks.find(task => task.id === workspaceState.selectedId) ?? null;
    }, [allTasks, workspaceState.selectedId]);
    const selectedWorkspace = selectedTask
        ? workspaceState.workspaces.get(selectedTask.id) ?? {draft: selectedTask.starterCode, draftGeneration: 0, runGeneration: 0}
        : null;
    const selectedDraftView = (selectedTask && draftViews.get(selectedTask.id)) || EMPTY_DRAFT_VIEW;
    const catalogueRows = useMemo(
        () => getTaskCatalogueRows(allTasks, workspaceState, customTopics),
        [allTasks, customTopics, workspaceState],
    );

    const enqueueStorageOperation = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
        const queued = storageOperationTail.current.then(operation, operation);
        storageOperationTail.current = queued.then(() => undefined, () => undefined);
        return queued;
    }, []);

    const commitState = useCallback((nextState: TaskWorkspaceState) => {
        workspaceStateRef.current = nextState;
        setWorkspaceState(nextState);
    }, []);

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
        if (selectedId && removedCustomIds.has(selectedId)) {
            commitState(clearTaskSelection(workspaceStateRef.current));
        }
        setCustomStorageError(message);
    }, [commitState]);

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

    const refreshDraftView = useCallback(({id, starterCode}: CatalogTask, restored: TaskDraftReadResult) => {
        const session = draftSessions.current.get(id);
        if (!session) return;
        if (restored.storage.kind !== 'session') session.versions = restored.versions;
        if (!session.request && session.pending === null) {
            const liveDraft = workspaceStateRef.current.workspaces.get(id)?.draft ?? starterCode;
            const hasLiveVersion = session.versions.some(version => version.draft === liveDraft);
            session.storage = restored.storage.kind === 'session' ? restored.storage : {
                kind: hasLiveVersion ? 'saved' : session.versions.length ? 'available' : 'ready',
            };
        }
        publishDraftView(id, session);
    }, [publishDraftView]);

    const warnBeforeDraftUnload = useCallback((event: BeforeUnloadEvent) => {
        event.preventDefault();
        event.returnValue = true;
    }, []);

    useEffect(() => {
        const sessions = draftSessions.current;
        getTaskDraftOwner();
        if (hasPendingDrafts(sessions)) window.addEventListener('beforeunload', warnBeforeDraftUnload);
        return () => {
            window.removeEventListener('beforeunload', warnBeforeDraftUnload);
            for (const session of sessions.values()) {
                session.request?.abort();
                session.request = null;
            }
        };
    }, [warnBeforeDraftUnload]);

    useEffect(() => {
        if (!selectedTask) return;
        const {id} = selectedTask;
        const key = taskDraftStorageKey(id);
        const legacyKey = legacyTaskDraftStorageKey(id);
        const refresh = () => {
            if (workspaceStateRef.current.selectedId === id) refreshDraftView(selectedTask, readTaskDraft(id));
        };
        const onStorage = (event: StorageEvent) => {
            if (event.key === key || event.key === legacyKey || event.key === null) refresh();
        };
        const onVisibility = () => {
            if (!document.hidden) refresh();
        };
        window.addEventListener('storage', onStorage);
        window.addEventListener('focus', refresh);
        window.addEventListener('pageshow', refresh);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            window.removeEventListener('storage', onStorage);
            window.removeEventListener('focus', refresh);
            window.removeEventListener('pageshow', refresh);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [refreshDraftView, selectedTask]);

    const selectTask = useCallback((id: string) => {
        const task = allTasks.find(candidate => candidate.id === id);
        if (!task) return;
        const selection = selectTaskState(workspaceStateRef.current, task.id, task.starterCode);
        if (selection === workspaceStateRef.current) return;
        const restored = readTaskDraft(task.id);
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
        commitState(!known && restored.kind === 'found'
            ? hydrateTaskDraft(selection, task.id, task.starterCode, restored.draft)
            : selection);
        refreshDraftView(task, restored);
    }, [allTasks, commitState, refreshDraftView]);

    useEffect(() => {
        if (didInitializeSelection.current || tasks.length === 0) return;
        didInitializeSelection.current = true;
        selectTask(tasks[0].id);
    }, [selectTask, tasks]);

    const selectPreviousTask = useCallback(() => {
        if (allTasks.length === 0) return;
        const selectedId = workspaceStateRef.current.selectedId;
        const currentIndex = selectedId ? allTasks.findIndex(task => task.id === selectedId) : -1;
        selectTask(allTasks[modulo(currentIndex === -1 ? allTasks.length - 1 : currentIndex - 1, allTasks.length)].id);
    }, [allTasks, selectTask]);

    const selectNextTask = useCallback(() => {
        if (allTasks.length === 0) return;
        const selectedId = workspaceStateRef.current.selectedId;
        const currentIndex = selectedId ? allTasks.findIndex(task => task.id === selectedId) : -1;
        selectTask(allTasks[modulo(currentIndex + 1, allTasks.length)].id);
    }, [allTasks, selectTask]);

    const selectContentTab = useCallback((activeContentTab: ContentTab) => {
        const current = workspaceStateRef.current;
        if (current.activeContentTab === activeContentTab) return;
        commitState({...current, activeContentTab});
    }, [commitState]);

    const persistDraft = useCallback(async (task: CatalogTask, session: TaskDraftSession) => {
        if (session.request || session.pending === null) return;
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
        while (session.pending !== null) {
            const draft: string = session.pending;
            const result = await writeTaskDraft(id, draft, session.base, controller.signal, owner, session.replacementPolicy);
            if (controller.signal.aborted) return;
            if (result.kind === 'session') {
                if (session.pending !== draft) continue;
                session.request = null;
                session.storage = result;
                refreshDraftView(task, readTaskDraft(id));
                return;
            }
            session.base = result.version;
            session.replacementPolicy = 'owner-only';
            session.versions = result.versions;
            rememberTaskDraftVersion(id, result.version.id);
            if (session.pending === draft) session.pending = null;
        }
        session.request = null;
        if (!hasPendingDrafts(draftSessions.current)) window.removeEventListener('beforeunload', warnBeforeDraftUnload);
        refreshDraftView(task, readTaskDraft(id));
    }, [publishDraftView, refreshDraftView, warnBeforeDraftUnload]);

    const setSelectedDraft = useCallback((draft: string, expectedTaskId?: string) => {
        const task = allTasks.find(candidate => candidate.id === workspaceStateRef.current.selectedId);
        if (!task || expectedTaskId !== undefined && task.id !== expectedTaskId) return false;
        const session = draftSessions.current.get(task.id);
        if (!session) return false;
        const next = setTaskDraftState(workspaceStateRef.current, task.id, draft, task.starterCode);
        if (next === workspaceStateRef.current) return true;
        commitState(next);
        session.pending = draft;
        void persistDraft(task, session);
        return true;
    }, [allTasks, commitState, persistDraft]);

    const persistSelectedDraft = useCallback(() => {
        const id = workspaceStateRef.current.selectedId;
        if (!id) return;
        const session = draftSessions.current.get(id);
        if (!session || session.request) return;
        const task = allTasks.find(candidate => candidate.id === id);
        if (!task) return;
        if (session.storage.kind === 'available') {
            session.pending = workspaceStateRef.current.workspaces.get(id)?.draft ?? task.starterCode;
        }
        if (session.pending === null) refreshDraftView(task, readTaskDraft(id));
        else void persistDraft(task, session);
    }, [allTasks, persistDraft, refreshDraftView]);

    const selectDraftVersion = useCallback((version: TaskDraftVersion) => {
        const task = allTasks.find(candidate => candidate.id === workspaceStateRef.current.selectedId);
        if (!task) return false;
        const session = draftSessions.current.get(task.id);
        if (!session || session.pending !== null) return false;

        const restored = readTaskDraft(task.id);
        const durable = restored.versions.find(candidate => candidate.id === version.id);
        if (!durable || !isSameDraftVersion(durable, version)) {
            refreshDraftView(task, restored);
            return false;
        }
        session.base = durable;
        session.replacementPolicy = 'owner-only';
        rememberTaskDraftVersion(task.id, durable.id);
        commitState(setTaskDraftState(workspaceStateRef.current, task.id, durable.draft, task.starterCode));
        refreshDraftView(task, restored);
        return true;
    }, [allTasks, commitState, refreshDraftView]);

    const beginSelectedRun = useCallback((mode: TaskRunRecord['mode']) => {
        const task = allTasks.find(candidate => candidate.id === workspaceStateRef.current.selectedId);
        if (!task) return null;
        const started = beginTaskRun(workspaceStateRef.current, task.id, task.starterCode, mode);
        if (!started) return null;
        commitState(started.state);
        return started.token;
    }, [allTasks, commitState]);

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

    const completeRun = useCallback((token: TaskRunToken, result: IsolatedTaskResult) => {
        commitState(completeTaskRun(workspaceStateRef.current, token, result));
    }, [commitState]);

    const value: TaskContextValue = {
        tasks: allTasks,
        catalogueRows,
        catalogError,
        retryCatalog,
        selectedId: workspaceState.selectedId,
        selectedTask,
        selectedWorkspace,
        selectTask,
        selectPreviousTask,
        selectNextTask,
        activeContentTab: workspaceState.activeContentTab,
        selectContentTab,
        setSelectedDraft,
        selectedDraftStorage: selectedDraftView.storage,
        selectedDraftVersions: selectedDraftView.versions,
        persistSelectedDraft,
        selectDraftVersion,
        beginSelectedRun,
        completeRun,
        customTasks,
        customStorageError,
        customStorageReady,
        addCustomTasks,
        prepareCustomTaskImport,
        exportCustomTasks,
        retryCustomStorage: readCustomStorage,
        recoveryCustomTaskExport,
    };

    return <TaskContext.Provider value={value}>{children}</TaskContext.Provider>;
}

export function useTaskContext() {
    const context = useContext(TaskContext);
    if (!context) throw new Error('useTaskContext must be used inside TaskProvider');
    return context;
}
