import assert from "node:assert/strict";
import test from "node:test";
import type { GraphSnapshot } from "learnharness-plugin-api";
import {
	applySettingsToSaveInput,
	extractSessionItems,
	isItemAllowedBySettings,
	resolveItemsForNodes,
	shouldAutoSaveItem,
} from "../src/extract.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";

test("extracts quiz, explain, and legacy letter answers with distractors", () => {
	const messages = [
		{
			id: "m1",
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_q1",
					name: "quiz",
					arguments: {
						type: "check",
						nodeId: "n_cap",
						question: "Capital of France?",
						details: "Answer with the current city.",
						options: JSON.stringify([
							{ label: "Lyon", value: "lyon" },
							{ label: "Paris", value: "paris" },
						]),
						correctAnswer: "b",
						explanation: "Paris is the capital.",
					},
				},
			],
		},
		{
			id: "m2",
			role: "toolResult",
			toolCallId: "call_q1",
			toolName: "quiz",
			isError: false,
			details: {
				kind: "quiz",
				questionType: "check",
				questionText: "Capital of France?",
				options: [
					{ index: 1, label: "Lyon" },
					{ index: 2, label: "Paris" },
				],
				dontKnow: false,
				correct: true,
				correctIndices: [2],
				explanation: "Paris is the capital.",
				answeredAt: "2026-11-26T05:00:00.000Z",
			},
		},
		{
			id: "m3",
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_e1",
					name: "explain",
					arguments: {
						type: "check",
						question: "Name the river in Paris.",
						correctAnswer: "Seine",
					},
				},
			],
		},
		{
			id: "m4",
			role: "toolResult",
			toolCallId: "call_e1",
			toolName: "explain",
			isError: false,
			details: {
				kind: "explain",
				questionText: "Name the river in Paris.",
				dontKnow: false,
				committed: "Seine",
				answeredAt: "2026-11-26T05:01:00.000Z",
			},
		},
	];

	const items = extractSessionItems(messages, { chatId: "chat_1", sessionTitle: "Europe Geography" });
	assert.equal(items.length, 2);

	const q1 = items[0]!;
	assert.equal(q1.sourceId, "learnharness:chat_1:call_q1");
	assert.equal(q1.category, "quiz");
	assert.equal(q1.answer, "Paris");
	assert.equal(q1.outcome, "correct");
	assert.equal(q1.autoSaveKind, "correct");
	assert.equal(q1.solution, "Paris is the capital.");
	assert.match(q1.question, /Answer with the current city/);
	assert.deepEqual(q1.targets, ["n_cap"]);

	const e1 = items[1]!;
	assert.equal(e1.sourceId, "learnharness:chat_1:call_e1");
	assert.equal(e1.category, "explain");
	assert.equal(e1.answer, "Seine");
	assert.equal(e1.outcome, "answered");
	assert.equal(e1.autoSaveKind, "explain");
	assert.deepEqual(e1.distractors, ["Paris"]);
});

test("links practice problems to their conclude outcomes and respects auto-save policy", () => {
	const messages = [
		{
			id: "a1",
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "prob_1",
					name: "problem",
					arguments: {
						statement: "Compute $2 + 2$.",
						modelSolution: "4",
						mode: "drill",
						target: ["n_add"],
					},
				},
			],
		},
		{ id: "r1", role: "toolResult", toolCallId: "prob_1", toolName: "problem", isError: false, details: null },
		{
			id: "a2",
			role: "assistant",
			content: [
				{ type: "toolCall", id: "conc_1", name: "conclude", arguments: { outcome: "solvedWithHints" } },
			],
		},
		{ id: "r2", role: "toolResult", toolCallId: "conc_1", toolName: "conclude", isError: false, timestamp: 1700000000000 },
		{
			id: "a3",
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "prob_2",
					name: "problem",
					arguments: {
						statement: "Compute $3 + 3$.",
						modelSolution: "6",
						mode: "drill",
						target: ["n_add"],
					},
				},
			],
		},
		{ id: "r3", role: "toolResult", toolCallId: "prob_2", toolName: "problem", isError: false, details: null },
		{
			id: "a4",
			role: "assistant",
			content: [{ type: "toolCall", id: "conc_2", name: "conclude", arguments: { outcome: "movedOn" } }],
		},
		{ id: "r4", role: "toolResult", toolCallId: "conc_2", toolName: "conclude", isError: false, timestamp: 1700000001000 },
	];

	const items = extractSessionItems(messages, { chatId: "prac_1", sessionTitle: "Math Drill" });
	assert.equal(items.length, 2);
	assert.equal(items[0]!.outcome, "solvedWithHints");
	assert.equal(items[0]!.autoSaveKind, "correct");
	assert.deepEqual(items[0]!.distractors, ["6"]);

	assert.equal(items[1]!.outcome, "movedOn");
	assert.equal(items[1]!.autoSaveKind, null);

	const settings = { ...DEFAULT_SETTINGS, autoSaveCorrect: true, includePractice: true };
	assert.equal(shouldAutoSaveItem(items[0]!, settings), true);
	assert.equal(shouldAutoSaveItem(items[1]!, settings), false);
	assert.equal(shouldAutoSaveItem(items[0]!, { ...settings, includePractice: false }), false);
});

test("applies settings filters for details, distractors, and explanations", () => {
	const messages = [
		{
			id: "m1",
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "q1",
					name: "quiz",
					arguments: {
						question: "What is $E$?",
						details: "Relativity context",
						options: [
							{ label: "$mc^2$", value: "mc2" },
							{ label: "$mv$", value: "mv" },
						],
						correctAnswer: "mc2",
						explanation: "Mass-energy equivalence.",
					},
				},
			],
		},
	];
	const items = extractSessionItems(messages, { chatId: "phy", sessionTitle: "Physics" });
	const item = items[0]!;
	assert.equal(isItemAllowedBySettings(item, { ...DEFAULT_SETTINGS, includeQuiz: false }), false);

	const stripped = applySettingsToSaveInput(item, {
		...DEFAULT_SETTINGS,
		generateDistractors: false,
		includeExplanation: false,
		includeDetails: false,
	});
	assert.equal(stripped.question, "What is $E$?");
	assert.equal(stripped.solution, "");
	assert.deepEqual(stripped.distractors, []);
});

test("resolves node picker selections into direct target matches, session items, and graph propositions", () => {
	const graph: GraphSnapshot = {
		nodes: [],
		propositions: [
			{
				id: "n_1",
				name: "Chain Rule",
				statement: "The derivative of $f(g(x))$ is $f'(g(x)) g'(x)$.",
				aliases: ["Composite derivative"],
				createdAt: "2026-11-26T00:00:00Z",
				provenance: [{ chatId: "chat_calc", messageId: "m1" }],
			},
			{
				id: "n_2",
				name: "Derivative",
				statement: "Rate of change of a function.",
				aliases: [],
				createdAt: "2026-11-26T00:00:00Z",
				provenance: [{ chatId: "chat_calc", messageId: "m1" }],
			},
		],
		edges: [],
		logicalEdges: [],
		impLinks: [],
		chains: [
			{
				id: "arg_1",
				premises: ["n_2"],
				conclusion: "n_1",
				provenance: [{ chatId: "chat_calc", messageId: "" }],
				createdAt: "2026-11-26T00:00:00Z",
			},
		],
		sessions: { chat_calc: "Calculus 1" },
		fileSources: {},
		nodeSessions: { n_1: ["chat_calc"], n_2: ["chat_calc"] },
		clusters: [],
	};

	const sessions = [
		{
			id: "chat_calc",
			title: "Calculus 1",
			messages: [
				{
					id: "a1",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "p1",
							name: "problem",
							arguments: {
								statement: "Differentiate $\\sin(x^2)$.",
								modelSolution: "$2x\\cos(x^2)$",
								mode: "apply",
								target: ["n_1"],
							},
						},
						{
							type: "toolCall",
							id: "q1",
							name: "quiz",
							arguments: {
								question: "What is $\\frac{d}{dx} x^2$?",
								options: [
									{ label: "$2x$", value: "2x" },
									{ label: "$x$", value: "x" },
								],
								correctAnswer: "2x",
								explanation: "Power rule.",
							},
						},
					],
				},
				{ id: "r1", role: "toolResult", toolCallId: "p1", toolName: "problem", isError: false, details: null },
			],
		},
	];

	const both = resolveItemsForNodes(["n_1"], graph, sessions, { includeSessionQuestions: true });
	assert.equal(both.directMatchCount, 1);
	assert.equal(both.sessionMatchCount, 1);
	assert.equal(both.sessionItems[0]!.nodeMatchReason, "direct-target");
	assert.equal(both.sessionItems[1]!.nodeMatchReason, "session-provenance");
	assert.equal(both.propositionItems.length, 1);
	assert.equal(both.propositionItems[0]!.sourceId, "learnharness:node:n_1");
	assert.match(both.propositionItems[0]!.solution, /Derivative => Chain Rule/);

	const directOnly = resolveItemsForNodes(["n_1"], graph, sessions, { includeSessionQuestions: false });
	assert.equal(directOnly.sessionItems.length, 1);
	assert.equal(directOnly.directMatchCount, 1);
});
