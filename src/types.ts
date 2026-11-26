import type { AnkiSettings } from "./settings.ts";

export type AnkiItemKind = "lesson" | "practice" | "proposition";
export type AnkiItemCategory = "quiz" | "explain" | "practice" | "proposition";
export type AnkiAutoSaveKind = "correct" | "incorrect" | "explain";

export type AnkiItemOutcome =
	| "correct"
	| "incorrect"
	| "answered"
	| "solved"
	| "solvedWithHints"
	| "surrendered"
	| "movedOn"
	| "dismissed"
	| "pending"
	| "proposition";

export type NodeMatchReason = "direct-target" | "session-provenance" | "proposition";

export interface AnkiQuestionCandidate {
	answer: string;
	sourceId: string;
	mode: string;
	targets: string[];
	index: number;
}

export type AnkiQuestionBank = AnkiQuestionCandidate[];

/** Wire payload saved into AnkiConnect. */
export interface AnkiSaveInput {
	sourceId: string;
	kind: AnkiItemKind;
	question: string;
	options: string[];
	distractors: string[];
	answer: string;
	correctAnswers: string[];
	solution: string;
	source: string;
	sessionTitle?: string;
	mode?: string;
	targets: string[];
}

export interface ExportReceipt {
	noteId: number;
	deck: string;
	updatedAt: string;
}

export interface AnkiItemRecord extends AnkiSaveInput {
	category: AnkiItemCategory;
	toolName: string;
	chatId?: string;
	rawQuestion: string;
	details?: string;
	outcome: AnkiItemOutcome;
	outcomeAt?: number;
	autoSaveKey?: string;
	autoSaveKind: AnkiAutoSaveKind | null;
	nodeId?: string;
	nodeName?: string;
	nodeMatchReason?: NodeMatchReason;
	exported?: ExportReceipt;
}

export interface LogEntry {
	id: string;
	at: string;
	sourceId: string;
	label: string;
	deck: string;
	trigger: "manual" | "auto" | "retry";
	status: "saved" | "updated" | "error";
	noteId?: number;
	error?: string;
}

export interface FailedAutoSave {
	sourceId: string;
	label: string;
	error: string;
	at: string;
	input: AnkiSaveInput;
}

export interface PluginStateSnapshot {
	revision: number;
	settings: AnkiSettings;
	exported: Record<string, ExportReceipt>;
	recentLog: LogEntry[];
	failedAutoSaves: FailedAutoSave[];
}

export interface HealthCheckResult {
	ok: boolean;
	endpoint: string;
	version?: number;
	deckCount?: number;
	error?: string;
}

export interface SessionSummaryItem {
	id: string;
	title: string;
	kind: "teach" | "practice";
	updatedAt: string;
	totalItems: number;
	eligibleItems: number;
	exportedCount: number;
	targetDeck: string;
}

export interface BatchExportItemResult {
	sourceId: string;
	ok: boolean;
	updated?: boolean;
	noteId?: number;
	deck?: string;
	error?: string;
}

export interface BatchExportResult {
	saved: number;
	updated: number;
	failed: number;
	results: BatchExportItemResult[];
	state: PluginStateSnapshot;
}

export interface NodeItemsResult {
	selectedCount: number;
	sessionItems: AnkiItemRecord[];
	propositionItems: AnkiItemRecord[];
	directMatchCount: number;
	sessionMatchCount: number;
}
