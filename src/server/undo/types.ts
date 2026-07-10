/**
 * @fileoverview Types for the undo journal: reversible operation records and
 * the atomic inverse actions used to revert them.
 * @module server/undo/types
 */

import type { ExistingTransaction, NewTransaction } from "ynab";

/**
 * A single atomic action that reverses exactly one YNAB mutation.
 * Applied by the undo tools against the YNAB API (with journaling suppressed).
 */
export type AtomicInverse =
	| { op: "delete_transaction"; budgetId: string; transactionId: string }
	| {
			op: "restore_transaction";
			budgetId: string;
			transactionId: string;
			/** The transaction's savable fields as they were BEFORE the change. */
			saved: ExistingTransaction;
	  }
	| {
			op: "recreate_transaction";
			budgetId: string;
			/** Rebuilds a deleted transaction. Note: YNAB assigns a NEW id. */
			transaction: NewTransaction;
	  }
	| {
			op: "restore_category";
			budgetId: string;
			month: string;
			categoryId: string;
			/** Previous budgeted amount, in milliunits. */
			budgeted: number;
	  }
	| { op: "none"; reason: string };

/** One wrapped API mutation, plus everything needed to undo it. */
export interface JournalEntry {
	/** Unique id for this entry. */
	id: string;
	/** Shared by all entries produced within one user-facing tool call. */
	groupId: string;
	/** Tool that triggered the mutation (e.g. "ynab_reconcile_account"). */
	tool: string;
	/** ISO timestamp when the mutation completed. */
	ts: string;
	/** Budget the mutation touched. */
	budgetId?: string;
	/** Human-readable summary shown in undo history. */
	summary: string;
	/** Atomic actions that reverse this entry, applied in array order. */
	inverse: AtomicInverse[];
	/** True once this entry has been reverted. */
	reverted: boolean;
	/** ISO timestamp when reverted, if applicable. */
	revertedAt?: string;
	/** Populated when a revert attempt failed, for diagnostics. */
	revertError?: string;
}

/** On-disk journal file shape. */
export interface JournalFile {
	version: 1;
	entries: JournalEntry[];
}
