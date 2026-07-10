/**
 * @fileoverview Undo tools. Exposes the undo journal to the model:
 *   - ynab_undo_history : list recent reversible operations (read-only)
 *   - ynab_undo_last    : revert the most recent operation (dry-run by default)
 *   - ynab_undo         : revert a specific operation group by id
 * Reverts run with journaling suppressed so an undo is not itself journaled.
 * @module tools/undoTools
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type * as ynab from "ynab";
import { z } from "zod/v4";
import { responseFormatter } from "../server/responseFormatter.js";
import { withJournalSuppressed } from "../server/undo/context.js";
import { getUndoJournal, type JournalGroup } from "../server/undo/journal.js";
import type { AtomicInverse } from "../server/undo/types.js";
import type { ToolFactory } from "../types/toolRegistration.js";
import { ToolAnnotationPresets } from "./toolCategories.js";

function toResult(data: Record<string, unknown>): CallToolResult {
	return {
		content: [{ type: "text", text: responseFormatter.format(data) }],
		structuredContent: data,
	};
}

function describeInverse(inv: AtomicInverse): string {
	switch (inv.op) {
		case "delete_transaction":
			return `Delete created transaction ${inv.transactionId}`;
		case "restore_transaction":
			return `Restore transaction ${inv.transactionId} to its previous state`;
		case "recreate_transaction":
			return `Recreate deleted transaction (new id) in account ${inv.transaction.account_id}`;
		case "restore_category":
			return `Restore category ${inv.categoryId} budget for ${inv.month}`;
		case "none":
			return `Not reversible: ${inv.reason}`;
		default:
			return "Unknown action";
	}
}

async function applyInverse(api: ynab.API, inv: AtomicInverse): Promise<void> {
	switch (inv.op) {
		case "delete_transaction":
			await api.transactions.deleteTransaction(inv.budgetId, inv.transactionId);
			return;
		case "restore_transaction":
			await api.transactions.updateTransaction(
				inv.budgetId,
				inv.transactionId,
				{ transaction: inv.saved },
			);
			return;
		case "recreate_transaction":
			await api.transactions.createTransaction(inv.budgetId, {
				transaction: inv.transaction,
			});
			return;
		case "restore_category":
			await api.categories.updateMonthCategory(
				inv.budgetId,
				inv.month,
				inv.categoryId,
				{ category: { budgeted: inv.budgeted } },
			);
			return;
		case "none":
			return;
	}
}

function planFor(
	group: JournalGroup,
): { entryId: string; inv: AtomicInverse }[] {
	// Reverse entry order and reverse each entry's inverse list so the most
	// recent mutation is undone first.
	return group.entries
		.slice()
		.reverse()
		.flatMap((e) =>
			e.inverse
				.slice()
				.reverse()
				.map((inv) => ({ entryId: e.id, inv })),
		);
}

async function revertGroup(
	api: ynab.API,
	group: JournalGroup,
	dryRun: boolean,
): Promise<CallToolResult> {
	const plan = planFor(group);

	if (dryRun) {
		return toResult({
			dry_run: true,
			group_id: group.groupId,
			tool: group.tool,
			original_time: group.ts,
			action_count: plan.length,
			would_revert: plan.map((p) => describeInverse(p.inv)),
			note: "Nothing was changed. Re-run with dry_run=false to apply.",
		});
	}

	const journal = getUndoJournal();
	const perEntry = new Map<string, { fail: number; errors: string[] }>();

	await withJournalSuppressed(async () => {
		for (const { entryId, inv } of plan) {
			const acc = perEntry.get(entryId) ?? { fail: 0, errors: [] };
			try {
				await applyInverse(api, inv);
			} catch (error) {
				acc.fail += 1;
				acc.errors.push(error instanceof Error ? error.message : String(error));
			}
			perEntry.set(entryId, acc);
		}
	});

	let failedActions = 0;
	for (const entry of group.entries) {
		const acc = perEntry.get(entry.id);
		if (!acc || acc.fail === 0) {
			journal.markEntryReverted(entry.id);
		} else {
			failedActions += acc.fail;
			journal.markEntryReverted(entry.id, acc.errors.join("; "));
		}
	}
	await journal.flush();

	return toResult({
		dry_run: false,
		group_id: group.groupId,
		tool: group.tool,
		reverted_actions: plan.length - failedActions,
		failed_actions: failedActions,
		success: failedActions === 0,
	});
}

const HistorySchema = z
	.object({
		limit: z.number().int().positive().max(100).default(20),
	})
	.strict();

const UndoLastSchema = z
	.object({
		dry_run: z.boolean().default(true),
	})
	.strict();

const UndoSchema = z
	.object({
		group_id: z.string().min(1),
		dry_run: z.boolean().default(true),
	})
	.strict();

/** Registers the undo history / undo_last / undo tools. */
export const registerUndoTools: ToolFactory = (registry, context) => {
	const journal = getUndoJournal();

	registry.register({
		name: "ynab_undo_history",
		description: `List recent reversible YNAB operations recorded by this server, newest first.

Args:
  - limit (int, optional): Max operations to list (default 20).

Returns: operations with group_id, tool, time, summary, action_count, reverted.

Use the group_id with ynab_undo to revert a specific operation. Undo is only available for writes made through this server while journaling was enabled.`,
		inputSchema: HistorySchema,
		handler: async ({ input }) => {
			if (!journal.isEnabled()) {
				return toResult({ enabled: false, operations: [] });
			}
			const groups = journal.listGroups(input.limit);
			return toResult({
				enabled: true,
				journal_path: journal.getPath(),
				operations: groups.map((g) => ({
					group_id: g.groupId,
					tool: g.tool,
					time: g.ts,
					reverted: g.reverted,
					action_count: g.entries.reduce((n, e) => n + e.inverse.length, 0),
					summary: g.entries.map((e) => e.summary),
				})),
			});
		},
		metadata: {
			annotations: {
				...ToolAnnotationPresets.UTILITY_LOCAL_READ_ONLY,
				title: "YNAB: Undo History",
			},
		},
	});

	registry.register({
		name: "ynab_undo_last",
		description: `Revert the most recent reversible YNAB operation made through this server.

Args:
  - dry_run (bool, optional): Preview only (default true). Set false to apply.

Returns: the actions that were (or would be) reverted. Defaults to a preview; nothing is changed until you pass dry_run=false.`,
		inputSchema: UndoLastSchema,
		handler: async ({ input }) => {
			if (!journal.isEnabled()) {
				return toResult({ error: "Undo journaling is disabled." });
			}
			const group = journal.latestUnrevertedGroup();
			if (!group) {
				return toResult({ error: "No reversible operations found." });
			}
			return revertGroup(context.ynabAPI, group, input.dry_run);
		},
		metadata: {
			annotations: {
				...ToolAnnotationPresets.WRITE_EXTERNAL_UPDATE,
				title: "YNAB: Undo Last Operation",
			},
		},
	});

	registry.register({
		name: "ynab_undo",
		description: `Revert a specific YNAB operation by its group_id (from ynab_undo_history).

Args:
  - group_id (string, required): The operation group to revert.
  - dry_run (bool, optional): Preview only (default true). Set false to apply.

Returns: the actions that were (or would be) reverted.`,
		inputSchema: UndoSchema,
		handler: async ({ input }) => {
			if (!journal.isEnabled()) {
				return toResult({ error: "Undo journaling is disabled." });
			}
			const group = journal.getGroup(input.group_id);
			if (!group) {
				return toResult({
					error: `No operation found for group_id ${input.group_id}.`,
				});
			}
			if (group.reverted) {
				return toResult({
					error: `Operation ${input.group_id} was already reverted.`,
				});
			}
			return revertGroup(context.ynabAPI, group, input.dry_run);
		},
		metadata: {
			annotations: {
				...ToolAnnotationPresets.WRITE_EXTERNAL_UPDATE,
				title: "YNAB: Undo Operation",
			},
		},
	});
};
