'use client';

import React, {createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {useTaskContext} from '../../context/TaskProvider';
import {savedSolutionStorageKey, withTaskDraftLocks} from '../../context/taskDraftStorage';
import {readTaskLearningRecord, taskCodeDigest} from '../../context/taskWorkspaceState';
import {accessLearningData, learningTaskKey} from '../../customTasks/customTaskStorage';
import {
    archiveSolutionVersion, deleteSolutionVersion, MAX_SOLUTION_CODE_LENGTH, readSavedSolutionOwner, readSolutionHistory, savedSolutionOwnerStorageKey,
    solutionHistoryStorageKey, writeSavedSolutionOwner, type SolutionHistoryRead, type SolutionHistorySource, type SolutionVersion,
} from '../../practice/solutionHistory';
import SolutionHistoryCompare, {type HistoryRestoreResult} from './SolutionHistoryCompare';
import actionStyles from './TextureActionButton.module.css';
import styles from './MainTaskSavedSolution.module.css';

type ProviderProps = {
    readonly children: React.ReactNode;
};

type SavedSolutionState = {
    readonly isAvailable: boolean;
    readonly savedCode: string | null;
    readonly readFailure: ReadFailure | null;
    readonly saveFailure: SaveFailure | null;
    readonly saveStatusVersion: number | null;
    readonly outcomeSource: SavedSolutionActionSource | null;
    readonly saveCurrentCode: (source: SavedSolutionActionSource) => void;
    readonly restoreCode: () => void;
    readonly historyKey: string | null;
    readonly history: SolutionHistoryRead | undefined;
    readonly restoreHistoryVersion: (version: SolutionVersion) => HistoryRestoreResult;
    readonly deleteHistoryVersion: (version: SolutionVersion) => Promise<string | null>;
    readonly refreshHistory: () => void;
};

type SavedSolutionActionSource = 'toolbar' | 'panel';
type ReadFailure = 'storage' | 'different-owner' | 'unverified-owner';
type SaveFailure = 'copy' | 'history' | 'full' | 'oversized' | 'draft-too-long' | 'copy-after-archive';

type SavedSolutionRead =
    | {readonly kind: 'copy'; readonly code: string; readonly native: boolean; readonly ownerDigest?: string}
    | {readonly kind: 'empty'}
    | {readonly kind: 'failure'; readonly reason: ReadFailure};

type SavedSolutionSnapshot = {
    readonly key: string;
    readonly result: SavedSolutionRead;
};

const READ_FAILURE_DETAILS: Record<ReadFailure, string> = {
    storage: 'Saved solutions are unavailable in this browser.',
    'different-owner': 'The saved copy belongs to a task from a different catalogue source. The existing copy is unchanged.',
    'unverified-owner': 'The saved copy’s catalogue source could not be verified. The existing copy is unchanged.',
};

const SAVE_FAILURE_DETAILS: Record<Exclude<SaveFailure, 'copy'>, string> = {
    history: 'The previous copy could not be added to version history. Your saved copy is unchanged.',
    full: 'Version history is full. Delete a previous version in My solution before saving again.',
    oversized: 'The previous copy is too large for version history. Your saved copy is unchanged.',
    'draft-too-long': `Shorten your code to ${MAX_SOLUTION_CODE_LENGTH.toLocaleString('en-US')} UTF-16 code units or fewer to save it.`,
    'copy-after-archive': 'The previous copy is in version history, but the saved copy could not be replaced. You can retry Save.',
};

type SavedSolutionFeedbackProps = {
    readonly source: SavedSolutionActionSource;
    readonly className?: string;
};

const SavedSolutionContext = createContext<SavedSolutionState | null>(null);

async function readSavedSolution(taskId: string, source: SolutionHistorySource): Promise<SavedSolutionRead> {
    try {
        const native = window.localStorage.getItem(savedSolutionStorageKey(taskId));
        const owner = readSavedSolutionOwner(taskId);
        if (owner === undefined) return {kind: 'failure', reason: 'unverified-owner'};
        const differentOwner = owner !== null && owner.source !== source;

        // An empty native copy still takes precedence over the imported seed.
        if (native !== null) {
            if (differentOwner) return {kind: 'failure', reason: 'different-owner'};
            if (!owner) return {kind: 'copy', code: native, native: true};
            const digest = await taskCodeDigest(native);
            return digest === owner.previousNativeDigest || digest === owner.nextNativeDigest
                ? {kind: 'copy', code: native, native: true, ownerDigest: digest}
                : {kind: 'failure', reason: 'unverified-owner'};
        }
        if (owner && owner.previousNativeDigest !== null) {
            return {kind: 'failure', reason: differentOwner ? 'different-owner' : 'unverified-owner'};
        }
        const key = learningTaskKey(taskId);
        const imported = await accessLearningData([key], values => readTaskLearningRecord(values.get(key))?.recovery?.savedSolution);
        // A failed first save of an empty slot cannot claim a recovery copy imported later.
        if (imported === undefined) return {kind: 'empty'};
        if (differentOwner && owner.previousWasImported) return {kind: 'failure', reason: 'different-owner'};
        return {kind: 'copy', code: imported, native: false};
    } catch {
        return {kind: 'failure', reason: 'storage'};
    }
}

export function SavedSolutionProvider({children}: ProviderProps) {
    const {activeContentTab, customTasks, learningRevision, selectedTask, selectedWorkspace, setSelectedDraft} = useTaskContext();
    const taskId = selectedTask?.id;
    const draft = selectedWorkspace?.draft ?? '';
    const customTask = selectedTask && customTasks.find(task => task.id === taskId);
    // Custom entries retain their tests array when the provider adds the ordinal. Built-ins win ID collisions.
    const taskSource: SolutionHistorySource = customTask && customTask.tests === selectedTask?.tests ? 'custom' : 'builtin';
    const historyKey = taskId ? solutionHistoryStorageKey(taskSource, taskId) : null;
    const [copySnapshot, setCopySnapshot] = useState<SavedSolutionSnapshot | null>(null);
    const loadedCopy = copySnapshot?.key === historyKey ? copySnapshot.result : undefined;
    const savedCode = loadedCopy?.kind === 'copy' ? loadedCopy.code : null;
    const [saveFailure, setSaveFailure] = useState<SaveFailure | null>(null);
    const [saveStatusVersion, setSaveStatusVersion] = useState<number | null>(null);
    const [outcomeSource, setOutcomeSource] = useState<SavedSolutionActionSource | null>(null);
    const [historySnapshot, setHistorySnapshot] = useState<{key: string; result: SolutionHistoryRead} | null>(null);
    const lastHistoryKey = useRef<string | null>(null);
    const readVersion = useRef(0);
    const saveVersion = useRef(0);
    const liveHistoryKey = useRef(historyKey);
    const workspaceVersion = selectedWorkspace?.draftGeneration;

    useLayoutEffect(() => {
        liveHistoryKey.current = historyKey;
        return () => {
            liveHistoryKey.current = null;
            saveVersion.current += 1;
        };
    }, [workspaceVersion, draft, historyKey]);

    useEffect(() => {
        const taskChanged = lastHistoryKey.current !== historyKey;
        lastHistoryKey.current = historyKey;
        if (taskChanged || activeContentTab === 'mySolution') {
            setCopySnapshot(null);
            setSaveFailure(null);
            setSaveStatusVersion(null);
            setOutcomeSource(null);
        }
        if (!taskId || !historyKey) return;
        const copyKey = savedSolutionStorageKey(taskId);
        const ownerKey = savedSolutionOwnerStorageKey(taskId);
        const read = () => {
            const version = ++readVersion.current;
            void readSavedSolution(taskId, taskSource).then(result => {
                if (version !== readVersion.current || liveHistoryKey.current !== historyKey) return;
                setCopySnapshot({key: historyKey, result});
            });
        };
        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === copyKey || event.key === ownerKey) read();
        };
        read();
        window.addEventListener('storage', onStorage);
        window.addEventListener('focus', read);
        return () => {
            readVersion.current += 1;
            window.removeEventListener('storage', onStorage);
            window.removeEventListener('focus', read);
        };
    }, [activeContentTab, historyKey, learningRevision, taskId, taskSource]);

    useEffect(() => {
        if (!historyKey || activeContentTab !== 'mySolution') return;
        const read = () => setHistorySnapshot({key: historyKey, result: readSolutionHistory(historyKey)});
        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === historyKey) read();
        };
        read();
        window.addEventListener('storage', onStorage);
        window.addEventListener('focus', read);
        return () => {
            window.removeEventListener('storage', onStorage);
            window.removeEventListener('focus', read);
        };
    }, [activeContentTab, historyKey]);

    const saveCurrentCode = (source: SavedSolutionActionSource) => {
        if (!taskId || !historyKey || !loadedCopy || loadedCopy.kind === 'failure') return;
        const request = ++saveVersion.current;
        const stillCurrent = () => request === saveVersion.current;
        const confirmSave = (replacingCopy: boolean, verifyOrigin: boolean) => {
            if (!verifyOrigin) return window.confirm('Replace the saved copy for this task?');
            const taskKind = taskSource === 'builtin' ? 'built-in' : 'custom';
            const action = replacingCopy ? 'Replace the saved copy?' : 'Confirm the source and save the copy?';
            return window.confirm(`The catalogue source of this saved copy is unknown. Only continue if it belongs to this ${taskKind} task. ${action}`);
        };
        const reportOutcome = (didSave: boolean) => {
            setSaveFailure(null);
            setSaveStatusVersion(version => didSave ? (version ?? 0) + 1 : null);
            setOutcomeSource(source);
        };
        const reportFailure = (failure: SaveFailure) => {
            setSaveFailure(failure);
            setSaveStatusVersion(null);
            setOutcomeSource(source);
        };

        if (draft.length > MAX_SOLUTION_CODE_LENGTH) {
            reportFailure('draft-too-long');
            return;
        }

        // Ask about the loaded copy during the click, including origin confirmation for equal text.
        const replacingLoadedCopy = loadedCopy.kind === 'copy' && loadedCopy.code !== draft;
        const verifyingLoadedOrigin = loadedCopy.kind === 'copy' && loadedCopy.ownerDigest === undefined;
        if ((replacingLoadedCopy || verifyingLoadedOrigin) && !confirmSave(replacingLoadedCopy, verifyingLoadedOrigin)) {
            if (stillCurrent()) reportOutcome(false);
            return;
        }

        // Restore and peer saves use the same lock. Recheck the effective copy before writing.
        void withTaskDraftLocks([taskId], async () => {
            if (!stillCurrent()) return;
            const current = await readSavedSolution(taskId, taskSource);
            if (!stillCurrent()) return;
            readVersion.current += 1;
            setCopySnapshot({key: historyKey, result: current});
            if (current.kind === 'failure') return reportOutcome(false);
            const equalCopy = current.kind === 'copy' && current.code === draft;
            if (equalCopy && current.ownerDigest !== undefined) return reportOutcome(true);

            if (current.kind === 'copy') {
                const sameCopy = loadedCopy.kind === 'copy' && loadedCopy.code === current.code &&
                    loadedCopy.native === current.native && loadedCopy.ownerDigest === current.ownerDigest;
                // A changed legacy native copy needs fresh consent to replace its text.
                const renewingNativeReplacement = replacingLoadedCopy && verifyingLoadedOrigin &&
                    loadedCopy.native && current.native && !equalCopy;
                const verifyOrigin = current.ownerDigest === undefined && !renewingNativeReplacement;
                if (!sameCopy && !confirmSave(!equalCopy, verifyOrigin)) return reportOutcome(false);
            }
            if (!stillCurrent()) return;

            const draftDigest = taskCodeDigest(draft);
            const [nextNativeDigest, previousNativeDigest] = await Promise.all([
                draftDigest,
                current.kind === 'copy' && current.native
                    ? current.ownerDigest ?? (equalCopy ? draftDigest : taskCodeDigest(current.code))
                    : null,
            ]);
            if (!stillCurrent()) return;

            let archived = false;
            if (current.kind === 'copy' && !equalCopy) {
                try {
                    const result = archiveSolutionVersion(historyKey, current.code);
                    if (result.kind === 'unavailable') {
                        setHistorySnapshot({key: historyKey, result: {kind: 'unavailable'}});
                        return reportFailure('history');
                    }
                    if (result.kind !== 'ready') return reportFailure(result.kind);
                    setHistorySnapshot({key: historyKey, result: {kind: 'ready', versions: result.versions}});
                    archived = true;
                } catch {
                    return reportFailure('history');
                }
            }

            // Archive first. If replacing v1 fails, the owner record still accepts the previous bytes
            // and a retry finds the exact text already in history.
            try {
                writeSavedSolutionOwner(taskId, {
                    source: taskSource,
                    previousNativeDigest,
                    previousWasImported: current.kind === 'copy' && !current.native,
                    nextNativeDigest,
                });
                if (!equalCopy || !current.native) window.localStorage.setItem(savedSolutionStorageKey(taskId), draft);
            } catch {
                return reportFailure(archived ? 'copy-after-archive' : 'copy');
            }
            readVersion.current += 1;
            setCopySnapshot({key: historyKey, result: {kind: 'copy', code: draft, native: true, ownerDigest: nextNativeDigest}});
            reportOutcome(true);
        }).catch(() => {
            if (stillCurrent()) reportFailure('copy');
        });
    };

    const restoreCode = () => {
        if (!taskId || !historyKey) return;
        if (savedCode === null || savedCode === draft) return;
        if (!window.confirm('Replace the current code in the editor?')) return;
        const request = saveVersion.current;
        void withTaskDraftLocks([taskId], async () => {
            if (request !== saveVersion.current) return;
            const current = await readSavedSolution(taskId, taskSource);
            if (request !== saveVersion.current) return;
            readVersion.current += 1;
            setCopySnapshot({key: historyKey, result: current});
            if (current.kind === 'copy' && current.code === savedCode) setSelectedDraft(current.code, taskId);
        }).catch(() => {
            if (request === saveVersion.current) setCopySnapshot({key: historyKey, result: {kind: 'failure', reason: 'storage'}});
        });
    };

    const restoreHistoryVersion = (version: SolutionVersion): HistoryRestoreResult => {
        if (!taskId || !historyKey || version.code === draft) return 'unavailable';
        if (!window.confirm('Replace the current editor draft with this previous version?')) return 'canceled';
        if (liveHistoryKey.current !== historyKey) return 'unavailable';
        // Another tab may delete the chosen version while confirmation is open.
        const current = readSolutionHistory(historyKey);
        setHistorySnapshot({key: historyKey, result: current});
        if (current.kind !== 'ready' || !current.versions.some(entry => entry.id === version.id && entry.code === version.code)) return 'unavailable';
        return setSelectedDraft(version.code, taskId) ? 'restored' : 'unavailable';
    };

    const deleteHistoryVersion = async (version: SolutionVersion) => {
        if (!taskId || !historyKey) return 'This previous version could not be deleted.';
        try {
            const result = await withTaskDraftLocks([taskId], async () => deleteSolutionVersion(historyKey, version.id));
            if (liveHistoryKey.current === historyKey) setHistorySnapshot({key: historyKey, result});
            if (result.kind === 'ready') return null;
        } catch {
            // Deletion is a single storage write, so the earlier list remains available to retry.
        }
        return 'This previous version could not be deleted.';
    };

    const value: SavedSolutionState = {
        isAvailable: loadedCopy?.kind === 'copy' || loadedCopy?.kind === 'empty',
        savedCode,
        readFailure: loadedCopy?.kind === 'failure' ? loadedCopy.reason : null,
        saveFailure,
        saveStatusVersion,
        outcomeSource,
        saveCurrentCode,
        restoreCode,
        historyKey,
        history: historyKey && historySnapshot?.key === historyKey ? historySnapshot.result :
            historyKey ? undefined : {kind: 'unavailable'},
        restoreHistoryVersion,
        deleteHistoryVersion,
        refreshHistory: () => {
            if (historyKey) setHistorySnapshot({key: historyKey, result: readSolutionHistory(historyKey)});
        },
    };

    return <SavedSolutionContext.Provider value={value}>{children}</SavedSolutionContext.Provider>;
}

function useSavedSolution(): SavedSolutionState {
    const savedSolution = useContext(SavedSolutionContext);
    if (!savedSolution) throw new Error('SavedSolutionProvider is required.');
    return savedSolution;
}

export function SavedSolutionToolbar() {
    const {isAvailable, saveCurrentCode} = useSavedSolution();
    const {selectedTask, selectedWorkspace, setSelectedDraft} = useTaskContext();
    const starterCode = selectedTask?.starterCode;
    const canRestoreStarter = Boolean(selectedWorkspace) && starterCode !== undefined && selectedWorkspace?.draft !== starterCode;

    const restoreStarterCode = () => {
        if (!canRestoreStarter || starterCode === undefined) return;
        if (!window.confirm('Replace the current code in the editor with the starter code?')) return;
        setSelectedDraft(starterCode);
    };

    return <div className={styles.toolbar}>
        <div className={styles.toolbarActions} aria-label="Saved solution controls">
            <button type="button" className={`${actionStyles.button} ${styles.toolbarAction} ${styles.toolbarRestore}`} data-material="wood" onClick={restoreStarterCode} disabled={!canRestoreStarter} title="Restore starter code"><span className={actionStyles.icon} aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 8v4l3 2"/></svg></span><span className={actionStyles.label}>Restore</span></button>
            <button type="button" className={`${actionStyles.button} ${styles.toolbarAction} ${styles.toolbarSave}`} data-material="wood" onClick={() => saveCurrentCode('toolbar')} disabled={!isAvailable} title="Save current code"><span className={actionStyles.icon} aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 3h11l3 3v15H5z"/><path d="M8 3v6h8V3"/><path d="M8 21v-7h8v7"/></svg></span><span className={actionStyles.label}>Save</span></button>
        </div>
        <SavedSolutionFeedback source="toolbar" className={styles.toolbarFeedback}/>
    </div>;
}

function SavedSolutionFeedback({source, className}: SavedSolutionFeedbackProps) {
    const {readFailure, saveFailure, saveStatusVersion, outcomeSource} = useSavedSolution();
    const {activeContentTab} = useTaskContext();
    const saveFailureId = useId();
    const ownsOutcome = outcomeSource === source;
    const readErrorSource = activeContentTab === 'mySolution' ? 'panel' : 'toolbar';
    const showsReadError = readFailure !== null && source === readErrorSource;
    const showsSaveError = readFailure === null && saveFailure !== null && ownsOutcome;
    const failureDetail = showsSaveError && saveFailure !== 'copy' ? SAVE_FAILURE_DETAILS[saveFailure] : null;
    const limitRefusal = saveFailure === 'full' || saveFailure === 'oversized' || saveFailure === 'draft-too-long';

    return <>
        <p className={`${styles.status} ${className ?? ''}`} role="status" aria-live="polite" aria-atomic="true">
            {readFailure === null && ownsOutcome && saveStatusVersion !== null && <span key={saveStatusVersion}>Solution saved.</span>}
        </p>
        {showsReadError && <p className={`${styles.error} ${className ?? ''}`} role="alert">{READ_FAILURE_DETAILS[readFailure]}</p>}
        {showsSaveError && <p className={`${styles.error} ${className ?? ''}`} role="alert"
                              aria-describedby={failureDetail && !limitRefusal ? saveFailureId : undefined}>
            {limitRefusal ? failureDetail : 'This solution could not be saved.'}
        </p>}
        {failureDetail && !limitRefusal && <p id={saveFailureId} className={styles.saveFailureDetail}>{failureDetail}</p>}
    </>;
}

export default function MainTaskSavedSolution() {
    const {isAvailable, savedCode, readFailure, saveCurrentCode, restoreCode, historyKey, history, restoreHistoryVersion, deleteHistoryVersion, refreshHistory} = useSavedSolution();
    const {selectedWorkspace} = useTaskContext();

    return (
        <section className={styles.panel} aria-labelledby="savedSolutionHeading">
            <h2 id="savedSolutionHeading">Saved solution</h2>
            <p className={styles.explanation}>The draft updates as you type. Save keeps a separate copy for this task. Restore to editor uses that copy. Toolbar Restore uses the starter code.</p>
            {savedCode === null ? (
                readFailure === null && <p className={styles.empty}>Save your current code to keep a copy for this task.</p>
            ) : (
                <pre tabIndex={0} className={styles.code} aria-label="Saved solution code"><code>{savedCode}</code></pre>
            )}
            <SavedSolutionFeedback source="panel"/>
            <div className={styles.actions}>
                <button type="button" className={`${actionStyles.button} ${styles.action} ${styles.save}`} data-material="wood" onClick={() => saveCurrentCode('panel')} disabled={!isAvailable}>
                    <span className={actionStyles.label}>Save current code</span>
                </button>
                <button type="button" className={`${actionStyles.button} ${styles.action} ${styles.restore}`} data-material="wood" onClick={restoreCode} disabled={!isAvailable || savedCode === null}>
                    <span className={actionStyles.label}>Restore to editor</span>
                </button>
            </div>
            <SolutionHistoryCompare key={historyKey} history={history} draft={selectedWorkspace?.draft ?? ''}
                                    onRestore={restoreHistoryVersion} onDelete={deleteHistoryVersion} onRetry={historyKey ? refreshHistory : undefined}/>
        </section>
    );
}
