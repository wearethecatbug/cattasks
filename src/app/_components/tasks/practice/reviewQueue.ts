export const REVIEW_QUEUE_STORAGE_KEY = 'cattasks:practice:review-queue:v1';

export type ReviewTaskIdentity = {
    readonly source: 'builtin' | 'custom';
    readonly id: string;
};

export type ReviewMark = 'favorites' | 'review';

export type ReviewQueueSnapshot = {
    readonly revision: string | null;
    readonly favorites: readonly ReviewTaskIdentity[];
    // Review keeps the order of explicit additions. Re-adding a removed task appends it.
    readonly review: readonly ReviewTaskIdentity[];
};

export type ReviewQueueRead =
    | {readonly kind: 'ready'; readonly snapshot: ReviewQueueSnapshot}
    | {readonly kind: 'unavailable'; readonly message: string};

type ReviewQueueChange = {
    readonly identity: ReviewTaskIdentity;
    readonly mark: ReviewMark;
    readonly checked: boolean;
};

export function reviewTaskKey({source, id}: ReviewTaskIdentity): string {
    return JSON.stringify([source, id]);
}

function isReviewTaskIdentity(value: unknown): value is ReviewTaskIdentity {
    return typeof value === 'object' && value !== null &&
        'source' in value && (value.source === 'builtin' || value.source === 'custom') &&
        'id' in value && typeof value.id === 'string' && value.id.trim() !== '';
}

function isMarkList(value: unknown): value is readonly ReviewTaskIdentity[] {
    return Array.isArray(value) && value.every(isReviewTaskIdentity) &&
        new Set(value.map(reviewTaskKey)).size === value.length;
}

function decodeSnapshot(value: unknown): ReviewQueueSnapshot | null {
    if (typeof value !== 'object' || value === null ||
        !('version' in value) || value.version !== 1 ||
        !('revision' in value) || typeof value.revision !== 'string' || value.revision.trim() === '' ||
        !('favorites' in value) || !isMarkList(value.favorites) ||
        !('review' in value) || !isMarkList(value.review)) return null;

    return {revision: value.revision, favorites: value.favorites, review: value.review};
}

export function readReviewQueue(): ReviewQueueRead {
    try {
        const raw = window.localStorage.getItem(REVIEW_QUEUE_STORAGE_KEY);
        if (raw === null) return {kind: 'ready', snapshot: {revision: null, favorites: [], review: []}};
        const snapshot = decodeSnapshot(JSON.parse(raw));
        if (snapshot) return {kind: 'ready', snapshot};
    } catch {
        // Unreadable data must never be treated as an empty, writable queue.
    }
    return {kind: 'unavailable', message: 'Practice marks could not be read.'};
}

export async function writeReviewMark(
    expectedRevision: string | null,
    change: ReviewQueueChange,
    isAvailable: () => boolean,
    signal: AbortSignal,
): Promise<string | null> {
    try {
        const locks = window.navigator.locks;
        if (!locks) return 'Safe storage for practice marks is unavailable.';
        return await locks.request(REVIEW_QUEUE_STORAGE_KEY, {signal}, () => {
            signal.throwIfAborted();
            if (!isAvailable()) return change.identity.source === 'custom' ? 'Custom task unavailable.' : 'Task unavailable.';

            const current = readReviewQueue();
            if (current.kind === 'unavailable') return current.message;
            if (expectedRevision !== current.snapshot.revision) return 'Practice marks changed in another tab. Try again.';

            const {identity, mark, checked} = change;
            const marks = current.snapshot[mark];
            const key = reviewTaskKey(identity);
            const alreadyMarked = marks.some(item => reviewTaskKey(item) === key);
            if (checked === alreadyMarked) return null;

            const next = {
                ...current.snapshot,
                version: 1,
                revision: window.crypto.randomUUID(),
                [mark]: checked ? [...marks, identity] : marks.filter(item => reviewTaskKey(item) !== key),
            };
            window.localStorage.setItem(REVIEW_QUEUE_STORAGE_KEY, JSON.stringify(next));
            return null;
        });
    } catch {
        return 'The change to practice marks could not be saved.';
    }
}
