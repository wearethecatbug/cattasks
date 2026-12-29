'use client';
import React from 'react';
import type {BeforeMount, EditorProps, Monaco, OnMount} from '@monaco-editor/react';
import type {editor, IDisposable} from 'monaco-editor';
import styles from './MainTaskSolutionEditor.module.css';
import type {TaskSolution} from '../../catalog/taskCatalog';
import {useCatTasksTheme} from '../taskDashboard/CatTasksTheme';
import {defineCatTasksThemes, getMonacoThemeName} from './monacoTheme';


const MONACO_ASSETS = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs';
const LOAD_TIMEOUT_MS = 10_000;
const WORKER_TIMEOUT_MS = 5_000;
const MIN_EDITOR_HEIGHT = 90;
const MAX_EDITOR_HEIGHT = 280;
const EDITOR_VERTICAL_PADDING = 16;

type MonacoAmdLoader = {
    (modules: string[], loaded: (monaco: Monaco) => void, failed: () => void): void;
    config(options: {paths: {vs: string}}): void;
    reset(): void;
};

type MonacoBrowser = Window & { monaco?: Monaco; require?: MonacoAmdLoader };
type MonacoWrapper = typeof import('@monaco-editor/react').default;
type WorkerStatus = 'unchecked' | 'checking' | 'failed' | 'retrying' | 'ready';
type EditorStartup =
    | { kind: 'loading' | 'retrying' | 'failed' }
    | { kind: 'available'; Editor: MonacoWrapper; worker: WorkerStatus; recoveredLoader: boolean };

// Both editors share the page's AMD runtime and JavaScript language service.
const initialStartup: EditorStartup = {kind: 'loading'};
let startup: EditorStartup = initialStartup;
let loadingEditor = false;
let ownedLoader: MonacoAmdLoader | undefined;
let monacoRuntime: Promise<Monaco> | undefined;
const startupListeners = new Set<() => void>();

function publishStartup(next: EditorStartup) {
    startup = next;
    startupListeners.forEach(listener => listener());
}

function subscribeToStartup(listener: () => void) {
    startupListeners.add(listener);
    return () => { startupListeners.delete(listener); };
}

async function loadAmdScript(browser: MonacoBrowser): Promise<MonacoAmdLoader> {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), LOAD_TIMEOUT_MS);
    let source: Blob;
    try {
        // Removing a pending script doesn't guarantee it won't execute. Download fully before installing the loader.
        const response = await fetch(`${MONACO_ASSETS}/loader.js`, {
            credentials: 'omit',
            redirect: 'error',
            signal: controller.signal,
        });
        if (!response.ok) throw new Error('Monaco AMD loader unavailable');
        source = await response.blob();
    } finally {
        window.clearTimeout(timeout);
    }

    if (browser.require) throw new Error('Another AMD loader owns this page');
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        const scriptUrl = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
        const cleanup = () => {
            script.onload = null;
            script.onerror = null;
            script.remove();
            URL.revokeObjectURL(scriptUrl);
        };
        const fail = () => {
            cleanup();
            reject(new Error('Monaco AMD loader unavailable'));
        };
        script.onload = () => {
            const loader = browser.require;
            if (!loader?.config || !loader.reset) {
                fail();
                return;
            }
            cleanup();
            resolve(loader);
        };
        script.onerror = fail;
        script.src = scriptUrl;
        document.head.appendChild(script);
    });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error('Monaco startup timed out')), timeoutMs);
        promise.then(resolve, reject).finally(() => window.clearTimeout(timeout));
    });
}

async function getMonacoRuntime(): Promise<Monaco> {
    const browser = window as Window as MonacoBrowser;
    if (browser.monaco?.editor) return browser.monaco;

    if (!ownedLoader) {
        if (browser.require) throw new Error('Another AMD loader owns this page');
        ownedLoader = await loadAmdScript(browser);
    }
    const loader = ownedLoader;
    if (browser.require !== loader) throw new Error('Another AMD loader owns this page');
    if (!monacoRuntime) {
        loader.config({paths: {vs: MONACO_ASSETS}});
        monacoRuntime = new Promise<Monaco>((resolve, reject) => {
            loader(['vs/editor/editor.main'], resolve, () => reject(new Error('Monaco editor module unavailable')));
        }).catch(error => {
            // AMD caches module errors. Reset only our loader after rejection, never while it can still execute scripts.
            monacoRuntime = undefined;
            if (browser.require === loader) loader.reset();
            throw error;
        });
    }
    return withTimeout(monacoRuntime, LOAD_TIMEOUT_MS);
}

async function startEditor(retry = false) {
    if (loadingEditor || (retry ? startup.kind !== 'failed' : startup.kind !== 'loading')) return;
    loadingEditor = true;
    if (retry) publishStartup({kind: 'retrying'});
    try {
        const monaco = await getMonacoRuntime();
        const {default: Editor, loader} = await withTimeout(import('@monaco-editor/react'), LOAD_TIMEOUT_MS);
        // Let the React wrapper own editors and models. Its singleton init cannot recover from a rejected load.
        loader.config({monaco});
        publishStartup({kind: 'available', Editor, worker: 'unchecked', recoveredLoader: retry});
    } catch {
        publishStartup({kind: 'failed'});
    } finally {
        loadingEditor = false;
    }
}

async function checkJavaScriptWorker(monaco: Monaco, retry = false) {
    if (startup.kind !== 'available' || startup.worker !== (retry ? 'failed' : 'unchecked')) return;
    const attempt: EditorStartup = {...startup, worker: retry ? 'retrying' : 'checking'};
    publishStartup(attempt);
    let worker: WorkerStatus = 'ready';
    try {
        const {getJavaScriptWorker, javascriptDefaults} = monaco.languages.typescript;
        if (retry) {
            // Changing defaults resets Monaco's cached language worker without replacing the editor or its model.
            javascriptDefaults.setWorkerOptions(javascriptDefaults.workerOptions);
        }
        await withTimeout(getJavaScriptWorker().then(getWorker => getWorker()), WORKER_TIMEOUT_MS);
    } catch {
        worker = 'failed';
    }
    if (startup === attempt) publishStartup({...attempt, worker});
}

type RecoverableMonacoProps = {
    readonly editorProps: EditorProps;
    readonly value: string;
    readonly label: string;
    readonly onFallbackChange?: (value: string) => void;
    readonly onRunShortcut?: () => void;
};

export function RecoverableMonaco({editorProps, value, label, onFallbackChange, onRunShortcut}: RecoverableMonacoProps) {
    const state = React.useSyncExternalStore(subscribeToStartup, () => startup, () => initialStartup);
    const fallback = React.useRef<HTMLTextAreaElement>(null);
    const activeEditor = React.useRef<editor.IStandaloneCodeEditor>(null);
    const monacoRef = React.useRef<Monaco>(null);
    const [editorMounted, setEditorMounted] = React.useState(false);
    const restoreFocus = React.useRef(false);
    const statusId = React.useId();

    React.useEffect(() => { void startEditor(); }, []);

    const handleMount: OnMount = (instance, monaco) => {
        restoreFocus.current = fallback.current !== null && document.activeElement === fallback.current;
        activeEditor.current = instance;
        monacoRef.current = monaco;
        setEditorMounted(true);
        editorProps.onMount?.(instance, monaco);
        void checkJavaScriptWorker(monaco);
    };

    React.useLayoutEffect(() => {
        if (editorMounted && restoreFocus.current && document.activeElement === document.body) activeEditor.current?.focus();
    }, [editorMounted]);

    const retry = () => {
        if (state.kind === 'failed') {
            fallback.current?.focus();
            void startEditor(true);
        } else if (state.kind === 'available' && state.worker === 'failed' && monacoRef.current) {
            activeEditor.current?.focus();
            void checkJavaScriptWorker(monacoRef.current, true);
        }
    };

    const workerFailed = state.kind === 'available' && state.worker === 'failed';
    const retryingWorker = state.kind === 'available' && state.worker === 'retrying';
    const restoringEditor = state.kind === 'available' && state.recoveredLoader && !editorMounted;
    const showFallback = state.kind === 'failed' || state.kind === 'retrying' || restoringEditor;
    const fallbackHelp = onFallbackChange ? 'You can keep editing here.' : 'You can still read and copy the code.';
    let status = '';
    if (state.kind === 'failed') status = `Code editor failed to load. ${fallbackHelp}`;
    if (workerFailed) status = `Code editor worker failed to start. ${fallbackHelp}`;
    if (state.kind === 'loading') status = 'Loading code editor…';
    if (state.kind === 'retrying' || restoringEditor) status = 'Retrying code editor…';
    if (retryingWorker) status = 'Retrying code editor worker…';

    return (
        <div className={styles.editorSurface}>
            {showFallback && (
                <textarea
                    className={styles.fallbackInput}
                    ref={fallback}
                    aria-label={label}
                    aria-describedby={statusId}
                    value={value}
                    readOnly={!onFallbackChange}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    onChange={event => onFallbackChange?.(event.currentTarget.value)}
                    onKeyDown={event => {
                        if (onRunShortcut && event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && !event.repeat) {
                            event.preventDefault();
                            onRunShortcut();
                        }
                    }}
                />
            )}
            {state.kind === 'available' && (
                <div className={styles.editorViewport} data-restoring={restoringEditor || undefined} aria-hidden={restoringEditor || undefined}>
                    <state.Editor
                        {...editorProps}
                        value={value}
                        options={{...editorProps.options, ariaLabel: label}}
                        onMount={handleMount}
                    />
                </div>
            )}
            <div className={styles.editorRecovery}>
                <p className={styles.editorStatus} id={statusId} role="status">{status}</p>
                {(state.kind === 'failed' || workerFailed || retryingWorker) && (
                    <button type="button" onClick={retry} disabled={retryingWorker} aria-describedby={statusId}>Retry editor</button>
                )}
            </div>
        </div>
    );
}

type MainTaskSolutionEditorProps = {
    readonly value: string;
    readonly solution?: TaskSolution;
};

export default function MainTaskSolutionEditor({
                                                   value,
                                                   solution,
                                               }: MainTaskSolutionEditorProps) {
    const {theme} = useCatTasksTheme();
    const themeName = getMonacoThemeName(theme);
    const [editorHeight, setEditorHeight] = React.useState(MIN_EDITOR_HEIGHT);
    const editorRef = React.useRef<editor.IStandaloneCodeEditor | null>(null);
    const contentSizeListenerRef = React.useRef<IDisposable | null>(null);
    const layoutListenerRef = React.useRef<IDisposable | null>(null);
    const mountFrameRef = React.useRef<number | null>(null);

    const updateEditorHeight = React.useCallback((editorInstance = editorRef.current) => {
        if (!editorInstance || editorRef.current !== editorInstance) return;

        const nextHeight = Math.min(
            MAX_EDITOR_HEIGHT,
            Math.max(MIN_EDITOR_HEIGHT, Math.ceil(editorInstance.getContentHeight() + EDITOR_VERTICAL_PADDING)),
        );
        setEditorHeight(currentHeight => currentHeight === nextHeight ? currentHeight : nextHeight);
    }, []);

    React.useEffect(() => {
        const frame = requestAnimationFrame(() => updateEditorHeight());
        return () => cancelAnimationFrame(frame);
    }, [updateEditorHeight, value]);

    React.useEffect(() => () => {
        if (mountFrameRef.current !== null) cancelAnimationFrame(mountFrameRef.current);
        contentSizeListenerRef.current?.dispose();
        layoutListenerRef.current?.dispose();
        contentSizeListenerRef.current = null;
        layoutListenerRef.current = null;
        mountFrameRef.current = null;
        editorRef.current = null;
    }, []);

    const handleBeforeMount = React.useCallback<BeforeMount>((monaco) => {
        defineCatTasksThemes(monaco);
    }, []);

    const handleMount = React.useCallback<OnMount>(
        (editorInstance) => {
            if (mountFrameRef.current !== null) cancelAnimationFrame(mountFrameRef.current);
            contentSizeListenerRef.current?.dispose();
            layoutListenerRef.current?.dispose();
            editorRef.current = editorInstance;
            contentSizeListenerRef.current = editorInstance.onDidContentSizeChange(() => updateEditorHeight(editorInstance));
            layoutListenerRef.current = editorInstance.onDidLayoutChange(() => updateEditorHeight(editorInstance));
            // Monaco settles its first content measurement after layout, so measure on the next frame.
            mountFrameRef.current = requestAnimationFrame(() => {
                mountFrameRef.current = null;
                updateEditorHeight(editorInstance);
            });
        },
        [updateEditorHeight],
    );

    return (
        <div className={styles.taskSolutionContainer}>
            {solution && <h3 className={styles.label}>{solution.label}</h3>}
            <div className={styles.editor} style={{height: `${editorHeight}px`}}>
                <RecoverableMonaco
                    value={value}
                    label="Reference JavaScript code"
                    editorProps={{
                        height: '100%',
                        theme: themeName,
                        beforeMount: handleBeforeMount,
                        onMount: handleMount,
                        defaultLanguage: 'javascript',
                        options: {
                            automaticLayout: true,
                            autoIndent: 'keep',
                            detectIndentation: false,
                            insertSpaces: false,
                            tabSize: 4,
                            useTabStops: true,
                            wordWrap: 'on',
                            renderWhitespace: 'all',
                            fontFamily: 'Consolas, "Courier New", monospace',
                            fontSize: 14,
                            lineHeight: 18,
                            minimap: {enabled: false},
                            readOnly: true,
                            domReadOnly: true,
                            occurrencesHighlight: 'off',
                            scrollBeyondLastLine: false,
                            scrollbar: {
                                vertical: 'visible',
                                horizontal: 'hidden',
                                useShadows: false,
                                verticalScrollbarSize: 10,
                                verticalSliderSize: 8,
                                verticalHasArrows: true,
                                arrowSize: 10,
                            },
                        },
                    }}
                />
            </div>
            {solution && <dl className={styles.complexity}><dt>Time complexity</dt><dd>{solution.timeComplexity}</dd><dt>Space complexity</dt><dd>{solution.spaceComplexity}</dd><dt>Rationale</dt><dd>{solution.rationale}</dd></dl>}
        </div>
    );
}
