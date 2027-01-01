export const TASK_TOPICS = ['Arrays', 'Strings', 'Numbers', 'Logic'] as const;

export type AuthoredTaskTopic = (typeof TASK_TOPICS)[number];
// The catalogue displays an absent topic as Uncategorized.
// Imported tasks represent it by omitting the topic.
export type TaskTopic = AuthoredTaskTopic | 'Uncategorized';
