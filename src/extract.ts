import type { ChatRecord, GraphSnapshot } from "learnharness-plugin-api";
import type { AnkiSettings } from "./settings.ts";
type LhMessage = ChatRecord["messages"][number];
import type {
	AnkiAutoSaveKind,
	AnkiItemOutcome,
	AnkiItemRecord,
	AnkiQuestionBank,
	AnkiSaveInput,
	ExportReceipt,
} from "./types.ts";

const LESSON_TOOLS = new Set(["quiz", "probe", "explain", "recall"]);
const PRACTICE_PROBLEM_TOOL = "problem";
const PRACTICE_CONCLUDE_TOOL = "conclude";

interface RawOption {
	label?: unknown;
	value?: unknown;
}

interface RawToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments?: Record<string, unknown>;
}

interface RawToolResult {
	role: "toolResult";
	toolCallId: string;
	toolName?: string;
	isError?: boolean;
	details?: unknown;
	timestamp?: number;
}

interface RawAssistantMessage {
	id?: string;
	role: "assistant";
	content?: unknown[];
	timestamp?: number;
}

interface RawAnswerData {
	kind?: unknown;
	tool?: unknown;
	questionType?: unknown;
	questionText?: unknown;
	options?: Array<{ index?: unknown; label?: unknown }>;
	dontKnow?: unknown;
	correct?: unknown;
	correctIndices?: unknown[];
	committed?: unknown;
	explanation?: unknown;
	dismissed?: unknown;
	answeredAt?: unknown;
}

interface RawPluginProblemSnapshot {
	problemId?: unknown;
	typeId?: unknown;
	label?: unknown;
	input?: {
		statement?: unknown;
		modelSolution?: unknown;
		mode?: unknown;
		target?: unknown;
	};
}

function normalized(value: string): string {
	return value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function nearDuplicate(a: string, b: string): boolean {
	const left = normalized(a);
	const right = normalized(b);
	if (left === right) return true;
	const [short, long] = left.length <= right.length ? [left, right] : [right, left];
	return short.length >= 2 && long.includes(short);
}

/** Multiple choice is useful only for concise answers. Long solutions remain free recall. */
export function ankiOptionEligible(value: string): boolean {
	const text = value.trim();
	return text.length > 0 && text.length <= 180 && !/[\r\n]/.test(text);
}

function parseOptionsIfString(raw: unknown): RawOption[] {
	let list = raw;
	if (typeof raw === "string") {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (Array.isArray(parsed)) list = parsed;
		} catch {
			return [];
		}
	}
	return Array.isArray(list) ? (list as RawOption[]) : [];
}

function coerceCorrectStrings(raw: unknown): string[] {
	if (Array.isArray(raw)) {
		return raw.filter((v): v is string => typeof v === "string");
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (Array.isArray(parsed)) {
					return parsed.map((v) => String(v));
				}
			} catch {
				// treat as literal value
			}
		}
		return [raw];
	}
	return [];
}

function stripSimpleDebris(value: string): string {
	const trimmed = value.trim();
	const unquoted = /^["'`](.*)["'`]$/.exec(trimmed)?.[1]?.trim() ?? trimmed;
	return unquoted.replace(/^[:\s]+/, "").trim();
}

function quizAnswersFromInput(input: Record<string, unknown>): string[] {
	const options = parseOptionsIfString(input.options);
	const raw = coerceCorrectStrings(input.correctAnswer);
	return raw.flatMap((value) => {
		const clean = stripSimpleDebris(value);
		const option = options.find(
			(candidate) =>
				candidate.value === value ||
				candidate.label === value ||
				(typeof candidate.value === "string" && candidate.value.trim() === clean) ||
				(typeof candidate.label === "string" && candidate.label.trim() === clean),
		);
		if (typeof option?.label === "string") return [option.label];
		if (options.length === 0) return value.trim() ? [value.trim()] : [];
		// Early records could reference choices by letter without storing option values.
		const key = clean;
		if (!/^[a-z]$/i.test(key)) return [];
		const legacy = options[key.toLowerCase().charCodeAt(0) - "a".charCodeAt(0)];
		return typeof legacy?.label === "string" ? [legacy.label] : [];
	});
}

function answeredLabelsFromOutput(output: RawAnswerData): string[] {
	if (output.kind === "explain" && typeof output.committed === "string" && output.committed.trim()) {
		return [output.committed.trim()];
	}
	const options = Array.isArray(output.options) ? output.options : [];
	const indices = Array.isArray(output.correctIndices) ? output.correctIndices : [];
	return indices
		.map((index) => options.find((option) => option.index === index)?.label)
		.filter((label): label is string => typeof label === "string" && label.trim().length > 0);
}

function detailsOf(input: Record<string, unknown>): string {
	const details = input.details;
	return typeof details === "string" && details.trim() ? details.trim() : "";
}

function formatQuestionWithDetails(question: string, details: string, includeDetails = true): string {
	const base = question.trim();
	return includeDetails && details.trim() ? `${base}\n\n${details.trim()}` : base;
}

function parseTimestamp(isoOrMs: unknown): number | undefined {
	if (typeof isoOrMs === "number" && Number.isFinite(isoOrMs)) return isoOrMs;
	if (typeof isoOrMs === "string" && isoOrMs.trim()) {
		const parsed = Date.parse(isoOrMs);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

export function practiceAutoSaveKind(outcome: string): "correct" | "incorrect" | null {
	if (outcome === "solved" || outcome === "solvedWithHints") return "correct";
	if (outcome === "surrendered") return "incorrect";
	return null;
}

function readPluginProblemFromResult(result: RawToolResult | undefined): RawPluginProblemSnapshot | null {
	if (!result || result.isError) return null;
	const details = result.details;
	if (!details || typeof details !== "object") return null;
	const snapshot = (details as { pluginProblem?: unknown }).pluginProblem;
	if (!snapshot || typeof snapshot !== "object") return null;
	const typed = snapshot as RawPluginProblemSnapshot;
	if (!typed.input || typeof typed.input !== "object") return null;
	if (typeof typed.input.statement !== "string" || !typed.input.statement.trim()) return null;
	return typed;
}

function cleanToolResultsById(messages: readonly unknown[]): Map<string, RawToolResult> {
	const map = new Map<string, RawToolResult>();
	for (const raw of messages) {
		if (!raw || typeof raw !== "object") continue;
		const msg = raw as RawToolResult;
		if (msg.role === "toolResult" && typeof msg.toolCallId === "string" && !msg.isError) {
			map.set(msg.toolCallId, msg);
		}
	}
	return map;
}

interface PracticeOutcomeInfo {
	outcome: AnkiItemOutcome;
	concludeCallId: string;
	outcomeAt?: number;
}

/** Match each clean `conclude` call backward to the newest clean problem pose preceding it. */
function mapConcludesToProblems(
	messages: readonly unknown[],
	cleanResults: ReadonlyMap<string, RawToolResult>,
): Map<string, PracticeOutcomeInfo> {
	const outcomes = new Map<string, PracticeOutcomeInfo>();

	const isCleanProblem = (call: RawToolCall): boolean => {
		const result = cleanResults.get(call.id);
		if (!result) return false;
		if (call.name === PRACTICE_PROBLEM_TOOL) return true;
		return readPluginProblemFromResult(result) !== null;
	};

	for (let mi = 0; mi < messages.length; mi++) {
		const raw = messages[mi];
		if (!raw || typeof raw !== "object") continue;
		const msg = raw as RawAssistantMessage;
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;

		for (let bi = 0; bi < msg.content.length; bi++) {
			const block = msg.content[bi] as RawToolCall | undefined;
			if (!block || block.type !== "toolCall" || block.name !== PRACTICE_CONCLUDE_TOOL || !block.id) continue;
			const result = cleanResults.get(block.id);
			if (!result) continue;

			const details = (result.details && typeof result.details === "object" ? result.details : {}) as Record<string, unknown>;
			const args = (block.arguments && typeof block.arguments === "object" ? block.arguments : {}) as Record<string, unknown>;
			const rawOutcome = typeof details.outcome === "string" ? details.outcome : typeof args.outcome === "string" ? args.outcome : "";
			const explicitProblemId = typeof details.problemCallId === "string" ? details.problemCallId : undefined;

			let problemCallId = explicitProblemId;
			if (!problemCallId) {
				outer: for (let pmi = mi; pmi >= 0; pmi--) {
					const prev = messages[pmi] as RawAssistantMessage | undefined;
					if (!prev || prev.role !== "assistant" || !Array.isArray(prev.content)) continue;
					const lastIdx = pmi === mi ? bi - 1 : prev.content.length - 1;
					for (let pbi = lastIdx; pbi >= 0; pbi--) {
						const candidate = prev.content[pbi] as RawToolCall | undefined;
						if (candidate?.type === "toolCall" && candidate.id && isCleanProblem(candidate)) {
							problemCallId = candidate.id;
							break outer;
						}
					}
				}
			}

			if (!problemCallId) continue;
			const outcome: AnkiItemOutcome =
				rawOutcome === "solved" ||
				rawOutcome === "solvedWithHints" ||
				rawOutcome === "surrendered" ||
				rawOutcome === "movedOn" ||
				rawOutcome === "dismissed"
					? rawOutcome
					: "answered";

			outcomes.set(problemCallId, {
				outcome,
				concludeCallId: block.id,
				outcomeAt: parseTimestamp(result.timestamp) ?? parseTimestamp(msg.timestamp),
			});
		}
	}

	// Also honor problem-dismissed custom markers when no conclude exists yet.
	for (const raw of messages) {
		if (!raw || typeof raw !== "object") continue;
		const marker = raw as { role?: unknown; customType?: unknown; details?: unknown; timestamp?: unknown };
		if (marker.role === "custom" && marker.customType === "problem-dismissed") {
			const details = (marker.details && typeof marker.details === "object" ? marker.details : {}) as Record<string, unknown>;
			if (typeof details.problemCallId === "string" && !outcomes.has(details.problemCallId)) {
				outcomes.set(details.problemCallId, {
					outcome: "dismissed",
					concludeCallId: `dismissed:${details.problemCallId}`,
					outcomeAt: parseTimestamp(marker.timestamp),
				});
			}
		}
	}

	return outcomes;
}

/** Same-target and same-mode answers rank first; the current question and its correct labels are excluded. */
export function ankiDistractors(bank: AnkiQuestionBank, snapshot: Pick<AnkiSaveInput, "sourceId" | "answer" | "correctAnswers" | "mode" | "targets">): string[] {
	const correct = (snapshot.correctAnswers.length ? snapshot.correctAnswers : [snapshot.answer]).map(normalized);
	const targets = new Set(snapshot.targets);
	const selected: string[] = [];
	const ranked = bank
		.filter((candidate) => candidate.sourceId !== snapshot.sourceId)
		.map((candidate) => ({
			candidate,
			score:
				candidate.targets.filter((target) => targets.has(target)).length * 10 +
				(candidate.mode === snapshot.mode ? 3 : 0),
		}))
		.sort((a, b) => b.score - a.score || a.candidate.index - b.candidate.index);

	for (const { candidate } of ranked) {
		if (correct.some((answer) => nearDuplicate(answer, candidate.answer))) continue;
		if (selected.some((answer) => nearDuplicate(answer, candidate.answer))) continue;
		selected.push(candidate.answer);
	}
	return selected;
}

export function extractSessionItems(
	messages: readonly LhMessage[] | readonly unknown[],
	options: {
		chatId: string;
		sessionTitle?: string;
		exported?: Readonly<Record<string, ExportReceipt>>;
	},
): AnkiItemRecord[] {
	const { chatId, sessionTitle, exported } = options;
	const cleanResults = cleanToolResultsById(messages);
	const practiceOutcomes = mapConcludesToProblems(messages, cleanResults);

	const rawItems: AnkiItemRecord[] = [];
	const seen = new Set<string>();
	const bank: AnkiQuestionBank = [];
	const seenBank = new Set<string>();
	let bankIndex = 0;

	const pushBank = (answers: string[], sourceId: string, mode: string, targets: string[]) => {
		for (const answer of answers) {
			if (!ankiOptionEligible(answer)) continue;
			const key = `${sourceId}\0${normalized(answer)}`;
			if (seenBank.has(key)) continue;
			seenBank.add(key);
			bank.push({ answer: answer.trim(), sourceId, mode, targets, index: bankIndex++ });
		}
	};

	for (const rawMsg of messages) {
		if (!rawMsg || typeof rawMsg !== "object") continue;
		const msg = rawMsg as RawAssistantMessage;
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;

		for (const rawBlock of msg.content) {
			const block = rawBlock as RawToolCall | undefined;
			if (!block || block.type !== "toolCall" || !block.id || !block.name) continue;

			const args = (block.arguments && typeof block.arguments === "object" ? block.arguments : {}) as Record<string, unknown>;
			const result = cleanResults.get(block.id);

			// 1) Built-in lesson questions: quiz, probe, explain, recall
			if (LESSON_TOOLS.has(block.name)) {
				const sourceId = `learnharness:${chatId}:${block.id}`;
				if (seen.has(sourceId)) continue;

				const output = (result?.details && typeof result.details === "object" ? result.details : undefined) as RawAnswerData | undefined;
				if (output?.dismissed === true) continue;

				const details = detailsOf(args);
				const answeredOptions = Array.isArray(output?.options)
					? output.options.map((o) => o.label).filter((l): l is string => typeof l === "string" && l.trim().length > 0)
					: [];
				const inputOptions = parseOptionsIfString(args.options)
					.map((o) => o.label)
					.filter((l): l is string => typeof l === "string" && l.trim().length > 0);
				const optionLabels = answeredOptions.length > 0 ? answeredOptions : inputOptions;

				const answeredLabels = output ? answeredLabelsFromOutput(output) : [];
				const inputLabels = quizAnswersFromInput(args);
				const correctLabels = answeredLabels.length > 0 ? answeredLabels : inputLabels;
				const answer = correctLabels.join(" | ").trim();

				const rawQuestion =
					typeof output?.questionText === "string" && output.questionText.trim()
						? output.questionText.trim()
						: typeof args.question === "string"
							? args.question.trim()
							: "";

				if (!rawQuestion || !answer) continue;

				const isExplain =
					output?.kind === "explain" ||
					block.name === "explain" ||
					block.name === "recall";
				const category = isExplain ? "explain" : "quiz";
				const mode =
					typeof output?.questionType === "string"
						? output.questionType
						: typeof args.type === "string"
							? args.type
							: typeof output?.kind === "string"
								? output.kind
								: block.name;

				const explanation =
					typeof output?.explanation === "string" && output.explanation.trim()
						? output.explanation.trim()
						: typeof args.explanation === "string" && args.explanation.trim()
							? args.explanation.trim()
							: "";

				let outcome: AnkiItemOutcome = "pending";
				let autoSaveKind: AnkiAutoSaveKind | null = null;
				let outcomeAt: number | undefined;
				let autoSaveKey: string | undefined;

				if (result && output) {
					outcomeAt = parseTimestamp(output.answeredAt) ?? parseTimestamp(result.timestamp);
					autoSaveKey = `lesson:${chatId}:${block.id}`;
					if (category === "quiz") {
						if (output.correct === true) {
							outcome = "correct";
							autoSaveKind = "correct";
						} else if (output.dontKnow === true || output.correct === false) {
							outcome = "incorrect";
							autoSaveKind = "incorrect";
						} else {
							outcome = "answered";
						}
					} else {
						if (output.dontKnow === true) {
							outcome = "incorrect";
							autoSaveKind = "incorrect";
						} else {
							outcome = "answered";
							autoSaveKind = "explain";
						}
					}
				}

				const targets = Array.isArray(args.target)
					? args.target.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
					: typeof args.nodeId === "string" && args.nodeId.trim()
						? [args.nodeId.trim()]
						: [];

				pushBank(correctLabels, sourceId, mode, targets);
				seen.add(sourceId);
				rawItems.push({
					sourceId,
					kind: "lesson",
					category,
					toolName: block.name,
					chatId,
					sessionTitle,
					rawQuestion,
					details: details || undefined,
					question: formatQuestionWithDetails(rawQuestion, details, true),
					options: optionLabels,
					distractors: [],
					answer,
					correctAnswers: correctLabels.length ? correctLabels : [answer],
					solution: explanation,
					source: sessionTitle?.trim() || chatId,
					mode,
					targets,
					outcome,
					outcomeAt,
					autoSaveKey,
					autoSaveKind,
					exported: exported?.[sourceId],
				});
				continue;
			}

			// 2) Practice problems: native `problem` or plugin problem carrying statement + modelSolution
			const pluginProblem = block.name !== PRACTICE_PROBLEM_TOOL ? readPluginProblemFromResult(result) : null;
			if (block.name === PRACTICE_PROBLEM_TOOL || pluginProblem) {
				// Native problem requires a clean ack result unless still active; if errored, skip.
				if (!result && block.name === PRACTICE_PROBLEM_TOOL) {
					// Check whether there was an errored result for this call; if no result at all, it may be streaming/unacked.
					const hasError = messages.some(
						(m) =>
							m &&
							typeof m === "object" &&
							(m as RawToolResult).role === "toolResult" &&
							(m as RawToolResult).toolCallId === block.id &&
							(m as RawToolResult).isError === true,
					);
					if (hasError) continue;
				}
				const sourceId = `learnharness:${chatId}:${block.id}`;
				if (seen.has(sourceId)) continue;

				const inputObj = pluginProblem?.input ?? args;
				const statement = typeof inputObj.statement === "string" ? inputObj.statement.trim() : "";
				const modelSolution = typeof inputObj.modelSolution === "string" ? inputObj.modelSolution.trim() : "";
				if (!statement || !modelSolution) continue;

				const mode =
					typeof inputObj.mode === "string" && inputObj.mode.trim()
						? inputObj.mode.trim()
						: typeof pluginProblem?.typeId === "string" && pluginProblem.typeId.trim()
							? pluginProblem.typeId.trim()
							: "practice";
				const targets = Array.isArray(inputObj.target)
					? inputObj.target.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
					: [];

				const conclusion = practiceOutcomes.get(block.id);
				const outcome: AnkiItemOutcome = conclusion?.outcome ?? "pending";
				const autoSaveKind = conclusion ? practiceAutoSaveKind(conclusion.outcome) : null;

				pushBank([modelSolution], sourceId, mode, targets);
				seen.add(sourceId);
				rawItems.push({
					sourceId,
					kind: "practice",
					category: "practice",
					toolName: block.name,
					chatId,
					sessionTitle,
					rawQuestion: statement,
					question: statement,
					options: [],
					distractors: [],
					answer: modelSolution,
					correctAnswers: [modelSolution],
					solution: "",
					source: sessionTitle?.trim() || chatId,
					mode,
					targets,
					outcome,
					outcomeAt: conclusion?.outcomeAt,
					autoSaveKey: conclusion ? `practice:${chatId}:${conclusion.concludeCallId}` : undefined,
					autoSaveKind,
					exported: exported?.[sourceId],
				});
			}
		}
	}

	return rawItems.map((item) => ({
		...item,
		distractors: ankiDistractors(bank, item),
	}));
}

export function isItemAllowedBySettings(item: Pick<AnkiItemRecord, "category">, settings: AnkiSettings): boolean {
	if (item.category === "quiz") return settings.includeQuiz;
	if (item.category === "explain") return settings.includeExplain;
	if (item.category === "practice") return settings.includePractice;
	return true; // direct graph propositions are explicitly selected in the node picker
}

export function shouldAutoSaveItem(item: Pick<AnkiItemRecord, "category" | "autoSaveKind">, settings: AnkiSettings): boolean {
	if (!isItemAllowedBySettings(item, settings)) return false;
	if (item.autoSaveKind === "correct") return settings.autoSaveCorrect;
	if (item.autoSaveKind === "incorrect") return settings.autoSaveIncorrect;
	if (item.autoSaveKind === "explain") return settings.autoSaveExplain;
	return false;
}

export function applySettingsToSaveInput(item: AnkiItemRecord, settings: AnkiSettings): AnkiSaveInput {
	const question = formatQuestionWithDetails(item.rawQuestion, item.details ?? "", settings.includeDetails);
	return {
		sourceId: item.sourceId,
		kind: item.kind,
		question,
		options: item.options,
		distractors: settings.generateDistractors ? item.distractors : [],
		answer: item.answer,
		correctAnswers: item.correctAnswers,
		solution: settings.includeExplanation ? item.solution : "",
		source: item.source,
		sessionTitle: item.sessionTitle,
		mode: item.mode,
		targets: item.targets,
	};
}

/** Build direct proposition flashcards for selected graph nodes, including chain context. */
export function buildPropositionItems(
	propositionIds: readonly string[],
	graph: GraphSnapshot,
	exported?: Readonly<Record<string, ExportReceipt>>,
): AnkiItemRecord[] {
	const byId = new Map(graph.propositions.map((node) => [node.id, node]));
	const selected = [...new Set(propositionIds)]
		.map((id) => byId.get(id))
		.filter((node): node is NonNullable<typeof node> => Boolean(node));

	const bank: AnkiQuestionBank = [];
	let index = 0;
	for (const node of selected) {
		if (ankiOptionEligible(node.statement)) {
			bank.push({
				answer: node.statement.trim(),
				sourceId: `learnharness:node:${node.id}`,
				mode: "proposition",
				targets: [node.id],
				index: index++,
			});
		}
	}

	return selected.map((node) => {
		const sourceId = `learnharness:node:${node.id}`;
		const birthChatId = node.provenance[0]?.chatId;
		const birthSessionTitle =
			(birthChatId && graph.sessions[birthChatId]) ||
			(birthChatId && graph.fileSources[birthChatId]
				? graph.fileSources[birthChatId]!.split(/[\\/]/).pop()
				: undefined) ||
			"Knowledge Graph";

		const relatedChains = graph.chains
			.filter((chain) => chain.conclusion === node.id || chain.premises.includes(node.id))
			.map((chain) => {
				const premises = chain.premises.map((pid) => byId.get(pid)?.name ?? pid).join(" ∧ ");
				const conclusion = byId.get(chain.conclusion)?.name ?? chain.conclusion;
				return `- ${premises} => ${conclusion}`;
			});

		const solutionParts: string[] = [];
		if (relatedChains.length > 0) {
			solutionParts.push(`**Reasoning chains**\n${relatedChains.join("\n")}`);
		}
		if (node.aliases.length > 0) {
			const distinctAliases = node.aliases
				.map((a) => a.trim())
				.filter((a) => a && normalized(a) !== normalized(node.statement) && normalized(a) !== normalized(node.name));
			if (distinctAliases.length > 0) {
				solutionParts.push(`**Also phrased as**\n${distinctAliases.slice(0, 3).map((a) => `- ${a}`).join("\n")}`);
			}
		}

		const rawQuestion = `State and explain: **${node.name}**`;
		const item: AnkiItemRecord = {
			sourceId,
			kind: "proposition",
			category: "proposition",
			toolName: "graph_node",
			chatId: birthChatId && graph.sessions[birthChatId] ? birthChatId : undefined,
			sessionTitle: birthSessionTitle,
			rawQuestion,
			question: rawQuestion,
			options: [],
			distractors: [],
			answer: node.statement.trim(),
			correctAnswers: [node.statement.trim()],
			solution: solutionParts.join("\n\n"),
			source: birthSessionTitle,
			mode: "proposition",
			targets: [node.name],
			outcome: "proposition",
			autoSaveKind: null,
			nodeId: node.id,
			nodeName: node.name,
			nodeMatchReason: "proposition",
			exported: exported?.[sourceId],
		};

		return {
			...item,
			distractors: ankiDistractors(bank, item),
		};
	});
}

export interface SessionRecordLike {
	id: string;
	title: string;
	messages: readonly LhMessage[] | readonly unknown[];
}

/** Find session questions & practice problems associated with selected graph nodes. */
export function resolveItemsForNodes(
	propositionIds: readonly string[],
	graph: GraphSnapshot,
	sessions: readonly SessionRecordLike[],
	options: {
		includeSessionQuestions: boolean;
		exported?: Readonly<Record<string, ExportReceipt>>;
	},
): {
	sessionItems: AnkiItemRecord[];
	propositionItems: AnkiItemRecord[];
	directMatchCount: number;
	sessionMatchCount: number;
} {
	const selectedSet = new Set(propositionIds);
	const byId = new Map(graph.propositions.map((node) => [node.id, node]));
	const selectedNames = new Set<string>();
	const provenanceChats = new Set<string>();

	for (const id of selectedSet) {
		const node = byId.get(id);
		if (!node) continue;
		selectedNames.add(normalized(node.name));
		for (const point of node.provenance) {
			if (point.chatId) provenanceChats.add(point.chatId);
		}
		for (const cid of graph.nodeSessions[id] ?? []) {
			provenanceChats.add(cid);
		}
	}

	const directItems: AnkiItemRecord[] = [];
	const sessionLinkedItems: AnkiItemRecord[] = [];
	const seen = new Set<string>();

	for (const session of sessions) {
		const items = extractSessionItems(session.messages, {
			chatId: session.id,
			sessionTitle: session.title,
			exported: options.exported,
		});
		const fromProvenance = provenanceChats.has(session.id);

		for (const item of items) {
			if (seen.has(item.sourceId)) continue;
			const directHit = item.targets.some(
				(target) => selectedSet.has(target) || selectedNames.has(normalized(target)),
			);
			if (directHit) {
				seen.add(item.sourceId);
				directItems.push({ ...item, nodeMatchReason: "direct-target" });
			} else if (options.includeSessionQuestions && fromProvenance) {
				seen.add(item.sourceId);
				sessionLinkedItems.push({ ...item, nodeMatchReason: "session-provenance" });
			}
		}
	}

	const propositionItems = buildPropositionItems(propositionIds, graph, options.exported);
	return {
		sessionItems: [...directItems, ...sessionLinkedItems],
		propositionItems,
		directMatchCount: directItems.length,
		sessionMatchCount: sessionLinkedItems.length,
	};
}
