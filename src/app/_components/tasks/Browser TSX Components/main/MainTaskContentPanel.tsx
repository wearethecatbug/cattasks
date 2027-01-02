'use client';
import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {ContentTab} from '@/app/_components/tasks/context/taskWorkspaceState';
import styles from './MainTaskContentPanel.module.css';
import {useTaskContext} from '../../context/TaskProvider';
import MainBtnShowSolution from './MainBtnShowSolution';
import MainBtnShowDescription from './MainBtnShowDescription';
import MainTaskSolutionEditor from '@/app/_components/tasks/Browser TSX Components/main/MainTaskSolutionEditor';
import MainBtnInfo from '@/app/_components/tasks/Browser TSX Components/main/MainBtnInfo';
import {combineClassNames} from '@/app/_components/tasks/shared/utils/combineClassNames';
import CollapsedTaskSpine from './CollapsedTaskSpine';
import MainTaskSavedSolution from './MainTaskSavedSolution';
import {isWarhammerTheme, useCatTasksTheme} from '../taskDashboard/CatTasksTheme';
import {declaredBuiltInExamples, type DeclaredBuiltInExample} from '../../catalog/declaredBuiltInExamples';

export type ContinueSelectionFocus = {
    readonly taskId: string;
    readonly origin: HTMLButtonElement;
    readonly isCurrent: () => boolean;
    readonly mayMoveFocus: boolean;
};

type Props = React.HTMLAttributes<HTMLDivElement> & {
    readonly continueSelectionFocus: React.RefObject<ContinueSelectionFocus | null>;
    readonly isFocusActive: boolean;
    readonly allTasksButtonRef: React.RefObject<HTMLButtonElement | null>;
    readonly focusToggle: React.ReactNode;
};

type RevealedHints = {taskId: string | undefined; count: number};
type HiddenHints = {taskId: string | undefined; indexes: readonly number[]};
type PreviousContentTab = Exclude<ContentTab, 'solution'>;

function getDeclaredBuiltInExamples(
    taskId: string,
    entryPoint: string,
    description: string,
): Readonly<{examples: readonly DeclaredBuiltInExample[]; fragment: string}> | undefined {
    if (!Object.prototype.hasOwnProperty.call(declaredBuiltInExamples, taskId)) return undefined;

    const examples = declaredBuiltInExamples[taskId];
    const declaredFragment = `Examples: ${examples.map(example => `${example.input} returns ${example.output}`).join('; ')}.`;
    const matchesTaskDefinition = examples.every(example => example.input.startsWith(`${entryPoint}(`))
        && description.endsWith(declaredFragment);

    return matchesTaskDefinition ? {examples, fragment: declaredFragment} : undefined;
}

function getStarterSignature(starterCode: string | undefined): string | undefined {
    const firstLine = starterCode?.split(/\r?\n/, 1)[0]?.trim();
    return firstLine?.match(/^function\s+[A-Za-z_$][A-Za-z0-9_$]*\([^\n]*\)\s*\{$/)
        ? firstLine.slice(0, -1).trimEnd()
        : undefined;
}

export default function MainTaskContentPanel({className, continueSelectionFocus, isFocusActive, allTasksButtonRef, focusToggle, ...rest}: Props) {
    const [isMinimized, setIsMinimized] = useState(false);
    const [revealedHints, setRevealedHints] = useState<RevealedHints>({taskId: undefined, count: 0});
    const [hiddenHints, setHiddenHints] = useState<HiddenHints>({taskId: undefined, indexes: []});
    const [previousContentTab, setPreviousContentTab] = useState<PreviousContentTab>('description');
    const {theme} = useCatTasksTheme();

    const {
        selectedTask,
        selectedFromFocusNavigation,
        catalogueRows,
        customTasks,
        activeContentTab,
        selectContentTab,
    } = useTaskContext();

    const isTaskSelected = Boolean(selectedTask);
    const useKhorneTabs = isWarhammerTheme(theme);
    // The reference solution is opened by the existing Reveal solution action, not by a
    // separate tab. Keep that action/state intact while exposing its containing
    // Task tab as the active tab to assistive technology.
    const khorneSelectedTab = activeContentTab === 'solution' ? 'description' : activeContentTab;

    const descriptionText = selectedTask?.description ?? 'No task selected.';
    const solutions = selectedTask?.solutions ?? [];
    const hints = selectedTask?.hints ?? [];
    const visibleHintCount = revealedHints.taskId === selectedTask?.id
        ? Math.min(revealedHints.count, hints.length)
        : 0;
    const hasRevealedAllHints = hints.length > 0 && visibleHintCount === hints.length;
    const isHintHidden = (index: number) => hiddenHints.taskId === selectedTask?.id && hiddenHints.indexes.includes(index);
    const catalogueRow = selectedTask
        ? catalogueRows.find(row => row.id === selectedTask.id)
        : undefined;
    const firstTest = selectedTask?.tests[0];
    const firstTestExample: DeclaredBuiltInExample | null = firstTest && selectedTask
        ? {input: `${selectedTask.entryPoint}(${firstTest.args.map(value => JSON.stringify(value)).join(', ')})`, output: JSON.stringify(firstTest.expected)}
        : null;
    const isCurrentCustomTask = Boolean(selectedTask && customTasks.some(task => task.id === selectedTask.id));
    const declaredBuiltInExamplesForTask = selectedTask && !isCurrentCustomTask
        ? getDeclaredBuiltInExamples(selectedTask.id, selectedTask.entryPoint, selectedTask.description)
        : undefined;
    // Only remove the exact, declared catalogue fragment which is rendered as
    // structured examples below. Slice preserves every other UTF-16 code unit.
    const visibleDescriptionText = declaredBuiltInExamplesForTask
        ? descriptionText.slice(0, -declaredBuiltInExamplesForTask.fragment.length)
        : descriptionText;
    const displayExamples: readonly DeclaredBuiltInExample[] = declaredBuiltInExamplesForTask?.examples
        ?? (firstTestExample ? [firstTestExample] : []);
    const starterSignature = getStarterSignature(selectedTask?.starterCode);

    const minimizeButtonRef = useRef<HTMLButtonElement | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);
    const pendingFocus = useRef<'toggle' | 'editor' | 'reader-control' | null>(null);
    const restoreReaderControlOnExpand = useRef(false);

    const taskDescriptionPreElementRef =
        useRef<HTMLPreElement | null>(null);

    function sanitizeSolutionText(input: string): string {
        return input.replace(/[\u00A0\u2007\u202F]/g, ' ').replace(/\r\n?/g, '\n');
    }

    useLayoutEffect(() => {
        const continueFocus = continueSelectionFocus.current;
        continueSelectionFocus.current = null;
        const panel = panelRef.current;
        if (!selectedTask?.id || selectedFromFocusNavigation || !panel || panel.closest('[hidden], [inert]')) return;

        const fromContinue = continueFocus?.taskId === selectedTask.id ? continueFocus : null;
        const activeElement = document.activeElement;
        if (!activeElement) return;
        if (fromContinue && (!fromContinue.mayMoveFocus || !fromContinue.isCurrent() ||
            (activeElement !== document.body && activeElement !== fromContinue.origin))) return;

        // The reader can take focus from the ordinary navigation controls or from an unfocused page.
        if (!fromContinue && activeElement !== document.body && activeElement !== allTasksButtonRef.current) {
            const dashboard = panel.closest('[data-cattasks-page="task"]');
            const headerArrow = '[data-cattasks-header] button:is([aria-label="Select previous task"], [aria-label="Select next task"])';
            if (!dashboard?.contains(activeElement) || !activeElement.matches(headerArrow)) return;
        }

        const frame = requestAnimationFrame(() => {
            document.removeEventListener('focusin', cancelHandoff);
            if (!document.hasFocus() || document.activeElement !== activeElement ||
                (fromContinue && !fromContinue.isCurrent())) return;

            const description = taskDescriptionPreElementRef.current;
            if (description && !description.closest('[hidden], [inert]') && description.getClientRects().length) {
                description.focus();
            } else if (fromContinue) {
                const toggle = minimizeButtonRef.current;
                if (toggle?.getAttribute('aria-expanded') === 'false' && toggle.getClientRects().length) {
                    toggle.focus({preventScroll: true});
                }
            }
        });

        function cancelHandoff() {
            cancelAnimationFrame(frame);
            document.removeEventListener('focusin', cancelHandoff);
        }

        document.addEventListener('focusin', cancelHandoff);
        return cancelHandoff;
    }, [continueSelectionFocus, allTasksButtonRef, selectedTask?.id, selectedFromFocusNavigation]);

    useEffect(() => {
        setRevealedHints({taskId: selectedTask?.id, count: 0});
        setHiddenHints({taskId: selectedTask?.id, indexes: []});
        setPreviousContentTab('description');
    }, [selectedTask?.id]);

    useLayoutEffect(() => {
        const focusTarget = pendingFocus.current;
        if (!focusTarget) return;

        if (focusTarget === 'editor') {
            const workspace = panelRef.current?.closest('[data-cattasks-workspace]');
            const focusReadyEditor = () => {
                const editor = workspace?.querySelector<HTMLElement>('[aria-label="User JavaScript code"]');
                if (!editor || editor.offsetWidth === 0) return false;

                editor.focus({preventScroll: true});
                return document.activeElement === editor;
            };
            if (focusReadyEditor()) {
                pendingFocus.current = null;
                return;
            }

            const fallback = minimizeButtonRef.current;
            if (!workspace || !fallback) {
                pendingFocus.current = null;
                return;
            }

            fallback.focus({preventScroll: true});
            if (document.activeElement !== fallback) {
                pendingFocus.current = null;
                return;
            }

            let observer: MutationObserver | null = null;
            const cleanup = () => {
                observer?.disconnect();
                fallback.removeEventListener('blur', cleanup);
            };
            observer = new MutationObserver(() => {
                if (document.activeElement !== fallback) {
                    cleanup();
                    return;
                }

                if (!focusReadyEditor()) return;
                cleanup();
            });

            fallback.addEventListener('blur', cleanup, {once: true});
            observer.observe(workspace, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['aria-hidden', 'class', 'hidden', 'style'],
            });
            pendingFocus.current = null;
            return cleanup;
        }

        pendingFocus.current = null;

        if (focusTarget === 'reader-control') {
            const selectedReaderControl = panelRef.current?.querySelector<HTMLButtonElement>(`[data-content-tab="${khorneSelectedTab}"]`)
                ?? panelRef.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]:not(:disabled)');
            if (selectedReaderControl) {
                selectedReaderControl.focus();
                return;
            }
        }

        minimizeButtonRef.current?.focus();
    }, [activeContentTab, isMinimized, khorneSelectedTab, selectedTask?.id]);

    const handleToggleMinimize = () => {
        if (isMinimized && restoreReaderControlOnExpand.current) {
            pendingFocus.current = 'reader-control';
            restoreReaderControlOnExpand.current = false;
        } else {
            pendingFocus.current = 'toggle';
        }
        setIsMinimized(prev => !prev);
    };

    const handleStartCoding = () => {
        const taskId = selectedTask?.id;
        if (!taskId) return;

        restoreReaderControlOnExpand.current = true;
        pendingFocus.current = 'editor';
        setIsMinimized(true);
    };

    const handleShowDescription = () => {
        selectContentTab('description');
    };
    const handleShowSolution = () => {
        if (!isTaskSelected) return;
        if (activeContentTab === 'solution') {
            selectContentTab(previousContentTab);
            return;
        }
        if (activeContentTab === 'description' || activeContentTab === 'hint' || activeContentTab === 'mySolution') {
            setPreviousContentTab(activeContentTab);
        }
        selectContentTab('solution');
    };
    const handleShowInfo = () => {
        selectContentTab('hint');
    };
    const handleShowMySolution = () => {
        if (!isTaskSelected) return;
        selectContentTab('mySolution');
    };
    const handleRevealNextHint = () => {
        if (hasRevealedAllHints) return;
        setRevealedHints(current => current.taskId === selectedTask?.id
            ? {...current, count: Math.min(current.count + 1, hints.length)}
            : {taskId: selectedTask?.id, count: Math.min(1, hints.length)});
    };
    const handleToggleHint = (index: number) => {
        if (!selectedTask?.id) return;
        setHiddenHints(current => {
            const indexes = current.taskId === selectedTask.id ? current.indexes : [];
            return indexes.includes(index)
                ? {taskId: selectedTask.id, indexes: indexes.filter(item => item !== index)}
                : {taskId: selectedTask.id, indexes: [...indexes, index]};
        });
    };

    const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const tabs = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)') ?? []);
        const currentIndex = tabs.indexOf(event.currentTarget);
        if (currentIndex < 0) return;
        event.preventDefault();
        const nextIndex = event.key === 'Home'
            ? 0
            : event.key === 'End'
                ? tabs.length - 1
                : (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        tabs[nextIndex]?.focus();
        const nextTab = tabs[nextIndex]?.dataset.contentTab;
        if (nextTab === 'description' || nextTab === 'hint' || nextTab === 'mySolution') selectContentTab(nextTab);
    };

    return (
        <div
            ref={panelRef}
            className={combineClassNames(styles.root, isMinimized && styles.min, className)}
            data-task-collapsed={isMinimized && !isFocusActive || undefined}
            hidden={isFocusActive}
            {...rest}
        >
            <div className={styles.taskDetailsContainer}>
                {isMinimized && <div className={styles.collapsedActions}>
                    <CollapsedTaskSpine
                        ref={minimizeButtonRef}
                        controlsId="taskPanelContent"
                        onExpand={handleToggleMinimize}
                        className={styles.collapsedTaskSpine}
                        assetBasePath={theme === 'slaanesh' || theme === 'tzeentch' ? '/cattasks/themes/shared/recessed-task-toggle' : undefined}
                        desktopImageName={theme === 'slaanesh' ? 'recessed-violet.png' : theme === 'tzeentch' ? 'recessed-blue.png' : undefined}
                        mobileImageName={theme === 'slaanesh' ? 'recessed-mobile-violet.png' : theme === 'tzeentch' ? 'recessed-mobile-blue.png' : undefined}
                    />
                    {focusToggle}
                </div>}

                {!isMinimized && (
                    <div className={combineClassNames(styles.mainButtonsRow, styles.btnContainer, useKhorneTabs && styles.khorneTabBar)}
                         role={useKhorneTabs ? undefined : 'group'}
                         aria-label={useKhorneTabs ? undefined : 'Task panel controls'}>
                        {useKhorneTabs ? (
                            <div className={styles.khorneTabs} role="tablist" aria-label="Task panel">
                                <button id="task-tab-description" role="tab" type="button" data-content-tab="description" tabIndex={khorneSelectedTab === 'description' ? 0 : -1} aria-selected={khorneSelectedTab === 'description'} aria-controls="taskPanelContent" className={styles.khorneTab} onClick={handleShowDescription} onKeyDown={handleTabKeyDown}>Task</button>
                                <button id="task-tab-hint" role="tab" type="button" data-content-tab="hint" tabIndex={khorneSelectedTab === 'hint' ? 0 : -1} aria-label={`Hints (${hints.length})`} aria-selected={khorneSelectedTab === 'hint'} aria-controls="taskPanelContent" className={styles.khorneTab} disabled={!isTaskSelected} onClick={handleShowInfo} onKeyDown={handleTabKeyDown}>Hints <span className={styles.hintCountPunctuation} aria-hidden="true">(</span><span className={styles.hintCount} aria-hidden="true">{hints.length}</span><span className={styles.hintCountPunctuation} aria-hidden="true">)</span></button>
                                <button id="task-tab-my-solution" role="tab" type="button" data-content-tab="mySolution" tabIndex={khorneSelectedTab === 'mySolution' ? 0 : -1} aria-selected={khorneSelectedTab === 'mySolution'} aria-controls="taskPanelContent" className={styles.khorneTab} disabled={!isTaskSelected} onClick={handleShowMySolution} onKeyDown={handleTabKeyDown}>My solution</button>
                            </div>
                        ) : <>
                        <MainBtnShowDescription
                            isActive={activeContentTab === 'description'}
                            onClick={handleShowDescription}
                            className={styles.mainBtnTask}
                        />
                        <MainBtnInfo
                            isActive={activeContentTab === 'hint'}
                            isDisabled={!isTaskSelected}
                            onClick={handleShowInfo}
                            ariaLabel="Task guidance"
                            hintCount={hints.length}
                            className={styles.mainBtnInfo}
                        />
                        <button
                            type="button"
                            className={styles.mainBtnMySolution}
                            onClick={handleShowMySolution}
                            disabled={!isTaskSelected}
                            aria-disabled={!isTaskSelected}
                            aria-pressed={activeContentTab === 'mySolution'}
                        >
                            <span>My solution</span>
                        </button>
                        </>}
                        <button
                            ref={minimizeButtonRef}
                            type="button"
                            onClick={handleToggleMinimize}
                            aria-expanded={true}
                            aria-controls="taskPanelContent"
                            className={styles.buttonMinimizeBase}
                            aria-label="Hide task"
                        >
                            <span>Hide task</span>
                            <span className={styles.collapseIcon} aria-hidden="true"/>
                            <svg
                                className={styles.panelCollapseIcon}
                                viewBox="0 0 16 16"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.25"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                                focusable="false"
                            >
                                <rect x="1.5" y="2.5" width="13" height="11" rx="1"/>
                                <path d="M10 3.5v9M7.5 5.5 5.25 8l2.25 2.5"/>
                            </svg>
                        </button>
                        <div className={styles.readerFocusControl}>{focusToggle}</div>
                    </div>
                )}

                {/* контент — остаётся в DOM, но убирается из потока в .min */}
                <div
                    id="taskPanelContent"
                    className={styles.contentContainerBase}
                    role={useKhorneTabs ? 'tabpanel' : undefined}
                    aria-labelledby={useKhorneTabs ? `task-tab-${khorneSelectedTab === 'mySolution' ? 'my-solution' : khorneSelectedTab}` : undefined}
                    tabIndex={useKhorneTabs ? 0 : undefined}
                    aria-hidden={isMinimized}
                    inert={isMinimized}
                >
                    <div id="referenceSolution" hidden={activeContentTab !== 'solution'} className={combineClassNames(styles.contentContainerFrame, styles.taskSolutionContainer)} role={useKhorneTabs ? 'region' : undefined} aria-label={useKhorneTabs ? 'Reference solution' : undefined}>
                        {activeContentTab === 'solution' && (
                            <div className={styles.editorHost}>
                                {solutions.length ? (
                                    solutions.map(solution => <MainTaskSolutionEditor key={solution.id} value={sanitizeSolutionText(solution.code)} solution={solution}/>)
                                ) : (
                                    <MainTaskSolutionEditor value={sanitizeSolutionText(selectedTask?.solution ?? '')}/>
                                )}
                            </div>
                        )}
                    </div>

                    {activeContentTab === 'description' && (
                        <div
                            className={combineClassNames(styles.contentContainerFrame, styles.taskDescriptionContainer)}>
                            <div className={styles.descriptionBody}>
                                <h2 className={styles.challengeHeading}>The challenge</h2>
                                {starterSignature ? <p className={styles.functionSignature}><span>Function signature</span><code>{starterSignature}</code></p> : null}
                                {selectedTask?.difficulty || catalogueRow ? (
                                    <dl className={styles.taskMetadata}>
                                        {selectedTask?.difficulty ? <div><dt>Difficulty</dt><dd>{selectedTask.difficulty}</dd></div> : null}
                                        {catalogueRow ? <div><dt>Topic</dt><dd>{catalogueRow.topic}</dd></div> : null}
                                    </dl>
                                ) : null}
                                <pre
                                    ref={taskDescriptionPreElementRef}
                                    tabIndex={-1}
                                    className={styles.taskDescriptionPre}
                                    aria-label={isTaskSelected ? 'Task description' : 'No task selected'}
                                >
                                    {visibleDescriptionText}
                                </pre>
                                {displayExamples.length ? (
                                    <section className={styles.example} aria-labelledby="taskExampleHeading">
                                        <h3 id="taskExampleHeading">Examples</h3>
                                        <div className={styles.exampleCards}>
                                            {displayExamples.map((example, index) => <dl key={`${example.input}-${index}`} className={styles.exampleCard} aria-label={`Example ${index + 1}`}>
                                                <div className={styles.exampleNumber}><dt>Example</dt><dd>{index + 1}</dd></div>
                                                <div><dt>Input</dt><dd><code>{example.input}</code></dd></div>
                                                <div><dt>Output</dt><dd><code>{example.output}</code></dd></div>
                                            </dl>)}
                                        </div>
                                    </section>
                                ) : null}
                            </div>
                        </div>
                    )}

                    {activeContentTab === 'hint' && (
                        <div className={combineClassNames(styles.contentContainerFrame, styles.taskInfoContainer)}>
                            <div key={selectedTask?.id} className={styles.hintPanel}>
                                <div className={styles.hintHeading}>
                                    <h2>Hints for this task</h2>
                                    <span className={styles.hintProgress} role="status" aria-live="polite" aria-label="Hint progress">
                                        {hints.length ? `${visibleHintCount}/${hints.length} hints revealed` : 'No hint available for this task.'}
                                    </span>
                                </div>
                                {hints.length ? (
                                    <>
                                        <div className={styles.hintList}>
                                            {hints.slice(0, visibleHintCount).map((hint, index) => {
                                                const hidden = isHintHidden(index);
                                                const hintId = `taskHint-${index + 1}`;
                                                return <article key={index} className={styles.hint}>
                                                    <div className={styles.hintLabelRow}>
                                                        <h3 className={styles.hintLabel}>Hint {index + 1}</h3>
                                                        <button type="button" className={styles.hintToggle} onClick={() => handleToggleHint(index)} aria-expanded={!hidden} aria-controls={hintId}>
                                                            {hidden ? `Show hint ${index + 1}` : `Hide hint ${index + 1}`}
                                                        </button>
                                                    </div>
                                                    <p id={hintId} hidden={hidden}>{hint}</p>
                                                </article>;
                                            })}
                                        </div>
                                        <button
                                            type="button"
                                            className={styles.hintReveal}
                                            onClick={handleRevealNextHint}
                                            aria-disabled={hasRevealedAllHints}
                                        >
                                            {hasRevealedAllHints ? 'All hints revealed' : 'Reveal next hint'}
                                        </button>
                                    </>
                                ) : null}
                            </div>
                        </div>
                    )}

                    {activeContentTab === 'mySolution' && selectedTask && <MainTaskSavedSolution/>}
                </div>
                {!isMinimized && isTaskSelected && (
                    <button type="button" className={styles.startCoding} onClick={handleStartCoding}>
                        Start coding
                    </button>
                )}
                {!isMinimized && (
                    <div className={styles.solutionDisclosure}>
                        {activeContentTab === 'solution'
                            ? <p className={combineClassNames(styles.solutionDisclosureHint, styles.solutionDisclosureHintOpen)}>Reference solution is open. Press again to hide solution.</p>
                            : <p className={styles.solutionDisclosureHint}>Compare your approach with the reference when you&apos;re ready.</p>}
                        <MainBtnShowSolution
                            isActive={activeContentTab === 'solution'}
                            isDisabled={!isTaskSelected}
                            onClick={handleShowSolution}
                            className={styles.mainBtnSolution}
                            controlsId="referenceSolution"
                        />
                    </div>
                )}
            </div>
        </div>
    );
}
