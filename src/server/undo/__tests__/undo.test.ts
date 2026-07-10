import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type * as ynab from "ynab";
import { wrapApiForUndo } from "../apiProxy.js";
import { runInUndoGroup, withJournalSuppressed } from "../context.js";
import { UndoJournal } from "../journal.js";

const tempFiles: string[] = [];

function tempJournal(extraEnv: Record<string, string> = {}): UndoJournal {
	const path = join(tmpdir(), `undo-${randomUUID()}.json`);
	tempFiles.push(path);
	return new UndoJournal({
		YNAB_UNDO_JOURNAL_PATH: path,
		...extraEnv,
	} as NodeJS.ProcessEnv);
}

afterEach(() => {
	for (const f of tempFiles.splice(0)) {
		try {
			rmSync(f, { force: true });
		} catch {
			// ignore
		}
	}
});

const detail = (
	over: Partial<ynab.TransactionDetail>,
): ynab.TransactionDetail =>
	({
		id: "tx1",
		account_id: "acct",
		date: "2026-01-01",
		amount: -1000,
		cleared: "uncleared",
		approved: true,
		deleted: false,
		...over,
	}) as ynab.TransactionDetail;

describe("UndoJournal", () => {
	it("is disabled via YNAB_UNDO_DISABLED", () => {
		const j = tempJournal({ YNAB_UNDO_DISABLED: "true" });
		expect(j.isEnabled()).toBe(false);
	});

	it("appends, groups, reverts, and persists across reloads", async () => {
		const path = join(tmpdir(), `undo-${randomUUID()}.json`);
		tempFiles.push(path);
		const env = { YNAB_UNDO_JOURNAL_PATH: path } as NodeJS.ProcessEnv;
		const j = new UndoJournal(env);

		j.append({
			groupId: "g1",
			tool: "ynab_create_transaction",
			budgetId: "b",
			summary: "created",
			inverse: [
				{ op: "delete_transaction", budgetId: "b", transactionId: "t1" },
			],
		});

		expect(j.listGroups()).toHaveLength(1);
		expect(j.latestUnrevertedGroup()?.groupId).toBe("g1");

		const group = j.getGroup("g1");
		expect(group).toBeDefined();
		if (group) {
			for (const e of group.entries) j.markEntryReverted(e.id);
		}
		expect(j.latestUnrevertedGroup()).toBeUndefined();

		await j.flush();
		const reloaded = new UndoJournal(env);
		expect(reloaded.listGroups()).toHaveLength(1);
		expect(reloaded.latestUnrevertedGroup()).toBeUndefined();
	});
});

describe("wrapApiForUndo", () => {
	it("tolerates a partial client without throwing", () => {
		const api = { transactions: {} } as unknown as ynab.API;
		expect(() => wrapApiForUndo(api, tempJournal())).not.toThrow();
	});

	it("journals a create as a delete inverse, tagged to the group", async () => {
		const j = tempJournal();
		const api = {
			transactions: {
				createTransaction: async () => ({
					data: { transaction: detail({ id: "tx1" }) },
				}),
				deleteTransaction: async () => ({ data: { transaction: null } }),
			},
		} as unknown as ynab.API;

		const wrapped = wrapApiForUndo(api, j);
		await runInUndoGroup("ynab_create_transaction", async () => {
			await wrapped.transactions.createTransaction("b", {
				transaction: { account_id: "acct", amount: -1000, date: "2026-01-01" },
			});
		});

		const group = j.latestUnrevertedGroup();
		expect(group?.tool).toBe("ynab_create_transaction");
		expect(group?.entries[0]?.inverse[0]).toMatchObject({
			op: "delete_transaction",
			transactionId: "tx1",
		});
	});

	it("snapshots a before-image and journals a restore on update", async () => {
		const j = tempJournal();
		const api = {
			transactions: {
				getTransactionById: async () => ({
					data: { transaction: detail({ id: "tx9", cleared: "uncleared" }) },
				}),
				updateTransaction: async () => ({
					data: { transaction: detail({ id: "tx9", cleared: "cleared" }) },
				}),
			},
		} as unknown as ynab.API;

		const wrapped = wrapApiForUndo(api, j);
		await runInUndoGroup("ynab_update_transaction", async () => {
			await wrapped.transactions.updateTransaction("b", "tx9", {
				transaction: { cleared: "cleared" as ynab.TransactionClearedStatus },
			});
		});

		const inv = j.latestUnrevertedGroup()?.entries[0]?.inverse[0];
		expect(inv).toMatchObject({
			op: "restore_transaction",
			transactionId: "tx9",
		});
		if (inv && inv.op === "restore_transaction") {
			expect(inv.saved.cleared).toBe("uncleared");
		}
	});

	it("does not journal while suppressed", async () => {
		const j = tempJournal();
		const api = {
			transactions: {
				createTransaction: async () => ({
					data: { transaction: detail({ id: "tx1" }) },
				}),
			},
		} as unknown as ynab.API;

		const wrapped = wrapApiForUndo(api, j);
		await runInUndoGroup("ynab_create_transaction", async () => {
			await withJournalSuppressed(async () => {
				await wrapped.transactions.createTransaction("b", {
					transaction: { account_id: "acct", amount: -1, date: "2026-01-01" },
				});
			});
		});

		expect(j.listGroups()).toHaveLength(0);
	});
});
