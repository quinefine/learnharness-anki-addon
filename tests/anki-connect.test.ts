import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { ANKI_MODEL, ankiDeckFor, checkAnkiHealth, noteFields, saveToAnki } from "../src/anki-connect.ts";
import { ANKI_TEMPLATE_VERSION } from "../src/anki-card-template.ts";
import { renderAnkiMarkdown } from "../src/anki-markdown.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";

interface MockAnkiState {
	decks: Set<string>;
	models: Map<string, { front: string; back: string; css: string }>;
	notes: Map<number, { deck: string; fields: Record<string, string>; tags: string[] }>;
	nextId: number;
	calls: Array<{ action: string; params: Record<string, unknown> }>;
}

async function withMockAnki(run: (endpoint: string, state: MockAnkiState) => Promise<void>) {
	const state: MockAnkiState = {
		decks: new Set(["Default"]),
		models: new Map(),
		notes: new Map(),
		nextId: 100,
		calls: [],
	};
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			action: string;
			params: Record<string, unknown>;
		};
		state.calls.push({ action: body.action, params: body.params });

		let result: unknown = null;
		switch (body.action) {
			case "version":
				result = 6;
				break;
			case "deckNames":
				result = [...state.decks];
				break;
			case "createDeck":
				state.decks.add(String(body.params.deck));
				result = 1;
				break;
			case "modelNames":
				result = [...state.models.keys()];
				break;
			case "createModel": {
				const tmpl = (body.params.cardTemplates as Array<{ Front: string; Back: string }>)[0]!;
				state.models.set(String(body.params.modelName), {
					front: tmpl.Front,
					back: tmpl.Back,
					css: String(body.params.css),
				});
				result = {};
				break;
			}
			case "modelTemplates": {
				const m = state.models.get(String(body.params.modelName));
				result = m ? { "Question → Answer": { Front: m.front, Back: m.back } } : {};
				break;
			}
			case "modelStyling": {
				const m = state.models.get(String(body.params.modelName));
				result = { css: m?.css ?? "" };
				break;
			}
			case "findNotes":
			case "findCards": {
				const query = String(body.params.query ?? "");
				const match = /^SourceId:"(.*)"$/.exec(query)?.[1]?.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
				result = [...state.notes.entries()]
					.filter(([, n]) => n.fields.SourceId === match)
					.map(([id]) => id);
				break;
			}
			case "addNote": {
				const note = body.params.note as { deckName: string; fields: Record<string, string>; tags: string[] };
				const id = state.nextId++;
				state.notes.set(id, { deck: note.deckName, fields: note.fields, tags: note.tags });
				result = id;
				break;
			}
			case "updateNoteFields": {
				const note = body.params.note as { id: number; fields: Record<string, string> };
				const existing = state.notes.get(note.id);
				if (existing) existing.fields = note.fields;
				result = null;
				break;
			}
			case "updateNoteTags": {
				const existing = state.notes.get(Number(body.params.note));
				if (existing) existing.tags = body.params.tags as string[];
				result = null;
				break;
			}
			case "changeDeck": {
				const deck = String(body.params.deck);
				for (const id of body.params.cards as number[]) {
					const existing = state.notes.get(id);
					if (existing) existing.deck = deck;
				}
				result = null;
				break;
			}
		}

		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ result, error: null }));
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Failed to bind mock Anki server");
	const endpoint = `http://127.0.0.1:${address.port}`;
	try {
		await run(endpoint, state);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

test("renders KaTeX math, Shiki syntax highlighting, and sanitized HTML", () => {
	const html = renderAnkiMarkdown(
		"Inline $x^2 + 1$ and code:\n\n```ts\nconst answer: number = 42;\n```\n\n<script>alert(1)</script>",
	);
	assert.match(html, /katex/);
	assert.match(html, /data-streamdown="code-block"/);
	assert.match(html, /data-line-number="1"/);
	assert.doesNotMatch(html, /<script>/i);
});

test("computes deck grouping modes accurately", () => {
	const input = {
		sourceId: "learnharness:c1:t1",
		kind: "lesson" as const,
		source: "Old Title",
		sessionTitle: "Linear Algebra",
	};
	assert.equal(ankiDeckFor(input, { rootDeck: "LearnHarness", deckGrouping: "session" }), "LearnHarness::Linear Algebra");
	assert.equal(ankiDeckFor(input, { rootDeck: "Study", deckGrouping: "flat" }), "Study");
	assert.equal(ankiDeckFor(input, { rootDeck: "Study", deckGrouping: "kind" }), "Study::Lessons");
	assert.equal(
		ankiDeckFor({ ...input, kind: "practice" }, { rootDeck: "Study", deckGrouping: "kind" }),
		"Study::Practice",
	);
});

test("saveToAnki creates deck/model, deduplicates by SourceId, and moves cards on session rename", async () => {
	await withMockAnki(async (endpoint, state) => {
		const health = await checkAnkiHealth(endpoint);
		assert.equal(health.ok, true);
		assert.equal(health.version, 6);

		const payload = {
			sourceId: "learnharness:chat1:call1",
			kind: "lesson" as const,
			question: "What is $2^3$?",
			options: ["6", "8", "9"],
			distractors: [],
			answer: "8",
			correctAnswers: ["8"],
			solution: "$2 \\times 2 \\times 2 = 8$",
			source: "Powers",
			sessionTitle: "Powers",
			mode: "check",
			targets: ["exponents"],
		};

		const first = await saveToAnki(payload, {
			endpoint,
			settings: { ...DEFAULT_SETTINGS, ankiConnectUrl: endpoint },
		});
		assert.equal(first.updated, false);
		assert.equal(first.deck, "LearnHarness::Powers");
		assert.equal(first.model, ANKI_MODEL);
		assert.equal(state.models.get(ANKI_MODEL)?.front.includes(ANKI_TEMPLATE_VERSION), true);
		assert.deepEqual(state.notes.get(first.noteId)?.tags, [
			"learnharness",
			"kind-lesson",
			"mode-check",
			"target-exponents",
		]);

		// Rename session and re-save with tags disabled
		const second = await saveToAnki(
			{ ...payload, sessionTitle: "Exponents Renamed" },
			{
				endpoint,
				settings: { ...DEFAULT_SETTINGS, ankiConnectUrl: endpoint, includeTags: false },
			},
		);
		assert.equal(second.updated, true);
		assert.equal(second.noteId, first.noteId);
		assert.equal(second.deck, "LearnHarness::Exponents Renamed");
		assert.equal(state.notes.get(first.noteId)?.deck, "LearnHarness::Exponents Renamed");
		assert.deepEqual(state.notes.get(first.noteId)?.tags, []);
	});
});

test("noteFields escapes Options JSON safely for inline script tags", () => {
	const fields = noteFields({
		sourceId: "learnharness:c1:t2",
		kind: "lesson",
		question: "Compare `a < b`",
		options: ["</script><img onerror=1>", "a < b"],
		distractors: [],
		answer: "a < b",
		correctAnswers: ["a < b"],
		solution: "",
		source: "Test",
		targets: [],
	});
	assert.doesNotMatch(fields.Options, /<\/script>/i);
	assert.match(fields.Options, /\\u003c/);
});
