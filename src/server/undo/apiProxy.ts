/**
 * @fileoverview Wraps a YNAB API client so every mutation (create / update /
 * delete transaction, and category-budget updates) is recorded to the undo
 * journal with a captured before-image and a concrete inverse action. Because
 * it wraps the single shared client, mutations issued indirectly (e.g. by the
 * reconciliation executor) are captured too, with no changes to those handlers.
 *
 * Each method is wrapped only if it exists and is callable, so a partial client
 * (e.g. a test mock, or a future SDK shape change) degrades to a no-op rather
 * than throwing at construction time.
 * @module server/undo/apiProxy
 */

import { randomUUID } from "node:crypto";
import type * as ynab from "ynab";
import { milliunitsToAmount } from "../../utils/amountUtils.js";
import { currentUndoGroup, isJournalSuppressed } from "./context.js";
import type { UndoJournal } from "./journal.js";
import type { AtomicInverse } from "./types.js";

type MaybeTxData = {
	transaction?: ynab.TransactionDetail;
	transactions?: ynab.TransactionDetail[];
};

function isFunction(value: unknown): boolean {
	return typeof value === "function";
}

/** Created transactions returned by create / createTransactions responses. */
function extractCreated(data: MaybeTxData): ynab.TransactionDetail[] {
	if (data.transactions && data.transactions.length > 0)
		return data.transactions;
	if (data.transaction) return [data.transaction];
	return [];
}

/** Builds the savable before-image used to restore a transaction on undo. */
function toExistingTransaction(
	t: ynab.TransactionDetail,
): ynab.ExistingTransaction {
	const e: ynab.ExistingTransaction = {
		account_id: t.account_id,
		date: t.date,
		amount: t.amount,
		cleared: t.cleared,
		approved: t.approved,
		flag_color: t.flag_color ?? null,
	};
	if (t.payee_id != null) e.payee_id = t.payee_id;
	if (t.category_id != null) e.category_id = t.category_id;
	if (t.memo != null) e.memo = t.memo;
	return e;
}

/** Rebuilds a deleted transaction for recreation (YNAB assigns a new id). */
function toNewTransaction(t: ynab.TransactionDetail): ynab.NewTransaction {
	const n: ynab.NewTransaction = {
		account_id: t.account_id,
		date: t.date,
		amount: t.amount,
		cleared: t.cleared,
		approved: t.approved,
		flag_color: t.flag_color ?? null,
		import_id: t.import_id ?? null,
	};
	if (t.payee_id != null) n.payee_id = t.payee_id;
	if (t.payee_name != null) n.payee_name = t.payee_name;
	if (t.category_id != null) n.category_id = t.category_id;
	if (t.memo != null) n.memo = t.memo;
	const subs = (t.subtransactions ?? [])
		.filter((s) => !s.deleted)
		.map((s) => ({
			amount: s.amount,
			payee_id: s.payee_id ?? null,
			payee_name: s.payee_name ?? null,
			category_id: s.category_id ?? null,
			memo: s.memo ?? null,
		}));
	if (subs.length > 0) n.subtransactions = subs;
	return n;
}

function describe(t: ynab.TransactionDetail): string {
	const payee = t.payee_name ?? "(no payee)";
	return `${payee} ${milliunitsToAmount(t.amount).toFixed(2)} on ${t.date}`;
}

/**
 * Installs journaling wrappers on the client's mutating methods and returns the
 * same client. A no-op (returns the client unchanged) when undo is disabled.
 */
export function wrapApiForUndo(api: ynab.API, journal: UndoJournal): ynab.API {
	if (!journal.isEnabled()) return api;

	const record = (entry: {
		tool: string;
		budgetId: string;
		summary: string;
		inverse: AtomicInverse[];
	}): void => {
		if (isJournalSuppressed() || entry.inverse.length === 0) return;
		const group = currentUndoGroup();
		journal.append({
			groupId: group?.groupId ?? randomUUID(),
			tool: group?.tool ?? entry.tool,
			budgetId: entry.budgetId,
			summary: entry.summary,
			inverse: entry.inverse,
		});
	};

	const tx = api.transactions;
	if (tx) {
		if (isFunction(tx.createTransaction)) {
			const orig = tx.createTransaction.bind(tx);
			tx.createTransaction = async (
				budgetId: Parameters<typeof orig>[0],
				data: Parameters<typeof orig>[1],
			) => {
				const res = await orig(budgetId, data);
				if (!isJournalSuppressed()) {
					const created = extractCreated(res.data);
					const inverse: AtomicInverse[] = created
						.filter((t) => t.id)
						.map((t) => ({
							op: "delete_transaction" as const,
							budgetId,
							transactionId: t.id,
						}));
					const summary =
						created.length === 1 && created[0]
							? `Created ${describe(created[0])}`
							: `Created ${created.length} transactions`;
					record({
						tool: "ynab_create_transaction",
						budgetId,
						summary,
						inverse,
					});
				}
				return res;
			};
		}

		if (isFunction(tx.createTransactions)) {
			const orig = tx.createTransactions.bind(tx);
			tx.createTransactions = async (
				budgetId: Parameters<typeof orig>[0],
				data: Parameters<typeof orig>[1],
			) => {
				const res = await orig(budgetId, data);
				if (!isJournalSuppressed()) {
					const created = extractCreated(res.data);
					const inverse: AtomicInverse[] = created
						.filter((t) => t.id)
						.map((t) => ({
							op: "delete_transaction" as const,
							budgetId,
							transactionId: t.id,
						}));
					record({
						tool: "ynab_create_transactions",
						budgetId,
						summary: `Created ${created.length} transactions`,
						inverse,
					});
				}
				return res;
			};
		}

		if (isFunction(tx.updateTransaction) && isFunction(tx.getTransactionById)) {
			const orig = tx.updateTransaction.bind(tx);
			const getById = tx.getTransactionById.bind(tx);
			tx.updateTransaction = async (
				budgetId: Parameters<typeof orig>[0],
				transactionId: Parameters<typeof orig>[1],
				data: Parameters<typeof orig>[2],
			) => {
				if (isJournalSuppressed()) return orig(budgetId, transactionId, data);
				let before: ynab.TransactionDetail | undefined;
				try {
					before = (await getById(budgetId, transactionId)).data.transaction;
				} catch {
					before = undefined;
				}
				const res = await orig(budgetId, transactionId, data);
				if (before) {
					record({
						tool: "ynab_update_transaction",
						budgetId,
						summary: `Updated ${describe(before)}`,
						inverse: [
							{
								op: "restore_transaction",
								budgetId,
								transactionId,
								saved: toExistingTransaction(before),
							},
						],
					});
				}
				return res;
			};
		}

		if (isFunction(tx.updateTransactions) && isFunction(tx.getTransactions)) {
			const orig = tx.updateTransactions.bind(tx);
			const getAll = tx.getTransactions.bind(tx);
			tx.updateTransactions = async (
				budgetId: Parameters<typeof orig>[0],
				data: Parameters<typeof orig>[1],
			) => {
				if (isJournalSuppressed()) return orig(budgetId, data);
				const ids = (data.transactions ?? [])
					.map((t) => t.id)
					.filter((id): id is string => typeof id === "string");
				const beforeById = new Map<string, ynab.TransactionDetail>();
				if (ids.length > 0) {
					try {
						const all = (await getAll(budgetId)).data.transactions;
						for (const t of all) {
							if (ids.includes(t.id)) beforeById.set(t.id, t);
						}
					} catch {
						// If the snapshot read fails we skip undo for this batch
						// rather than block the user's write.
					}
				}
				const res = await orig(budgetId, data);
				const inverse: AtomicInverse[] = [];
				for (const id of ids) {
					const before = beforeById.get(id);
					if (before)
						inverse.push({
							op: "restore_transaction",
							budgetId,
							transactionId: id,
							saved: toExistingTransaction(before),
						});
				}
				record({
					tool: "ynab_update_transactions",
					budgetId,
					summary: `Updated ${inverse.length} transactions`,
					inverse,
				});
				return res;
			};
		}

		if (isFunction(tx.deleteTransaction)) {
			const orig = tx.deleteTransaction.bind(tx);
			tx.deleteTransaction = async (
				budgetId: Parameters<typeof orig>[0],
				transactionId: Parameters<typeof orig>[1],
			) => {
				const res = await orig(budgetId, transactionId);
				if (!isJournalSuppressed()) {
					const deleted = res.data.transaction;
					if (deleted) {
						record({
							tool: "ynab_delete_transaction",
							budgetId,
							summary: `Deleted ${describe(deleted)}`,
							inverse: [
								{
									op: "recreate_transaction",
									budgetId,
									transaction: toNewTransaction(deleted),
								},
							],
						});
					}
				}
				return res;
			};
		}
	}

	const cat = api.categories;
	if (
		cat &&
		isFunction(cat.updateMonthCategory) &&
		isFunction(cat.getMonthCategoryById)
	) {
		const orig = cat.updateMonthCategory.bind(cat);
		const getMonthCat = cat.getMonthCategoryById.bind(cat);
		cat.updateMonthCategory = async (
			budgetId: Parameters<typeof orig>[0],
			month: Parameters<typeof orig>[1],
			categoryId: Parameters<typeof orig>[2],
			data: Parameters<typeof orig>[3],
		) => {
			if (isJournalSuppressed()) return orig(budgetId, month, categoryId, data);
			let beforeBudgeted: number | undefined;
			try {
				beforeBudgeted = (await getMonthCat(budgetId, month, categoryId)).data
					.category.budgeted;
			} catch {
				beforeBudgeted = undefined;
			}
			const res = await orig(budgetId, month, categoryId, data);
			if (typeof beforeBudgeted === "number") {
				record({
					tool: "ynab_update_category",
					budgetId,
					summary: `Set category budget for ${month}`,
					inverse: [
						{
							op: "restore_category",
							budgetId,
							month,
							categoryId,
							budgeted: beforeBudgeted,
						},
					],
				});
			}
			return res;
		};
	}

	return api;
}
