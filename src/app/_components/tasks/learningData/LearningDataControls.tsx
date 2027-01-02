'use client';

import {useCallback, useEffect, useRef, useState, type ChangeEvent, type FocusEvent} from 'react';
import {useLearningBackup} from '../context/TaskProvider';
import {
    LearningBackupOwnerConflictError,
    LearningBackupValidationError,
    LearningRestoreReadError,
    MAX_LEARNING_BACKUP_BYTES,
    parseLearningBackup,
    type LearningBackupExport,
    type LearningBackupPayload,
    type LearningRestorePreview,
} from './learningDataTransfer';
import styles from './LearningDataControls.module.css';

type ActivePreview = {
    readonly payload: LearningBackupPayload;
    readonly comparison: LearningRestorePreview;
    readonly preparation?: AbortController;
    readonly refocusFromFile?: boolean;
};
type LearningDataControlsProps = {readonly isOpen: boolean};
type ExportPreview = LearningBackupExport & {
    readonly excludedSessionWork: boolean;
    readonly preparation: AbortController;
};

function downloadBackup(text: string, archiveOnly: boolean) {
    const url = URL.createObjectURL(new Blob([text], {type: 'application/json'}));
    const link = document.createElement('a');
    try {
        link.href = url;
        link.download = archiveOnly ? 'cattasks-learning-archive-only.json' : 'cattasks-learning-backup.json';
        link.click();
    } finally {
        // Chromium must first receive the download task.
        window.setTimeout(() => URL.revokeObjectURL(url), 0);
    }
}

const readError = 'Learning data could not be read. Check browser storage and select the backup again.';

export function LearningDataControls({isOpen}: LearningDataControlsProps) {
    const {buildLearningBackup, previewLearningBackup, applyLearningBackup, hasSessionOnlyLearning} = useLearningBackup();
    const [preview, setPreview] = useState<ActivePreview | null>(null);
    const [exportPreview, setExportPreview] = useState<ExportPreview | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [message, setMessage] = useState<string | null>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const restoreSection = useRef<HTMLElement>(null);
    const previewHeading = useRef<HTMLHeadingElement>(null);
    const exportHeading = useRef<HTMLHeadingElement>(null);
    const exportButton = useRef<HTMLButtonElement>(null);
    const work = useRef<AbortController | null>(null);
    const preparationFocus = useRef<{readonly operation: AbortController; readonly initiator: HTMLElement} | null>(null);

    const abortWork = useCallback(() => {
        preparationFocus.current = null;
        work.current?.abort();
        work.current = null;
    }, []);

    useEffect(() => abortWork, [abortWork]);
    useEffect(() => {
        if (isOpen) return;
        abortWork();
        setBusy(false);
        setPreview(null);
        setExportPreview(null);
        setMessage(null);
        setError(null);
    }, [abortWork, isOpen]);
    useEffect(() => {
        if (!isOpen) return;
        if (preview?.refocusFromFile && document.activeElement === fileInput.current) {
            previewHeading.current?.focus();
            return;
        }

        const preparation = preview?.preparation ?? exportPreview?.preparation;
        const focus = preparationFocus.current;
        if (!focus || focus.operation !== preparation) return;
        preparationFocus.current = null;
        if (document.activeElement === focus.initiator) {
            (preview ? previewHeading.current : exportHeading.current)?.focus();
        }
    }, [isOpen, preview, exportPreview]);

    const releasePreparationFocus = (event: FocusEvent<HTMLElement>) => {
        if (preparationFocus.current?.initiator === event.currentTarget) preparationFocus.current = null;
    };

    const begin = (initiator?: HTMLElement) => {
        abortWork();
        const next = new AbortController();
        work.current = next;
        if (initiator && document.activeElement === initiator) preparationFocus.current = {operation: next, initiator};
        setBusy(true);
        setError(null);
        setMessage(null);
        return next;
    };

    const finish = (operation: AbortController) => {
        if (work.current !== operation) return;
        work.current = null;
        setBusy(false);
    };

    const previewFile = async (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) return;
        const operation = begin(event.currentTarget);
        setPreview(null);
        setExportPreview(null);
        let readingFile = true;
        try {
            if (file.size > MAX_LEARNING_BACKUP_BYTES) throw new LearningBackupValidationError('Learning backup exceeds 16 MiB.');
            const text = await file.text();
            readingFile = false;
            const payload = await parseLearningBackup(text);
            operation.signal.throwIfAborted();
            const comparison = await previewLearningBackup(payload);
            if (work.current === operation) setPreview({payload, comparison, preparation: operation});
        } catch (cause) {
            if (work.current === operation) {
                preparationFocus.current = null;
                setError(cause instanceof LearningBackupValidationError ? cause.message :
                    readingFile ? 'The backup file could not be read. Select the file again.' : readError);
            }
        } finally {
            finish(operation);
        }
    };

    const prepareExport = async (initiator: HTMLButtonElement) => {
        const operation = begin(initiator);
        setPreview(null);
        setExportPreview(null);
        try {
            const backup = await buildLearningBackup(operation.signal);
            if (work.current !== operation) return;
            setExportPreview({...backup, excludedSessionWork: hasSessionOnlyLearning, preparation: operation});
        } catch (cause) {
            if (work.current === operation) {
                preparationFocus.current = null;
                setError(cause instanceof LearningBackupOwnerConflictError ? cause.message :
                    'Learning data could not be read. Check browser storage and try exporting again.');
            }
        } finally {
            finish(operation);
        }
    };

    const download = () => {
        if (!exportPreview) return;
        const {text, archiveOnly} = exportPreview;
        try {
            downloadBackup(text, archiveOnly);
            setExportPreview(null);
            setMessage(archiveOnly ? 'Archive only backup downloaded.' : 'Learning backup downloaded.');
            exportButton.current?.focus();
        } catch {
            setError('The backup could not be downloaded. Check your browser downloads and try again.');
        }
    };

    const canRestore = preview !== null && !preview.comparison.archiveOnly &&
        (preview.comparison.additions.length > 0 || preview.comparison.pointer !== undefined);

    const returnRestoreFocus = () => {
        const input = fileInput.current;
        if (!input || !restoreSection.current?.contains(document.activeElement)) return false;
        input.focus();
        return document.activeElement === input;
    };

    const restore = async () => {
        // begin() replaces work.current, so read its pending state without narrowing later ownership checks.
        if (!preview || !canRestore || busy || Boolean(work.current)) return;
        const operation = begin();
        const {payload, comparison} = preview;
        let rechecking = false;
        let movedFocus = false;
        const trackFocusMove = () => { movedFocus = true; };
        try {
            const result = await applyLearningBackup(comparison, payload, operation.signal);
            if (work.current !== operation) return;
            if (result === 'changed') {
                rechecking = true;
                const focusedFile = returnRestoreFocus();
                if (focusedFile) {
                    // Follow the temporary chooser focus only until the next focus move.
                    document.addEventListener('focusin', trackFocusMove, {capture: true, signal: operation.signal});
                }
                setPreview(null);
                const updated = await previewLearningBackup(payload);
                if (work.current === operation) {
                    setPreview({
                        payload,
                        comparison: updated,
                        refocusFromFile: focusedFile && !movedFocus,
                    });
                    setMessage('Saved data changed. Review and confirm the updated additions.');
                }
            } else {
                returnRestoreFocus();
                setPreview(null);
                setMessage('Learning backup restored.');
            }
        } catch (cause) {
            if (work.current !== operation) return;
            if (rechecking || cause instanceof LearningRestoreReadError) {
                returnRestoreFocus();
                setPreview(null);
                setError(readError);
            } else {
                setError(cause instanceof DOMException && cause.name === 'QuotaExceededError'
                    ? 'Learning backup could not be restored. Free up browser storage and try again.'
                    : 'Learning backup could not be restored. Check browser storage and try again.');
            }
        } finally {
            document.removeEventListener('focusin', trackFocusMove, true);
            finish(operation);
        }
    };

    const cancel = () => {
        abortWork();
        setBusy(false);
        setPreview(null);
        setExportPreview(null);
        setError(null);
        setMessage(null);
        if (exportPreview) exportButton.current?.focus();
        else fileInput.current?.focus();
    };

    return <section className={styles.controls} aria-label="Learning backup" aria-busy={busy || undefined}>
        <div className={`${styles.actions} ${styles.toolbar}`}>
            <button className={styles.action} ref={exportButton} type="button" aria-disabled={busy || undefined}
                onBlur={releasePreparationFocus} onClick={event => { if (!busy) void prepareExport(event.currentTarget); }}>
                Export learning backup
            </button>
            <label className={`${styles.action} ${styles.fileInput}`}>
                <span id="learning-backup-file-label">Preview learning backup</span>
                <input ref={fileInput} type="file" aria-labelledby="learning-backup-file-label"
                    accept=".json,application/json" onBlur={releasePreparationFocus} onChange={event => { void previewFile(event); }}/>
                <span className={styles.fileButton} aria-hidden="true">Choose file</span>
            </label>
        </div>
        {hasSessionOnlyLearning && <p>Session-only work is excluded from the backup.</p>}
        {message && <p role="status">{message}</p>}
        {error && <p className={styles.error} role="alert">{error}</p>}
        {exportPreview && <section className={styles.preview} aria-labelledby="learning-backup-export-preview"
            onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); } }}>
            <h2 id="learning-backup-export-preview" tabIndex={-1} ref={exportHeading}>Learning backup export preview</h2>
            {exportPreview.archiveOnly && <p>Archive only. This backup cannot be restored.</p>}
            {exportPreview.excludedSessionWork && !hasSessionOnlyLearning && <p>Session-only work was excluded from this preview.</p>}
            <dl className={styles.comparison}>
                <dt>Learning entries ({exportPreview.taskIds.length})</dt><dd>{exportPreview.taskIds.join(', ') || 'None'}</dd>
                <dt>Custom tasks ({exportPreview.customTaskIds.length})</dt><dd>{exportPreview.customTaskIds.join(', ') || 'None'}</dd>
                {exportPreview.lastTaskId && <><dt>Last task</dt><dd>{exportPreview.lastTaskId}</dd></>}
            </dl>
            <div className={styles.actions}>
                <button className={`${styles.action} ${styles.confirm}`} type="button" onClick={download}>Download learning backup</button>
                <button className={styles.action} type="button" onClick={cancel}>Cancel</button>
            </div>
        </section>}
        {preview && <section ref={restoreSection} className={styles.preview} aria-labelledby="learning-backup-preview"
            onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); } }}>
            <h2 id="learning-backup-preview" tabIndex={-1} ref={previewHeading}>Learning backup preview</h2>
            {preview.comparison.archiveOnly ? <p>Archive only. This backup cannot be restored.</p> : <>
                <dl className={styles.comparison}>
                    <dt>Additions</dt><dd>{preview.comparison.additions.join(', ') || 'None'}</dd>
                    <dt>Duplicates</dt><dd>{preview.comparison.duplicates.join(', ') || 'None'}</dd>
                    <dt>Conflicts</dt><dd>{preview.comparison.conflicts.join(', ') || 'None'}</dd>
                    <dt>Unavailable tasks</dt><dd>{preview.comparison.unavailable.join(', ') || 'None'}</dd>
                    {preview.comparison.pointer && <><dt>Last task</dt><dd>{preview.comparison.pointer}</dd></>}
                </dl>
                {preview.comparison.conflicts.length > 0 && <p>Conflicting tasks will be skipped.</p>}
            </>}
            <div className={styles.actions}>
                <button className={`${styles.action} ${styles.confirm}`} type="button" disabled={!canRestore}
                    aria-disabled={(canRestore && busy) || undefined} onClick={() => { void restore(); }}>Restore learning backup</button>
                <button className={styles.action} type="button" onClick={cancel}>Cancel</button>
            </div>
        </section>}
    </section>;
}
