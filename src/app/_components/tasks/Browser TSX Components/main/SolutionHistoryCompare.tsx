import {useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import type {SolutionHistoryRead, SolutionVersion} from '../../practice/solutionHistory';
import actionStyles from './TextureActionButton.module.css';
import styles from './MainTaskSavedSolution.module.css';

export type HistoryRestoreResult = 'restored' | 'unavailable' | 'canceled';

type Props = {
    readonly history: SolutionHistoryRead | undefined;
    readonly draft: string;
    readonly onRestore: (version: SolutionVersion) => HistoryRestoreResult;
    readonly onDelete: (version: SolutionVersion) => Promise<string | null>;
    readonly onRetry?: () => void;
};

// Both fields count shared UTF-16 code units from opposite ends of each version.
type ChangedSpan = {
    readonly start: number;
    readonly end: number;
};

type CodePreviewProps = {
    readonly title: string;
    readonly code: string;
    readonly span: ChangedSpan | null;
};

const formatArchiveDate = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'medium'});

function changedSpan(previous: string, draft: string): ChangedSpan | null {
    if (previous === draft) return null;
    const sharedLength = Math.min(previous.length, draft.length);
    let start = 0;
    while (start < sharedLength && previous[start] === draft[start]) start++;
    let end = 0;
    while (end < sharedLength - start && previous[previous.length - end - 1] === draft[draft.length - end - 1]) end++;
    // Keep a supplementary character together when one UTF-16 unit differs.
    if (/[\uD800-\uDBFF]/.test(previous.charAt(start - 1))) start--;
    if (end > 0 && /[\uDC00-\uDFFF]/.test(previous.charAt(previous.length - end))) end--;
    return {start, end};
}

function lineEndings(code: string) {
    const counts = new Map<string, number>();
    for (const [ending] of code.matchAll(/\r\n|\r|\n/g)) {
        counts.set(ending, (counts.get(ending) ?? 0) + 1);
    }
    const labels = [['CRLF', '\r\n'], ['LF', '\n'], ['CR', '\r']];
    const present = labels.filter(([, ending]) => counts.has(ending));
    return present.length ? present.map(([label, ending]) => `${label} × ${counts.get(ending)}`).join(', ') : 'None';
}

function CodePreview({title, code, span}: CodePreviewProps) {
    const summary = useMemo(() => lineEndings(code), [code]);
    const changeEnd = code.length - (span?.end ?? 0);
    return <div className={styles.historyPreview}>
        <h4>{title}</h4>
        <p>{code === '' ? 'Empty text' : `Line endings: ${summary}`}</p>
        <pre tabIndex={0} className={styles.code} aria-label={`${title} code`}><code>{span ? <>
            {code.slice(0, span.start)}
            {span.start < changeEnd && <mark className={styles.historyChange}>{code.slice(span.start, changeEnd)}</mark>}
            {code.slice(changeEnd)}
        </> : code}</code></pre>
    </div>;
}

export default function SolutionHistoryCompare({history, draft, onRestore, onDelete, onRetry}: Props) {
    const headingId = useId();
    const selectId = useId();
    const warningId = useId();
    const headingRef = useRef<HTMLHeadingElement>(null);
    const selectRef = useRef<HTMLSelectElement>(null);
    const ownsFocus = useRef(false);
    const retryHadFocus = useRef(false);
    const [selectedId, setSelectedId] = useState('');
    const [deleting, setDeleting] = useState(false);
    const [feedback, setFeedback] = useState<{readonly error: boolean; readonly text: string} | null>(null);
    const versions = history?.kind === 'ready' ? history.versions : undefined;
    const selected = versions?.find(version => version.id === selectedId);
    const previousCode = selected?.code;
    const span = useMemo(() => previousCode === undefined ? null : changedSpan(previousCode, draft), [previousCode, draft]);

    useLayoutEffect(() => {
        const recoveredFocusedRetry = retryHadFocus.current && history?.kind === 'ready';
        retryHadFocus.current = false;
        // Recovery or peer deletion can remove a focused control in the same render.
        if ((recoveredFocusedRetry || (!selected && ownsFocus.current)) && document.activeElement === document.body) {
            (selectRef.current ?? headingRef.current)?.focus();
        }
    }, [history, selected]);

    const deleteVersion = async (version: SolutionVersion, button: HTMLButtonElement) => {
        if (deleting || !window.confirm('Delete this previous version? This cannot be undone.')) return;
        setDeleting(true);
        const error = await onDelete(version);
        setDeleting(false);
        if (error) {
            setFeedback({error: true, text: error});
            return;
        }
        setSelectedId(current => current === version.id ? '' : current);
        setFeedback({error: false, text: 'Previous version deleted.'});
        if (document.activeElement === button) {
            (versions && versions.length > 1 ? selectRef.current : headingRef.current)?.focus();
        }
    };

    return <section className={styles.history} aria-labelledby={headingId}
                    onFocusCapture={() => { ownsFocus.current = true; }}
                    onBlurCapture={event => {
                        ownsFocus.current = event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget);
                    }}>
        <h3 id={headingId} ref={headingRef} tabIndex={-1}>Version history</h3>
        <p>Previous saved copies stay in this browser, outside Learning Backup.</p>
        {history === undefined && <p role="status">Loading version history…</p>}
        {history?.kind === 'unavailable' && <div>
            <p className={styles.error} role="alert">Version history is unavailable.</p>
            {onRetry && <button type="button" className={`${actionStyles.button} ${styles.action} ${styles.restore}`} data-material="wood" onClick={event => {
                retryHadFocus.current = document.activeElement === event.currentTarget;
                onRetry();
            }}>
                <span className={actionStyles.label}>Retry history</span>
            </button>}
        </div>}
        {versions && versions.length === 0 && <p>No previous versions yet.</p>}
        {versions && versions.length > 0 && <div className={styles.historyPicker}>
            <label htmlFor={selectId}>Previous version</label>
            <select id={selectId} ref={selectRef} value={selected?.id ?? ''} onChange={event => {
                setSelectedId(event.target.value);
                setFeedback(null);
            }}>
                <option value="">Choose a version</option>
                {versions.map((version, index) => <option key={version.id} value={version.id}>
                    {formatArchiveDate.format(version.archivedAt)} ({index === 0 ? 'newest' : `#${index + 1}`})
                </option>)}
            </select>
        </div>}
        {selected && <>
            <p role="status">{span ? 'Changed text is highlighted.' : 'Both versions have the same text.'}</p>
            <div className={styles.historyComparison}>
                <CodePreview title="Previous version" code={selected.code} span={span}/>
                <CodePreview title="Current draft" code={draft} span={span}/>
            </div>
            <p id={warningId}>Restoring replaces the current editor draft. Use Save current code above first if you want to keep a separate copy.</p>
            <div className={styles.actions}>
                <button type="button" className={`${actionStyles.button} ${styles.action} ${styles.restore}`} data-material="wood" aria-describedby={warningId}
                        disabled={!span} aria-disabled={deleting || undefined} onClick={event => {
                            if (deleting) return;
                            const outcome = onRestore(selected);
                            if (outcome === 'restored') {
                                setFeedback({error: false, text: 'Previous version restored to the editor.'});
                                if (document.activeElement === event.currentTarget) selectRef.current?.focus();
                            } else if (outcome === 'unavailable') {
                                setFeedback({error: true, text: 'This previous version could not be restored.'});
                            }
                        }}>
                    <span className={actionStyles.label}>Restore version</span>
                </button>
                <button type="button" className={`${actionStyles.button} ${styles.action} ${styles.restore}`} data-material="wood"
                        aria-disabled={deleting || undefined} onClick={event => { void deleteVersion(selected, event.currentTarget); }}>
                    <span className={actionStyles.label}>Delete version</span>
                </button>
                <button type="button" className={`${actionStyles.button} ${styles.action} ${styles.restore}`} data-material="wood"
                        aria-disabled={deleting || undefined} onClick={() => {
                            if (deleting) return;
                            setSelectedId('');
                            setFeedback(null);
                            selectRef.current?.focus();
                        }}>
                    <span className={actionStyles.label}>Cancel comparison</span>
                </button>
            </div>
        </>}
        {feedback && <p className={feedback.error ? styles.error : styles.status} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
    </section>;
}
