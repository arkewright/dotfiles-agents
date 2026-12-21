/**
 * Composable CustomEditor wrapper for recap:
 * - Preserves any previously installed custom editor factory (such as `prompt-stash`)
 * - Renders animated `"⠹ Recaping"` placeholder or current session name on the right top border
 * - Intercepts `/resume` submission and `app.session.resume` hotkey to open the recap-aware selector
 */

import {
	CustomEditor,
	type ExtensionContext,
	type ExtensionUIContext,
	type KeybindingsManager,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	type EditorComponent,
	type EditorTheme,
	sliceByColumn,
	stripTerminalSequences,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { sanitizeSingleLine } from "./recap.ts";

export const RECAP_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const RECAP_SPINNER_INTERVAL_MS = 80;
export const RECAP_PLACEHOLDER_TEXT = "Recaping";

const RECAP_FACTORY_TAG = Symbol.for("pi.recap.wrappedEditorFactory");
const RECAP_DECORATED_EDITOR = Symbol.for("pi.recap.decoratedEditor");
const RECAP_ONSUBMIT_GETTER = Symbol.for("pi.recap.onSubmitGetter");
const PROMPT_SUGGESTION_FACTORY_TAG = Symbol.for("pi.prompt-suggestion.wrappedFactory");

export interface CompositeRightTopBorderOptions {
	baseLine: string;
	width: number;
	borderColor: (text: string) => string;
	badge: string | undefined;
	compactFallbackBadge?: string;
}

/**
 * Composite `badge` onto the trailing `"─"` run on the right side of `baseLine`,
 * preserving left working indicators, centered `↑ N more` labels, and exact column width.
 */
export function compositeRightTopBorder(options: CompositeRightTopBorderOptions): string {
	const { baseLine, borderColor, badge, compactFallbackBadge } = options;
	if (!badge) return baseLine;

	const actualWidth = visibleWidth(baseLine);
	if (actualWidth < 6) return baseLine;

	const plain = stripTerminalSequences(baseLine);
	const trailingMatch = /─+$/.exec(plain);
	const trailingDashes = trailingMatch ? trailingMatch[0]!.length : 0;

	// Require at least 1 leading "─" before " " + badge + " ──" (badgeWidth + 5 columns).
	const availableForBadge = trailingDashes - 5;
	const maxBadgeCols = Math.min(availableForBadge, Math.max(12, Math.floor(actualWidth * 0.45)));

	if (maxBadgeCols >= 4) {
		const fittedBadge = visibleWidth(badge) > maxBadgeCols ? truncateToWidth(badge, maxBadgeCols, "…") : badge;
		const badgeCols = visibleWidth(fittedBadge);
		if (badgeCols > 0 && trailingDashes >= badgeCols + 5) {
			const replaceCols = badgeCols + 4; // " " + fittedBadge + " ──"
			const leftCols = actualWidth - replaceCols;
			return `${sliceByColumn(baseLine, 0, leftCols, true)}${borderColor(" ")}${fittedBadge}${borderColor(" ──")}`;
		}
	}

	if (compactFallbackBadge) {
		const fallbackCols = visibleWidth(compactFallbackBadge);
		if (fallbackCols > 0 && trailingDashes >= fallbackCols + 5) {
			const replaceCols = fallbackCols + 4;
			const leftCols = actualWidth - replaceCols;
			return `${sliceByColumn(baseLine, 0, leftCols, true)}${borderColor(" ")}${compactFallbackBadge}${borderColor(" ──")}`;
		}
	}

	return baseLine;
}

export interface RecapEditorControllerOptions {
	getSessionName: () => string | undefined;
	isRecapping: () => boolean;
	onOpenResume: () => boolean;
}

export interface RecapEditorController {
	/** Install or re-wrap the active custom editor component idempotently. */
	ensureInstalled(ctx: ExtensionContext): void;
	/** Start or stop the 80ms spinner timer based on `isRecapping()` and request a render. */
	syncState(): void;
	/** Force a TUI render if mounted. */
	requestRender(): void;
	/** Current spinner frame glyph. */
	getFrame(): string;
	/** Stop any active spinner timer and release UI references. */
	dispose(): void;
}

interface BorderCapableEditor extends EditorComponent {
	borderColor?: (text: string) => string;
	renderTopBorder?: (width: number, hiddenLineCount: number) => string;
	isShowingAutocomplete?: () => boolean;
}

type EditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;

type TaggedEditorFactory = EditorFactory & {
	[RECAP_FACTORY_TAG]?: RecapEditorController;
};

export function createRecapEditorController(options: RecapEditorControllerOptions): RecapEditorController {
	let activeTui: TUI | undefined;
	let activeCtx: ExtensionContext | undefined;
	let frameIndex = 2; // Starts on "⠹" so initial render matches "⠹ Recaping" immediately
	let timer: ReturnType<typeof setInterval> | undefined;

	const styleFg = (color: ThemeColor, text: string): string => {
		try {
			const fg = activeCtx?.ui?.theme?.fg;
			if (typeof fg === "function") {
				return fg.call(activeCtx!.ui.theme, color, text);
			}
		} catch {
			// Stale context or stub theme without fg().
		}
		return text;
	};

	const requestRender = (): void => {
		try {
			activeTui?.requestRender?.();
		} catch {
			// Ignore disposed TUI errors.
		}
	};

	const stopTimer = (): void => {
		if (timer !== undefined) {
			clearInterval(timer);
			timer = undefined;
		}
	};

	const syncState = (): void => {
		if (options.isRecapping()) {
			if (timer === undefined) {
				frameIndex = 2; // "⠹"
				timer = setInterval(() => {
					if (!options.isRecapping()) {
						stopTimer();
						requestRender();
						return;
					}
					frameIndex = (frameIndex + 1) % RECAP_SPINNER_FRAMES.length;
					requestRender();
				}, RECAP_SPINNER_INTERVAL_MS);
				timer.unref?.();
			}
		} else {
			stopTimer();
		}
		requestRender();
	};

	const buildRightBadge = (): { badge?: string; compactFallbackBadge?: string } => {
		if (options.isRecapping()) {
			const glyph = RECAP_SPINNER_FRAMES[frameIndex] ?? "⠹";
			const styledGlyph = styleFg("accent", glyph);
			const styledLabel = styleFg("muted", RECAP_PLACEHOLDER_TEXT);
			return {
				badge: `${styledGlyph} ${styledLabel}`,
				compactFallbackBadge: styledGlyph,
			};
		}
		const rawName = options.getSessionName();
		if (!rawName) return {};
		const cleanName = sanitizeSingleLine(rawName);
		if (!cleanName) return {};
		return {
			badge: styleFg("muted", cleanName),
		};
	};

	const installChainedOnSubmit = (editor: BorderCapableEditor): void => {
		const prevDesc = Object.getOwnPropertyDescriptor(editor, "onSubmit");
		if ((prevDesc?.get as { [RECAP_ONSUBMIT_GETTER]?: boolean } | undefined)?.[RECAP_ONSUBMIT_GETTER]) {
			return;
		}
		let fallbackDownstream: ((text: string) => void) | undefined =
			prevDesc && "value" in prevDesc ? prevDesc.value : editor.onSubmit;

		const getter = function (this: BorderCapableEditor) {
			const currentDownstream = prevDesc?.get ? prevDesc.get.call(editor) : fallbackDownstream;
			return (text: string): void => {
				if (text.trim() === "/resume" && options.onOpenResume()) {
					return;
				}
				currentDownstream?.(text);
			};
		};
		Object.defineProperty(getter, RECAP_ONSUBMIT_GETTER, { value: true });

		Object.defineProperty(editor, "onSubmit", {
			configurable: true,
			enumerable: true,
			get: getter,
			set(next: ((text: string) => void) | undefined) {
				if (prevDesc?.set) {
					prevDesc.set.call(editor, next);
				} else {
					fallbackDownstream = next;
				}
			},
		});
	};

	const decorateEditor = (
		editor: BorderCapableEditor,
		tui: TUI,
		editorTheme: EditorTheme,
		keybindings: KeybindingsManager,
	): EditorComponent => {
		activeTui = tui;

		if ((editor as { [RECAP_DECORATED_EDITOR]?: boolean })[RECAP_DECORATED_EDITOR]) {
			// Ensure our chained onSubmit stays on top if an outer factory re-defined onSubmit.
			installChainedOnSubmit(editor);
			return editor;
		}
		Object.defineProperty(editor, RECAP_DECORATED_EDITOR, {
			value: true,
			configurable: true,
		});

		if (typeof editor.renderTopBorder === "function") {
			const origRenderTopBorder = editor.renderTopBorder.bind(editor);
			editor.renderTopBorder = (width: number, hiddenLineCount: number): string => {
				const baseLine = origRenderTopBorder(width, hiddenLineCount);
				const borderColor = editor.borderColor ?? editorTheme.borderColor ?? ((s: string) => s);
				const { badge, compactFallbackBadge } = buildRightBadge();
				return compositeRightTopBorder({
					baseLine,
					width,
					borderColor,
					badge,
					compactFallbackBadge,
				});
			};
		}

		// Intercept `/resume` submissions before InteractiveMode's built-in `/resume` branch runs,
		// chaining cleanly with sibling descriptors (such as `prompt-suggestion`).
		installChainedOnSubmit(editor);
		queueMicrotask(() => {
			installChainedOnSubmit(editor);
		});

		// Intercept `app.session.resume` hotkey while preserving base editor shortcuts (e.g. Ctrl+S stash).
		const origHandleInput = editor.handleInput.bind(editor);
		editor.handleInput = (data: string): void => {
			if (
				!editor.isShowingAutocomplete?.() &&
				typeof keybindings?.matches === "function" &&
				keybindings.matches(data, "app.session.resume")
			) {
				if (options.onOpenResume()) {
					return;
				}
			}
			origHandleInput(data);
		};

		syncState();
		return editor;
	};

	const controller: RecapEditorController = {
		ensureInstalled(ctx: ExtensionContext): void {
			activeCtx = ctx;
			let currentFactory: TaggedEditorFactory | undefined;
			try {
				currentFactory = ctx.ui.getEditorComponent() as TaggedEditorFactory | undefined;
			} catch {
				return;
			}
			if (currentFactory?.[RECAP_FACTORY_TAG] === controller) {
				return;
			}

			const baseFactory = currentFactory;
			const wrappedFactory: TaggedEditorFactory = (tui, editorTheme, keybindings) => {
				const baseEditor = baseFactory
					? baseFactory(tui, editorTheme, keybindings)
					: new CustomEditor(tui, editorTheme, keybindings, { embedWorkingStatus: true });
				return decorateEditor(baseEditor as BorderCapableEditor, tui, editorTheme, keybindings);
			};
			wrappedFactory[RECAP_FACTORY_TAG] = controller;
			if (Boolean((baseFactory as { [PROMPT_SUGGESTION_FACTORY_TAG]?: boolean } | undefined)?.[PROMPT_SUGGESTION_FACTORY_TAG])) {
				Object.defineProperty(wrappedFactory, PROMPT_SUGGESTION_FACTORY_TAG, {
					value: true,
					configurable: true,
				});
			}

			try {
				ctx.ui.setEditorComponent(wrappedFactory);
			} catch {
				// UI unavailable or stale context.
			}
		},
		syncState,
		requestRender,
		getFrame(): string {
			return RECAP_SPINNER_FRAMES[frameIndex] ?? "⠹";
		},
		dispose(): void {
			stopTimer();
			activeTui = undefined;
			activeCtx = undefined;
		},
	};

	return controller;
}
