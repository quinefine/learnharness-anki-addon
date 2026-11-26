import type { PluginBackendContext } from "learnharness-plugin-api";
type ServerEvent = Parameters<Parameters<PluginBackendContext["events"]["on"]>[0]>[0];
import { ankiDeckFor, checkAnkiHealth, resolveEndpoint, saveToAnki } from "./anki-connect.ts";
import {
	applySettingsToSaveInput,
	extractSessionItems,
	isItemAllowedBySettings,
	resolveItemsForNodes,
	shouldAutoSaveItem,
	type SessionRecordLike,
} from "./extract.ts";
import { validateAnkiUrl, validateSettingsPatch } from "./settings.ts";
import { openStore } from "./store.ts";
import type {
	AnkiItemRecord,
	AnkiSaveInput,
	BatchExportItemResult,
	BatchExportResult,
	NodeItemsResult,
	SessionSummaryItem,
} from "./types.ts";

function shortLabel(text: string): string {
	const cleaned = text.replace(/\s+/g, " ").trim();
	return cleaned.length > 72 ? `${cleaned.slice(0, 69)}...` : cleaned || "Untitled question";
}

function asObject(input: unknown): Record<string, unknown> {
	return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

export function activate(ctx: PluginBackendContext): () => void {
	if (!ctx.learning?.listSessions || !ctx.learning?.getSession || !ctx.learning?.graph) {
		throw new Error("Anki Export requires a LearnHarness build with ctx.learning APIs.");
	}

	const store = openStore(ctx.dataDirectory);
	const activatedAt = Date.now();
	let disposed = false;

	const alive = () => {
		if (disposed || ctx.signal.aborted) throw new Error("Anki Export is disabled.");
	};

	const notifyState = () => {
		if (!disposed && !ctx.signal.aborted) {
			ctx.events.emit("state-changed", store.snapshot());
		}
	};

	const lookupTitle = (chatId: string): string | undefined => {
		try {
			return ctx.learning.getSession(chatId)?.title;
		} catch {
			return undefined;
		}
	};

	// Snapshot every already-completed outcome at activation so old history NEVER auto-saves.
	const seenOutcomes = new Set<string>();
	const seenChats = new Set<string>();

	const seedBaseline = () => {
		try {
			const sessions = ctx.learning.listSessions();
			for (const summary of sessions) {
				seenChats.add(summary.id);
				try {
					const record = ctx.learning.getSession(summary.id);
					if (!record) continue;
					const items = extractSessionItems(record.messages, {
						chatId: record.id,
						sessionTitle: record.title,
					});
					for (const item of items) {
						if (item.autoSaveKey) seenOutcomes.add(item.autoSaveKey);
					}
				} catch {
					// Skip unreadable session during baseline scan.
				}
			}
		} catch {
			// Ignore baseline scan failure; timestamp guard still prevents exporting old work.
		}
	};
	seedBaseline();

	const autoSaveQueue = new Map<string, Promise<void>>();

	const processAutoSaveForChat = (chatId: string) => {
		const previous = autoSaveQueue.get(chatId) ?? Promise.resolve();
		const task = previous
			.catch(() => undefined)
			.then(async () => {
				if (disposed || ctx.signal.aborted) return;
				let record: ReturnType<typeof ctx.learning.getSession>;
				try {
					record = ctx.learning.getSession(chatId);
				} catch {
					return;
				}
				if (!record) return;

				const settings = store.settings();
				const wasKnownChat = seenChats.has(chatId);
				seenChats.add(chatId);

				const items = extractSessionItems(record.messages, {
					chatId: record.id,
					sessionTitle: record.title,
					exported: store.exported(),
				});

				const fresh: AnkiItemRecord[] = [];
				for (const item of items) {
					if (!item.autoSaveKey) continue;
					if (seenOutcomes.has(item.autoSaveKey)) continue;
					seenOutcomes.add(item.autoSaveKey);

					// Extra safety: if this chat wasn't seen during startup scan AND its outcome timestamp predates activation, never auto-export.
					if (!wasKnownChat && item.outcomeAt !== undefined && item.outcomeAt < activatedAt - 5000) {
						continue;
					}
					if (shouldAutoSaveItem(item, settings)) {
						fresh.push(item);
					}
				}

				for (const item of fresh) {
					if (disposed || ctx.signal.aborted) return;
					const currentSettings = store.settings();
					const saveInput = applySettingsToSaveInput(item, currentSettings);
					const deck = ankiDeckFor(saveInput, currentSettings, lookupTitle);
					const label = shortLabel(item.rawQuestion);
					try {
						const result = await saveToAnki(saveInput, {
							settings: currentSettings,
							lookupTitle,
						});
						if (disposed || ctx.signal.aborted) return;
						store.recordSuccess({
							sourceId: saveInput.sourceId,
							label,
							noteId: result.noteId,
							deck: result.deck,
							updated: result.updated,
							trigger: "auto",
						});
						notifyState();
					} catch (error) {
						if (disposed || ctx.signal.aborted) return;
						const message = error instanceof Error ? error.message : String(error);
						store.recordFailure({
							sourceId: saveInput.sourceId,
							label,
							deck,
							error: message,
							trigger: "auto",
							queueFailedAutoSave: saveInput,
						});
						notifyState();
					}
				}
			});

		let tracked: Promise<void>;
		tracked = task.finally(() => {
			if (autoSaveQueue.get(chatId) === tracked) autoSaveQueue.delete(chatId);
		});
		autoSaveQueue.set(chatId, tracked);
	};

	const unsubscribeEvents = ctx.events.on((event: ServerEvent) => {
		if (disposed || ctx.signal.aborted) return;
		if (event.type === "record-changed" || event.type === "turn-settled") {
			processAutoSaveForChat(event.chatId);
		}
	});

	const exportPayloadList = async (
		items: readonly { input: AnkiSaveInput; label?: string }[],
		trigger: "manual" | "retry",
	): Promise<BatchExportResult> => {
		const settings = store.settings();
		const results: BatchExportItemResult[] = [];
		let saved = 0;
		let updated = 0;
		let failed = 0;

		for (const entry of items) {
			alive();
			const label = shortLabel(entry.label ?? entry.input.question);
			const deck = ankiDeckFor(entry.input, settings, lookupTitle);
			try {
				const res = await saveToAnki(entry.input, { settings, lookupTitle });
				if (disposed || ctx.signal.aborted) break;
				store.recordSuccess({
					sourceId: entry.input.sourceId,
					label,
					noteId: res.noteId,
					deck: res.deck,
					updated: res.updated,
					trigger,
				});
				if (res.updated) updated += 1;
				else saved += 1;
				results.push({
					sourceId: entry.input.sourceId,
					ok: true,
					updated: res.updated,
					noteId: res.noteId,
					deck: res.deck,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!disposed && !ctx.signal.aborted) {
					store.recordFailure({
						sourceId: entry.input.sourceId,
						label,
						deck,
						error: message,
						trigger,
					});
				}
				failed += 1;
				results.push({ sourceId: entry.input.sourceId, ok: false, error: message });
			}
		}

		notifyState();
		return { saved, updated, failed, results, state: store.snapshot() };
	};

	const unregister: Array<() => void> = [];

	unregister.push(
		ctx.handle("get-state", () => {
			alive();
			return store.snapshot();
		}),
	);

	unregister.push(
		ctx.handle("health-check", async (raw) => {
			alive();
			const obj = asObject(raw);
			const candidate = typeof obj.endpoint === "string" && obj.endpoint.trim() ? obj.endpoint.trim() : undefined;
			if (candidate) {
				const err = validateAnkiUrl(candidate);
				if (err) throw new Error(err);
			}
			const endpoint = candidate ?? resolveEndpoint(store.settings());
			return checkAnkiHealth(endpoint);
		}),
	);

	unregister.push(
		ctx.handle("update-settings", (raw) => {
			alive();
			const next = validateSettingsPatch(raw, store.settings());
			const snapshot = store.updateSettings(next);
			notifyState();
			return snapshot;
		}),
	);

	unregister.push(
		ctx.handle("list-sessions", () => {
			alive();
			const settings = store.settings();
			const exported = store.exported();
			const summaries = ctx.learning.listSessions();
			const result: SessionSummaryItem[] = [];

			for (const summary of summaries) {
				let items: AnkiItemRecord[] = [];
				try {
					const record = ctx.learning.getSession(summary.id);
					if (record) {
						items = extractSessionItems(record.messages, {
							chatId: record.id,
							sessionTitle: record.title,
							exported,
						});
					}
				} catch {
					continue;
				}
				const eligible = items.filter((item) => isItemAllowedBySettings(item, settings));
				const exportedCount = items.filter((item) => Boolean(item.exported)).length;
				const targetDeck = ankiDeckFor(
					{
						sourceId: `learnharness:${summary.id}:preview`,
						kind: summary.kind === "practice" ? "practice" : "lesson",
						source: summary.title,
						sessionTitle: summary.title,
					},
					settings,
				);

				result.push({
					id: summary.id,
					title: summary.title,
					kind: summary.kind,
					updatedAt: summary.updatedAt,
					totalItems: items.length,
					eligibleItems: eligible.length,
					exportedCount,
					targetDeck,
				});
			}

			result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
			return result;
		}),
	);

	unregister.push(
		ctx.handle("get-session-items", (raw) => {
			alive();
			const obj = asObject(raw);
			if (typeof obj.sessionId !== "string" || !obj.sessionId.trim()) {
				throw new Error("sessionId is required.");
			}
			const record = ctx.learning.getSession(obj.sessionId);
			if (!record) throw new Error(`Session not found: ${obj.sessionId}`);
			const settings = store.settings();
			const items = extractSessionItems(record.messages, {
				chatId: record.id,
				sessionTitle: record.title,
				exported: store.exported(),
			});
			const targetDeck = ankiDeckFor(
				{
					sourceId: `learnharness:${record.id}:preview`,
					kind: record.kind === "practice" ? "practice" : "lesson",
					source: record.title,
					sessionTitle: record.title,
				},
				settings,
			);
			return {
				sessionId: record.id,
				title: record.title,
				kind: record.kind,
				targetDeck,
				items,
			};
		}),
	);

	unregister.push(
		ctx.handle("get-node-items", (raw): NodeItemsResult => {
			alive();
			const obj = asObject(raw);
			const propositionIds = Array.isArray(obj.propositionIds)
				? obj.propositionIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
				: [];
			const includeSessionQuestions = obj.includeSessionQuestions !== false;

			if (propositionIds.length === 0) {
				return {
					selectedCount: 0,
					sessionItems: [],
					propositionItems: [],
					directMatchCount: 0,
					sessionMatchCount: 0,
				};
			}

			const graph = ctx.learning.graph();
			const summaries = ctx.learning.listSessions();
			const sessions: SessionRecordLike[] = [];
			for (const summary of summaries) {
				try {
					const record = ctx.learning.getSession(summary.id);
					if (record) {
						sessions.push({ id: record.id, title: record.title, messages: record.messages });
					}
				} catch {
					// Ignore unreadable session
				}
			}

			const resolved = resolveItemsForNodes(propositionIds, graph, sessions, {
				includeSessionQuestions,
				exported: store.exported(),
			});

			return {
				selectedCount: new Set(propositionIds).size,
				...resolved,
			};
		}),
	);

	unregister.push(
		ctx.handle("export-items", async (raw) => {
			alive();
			const obj = asObject(raw);
			if (!Array.isArray(obj.items) || obj.items.length === 0) {
				throw new Error("Select at least one item to export.");
			}
			const settings = store.settings();
			const payloads: Array<{ input: AnkiSaveInput; label?: string }> = [];
			for (const entry of obj.items) {
				if (!entry || typeof entry !== "object") continue;
				const rec = entry as Partial<AnkiItemRecord> & AnkiSaveInput;
				const prepared: AnkiSaveInput =
					typeof rec.rawQuestion === "string"
						? applySettingsToSaveInput(rec as AnkiItemRecord, settings)
						: {
								...rec,
								distractors: settings.generateDistractors ? (rec.distractors ?? []) : [],
								solution: settings.includeExplanation ? (rec.solution ?? "") : "",
							};
				payloads.push({ input: prepared, label: rec.rawQuestion ?? rec.question });
			}
			if (payloads.length === 0) throw new Error("No valid export items were provided.");
			return exportPayloadList(payloads, "manual");
		}),
	);

	unregister.push(
		ctx.handle("export-session", async (raw) => {
			alive();
			const obj = asObject(raw);
			if (typeof obj.sessionId !== "string" || !obj.sessionId.trim()) {
				throw new Error("sessionId is required.");
			}
			const record = ctx.learning.getSession(obj.sessionId);
			if (!record) throw new Error(`Session not found: ${obj.sessionId}`);
			const settings = store.settings();
			const sourceIdFilter = Array.isArray(obj.sourceIds)
				? new Set(obj.sourceIds.filter((s): s is string => typeof s === "string"))
				: null;

			const allItems = extractSessionItems(record.messages, {
				chatId: record.id,
				sessionTitle: record.title,
				exported: store.exported(),
			});
			const chosen = sourceIdFilter
				? allItems.filter((item) => sourceIdFilter.has(item.sourceId))
				: allItems.filter((item) => isItemAllowedBySettings(item, settings));

			if (chosen.length === 0) {
				throw new Error("No eligible items in this session match your current export filters.");
			}
			return exportPayloadList(
				chosen.map((item) => ({
					input: applySettingsToSaveInput(item, settings),
					label: item.rawQuestion,
				})),
				"manual",
			);
		}),
	);

	unregister.push(
		ctx.handle("retry-failed", async () => {
			alive();
			const failed = store.failedList();
			if (failed.length === 0) {
				return { saved: 0, updated: 0, failed: 0, results: [], state: store.snapshot() };
			}
			return exportPayloadList(
				failed.map((f) => ({ input: f.input, label: f.label })),
				"retry",
			);
		}),
	);

	unregister.push(
		ctx.handle("clear-failed", (raw) => {
			alive();
			const obj = asObject(raw);
			const ids = Array.isArray(obj.sourceIds)
				? obj.sourceIds.filter((s): s is string => typeof s === "string")
				: undefined;
			const snapshot = store.clearFailed(ids);
			notifyState();
			return snapshot;
		}),
	);

	return () => {
		disposed = true;
		unsubscribeEvents();
		for (const fn of unregister) fn();
	};
}
