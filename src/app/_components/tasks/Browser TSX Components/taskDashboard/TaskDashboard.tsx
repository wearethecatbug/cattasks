'use client';
import styles from './TaskDashboard.module.css';
import {KhorneDashboardHeader} from '@/app/_components/tasks/Browser TSX Components/header/KhorneHeader';
import CapybaraHeader from '@/app/_components/tasks/Browser TSX Components/header/v146/CapybaraHeader';
import Main from '@/app/_components/tasks/Browser TSX Components/main/Main';
import Footer from '@/app/_components/tasks/Browser TSX Components/footer/Footer';
import {TaskProvider} from '../../context/TaskProvider';
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import AllTasks from '@/app/_components/tasks/Browser TSX Components/allTasks/AllTasks';
import {CatTasksThemeContext, catTasksThemes, getCatTasksTheme, isWarhammerTheme, type CatTasksTheme} from './CatTasksTheme';
import ThemeToggle from './ThemeToggle';
import AmbientCanvas from '../../feature/ambient/AmbientCanvas';
import type {V146Construction} from '@/app/_components/tasks/Browser TSX Components/header/v146/V146Header';
import {getWorkspaceHeaderEnvelope} from '@/app/_components/tasks/Browser TSX Components/header/v146/pure/workspace/header-placement.mjs';

const THEME_STORAGE_KEY = 'cattasks-theme';
const MOTION_STORAGE_KEY = 'cattasks-ambient-motion';
const HEADER_CONSTRUCTION_STORAGE_KEY = 'cattasks-header-construction';
const themePrepaintScript = `try{const theme=window.localStorage.getItem('cattasks-theme');const allowed=${JSON.stringify(catTasksThemes)};if(allowed.includes(theme))document.currentScript?.parentElement?.setAttribute('data-cattasks-theme',theme)}catch{}`;

function readStoredTheme(): CatTasksTheme {
    try {
        return getCatTasksTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
    } catch {
        return 'light';
    }
}

function readStoredHeaderConstruction(): V146Construction {
    try {
        const construction = window.localStorage.getItem(HEADER_CONSTRUCTION_STORAGE_KEY);
        return construction === 'gothic' || construction === 'armor' || construction === 'industrial'
            ? construction
            : 'industrial';
    } catch {
        return 'industrial';
    }
}

export default function TaskDashboard() {
    const [isAllTasksOpen, setIsAllTasksOpen] = useState(false);
    const [hasVisitedAllTasks, setHasVisitedAllTasks] = useState(false);
    const [focusModeEnabled, setFocusModeEnabled] = useState(false);
    const [theme, setTheme] = useState<CatTasksTheme>('light');
    const [headerConstruction, setHeaderConstruction] = useState<V146Construction>('industrial');
    const [motionEnabled, setMotionEnabled] = useState(true);
    const dashboardRef = useRef<HTMLDivElement>(null);
    const workspaceRef = useRef<HTMLDivElement>(null);
    const allTasksButtonRef = useRef<HTMLButtonElement>(null);
    const restoreAllTasksFocus = useRef(false);
    const [appearanceHost, setAppearanceHost] = useState<HTMLDivElement | null>(null);
    const [workspaceLayout, setWorkspaceLayout] = useState({width: 0, baseline: 0, slot: 0});
    const appearanceHostRef = useCallback((node: HTMLDivElement | null) => setAppearanceHost(node), []);
    const usesIntegratedAppearance = theme === 'tzeentch' && headerConstruction === 'industrial';
    // Opening the catalogue suspends Focus until the workspace is visible again.
    const isFocusActive = focusModeEnabled && !isAllTasksOpen;
    const showAllTasks = useCallback(() => {
        restoreAllTasksFocus.current = false;
        setHasVisitedAllTasks(true);
        setIsAllTasksOpen(true);
    }, []);
    const returnToTask = useCallback(() => {
        restoreAllTasksFocus.current = true;
        setIsAllTasksOpen(false);
    }, []);
    useLayoutEffect(() => {
        if (isAllTasksOpen) {
            if (focusModeEnabled && document.activeElement === document.body && window.matchMedia('(max-width: 639px)').matches) {
                // The Focus header unmounted. Give narrow catalogue visits a keyboard landing point before row restoration.
                workspaceRef.current?.querySelector<HTMLButtonElement>('header[data-cattasks-header] button[aria-label="Back to task"]')?.focus();
            }
            return;
        }
        if (!restoreAllTasksFocus.current) return;
        restoreAllTasksFocus.current = false;
        // After closing, the ref points to the restored mode's All tasks button.
        allTasksButtonRef.current?.focus();
    }, [focusModeEnabled, isAllTasksOpen]);
    useEffect(() => {
        setTheme(readStoredTheme());
        setHeaderConstruction(readStoredHeaderConstruction());
        try { setMotionEnabled(window.localStorage.getItem(MOTION_STORAGE_KEY) !== 'false'); } catch {
            // Storage is optional: keep the accessible in-memory default enabled.
        }
    }, []);
    const selectHeaderConstruction = useCallback((construction: V146Construction) => {
        setHeaderConstruction(construction);
        try { window.localStorage.setItem(HEADER_CONSTRUCTION_STORAGE_KEY, construction); } catch {
            // The selected session construction remains live when storage is unavailable.
        }
    }, []);
    const selectMotion = useCallback((enabled: boolean) => {
        setMotionEnabled(enabled);
        try { window.localStorage.setItem(MOTION_STORAGE_KEY, String(enabled)); } catch {
            // The selected session preference remains live even when storage is unavailable.
        }
    }, []);
    const selectTheme = useCallback((nextTheme: CatTasksTheme) => {
        setTheme(nextTheme);
        try {
            window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
        } catch {
            // Storage is optional: a visible local selection still works for this session.
        }
    }, []);
    const themeValue = useMemo(() => ({theme, setTheme: selectTheme, motionEnabled}), [theme, selectTheme, motionEnabled]);

    useLayoutEffect(() => {
        const workspace = workspaceRef.current;
        if (!workspace) return;

        const update = () => {
            const width = Math.floor(workspace.getBoundingClientRect().width);
            const envelope = getWorkspaceHeaderEnvelope(width);
            const baseline = envelope.baseline;
            const slot = envelope.height + 3;
            workspace.style.setProperty('--workspace-header-slot', `${slot}px`);
            setWorkspaceLayout(current => current.width === width && current.baseline === baseline && current.slot === slot ? current : {width, baseline, slot});
        };
        const observer = new ResizeObserver(update);
        observer.observe(workspace);
        update();
        return () => observer.disconnect();
    }, [theme]);


    return (
        <TaskProvider>
            <CatTasksThemeContext.Provider value={themeValue}>
            <div ref={dashboardRef} className={`${styles.taskDashboardRoot} ${usesIntegratedAppearance ? styles.tzeentchIndustrial : ''}`} data-cattasks-theme={theme} data-cattasks-page={isAllTasksOpen ? 'all-tasks' : 'task'} suppressHydrationWarning>
                <script dangerouslySetInnerHTML={{__html: themePrepaintScript}}/>
                <div className={styles.khorneScene} data-khorne-scene="task" aria-hidden="true"/>
                <div className={styles.khorneScene} data-khorne-scene="all-tasks" aria-hidden="true"/>
                <div className={styles.nurgleScene} data-nurgle-scene={isAllTasksOpen ? 'all-tasks' : 'task'} aria-hidden="true"/>
                <div className={styles.slaaneshScene} data-slaanesh-scene={isAllTasksOpen ? 'all-tasks' : 'task'} aria-hidden="true"/>
                <div className={styles.tzeentchScene} data-tzeentch-scene={isAllTasksOpen ? 'all-tasks' : 'task'} aria-hidden="true"/>
                <div className={styles.decorationLayer} aria-hidden="true">
                    <span className={styles.ambientLight}/>
                    <span className={styles.windowLight}>
                        <span/><span/><span/><span/><span/><span/>
                    </span>
                </div>
                <div className={styles.viewportDecoration} aria-hidden="true">
                    <span className={styles.foliageTopRight}/>
                    <span className={styles.foliageBottomLeft}/>
                    <span className={styles.foliageBottomRight}/>
                </div>
                <div
                    ref={workspaceRef}
                    className={styles.workspaceFrame}
                    data-cattasks-workspace={workspaceLayout.width || undefined}
                    data-header-baseline={workspaceLayout.baseline}
                >
                    {!isFocusActive && (isWarhammerTheme(theme) ? (
                        <KhorneDashboardHeader
                            className={styles.headerContainer}
                            theme={theme}
                            construction={headerConstruction}
                            workspaceWidth={workspaceLayout.width || 320}
                            isAllTasksOpen={isAllTasksOpen}
                            onAllTasks={showAllTasks}
                            onBack={returnToTask}
                            allTasksButtonRef={allTasksButtonRef}
                            appearanceHostRef={usesIntegratedAppearance ? appearanceHostRef : undefined}
                        />
                    ) : (
                        <CapybaraHeader
                            className={styles.headerContainer}
                            isAllTasksOpen={isAllTasksOpen}
                            onAllTasks={showAllTasks}
                            onBack={returnToTask}
                            allTasksButtonRef={allTasksButtonRef}
                            workspaceWidth={workspaceLayout.width || 320}
                        />
                    ))}
                    {!isFocusActive && <ThemeToggle construction={headerConstruction} onConstructionChange={selectHeaderConstruction} motionEnabled={motionEnabled} onMotionEnabledChange={selectMotion} host={usesIntegratedAppearance ? appearanceHost : null}/>}
                    {/* Keep Monaco mounted while browsing so opening the catalogue cannot abort its worker. */}
                    <Main
                        className={`${styles.mainContainer} ${isAllTasksOpen ? styles.hiddenMain : ''}`}
                        isFocusActive={isFocusActive}
                        isAllTasksOpen={isAllTasksOpen}
                        onFocusModeChange={setFocusModeEnabled}
                        onAllTasks={showAllTasks}
                        allTasksButtonRef={allTasksButtonRef}
                    />
                    {hasVisitedAllTasks && <div className={styles.catalogueView} hidden={!isAllTasksOpen}><AllTasks onBack={returnToTask} isOpen={isAllTasksOpen}/></div>}
                </div>
                {!isFocusActive && <AmbientCanvas theme={theme} motionEnabled={motionEnabled}/>}
                <Footer className={styles.footerContainer}></Footer>
            </div>
            </CatTasksThemeContext.Provider>
        </TaskProvider>
    );
}
