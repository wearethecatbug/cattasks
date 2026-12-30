'use client';

import {useRef, type MouseEvent} from 'react';
import styles from './Main.module.css';
import MainTaskContentPanel, {type ContinueSelectionFocus} from "./MainTaskContentPanel";
import MainCodeEditor from "./MainCodeEditor";
import {isWarhammerTheme, useCatTasksTheme} from '../taskDashboard/CatTasksTheme';
import {SavedSolutionProvider} from './MainTaskSavedSolution';
import {useTaskContext} from '../../context/TaskProvider';

interface MainProps {
    readonly className?: string;
}

export default function Main({className}: MainProps) {
    const {theme} = useCatTasksTheme();
    const {continueTask, pointerSessionOnly, selectTask} = useTaskContext();
    const continueSelectionFocus = useRef<ContinueSelectionFocus | null>(null);

    function openContinueTask(event: MouseEvent<HTMLButtonElement>) {
        if (!continueTask) return;
        const button = event.currentTarget;
        const taskId = continueTask.id;
        const activationFocus = document.activeElement;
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
            className={`${styles.mainContainer} ${className ?? ''}`}
            data-cattasks-workspace-content=""
            data-khorne-workspace={isWarhammerTheme(theme) ? '' : undefined}
        >
            {(continueTask || pointerSessionOnly) && <div className={styles.learningEntry}>
                {continueTask && <button
                    type="button"
                    onClick={openContinueTask}
                >Continue: {continueTask.title}</button>}
                {pointerSessionOnly && <p role="status">Last task kept in this tab.</p>}
            </div>}
            <SavedSolutionProvider>
                <MainTaskContentPanel className={styles.taskContentPanelContainer} continueSelectionFocus={continueSelectionFocus}/>
                <MainCodeEditor className={styles.codeEditor}/>
            </SavedSolutionProvider>
        </div>
    )
}
