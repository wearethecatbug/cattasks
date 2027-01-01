import type {RefObject} from 'react';

export type DashboardHeaderNavigation = {
    readonly isAllTasksOpen: boolean;
    readonly onAllTasks: () => void;
    readonly onBack: () => void;
    /** Only attaches to the Task view's catalogue opener so Back cannot receive stale focus restoration. */
    readonly allTasksButtonRef: RefObject<HTMLButtonElement | null>;
};
