'use client';

import {useLayoutEffect, useRef, useState, type MouseEvent, type RefObject} from 'react';
import styles from './Main.module.css';
import MainTaskContentPanel, {type ContinueSelectionFocus} from "./MainTaskContentPanel";
import MainCodeEditor from "./MainCodeEditor";
import {isWarhammerTheme, useCatTasksTheme} from '../taskDashboard/CatTasksTheme';
import {SavedSolutionProvider} from './MainTaskSavedSolution';
import {useTaskContext, useTaskNavigation, type TaskNavigationDirection} from '../../context/TaskProvider';

interface MainProps {
    readonly className?: string;
    readonly isFocusActive: boolean;
    readonly isAllTasksOpen: boolean;
    readonly onFocusModeChange: (enabled: boolean) => void;
    readonly onAllTasks: () => void;
    readonly allTasksButtonRef: RefObject<HTMLButtonElement | null>;
}

type FocusNavigation = {
    readonly direction: TaskNavigationDirection;
    readonly fromTaskId: string | undefined;
    readonly origin: HTMLButtonElement;
};

type FocusContinueSelection = {
    readonly taskId: string;
    readonly origin: HTMLButtonElement;
    readonly isCurrent?: () => boolean;
};

function focusVisibleControl(target: HTMLElement | null | undefined): boolean {
    if (!target?.getClientRects().length || target.closest('[hidden], [inert]')) return false;
    target.focus();
    return document.activeElement === target;
}

export default function Main({className, isFocusActive, isAllTasksOpen, onFocusModeChange, onAllTasks, allTasksButtonRef}: MainProps) {
    const {theme} = useCatTasksTheme();
    const {continueTask, pointerSessionOnly, selectTask} = useTaskContext();
    const {selectedTask, tasks, catalogError, previousTaskDisabled, nextTaskDisabled, selectFocusAdjacentTask} = useTaskNavigation();
    const selectedTaskId = selectedTask?.id;
    const [focusNavigation, setFocusNavigation] = useState<FocusNavigation | null>(null);
    const continueSelectionFocus = useRef<ContinueSelectionFocus | null>(null);
    const focusContinueSelection = useRef<FocusContinueSelection | null>(null);
    const mainRef = useRef<HTMLDivElement>(null);
    const focusButtonRef = useRef<HTMLButtonElement>(null);
    const exitFocusButtonRef = useRef<HTMLButtonElement>(null);
    const focusHeadingRef = useRef<HTMLHeadingElement>(null);
    const focusOrigin = useRef<HTMLButtonElement | null>(null);
    const pendingFocusTransfer = useRef<HTMLButtonElement | null>(null);
    const holdPreviousFocus = focusNavigation?.direction === 'previous';
    const holdNextFocus = focusNavigation?.direction === 'next';
    const focusedArrowDisabled = holdPreviousFocus ? previousTaskDisabled : nextTaskDisabled;

    function toggleFocus(event: MouseEvent<HTMLButtonElement>) {
        const button = event.currentTarget;
        if (!isFocusActive) focusOrigin.current = button;
        const active = document.activeElement;
        pendingFocusTransfer.current = active === button || active === document.body ? button : null;
        onFocusModeChange(!isFocusActive);
    }

    useLayoutEffect(() => {
        const origin = pendingFocusTransfer.current;
        pendingFocusTransfer.current = null;
        if (!origin || isAllTasksOpen) return;
        // Hand off focus only if it stayed on the trigger or fell back to the page.
        if (document.activeElement !== origin && document.activeElement !== document.body) return;

        if (isFocusActive) {
            focusVisibleControl(exitFocusButtonRef.current);
            return;
        }

        if (!focusVisibleControl(focusOrigin.current) && !focusVisibleControl(focusButtonRef.current)) {
            focusVisibleControl(mainRef.current?.querySelector<HTMLElement>('#taskSolutionHeading'));
        }
        focusOrigin.current = null;
    }, [isFocusActive, isAllTasksOpen]);

    useLayoutEffect(() => {
        function releaseSelectionFocus() {
            focusContinueSelection.current = null;
            setFocusNavigation(null);
        }

        if (!isFocusActive) {
            releaseSelectionFocus();
            return;
        }

        window.addEventListener('blur', releaseSelectionFocus);
        return () => window.removeEventListener('blur', releaseSelectionFocus);
    }, [isFocusActive]);

    useLayoutEffect(() => {
        if (!isFocusActive || !focusNavigation || selectedTaskId === focusNavigation.fromTaskId) return;
        if (selectedTaskId && focusedArrowDisabled && document.hasFocus() && document.activeElement === focusNavigation.origin) {
            focusVisibleControl(focusHeadingRef.current);
        }
        setFocusNavigation(null);
    }, [isFocusActive, focusNavigation, focusedArrowDisabled, selectedTaskId]);

    useLayoutEffect(() => {
        const continuation = focusContinueSelection.current;
        if (!isFocusActive || !continuation?.isCurrent) return;
        focusContinueSelection.current = null;
        if (continuation.taskId === selectedTaskId && continuation.isCurrent() && document.hasFocus() &&
            document.activeElement === document.body && !continuation.origin.isConnected) {
            focusVisibleControl(focusHeadingRef.current);
        }
    }, [isFocusActive, selectedTaskId]);

    function handleFocusAdjacentTask(event: MouseEvent<HTMLButtonElement>, direction: TaskNavigationDirection) {
        const disabled = direction === 'previous' ? previousTaskDisabled : nextTaskDisabled;
        if (disabled) return;

        const control = event.currentTarget;
        focusContinueSelection.current = null;
        // Pending navigation can disable the arrow before the new task is rendered.
        // Keep keyboard focus until selection commits and guard unavailable activations.
        if (document.activeElement === control) {
            setFocusNavigation({direction, fromTaskId: selectedTaskId, origin: control});
        }
        selectFocusAdjacentTask(direction);
    }

    function openContinueTask(event: MouseEvent<HTMLButtonElement>) {
        if (!continueTask) return;
        const button = event.currentTarget;
        const taskId = continueTask.id;
        const activationFocus = document.activeElement;

        if (isFocusActive) {
            setFocusNavigation(null);
            const continuation = activationFocus === button ? {taskId, origin: button} : null;
            focusContinueSelection.current = continuation;
            selectTask(taskId, isCurrent => {
                // The reader can become visible again while this selection is still pending.
                continueSelectionFocus.current = {taskId, isCurrent, origin: button, mayMoveFocus: false};
                if (continuation && focusContinueSelection.current === continuation && document.activeElement === button) {
                    focusContinueSelection.current = {...continuation, isCurrent};
                }
            });
            return;
        }

        selectTask(taskId, isCurrent => {
            // Capture ownership before committing the selection removes Continue from the DOM.
            const activeElement = document.activeElement;
            const mayMoveFocus = activeElement === button ||
                (activationFocus === document.body && activeElement === document.body);
            continueSelectionFocus.current = {taskId, isCurrent, origin: button, mayMoveFocus};
        });
    }

    return (
        <div
            ref={mainRef}
            className={`${styles.mainContainer} ${className ?? ''}`}
            data-cattasks-workspace-content=""
            data-khorne-workspace={isWarhammerTheme(theme) ? '' : undefined}
            data-focus-active={isFocusActive || undefined}
            inert={isAllTasksOpen}
        >
            {isFocusActive && <header className={styles.focusHeader}>
                <h1 className={styles.focusTitle} ref={focusHeadingRef} tabIndex={-1}>{selectedTask?.title ?? (catalogError ? 'Tasks unavailable.' : tasks.length ? 'No task selected.' : 'Loading tasks…')}</h1>
                <nav className={styles.focusNavigation} aria-label="Task navigation">
                    <button type="button" className={styles.focusButton} aria-label="Select previous task"
                            disabled={previousTaskDisabled && !holdPreviousFocus} aria-disabled={holdPreviousFocus ? previousTaskDisabled : undefined}
                            onClick={event => handleFocusAdjacentTask(event, 'previous')} onBlur={() => setFocusNavigation(null)}>←</button>
                    <button type="button" className={styles.focusButton} aria-label="Select next task"
                            disabled={nextTaskDisabled && !holdNextFocus} aria-disabled={holdNextFocus ? nextTaskDisabled : undefined}
                            onClick={event => handleFocusAdjacentTask(event, 'next')} onBlur={() => setFocusNavigation(null)}>→</button>
                    <button type="button" className={styles.focusButton} ref={allTasksButtonRef} onClick={onAllTasks}>All tasks</button>
                    <button type="button" className={styles.focusButton} ref={exitFocusButtonRef} onClick={toggleFocus}>Exit focus</button>
                </nav>
            </header>}
            {(continueTask || pointerSessionOnly) && <div className={styles.learningEntry}>
                {continueTask && <button
                    type="button"
                    onClick={openContinueTask}
                    onBlur={event => {
                        if (!focusContinueSelection.current?.isCurrent || event.relatedTarget) focusContinueSelection.current = null;
                    }}
                >Continue: {continueTask.title}</button>}
                {pointerSessionOnly && <p role="status">Last task kept in this tab.</p>}
            </div>}
            <SavedSolutionProvider>
                <MainTaskContentPanel
                    className={styles.taskContentPanelContainer}
                    continueSelectionFocus={continueSelectionFocus}
                    isFocusActive={isFocusActive}
                    allTasksButtonRef={allTasksButtonRef}
                    focusToggle={<button type="button" className={styles.focusButton} ref={focusButtonRef} onClick={toggleFocus}>Focus</button>}
                />
                <MainCodeEditor className={styles.codeEditor}/>
            </SavedSolutionProvider>
        </div>
    )
}
