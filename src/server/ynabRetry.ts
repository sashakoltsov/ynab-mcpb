/**
 * @fileoverview Adds exponential-backoff retry on HTTP 429 (rate limit) to the
 * YNAB API client. YNAB allows 200 requests/hour per token; bursts of reads and
 * writes can transiently exceed it. Rather than surface a 429 to the caller, we
 * wait and retry a few times so short spikes self-heal.
 *
 * `wrapApiWithRetry` mutates the client's sub-API method references in place
 * (mirroring the undo apiProxy style), so it composes with `wrapApiForUndo`:
 * apply retry first (innermost), undo second, and undo's own snapshot reads also
 * inherit the retry behaviour.
 * @module server/ynabRetry
 */

import type * as ynab from "ynab";

export interface RetryOptions {
	/** Maximum number of retries after the first attempt. */
	maxRetries?: number;
	/** Base delay in ms; doubles each attempt. */
	baseDelayMs?: number;
	/** Ceiling for a single backoff wait. */
	maxDelayMs?: number;
	/** Injectable sleep (tests pass a no-op). */
	sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Best-effort detection of a YNAB rate-limit (429) error across the shapes the
 * SDK and fetch layer can throw.
 */
export function isRateLimitError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const e = err as Record<string, unknown>;
	const nested = (e["error"] ?? {}) as Record<string, unknown>;
	const response = (e["response"] ?? {}) as Record<string, unknown>;
	const status = e["status"] ?? response["status"] ?? nested["id"];
	if (status === 429 || status === "429") return true;
	const name = String(nested["name"] ?? e["name"] ?? "").toLowerCase();
	if (name.includes("too_many_requests") || name.includes("ratelimit"))
		return true;
	const detail = String(nested["detail"] ?? e["message"] ?? "").toLowerCase();
	return detail.includes("rate limit") || detail.includes("too many requests");
}

/**
 * Run `fn`, retrying on rate-limit errors with exponential backoff + jitter.
 * Non-429 errors propagate immediately; a 429 on the final attempt re-throws.
 */
export async function withYnabRetry<T>(
	fn: () => Promise<T>,
	opts: RetryOptions = {},
): Promise<T> {
	const {
		maxRetries = 4,
		baseDelayMs = 1000,
		maxDelayMs = 16000,
		sleep = defaultSleep,
	} = opts;
	let attempt = 0;
	for (;;) {
		try {
			return await fn();
		} catch (err) {
			if (!isRateLimitError(err) || attempt >= maxRetries) throw err;
			const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
			const jitter = Math.random() * backoff * 0.25;
			await sleep(backoff + jitter);
			attempt += 1;
		}
	}
}

/** Sub-API groups on the YNAB client whose methods should be retry-wrapped. */
const WRAPPED_GROUPS = [
	"budgets",
	"accounts",
	"categories",
	"payees",
	"payeeLocations",
	"months",
	"transactions",
	"scheduledTransactions",
	"user",
	"deltaRequests",
] as const;

/**
 * Install retry wrappers on every method of the client's sub-APIs and return
 * the same client. Safe on partial clients (test mocks): missing groups and
 * non-function members are skipped.
 */
export function wrapApiWithRetry(
	api: ynab.API,
	opts: RetryOptions = {},
): ynab.API {
	for (const group of WRAPPED_GROUPS) {
		const sub = (api as unknown as Record<string, unknown>)[group] as
			| Record<string, unknown>
			| undefined;
		if (!sub || typeof sub !== "object") continue;

		const names = new Set<string>();
		let proto: object | null = sub;
		while (proto && proto !== Object.prototype) {
			for (const n of Object.getOwnPropertyNames(proto)) names.add(n);
			proto = Object.getPrototypeOf(proto) as object | null;
		}

		for (const name of names) {
			if (name === "constructor") continue;
			const orig = sub[name];
			if (typeof orig !== "function") continue;
			// Leave test doubles untouched: replacing a vitest mock would strip its
			// `.mockResolvedValue` et al. Real SDK methods are never mocks.
			if ("mock" in (orig as object)) continue;
			const bound = (orig as (...a: unknown[]) => unknown).bind(sub);
			sub[name] = (...args: unknown[]) =>
				withYnabRetry(() => bound(...args) as Promise<unknown>, opts);
		}
	}
	return api;
}
