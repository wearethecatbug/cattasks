import type {TaskDefinition} from '../catalog/taskCatalog';
import type {AuthoredTaskTopic} from '../catalog/taskTopics';

export {TASK_TOPICS as CUSTOM_TASK_TOPICS} from '../catalog/taskTopics';
export type CustomTaskTopic = AuthoredTaskTopic;
export type CustomTaskRecord = TaskDefinition & { readonly topic?: CustomTaskTopic };
export type CustomTaskResult =
    | { readonly ok: true; readonly tasks: readonly CustomTaskRecord[] }
    | { readonly ok: false; readonly message: string; readonly recoveryRaw?: string };
