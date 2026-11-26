import { z } from "zod";
import { ANKI_TEMPLATE_VERSION, BACK, CSS, FRONT } from "./anki-card-template.ts";
import { renderAnkiMarkdown } from "./anki-markdown.ts";
import { ankiOptionEligible } from "./extract.ts";
import { DEFAULT_SETTINGS, type AnkiSettings } from "./settings.ts";
import type { AnkiSaveInput, HealthCheckResult } from "./types.ts";

export const ANKI_MODEL = "LearnHarness Practice";
export const ANKI_DECK = "LearnHarness";
const FIELDS = ["Question", "Options", "Answer", "Solution", "Source", "SourceId", "Mode", "Targets"] as const;

export function deckComponent(value: string): string {
	const cleaned = value
		.replace(/\s*::+\s*/g, ":")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^:+|:+$/g, "")
		.trim();
	return cleaned || "Untitled session";
}

export function ankiDeckFor(
	input: Pick<AnkiSaveInput, "sourceId" | "kind" | "source" | "sessionTitle">,
	settings: Pick<AnkiSettings, "rootDeck" | "deckGrouping"> = DEFAULT_SETTINGS,
	lookupTitle?: (chatId: string) => string | undefined,
): string {
	const root = deckComponent(settings.rootDeck || ANKI_DECK);
	if (settings.deckGrouping === "flat") return root;
	if (settings.deckGrouping === "kind") {
		const bucket = input.kind === "practice" ? "Practice" : input.kind === "proposition" ? "Graph" : "Lessons";
		return `${root}::${bucket}`;
	}
	const chatId = /^learnharness:([A-Za-z0-9_-]+):/.exec(input.sourceId)?.[1];
	const resolvedTitle =
		(chatId && chatId !== "node" && lookupTitle ? lookupTitle(chatId) : undefined) ??
		input.sessionTitle ??
		input.source;
	return `${root}::${deckComponent(resolvedTitle)}`;
}

export const ankiSaveSchema = z.object({
	sourceId: z.string().trim().min(3).max(500),
	kind: z.enum(["lesson", "practice", "proposition"]),
	question: z.string().trim().min(1).max(100_000),
	options: z.array(z.string().trim().min(1).max(10_000)).max(20).default([]),
	distractors: z.array(z.string().trim().min(1).max(10_000)).max(100).default([]),
	answer: z.string().trim().min(1).max(100_000),
	correctAnswers: z.array(z.string().trim().min(1).max(10_000)).max(20).default([]),
	solution: z.string().trim().max(100_000).default(""),
	source: z.string().trim().min(1).max(500),
	sessionTitle: z.string().trim().max(500).optional(),
	mode: z.string().trim().max(100).optional(),
	targets: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
});

export type AnkiSaveResult = { noteId: number; updated: boolean; deck: string; model: string };

export class AnkiConnectError extends Error {
	constructor(message: string, readonly causeValue?: unknown) {
		super(message);
		this.name = "AnkiConnectError";
	}
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function plainHtml(text: string): string {
	return escapeHtml(text).replace(/\r\n?/g, "\n").replace(/\n/g, "<br>");
}

function optionKey(text: string): string {
	return text.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function nearDuplicate(a: string, b: string): boolean {
	const left = optionKey(a);
	const right = optionKey(b);
	if (left === right) return true;
	const [short, long] = left.length <= right.length ? [left, right] : [right, left];
	return short.length >= 2 && long.includes(short);
}

export function optionModel(input: AnkiSaveInput): {
	v: 1;
	options: string[];
	correct: string[];
	multi: boolean;
	optionHtml: Record<string, string>;
} {
	const correct: string[] = [];
	for (const answer of input.correctAnswers.length ? input.correctAnswers : [input.answer]) {
		const text = answer.trim();
		if (text && !correct.some((existing) => optionKey(existing) === optionKey(text))) correct.push(text);
	}
	const correctKeys = new Set(correct.map(optionKey));
	const options: string[] = [];
	const add = (label: string, isCorrect: boolean) => {
		const text = label.trim();
		if (!text || options.some((option) => optionKey(option) === optionKey(text))) return;
		if (!isCorrect && (correctKeys.has(optionKey(text)) || options.some((option) => nearDuplicate(option, text)))) return;
		options.push(text);
	};
	for (const option of input.options) add(option, correctKeys.has(optionKey(option)));
	const canGenerate = correct.every(ankiOptionEligible);
	if (input.options.length > 0 || (canGenerate && input.distractors.length > 0)) {
		for (const answer of correct) add(answer, true);
	}
	if (canGenerate) {
		for (const candidate of input.distractors) {
			if (options.length >= 4) break;
			add(candidate, false);
		}
	}
	const optionHtml = Object.fromEntries(options.map((label) => [label, renderAnkiMarkdown(label)]));
	return { v: 1, options, correct, multi: correct.length > 1 && options.length > 1, optionHtml };
}

export function optionsData(input: AnkiSaveInput): string {
	const model = optionModel(input);
	if (model.options.length === 0) return "";
	return JSON.stringify(model)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

export function noteFields(input: AnkiSaveInput): Record<(typeof FIELDS)[number], string> {
	return {
		Question: renderAnkiMarkdown(input.question),
		Options: optionsData(input),
		Answer: renderAnkiMarkdown(input.answer),
		Solution: renderAnkiMarkdown(input.solution),
		Source: plainHtml(input.source),
		SourceId: input.sourceId,
		Mode: plainHtml(input.mode ?? input.kind),
		Targets: plainHtml(input.targets.join(", ")),
	};
}

type Envelope = { result: unknown; error: string | null };

export function resolveEndpoint(settings?: Pick<AnkiSettings, "ankiConnectUrl">): string {
	const configured = settings?.ankiConnectUrl?.trim();
	if (configured) return configured;
	return process.env.ANKI_CONNECT_URL?.trim() || DEFAULT_SETTINGS.ankiConnectUrl;
}

export async function ankiCall<T>(
	action: string,
	params: Record<string, unknown> = {},
	endpoint = resolveEndpoint(),
	timeoutMs = 6000,
): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action, version: 6, params }),
			signal: controller.signal,
		});
		if (!response.ok) throw new AnkiConnectError(`AnkiConnect returned HTTP ${response.status}`);
		const body = (await response.json()) as Envelope;
		if (body.error) throw new AnkiConnectError(body.error);
		return body.result as T;
	} catch (error) {
		if (error instanceof AnkiConnectError) throw error;
		throw new AnkiConnectError(`Cannot reach AnkiConnect at ${endpoint}. Open Anki with AnkiConnect enabled.`, error);
	} finally {
		clearTimeout(timer);
	}
}

export async function checkAnkiHealth(endpoint = resolveEndpoint()): Promise<HealthCheckResult> {
	try {
		const version = await ankiCall<number>("version", {}, endpoint, 4000);
		if (typeof version !== "number" || version < 6) {
			return { ok: false, endpoint, error: `Unsupported AnkiConnect version (${String(version)}). Version 6 or newer is required.` };
		}
		const decks = await ankiCall<string[]>("deckNames", {}, endpoint, 4000);
		return { ok: true, endpoint, version, deckCount: Array.isArray(decks) ? decks.length : 0 };
	} catch (error) {
		return {
			ok: false,
			endpoint,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

const modelEnsures = new Map<string, Promise<void>>();

async function ensureDeckAndModel(endpoint: string, deck: string): Promise<void> {
	await ankiCall("createDeck", { deck }, endpoint);
	const current = modelEnsures.get(endpoint);
	if (current) {
		await current;
		return;
	}
	const run = (async () => {
		const names = await ankiCall<string[]>("modelNames", {}, endpoint);
		if (!names.includes(ANKI_MODEL)) {
			await ankiCall(
				"createModel",
				{
					modelName: ANKI_MODEL,
					inOrderFields: [...FIELDS],
					css: CSS,
					cardTemplates: [{ Name: "Question → Answer", Front: FRONT, Back: BACK }],
				},
				endpoint,
			);
			return;
		}
		const templates = await ankiCall<Record<string, { Front: string; Back: string }>>(
			"modelTemplates",
			{ modelName: ANKI_MODEL },
			endpoint,
		);
		const styling = await ankiCall<{ css: string }>("modelStyling", { modelName: ANKI_MODEL }, endpoint);
		const existingTemplate = templates["Question → Answer"];
		let templateUpdated = false;
		let stylingUpdated = false;
		try {
			if (!existingTemplate?.Front.includes(ANKI_TEMPLATE_VERSION)) {
				await ankiCall(
					"updateModelTemplates",
					{
						model: { name: ANKI_MODEL, templates: { "Question → Answer": { Front: FRONT, Back: BACK } } },
					},
					endpoint,
				);
				templateUpdated = true;
			}
			if (!styling.css.includes(ANKI_TEMPLATE_VERSION)) {
				await ankiCall("updateModelStyling", { model: { name: ANKI_MODEL, css: CSS } }, endpoint);
				stylingUpdated = true;
			}
		} catch (error) {
			const rollbacks: Promise<unknown>[] = [];
			if (templateUpdated && existingTemplate) {
				rollbacks.push(
					ankiCall(
						"updateModelTemplates",
						{
							model: { name: ANKI_MODEL, templates: { "Question → Answer": existingTemplate } },
						},
						endpoint,
					),
				);
			}
			if (stylingUpdated) {
				rollbacks.push(ankiCall("updateModelStyling", { model: { name: ANKI_MODEL, css: styling.css } }, endpoint));
			}
			await Promise.allSettled(rollbacks);
			throw error;
		}
	})();
	let tracked: Promise<void>;
	tracked = run.finally(() => {
		if (modelEnsures.get(endpoint) === tracked) modelEnsures.delete(endpoint);
	});
	modelEnsures.set(endpoint, tracked);
	await tracked;
}

function tag(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9_:-]+/g, "_").replace(/^_+|_+$/g, "") || "untagged";
}

function sourceQuery(sourceId: string): string {
	return `SourceId:"${sourceId.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export interface SaveToAnkiOptions {
	settings?: AnkiSettings;
	endpoint?: string;
	lookupTitle?: (chatId: string) => string | undefined;
}

async function saveToAnkiUnlocked(valid: AnkiSaveInput, options: SaveToAnkiOptions): Promise<AnkiSaveResult> {
	const settings = options.settings ?? DEFAULT_SETTINGS;
	const endpoint = options.endpoint ?? resolveEndpoint(settings);
	const deck = ankiDeckFor(valid, settings, options.lookupTitle);
	await ensureDeckAndModel(endpoint, deck);
	const fields = noteFields(valid);
	const existing = await ankiCall<number[]>("findNotes", { query: sourceQuery(valid.sourceId) }, endpoint);
	const tags = settings.includeTags
		? [
				"learnharness",
				`kind-${tag(valid.kind)}`,
				`mode-${tag(valid.mode ?? valid.kind)}`,
				...valid.targets.map((target) => `target-${tag(target)}`),
			]
		: [];

	if (existing.length > 1) {
		throw new AnkiConnectError(`Multiple Anki notes have SourceId ${JSON.stringify(valid.sourceId)}; save stopped`);
	}
	if (existing.length === 1) {
		await ankiCall("updateNoteFields", { note: { id: existing[0], fields } }, endpoint);
		await ankiCall("updateNoteTags", { note: existing[0], tags }, endpoint);
		const cards = await ankiCall<number[]>("findCards", { query: sourceQuery(valid.sourceId) }, endpoint);
		if (cards.length > 0) await ankiCall("changeDeck", { cards, deck }, endpoint);
		return { noteId: existing[0]!, updated: true, deck, model: ANKI_MODEL };
	}
	const noteId = await ankiCall<number>(
		"addNote",
		{
			note: {
				deckName: deck,
				modelName: ANKI_MODEL,
				fields,
				tags,
				options: { allowDuplicate: true },
			},
		},
		endpoint,
	);
	if (!noteId) throw new AnkiConnectError("Anki refused the note without returning an id");
	return { noteId, updated: false, deck, model: ANKI_MODEL };
}

const sourceQueues = new Map<string, Promise<AnkiSaveResult>>();

export async function saveToAnki(input: AnkiSaveInput, options: SaveToAnkiOptions = {}): Promise<AnkiSaveResult> {
	const valid = ankiSaveSchema.parse(input);
	const endpoint = options.endpoint ?? resolveEndpoint(options.settings);
	const key = `${endpoint}\0${valid.sourceId}`;
	const previous = sourceQueues.get(key) ?? Promise.resolve();
	const run = previous.catch(() => undefined).then(() => saveToAnkiUnlocked(valid, { ...options, endpoint }));
	let tracked: Promise<AnkiSaveResult>;
	tracked = run.finally(() => {
		if (sourceQueues.get(key) === tracked) sourceQueues.delete(key);
	});
	sourceQueues.set(key, tracked);
	return tracked;
}
