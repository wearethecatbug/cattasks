import type {IsolatedTaskResult} from '../lib/IsolatedTaskRunner';
import type {CatalogTask, JsonValue, TaskTestCase} from '../catalog/taskCatalog';
import {FIRST_RECOVERED_DRAFT_ID, MAX_DRAFT_LENGTH, MAX_DRAFT_VERSIONS, type TaskDraftVersion} from './taskDraftStorage';

export type CompletionIdentity = {
    readonly contract: string;
    readonly code: string;
    readonly revision?: string;
};

export type LearningProgress = {
    /** Epoch milliseconds of an accepted Run or Test start. */
    readonly lastPracticeAt?: number;
    readonly attempted?: true;
    readonly completion?: CompletionIdentity;
    readonly pending?: {readonly id: string; readonly suspended?: CompletionIdentity};
    readonly testId?: string;
};

export type RecoveredTask = {
    readonly versions: readonly TaskDraftVersion[];
    readonly effectiveId?: number;
    readonly savedSolution?: string;
};

export type TaskLearningRecord = {
    readonly progress?: LearningProgress;
    readonly recovery?: RecoveredTask;
};

export function isLearningDigest(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function readTaskLearningRecord(value: unknown): TaskLearningRecord | undefined {
    if (value === undefined) return undefined;
    const invalid = () => new Error('Stored learning data is invalid.');
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
    const record = value as TaskLearningRecord;
    const {progress, recovery} = record;
    const validIdentity = (identity: CompletionIdentity | undefined) => identity === undefined ||
        (identity && isLearningDigest(identity.contract) && isLearningDigest(identity.code) &&
            (identity.revision === undefined || typeof identity.revision === 'string' && identity.revision.length > 0));
    if (progress !== undefined && (!progress || typeof progress !== 'object' ||
        (progress.lastPracticeAt !== undefined && (!Number.isSafeInteger(progress.lastPracticeAt) || progress.lastPracticeAt < 0)) ||
        (progress.attempted !== undefined && progress.attempted !== true) ||
        !validIdentity(progress.completion) || (progress.testId !== undefined && typeof progress.testId !== 'string') ||
        (progress.pending !== undefined && (!progress.pending || typeof progress.pending.id !== 'string' ||
            !validIdentity(progress.pending.suspended))))) throw invalid();
    if (recovery !== undefined && (!recovery || !Array.isArray(recovery.versions) ||
        recovery.versions.length > MAX_DRAFT_VERSIONS + 1 || recovery.versions.some(branch => !branch || !Number.isInteger(branch.id) ||
            branch.id < FIRST_RECOVERED_DRAFT_ID || branch.id > FIRST_RECOVERED_DRAFT_ID + MAX_DRAFT_VERSIONS ||
            typeof branch.revision !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(branch.revision) ||
            typeof branch.draft !== 'string' || branch.draft.length > MAX_DRAFT_LENGTH ||
            (branch.legacy !== undefined && branch.legacy !== true) || 'authorId' in branch || 'requiresAuthor' in branch) ||
        new Set(recovery.versions.map(branch => branch.id)).size !== recovery.versions.length ||
        new Set(recovery.versions.map(branch => branch.revision)).size !== recovery.versions.length ||
        recovery.versions.filter(branch => branch.legacy).length > 1 ||
        recovery.versions.filter(branch => !branch.legacy).length > MAX_DRAFT_VERSIONS ||
        (recovery.versions.length > 0 || recovery.effectiveId !== undefined) &&
            !recovery.versions.some(branch => branch.id === recovery.effectiveId) ||
        (recovery.savedSolution !== undefined && typeof recovery.savedSolution !== 'string'))) throw invalid();
    return record;
}

export async function learningDigest(value: string): Promise<string> {
    const bytes = new TextEncoder().encode(value);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// JSON escaping preserves lone UTF-16 units that UTF-8 encoding alone would replace.
export const taskCodeDigest = (code: string) => learningDigest(JSON.stringify(code));

export function taskTestContract(task: CatalogTask): Promise<string> {
    return learningDigest(JSON.stringify([task.description, task.starterCode, task.entryPoint, task.preserveInput === true,
        task.tests.map(({args, expected}) => [args, expected])]));
}

export function matchesCompletion(
    completion: CompletionIdentity | undefined,
    actual: CompletionIdentity | undefined,
): completion is CompletionIdentity {
    return completion !== undefined && actual !== undefined && completion.contract === actual.contract &&
        completion.code === actual.code && completion.revision === actual.revision;
}

export function isFullTestPass(result: IsolatedTaskResult): boolean {
    return result.status === 'completed' && typeof result.totalTests === 'number' &&
        Number.isInteger(result.totalTests) && result.totalTests > 0 && result.passedCount === result.totalTests;
}

export type ContentTab = 'description' | 'solution' | 'hint' | 'mySolution';
type TaskRunMode = 'run' | 'test';
export type TaskTestReplay = {
    readonly token: TaskRunToken;
    readonly tests: readonly TaskTestCase[];
    readonly args: readonly JsonValue[];
};
export type TaskRunRecord = {
    readonly mode: TaskRunMode;
    readonly result: IsolatedTaskResult;
    readonly testReplay?: TaskTestReplay;
};
export type TaskWorkspace = {
    readonly draft: string;
    readonly draftGeneration: number;
    readonly runGeneration: number;
    /** A local Test now owns completion for this workspace, even after a later Run. */
    readonly hasStartedTest?: boolean;
    readonly completedTestGeneration?: number;
    readonly result?: TaskRunRecord;
};
export type TaskWorkspaceState = {
    readonly selectedId: string | null;
    readonly selectionGeneration: number;
    readonly activeContentTab: ContentTab;
    readonly workspaces: ReadonlyMap<string, TaskWorkspace>;
};
export type TaskRunToken = {
    readonly taskId: string;
    readonly selectionGeneration: number;
    readonly draftGeneration: number;
    readonly runGeneration: number;
    readonly mode: TaskRunMode;
};

const emptyWorkspace = (starterCode: string): TaskWorkspace => ({draft: starterCode, draftGeneration: 0, runGeneration: 0});

export function hasMeaningfulTaskDraft(draft: string, starterCode: string): boolean {
    return draft !== starterCode && draft.trim().length > 0;
}

function workspaceFor(state: TaskWorkspaceState, id: string, starterCode: string): TaskWorkspace {
    return state.workspaces.get(id) ?? emptyWorkspace(starterCode);
}

function withWorkspace(state: TaskWorkspaceState, id: string, workspace: TaskWorkspace): TaskWorkspaceState {
    const workspaces = new Map(state.workspaces);
    workspaces.set(id, workspace);
    return {...state, workspaces};
}

export function createTaskWorkspaceState(): TaskWorkspaceState {
    return {selectedId: null, selectionGeneration: 0, activeContentTab: 'description', workspaces: new Map()};
}

export function selectTask(state: TaskWorkspaceState, id: string, _starterCode: string): TaskWorkspaceState {
    if (state.selectedId === id) return state;
    return {...state, selectedId: id, selectionGeneration: state.selectionGeneration + 1, activeContentTab: 'description'};
}

export function clearTaskSelection(state: TaskWorkspaceState): TaskWorkspaceState {
    if (state.selectedId === null && state.activeContentTab === 'description') return state;
    return {...state, selectedId: null, selectionGeneration: state.selectionGeneration + 1, activeContentTab: 'description'};
}

export function setTaskDraft(state: TaskWorkspaceState, id: string, draft: string, starterCode: string): TaskWorkspaceState {
    const workspace = workspaceFor(state, id, starterCode);
    if (workspace.draft === draft) return state;
    return withWorkspace(state, id, {...workspace, draft, draftGeneration: workspace.draftGeneration + 1, completedTestGeneration: undefined, result: undefined});
}

// Restore the selected editor's text, including a saved empty draft.
export function hydrateTaskDraft(state: TaskWorkspaceState, id: string, starterCode: string, draft: string): TaskWorkspaceState {
    if (state.workspaces.has(id)) return state;
    return withWorkspace(state, id, {...emptyWorkspace(starterCode), draft});
}

export function changeTaskDraftBranch(state: TaskWorkspaceState, id: string, draft: string, starterCode: string): TaskWorkspaceState {
    const workspace = workspaceFor(state, id, starterCode);
    return withWorkspace(state, id, {...workspace, draft, draftGeneration: workspace.draftGeneration + 1,
        completedTestGeneration: undefined, result: undefined});
}

export function beginTaskRun(
    state: TaskWorkspaceState,
    id: string,
    starterCode: string,
    mode: TaskRunMode,
): {state: TaskWorkspaceState; token: TaskRunToken} | null {
    if (state.selectedId !== id) return null;
    const workspace = workspaceFor(state, id, starterCode);
    const runGeneration = workspace.runGeneration + 1;
    const nextState = withWorkspace(state, id, {...workspace, runGeneration,
        hasStartedTest: workspace.hasStartedTest || mode === 'test'});
    return {
        state: nextState,
        token: {taskId: id, selectionGeneration: state.selectionGeneration, draftGeneration: workspace.draftGeneration, runGeneration, mode},
    };
}

function currentRunWorkspace(state: TaskWorkspaceState, token: TaskRunToken): TaskWorkspace | undefined {
    if (state.selectedId !== token.taskId || state.selectionGeneration !== token.selectionGeneration) return undefined;
    const workspace = state.workspaces.get(token.taskId);
    return workspace?.draftGeneration === token.draftGeneration && workspace.runGeneration === token.runGeneration
        ? workspace : undefined;
}

export function getCurrentTestReplay(state: TaskWorkspaceState, task: CatalogTask): TaskTestReplay | undefined {
    const replay = state.workspaces.get(task.id)?.result?.testReplay;
    if (replay?.tests === task.tests && currentRunWorkspace(state, replay.token)) return replay;
}

export function completeTaskRun(
    state: TaskWorkspaceState, token: TaskRunToken, result: IsolatedTaskResult, tests?: readonly TaskTestCase[],
): TaskWorkspaceState {
    const workspace = currentRunWorkspace(state, token);
    if (!workspace) return state;
    const completedTestGeneration = token.mode === 'test' && isFullTestPass(result)
        ? workspace.draftGeneration
        : token.mode === 'test' && result.status !== 'cancelled'
            ? undefined
            : workspace.completedTestGeneration;
    const failure = token.mode === 'test' && result.status === 'test-failed' ? result.failure : undefined;
    // The worker reports a one-based position and a display preview. Replay uses the original case at that position.
    const args = failure && tests && result.totalTests === tests.length &&
        typeof result.passedCount === 'number' && failure.testNumber === result.passedCount + 1
        ? tests[failure.testNumber - 1]?.args : undefined;
    const record: TaskRunRecord = args && tests
        ? {mode: token.mode, result, testReplay: {token, tests, args}}
        : {mode: token.mode, result};
    return withWorkspace(state, token.taskId, {...workspace, completedTestGeneration, result: record});
}
