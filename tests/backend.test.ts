import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ChatRecord, GraphSnapshot, PluginBackendContext } from "learnharness-plugin-api";
type ServerEvent = Parameters<Parameters<PluginBackendContext["events"]["on"]>[0]>[0];
import { activate } from "../src/backend.ts";
import type { BatchExportResult, PluginStateSnapshot } from "../src/types.ts";

async function startAnkiStub() {
	let failNext = false;
	const savedNotes = new Map<number, { deck: string; fields: Record<string, string>; tags: string[] }>();
	let nextId = 1;
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			action: string;
			params: Record<string, unknown>;
		};
		if (failNext) {
			res.writeHead(500);
			res.end("offline");
			return;
		}
		let result: unknown = null;
		if (body.action === "version") result = 6;
		else if (body.action === "deckNames") result = ["Default"];
		else if (body.action === "createDeck") result = 1;
		else if (body.action === "modelNames") result = [];
		else if (body.action === "createModel") result = {};
		else if (body.action === "findNotes" || body.action === "findCards") {
			const match = /^SourceId:"(.*)"$/.exec(String(body.params.query ?? ""))?.[1];
			result = [...savedNotes.entries()].filter(([, n]) => n.fields.SourceId === match).map(([id]) => id);
		} else if (body.action === "addNote") {
			const note = body.params.note as { deckName: string; fields: Record<string, string>; tags: string[] };
			const id = nextId++;
			savedNotes.set(id, { deck: note.deckName, fields: note.fields, tags: note.tags });
			result = id;
		} else if (body.action === "updateNoteFields") {
			const note = body.params.note as { id: number; fields: Record<string, string> };
			const ex = savedNotes.get(note.id);
			if (ex) ex.fields = note.fields;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ result, error: null }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address() as { port: number };
	return {
		endpoint: `http://127.0.0.1:${addr.port}`,
		savedNotes,
		setFail(v: boolean) {
			failNext = v;
		},
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

function makeMockBackendContext(dataDirectory: string, sessions: Map<string, ChatRecord>, graph: GraphSnapshot) {
	const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
	const listeners = new Set<(event: ServerEvent) => void>();
	const emitted: Array<{ topic: string; data?: unknown }> = [];
	const controller = new AbortController();

	const ctx = {
		manifest: { apiVersion: 1 as const, id: "anki-export", name: "Anki Export", version: "1.0.0", minAppVersion: "0.7.0" },
		directory: dataDirectory,
		dataDirectory,
		signal: controller.signal,
		cleanup: () => undefined,
		learning: {
			directory: dataDirectory,
			listSessions: () =>
				[...sessions.values()].map((s) => ({
					id: s.id,
					title: s.title,
					kind: s.kind,
					createdAt: s.createdAt,
					updatedAt: s.updatedAt,
					busy: false,
					compacting: false,
				})),
			getSession: (id: string) => sessions.get(id) ?? null,
			graph: () => graph,
			readGraphFile: () => {
				throw new Error("unused");
			},
		},
		handle(name: string, fn: (input: unknown) => unknown | Promise<unknown>) {
			handlers.set(name, fn);
			return () => handlers.delete(name);
		},
		events: {
			on(listener: (event: ServerEvent) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			emit(topic: string, data?: unknown) {
				emitted.push({ topic, data });
			},
		},
	} as unknown as PluginBackendContext;

	return {
		ctx,
		handlers,
		emitted,
		fireEvent: (event: ServerEvent) => {
			for (const l of listeners) l(event);
		},
		abort: () => controller.abort(),
	};
}

test("auto-save ignores historical answers, saves newly completed answers, and queues failures for retry", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-anki-backend-"));
	const anki = await startAnkiStub();
	try {
		const sessions = new Map<string, ChatRecord>();
		sessions.set("old_chat", {
			id: "old_chat",
			title: "Old Session",
			kind: "teach",
			createdAt: "2026-10-01T00:00:00Z",
			updatedAt: "2026-10-01T00:10:00Z",
			messages: [
				{
					id: "m1",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "old_q1",
							name: "quiz",
							arguments: {
								question: "Historical Q",
								options: [
									{ label: "Yes", value: "yes" },
									{ label: "No", value: "no" },
								],
								correctAnswer: "yes",
								explanation: "Old explanation",
							},
						},
					],
				},
				{
					id: "m2",
					role: "toolResult",
					toolCallId: "old_q1",
					toolName: "quiz",
					isError: false,
					details: {
						kind: "quiz",
						questionText: "Historical Q",
						options: [
							{ index: 1, label: "Yes" },
							{ index: 2, label: "No" },
						],
						dontKnow: false,
						correct: true,
						correctIndices: [1],
						answeredAt: "2026-10-01T00:05:00Z",
					},
				},
			],
		} as unknown as ChatRecord);

		const emptyGraph: GraphSnapshot = {
			nodes: [],
			propositions: [],
			edges: [],
			logicalEdges: [],
			impLinks: [],
			chains: [],
			sessions: {},
			fileSources: {},
			nodeSessions: {},
			clusters: [],
		};

		const harness = makeMockBackendContext(tmp, sessions, emptyGraph);
		const dispose = activate(harness.ctx);

		// Configure endpoint + enable auto-save for correct & incorrect answers
		await harness.handlers.get("update-settings")!({
			ankiConnectUrl: anki.endpoint,
			autoSaveCorrect: true,
			autoSaveIncorrect: true,
		});

		// Fire event on old_chat without new answers -> nothing auto-saved!
		harness.fireEvent({ type: "turn-settled", chatId: "old_chat" });
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(anki.savedNotes.size, 0);

		// Append a brand-new answered quiz to old_chat -> MUST auto-save!
		const rec = sessions.get("old_chat")!;
		(rec.messages as unknown[]).push(
			{
				id: "m3",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "new_q2",
						name: "quiz",
						arguments: {
							question: "Fresh question?",
							options: [
								{ label: "Right", value: "r" },
								{ label: "Wrong", value: "w" },
							],
							correctAnswer: "r",
							explanation: "Fresh explanation",
						},
					},
				],
			},
			{
				id: "m4",
				role: "toolResult",
				toolCallId: "new_q2",
				toolName: "quiz",
				isError: false,
				details: {
					kind: "quiz",
					questionText: "Fresh question?",
					options: [
						{ index: 1, label: "Right" },
						{ index: 2, label: "Wrong" },
					],
					dontKnow: false,
					correct: true,
					correctIndices: [1],
					answeredAt: new Date().toISOString(),
				},
			},
		);

		harness.fireEvent({ type: "record-changed", chatId: "old_chat" });
		await new Promise((r) => setTimeout(r, 120));
		assert.equal(anki.savedNotes.size, 1);
		assert.equal([...anki.savedNotes.values()][0]!.fields.SourceId, "learnharness:old_chat:new_q2");

		// Now simulate Anki offline and append an incorrect answer -> queued in failedAutoSaves!
		anki.setFail(true);
		(rec.messages as unknown[]).push(
			{
				id: "m5",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "new_q3",
						name: "quiz",
						arguments: {
							question: "Offline question?",
							options: [
								{ label: "A", value: "a" },
								{ label: "B", value: "b" },
							],
							correctAnswer: "a",
							explanation: "Because A",
						},
					},
				],
			},
			{
				id: "m6",
				role: "toolResult",
				toolCallId: "new_q3",
				toolName: "quiz",
				isError: false,
				details: {
					kind: "quiz",
					questionText: "Offline question?",
					options: [
						{ index: 1, label: "A" },
						{ index: 2, label: "B" },
					],
					dontKnow: false,
					correct: false,
					correctIndices: [1],
					answeredAt: new Date().toISOString(),
				},
			},
		);
		harness.fireEvent({ type: "turn-settled", chatId: "old_chat" });
		await new Promise((r) => setTimeout(r, 120));
		const afterFail = (await harness.handlers.get("get-state")!({})) as PluginStateSnapshot;
		assert.equal(afterFail.failedAutoSaves.length, 1);
		assert.equal(afterFail.failedAutoSaves[0]!.sourceId, "learnharness:old_chat:new_q3");

		// Anki comes back online -> retry-failed clears queue and saves note!
		anki.setFail(false);
		const retryResult = (await harness.handlers.get("retry-failed")!({})) as BatchExportResult;
		assert.equal(retryResult.saved, 1);
		assert.equal(retryResult.failed, 0);
		assert.equal(retryResult.state.failedAutoSaves.length, 0);
		assert.equal(anki.savedNotes.size, 2);

		dispose();
	} finally {
		await anki.close();
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
