import { type Static, Type } from "typebox";

export const SESSION_TODO_CUSTOM_TYPE = "hcode-session-todo";
export const SESSION_TODO_MAX_ITEMS = 50;
export const SESSION_TODO_MAX_ID_CHARS = 128;
export const SESSION_TODO_MAX_TITLE_CHARS = 200;

export const SESSION_TODO_STATUSES = ["pending", "in_progress", "completed", "blocked"] as const;

export const sessionTodoStatusSchema = Type.Union([
	Type.Literal("pending"),
	Type.Literal("in_progress"),
	Type.Literal("completed"),
	Type.Literal("blocked"),
]);
export type SessionTodoStatus = Static<typeof sessionTodoStatusSchema>;

export const sessionTodoItemSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: SESSION_TODO_MAX_ID_CHARS }),
		title: Type.String({ minLength: 1, maxLength: SESSION_TODO_MAX_TITLE_CHARS }),
		status: sessionTodoStatusSchema,
	},
	{ additionalProperties: false },
);
export type SessionTodoItem = Static<typeof sessionTodoItemSchema>;

export const todoWriteParamsSchema = Type.Object(
	{
		items: Type.Array(sessionTodoItemSchema, { maxItems: SESSION_TODO_MAX_ITEMS }),
	},
	{ additionalProperties: false },
);
export type TodoWriteParams = Static<typeof todoWriteParamsSchema>;

export interface SessionTodoSnapshot {
	items: SessionTodoItem[];
	updatedAt: string | null;
}

export function isSessionTodoStatus(value: string): value is SessionTodoStatus {
	return (SESSION_TODO_STATUSES as readonly string[]).includes(value);
}

export function normalizeSessionTodoItems(items: readonly SessionTodoItem[]): SessionTodoItem[] {
	if (items.length > SESSION_TODO_MAX_ITEMS) {
		throw new Error(`Todo list cannot exceed ${SESSION_TODO_MAX_ITEMS} items.`);
	}
	const seen = new Set<string>();
	const normalized: SessionTodoItem[] = [];
	for (const item of items) {
		const id = item.id.trim();
		const title = item.title.trim();
		if (!id) throw new Error("Todo item id must not be empty.");
		if (id.length > SESSION_TODO_MAX_ID_CHARS) {
			throw new Error(`Todo item id exceeds ${SESSION_TODO_MAX_ID_CHARS} characters.`);
		}
		if (!title) throw new Error("Todo item title must not be empty.");
		if (title.length > SESSION_TODO_MAX_TITLE_CHARS) {
			throw new Error(`Todo item title exceeds ${SESSION_TODO_MAX_TITLE_CHARS} characters.`);
		}
		if (seen.has(id)) {
			throw new Error(`Duplicate todo item id: "${id}".`);
		}
		seen.add(id);
		normalized.push({ id, title, status: item.status });
	}
	return normalized;
}
