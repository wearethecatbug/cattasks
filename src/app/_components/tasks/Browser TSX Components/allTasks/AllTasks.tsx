'use client';

import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent} from 'react';
import {TASK_TOPICS, type TaskCatalogueRow, type TaskProgressStatus, type TaskTopic} from '../../catalog/taskCatalogueRows';
import type {TaskDifficulty} from '../../catalog/taskCatalog';
import {useCustomTaskManagement, useTaskCatalogue, useTaskNavigation} from '../../context/TaskProvider';
import {CustomTaskControls} from '../../customTasks/CustomTaskControls';
import {LearningDataControls} from '../../learningData/LearningDataControls';
import {REVIEW_QUEUE_STORAGE_KEY, readReviewQueue, reviewTaskKey, writeReviewMark, type ReviewMark, type ReviewQueueSnapshot, type ReviewTaskIdentity} from '../../practice/reviewQueue';
import styles from './AllTasks.module.css';
import {isWarhammerTheme, useCatTasksTheme} from '../taskDashboard/CatTasksTheme';
import {WarhammerCatalogHeader} from '../header/KhorneHeader';
import {CatalogueFieldArt, CatalogueHeadingArt, CatalogueMetalButton} from './controlsV3/AllTasksControlsV3';

type AllTasksProps = {
    readonly className?: string;
    readonly onBack: () => void;
    readonly isOpen?: boolean;
};

type TopicFilter = 'All topics' | TaskTopic;
type StatusFilter = 'All statuses' | TaskProgressStatus;
type PracticeReadback = {
    readonly snapshot: ReviewQueueSnapshot | null;
    readonly issue: string | null;
};

const topicFilters: readonly TopicFilter[] = ['All topics', ...TASK_TOPICS];
const statusFilters: readonly StatusFilter[] = ['All statuses', 'Not started', 'In progress', 'Completed'];
const difficultyFilters: readonly TaskDifficulty[] = ['Easy', 'Medium', 'Hard'];
const difficultyOrder = [...difficultyFilters, 'Unrated'] as const;
const pageSize = 8;
const practiceMarks = [{mark: 'favorites', label: 'Favorite'}, {mark: 'review', label: 'Review'}] as const;

function getCatalogueExcerpt(description: string) {
    return description.split(' Examples:', 1)[0];
}

function focusTaskList(taskList: HTMLElement | null) {
    taskList?.focus({preventScroll: true});
    taskList?.scrollIntoView({block: 'start'});
}

export function AllTasksHeader({className, onBack}: AllTasksProps) {
    const {theme} = useCatTasksTheme();

    if (isWarhammerTheme(theme)) {
        return <WarhammerCatalogHeader className={className} onBack={onBack}/>;
    }

    return (
        <header className={`${styles.catalogueHeader} ${className ?? ''}`}>
            <h1 className={styles.pageTitle}>
                All tasks
                <span className={styles.shelfStickers} aria-hidden="true">
                    <img data-catalogue-shelf-sticker="samoyed" src="/cattasks/catalogue/samoyed-cushion.png" alt="" width={990} height={731} loading="lazy"/>
                    <img data-catalogue-shelf-sticker="yarn" src="/cattasks/catalogue/yarn-ball.png" alt="" width={219} height={209} loading="lazy"/>
                </span>
            </h1>
            <img className={styles.compactCandles} aria-hidden="true" src="/cattasks/catalogue/shelf-candles.png" alt="" width={145} height={131} loading="lazy"/>
            <span className={styles.backControl}>
                <img className={styles.backRabbit} aria-hidden="true" src="/cattasks/catalogue/shelf-rabbit-carrot.png" alt="" width={310} height={165} loading="lazy"/>
                <button type="button" className={styles.backButton} onClick={onBack}>
                    <img className={styles.backMascot} data-catalogue-back-capybara="" src="/cattasks/catalogue-back-capybara.png" alt=""/>
                    <span className={styles.backArrow} aria-hidden="true">←</span>
                    Back to task
                </button>
            </span>
        </header>
    );
}

export default function AllTasks({className, onBack, isOpen = true}: AllTasksProps) {
    const {catalogueRows, catalogError, retryCatalog, selectTask, customTasks} = useTaskCatalogue();
    const {tasks} = useTaskNavigation();
    const {customStorageReady} = useCustomTaskManagement();
    const {theme} = useCatTasksTheme();
    const [query, setQuery] = useState('');
    const [topic, setTopic] = useState<TopicFilter>('All topics');
    const [status, setStatus] = useState<StatusFilter>('All statuses');
    const [selectedDifficulties, setSelectedDifficulties] = useState<ReadonlySet<TaskDifficulty>>(() => new Set(difficultyFilters));
    const [page, setPage] = useState(1);
    const [filtersOpen, setFiltersOpen] = useState(false);
    const [favoritesOnly, setFavoritesOnly] = useState(false);
    const [reviewOnly, setReviewOnly] = useState(false);
    const [practiceRead, setPracticeRead] = useState<PracticeReadback | null>(null);
    const [practiceMessage, setPracticeMessage] = useState<string | null>(null);
    const [practicePending, setPracticePending] = useState(false);
    const searchRef = useRef<HTMLInputElement>(null);
    const taskListRef = useRef<HTMLElement>(null);
    const focusFallbackOriginRef = useRef<HTMLElement | null>(null);
    const practiceWriteRef = useRef<AbortController | null>(null);
    const pageToFocusRef = useRef<number | null>(null);
    const filtersToggleRef = useRef<HTMLButtonElement>(null);
    const filtersRef = useRef<HTMLElement>(null);
    const returnSnapshotRef = useRef<{action: HTMLButtonElement; x: number; y: number} | null>(null);

    useEffect(() => {
        if (!isOpen) return;
        const returnSnapshot = returnSnapshotRef.current;
        returnSnapshotRef.current = null;
        if (returnSnapshot) {
            const {action, x, y} = returnSnapshot;
            const initialFocus = document.activeElement;
            const frame = requestAnimationFrame(() => {
                if (document.activeElement !== initialFocus) return;
                // Refreshing practice marks on reopen can remove the saved button before this frame.
                if (!action.isConnected || action.disabled) {
                    focusTaskList(taskListRef.current);
                    return;
                }
                action.focus({preventScroll: true});
                // The hidden catalogue remains mounted while navigation resets its document offset.
                window.scrollTo(x, y);
                const {top, bottom} = action.getBoundingClientRect();
                if (top < 0 || bottom > window.innerHeight) action.scrollIntoView({block: 'nearest'});
            });
            return () => cancelAnimationFrame(frame);
        }
        if (!window.matchMedia('(max-width: 639px)').matches) {
            searchRef.current?.focus();
        }
    }, [isOpen]);

    const taskIdentities = useMemo(() => {
        const identities = new Map<string, ReviewTaskIdentity>();
        if (catalogError) return identities;
        const customById = new Map(customTasks.map(task => [task.id, task]));
        for (const task of tasks) {
            const custom = customById.get(task.id);
            // The provider's custom projection shares its test definitions. A colliding built-in never does.
            if (custom && (!customStorageReady || custom.tests !== task.tests)) continue;
            identities.set(task.id, {source: custom ? 'custom' : 'builtin', id: task.id});
        }
        return identities;
    }, [catalogError, customStorageReady, customTasks, tasks]);
    const taskIdentitiesRef = useRef(taskIdentities);

    useLayoutEffect(() => {
        taskIdentitiesRef.current = taskIdentities;
    }, [taskIdentities]);

    useLayoutEffect(() => {
        if (!isOpen) return;
        return () => {
            practiceWriteRef.current?.abort();
            practiceWriteRef.current = null;
            focusFallbackOriginRef.current = null;
        };
    }, [isOpen]);

    const refreshPracticeMarks = useCallback(() => {
        const read = readReviewQueue();
        setPracticeRead(current => read.kind === 'ready'
            ? {snapshot: read.snapshot, issue: null}
            // Keep confirmed marks visible. Writes recheck storage under the lock.
            : {snapshot: current?.snapshot ?? null, issue: read.message});
    }, []);

    useEffect(() => {
        if (!isOpen) return;
        const onStorage = (event: StorageEvent) => {
            if (event.key === REVIEW_QUEUE_STORAGE_KEY || event.key === null) refreshPracticeMarks();
        };
        const onVisibility = () => {
            if (!document.hidden) refreshPracticeMarks();
        };
        const onFocus = (event: FocusEvent) => {
            if (event.target instanceof Node && event.target !== document.body &&
                !taskListRef.current?.contains(event.target)) focusFallbackOriginRef.current = null;
        };
        refreshPracticeMarks();
        setPracticePending(false);
        window.addEventListener('storage', onStorage);
        window.addEventListener('focus', refreshPracticeMarks);
        window.addEventListener('pageshow', refreshPracticeMarks);
        document.addEventListener('visibilitychange', onVisibility);
        document.addEventListener('focusin', onFocus);
        return () => {
            window.removeEventListener('storage', onStorage);
            window.removeEventListener('focus', refreshPracticeMarks);
            window.removeEventListener('pageshow', refreshPracticeMarks);
            document.removeEventListener('visibilitychange', onVisibility);
            document.removeEventListener('focusin', onFocus);
        };
    }, [isOpen, refreshPracticeMarks]);

    const practiceSnapshot = practiceRead?.snapshot ?? null;
    const favoriteKeys = useMemo(() => new Set(practiceSnapshot?.favorites.map(reviewTaskKey)), [practiceSnapshot]);
    const reviewKeys = useMemo(() => new Set(practiceSnapshot?.review.map(reviewTaskKey)), [practiceSnapshot]);
    const unavailableMarks = useMemo(() => {
        if (!practiceSnapshot || (!favoritesOnly && !reviewOnly)) return [];
        const marks = reviewOnly ? practiceSnapshot.review : practiceSnapshot.favorites;
        return marks.filter(identity => {
            if (reviewOnly && favoritesOnly && !favoriteKeys.has(reviewTaskKey(identity))) return false;
            return taskIdentities.get(identity.id)?.source !== identity.source;
        });
    }, [favoriteKeys, favoritesOnly, practiceSnapshot, reviewOnly, taskIdentities]);

    const setReviewMark = async (identity: ReviewTaskIdentity, mark: ReviewMark, checked: boolean) => {
        if (!practiceSnapshot || practiceWriteRef.current) return;
        const request = new AbortController();
        practiceWriteRef.current = request;
        setPracticeMessage(null);
        setPracticePending(true);
        const message = await writeReviewMark(practiceSnapshot.revision, {identity, mark, checked},
            () => taskIdentitiesRef.current.get(identity.id)?.source === identity.source, request.signal);
        if (practiceWriteRef.current !== request) return;

        practiceWriteRef.current = null;
        refreshPracticeMarks();
        setPracticeMessage(message);
        setPracticePending(false);
    };

    const availableTopicFilters = useMemo<readonly TopicFilter[]>(
        () => customTasks.some(task => task.topic === undefined) ? [...topicFilters, 'Uncategorized'] : topicFilters,
        [customTasks],
    );

    useEffect(() => {
        if (!availableTopicFilters.includes(topic)) {
            setTopic('All topics');
            setPage(1);
        }
    }, [availableTopicFilters, topic]);

    const allDifficultiesSelected = difficultyFilters.every(difficulty => selectedDifficulties.has(difficulty));
    const useV3Controls = isWarhammerTheme(theme);
    const controlsTheme = theme === 'nurgle' ? 'green' : theme === 'slaanesh' ? 'violet' : theme === 'tzeentch' ? 'blue' : 'ember';

    const toggleDifficulty = (difficulty: TaskDifficulty) => {
        setSelectedDifficulties(current => {
            const next = new Set(current);
            if (next.has(difficulty)) next.delete(difficulty);
            else next.add(difficulty);
            return next;
        });
        setPage(1);
    };

    const selectAllDifficulties = () => {
        if (allDifficultiesSelected) return;
        setSelectedDifficulties(new Set(difficultyFilters));
        setPage(1);
    };
    const resetFilters = (event: MouseEvent<HTMLButtonElement>) => {
        // The sidebar reset disappears with the active-filter summary, outside the list's focus capture.
        if (document.activeElement === event.currentTarget) focusFallbackOriginRef.current = event.currentTarget;
        setQuery('');
        setTopic('All topics');
        setStatus('All statuses');
        setSelectedDifficulties(new Set(difficultyFilters));
        setFavoritesOnly(false);
        setReviewOnly(false);
        setPage(1);
    };
    const activeFilterSummary = [
        query.trim() ? `Search: ${query.trim()}` : null,
        topic !== 'All topics' ? `Topic: ${topic}` : null,
        status !== 'All statuses' ? `Status: ${status}` : null,
        !allDifficultiesSelected ? `Difficulty: ${selectedDifficulties.size === 0 ? 'none' : Array.from(selectedDifficulties).join(', ')}` : null,
        favoritesOnly ? 'Favorites only' : null,
        reviewOnly ? 'Review queue only' : null,
    ].filter((value): value is string => value !== null);
    const closeCompactFiltersOnEscape = (event: KeyboardEvent<HTMLElement>) => {
        if (event.nativeEvent.isComposing) return;
        const target = event.target;
        const isCompactSearch = target === searchRef.current;
        const isFiltersToggle = target === filtersToggleRef.current;
        const isFilterControl = target instanceof Node && filtersRef.current?.contains(target);
        if (!filtersOpen || event.key !== 'Escape' || !filtersToggleRef.current || filtersToggleRef.current.offsetParent === null || (!isCompactSearch && !isFiltersToggle && !isFilterControl)) return;
        event.preventDefault();
        event.stopPropagation();
        setFiltersOpen(false);
        filtersToggleRef.current.focus({preventScroll: true});
    };

    const visibleRows = useMemo(() => {
        const normalizedQuery = query.trim().toLocaleLowerCase();
        return catalogueRows.filter(row => {
            const matchesQuery = normalizedQuery === '' ||
                String(row.ordinal).padStart(2, '0').toLocaleLowerCase().includes(normalizedQuery) ||
                row.title.toLocaleLowerCase().includes(normalizedQuery) ||
                row.description.toLocaleLowerCase().includes(normalizedQuery) ||
                row.topic.toLocaleLowerCase().includes(normalizedQuery);
            const matchesTopic = topic === 'All topics' || row.topic === topic;
            const matchesStatus = status === 'All statuses' || row.status === status;
            const matchesDifficulty = row.difficulty === 'Unrated'
                ? allDifficultiesSelected
                : selectedDifficulties.has(row.difficulty);
            if (!matchesQuery || !matchesTopic || !matchesStatus || !matchesDifficulty) return false;
            if (!favoritesOnly && !reviewOnly) return true;
            const identity = taskIdentities.get(row.id);
            if (!identity) return false;
            const key = reviewTaskKey(identity);
            return (!favoritesOnly || favoriteKeys.has(key)) && (!reviewOnly || reviewKeys.has(key));
        });
    }, [allDifficultiesSelected, catalogueRows, favoriteKeys, favoritesOnly, query, reviewKeys, reviewOnly, selectedDifficulties, status, taskIdentities, topic]);

    const orderedRows = useMemo(() => {
        if (!reviewOnly) return difficultyOrder.flatMap(difficulty => visibleRows.filter(row => row.difficulty === difficulty));
        // Apply queue order before pagination to preserve the order of added tasks.
        const rowsById = new Map(visibleRows.map(row => [row.id, row]));
        return (practiceSnapshot?.review ?? []).flatMap(identity => {
            const row = rowsById.get(identity.id);
            return row && taskIdentities.get(identity.id)?.source === identity.source ? [row] : [];
        });
    }, [practiceSnapshot, reviewOnly, taskIdentities, visibleRows]);
    const pageCount = Math.max(1, Math.ceil(orderedRows.length / pageSize));
    const currentPage = Math.min(page, pageCount);

    useLayoutEffect(() => {
        const pageToFocus = pageToFocusRef.current;
        pageToFocusRef.current = null;
        if (!isOpen || pageToFocus !== page || page !== currentPage) return;

        // Move focus with the results update, before the next keyboard interaction.
        focusTaskList(taskListRef.current);
    }, [currentPage, isOpen, page]);

    useEffect(() => {
        setPage(current => Math.min(current, pageCount));
    }, [pageCount]);

    const pagedRows = useMemo(
        () => orderedRows.slice((currentPage - 1) * pageSize, currentPage * pageSize),
        [currentPage, orderedRows],
    );

    const groupedRows = useMemo(
        () => reviewOnly ? [] : difficultyOrder.map(difficulty => ({difficulty, rows: pagedRows.filter(row => row.difficulty === difficulty)})).filter(group => group.rows.length),
        [pagedRows, reviewOnly],
    );

    useLayoutEffect(() => {
        // Use the list as a fallback when a removed or disabled control leaves focus on the page.
        const lastFocused = focusFallbackOriginRef.current;
        if (!isOpen || !lastFocused || document.activeElement !== document.body) return;
        if (lastFocused.isConnected && !lastFocused.matches(':disabled')) return;
        focusFallbackOriginRef.current = null;
        focusTaskList(taskListRef.current);
    }, [currentPage, isOpen, pagedRows, practiceRead]);

    const pageNumbers = useMemo(() => {
        const first = Math.max(1, Math.min(currentPage - 2, pageCount - 4));
        const last = Math.min(pageCount, first + 4);
        return Array.from({length: last - first + 1}, (_, index) => first + index);
    }, [currentPage, pageCount]);

    const openTask = (id: string) => {
        selectTask(id);
        onBack();
    };
    const goToPage = (nextPage: number) => {
        const targetPage = Math.max(1, Math.min(nextPage, pageCount));
        if (targetPage === currentPage) {
            pageToFocusRef.current = null;
            focusTaskList(taskListRef.current);
        } else {
            pageToFocusRef.current = targetPage;
        }
        setPage(targetPage);
    };

    const renderRow = (row: TaskCatalogueRow) => {
        const identity = taskIdentities.get(row.id);
        const markKey = identity ? reviewTaskKey(identity) : null;
        const ordinal = String(row.ordinal).padStart(2, '0');
        return (
            <li
                className={`${styles.row} ${row.isCurrent ? styles.currentRow : ''}`}
                key={row.id}
                aria-current={row.isCurrent ? 'true' : undefined}
            >
                <span className={styles.ordinal} data-task-ordinal>{ordinal}</span>
                <div className={styles.taskDescription}>
                    <h3>{row.title}</h3>
                    {row.isCurrent && <span className={styles.currentMarkerNearTitle} aria-hidden="true">Current task</span>}
                    <p>{useV3Controls ? getCatalogueExcerpt(row.description) : row.description}</p>
                    {reviewOnly && <span className={styles.reviewDifficulty}>{row.difficulty}</span>}
                    <div className={styles.taskMarks}>
                        {practiceMarks.map(({mark, label}) => (
                            <label className={styles.taskMark} key={mark}>
                                <input
                                    type="checkbox"
                                    aria-label={`${label} ${row.title} (${ordinal})`}
                                    aria-describedby="catalogue-practice-storage"
                                    checked={markKey !== null && (mark === 'favorites' ? favoriteKeys : reviewKeys).has(markKey)}
                                    disabled={!identity || !practiceSnapshot}
                                    aria-disabled={practicePending || undefined}
                                    onChange={event => {
                                        if (identity) void setReviewMark(identity, mark, event.target.checked);
                                    }}
                                />
                                <span>{label}</span>
                            </label>
                        ))}
                    </div>
                </div>
                <div className={styles.rowMeta}>
                    <span className={styles.topic}>{row.topic}</span>
                    <span className={styles.status}><span>{row.status}</span>{row.isCurrent && <span className={styles.currentMarker}>Current task</span>}</span>
                </div>
                {!reviewOnly && <span className={styles.rowDifficulty}>{row.difficulty}</span>}
                <button
                    type="button"
                    className={styles.openIcon}
                    aria-label={`Open ${row.title}`}
                    disabled={!identity}
                    onClick={event => {
                        if (!identity || taskIdentitiesRef.current.get(row.id)?.source !== identity.source) return;
                        returnSnapshotRef.current = {action: event.currentTarget, x: window.scrollX, y: window.scrollY};
                        openTask(identity.id);
                    }}
                >
                    <span aria-hidden="true">›</span>
                </button>
            </li>
        );
    };
    const practiceNotice = practiceRead?.issue ?? practiceMessage;

    return (
        <main
            className={`${styles.catalogueMain} ${className ?? ''}`}
            data-cattasks-workspace-content=""
            data-khorne-catalogue={useV3Controls ? '' : undefined}
            data-khorne-workspace={useV3Controls ? '' : undefined}
            onKeyDownCapture={closeCompactFiltersOnEscape}
        >
            <div className={`${styles.catalogueLayout} ${useV3Controls ? 'ct-controls' : ''}`} data-theme={useV3Controls ? controlsTheme : undefined}>
            <button
                type="button"
                ref={filtersToggleRef}
                className={styles.filtersToggle}
                aria-expanded={filtersOpen}
                aria-controls="khorne-task-filters"
                onClick={() => setFiltersOpen(open => !open)}
            >
                <span className={styles.filtersToggleLabel}>Filters</span>
                <span className={styles.filtersToggleArrow} aria-hidden="true">⌄</span>
            </button>
            <section className={styles.catalogueManagement} aria-label="Task catalogue controls">
                <label className={styles.searchLabel}>
                    <span>Search tasks</span>
                    <span className={styles.searchField}>
                        {useV3Controls && <CatalogueFieldArt/>}
                        <input
                            ref={searchRef}
                            type="search"
                            value={query}
                            onChange={event => {
                                setQuery(event.target.value);
                                setPage(1);
                            }}
                            placeholder="Search tasks..."
                        />
                    </span>
                </label>
                <div className={styles.catalogueManagementMeta}>
                    <p className={styles.taskNumberContext}>Task number, title, topic, description</p>
                    <CustomTaskControls className={styles.catalogueCustomControls} useV3Controls={useV3Controls}/>
                </div>
                <div className={styles.catalogueLearningControls}><LearningDataControls isOpen={isOpen}/></div>
            </section>
            <aside
                id="khorne-task-filters"
                ref={filtersRef}
                className={`${styles.filters} ${filtersOpen ? styles.filtersOpen : ''}`}
                aria-label="Task filters"
            >
                <fieldset className={styles.difficultyFilter}>
                    <legend className={styles.visuallyHidden}>Difficulty</legend>
                    <div className={styles.difficultyFilterHeader}>
                        <span>Difficulty</span>
                        {useV3Controls ? (
                            <CatalogueMetalButton
                                type="button"
                                className={styles.allDifficultiesButton}
                                frame="compact"
                                tone={allDifficultiesSelected ? 'selected' : 'neutral'}
                                aria-pressed={allDifficultiesSelected}
                                onClick={selectAllDifficulties}
                            >
                                All
                            </CatalogueMetalButton>
                        ) : (
                            <button
                                type="button"
                                className={styles.allDifficultiesButton}
                                aria-pressed={allDifficultiesSelected}
                                onClick={selectAllDifficulties}
                            >
                                All
                            </button>
                        )}
                    </div>
                    <div className={styles.difficultyOptions}>
                        {difficultyFilters.map(difficulty => {
                            const isSelected = selectedDifficulties.has(difficulty);
                            const difficultyClassName = `${styles.difficultyOption} ${isSelected ? styles.difficultyOptionSelected : ''}`;
                            const difficultyContents = <><span className={`${styles.difficultyBar} ${styles[`difficultyBar${difficulty}`]}`} aria-hidden="true"/><span>{difficulty}</span></>;

                            return useV3Controls ? (
                                <CatalogueMetalButton
                                    type="button"
                                    className={difficultyClassName}
                                    frame="compact"
                                    tone={allDifficultiesSelected ? 'neutral' : isSelected ? 'selected' : 'neutral'}
                                    aria-pressed={isSelected}
                                    key={difficulty}
                                    onClick={() => toggleDifficulty(difficulty)}
                                >
                                    {difficultyContents}
                                </CatalogueMetalButton>
                            ) : (
                                <button
                                    type="button"
                                    className={difficultyClassName}
                                    aria-pressed={isSelected}
                                    key={difficulty}
                                    onClick={() => toggleDifficulty(difficulty)}
                                >
                                    {difficultyContents}
                                </button>
                            );
                        })}
                    </div>
                </fieldset>
                <fieldset className={styles.filterGroup}>
                    <legend>Topics</legend>
                    {availableTopicFilters.map(option => (
                        <label className={styles.filterOption} key={option}>
                            <input
                                type="radio"
                                name="topic"
                                checked={topic === option}
                                onChange={() => {
                                    setTopic(option);
                                    setPage(1);
                                }}
                            />
                            <span>{option}</span>
                        </label>
                    ))}
                </fieldset>
                <fieldset className={styles.filterGroup}>
                    <legend>Status</legend>
                    {statusFilters.map(option => (
                        <label className={styles.filterOption} key={option}>
                            <input
                                type="radio"
                                name="status"
                                checked={status === option}
                                onChange={() => {
                                    setStatus(option);
                                    setPage(1);
                                }}
                            />
                            <span>{option}</span>
                        </label>
                    ))}
                </fieldset>
                <fieldset className={`${styles.filterGroup} ${styles.practiceFilters}`}>
                    <legend>Practice</legend>
                    <label className={styles.practiceFilter}>
                        <input type="checkbox" checked={favoritesOnly} onChange={event => {
                            setFavoritesOnly(event.target.checked);
                            setPage(1);
                        }}/>
                        <span>Favorites only</span>
                    </label>
                    <label className={styles.practiceFilter}>
                        <input type="checkbox" checked={reviewOnly} onChange={event => {
                            setReviewOnly(event.target.checked);
                            setPage(1);
                        }}/>
                        <span>Review queue only</span>
                    </label>
                    <p id="catalogue-practice-storage" className={styles.practiceNote}>Saved in this browser. Learning Backup doesn’t include these marks.</p>
                </fieldset>
                {activeFilterSummary.length > 0 && (visibleRows.length > 0 || selectedDifficulties.size === 0) && <div className={styles.filterSummary} role="status">
                    <span>Active filters: {activeFilterSummary.join('; ')}</span>
                    <button type="button" onClick={resetFilters}>Reset filters</button>
                </div>}
            </aside>
            <section
                className={styles.taskList}
                aria-labelledby="taskListTitle"
                ref={taskListRef}
                tabIndex={-1}
                onFocusCapture={event => {
                    if (event.target instanceof HTMLElement) focusFallbackOriginRef.current = event.target;
                }}
            >
                <h2 id="taskListTitle" className={styles.visuallyHidden}>Task list</h2>
                {practiceNotice && <p className={styles.practiceNotice} role="status">{practiceNotice}</p>}
                {practiceRead?.issue && !practiceSnapshot && (
                    <button type="button" className={styles.practiceRetry} onClick={refreshPracticeMarks}>
                        Retry reading practice marks
                    </button>
                )}
                {unavailableMarks.some(identity => identity.source === 'custom') && <p className={styles.practiceNotice} role="status">Custom task unavailable.</p>}
                {unavailableMarks.some(identity => identity.source === 'builtin') && <p className={styles.practiceNotice} role="status">Built-in task unavailable.</p>}
                <div className={styles.columnHeadings} aria-hidden="true">
                    {useV3Controls && <CatalogueHeadingArt/>}
                    <span className={styles.ordinalHeading}>#</span><span>Task</span><span className={styles.topicHeading}>Topic</span><span>Status</span><span/>
                </div>
                <div className={styles.taskResults}>
                    {catalogError ? (
                        <div className={styles.message} role="alert">
                            <p>Tasks could not be loaded.</p>
                            <button type="button" onClick={retryCatalog}>Try again</button>
                        </div>
                    ) : catalogueRows.length === 0 ? (
                        <div className={styles.message} role="status">Loading tasks…</div>
                    ) : selectedDifficulties.size === 0 ? (
                        <div className={styles.message} role="status">
                            <h3>No difficulty selected</h3>
                            <p>Choose a difficulty to see tasks.</p>
                            <button type="button" onClick={selectAllDifficulties}>Select all</button>
                        </div>
                    ) : (favoritesOnly || reviewOnly) && !practiceSnapshot ? (
                        <div className={styles.message}>
                            {!practiceRead && <p role="status">Loading practice marks…</p>}
                            <button type="button" onClick={resetFilters}>Reset filters</button>
                        </div>
                    ) : visibleRows.length === 0 ? (
                        <div className={styles.message} role="status">
                            <p>No tasks match these filters.</p>
                            <button type="button" onClick={resetFilters}>Reset filters</button>
                        </div>
                    ) : reviewOnly ? (
                        <ol className={styles.rows} aria-label="Review queue" role="list">
                            {pagedRows.map(renderRow)}
                        </ol>
                    ) : (
                        <div className={styles.rows}>
                            {groupedRows.map(group => <section className={styles.difficultyGroup} key={group.difficulty} aria-labelledby={`difficulty-${group.difficulty}`}>
                                <h3 id={`difficulty-${group.difficulty}`} className={styles.difficultyHeading}>{group.difficulty}</h3>
                                <ul className={styles.rows}>{group.rows.map(renderRow)}</ul>
                            </section>)}
                        </div>
                    )}
                </div>
                {!catalogError && catalogueRows.length > 0 && selectedDifficulties.size > 0 && visibleRows.length > 0 && (
                    <nav className={styles.pagination} aria-label="Task pages">
                        <span className={styles.pageRange}>{(currentPage - 1) * pageSize + 1}–{Math.min(currentPage * pageSize, orderedRows.length)} of {orderedRows.length} tasks</span>
                        <div className={styles.pageControls}>
                            <button type="button" aria-label="Previous page" disabled={currentPage === 1} onClick={() => goToPage(currentPage - 1)}>‹</button>
                            {pageNumbers.map(pageNumber => (
                                <button type="button" aria-current={pageNumber === currentPage ? 'page' : undefined} className={pageNumber === currentPage ? styles.currentPage : ''} key={pageNumber} onClick={() => goToPage(pageNumber)}>{pageNumber}</button>
                            ))}
                            <button type="button" aria-label="Next page" disabled={currentPage === pageCount} onClick={() => goToPage(currentPage + 1)}>›</button>
                        </div>
                    </nav>
                )}
            </section>
            </div>
        </main>
    );
}
