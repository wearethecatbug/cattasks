'use client';
import type {BeforeMount, Monaco, OnMount} from '@monaco-editor/react';
import type {editor, IDisposable} from 'monaco-editor';
import {useTaskContext} from '../../context/TaskProvider';
import type {DraftStorageState} from '../../context/taskDraftStorage';
import styles from './MainCodeEditor.module.css';
import MainBtnRunCode from "@/app/_components/tasks/Browser TSX Components/main/MainBtnRunCode";
import MainBtnTest from "@/app/_components/tasks/Browser TSX Components/main/MainBtnTest";
import TaskOutput from "@/app/_components/tasks/Browser TSX Components/main/TaskOutput";
import {parseTaskRunArguments, runIsolatedTask, type IsolatedTaskRequest} from "../../lib/IsolatedTaskRunner";
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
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
};
type PendingFocusRestore = {button: HTMLButtonElement; taskId: string};
type MountedSolutionEditor = {instance: editor.IStandaloneCodeEditor; monaco: Monaco};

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

export default function MainCodeEditor({className}: MainCodeEditorProps) {
    const {theme} = useCatTasksTheme();
    const {
        selectedTask,
        selectedWorkspace,
        setSelectedDraft,
        beginSelectedRun,
        completeRun,
        selectedDraftStorage,
        selectedDraftVersions,
        persistSelectedDraft,
        selectDraftVersion,
    } = useTaskContext();
    const activeAbortController = useRef<AbortController | null>(null);
    const configuredJavaScriptDefaults = useRef<unknown>(null);
    const codeEditor = useRef<MountedSolutionEditor | null>(null);
    const preparingDraftLineEnding = useRef(false);
    const ownedModels = useRef(new Set<editor.ITextModel>());
    const modelChangeSubscription = useRef<IDisposable | null>(null);
    const cursorPositionSubscription = useRef<IDisposable | null>(null);
    const runActionSubscription = useRef<IDisposable | null>(null);
    const pendingFocusRestore = useRef<PendingFocusRestore | null>(null);
    const pendingDraftFocusRestore = useRef<PendingFocusRestore | null>(null);
    const mounted = useRef(true);
    const argumentsInput = useRef<HTMLInputElement>(null);
    const draftStatusRegion = useRef<HTMLParagraphElement>(null);
    const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
    const [outputLaunchId, setOutputLaunchId] = useState<string | null>(null);
    const [argumentsText, setArgumentsText] = useState('[]');
    const [argumentsError, setArgumentsError] = useState<string | null>(null);
    const [cursorPosition, setCursorPosition] = useState<{lineNumber: number; column: number} | null>(null);
    const defaultArgumentsText = JSON.stringify(selectedTask?.tests[0]?.args ?? []);

    const abortActiveRun = useCallback(() => {
        activeAbortController.current?.abort();
        activeAbortController.current = null;
        pendingFocusRestore.current = null;
        if (mounted.current) setPendingAction(null);
    }, []);

    useEffect(() => {
        const models = ownedModels.current;
        mounted.current = true;
        return () => {
            mounted.current = false;
            activeAbortController.current?.abort();
            activeAbortController.current = null;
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
    }, []);
    useEffect(() => () => {
        abortActiveRun();
    }, [abortActiveRun, selectedTask?.id]);
    useEffect(() => {
        setArgumentsText(defaultArgumentsText);
        setArgumentsError(null);
    }, [defaultArgumentsText, selectedTask?.id]);

    useEffect(() => {
        const focusRestore = pendingFocusRestore.current;
        if (!focusRestore || pendingAction) return;

        // Restore only after the latest run settles, without stealing a deliberate focus change.
        pendingFocusRestore.current = null;
        const {button, taskId} = focusRestore;
        if (selectedTask?.id !== taskId || !button.isConnected || button.disabled || document.activeElement !== document.body) return;
        button.focus();
    }, [pendingAction, selectedTask?.id]);

    const execute = useCallback(async (request: IsolatedTaskRequest, focusOrigin?: HTMLButtonElement): Promise<void> => {
        const token = beginSelectedRun(request.mode);
        if (!token) return;
        abortActiveRun();
        const controller = new AbortController();
        activeAbortController.current = controller;
        if (focusOrigin && document.activeElement === focusOrigin) {
            pendingFocusRestore.current = {button: focusOrigin, taskId: token.taskId};
        }
        setOutputLaunchId(request.requestId);
        setPendingAction({taskId: token.taskId, mode: request.mode});
        try {
            const result = await runIsolatedTask(request, controller.signal);
            if (mounted.current && !controller.signal.aborted) completeRun(token, result);
        } finally {
            // A superseded request must not clear the newer action's pending state.
            if (activeAbortController.current === controller) {
                activeAbortController.current = null;
                if (mounted.current) setPendingAction(null);
            }
        }
    }, [abortActiveRun, beginSelectedRun, completeRun]);

    const handleEditorChange = (editorValue: string | undefined) => {
        if (preparingDraftLineEnding.current) return;
        const safeEditorValue = editorValue ?? '';
        if (setSelectedDraft(safeEditorValue, selectedTask?.id)) abortActiveRun();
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
                        <h2 id="taskSolutionHeading" className={styles.solutionHeading}>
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
                        onFallbackChange={handleEditorChange}
                        onRunShortcut={() => { void runWithArguments(); }}
                        editorProps={{
                            height: '100%',
                            language: 'javascript',
                            path: modelPath,
                            beforeMount: configureJavaScriptDefaults,
                            onMount: trackOwnedModel,
                            onChange: handleEditorChange,
                            theme: getMonacoThemeName(theme),
                            options: {
                                automaticLayout: true,
                                minimap: {enabled: false},
                                occurrencesHighlight: 'off',
                                wordWrap: 'on',
                                fontSize: 14,
                                tabSize: 2,
                                scrollBeyondLastLine: false,
                                padding: {top: 8, bottom: 8},
                            },
                        }}
                    />
                </div>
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
                                    const inEditor = version.draft === value;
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
                        <label htmlFor="task-run-arguments">Arguments <span>JSON array</span></label>
                        <input ref={argumentsInput} id="task-run-arguments" type="text" value={argumentsText} onChange={(event) => { setArgumentsText(event.target.value); if (argumentsError) setArgumentsError(null); }} aria-invalid={argumentsError ? true : undefined} aria-describedby={argumentsError ? 'task-run-arguments-error' : undefined} spellCheck={false}/>
                        {argumentsError && <p id="task-run-arguments-error" className={styles.argumentsError} role="alert">{argumentsError}</p>}
                    </div>
                    <div className={styles.buttonsRow} data-material={actionMaterial}>
                        <MainBtnRunCode run={runWithArguments} isPending={pendingAction?.mode === "run" && pendingAction.taskId === selectedTask?.id} material={actionMaterial}/>
                        <MainBtnTest execute={execute} isDisabled={!selectedTask} isPending={pendingAction?.mode === "test" && pendingAction.taskId === selectedTask?.id} material={actionMaterial}/>
                    </div>
                </div>
            </section>
            <TaskOutput taskId={selectedTask?.id} selectedTestCount={selectedTask?.tests.length} record={selectedWorkspace?.result} isRunning={Boolean(pendingAction && selectedTask && pendingAction.taskId === selectedTask.id)} launchId={outputLaunchId}/>
        </div>
    );
}
