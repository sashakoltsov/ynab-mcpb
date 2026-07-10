/**
 * @fileoverview Append-only undo journal persisted as JSON on disk. Records the
 * inverse of every YNAB mutation so the undo tools can revert it. Single-user,
 * single-process store guarded by an in-process write queue.
 * @module server/undo/journal
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { JournalEntry, JournalFile } from "./types.js";

const DEFAULT_MAX_ENTRIES = 2000;

function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return resolve(p);
}

function resolveJournalPath(env: NodeJS.ProcessEnv): string {
	const override = env["YNAB_UNDO_JOURNAL_PATH"]?.trim();
	if (override) return expandHome(override);
	return join(homedir(), ".ynab-mcp", "undo-journal.json");
}

function resolveMaxEntries(env: NodeJS.ProcessEnv): number {
	const raw = env["YNAB_UNDO_MAX_ENTRIES"]?.trim();
	const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_ENTRIES;
}

/** Durable fields of a new entry; id/ts/reverted are assigned on append. */
export type NewJournalEntry = Pick<
	JournalEntry,
	"groupId" | "tool" | "budgetId" | "summary" | "inverse"
>;

/** Aggregated view of all entries sharing a groupId. */
export interface JournalGroup {
	groupId: string;
	tool: string;
	ts: string;
	budgetId?: string;
	entries: JournalEntry[];
	reverted: boolean;
}

export class UndoJournal {
	private readonly path: string;
	private readonly maxEntries: number;
	private readonly enabled: boolean;
	private entries: JournalEntry[];
	private writeQueue: Promise<void> = Promise.resolve();

	constructor(env: NodeJS.ProcessEnv = process.env) {
		this.enabled = env["YNAB_UNDO_DISABLED"]?.trim().toLowerCase() !== "true";
		this.path = resolveJournalPath(env);
		this.maxEntries = resolveMaxEntries(env);
		this.entries = this.enabled ? this.readFromDisk() : [];
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	getPath(): string {
		return this.path;
	}

	private readFromDisk(): JournalEntry[] {
		try {
			if (!existsSync(this.path)) return [];
			const parsed = JSON.parse(
				readFileSync(this.path, "utf-8"),
			) as JournalFile;
			return Array.isArray(parsed.entries) ? parsed.entries : [];
		} catch {
			return [];
		}
	}

	private persist(): void {
		const data = JSON.stringify(
			{ version: 1, entries: this.entries } satisfies JournalFile,
			null,
			2,
		);
		const dir = dirname(this.path);
		const path = this.path;
		this.writeQueue = this.writeQueue
			.then(async () => {
				if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
				await writeFile(path, data, "utf-8");
			})
			.catch(() => {
				// A persistence failure must not break the mutation that already
				// succeeded against YNAB. The entry stays in memory for this session.
			});
	}

	/** Waits for all queued writes to flush (used by the undo tools and tests). */
	async flush(): Promise<void> {
		await this.writeQueue;
	}

	append(entry: NewJournalEntry): JournalEntry {
		const record: JournalEntry = {
			...entry,
			id: randomUUID(),
			ts: new Date().toISOString(),
			reverted: false,
		};
		this.entries.push(record);
		if (this.entries.length > this.maxEntries) {
			this.entries = this.entries.slice(-this.maxEntries);
		}
		this.persist();
		return record;
	}

	list(limit?: number): JournalEntry[] {
		const ordered = [...this.entries].reverse();
		return typeof limit === "number" ? ordered.slice(0, limit) : ordered;
	}

	private toGroup(entries: JournalEntry[]): JournalGroup | undefined {
		const first = entries[0];
		if (!first) return undefined;
		const group: JournalGroup = {
			groupId: first.groupId,
			tool: first.tool,
			ts: first.ts,
			entries,
			reverted: entries.every((e) => e.reverted),
		};
		if (first.budgetId !== undefined) group.budgetId = first.budgetId;
		return group;
	}

	/** Groups, newest-first. */
	listGroups(limit?: number): JournalGroup[] {
		const byGroup = new Map<string, JournalEntry[]>();
		for (const e of this.entries) {
			const arr = byGroup.get(e.groupId) ?? [];
			arr.push(e);
			byGroup.set(e.groupId, arr);
		}
		const groups: JournalGroup[] = [];
		for (const arr of byGroup.values()) {
			const g = this.toGroup(arr);
			if (g) groups.push(g);
		}
		groups.sort((a, b) => (a.ts < b.ts ? 1 : -1));
		return typeof limit === "number" ? groups.slice(0, limit) : groups;
	}

	getGroup(groupId: string): JournalGroup | undefined {
		const arr = this.entries.filter((e) => e.groupId === groupId);
		return arr.length > 0 ? this.toGroup(arr) : undefined;
	}

	latestUnrevertedGroup(): JournalGroup | undefined {
		return this.listGroups().find((g) => !g.reverted);
	}

	markEntryReverted(id: string, error?: string): void {
		const entry = this.entries.find((e) => e.id === id);
		if (!entry) return;
		if (error) {
			entry.revertError = error;
		} else {
			entry.reverted = true;
			entry.revertedAt = new Date().toISOString();
		}
		this.persist();
	}
}

let singleton: UndoJournal | undefined;

/** Lazily constructs the process-wide journal from environment configuration. */
export function getUndoJournal(): UndoJournal {
	if (!singleton) singleton = new UndoJournal();
	return singleton;
}

/** Test helper to reset the singleton between cases. */
export function __resetUndoJournalForTests(): void {
	singleton = undefined;
}
