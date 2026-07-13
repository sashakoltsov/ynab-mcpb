import { describe, expect, it } from "vitest";
import {
	UpdateTransactionSchema,
	UpdateTransactionsSchema,
} from "../transactionSchemas.js";

describe("UpdateTransactionSchema — split support", () => {
	it("accepts a valid in-place split", () => {
		const result = UpdateTransactionSchema.safeParse({
			transaction_id: "t1",
			amount: -142000,
			subtransactions: [
				{ amount: -100000, category_id: "cat-sasha", memo: "Sasha" },
				{ amount: -42000, category_id: "cat-anya", memo: "Anya" },
			],
		});
		expect(result.success).toBe(true);
	});

	it("rejects subtransactions that do not sum to amount", () => {
		const result = UpdateTransactionSchema.safeParse({
			transaction_id: "t1",
			amount: -142000,
			subtransactions: [
				{ amount: -100000, category_id: "cat-sasha" },
				{ amount: -40000, category_id: "cat-anya" },
			],
		});
		expect(result.success).toBe(false);
	});

	it("requires amount when subtransactions are provided", () => {
		const result = UpdateTransactionSchema.safeParse({
			transaction_id: "t1",
			subtransactions: [{ amount: -100000, category_id: "cat-sasha" }],
		});
		expect(result.success).toBe(false);
	});

	it("rejects a parent category_id alongside subtransactions", () => {
		const result = UpdateTransactionSchema.safeParse({
			transaction_id: "t1",
			amount: -100000,
			category_id: "cat-parent",
			subtransactions: [{ amount: -100000, category_id: "cat-sasha" }],
		});
		expect(result.success).toBe(false);
	});

	it("still accepts a plain (non-split) update", () => {
		const result = UpdateTransactionSchema.safeParse({
			transaction_id: "t1",
			category_id: "cat-groceries",
		});
		expect(result.success).toBe(true);
	});
});

describe("UpdateTransactionsSchema — bulk split support", () => {
	it("accepts a bulk item that is a valid split", () => {
		const result = UpdateTransactionsSchema.safeParse({
			transactions: [
				{
					id: "t1",
					amount: -86240,
					subtransactions: [
						{ amount: -37990, category_id: "groceries" },
						{ amount: -9490, category_id: "films" },
						{ amount: -38760, category_id: "tools" },
					],
				},
			],
		});
		expect(result.success).toBe(true);
	});

	it("rejects a bulk split whose subtransactions do not sum", () => {
		const result = UpdateTransactionsSchema.safeParse({
			transactions: [
				{
					id: "t1",
					amount: -86240,
					subtransactions: [{ amount: -1000, category_id: "groceries" }],
				},
			],
		});
		expect(result.success).toBe(false);
	});
});
