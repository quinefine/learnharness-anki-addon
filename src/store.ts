import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DEFAULT_SETTINGS, normalizeSettings, type AnkiSettings } from "./settings.ts";
import type { ExportReceipt, FailedAutoSave, LogEntry, PluginStateSnapshot } from "./types.ts";

const STORE_VERSION = 1;
const MAX_LOG_ENTRIES = 60;

interface StoredData {
	version: number;
	revision: number;
	settings: AnkiSettings;
	exported: Record<string, ExportReceipt>;
	recentLog: LogEntry[];
	failedAutoSaves: Record<string, FailedAutoSave>;
}

function emptyStore(): StoredData {
	return {
		version: STORE_VERSION,
		revision: 1,
		settings: { ...DEFAULT_SETTINGS },
		exported: {},
		recentLog: [],
		failedAutoSaves: {},
	};
}

function parseStored(raw: unknown): StoredData {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("Anki Export state file is corrupted.");
	}
	const obj = raw as Record<string, unknown>;
	const version = obj.version;
	if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
		throw new Error("Anki Export state file has an invalid schema version.");
	}
	if (version > STORE_VERSION) {
		throw new Error(
			`Anki Export state file uses newer format v${version} (this plugin supports v${STORE_VERSION}). Update the plugin before continuing.`,
		);
	}
	const revision = typeof obj.revision === "number" && Number.isSafeInteger(obj.revision) && obj.revision >= 1 ? obj.revision : 1;
	const settings = normalizeSettings(obj.settings);

	const exported: Record<string, ExportReceipt> = {};
	if (obj.exported && typeof obj.exported === "object" && !Array.isArray(obj.exported)) {
		for (const [key, value] of Object.entries(obj.exported as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const rec = value as Record<string, unknown>;
			if (typeof rec.noteId === "number" && typeof rec.deck === "string" && typeof rec.updatedAt === "string") {
				exported[key] = { noteId: rec.noteId, deck: rec.deck, updatedAt: rec.updatedAt };
			}
		}
	}

	const recentLog: LogEntry[] = [];
	if (Array.isArray(obj.recentLog)) {
		for (const entry of obj.recentLog.slice(0, MAX_LOG_ENTRIES)) {
			if (!entry || typeof entry !== "object") continue;
			const row = entry as Record<string, unknown>;
			if (
				typeof row.id === "string" &&
				typeof row.at === "string" &&
				typeof row.sourceId === "string" &&
				typeof row.label === "string" &&
				typeof row.deck === "string" &&
				(row.trigger === "manual" || row.trigger === "auto" || row.trigger === "retry") &&
				(row.status === "saved" || row.status === "updated" || row.status === "error")
			) {
				recentLog.push({
					id: row.id,
					at: row.at,
					sourceId: row.sourceId,
					label: row.label,
					deck: row.deck,
					trigger: row.trigger,
					status: row.status,
					...(typeof row.noteId === "number" ? { noteId: row.noteId } : {}),
					...(typeof row.error === "string" ? { error: row.error } : {}),
				});
			}
		}
	}

	const failedAutoSaves: Record<string, FailedAutoSave> = {};
	if (obj.failedAutoSaves && typeof obj.failedAutoSaves === "object" && !Array.isArray(obj.failedAutoSaves)) {
		for (const [key, value] of Object.entries(obj.failedAutoSaves as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const rec = value as Record<string, unknown>;
			if (
				typeof rec.sourceId === "string" &&
				typeof rec.label === "string" &&
				typeof rec.error === "string" &&
				typeof rec.at === "string" &&
				rec.input &&
				typeof rec.input === "object"
			) {
				failedAutoSaves[key] = rec as unknown as FailedAutoSave;
			}
		}
	}

	return { version: STORE_VERSION, revision, settings, exported, recentLog, failedAutoSaves };
}

export interface AnkiStore {
	snapshot(): PluginStateSnapshot;
	settings(): AnkiSettings;
	exported(): Readonly<Record<string, ExportReceipt>>;
	failedList(): FailedAutoSave[];
	updateSettings(next: AnkiSettings): PluginStateSnapshot;
	recordSuccess(entry: {
		sourceId: string;
		label: string;
		noteId: number;
		deck: string;
		updated: boolean;
		trigger: "manual" | "auto" | "retry";
	}): PluginStateSnapshot;
	recordFailure(entry: {
		sourceId: string;
		label: string;
		deck: string;
		error: string;
		trigger: "manual" | "auto" | "retry";
		queueFailedAutoSave?: FailedAutoSave["input"];
	}): PluginStateSnapshot;
	clearFailed(sourceIds?: readonly string[]): PluginStateSnapshot;
}

export function openStore(dataDirectory: string): AnkiStore {
	const file = path.join(dataDirectory, "state.json");
	let state: StoredData;

	if (fs.existsSync(file)) {
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		state = parseStored(raw);
	} else {
		state = emptyStore();
	}

	const persist = () => {
		fs.mkdirSync(dataDirectory, { recursive: true });
		const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
		fs.renameSync(tmp, file);
	};

	const toSnapshot = (): PluginStateSnapshot => ({
		revision: state.revision,
		settings: { ...state.settings },
		exported: { ...state.exported },
		recentLog: state.recentLog.map((e) => ({ ...e })),
		failedAutoSaves: Object.values(state.failedAutoSaves).map((f) => ({ ...f })),
	});

	const pushLog = (entry: Omit<LogEntry, "id" | "at">) => {
		const row: LogEntry = {
			id: randomUUID(),
			at: new Date().toISOString(),
			...entry,
		};
		state.recentLog = [row, ...state.recentLog].slice(0, MAX_LOG_ENTRIES);
	};

	return {
		snapshot: toSnapshot,
		settings: () => ({ ...state.settings }),
		exported: () => state.exported,
		failedList: () => Object.values(state.failedAutoSaves),
		updateSettings(next) {
			state.settings = { ...next };
			state.revision += 1;
			persist();
			return toSnapshot();
		},
		recordSuccess({ sourceId, label, noteId, deck, updated, trigger }) {
			state.exported[sourceId] = { noteId, deck, updatedAt: new Date().toISOString() };
			delete state.failedAutoSaves[sourceId];
			pushLog({
				sourceId,
				label,
				deck,
				trigger,
				status: updated ? "updated" : "saved",
				noteId,
			});
			state.revision += 1;
			persist();
			return toSnapshot();
		},
		recordFailure({ sourceId, label, deck, error, trigger, queueFailedAutoSave }) {
			if (queueFailedAutoSave) {
				state.failedAutoSaves[sourceId] = {
					sourceId,
					label,
					error,
					at: new Date().toISOString(),
					input: queueFailedAutoSave,
				};
			}
			pushLog({
				sourceId,
				label,
				deck,
				trigger,
				status: "error",
				error,
			});
			state.revision += 1;
			persist();
			return toSnapshot();
		},
		clearFailed(sourceIds) {
			if (!sourceIds) {
				state.failedAutoSaves = {};
			} else {
				for (const id of sourceIds) delete state.failedAutoSaves[id];
			}
			state.revision += 1;
			persist();
			return toSnapshot();
		},
	};
}
