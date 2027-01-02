'use client';
import type {BeforeMount, Monaco, OnMount} from '@monaco-editor/react';
import type {editor, IDisposable} from 'monaco-editor';
import {useTaskContext} from '../../context/TaskProvider';
import {isSameDraftVersion, type DraftStorageState} from '../../context/taskDraftStorage';
import type {JsonValue} from '../../catalog/taskCatalog';
import styles from './MainCodeEditor.module.css';
import MainBtnRunCode from "@/app/_components/tasks/Browser TSX Components/main/MainBtnRunCode";
import MainBtnTest from "@/app/_components/tasks/Browser TSX Components/main/MainBtnTest";
import TaskOutput from "@/app/_components/tasks/Browser TSX Components/main/TaskOutput";
import {isBoundedCompactJsonValue, parseTaskRunArguments, runIsolatedTask, type IsolatedTaskRequest} from "../../lib/IsolatedTaskRunner";
import {normalizeRunArgumentSetName, readRunArgumentSets, runArgumentSetsKey, writeRunArgumentSets, type RunArgumentSet, type RunArgumentSetChange, type RunArgumentSets} from '../../practice/runArgumentSets';
import {useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from "react";
import {useCatTasksTheme} from '../taskDashboard/CatTasksTheme';
import {defineCatTasksThemes, getMonacoThemeName} from './monacoTheme';
import {SavedSolutionToolbar} from './MainTaskSavedSolution';
import {RecoverableMonaco} from './MainTaskSolutionEditor';

type MainCodeEditorProps = {
    readonly className?: string;
    readonly children?: React.ReactNode;
};

type PendingAction = {
    readonly taskId: string;
    readonly mode: IsolatedTaskRequest["mode"];
    readonly running: boolean;
};
type PendingFocusRestore = {button: HTMLButtonElement; taskId: string};
type PendingRunFocusRestore = PendingFocusRestore & {retryRequestId?: string};
type MountedSolutionEditor = {instance: editor.IStandaloneCodeEditor; monaco: Monaco};

function serializeReplayValue(value: JsonValue): string {
    // JSON.stringify normalizes negative zero, but Run's JSON parser preserves it.
    if (Object.is(value, -0)) return '-0';
    if (Array.isArray(value)) return `[${value.map(serializeReplayValue).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        const entries = Object.entries(value).map(([key, child]) => `${JSON.stringify(key)}:${serializeReplayValue(child)}`);
        return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value);
}

function serializeTestArguments(args: readonly JsonValue[]): string | null {
    if (!isBoundedCompactJsonValue(args)) return null;
    const text = serializeReplayValue(args);
    // Check the final input length with any preserved negative-zero spelling.
    return parseTaskRunArguments(text).ok ? text : null;
}

function getDraftStatus(storage: DraftStorageState, conflicts: boolean): string {
    switch (storage.kind) {
        case 'saving':
            return 'Saving draft…';
        case 'session':
            return conflicts ? `${storage.message} Other draft versions are saved.` : storage.message;
        case 'available':
            return conflicts ? 'Current code is not saved. Multiple draft versions are available.' : 'Current code is not saved. Another draft is available.';
        case 'saved':
            return conflicts ? 'Draft conflict: multiple versions are saved.' : 'Draft saved automatically';
        case 'ready':
            return 'No saved draft yet';
    }
}

type SavedRunSetsProps = {
    readonly storageKey: string;
    readonly argumentsText: string;
    readonly onUse: (text: string) => void;
    readonly onInvalidArguments: (message: string) => void;
};

type RunSetWrite = {
    readonly revision: string | null;
    readonly change: RunArgumentSetChange;
};

type RunSetFeedback =
    | {readonly kind: 'name' | 'error' | 'status' | 'retry-read'; readonly message: string}
    | {readonly kind: 'retry-write'; readonly message: string; readonly write: RunSetWrite};

function SavedRunSets({storageKey, argumentsText, onUse, onInvalidArguments}: SavedRunSetsProps) {
    const panelId = useId();
    const trigger = useRef<HTMLButtonElement>(null);
    const triggerPointerStartedOpen = useRef(false);
    const panel = useRef<HTMLDivElement>(null);
    const nameInput = useRef<HTMLInputElement>(null);
    const retryButton = useRef<HTMLButtonElement>(null);
    const pendingWrite = useRef<AbortController | null>(null);
    const [snapshot, setSnapshot] = useState<RunArgumentSets | null>(null);
    const [nameText, setNameText] = useState('');
    const [feedback, setFeedback] = useState<RunSetFeedback | null>(null);
    const [isWriting, setIsWriting] = useState(false);

    const updateSnapshot = useCallback((next: RunArgumentSets) => {
        const row = document.activeElement?.closest<HTMLElement>('[data-run-argument-set]');
        // Move focus before the refresh removes the active row.
        if (row && panel.current?.contains(row) && !next.sets.some(set => set.name === row.dataset.runArgumentSet)) {
            nameInput.current?.focus();
        }
        setSnapshot(next);
    }, []);

    const refresh = useCallback(() => {
        const latest = readRunArgumentSets(storageKey);
        if (latest.kind === 'ready') {
            updateSnapshot(latest.snapshot);
            setFeedback(current => current?.kind === 'retry-read' ? null : current);
            return latest.snapshot;
        }
        setFeedback({kind: 'retry-read', message: latest.message});
        return null;
    }, [storageKey, updateSnapshot]);

    useLayoutEffect(() => () => pendingWrite.current?.abort(), []);
    useEffect(() => {
        const dismissOnOutsideFocus = (event: FocusEvent) => {
            const popover = panel.current;
            const target = event.target;
            if (!popover?.matches(':popover-open') || !(target instanceof Element) ||
                !target.isConnected || target === document.body || target === document.documentElement || popover.contains(target)) return;
            popover.hidePopover();
        };
        document.addEventListener('focusin', dismissOnOutsideFocus, true);
        return () => document.removeEventListener('focusin', dismissOnOutsideFocus, true);
    }, []);
    useEffect(() => {
        const handleStorage = (event: StorageEvent) => {
            if ((event.key === storageKey || event.key === null) && panel.current?.matches(':popover-open')) refresh();
        };
        window.addEventListener('storage', handleStorage);
        return () => window.removeEventListener('storage', handleStorage);
    }, [refresh, storageKey]);

    const write = async (attempt: RunSetWrite) => {
        if (pendingWrite.current) return;
        const controller = new AbortController();
        pendingWrite.current = controller;
        setIsWriting(true);
        const result = await writeRunArgumentSets(storageKey, attempt.revision, attempt.change, controller.signal);
        if (controller.signal.aborted) return;
        pendingWrite.current = null;
        setIsWriting(false);

        if ('message' in result) {
            if (result.kind === 'unavailable') {
                setFeedback({kind: 'retry-write', message: result.message, write: attempt});
            } else {
                if (document.activeElement === retryButton.current) nameInput.current?.focus();
                setFeedback({kind: 'error', message: result.message});
            }
            return;
        }
        if (document.activeElement === retryButton.current) nameInput.current?.focus();
        // A peer may have committed again after our lock was released.
        updateSnapshot(result.snapshot);
        if (result.kind === 'changed') {
            setFeedback({kind: 'error', message: 'Saved sets changed in another tab. Review the list and try again.'});
        } else {
            const messages = {saved: 'Set saved.', deleted: 'Set deleted.', unchanged: 'Set already saved.'};
            setFeedback({kind: 'status', message: messages[result.kind]});
        }
        refresh();
    };

    const save = () => {
        if (!snapshot || pendingWrite.current) return;
        const name = normalizeRunArgumentSetName(nameText);
        if (!name) {
            setFeedback({kind: 'name', message: 'Enter a set name of 1–40 characters on one line.'});
            nameInput.current?.focus();
            return;
        }
        const parsed = parseTaskRunArguments(argumentsText);
        if (!parsed.ok) {
            setFeedback(null);
            panel.current?.hidePopover();
            onInvalidArguments(parsed.message);
            return;
        }
        const existing = snapshot.sets.find(set => set.name === name);
        if (existing && existing.argumentsText !== argumentsText && !window.confirm(`Replace the saved set “${name}”?`)) return;
        void write({revision: snapshot.revision, change: {kind: 'save', set: {name, argumentsText}}});
    };

    const handleUseSet = (set: RunArgumentSet) => {
        const latest = refresh();
        if (!latest) return;
        if (!latest.sets.some(candidate => candidate.name === set.name && candidate.argumentsText === set.argumentsText)) {
            setFeedback({kind: 'error', message: 'This saved set changed. Choose from the refreshed list.'});
            return;
        }
        panel.current?.hidePopover();
        onUse(set.argumentsText);
    };

    const remove = (name: string) => {
        if (!snapshot || pendingWrite.current || !window.confirm(`Delete the saved set “${name}”?`)) return;
        void write({revision: snapshot.revision, change: {kind: 'delete', name}});
    };

    // Retry uses the original payload and revision. Editing a save requires a fresh action.
    const retryWrite = feedback?.kind === 'retry-write' ? feedback.write : null;
    const canRetryWrite = retryWrite?.change.kind === 'delete' || (retryWrite?.change.kind === 'save' &&
        retryWrite.change.set.name === normalizeRunArgumentSetName(nameText) && retryWrite.change.set.argumentsText === argumentsText);
    const nameInvalid = feedback?.kind === 'name';

    return <>
        <button type="button" ref={trigger} className={styles.savedSetsTrigger} popoverTarget={panelId} aria-haspopup="dialog"
                onPointerDown={() => { triggerPointerStartedOpen.current = panel.current?.matches(':popover-open') ?? false; }}
                onClick={event => {
                    // Pointer focus can dismiss the open panel before this button's native click would toggle it.
                    if (event.detail > 0 && triggerPointerStartedOpen.current && !panel.current?.matches(':popover-open')) event.preventDefault();
                    triggerPointerStartedOpen.current = false;
                }}>Saved sets</button>
        <div id={panelId} ref={panel} className={styles.savedSetsPanel} popover="auto" role="dialog" aria-labelledby={`${panelId}-title`}
             onToggle={event => {
                 if (event.newState !== 'open' || !event.currentTarget.matches(':popover-open')) return;
                 refresh();
                 nameInput.current?.focus({preventScroll: true});
             }} onKeyDown={event => {
                 if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
                 event.preventDefault();
                 event.currentTarget.hidePopover();
                 trigger.current?.focus({preventScroll: true});
             }}>
            <h3 id={`${panelId}-title`}>Saved sets</h3>
            <p>Stored in this browser for this task. Learning Backup excludes saved sets.</p>
            <form className={styles.savedSetForm} aria-busy={isWriting} onSubmit={event => { event.preventDefault(); save(); }}>
                <label htmlFor={`${panelId}-name`}>Set name</label>
                <input id={`${panelId}-name`} ref={nameInput} type="text" value={nameText} spellCheck={false}
                       aria-invalid={nameInvalid || undefined} aria-describedby={nameInvalid ? `${panelId}-feedback` : undefined}
                       onChange={event => {
                           setNameText(event.target.value);
                           if (nameInvalid) setFeedback(null);
                       }}/>
                <button type="submit" aria-disabled={isWriting || !snapshot}>Save set</button>
            </form>
            {feedback && <p id={`${panelId}-feedback`} role={feedback.kind === 'status' ? 'status' : 'alert'}>{feedback.message}</p>}
            {(feedback?.kind === 'retry-read' || canRetryWrite) &&
                <button type="button" ref={retryButton} aria-disabled={isWriting} onClick={() => {
                    if (pendingWrite.current) return;
                    if (retryWrite) void write(retryWrite);
                    else if (refresh()) nameInput.current?.focus();
                }}>Retry</button>}
            {snapshot && (snapshot.sets.length ? <ul className={styles.savedSetsList}>
                {snapshot.sets.map(set => <li key={set.name} data-run-argument-set={set.name}>
                    <span dir="auto">{set.name}</span>
                    <div className={styles.savedSetActions}>
                        <button type="button" aria-label={`Use ${set.name}`} onClick={() => handleUseSet(set)}>Use</button>
                        <button type="button" aria-label={`Delete ${set.name}`} aria-disabled={isWriting} onClick={() => remove(set.name)}>Delete</button>
                    </div>
                </li>)}
            </ul> : <p>No saved sets for this task.</p>)}
        </div>
    </>;
}

export default function MainCodeEditor({className}: MainCodeEditorProps) {
    const {theme} = useCatTasksTheme();
    const {
        selectedTask,
        selectedWorkspace,
        selectedTestReplay,
        isCurrentTestReplay,
        setSelectedDraft,
        beginSelectedRun,
        cancelRun,
        completeRun,
        selectedDraftStorage,
        selectedDraftVersions,
        selectedDraftBase,
        persistSelectedDraft,
        selectDraftVersion,
        learningReadError,
        retryLearningRead,
        progressIssue,
        retryProgress,
        tasks,
        customTasks,
    } = useTaskContext();
    const activeAbortController = useRef<AbortController | null>(null);
    const activeTaskId = useRef<string | null>(null);
    const configuredJavaScriptDefaults = useRef<unknown>(null);
    const codeEditor = useRef<MountedSolutionEditor | null>(null);
    const preparingDraftLineEnding = useRef(false);
    const ownedModels = useRef(new Set<editor.ITextModel>());
    const modelChangeSubscription = useRef<IDisposable | null>(null);
    const cursorPositionSubscription = useRef<IDisposable | null>(null);
    const runActionSubscription = useRef<IDisposable | null>(null);
    const pendingFocusRestore = useRef<PendingRunFocusRestore | null>(null);
    const pendingDraftFocusRestore = useRef<PendingFocusRestore | null>(null);
    const mounted = useRef(true);
    const argumentsInput = useRef<HTMLInputElement>(null);
    const draftStatusRegion = useRef<HTMLParagraphElement>(null);
    const retryProgressButton = useRef<HTMLButtonElement>(null);
    const solutionHeading = useRef<HTMLHeadingElement>(null);
    const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
    const [outputLaunchId, setOutputLaunchId] = useState<string | null>(null);
    const [argumentsText, setArgumentsText] = useState('[]');
    const [argumentsError, setArgumentsError] = useState<string | null>(null);
    const [cursorPosition, setCursorPosition] = useState<{lineNumber: number; column: number} | null>(null);
    const defaultArgumentsText = JSON.stringify(selectedTask?.tests[0]?.args ?? []);
    const testArgumentsText = useMemo(() => selectedTestReplay ? serializeTestArguments(selectedTestReplay.args) : null, [selectedTestReplay]);
    const customTask = selectedTask && customTasks.find(task => task.id === selectedTask.id);
    // The provider adds the custom ordinal with a shallow copy, retaining the validated tests array.
    const savedSetsKey = selectedTask && (!customTask || customTask.tests === selectedTask.tests)
        ? runArgumentSetsKey(customTask ? 'custom' : 'builtin', selectedTask.id) : null;

    const abortActiveRun = useCallback((expectedTaskId?: string) => {
        if (expectedTaskId !== undefined && expectedTaskId !== activeTaskId.current) return;
        cancelRun();
        activeAbortController.current?.abort();
        activeAbortController.current = null;
        activeTaskId.current = null;
        pendingFocusRestore.current = null;
        if (mounted.current) setPendingAction(null);
    }, [cancelRun]);

    useEffect(() => {
        const models = ownedModels.current;
        mounted.current = true;
        return () => {
            mounted.current = false;
            abortActiveRun();
            modelChangeSubscription.current?.dispose();
            cursorPositionSubscription.current?.dispose();
            runActionSubscription.current?.dispose();
            const activeModel = codeEditor.current?.instance.getModel();
            for (const model of models) {
                if (model !== activeModel && !model.isDisposed()) model.dispose();
            }
            models.clear();
            codeEditor.current = null;
        };
    }, [abortActiveRun]);
    useEffect(() => () => {
        if (selectedTask?.id) abortActiveRun(selectedTask.id);
    }, [abortActiveRun, selectedTask?.id]);
    useEffect(() => {
        setArgumentsText(defaultArgumentsText);
        setArgumentsError(null);
    }, [defaultArgumentsText, selectedTask?.id]);

    useLayoutEffect(() => {
        const focusRestore = pendingFocusRestore.current;
        if (!focusRestore || pendingAction) return;

        // Restore only after the latest run settles, without stealing a deliberate focus change.
        pendingFocusRestore.current = null;
        const {button, taskId, retryRequestId} = focusRestore;
        if (selectedTask?.id !== taskId || document.activeElement !== document.body) return;
        if (retryRequestId) {
            // The provider clears the issue while preparing the retry, so a refusal can mount a new button.
            if (progressIssue?.blocked && progressIssue.taskId === taskId) {
                retryProgressButton.current?.focus();
            } else if (outputLaunchId === retryRequestId) {
                solutionHeading.current?.focus();
            }
        } else if (button.isConnected && !button.disabled) {
            button.focus();
        }
    }, [outputLaunchId, pendingAction, progressIssue, selectedTask?.id]);

    const execute = useCallback(async (request: IsolatedTaskRequest, focusOrigin?: HTMLButtonElement, fromBlockedRetry = false): Promise<void> => {
        if (!selectedTask) return;
        const previous = activeAbortController.current;
        const controller = new AbortController();
        activeAbortController.current = controller;
        activeTaskId.current = selectedTask.id;
        const focusRestore: PendingRunFocusRestore | null = focusOrigin && document.activeElement === focusOrigin
            ? {button: focusOrigin, taskId: selectedTask.id, retryRequestId: fromBlockedRetry ? request.requestId : undefined}
            : null;
        pendingFocusRestore.current = focusRestore;
        const releaseRetryFocus = (event: FocusEvent) => {
            if (pendingFocusRestore.current === focusRestore && event.target !== document.body) pendingFocusRestore.current = null;
        };
        if (focusRestore?.retryRequestId) {
            document.addEventListener('focusin', releaseRetryFocus, {capture: true, signal: controller.signal});
        }
        setPendingAction({taskId: selectedTask.id, mode: request.mode, running: false});
        const start = beginSelectedRun(request.mode, request.requestId, request.code, () => {
            controller.abort();
            if (activeAbortController.current === controller) {
                activeAbortController.current = null;
                activeTaskId.current = null;
                pendingFocusRestore.current = null;
                if (mounted.current) setPendingAction(null);
            }
        });
        previous?.abort();
        try {
            const token = await start;
            if (!token || controller.signal.aborted || !mounted.current) return;
            setOutputLaunchId(request.requestId);
            setPendingAction({taskId: token.taskId, mode: request.mode, running: true});
            const result = await runIsolatedTask(request, controller.signal);
            if (mounted.current && !controller.signal.aborted) completeRun(token, result, request);
        } finally {
            if (focusRestore?.retryRequestId) document.removeEventListener('focusin', releaseRetryFocus, true);
            // A superseded request must not clear the newer action's pending state.
            if (activeAbortController.current === controller) {
                activeAbortController.current = null;
                activeTaskId.current = null;
                if (mounted.current) setPendingAction(null);
            }
        }
    }, [beginSelectedRun, completeRun, selectedTask]);

    const retryLearningProgress = (focusOrigin: HTMLButtonElement) => {
        if (!progressIssue?.blocked || !selectedTask || progressIssue.taskId !== selectedTask.id || !selectedWorkspace) {
            retryProgress();
            return;
        }
        // A blocked Test retry starts a new attempt from the current task contract and draft.
        void execute({
            requestId: crypto.randomUUID(),
            mode: 'test',
            code: selectedWorkspace.draft,
            entryPoint: selectedTask.entryPoint,
            tests: selectedTask.tests,
            preserveInput: selectedTask.preserveInput,
        }, focusOrigin, true);
    };

    const handleEditorChange = (editorValue: string | undefined) => {
        if (preparingDraftLineEnding.current) return;
        const safeEditorValue = editorValue ?? '';
        if (selectedTask && setSelectedDraft(safeEditorValue, selectedTask.id)) abortActiveRun(selectedTask.id);
    };
    const applyArgumentsText = (text: string) => {
        setArgumentsText(text);
        setArgumentsError(null);
        argumentsInput.current?.focus();
    };
    const useTestArguments = () => {
        if (testArgumentsText === null || !selectedTestReplay || activeAbortController.current ||
            !isCurrentTestReplay(selectedTestReplay)) return;
        applyArgumentsText(testArgumentsText);
    };
    const runWithArguments = useCallback(async (focusOrigin?: HTMLButtonElement): Promise<boolean> => {
        if (!selectedTask || !selectedWorkspace) return false;
        const parsed = parseTaskRunArguments(argumentsText);
        if (!parsed.ok) {
            setArgumentsError(parsed.message);
            argumentsInput.current?.focus();
            return false;
        }
        setArgumentsError(null);
        await execute({requestId: crypto.randomUUID(), mode: 'run', code: selectedWorkspace.draft, entryPoint: selectedTask.entryPoint, args: parsed.args, tests: selectedTask.tests}, focusOrigin);
        return true;
    }, [argumentsText, execute, selectedTask, selectedWorkspace]);
    const runWithArgumentsRef = useRef(runWithArguments);
    runWithArgumentsRef.current = runWithArguments;

    const configureJavaScriptDefaults = useCallback<BeforeMount>((monaco) => {
        defineCatTasksThemes(monaco);
        const {javascriptDefaults} = monaco.languages.typescript;
        if (configuredJavaScriptDefaults.current === javascriptDefaults) return;

        javascriptDefaults.setDiagnosticsOptions({
            noSemanticValidation: true,
        });
        javascriptDefaults.setCompilerOptions({
            allowNonTsExtensions: true,
            checkJs: false,
            target: monaco.languages.typescript.ScriptTarget.ES2020,
        });
        configuredJavaScriptDefaults.current = javascriptDefaults;
    }, []);

    const trackOwnedModel = useCallback<OnMount>((editorInstance, monaco) => {
        codeEditor.current = {instance: editorInstance, monaco};
        const registerCurrentModel = () => {
            const model = editorInstance.getModel();
            if (model) ownedModels.current.add(model);
        };
        const sampleCursorPosition = () => {
            const position = editorInstance.getPosition();
            setCursorPosition(position ? {lineNumber: position.lineNumber, column: position.column} : null);
        };
        const subscribeToCursorPosition = () => {
            cursorPositionSubscription.current?.dispose();
            cursorPositionSubscription.current = editorInstance.onDidChangeCursorPosition(event => {
                setCursorPosition({lineNumber: event.position.lineNumber, column: event.position.column});
            });
            sampleCursorPosition();
        };

        registerCurrentModel();
        subscribeToCursorPosition();
        modelChangeSubscription.current?.dispose();
        modelChangeSubscription.current = editorInstance.onDidChangeModel(() => {
            registerCurrentModel();
            subscribeToCursorPosition();
        });
        runActionSubscription.current?.dispose();
        runActionSubscription.current = editorInstance.addAction({id: 'cattasks-run-code', label: 'Run Code', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter], run: async () => { await runWithArgumentsRef.current(); }});
    }, []);

    const value = selectedWorkspace?.draft ?? "";
    const hasDraftConflict = selectedDraftVersions.length > 1;
    const showDraftVersions = hasDraftConflict || selectedDraftStorage.kind === 'available' ||
        (selectedDraftStorage.kind === 'session' && selectedDraftVersions.length > 0);
    const canUseDraftVersion = selectedDraftStorage.kind === 'saved' || selectedDraftStorage.kind === 'available';
    const draftSaveAction = selectedDraftStorage.kind === 'session' ? 'Retry draft autosave'
        : selectedDraftStorage.kind === 'available' ? 'Keep this draft' : null;

    useLayoutEffect(() => {
        const origin = pendingDraftFocusRestore.current;
        pendingDraftFocusRestore.current = null;
        if (!origin || origin.taskId !== selectedTask?.id || origin.button.isConnected || document.activeElement !== document.body) return;
        draftStatusRegion.current?.focus();
    }, [selectedDraftStorage, selectedDraftVersions, selectedTask?.id]);

    const actionMaterial = "wood" as const;
    // Monaco decodes URI paths once, so task IDs are double-encoded for safe model paths.
    const modelPath = selectedTask
        ? `solution-${encodeURIComponent(encodeURIComponent(selectedTask.id))}.js`
        : 'solution.js';

    const prepareDraftLineEnding = (draft: string) => {
        const mountedEditor = codeEditor.current;
        const lineEnding = /\r?\n/.exec(draft)?.[0];
        if (!mountedEditor || !lineEnding) return;

        const {instance, monaco} = mountedEditor;
        const model = instance.getModel();
        if (!model || model.getEOL() === lineEnding || model !== monaco.editor.getModel(monaco.Uri.parse(modelPath))) return;

        // Controlled replacement uses the model's EOL. Its preparation emits a synchronous change
        // for the previous text, so suppress autosave until the EOL change has finished.
        const {LF, CRLF} = monaco.editor.EndOfLineSequence;
        preparingDraftLineEnding.current = true;
        try {
            instance.pushUndoStop();
            model.pushEOL(lineEnding === '\r\n' ? CRLF : LF);
            // The wrapper closes the undo step after replacement. An EOL-only recovery needs its own stop.
            if (model.getValue() === draft) instance.pushUndoStop();
        } finally {
            preparingDraftLineEnding.current = false;
        }
    };

    return (
        <div className={styles.codeEditorContainer}>
            <section className={styles.solutionCard} aria-labelledby="taskSolutionHeading">
                <header className={styles.solutionHeader}>
                    <div>
                        <h2 ref={solutionHeading} id="taskSolutionHeading" className={styles.solutionHeading} tabIndex={-1}>
                            <span className={styles.codeMarker} aria-hidden="true" />
                            Your solution
                        </h2>
                        <div className={styles.editorContext} role="group" aria-label="Editor context">
                            <span>solution.js</span>
                            <span>JavaScript</span>
                        </div>
                    </div>
                    <SavedSolutionToolbar/>
                </header>

                <div className={`${styles.codeEditorFrame} ${className ?? ''}`}>
                    <RecoverableMonaco
                        value={value}
                        label="User JavaScript code"
                        onFallbackChange={selectedTask ? handleEditorChange : undefined}
                        onRunShortcut={selectedTask ? () => { void runWithArguments(); } : undefined}
                        editorProps={{
                            height: '100%',
                            language: 'javascript',
                            path: modelPath,
                            beforeMount: configureJavaScriptDefaults,
                            onMount: trackOwnedModel,
                            onChange: handleEditorChange,
                            theme: getMonacoThemeName(theme),
                            options: {
                                readOnly: !selectedTask,
                                automaticLayout: true,
                                minimap: {enabled: false},
                                occurrencesHighlight: 'off',
                                wordWrap: 'on',
                                fontSize: 14,
                                tabSize: 2,
                                scrollBeyondLastLine: false,
                                scrollbar: {alwaysConsumeMouseWheel: false},
                                padding: {top: 8, bottom: 8},
                            },
                        }}
                    />
                </div>
                {learningReadError && <div className={styles.draftRecovery}>
                    <p role="status">Learning data could not be read.</p>
                    <button type="button" onClick={retryLearningRead}>Retry learning data</button>
                </div>}
                {progressIssue && <div className={styles.draftRecovery}>
                    <p role="status" aria-label="Learning progress">
                        {tasks.find(task => task.id === progressIssue.taskId)?.title}{' '}
                        {progressIssue.blocked ? 'The previous pass could not be suspended. Retry before testing again.' : 'Progress kept in this tab.'}
                    </p>
                    <button ref={retryProgressButton} type="button" onClick={event => retryLearningProgress(event.currentTarget)}>Retry progress</button>
                </div>}
                <div className={styles.editorMetadata}>
                    <p ref={draftStatusRegion} className={styles.languageLabel} tabIndex={-1} role="status" aria-live="polite" aria-atomic="true" aria-label="Draft autosave status">
                        {getDraftStatus(selectedDraftStorage, hasDraftConflict)}
                    </p>
                    {cursorPosition ? <p className={styles.cursorStatus}>Ln {cursorPosition.lineNumber}, Col {cursorPosition.column}</p> : null}
                    <span className={styles.runShortcut}>Ctrl/Cmd + Enter to run</span>
                </div>
                {(draftSaveAction || showDraftVersions) && (
                    <div className={styles.draftRecovery}>
                        {draftSaveAction && (
                            <button type="button" onClick={() => {
                                draftStatusRegion.current?.focus();
                                persistSelectedDraft();
                            }}>{draftSaveAction}</button>
                        )}
                        {showDraftVersions && (
                            <details key={selectedTask?.id}>
                                <summary>Draft versions</summary>
                                {selectedDraftVersions.map((version, index) => {
                                    const number = index + 1;
                                    const inEditor = version.draft === value && isSameDraftVersion(selectedDraftBase, version);
                                    return (
                                        <section key={version.id} aria-label={`Draft ${number}`} className={styles.draftVersion}>
                                            <button type="button" aria-disabled={inEditor || !canUseDraftVersion} onClick={event => {
                                                if (!selectedTask || !canUseDraftVersion || inEditor) return;
                                                const button = event.currentTarget;
                                                pendingDraftFocusRestore.current = document.activeElement === button ? {button, taskId: selectedTask.id} : null;
                                                if (!selectDraftVersion(version)) return;
                                                prepareDraftLineEnding(version.draft);
                                                abortActiveRun();
                                            }}>Use draft {number}</button>
                                            {inEditor && <span>In editor</span>}
                                            <pre tabIndex={0}>{version.draft}</pre>
                                        </section>
                                    );
                                })}
                            </details>
                        )}
                    </div>
                )}
                <div className={styles.runBar}>
                    <div className={styles.argumentsField}>
                        <div className={styles.argumentsHeader}>
                            <label htmlFor="task-run-arguments">Arguments <span>JSON array</span></label>
                            {savedSetsKey ? <SavedRunSets key={savedSetsKey} storageKey={savedSetsKey} argumentsText={argumentsText}
                                                         onUse={applyArgumentsText} onInvalidArguments={message => {
                                                             setArgumentsError(message);
                                                             argumentsInput.current?.focus();
                                                         }}/>
                                : selectedTask && <button type="button" className={styles.savedSetsTrigger} disabled>Saved sets unavailable</button>}
                        </div>
                        <input ref={argumentsInput} id="task-run-arguments" type="text" value={argumentsText} onChange={(event) => { setArgumentsText(event.target.value); if (argumentsError) setArgumentsError(null); }} aria-invalid={argumentsError ? true : undefined} aria-describedby={argumentsError ? 'task-run-arguments-error' : undefined} spellCheck={false}/>
                        {argumentsError && <p id="task-run-arguments-error" className={styles.argumentsError} role="alert">{argumentsError}</p>}
                    </div>
                    <div className={styles.buttonsRow} data-material={actionMaterial}>
                        <MainBtnRunCode run={runWithArguments} isPending={pendingAction?.mode === "run" && pendingAction.taskId === selectedTask?.id} material={actionMaterial}/>
                        <MainBtnTest execute={execute} isDisabled={!selectedTask} isPending={pendingAction?.mode === "test" && pendingAction.taskId === selectedTask?.id} material={actionMaterial}/>
                    </div>
                </div>
            </section>
            <TaskOutput
                taskId={selectedTask?.id}
                selectedTestCount={selectedTask?.tests.length}
                record={selectedWorkspace?.result}
                isRunning={Boolean(pendingAction?.running && selectedTask && pendingAction.taskId === selectedTask.id)}
                launchId={outputLaunchId}
                testArgumentAction={selectedTestReplay && !pendingAction ? (
                    testArgumentsText === null ? {kind: 'over-limit'} : {kind: 'available', onUse: useTestArguments}
                ) : undefined}
            />
        </div>
    );
}
