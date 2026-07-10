/**
 * @fileoverview Async-local context that ties every YNAB mutation to the
 * user-facing tool call that caused it (an "undo group"), and lets the undo
 * tools suppress journaling while they replay inverse actions.
 * @module server/undo/context
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

interface UndoGroup {
	groupId: string;
	tool: string;
}

const groupStore = new AsyncLocalStorage<UndoGroup>();
const suppressStore = new AsyncLocalStorage<boolean>();

/** Runs `fn` inside a fresh undo group tagged with the tool name. */
export function runInUndoGroup<T>(
	tool: string,
	fn: () => Promise<T>,
): Promise<T> {
	return groupStore.run({ groupId: randomUUID(), tool }, fn);
}

/** The active undo group, or undefined when no tool call is in flight. */
export function currentUndoGroup(): UndoGroup | undefined {
	return groupStore.getStore();
}

/** Runs `fn` with journaling suppressed (used while performing an undo). */
export function withJournalSuppressed<T>(fn: () => Promise<T>): Promise<T> {
	return suppressStore.run(true, fn);
}

/** True when the current async context should not be journaled. */
export function isJournalSuppressed(): boolean {
	return suppressStore.getStore() === true;
}
