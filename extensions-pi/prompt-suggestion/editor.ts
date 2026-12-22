/**
 * Editor decoration and factory composition for rendering dim prompt-suggestion
 * placeholders in an empty input box and accepting them with Right Arrow.
 *
 * Runtime-dependency-free (uses `import type` only) so unit tests run directly with `node --test`.
 */

import type { EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";

export const WRAPPED_EDITOR_FACTORY = Symbol.for("pi.prompt-suggestion.wrappedFactory");
export const DECORATED_EDITOR = Symbol.for("pi.prompt-suggestion.decoratedEditor");
const RECAP_FACTORY_TAG = Symbol.for("pi.recap.wrappedEditorFactory");

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

export type DecoratableEditor = EditorComponent & {
	focused?: boolean;
	getPaddingX?: () => number;
	isShowingAutocomplete?: () => boolean;
};

export interface EditorTuiPrimitives {
	cursorMarker: string;
	renderFakeCursor: (text: string) => string;
	visibleWidth: (text: string) => number;
	truncateToWidth: (text: string, maxWidth: number, ellipsis?: string) => string;
	wrapLines: (text: string, width: number) => string[];
	isRightArrow: (data: string) => boolean;
}

export interface DecorateEditorOptions extends EditorTuiPrimitives {
	getSuggestion: () => string | undefined;
	clearSuggestion: () => void;
	stylePlaceholder: (text: string) => string;
	requestRender?: () => void;
	getTerminalRows?: () => number | undefined;
	onSubmit?: (text: string) => void;
	onTextChange?: (text: string) => void;
}

export function isWrappedEditorFactory(factory: unknown): boolean {
	return typeof factory === "function" && Boolean((factory as { [WRAPPED_EDITOR_FACTORY]?: boolean })[WRAPPED_EDITOR_FACTORY]);
}

export function markWrappedEditorFactory<T extends EditorFactory>(factory: T, previousFactory?: unknown): T {
	Object.defineProperty(factory, WRAPPED_EDITOR_FACTORY, {
		value: true,
		configurable: true,
	});
	const recapTag = (previousFactory as { [RECAP_FACTORY_TAG]?: unknown } | undefined)?.[RECAP_FACTORY_TAG];
	if (recapTag !== undefined) {
		Object.defineProperty(factory, RECAP_FACTORY_TAG, {
			value: recapTag,
			configurable: true,
		});
	}
	return factory;
}

function isAutocompleteOpen(editor: DecoratableEditor): boolean {
	return typeof editor.isShowingAutocomplete === "function" && editor.isShowingAutocomplete();
}

function normalizePlaceholderText(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
}

/**
 * Decorate an `EditorComponent` instance in place so its prototype chain, `CustomEditor`
 * `actionHandlers`, `embedWorkingStatus`, and sibling custom key handlers (such as
 * `prompt-stash` Ctrl+S) remain intact.
 */
export function decorateEditorWithPlaceholder<TEditor extends DecoratableEditor>(
	base: TEditor,
	options: DecorateEditorOptions,
): TEditor {
	if ((base as { [DECORATED_EDITOR]?: boolean })[DECORATED_EDITOR]) {
		return base;
	}
	Object.defineProperty(base, DECORATED_EDITOR, {
		value: true,
		configurable: true,
	});

	const origHandleInput = base.handleInput.bind(base);
	const origRender = base.render.bind(base);

	// Intercept `onSubmit` via chained property descriptor because InteractiveMode assigns
	// `newEditor.onSubmit = this.defaultEditor.onSubmit` after calling the editor factory,
	// and sibling extensions (such as `recap`) may already own an `onSubmit` descriptor.
	const prevDesc = Object.getOwnPropertyDescriptor(base, "onSubmit");
	let fallbackDownstream = prevDesc && "value" in prevDesc ? prevDesc.value : base.onSubmit;
	Object.defineProperty(base, "onSubmit", {
		configurable: true,
		enumerable: true,
		get() {
			const currentDownstream = prevDesc?.get ? prevDesc.get.call(base) : fallbackDownstream;
			if (!currentDownstream) return undefined;
			return (text: string) => {
				options.onSubmit?.(text);
				return currentDownstream(text);
			};
		},
		set(fn: ((text: string) => void) | undefined) {
			if (prevDesc?.set) {
				prevDesc.set.call(base, fn);
			} else {
				fallbackDownstream = fn;
			}
		},
	});

	base.handleInput = (data: string): void => {
		const suggestion = options.getSuggestion();
		if (suggestion && base.getText() === "" && !isAutocompleteOpen(base) && options.isRightArrow(data)) {
			options.clearSuggestion();
			base.setText(suggestion);
			options.onTextChange?.(base.getText());
			options.requestRender?.();
			return;
		}
		const before = base.getText();
		origHandleInput(data);
		const after = base.getText();
		if (after !== before) {
			options.onTextChange?.(after);
		}
	};

	(base as EditorComponent).render = (width: number): readonly string[] => {
		const baseLines = origRender(width);
		const suggestion = options.getSuggestion();
		if (!suggestion || width <= 0 || baseLines.length < 2 || base.getText() !== "" || isAutocompleteOpen(base)) {
			return baseLines;
		}

		const rawPadding = typeof base.getPaddingX === "function" ? base.getPaddingX() : 0;
		const safePadding = Number.isFinite(rawPadding) ? Math.max(0, Math.floor(rawPadding)) : 0;
		const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
		const paddingX = Math.min(safePadding, maxPadding);
		const contentWidth = Math.max(1, width - paddingX * 2);
		const layoutWidth = Math.max(1, contentWidth - (paddingX > 0 ? 0 : 1));

		const normalized = normalizePlaceholderText(suggestion);
		let visualLines = options.wrapLines(normalized, layoutWidth);
		if (visualLines.length === 0) {
			visualLines = [""];
		}

		const rows = options.getTerminalRows?.();
		const terminalRows = typeof rows === "number" && Number.isFinite(rows) && rows > 0 ? rows : 24;
		const maxVisibleLines = Math.max(5, Math.floor(terminalRows * 0.3));
		if (visualLines.length > maxVisibleLines) {
			const capped = visualLines.slice(0, maxVisibleLines);
			const lastIdx = maxVisibleLines - 1;
			capped[lastIdx] = options.truncateToWidth(`${capped[lastIdx] ?? ""}…`, layoutWidth, "…");
			visualLines = capped;
		}

		const leftPad = " ".repeat(paddingX);
		const middleLines: string[] = [];

		for (let idx = 0; idx < visualLines.length; idx++) {
			const lineText = options.truncateToWidth(visualLines[idx] ?? "", layoutWidth, "");
			if (idx === 0) {
				const firstSeg = graphemeSegmenter.segment(lineText)[Symbol.iterator]().next().value as
					| Intl.SegmentData
					| undefined;
				let atCursor = firstSeg?.segment ?? " ";
				let afterCursor = firstSeg ? lineText.slice(atCursor.length) : "";
				if (options.visibleWidth(atCursor) > contentWidth) {
					atCursor = " ";
					afterCursor = "";
				}

				const marker = base.focused ? options.cursorMarker : "";
				const cursorCell = options.renderFakeCursor(options.stylePlaceholder(atCursor));
				const restCells = afterCursor.length > 0 ? options.stylePlaceholder(afterCursor) : "";
				const lineVisWidth = options.visibleWidth(atCursor) + options.visibleWidth(afterCursor);
				const fill = " ".repeat(Math.max(0, contentWidth - lineVisWidth));
				const rightPad = lineVisWidth > contentWidth && paddingX > 0 ? leftPad.slice(1) : leftPad;
				middleLines.push(`${leftPad}${marker}${cursorCell}${restCells}${fill}${rightPad}`);
			} else {
				const lineVisWidth = options.visibleWidth(lineText);
				const styled = lineText.length > 0 ? options.stylePlaceholder(lineText) : "";
				const fill = " ".repeat(Math.max(0, contentWidth - lineVisWidth));
				middleLines.push(`${leftPad}${styled}${fill}${leftPad}`);
			}
		}

		return [baseLines[0]!, ...middleLines, baseLines[baseLines.length - 1]!];
	};

	return base;
}
