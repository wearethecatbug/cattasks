'use client';

import React, {createContext, useContext, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {useTaskContext} from '../../context/TaskProvider';
import {savedSolutionStorageKey, withTaskDraftLocks} from '../../context/taskDraftStorage';
import {readTaskLearningRecord} from '../../context/taskWorkspaceState';
import {accessLearningData, learningTaskKey} from '../../customTasks/customTaskStorage';
import actionStyles from './TextureActionButton.module.css';
import styles from './MainTaskSavedSolution.module.css';

type ProviderProps = {
    readonly children: React.ReactNode;
};

type SavedSolutionState = {
    readonly isAvailable: boolean;
    readonly savedCode: string | null;
    readonly readFailed: boolean;
    readonly saveFailed: boolean;
    readonly saveStatusVersion: number | null;
    readonly outcomeSource: SavedSolutionActionSource | null;
    readonly saveCurrentCode: (source: SavedSolutionActionSource) => void;
    readonly restoreCode: () => void;
};

type SavedSolutionActionSource = 'toolbar' | 'panel';

type SavedSolutionFeedbackProps = {
    readonly source: SavedSolutionActionSource;
    readonly className?: string;
};

const SavedSolutionContext = createContext<SavedSolutionState | null>(null);

async function readSavedSolution(taskId: string): Promise<string | null> {
    const native = window.localStorage.getItem(savedSolutionStorageKey(taskId));
    // An empty native copy still takes precedence over the imported seed.
    if (native !== null) return native;
    const key = learningTaskKey(taskId);
    return accessLearningData([key], values => readTaskLearningRecord(values.get(key))?.recovery?.savedSolution ?? null);
}

export function SavedSolutionProvider({children}: ProviderProps) {
    const {activeContentTab, learningRevision, selectedTask, selectedWorkspace, setSelectedDraft} = useTaskContext();
    const taskId = selectedTask?.id;
    const draft = selectedWorkspace?.draft ?? '';
    const [savedCode, setSavedCode] = useState<string | null>(null);
    const [loadedTaskId, setLoadedTaskId] = useState<string | null>(null);
    // A background re-read can recover independently of the last explicit Save.
    const [readFailed, setReadFailed] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);
    const [saveStatusVersion, setSaveStatusVersion] = useState<number | null>(null);
    const [outcomeSource, setOutcomeSource] = useState<SavedSolutionActionSource | null>(null);
    const lastLoadedTaskId = useRef<string | undefined>(undefined);
    const readVersion = useRef(0);
    const saveVersion = useRef(0);
    const liveTaskId = useRef(taskId);
    const workspaceVersion = selectedWorkspace?.draftGeneration;

    useLayoutEffect(() => {
        liveTaskId.current = taskId;
        return () => {
            liveTaskId.current = undefined;
            saveVersion.current += 1;
        };
    }, [taskId, workspaceVersion, draft]);

    useEffect(() => {
        const taskChanged = lastLoadedTaskId.current !== taskId;
        lastLoadedTaskId.current = taskId;
        if (taskChanged || activeContentTab === 'mySolution') {
            setSavedCode(null);
            setLoadedTaskId(null);
            setReadFailed(false);
            setSaveFailed(false);
            setSaveStatusVersion(null);
            setOutcomeSource(null);
        }
        if (!taskId) return;
        const read = () => {
            const version = ++readVersion.current;
            void readSavedSolution(taskId).then(code => {
                if (version !== readVersion.current || liveTaskId.current !== taskId) return;
                setSavedCode(code);
                setLoadedTaskId(taskId);
                setReadFailed(false);
            }, () => {
                if (version !== readVersion.current || liveTaskId.current !== taskId) return;
                setLoadedTaskId(null);
                setReadFailed(true);
            });
        };
        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === savedSolutionStorageKey(taskId)) read();
        };
        read();
        window.addEventListener('storage', onStorage);
        window.addEventListener('focus', read);
        return () => {
            readVersion.current += 1;
            window.removeEventListener('storage', onStorage);
            window.removeEventListener('focus', read);
        };
    }, [activeContentTab, learningRevision, taskId]);

    const saveCurrentCode = (source: SavedSolutionActionSource) => {
        if (!taskId || loadedTaskId !== taskId) return;
        const request = ++saveVersion.current;
        const stillCurrent = () => request === saveVersion.current;
        const confirmReplacement = () => window.confirm('Replace the saved copy for this task?');
        const reportOutcome = (didSave: boolean) => {
            setSaveFailed(false);
            setSaveStatusVersion(version => didSave ? (version ?? 0) + 1 : null);
            setOutcomeSource(source);
        };

        // Ask about the loaded copy during the click. Consent applies to that exact text.
        if (savedCode !== null && savedCode !== draft && !confirmReplacement()) {
            if (stillCurrent()) reportOutcome(false);
            return;
        }

        // Restore and peer saves use the same lock. Recheck the effective copy before writing.
        void withTaskDraftLocks([taskId], async () => {
            if (!stillCurrent()) return;
            const currentSavedCode = await readSavedSolution(taskId);
            if (!stillCurrent()) return;
            const keepCopy = currentSavedCode !== null && currentSavedCode !== draft &&
                currentSavedCode !== savedCode && !confirmReplacement();
            if (!stillCurrent()) return;
            readVersion.current += 1;
            if (!keepCopy) window.localStorage.setItem(savedSolutionStorageKey(taskId), draft);
            setSavedCode(keepCopy ? currentSavedCode : draft);
            setLoadedTaskId(taskId);
            setReadFailed(false);
            reportOutcome(!keepCopy);
        }).catch(() => {
            if (!stillCurrent()) return;
            setSaveFailed(true);
            setSaveStatusVersion(null);
            setOutcomeSource(source);
        });
    };

    const restoreCode = () => {
        if (!taskId || loadedTaskId !== taskId) return;
        if (savedCode === null || savedCode === draft) return;
        if (!window.confirm('Replace the current code in the editor?')) return;
        setSelectedDraft(savedCode);
    };

    const value: SavedSolutionState = {
        isAvailable: Boolean(taskId && loadedTaskId === taskId),
        savedCode: loadedTaskId === taskId ? savedCode : null,
        readFailed,
        saveFailed,
        saveStatusVersion,
        outcomeSource,
        saveCurrentCode,
        restoreCode,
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
    const {readFailed, saveFailed, saveStatusVersion, outcomeSource} = useSavedSolution();
    const {activeContentTab} = useTaskContext();
    const ownsOutcome = outcomeSource === source;
    const readErrorSource = activeContentTab === 'mySolution' ? 'panel' : 'toolbar';
    const showsReadError = readFailed && source === readErrorSource;
    const showsSaveError = saveFailed && ownsOutcome;

    return <>
        <p className={`${styles.status} ${className ?? ''}`} role="status" aria-live="polite" aria-atomic="true">
            {ownsOutcome && saveStatusVersion !== null && <span key={saveStatusVersion}>Solution saved.</span>}
        </p>
        {showsReadError && <p className={`${styles.error} ${className ?? ''}`} role="alert">Saved solutions are unavailable in this browser.</p>}
        {showsSaveError && <p className={`${styles.error} ${className ?? ''}`} role="alert">This solution could not be saved.</p>}
    </>;
}

export default function MainTaskSavedSolution() {
    const {isAvailable, savedCode, saveCurrentCode, restoreCode} = useSavedSolution();

    return (
        <section className={styles.panel} aria-labelledby="savedSolutionHeading">
            <h2 id="savedSolutionHeading">Saved solution</h2>
            <p className={styles.explanation}>The draft updates as you type. Save keeps a separate copy for this task. Restore to editor uses that copy. Toolbar Restore uses the starter code.</p>
            {savedCode === null ? (
                <p className={styles.empty}>Save your current code to keep a copy for this task.</p>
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
        </section>
    );
}
