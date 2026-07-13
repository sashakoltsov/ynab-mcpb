import { describe, expect, it, vi } from "vitest";
import {
	isRateLimitError,
	withYnabRetry,
	wrapApiWithRetry,
} from "../ynabRetry.js";

const noSleep = async (): Promise<void> => {};

describe("isRateLimitError", () => {
	it("detects 429 across common error shapes", () => {
		expect(isRateLimitError({ status: 429 })).toBe(true);
		expect(isRateLimitError({ response: { status: 429 } })).toBe(true);
		expect(isRateLimitError({ error: { id: "429" } })).toBe(true);
		expect(isRateLimitError({ error: { name: "too_many_requests" } })).toBe(
			true,
		);
		expect(isRateLimitError({ message: "Rate limit exceeded" })).toBe(true);
	});

	it("ignores non-rate-limit errors and non-objects", () => {
		expect(isRateLimitError({ status: 500 })).toBe(false);
		expect(isRateLimitError(new Error("boom"))).toBe(false);
		expect(isRateLimitError(null)).toBe(false);
		expect(isRateLimitError("nope")).toBe(false);
	});
});

describe("withYnabRetry", () => {
	it("retries a 429 then resolves", async () => {
		let calls = 0;
		const result = await withYnabRetry(
			async () => {
				calls += 1;
				if (calls < 3) throw { status: 429 };
				return "ok";
			},
			{ sleep: noSleep },
		);
		expect(result).toBe("ok");
		expect(calls).toBe(3);
	});

	it("gives up after maxRetries and rethrows the 429", async () => {
		let calls = 0;
		await expect(
			withYnabRetry(
				async () => {
					calls += 1;
					throw { status: 429 };
				},
				{ sleep: noSleep, maxRetries: 2 },
			),
		).rejects.toEqual({ status: 429 });
		expect(calls).toBe(3); // initial + 2 retries
	});

	it("does not retry non-429 errors", async () => {
		let calls = 0;
		await expect(
			withYnabRetry(
				async () => {
					calls += 1;
					throw new Error("server error");
				},
				{ sleep: noSleep },
			),
		).rejects.toThrow("server error");
		expect(calls).toBe(1);
	});

	it("backs off between attempts", async () => {
		const sleep = vi.fn(async () => {});
		let calls = 0;
		await withYnabRetry(
			async () => {
				calls += 1;
				if (calls < 2) throw { status: 429 };
				return 1;
			},
			{ sleep, baseDelayMs: 100 },
		);
		expect(sleep).toHaveBeenCalledTimes(1);
		expect(sleep.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(100);
	});
});

describe("wrapApiWithRetry", () => {
	it("wraps sub-API methods so a transient 429 is retried", async () => {
		let calls = 0;
		const api = {
			transactions: {
				updateTransaction: async () => {
					calls += 1;
					if (calls < 2) throw { status: 429 };
					return { ok: true };
				},
			},
		} as unknown as import("ynab").API;

		wrapApiWithRetry(api, { sleep: noSleep });
		const res = await (
			api as unknown as {
				transactions: { updateTransaction: () => Promise<unknown> };
			}
		).transactions.updateTransaction();

		expect(calls).toBe(2);
		expect(res).toEqual({ ok: true });
	});

	it("is a no-op on a client missing a group", () => {
		const api = {} as unknown as import("ynab").API;
		expect(() => wrapApiWithRetry(api)).not.toThrow();
	});
});
