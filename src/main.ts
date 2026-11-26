import type {
	PluginActionContext,
	PluginFrontendContext,
	PluginSettingsRow,
	PluginSettingsSchema,
	PluginSurfaceProps,
	PluginWidgetHandle,
} from "learnharness-plugin-api";
import { extractSessionItems, isItemAllowedBySettings } from "./extract.ts";
import { ANKI_STAR_ICON, REFRESH_ICON, SEND_ICON, SETTINGS_ICON } from "./icons.ts";
import {
	DECK_GROUPING_OPTIONS,
	DEFAULT_SETTINGS,
	validateAnkiUrl,
	validateRootDeck,
	type AnkiSettings,
	type DeckGrouping,
} from "./settings.ts";
import type {
	AnkiItemRecord,
	BatchExportResult,
	HealthCheckResult,
	NodeItemsResult,
	PluginStateSnapshot,
	SessionSummaryItem,
} from "./types.ts";

type SessionActionContext = Extract<PluginActionContext, { surface: "session" }>;
type OutcomeFilter = "all" | "incorrect" | "correct" | "unsent";

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className?: string,
	text?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function combinedLifetime(...parents: AbortSignal[]): AbortController {
	const controller = new AbortController();
	const abort = () => controller.abort();
	for (const parent of parents) {
		if (parent.aborted) abort();
		else parent.addEventListener("abort", abort, { once: true });
	}
	controller.signal.addEventListener(
		"abort",
		() => {
			for (const parent of parents) parent.removeEventListener("abort", abort);
		},
		{ once: true },
	);
	return controller;
}

function plainPreview(markdown: string, maxLen = 180): string {
	const text = markdown
		.replace(/```[\s\S]*?```/g, " [code] ")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\$\$?([\s\S]*?)\$\$?/g, "$1")
		.replace(/[#>*_~[\]]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text || "(empty question)";
}

function formatShortTime(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function categoryBadgeInfo(item: AnkiItemRecord): { text: string; color?: string } {
	if (item.category === "proposition") return { text: "Node", color: "#a855f7" };
	if (item.category === "practice") return { text: "Practice", color: "#3b82f6" };
	if (item.toolName === "probe") return { text: "Probe", color: "#06b6d4" };
	if (item.toolName === "recall") return { text: "Recall", color: "#06b6d4" };
	if (item.category === "explain") return { text: "Explain", color: "#8b5cf6" };
	return { text: "Quiz", color: "#3b82f6" };
}

function outcomeBadgeInfo(outcome: AnkiItemRecord["outcome"]): { text: string; color?: string } | null {
	switch (outcome) {
		case "correct":
			return { text: "Correct", color: "#22c55e" };
		case "solved":
			return { text: "Solved", color: "#22c55e" };
		case "solvedWithHints":
			return { text: "Solved w/ hints", color: "#22c55e" };
		case "incorrect":
			return { text: "Incorrect", color: "#ef4444" };
		case "surrendered":
			return { text: "Surrendered", color: "#ef4444" };
		case "answered":
			return { text: "Answered" };
		case "movedOn":
			return { text: "Moved on" };
		case "dismissed":
			return { text: "Dismissed" };
		case "pending":
			return { text: "Pending", color: "#f59e0b" };
		case "proposition":
			return null;
	}
}

function matchesOutcomeFilter(item: AnkiItemRecord, filter: OutcomeFilter): boolean {
	if (filter === "all") return true;
	if (filter === "unsent") return !item.exported;
	if (filter === "incorrect") return item.outcome === "incorrect" || item.outcome === "surrendered";
	if (filter === "correct") {
		return item.outcome === "correct" || item.outcome === "solved" || item.outcome === "solvedWithHints";
	}
	return true;
}

function findCurrentSessionItem(
	context: SessionActionContext,
	items: readonly AnkiItemRecord[],
): AnkiItemRecord | undefined {
	const input = context.view.input;
	if (
		input.type === "answer" ||
		input.type === "plugin-question-answer" ||
		input.type === "thinking" ||
		input.type === "plugin-problem-submission"
	) {
		const callId =
			input.type === "answer"
				? input.question.occurrence.toolCallId
				: input.type === "thinking"
					? input.problem.occurrence.toolCallId
					: input.type === "plugin-question-answer"
						? input.question.occurrence.toolCallId
						: input.problem.occurrence.toolCallId;
		const exact = items.find((item) => item.sourceId === `learnharness:${context.sessionId}:${callId}`);
		if (exact) return exact;
	}
	return items.at(-1);
}

interface OpenSessionSurface {
	sessionId: string;
	controller: AbortController;
	handle?: PluginWidgetHandle<PluginSurfaceProps>;
	mountedToken?: symbol;
	closed: boolean;
}

export function activate(ctx: PluginFrontendContext): () => void {
	let disposed = false;
	let state: PluginStateSnapshot = {
		revision: 0,
		settings: { ...DEFAULT_SETTINGS },
		exported: {},
		recentLog: [],
		failedAutoSaves: [],
	};
	let lastHealth: HealthCheckResult | null = null;
	let openSurfaceState: OpenSessionSurface | undefined;

	const stateObservers = new Set<(snapshot: PluginStateSnapshot) => void>();
	const healthObservers = new Set<(health: HealthCheckResult | null) => void>();

	const publishState = (next: PluginStateSnapshot | undefined) => {
		if (!next || disposed || ctx.signal.aborted) return;
		if (next.revision < state.revision) return;
		state = next;
		for (const observer of stateObservers) observer(state);
	};

	const publishHealth = (next: HealthCheckResult) => {
		if (disposed || ctx.signal.aborted) return;
		lastHealth = next;
		for (const observer of healthObservers) observer(lastHealth);
	};

	const refreshState = async (): Promise<PluginStateSnapshot> => {
		const next = await ctx.call<PluginStateSnapshot>("get-state");
		publishState(next);
		return state;
	};

	const refreshHealth = async (endpoint?: string): Promise<HealthCheckResult> => {
		const res = await ctx.call<HealthCheckResult>("health-check", endpoint ? { endpoint } : {});
		publishHealth(res);
		return res;
	};

	const updateSettings = async (patch: Partial<AnkiSettings>): Promise<PluginStateSnapshot> => {
		const next = await ctx.call<PluginStateSnapshot>("update-settings", patch);
		publishState(next);
		return state;
	};

	const observeState = (fn: (snapshot: PluginStateSnapshot) => void, signal: AbortSignal) => {
		stateObservers.add(fn);
		signal.addEventListener("abort", () => stateObservers.delete(fn), { once: true });
		if (state.revision > 0) fn(state);
		void refreshState().catch(() => undefined);
	};

	const observeHealth = (fn: (health: HealthCheckResult | null) => void, signal: AbortSignal) => {
		healthObservers.add(fn);
		signal.addEventListener("abort", () => healthObservers.delete(fn), { once: true });
		fn(lastHealth);
	};

	const mountButton = (
		parent: HTMLElement,
		label: string,
		onClick: () => void | Promise<void>,
		signal: AbortSignal,
		options: {
			icon?: string;
			iconOnly?: boolean;
			variant?: "default" | "destructive" | "outline" | "secondary" | "ghost" | "link";
			size?: "default" | "xs" | "sm" | "lg" | "icon" | "icon-xs" | "icon-sm" | "icon-lg";
			disabled?: boolean;
			title?: string;
		} = {},
	) => {
		const slot = el("span", "lh-anki-inline");
		parent.append(slot);
		let pending = false;
		let disabled = Boolean(options.disabled);
		const handle = ctx.ui.mountButton(
			slot,
			{
				label,
				size: options.size ?? "sm",
				variant: options.variant ?? "outline",
				...(options.icon ? { icon: options.icon } : {}),
				...(options.iconOnly ? { iconOnly: true } : {}),
				...(options.title ? { title: options.title } : {}),
				disabled,
				onClick: async () => {
					if (pending || disabled || signal.aborted) return;
					pending = true;
					handle.update({ disabled: true });
					try {
						await onClick();
					} finally {
						pending = false;
						if (!signal.aborted) handle.update({ disabled });
					}
				},
			},
			{ signal },
		);
		signal.addEventListener("abort", () => handle.dispose(), { once: true });
		return {
			update(partial: { label?: string; disabled?: boolean; title?: string }) {
				if (partial.disabled !== undefined) disabled = partial.disabled;
				handle.update({ ...partial, disabled: pending || disabled });
			},
			dispose: () => handle.dispose(),
		};
	};

	const mountBadge = (parent: HTMLElement, text: string, signal: AbortSignal, color?: string) => {
		const slot = el("span", "lh-anki-inline");
		parent.append(slot);
		const handle = ctx.ui.mountBadge(slot, color ? { text, color } : { text }, { signal });
		signal.addEventListener("abort", () => handle.dispose(), { once: true });
		return handle;
	};

	/** Preview modal: shows the question with host Markdown, keeping answer/solution hidden until revealed (no spoilers). */
	const openPreviewDialog = (item: AnkiItemRecord, parentSignal: AbortSignal) => {
		let handle: PluginWidgetHandle<{ title: string; content: HTMLElement | ((c: HTMLElement, s: AbortSignal) => void | (() => void)) }> | undefined;
		handle = ctx.ui.openDialog(
			{
				title: "Card preview",
				content: (container, hostSignal) => {
					const scope = combinedLifetime(parentSignal, hostSignal, ctx.signal);
					const root = el("div", "lh-anki-root lh-anki-dialog");
					root.append(el("h2", "lh-anki-dialog-heading", "Anki card preview"));

					const metaRow = el("div", "lh-anki-item-meta");
					const cat = categoryBadgeInfo(item);
					mountBadge(metaRow, cat.text, scope.signal, cat.color);
					const out = outcomeBadgeInfo(item.outcome);
					if (out) mountBadge(metaRow, out.text, scope.signal, out.color);
					if (item.exported) mountBadge(metaRow, `In Anki: ${item.exported.deck}`, scope.signal, "#22c55e");
					root.append(metaRow);

					const qSection = el("div", "lh-anki-preview-section");
					qSection.append(el("div", "lh-anki-preview-label", "Front (Question)"));
					const qMd = el("div", "lh-anki-markdown");
					qSection.append(qMd);
					ctx.ui.mountMarkdown(qMd, { text: state.settings.includeDetails ? item.question : item.rawQuestion }, { signal: scope.signal });

					if (item.options.length > 0) {
						const list = el("ol", "lh-anki-options-list");
						for (const option of item.options) {
							list.append(el("li", undefined, option));
						}
						qSection.append(list);
					} else if (state.settings.generateDistractors && item.distractors.length > 0) {
						qSection.append(
							el(
								"p",
								"lh-anki-muted",
								`Up to ${Math.min(4, item.distractors.length + item.correctAnswers.length)} interactive choices will be built using same-session answers.`,
							),
						);
					}
					root.append(qSection);

					const answerWrap = el("div", "lh-anki-preview-section");
					const answerHeader = el("div", "lh-anki-row-between");
					answerHeader.append(el("div", "lh-anki-preview-label", "Back (Answer & Solution)"));
					const answerBody = el("div");
					answerBody.hidden = true;
					let revealed = false;

					const revealBtn = mountButton(
						answerHeader,
						"Reveal answer",
						() => {
							revealed = !revealed;
							answerBody.hidden = !revealed;
							revealBtn.update({ label: revealed ? "Hide answer" : "Reveal answer" });
						},
						scope.signal,
						{ size: "xs", variant: "outline" },
					);
					answerWrap.append(answerHeader);

					const aMd = el("div", "lh-anki-markdown");
					answerBody.append(aMd);
					ctx.ui.mountMarkdown(aMd, { text: item.answer }, { signal: scope.signal });

					if (state.settings.includeExplanation && item.solution.trim()) {
						answerBody.append(el("div", "lh-anki-preview-label", "Explanation / Solution"));
						const sMd = el("div", "lh-anki-markdown");
						answerBody.append(sMd);
						ctx.ui.mountMarkdown(sMd, { text: item.solution }, { signal: scope.signal });
					}
					answerWrap.append(answerBody);
					root.append(answerWrap);

					const statusEl = el("p", "lh-anki-status");
					root.append(statusEl);

					const actions = el("div", "lh-anki-row");
					mountButton(
						actions,
						item.exported ? "Update in Anki" : "Save to Anki",
						async () => {
							statusEl.className = "lh-anki-status";
							statusEl.textContent = "Saving to Anki...";
							try {
								const res = await ctx.call<BatchExportResult>("export-items", { items: [item] });
								publishState(res.state);
								const first = res.results[0];
								if (first?.ok) {
									statusEl.className = "lh-anki-status is-ok";
									statusEl.textContent = `${first.updated ? "Updated" : "Saved"} in ${first.deck ?? "Anki"}`;
								} else {
									statusEl.className = "lh-anki-status is-error";
									statusEl.textContent = first?.error ?? "Export failed.";
								}
							} catch (error) {
								statusEl.className = "lh-anki-status is-error";
								statusEl.textContent = errorMessage(error);
							}
						},
						scope.signal,
						{ variant: "default", icon: SEND_ICON },
					);
					mountButton(actions, "Close", () => handle?.dispose(), scope.signal, { variant: "ghost" });
					root.append(actions);

					container.append(root);
					return () => {
						scope.abort();
						root.remove();
					};
				},
			},
			{ signal: parentSignal },
		);
	};

	/** Reusable selectable item-list renderer shared by Session Surface, Node Picker results, and Session Detail modal. */
	const mountSelectableItemList = (options: {
		container: HTMLElement;
		signal: AbortSignal;
		getItems: () => AnkiItemRecord[];
		emptyMessage: string;
		showOutcomeFilters?: boolean;
		showSourceName?: boolean;
		onExportComplete?: (result: BatchExportResult) => void;
	}) => {
		const { container, signal, getItems, emptyMessage, showOutcomeFilters = true, showSourceName = false } = options;
		const selected = new Set<string>();
		let outcomeFilter: OutcomeFilter = "all";
		let showFilteredOut = false;
		let statusText = "";
		let statusKind: "idle" | "ok" | "error" = "idle";
		let renderController: AbortController | null = null;

		const wrapper = el("div", "lh-anki-row");
		wrapper.style.flexDirection = "column";
		wrapper.style.alignItems = "stretch";
		wrapper.style.gap = "10px";
		container.append(wrapper);

		const exportSelected = async (itemsToSend: AnkiItemRecord[]) => {
			if (itemsToSend.length === 0) return;
			statusKind = "idle";
			statusText = `Exporting ${itemsToSend.length} item${itemsToSend.length === 1 ? "" : "s"} to Anki...`;
			render();
			try {
				const res = await ctx.call<BatchExportResult>("export-items", { items: itemsToSend });
				publishState(res.state);
				const okCount = res.saved + res.updated;
				if (res.failed === 0) {
					statusKind = "ok";
					const parts: string[] = [];
					if (res.saved > 0) parts.push(`${res.saved} saved`);
					if (res.updated > 0) parts.push(`${res.updated} updated`);
					statusText = `Sent to Anki (${parts.join(", ") || `${okCount} ok`}).`;
				} else {
					statusKind = "error";
					const firstErr = res.results.find((r) => !r.ok)?.error;
					statusText = `Sent ${okCount} of ${itemsToSend.length}; ${res.failed} failed${firstErr ? ` (${firstErr})` : ""}.`;
				}
				options.onExportComplete?.(res);
			} catch (error) {
				statusKind = "error";
				statusText = errorMessage(error);
			}
			if (!signal.aborted) render();
		};

		const render = () => {
			if (signal.aborted) return;
			renderController?.abort();
			renderController = combinedLifetime(signal);
			const rs = renderController.signal;
			wrapper.textContent = "";

			const allItems = getItems().map((item) => ({
				...item,
				exported: state.exported[item.sourceId] ?? item.exported,
			}));
			const settingsAllowed = allItems.filter((item) => isItemAllowedBySettings(item, state.settings));
			const baseItems = showFilteredOut ? allItems : settingsAllowed;
			const hiddenBySettings = allItems.length - settingsAllowed.length;
			const visibleItems = baseItems.filter((item) => matchesOutcomeFilter(item, outcomeFilter));

			// Prune selections no longer in list
			const allIds = new Set(allItems.map((i) => i.sourceId));
			for (const id of [...selected]) {
				if (!allIds.has(id)) selected.delete(id);
			}

			// Controls row
			const controls = el("div", "lh-anki-row-between");
			if (showOutcomeFilters) {
				const pills = el("div", "lh-anki-pills");
				const filterDefs: Array<{ id: OutcomeFilter; label: string }> = [
					{ id: "all", label: `All (${baseItems.length})` },
					{
						id: "incorrect",
						label: `Incorrect (${baseItems.filter((i) => matchesOutcomeFilter(i, "incorrect")).length})`,
					},
					{
						id: "correct",
						label: `Correct (${baseItems.filter((i) => matchesOutcomeFilter(i, "correct")).length})`,
					},
					{
						id: "unsent",
						label: `Not sent (${baseItems.filter((i) => !i.exported).length})`,
					},
				];
				for (const def of filterDefs) {
					const pill = el("button", `lh-anki-pill${outcomeFilter === def.id ? " is-active" : ""}`, def.label);
					pill.type = "button";
					pill.addEventListener("click", () => {
						outcomeFilter = def.id;
						render();
					});
					pills.append(pill);
				}
				controls.append(pills);
			}

			const rightActions = el("div", "lh-anki-row");
			if (hiddenBySettings > 0) {
				const toggleHidden = el("label", "lh-anki-check");
				const box = el("input");
				box.type = "checkbox";
				box.checked = showFilteredOut;
				box.addEventListener("change", () => {
					showFilteredOut = box.checked;
					render();
				});
				toggleHidden.append(box, el("span", "lh-anki-muted", `Show ${hiddenBySettings} filtered by settings`));
				rightActions.append(toggleHidden);
			}

			mountButton(
				rightActions,
				selected.size > 0 && visibleItems.every((i) => selected.has(i.sourceId)) ? "Clear selection" : "Select visible",
				() => {
					const allVisibleSelected = visibleItems.length > 0 && visibleItems.every((i) => selected.has(i.sourceId));
					if (allVisibleSelected) {
						for (const item of visibleItems) selected.delete(item.sourceId);
					} else {
						for (const item of visibleItems) selected.add(item.sourceId);
					}
					render();
				},
				rs,
				{ size: "xs", variant: "ghost", disabled: visibleItems.length === 0 },
			);

			const selectedItems = allItems.filter((i) => selected.has(i.sourceId));
			if (selectedItems.length > 0) {
				mountButton(
					rightActions,
					`Send selected (${selectedItems.length})`,
					() => exportSelected(selectedItems),
					rs,
					{ variant: "default", icon: SEND_ICON },
				);
			} else {
				mountButton(
					rightActions,
					`Export visible (${visibleItems.length})`,
					() => exportSelected(visibleItems),
					rs,
					{ variant: "default", icon: SEND_ICON, disabled: visibleItems.length === 0 },
				);
			}

			controls.append(rightActions);
			wrapper.append(controls);

			if (statusText) {
				const statusEl = el(
					"p",
					`lh-anki-status${statusKind === "error" ? " is-error" : statusKind === "ok" ? " is-ok" : ""}`,
					statusText,
				);
				statusEl.setAttribute("role", statusKind === "error" ? "alert" : "status");
				wrapper.append(statusEl);
			}

			if (visibleItems.length === 0) {
				wrapper.append(el("p", "lh-anki-muted", allItems.length === 0 ? emptyMessage : "No items match this filter."));
				return;
			}

			const list = el("div", "lh-anki-list");
			for (const item of visibleItems) {
				const row = el("div", "lh-anki-item");
				const check = el("input", "lh-anki-item-check");
				check.type = "checkbox";
				check.checked = selected.has(item.sourceId);
				check.setAttribute("aria-label", `Select ${plainPreview(item.rawQuestion, 60)}`);
				check.addEventListener("change", () => {
					if (check.checked) selected.add(item.sourceId);
					else selected.delete(item.sourceId);
					render();
				});

				const body = el("div", "lh-anki-item-body");
				body.append(el("div", "lh-anki-item-title", plainPreview(item.rawQuestion)));

				const meta = el("div", "lh-anki-item-meta");
				const cat = categoryBadgeInfo(item);
				mountBadge(meta, cat.text, rs, cat.color);

				const out = outcomeBadgeInfo(item.outcome);
				if (out) mountBadge(meta, out.text, rs, out.color);

				if (item.nodeMatchReason === "direct-target") {
					mountBadge(meta, "Target match", rs, "#a855f7");
				} else if (item.nodeMatchReason === "session-provenance") {
					mountBadge(meta, "Linked session", rs);
				}

				if (item.exported) {
					mountBadge(meta, "Saved", rs, "#22c55e");
				}

				if (showSourceName && item.source) {
					meta.append(el("span", "lh-anki-muted", item.source));
				}
				body.append(meta);

				const actions = el("div", "lh-anki-item-actions");
				mountButton(actions, "Preview", () => openPreviewDialog(item, rs), rs, { size: "xs", variant: "ghost" });
				mountButton(
					actions,
					item.exported ? "Update" : "Save",
					() => exportSelected([item]),
					rs,
					{ size: "xs", variant: item.exported ? "outline" : "secondary" },
				);

				row.append(check, body, actions);
				list.append(row);
			}
			wrapper.append(list);
		};

		signal.addEventListener("abort", () => renderController?.abort(), { once: true });
		render();
		return { rerender: render };
	};

	/** Failed auto-save banner shared by Session Surface and Hub View. */
	const mountFailedBanner = (parent: HTMLElement, signal: AbortSignal) => {
		const slot = el("div");
		parent.append(slot);
		let bannerScope: AbortController | null = null;
		let feedback = "";

		const render = () => {
			if (signal.aborted) return;
			bannerScope?.abort();
			bannerScope = combinedLifetime(signal);
			slot.textContent = "";
			const failed = state.failedAutoSaves;
			if (failed.length === 0) return;

			const box = el("div", "lh-anki-banner is-error");
			const textCol = el("div");
			textCol.append(
				el(
					"div",
					undefined,
					`${failed.length} auto-save${failed.length === 1 ? "" : "s"} failed (Anki may have been closed).`,
				),
			);
			const detail = feedback || failed[0]?.error || "";
			if (detail) textCol.append(el("p", "lh-anki-muted", detail));

			const buttons = el("div", "lh-anki-row");
			mountButton(
				buttons,
				"Retry failed",
				async () => {
					feedback = "Retrying...";
					render();
					try {
						const res = await ctx.call<BatchExportResult>("retry-failed");
						publishState(res.state);
						feedback = res.failed === 0 ? "All failed auto-saves succeeded." : `${res.failed} still failed.`;
					} catch (error) {
						feedback = errorMessage(error);
					}
					if (!signal.aborted) render();
				},
				bannerScope.signal,
				{ size: "xs", variant: "default" },
			);
			mountButton(
				buttons,
				"Dismiss",
				async () => {
					const next = await ctx.call<PluginStateSnapshot>("clear-failed");
					publishState(next);
				},
				bannerScope.signal,
				{ size: "xs", variant: "ghost" },
			);
			box.append(textCol, buttons);
			slot.append(box);
		};

		observeState(() => render(), signal);
		signal.addEventListener("abort", () => bannerScope?.abort(), { once: true });
	};

	/** Connection status strip with Check Connection button. */
	const mountHealthStrip = (parent: HTMLElement, signal: AbortSignal) => {
		const row = el("div", "lh-anki-row");
		parent.append(row);
		let stripScope: AbortController | null = null;
		let checking = false;

		const render = () => {
			if (signal.aborted) return;
			stripScope?.abort();
			stripScope = combinedLifetime(signal);
			row.textContent = "";

			if (checking) {
				mountBadge(row, "Checking AnkiConnect...", stripScope.signal, "#f59e0b");
			} else if (lastHealth?.ok) {
				mountBadge(
					row,
					`AnkiConnect v${lastHealth.version ?? 6}${lastHealth.deckCount !== undefined ? ` · ${lastHealth.deckCount} decks` : ""}`,
					stripScope.signal,
					"#22c55e",
				);
			} else if (lastHealth && !lastHealth.ok) {
				mountBadge(row, "Anki offline", stripScope.signal, "#ef4444");
			} else {
				mountBadge(row, "Anki status unknown", stripScope.signal);
			}

			mountButton(
				row,
				"Check Anki",
				async () => {
					checking = true;
					render();
					try {
						await refreshHealth();
					} finally {
						checking = false;
						if (!signal.aborted) render();
					}
				},
				stripScope.signal,
				{ size: "xs", variant: "ghost", icon: REFRESH_ICON },
			);
		};

		observeHealth(() => render(), signal);
		if (!lastHealth) {
			checking = true;
			render();
			void refreshHealth()
				.catch(() => undefined)
				.finally(() => {
					checking = false;
					if (!signal.aborted) render();
				});
		}
		signal.addEventListener("abort", () => stripScope?.abort(), { once: true });
	};

	const closeSessionSurface = (surface: OpenSessionSurface) => {
		if (surface.closed) return;
		surface.closed = true;
		if (openSurfaceState === surface) openSurfaceState = undefined;
		surface.controller.abort();
		surface.handle?.dispose();
	};

	/** Session top-bar overlay surface (Teaching & Practice). */
	const openSessionAnkiSurface = (context: SessionActionContext) => {
		if (openSurfaceState && openSurfaceState.sessionId === context.sessionId && !openSurfaceState.closed) {
			closeSessionSurface(openSurfaceState);
			return;
		}
		if (openSurfaceState) closeSessionSurface(openSurfaceState);

		const surface: OpenSessionSurface = {
			sessionId: context.sessionId,
			controller: new AbortController(),
			closed: false,
		};
		openSurfaceState = surface;

		const liveItems = extractSessionItems(context.view.messages, {
			chatId: context.sessionId,
			sessionTitle: context.view.title,
			exported: state.exported,
		});
		const currentItem = findCurrentSessionItem(context, liveItems);

		try {
			surface.handle = ctx.ui.openSurface(
				context.surfaceTarget,
				{
					title: "Anki Export",
					background: "opaque",
					content: (container, hostSignal) => {
						if (surface.closed || hostSignal.aborted) return;
						const token = Symbol("session-anki");
						surface.mountedToken = token;
						const scope = combinedLifetime(surface.controller.signal, hostSignal, ctx.signal);

						const root = el("div", "lh-anki-root lh-anki-surface");
						root.setAttribute("data-plugin-initial-focus", "");
						root.tabIndex = -1;
						const inner = el("div", "lh-anki-surface-inner");
						root.append(inner);

						// Header
						const header = el("div", "lh-anki-header");
						const titleGroup = el("div", "lh-anki-title-group");
						titleGroup.append(
							el("h2", "lh-anki-heading", "Send to Anki"),
							el("p", "lh-anki-muted", `Session: ${context.view.title || context.sessionId}`),
						);
						const headerActions = el("div", "lh-anki-row");
						mountHealthStrip(headerActions, scope.signal);
						mountButton(
							headerActions,
							"Settings",
							() => {
								closeSessionSurface(surface);
								ctx.app.openSettings();
							},
							scope.signal,
							{ size: "xs", variant: "outline", icon: SETTINGS_ICON },
						);
						mountButton(
							headerActions,
							"Open Anki Hub",
							() => {
								closeSessionSurface(surface);
								ctx.app.openView("anki-hub");
							},
							scope.signal,
							{ size: "xs", variant: "ghost" },
						);
						header.append(titleGroup, headerActions);
						inner.append(header);

						mountFailedBanner(inner, scope.signal);

						// Quick Auto-save toggles card
						const autoCard = el("div", "lh-anki-card");
						const autoRow = el("div", "lh-anki-row-between");
						autoRow.append(el("span", "lh-anki-subheading", "Auto-save new answers"));
						const autoChecks = el("div", "lh-anki-row");
						const autoStatus = el("span", "lh-anki-muted");

						const makeAutoToggle = (label: string, key: "autoSaveCorrect" | "autoSaveIncorrect" | "autoSaveExplain") => {
							const lbl = el("label", "lh-anki-check");
							const input = el("input");
							input.type = "checkbox";
							input.checked = state.settings[key];
							input.addEventListener("change", async () => {
								input.disabled = true;
								autoStatus.textContent = "Saving...";
								try {
									await updateSettings({ [key]: input.checked });
									autoStatus.textContent = "";
								} catch (error) {
									input.checked = state.settings[key];
									autoStatus.textContent = errorMessage(error);
								} finally {
									input.disabled = false;
								}
							});
							observeState((s) => {
								if (!input.disabled) input.checked = s.settings[key];
							}, scope.signal);
							lbl.append(input, el("span", undefined, label));
							return lbl;
						};

						autoChecks.append(
							makeAutoToggle("Correct / Solved", "autoSaveCorrect"),
							makeAutoToggle("Incorrect / Surrendered", "autoSaveIncorrect"),
							makeAutoToggle("Explain / Recall", "autoSaveExplain"),
						);
						autoRow.append(autoChecks);
						autoCard.append(autoRow);
						if (autoStatus) autoCard.append(autoStatus);
						inner.append(autoCard);

						// Current / latest item quick-save card (zero spoiler)
						if (currentItem) {
							const quickCard = el("div", "lh-anki-card");
							const qTop = el("div", "lh-anki-row-between");
							qTop.append(
								el(
									"span",
									"lh-anki-subheading",
									currentItem.outcome === "pending"
										? `Current ${currentItem.category === "practice" ? "problem" : "question"}`
										: "Latest item in session",
								),
							);
							const qStatus = el("p", "lh-anki-status");
							const qBtns = el("div", "lh-anki-row");
							mountButton(qBtns, "Preview", () => openPreviewDialog(currentItem, scope.signal), scope.signal, {
								size: "xs",
								variant: "ghost",
							});
							const saveBtn = mountButton(
								qBtns,
								state.exported[currentItem.sourceId] ? "Update in Anki" : "Save to Anki",
								async () => {
									qStatus.className = "lh-anki-status";
									qStatus.textContent = "Saving...";
									try {
										const res = await ctx.call<BatchExportResult>("export-items", { items: [currentItem] });
										publishState(res.state);
										const first = res.results[0];
										if (first?.ok) {
											qStatus.className = "lh-anki-status is-ok";
											qStatus.textContent = `${first.updated ? "Updated" : "Saved"} in ${first.deck ?? "Anki"}.`;
											saveBtn.update({ label: "Update in Anki" });
										} else {
											qStatus.className = "lh-anki-status is-error";
											qStatus.textContent = first?.error ?? "Save failed.";
										}
									} catch (error) {
										qStatus.className = "lh-anki-status is-error";
										qStatus.textContent = errorMessage(error);
									}
								},
								scope.signal,
								{ size: "sm", variant: "default", icon: SEND_ICON },
							);
							qTop.append(qBtns);
							quickCard.append(
								qTop,
								el("div", "lh-anki-item-title", plainPreview(currentItem.rawQuestion, 240)),
								qStatus,
							);
							inner.append(quickCard);
						}

						// Full session items list
						const listCard = el("div", "lh-anki-card");
						listCard.append(el("h3", "lh-anki-subheading", `All session questions & problems (${liveItems.length})`));
						const listHost = el("div");
						listCard.append(listHost);
						const listApi = mountSelectableItemList({
							container: listHost,
							signal: scope.signal,
							getItems: () => liveItems,
							emptyMessage: "No exportable lesson questions or practice problems in this session yet.",
						});
						observeState(() => listApi.rerender(), scope.signal);
						inner.append(listCard);

						container.append(root);
						return () => {
							scope.abort();
							root.remove();
							queueMicrotask(() => {
								if (surface.mountedToken !== token) return;
								surface.mountedToken = undefined;
								closeSessionSurface(surface);
							});
						};
					},
					onClose: () => closeSessionSurface(surface),
				},
				{ signal: surface.controller.signal },
			);
			if (surface.closed) surface.handle.dispose();
		} catch (error) {
			closeSessionSurface(surface);
			throw error;
		}
	};

	/** Session Detail modal opened from the Hub's Sessions list. */
	const openSessionDetailDialog = async (session: SessionSummaryItem, parentSignal: AbortSignal) => {
		const data = await ctx.call<{
			sessionId: string;
			title: string;
			targetDeck: string;
			items: AnkiItemRecord[];
		}>("get-session-items", { sessionId: session.id });
		if (parentSignal.aborted) return;

		let handle: PluginWidgetHandle<{ title: string; content: HTMLElement | ((c: HTMLElement, s: AbortSignal) => void | (() => void)) }> | undefined;
		handle = ctx.ui.openDialog(
			{
				title: session.title,
				content: (container, hostSignal) => {
					const scope = combinedLifetime(parentSignal, hostSignal, ctx.signal);
					const root = el("div", "lh-anki-root lh-anki-dialog");
					const top = el("div", "lh-anki-row-between");
					const titleCol = el("div", "lh-anki-title-group");
					titleCol.append(
						el("h2", "lh-anki-dialog-heading", session.title),
						el("p", "lh-anki-muted", `Target deck: ${data.targetDeck}`),
					);
					const topBtns = el("div", "lh-anki-row");
					mountButton(
						topBtns,
						"Open session",
						() => {
							handle?.dispose();
							ctx.app.openSession(session.id);
						},
						scope.signal,
						{ size: "xs", variant: "ghost" },
					);
					top.append(titleCol, topBtns);
					root.append(top);

					const listHost = el("div");
					root.append(listHost);
					const listApi = mountSelectableItemList({
						container: listHost,
						signal: scope.signal,
						getItems: () => data.items,
						emptyMessage: "No exportable items in this session.",
					});
					observeState(() => listApi.rerender(), scope.signal);

					container.append(root);
					return () => {
						scope.abort();
						root.remove();
					};
				},
			},
			{ signal: parentSignal },
		);
	};

	/** Main Sidebar / Graph View: Node Picker quick export + Sessions browser + Recent log. */
	const mountHubView = (container: HTMLElement, viewSignal: AbortSignal) => {
		const scope = combinedLifetime(viewSignal, ctx.signal);
		const root = el("div", "lh-anki-root lh-anki-page");
		container.append(root);

		// Header
		const header = el("div", "lh-anki-header");
		const titleGroup = el("div", "lh-anki-title-group");
		titleGroup.append(
			el("h1", "lh-anki-heading", "Anki Export"),
			el("p", "lh-anki-muted", "Pick knowledge nodes or browse sessions to send interactive cards to desktop Anki."),
		);
		const headerActions = el("div", "lh-anki-row");
		mountHealthStrip(headerActions, scope.signal);
		mountButton(headerActions, "Settings", () => ctx.app.openSettings(), scope.signal, {
			size: "sm",
			variant: "outline",
			icon: SETTINGS_ICON,
		});
		header.append(titleGroup, headerActions);
		root.append(header);

		mountFailedBanner(root, scope.signal);

		// 1) Quick Export via Native Node Picker
		const nodeCard = el("div", "lh-anki-card");
		const nodeTop = el("div", "lh-anki-row-between");
		const nodeHeading = el("div", "lh-anki-title-group");
		nodeHeading.append(
			el("h2", "lh-anki-subheading", "Quick export from Node Picker"),
			el(
				"p",
				"lh-anki-muted",
				"Select nodes, chains, or sessions in the native Knowledge Picker to quickly export matching questions or concept cards.",
			),
		);
		nodeTop.append(nodeHeading);
		nodeCard.append(nodeTop);

		const pickerRow = el("div", "lh-anki-row");
		const pickerSlot = el("span", "lh-anki-inline");
		pickerRow.append(pickerSlot);

		let selectedNodeIds: string[] = [];
		let includeSessionQuestions = true;
		let nodeTab: "questions" | "propositions" = "questions";
		let nodeData: NodeItemsResult | null = null;
		let nodeError = "";
		let nodeLoading = false;
		let nodeRenderScope: AbortController | null = null;

		const includeLinkedLabel = el("label", "lh-anki-check");
		const includeLinkedBox = el("input");
		includeLinkedBox.type = "checkbox";
		includeLinkedBox.checked = includeSessionQuestions;
		includeLinkedLabel.append(
			includeLinkedBox,
			el("span", "lh-anki-muted", "Include all questions from selected nodes' sessions"),
		);
		pickerRow.append(includeLinkedLabel);
		nodeCard.append(pickerRow);

		const nodeResultsHost = el("div");
		nodeCard.append(nodeResultsHost);
		root.append(nodeCard);

		const renderNodeResults = () => {
			if (scope.signal.aborted) return;
			nodeRenderScope?.abort();
			nodeRenderScope = combinedLifetime(scope.signal);
			const ns = nodeRenderScope.signal;
			nodeResultsHost.textContent = "";

			if (nodeError) {
				const errEl = el("p", "lh-anki-status is-error", nodeError);
				errEl.setAttribute("role", "alert");
				nodeResultsHost.append(errEl);
				return;
			}
			if (nodeLoading) {
				nodeResultsHost.append(el("p", "lh-anki-muted", "Loading matching questions and propositions..."));
				return;
			}
			if (selectedNodeIds.length === 0) {
				nodeResultsHost.append(
					el("p", "lh-anki-muted", "Click Pick nodes above to choose propositions or sessions to send to Anki."),
				);
				return;
			}
			if (!nodeData) return;

			const tabs = el("div", "lh-anki-tabs");
			const qTab = el(
				"button",
				`lh-anki-tab${nodeTab === "questions" ? " is-active" : ""}`,
				`Session questions & problems (${nodeData.sessionItems.length})`,
			);
			qTab.type = "button";
			qTab.addEventListener("click", () => {
				nodeTab = "questions";
				renderNodeResults();
			});

			const pTab = el(
				"button",
				`lh-anki-tab${nodeTab === "propositions" ? " is-active" : ""}`,
				`Graph proposition cards (${nodeData.propositionItems.length})`,
			);
			pTab.type = "button";
			pTab.addEventListener("click", () => {
				nodeTab = "propositions";
				renderNodeResults();
			});

			tabs.append(qTab, pTab);
			nodeResultsHost.append(tabs);

			const tabBody = el("div");
			tabBody.style.marginTop = "10px";
			nodeResultsHost.append(tabBody);

			mountSelectableItemList({
				container: tabBody,
				signal: ns,
				getItems: () => (nodeTab === "questions" ? nodeData?.sessionItems ?? [] : nodeData?.propositionItems ?? []),
				emptyMessage:
					nodeTab === "questions"
						? "No lesson questions or practice problems matched these nodes yet. Switch to Graph proposition cards to export the nodes directly."
						: "No graph propositions selected.",
				showOutcomeFilters: nodeTab === "questions",
				showSourceName: true,
			});
		};

		let nodeRequestVersion = 0;
		const loadNodeItems = async () => {
			const req = ++nodeRequestVersion;
			if (selectedNodeIds.length === 0) {
				nodeData = null;
				nodeError = "";
				nodeLoading = false;
				renderNodeResults();
				return;
			}
			nodeLoading = true;
			nodeError = "";
			renderNodeResults();
			try {
				const res = await ctx.call<NodeItemsResult>("get-node-items", {
					propositionIds: selectedNodeIds,
					includeSessionQuestions,
				});
				if (req !== nodeRequestVersion || scope.signal.aborted) return;
				nodeData = res;
				if (res.sessionItems.length === 0 && res.propositionItems.length > 0) {
					nodeTab = "propositions";
				}
			} catch (error) {
				if (req !== nodeRequestVersion || scope.signal.aborted) return;
				nodeError = errorMessage(error);
			} finally {
				if (req === nodeRequestVersion && !scope.signal.aborted) {
					nodeLoading = false;
					renderNodeResults();
				}
			}
		};

		const pickerHandle = ctx.ui.mountKnowledgePicker(
			pickerSlot,
			{
				value: selectedNodeIds,
				onChange: (ids) => {
					selectedNodeIds = [...ids];
					pickerHandle.update({ value: selectedNodeIds });
					void loadNodeItems();
				},
			},
			{ signal: scope.signal },
		);
		scope.signal.addEventListener("abort", () => pickerHandle.dispose(), { once: true });

		includeLinkedBox.addEventListener("change", () => {
			includeSessionQuestions = includeLinkedBox.checked;
			void loadNodeItems();
		});
		renderNodeResults();

		// 2) Sessions Library
		const sessionsCard = el("div", "lh-anki-card");
		const sessionsTop = el("div", "lh-anki-row-between");
		sessionsTop.append(el("h2", "lh-anki-subheading", "Sessions"));
		const sessionsTools = el("div", "lh-anki-row");
		const searchInput = el("input", "lh-anki-input");
		searchInput.type = "search";
		searchInput.placeholder = "Filter sessions...";
		searchInput.setAttribute("aria-label", "Filter sessions");
		sessionsTools.append(searchInput);

		let sessionsList: SessionSummaryItem[] = [];
		let sessionsLoading = true;
		let sessionsError = "";
		let sessionsStatus = "";
		let sessionsStatusKind: "idle" | "ok" | "error" = "idle";
		let sessionsScope: AbortController | null = null;

		mountButton(
			sessionsTools,
			"Refresh",
			() => loadSessions(),
			scope.signal,
			{ size: "xs", variant: "ghost", icon: REFRESH_ICON },
		);
		sessionsTop.append(sessionsTools);
		sessionsCard.append(sessionsTop);

		const sessionsHost = el("div");
		sessionsCard.append(sessionsHost);
		root.append(sessionsCard);

		const renderSessions = () => {
			if (scope.signal.aborted) return;
			sessionsScope?.abort();
			sessionsScope = combinedLifetime(scope.signal);
			const ss = sessionsScope.signal;
			sessionsHost.textContent = "";

			if (sessionsStatus) {
				const st = el(
					"p",
					`lh-anki-status${sessionsStatusKind === "error" ? " is-error" : sessionsStatusKind === "ok" ? " is-ok" : ""}`,
					sessionsStatus,
				);
				st.style.marginBottom = "8px";
				sessionsHost.append(st);
			}
			if (sessionsError) {
				const errEl = el("p", "lh-anki-status is-error", sessionsError);
				errEl.setAttribute("role", "alert");
				sessionsHost.append(errEl);
				return;
			}
			if (sessionsLoading) {
				sessionsHost.append(el("p", "lh-anki-muted", "Loading sessions..."));
				return;
			}

			const query = searchInput.value.trim().toLocaleLowerCase();
			const filtered = sessionsList.filter(
				(s) =>
					!query ||
					s.title.toLocaleLowerCase().includes(query) ||
					s.targetDeck.toLocaleLowerCase().includes(query),
			);

			if (filtered.length === 0) {
				sessionsHost.append(
					el(
						"p",
						"lh-anki-muted",
						sessionsList.length === 0
							? "No teaching or practice sessions found yet."
							: "No sessions match your search.",
					),
				);
				return;
			}

			const list = el("div", "lh-anki-list");
			for (const session of filtered) {
				const row = el("div", "lh-anki-item");
				const body = el("div", "lh-anki-item-body");
				body.append(el("div", "lh-anki-item-title", session.title));

				const meta = el("div", "lh-anki-item-meta");
				mountBadge(meta, session.kind === "practice" ? "Practice" : "Teaching", ss, session.kind === "practice" ? "#3b82f6" : "#06b6d4");
				mountBadge(meta, `${session.eligibleItems} eligible`, ss);
				if (session.exportedCount > 0) {
					mountBadge(meta, `${session.exportedCount} saved`, ss, "#22c55e");
				}
				meta.append(el("span", "lh-anki-muted", `Deck: ${session.targetDeck}`));
				body.append(meta);

				const actions = el("div", "lh-anki-item-actions");
				mountButton(
					actions,
					"Pick items",
					() => openSessionDetailDialog(session, scope.signal),
					ss,
					{ size: "xs", variant: "outline", disabled: session.totalItems === 0 },
				);
				mountButton(
					actions,
					"Export all",
					async () => {
						sessionsStatusKind = "idle";
						sessionsStatus = `Exporting "${session.title}"...`;
						renderSessions();
						try {
							const res = await ctx.call<BatchExportResult>("export-session", { sessionId: session.id });
							publishState(res.state);
							const okCount = res.saved + res.updated;
							sessionsStatusKind = res.failed > 0 ? "error" : "ok";
							sessionsStatus =
								res.failed === 0
									? `Exported ${okCount} items from "${session.title}" (${res.saved} new, ${res.updated} updated).`
									: `Exported ${okCount} items from "${session.title}"; ${res.failed} failed.`;
							await loadSessions();
						} catch (error) {
							sessionsStatusKind = "error";
							sessionsStatus = errorMessage(error);
							if (!scope.signal.aborted) renderSessions();
						}
					},
					ss,
					{ size: "xs", variant: "secondary", disabled: session.eligibleItems === 0 },
				);

				row.append(body, actions);
				list.append(row);
			}
			sessionsHost.append(list);
		};

		const loadSessions = async () => {
			sessionsLoading = true;
			sessionsError = "";
			renderSessions();
			try {
				const list = await ctx.call<SessionSummaryItem[]>("list-sessions");
				if (scope.signal.aborted) return;
				sessionsList = list;
			} catch (error) {
				if (scope.signal.aborted) return;
				sessionsError = errorMessage(error);
			} finally {
				if (!scope.signal.aborted) {
					sessionsLoading = false;
					renderSessions();
				}
			}
		};

		searchInput.addEventListener("input", () => renderSessions());
		void loadSessions();

		// 3) Recent Exports Log
		const logCard = el("div", "lh-anki-card");
		logCard.append(el("h2", "lh-anki-subheading", "Recent exports"));
		const logHost = el("div", "lh-anki-log");
		logCard.append(logHost);
		root.append(logCard);

		let logScope: AbortController | null = null;
		const renderLog = () => {
			if (scope.signal.aborted) return;
			logScope?.abort();
			logScope = combinedLifetime(scope.signal);
			logHost.textContent = "";

			const entries = state.recentLog.slice(0, 15);
			if (entries.length === 0) {
				logHost.append(el("p", "lh-anki-muted", "No exports recorded yet."));
				return;
			}
			for (const entry of entries) {
				const row = el("div", "lh-anki-log-row");
				mountBadge(
					row,
					entry.status === "error" ? "Error" : entry.status === "updated" ? "Updated" : "Saved",
					logScope.signal,
					entry.status === "error" ? "#ef4444" : "#22c55e",
				);
				if (entry.trigger === "auto") mountBadge(row, "Auto", logScope.signal, "#3b82f6");
				row.append(
					el("span", "lh-anki-log-label", entry.label),
					el("span", "lh-anki-muted", entry.error ? entry.error : entry.deck),
					el("span", "lh-anki-muted", formatShortTime(entry.at)),
				);
				logHost.append(row);
			}
		};

		observeState(() => {
			renderLog();
			if (selectedNodeIds.length > 0 && nodeData) renderNodeResults();
		}, scope.signal);

		return () => {
			scope.abort();
			root.remove();
		};
	};

	/** Settings rows builder */
	const buildSettingsRows = (settings: AnkiSettings): PluginSettingsRow[] => [
		{
			key: "ankiConnectUrl",
			type: "text",
			label: "AnkiConnect URL",
			description: "Local desktop AnkiConnect endpoint (default http://127.0.0.1:8765).",
			value: settings.ankiConnectUrl,
			validate: validateAnkiUrl,
			async onChange(value) {
				await updateSettings({ ankiConnectUrl: value });
				void refreshHealth().catch(() => undefined);
			},
		},
		{
			key: "rootDeck",
			type: "text",
			label: "Root deck",
			description: "Top-level Anki deck created automatically on first export.",
			value: settings.rootDeck,
			validate: validateRootDeck,
			async onChange(value) {
				await updateSettings({ rootDeck: value });
			},
		},
		{
			key: "deckGrouping",
			type: "dropdown",
			label: "Deck grouping",
			description: "Choose whether exported cards group into per-session subdecks, a single flat deck, or by item type.",
			value: settings.deckGrouping,
			options: DECK_GROUPING_OPTIONS,
			async onChange(value) {
				await updateSettings({ deckGrouping: value as DeckGrouping });
			},
		},
		{
			key: "autoSaveCorrect",
			type: "toggle",
			label: "Auto-save correct answers",
			description: "Automatically export newly answered correct quizzes and practice problems with solved / solvedWithHints outcomes.",
			value: settings.autoSaveCorrect,
			async onChange(value) {
				await updateSettings({ autoSaveCorrect: value });
			},
		},
		{
			key: "autoSaveIncorrect",
			type: "toggle",
			label: "Auto-save incorrect answers",
			description: "Automatically export newly answered incorrect / don't-know questions and surrendered practice problems.",
			value: settings.autoSaveIncorrect,
			async onChange(value) {
				await updateSettings({ autoSaveIncorrect: value });
			},
		},
		{
			key: "autoSaveExplain",
			type: "toggle",
			label: "Auto-save free-recall (explain & recall)",
			description: "Automatically export newly answered explain and recall questions using their committed model answer.",
			value: settings.autoSaveExplain,
			async onChange(value) {
				await updateSettings({ autoSaveExplain: value });
			},
		},
		{
			key: "includeQuiz",
			type: "toggle",
			label: "Send multiple-choice quizzes",
			description: "Include teaching quiz and probe multiple-choice questions in auto-save and bulk exports.",
			value: settings.includeQuiz,
			async onChange(value) {
				await updateSettings({ includeQuiz: value });
			},
		},
		{
			key: "includeExplain",
			type: "toggle",
			label: "Send free-recall / explain questions",
			description: "Include explain and recall questions with committed answers in auto-save and bulk exports.",
			value: settings.includeExplain,
			async onChange(value) {
				await updateSettings({ includeExplain: value });
			},
		},
		{
			key: "includePractice",
			type: "toggle",
			label: "Send practice problems",
			description: "Include practice problems (and compatible plugin problems with model solutions) in auto-save and bulk exports.",
			value: settings.includePractice,
			async onChange(value) {
				await updateSettings({ includePractice: value });
			},
		},
		{
			key: "generateDistractors",
			type: "toggle",
			label: "Generate interactive multiple-choice distractors",
			description: "Fill concise free-form answers (<= 180 chars) with up to 4 interactive choices drawn from the same session.",
			value: settings.generateDistractors,
			async onChange(value) {
				await updateSettings({ generateDistractors: value });
			},
		},
		{
			key: "includeExplanation",
			type: "toggle",
			label: "Include explanations & reasoning chains",
			description: "Populate the Solution section on the back of exported Anki cards when available.",
			value: settings.includeExplanation,
			async onChange(value) {
				await updateSettings({ includeExplanation: value });
			},
		},
		{
			key: "includeDetails",
			type: "toggle",
			label: "Include question context / details",
			description: "Append optional question details or extra instructions beneath the question prompt.",
			value: settings.includeDetails,
			async onChange(value) {
				await updateSettings({ includeDetails: value });
			},
		},
		{
			key: "includeTags",
			type: "toggle",
			label: "Include LearnHarness tags",
			description: "Attach learnharness, kind-*, mode-*, and target-* tags to exported notes.",
			value: settings.includeTags,
			async onChange(value) {
				await updateSettings({ includeTags: value });
			},
		},
	];

	const cleanups: Array<() => void> = [];

	// Register dedicated Settings mount (connection tester + native settings rows)
	cleanups.push(
		ctx.registerSettings((container, signal) => {
			const scope = combinedLifetime(signal, ctx.signal);
			const root = el("div", "lh-anki-root lh-anki-settings");

			const healthCard = el("div", "lh-anki-card");
			const topRow = el("div", "lh-anki-row-between");
			topRow.append(el("span", "lh-anki-subheading", "AnkiConnect status"));
			mountHealthStrip(topRow, scope.signal);
			healthCard.append(topRow);
			const detailLine = el("p", "lh-anki-muted");
			observeHealth((h) => {
				if (!h) detailLine.textContent = "Desktop Anki must be running with the AnkiConnect add-on installed.";
				else if (h.ok) detailLine.textContent = `Connected to ${h.endpoint}.`;
				else detailLine.textContent = h.error ?? `Cannot reach ${h.endpoint}.`;
			}, scope.signal);
			healthCard.append(detailLine);
			root.append(healthCard);

			const rowsHost = el("div");
			root.append(rowsHost);
			let rowsHandle: PluginWidgetHandle<PluginSettingsSchema> | undefined;

			observeState((s) => {
				const rows = buildSettingsRows(s.settings);
				if (rowsHandle) rowsHandle.update({ rows });
				else rowsHandle = ctx.ui.mountSettingsRows(rowsHost, { rows }, { signal: scope.signal });
			}, scope.signal);

			container.append(root);
			return () => {
				rowsHandle?.dispose();
				scope.abort();
				root.remove();
			};
		}),
	);

	// Register Hub View
	cleanups.push(
		ctx.registerView({
			id: "anki-hub",
			name: "Anki Export",
			mount: mountHubView,
		}),
	);

	// Action 1: Open Anki Hub (Sidebar + Graph)
	cleanups.push(
		ctx.registerAction({
			id: "open-anki-hub",
			name: "Anki Export",
			icon: ANKI_STAR_ICON,
			run() {
				ctx.app.openView("anki-hub");
			},
		}),
	);
	cleanups.push(ctx.placeAction({ id: "anki-sidebar", actionId: "open-anki-hub", location: "sidebar" }));
	cleanups.push(ctx.placeAction({ id: "anki-graph", actionId: "open-anki-hub", location: "graph" }));

	// Action 2: Session Top-Bar panel (Teaching & Practice) + Shortcut Ctrl/Cmd+Shift+A
	cleanups.push(
		ctx.registerAction({
			id: "session-anki-panel",
			name: "Anki",
			icon: ANKI_STAR_ICON,
			shortcut: {
				scope: { sessions: ["teaching", "practice"] },
				defaultBinding: "mod+shift+a",
			},
			run(context) {
				if (context.surface !== "session") return;
				openSessionAnkiSurface(context);
			},
		}),
	);
	cleanups.push(
		ctx.placeAction({
			id: "anki-session-top-bar",
			actionId: "session-anki-panel",
			location: "top-bar",
			sessions: ["teaching", "practice"],
		}),
	);

	// Action 3: One-key quick-save current question/problem (Ctrl/Cmd+Alt+A)
	cleanups.push(
		ctx.registerAction({
			id: "quick-save-current",
			name: "Quick-save current question to Anki",
			icon: SEND_ICON,
			shortcut: {
				scope: { sessions: ["teaching", "practice"] },
				defaultBinding: "mod+alt+a",
			},
			async run(context) {
				if (context.surface !== "session") return;
				const items = extractSessionItems(context.view.messages, {
					chatId: context.sessionId,
					sessionTitle: context.view.title,
					exported: state.exported,
				});
				const target = findCurrentSessionItem(context, items);
				if (!target) {
					throw new Error("No exportable question or practice problem in this session yet.");
				}
				const res = await ctx.call<BatchExportResult>("export-items", { items: [target] });
				publishState(res.state);
				const first = res.results[0];
				if (!first?.ok) {
					throw new Error(first?.error ?? "Could not save question to Anki.");
				}
				let dlgHandle: PluginWidgetHandle<{ title: string; content: HTMLElement }> | undefined;
				const box = el("div", "lh-anki-root lh-anki-dialog");
				box.append(
					el("h2", "lh-anki-dialog-heading", first.updated ? "Updated in Anki" : "Saved to Anki"),
					el("p", "lh-anki-muted", `Deck: ${first.deck ?? state.settings.rootDeck}`),
					el("div", "lh-anki-item-title", plainPreview(target.rawQuestion, 180)),
				);
				const footer = el("div", "lh-anki-row");
				mountButton(footer, "Done", () => dlgHandle?.dispose(), ctx.signal, { variant: "default" });
				box.append(footer);
				dlgHandle = ctx.ui.openDialog({ title: "Saved to Anki", content: box }, { signal: ctx.signal });
			},
		}),
	);

	// Live backend push notifications & reconnect resync
	cleanups.push(
		ctx.onNotification((event) => {
			if (event.topic === "state-changed" && event.data && typeof event.data === "object") {
				publishState(event.data as PluginStateSnapshot);
			}
		}),
	);
	cleanups.push(
		ctx.onResync(() => {
			void refreshState().catch(() => undefined);
		}),
	);

	// Initial state fetch
	void refreshState().catch(() => undefined);

	return () => {
		disposed = true;
		if (openSurfaceState) closeSessionSurface(openSurfaceState);
		for (const fn of cleanups) fn();
	};
}
