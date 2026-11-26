export type DeckGrouping = "session" | "flat" | "kind";

export interface AnkiSettings {
	ankiConnectUrl: string;
	rootDeck: string;
	deckGrouping: DeckGrouping;
	autoSaveCorrect: boolean;
	autoSaveIncorrect: boolean;
	autoSaveExplain: boolean;
	includeQuiz: boolean;
	includeExplain: boolean;
	includePractice: boolean;
	generateDistractors: boolean;
	includeExplanation: boolean;
	includeDetails: boolean;
	includeTags: boolean;
}

export const DEFAULT_SETTINGS: AnkiSettings = {
	ankiConnectUrl: "http://127.0.0.1:8765",
	rootDeck: "LearnHarness",
	deckGrouping: "session",
	autoSaveCorrect: false,
	autoSaveIncorrect: false,
	autoSaveExplain: false,
	includeQuiz: true,
	includeExplain: true,
	includePractice: true,
	generateDistractors: true,
	includeExplanation: true,
	includeDetails: true,
	includeTags: true,
};

export const DECK_GROUPING_OPTIONS: Array<{ value: DeckGrouping; label: string }> = [
	{ value: "session", label: "By session (Root::Session)" },
	{ value: "flat", label: "Flat (Root deck only)" },
	{ value: "kind", label: "By type (Root::Lessons / Practice / Graph)" },
];

export function validateAnkiUrl(value: string): string | undefined {
	const trimmed = value.trim();
	if (!trimmed) return "Enter an AnkiConnect URL (default http://127.0.0.1:8765).";
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return "Enter a valid http:// or https:// URL.";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return "AnkiConnect URL must start with http:// or https://.";
	}
	return undefined;
}

export function validateRootDeck(value: string): string | undefined {
	const trimmed = value.trim();
	if (!trimmed) return "Deck name cannot be empty.";
	if (trimmed.length > 120) return "Deck name must be 120 characters or shorter.";
	if (/[\r\n\t]/.test(trimmed)) return "Deck name must be a single line.";
	return undefined;
}

export function normalizeSettings(raw: unknown): AnkiSettings {
	const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const url = typeof obj.ankiConnectUrl === "string" && !validateAnkiUrl(obj.ankiConnectUrl)
		? obj.ankiConnectUrl.trim()
		: DEFAULT_SETTINGS.ankiConnectUrl;
	const rootDeck = typeof obj.rootDeck === "string" && !validateRootDeck(obj.rootDeck)
		? obj.rootDeck.trim()
		: DEFAULT_SETTINGS.rootDeck;
	const deckGrouping: DeckGrouping =
		obj.deckGrouping === "session" || obj.deckGrouping === "flat" || obj.deckGrouping === "kind"
			? obj.deckGrouping
			: DEFAULT_SETTINGS.deckGrouping;

	const bool = (key: keyof AnkiSettings, fallback: boolean): boolean =>
		typeof obj[key] === "boolean" ? (obj[key] as boolean) : fallback;

	return {
		ankiConnectUrl: url,
		rootDeck,
		deckGrouping,
		autoSaveCorrect: bool("autoSaveCorrect", DEFAULT_SETTINGS.autoSaveCorrect),
		autoSaveIncorrect: bool("autoSaveIncorrect", DEFAULT_SETTINGS.autoSaveIncorrect),
		autoSaveExplain: bool("autoSaveExplain", DEFAULT_SETTINGS.autoSaveExplain),
		includeQuiz: bool("includeQuiz", DEFAULT_SETTINGS.includeQuiz),
		includeExplain: bool("includeExplain", DEFAULT_SETTINGS.includeExplain),
		includePractice: bool("includePractice", DEFAULT_SETTINGS.includePractice),
		generateDistractors: bool("generateDistractors", DEFAULT_SETTINGS.generateDistractors),
		includeExplanation: bool("includeExplanation", DEFAULT_SETTINGS.includeExplanation),
		includeDetails: bool("includeDetails", DEFAULT_SETTINGS.includeDetails),
		includeTags: bool("includeTags", DEFAULT_SETTINGS.includeTags),
	};
}

const ALLOWED_KEYS = new Set<string>(Object.keys(DEFAULT_SETTINGS));

export function validateSettingsPatch(patch: unknown, current: AnkiSettings): AnkiSettings {
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
		throw new Error("Settings update must be an object.");
	}
	const record = patch as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!ALLOWED_KEYS.has(key)) {
			throw new Error(`Unknown setting: ${key}`);
		}
	}

	const next: AnkiSettings = { ...current };

	if ("ankiConnectUrl" in record) {
		if (typeof record.ankiConnectUrl !== "string") throw new Error("AnkiConnect URL must be text.");
		const err = validateAnkiUrl(record.ankiConnectUrl);
		if (err) throw new Error(err);
		next.ankiConnectUrl = record.ankiConnectUrl.trim();
	}

	if ("rootDeck" in record) {
		if (typeof record.rootDeck !== "string") throw new Error("Root deck must be text.");
		const err = validateRootDeck(record.rootDeck);
		if (err) throw new Error(err);
		next.rootDeck = record.rootDeck.trim();
	}

	if ("deckGrouping" in record) {
		if (record.deckGrouping !== "session" && record.deckGrouping !== "flat" && record.deckGrouping !== "kind") {
			throw new Error("Deck grouping must be session, flat, or kind.");
		}
		next.deckGrouping = record.deckGrouping;
	}

	const boolKeys = [
		"autoSaveCorrect",
		"autoSaveIncorrect",
		"autoSaveExplain",
		"includeQuiz",
		"includeExplain",
		"includePractice",
		"generateDistractors",
		"includeExplanation",
		"includeDetails",
		"includeTags",
	] as const;

	for (const key of boolKeys) {
		if (key in record) {
			if (typeof record[key] !== "boolean") throw new Error(`Setting ${key} must be a boolean.`);
			next[key] = record[key];
		}
	}

	return next;
}
