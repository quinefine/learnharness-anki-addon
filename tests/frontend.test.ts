import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import type {
	PluginAction,
	PluginActionPlacement,
	PluginFrontendContext,
	PluginSurfaceProps,
	PluginView,
} from "learnharness-plugin-api";
import { activate } from "../src/main.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";

test("frontend registers hub view, graph/sidebar/top-bar actions, settings, and mounts surfaces cleanly", async () => {
	const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	(globalThis as unknown as { document: Document }).document = dom.document as unknown as Document;
	(globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;

	const views = new Map<string, PluginView>();
	const actions = new Map<string, PluginAction>();
	const placements: PluginActionPlacement[] = [];
	const calls: Array<{ op: string; input: unknown }> = [];
	let openedSurface: PluginSurfaceProps | null = null;
	let pickerOnChange: ((ids: readonly string[]) => void) | undefined;
	let settingsMount: ((container: HTMLElement, signal: AbortSignal) => void | (() => void)) | undefined;

	const controller = new AbortController();
	const state = {
		revision: 1,
		settings: { ...DEFAULT_SETTINGS },
		exported: {},
		recentLog: [],
		failedAutoSaves: [],
	};

	const ctx = {
		manifest: { apiVersion: 1 as const, id: "anki-export", name: "Anki Export", version: "1.0.0", minAppVersion: "0.7.0" },
		signal: controller.signal,
		cleanup: () => undefined,
		registerView(view: PluginView) {
			views.set(view.id, view);
			return () => views.delete(view.id);
		},
		registerAction(action: PluginAction) {
			actions.set(action.id, action);
			return () => actions.delete(action.id);
		},
		placeAction(placement: PluginActionPlacement) {
			placements.push(placement);
			return () => undefined;
		},
		refreshActions: () => undefined,
		registerSubmissionInterceptor: () => () => undefined,
		refreshSubmissions: () => undefined,
		registerSettings(reg: unknown) {
			assert.equal(typeof reg, "function", "registerSettings custom mount must be a function, not an object");
			settingsMount = reg as typeof settingsMount;
			return () => undefined;
		},
		registerCodeBlock: () => () => undefined,
		registerToolRenderer: () => () => undefined,
		registerQuestionRenderer: () => () => undefined,
		registerProblemRenderer: () => () => undefined,
		onNotification: () => () => undefined,
		onAppEvent: () => () => undefined,
		onResync: () => () => undefined,
		documents: { toMarkdown: async () => ({ name: "", markdown: "", notices: [] }) },
		app: {
			pathname: () => "/",
			openSession: () => undefined,
			openHome: () => undefined,
			openView: () => undefined,
			openSettings: () => undefined,
		},
		async call(op: string, input?: unknown) {
			calls.push({ op, input });
			if (op === "get-state") return state;
			if (op === "health-check") return { ok: true, endpoint: "http://127.0.0.1:8765", version: 6, deckCount: 3 };
			if (op === "list-sessions") return [];
			if (op === "get-node-items") {
				return {
					selectedCount: 1,
					sessionItems: [],
					propositionItems: [
						{
							sourceId: "learnharness:node:n_1",
							kind: "proposition",
							category: "proposition",
							toolName: "graph_node",
							rawQuestion: "State and explain: **Chain Rule**",
							question: "State and explain: **Chain Rule**",
							options: [],
							distractors: [],
							answer: "Derivative of composite functions.",
							correctAnswers: ["Derivative of composite functions."],
							solution: "",
							source: "Calculus",
							targets: ["Chain Rule"],
							outcome: "proposition",
							autoSaveKind: null,
						},
					],
					directMatchCount: 0,
					sessionMatchCount: 0,
				};
			}
			if (op === "export-items") {
				return { saved: 1, updated: 0, failed: 0, results: [{ sourceId: "learnharness:s1:q1", ok: true, updated: false, deck: "LearnHarness::Demo" }], state };
			}
			return state;
		},
		ui: {
			mountButton(container: HTMLElement, props: { label: string; onClick: () => void }) {
				const btn = dom.document.createElement("button");
				btn.textContent = props.label;
				btn.addEventListener("click", () => void props.onClick());
				container.append(btn);
				return {
					update(p: { label?: string }) {
						if (p.label) btn.textContent = p.label;
					},
					dispose: () => btn.remove(),
				};
			},
			mountBadge(container: HTMLElement, props: { text: string }) {
				const span = dom.document.createElement("span");
				span.textContent = props.text;
				container.append(span);
				return { update: () => undefined, dispose: () => span.remove() };
			},
			mountKnowledgePicker(container: HTMLElement, props: { onChange: (ids: readonly string[]) => void }) {
				pickerOnChange = props.onChange;
				const el = dom.document.createElement("button");
				el.textContent = "Pick nodes";
				container.append(el);
				return { update: () => undefined, dispose: () => el.remove() };
			},
			mountMarkdown(container: HTMLElement, props: { text: string }) {
				const div = dom.document.createElement("div");
				div.textContent = props.text;
				container.append(div);
				return { update: () => undefined, dispose: () => div.remove() };
			},
			mountSettingsRows() {
				return { update: () => undefined, dispose: () => undefined };
			},
			openDialog() {
				return { update: () => undefined, dispose: () => undefined };
			},
			openSurface(_target: unknown, props: PluginSurfaceProps) {
				openedSurface = props;
				const host = dom.document.createElement("div");
				const cleanup = typeof props.content === "function" ? props.content(host as unknown as HTMLElement, new AbortController().signal) : undefined;
				return {
					update: () => undefined,
					dispose: () => {
						if (typeof cleanup === "function") cleanup();
					},
				};
			},
		},
	} as unknown as PluginFrontendContext;

	const dispose = activate(ctx);
	assert.ok(views.has("anki-hub"));
	assert.ok(actions.has("open-anki-hub"));
	assert.ok(actions.has("session-anki-panel"));
	assert.ok(actions.has("quick-save-current"));
	assert.equal(placements.length, 3);

	// Mount Settings page to verify mount function + mountSettingsRows
	const settingsHost = dom.document.createElement("div") as unknown as HTMLElement;
	assert.ok(settingsMount);
	const unmountSettings = settingsMount(settingsHost, new AbortController().signal);
	if (typeof unmountSettings === "function") unmountSettings();

	// Mount Hub view & drive Node Picker
	const hubHost = dom.document.getElementById("root")! as unknown as HTMLElement;
	const viewAbort = new AbortController();
	const unmountHub = await views.get("anki-hub")!.mount(hubHost, viewAbort.signal);
	const triggerPicker = pickerOnChange as ((ids: readonly string[]) => void) | undefined;
	assert.ok(triggerPicker);
	triggerPicker(["n_1"]);
	await new Promise((r) => setTimeout(r, 30));
	assert.ok(calls.some((c) => c.op === "get-node-items"));

	// Invoke session top-bar panel with live pending question
	await actions.get("session-anki-panel")!.run({
		placement: "top-bar",
		surface: "session",
		sessionId: "s1",
		kind: "teaching",
		surfaceTarget: {} as never,
		view: {
			sessionId: "s1",
			kind: "teaching",
			title: "Demo",
			messages: [
				{
					id: "m1",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "q1",
							name: "quiz",
							arguments: {
								question: "What is 1+1?",
								options: [
									{ label: "2", value: "2" },
									{ label: "3", value: "3" },
								],
								correctAnswer: "2",
								explanation: "Arithmetic.",
							},
						},
					],
				},
			] as never,
			transcript: [],
			status: "ready",
			reconciliation: "ready",
			busy: false,
			compacting: false,
			phase: "teach",
			contextTokens: null,
			queuedSteers: [],
			composer: { text: "" },
			input: { type: "text" } as never,
		},
	});
	assert.ok(openedSurface !== null);

	if (typeof unmountHub === "function") await unmountHub();
	dispose();
});
