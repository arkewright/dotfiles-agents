import assert from "node:assert/strict";
import { test } from "node:test";
import { decorateEditorWithPlaceholder, isWrappedEditorFactory, markWrappedEditorFactory } from "../editor.ts";

const RIGHT_ARROW = "\x1b[C";
const LEFT_ARROW = "\x1b[D";
const CURSOR_MARK = "<CUR>";

function simpleVisibleWidth(str) {
	const plain = str
		.replaceAll(CURSOR_MARK, "")
		.replace(/\[FC\](.*?)\[\/FC\]/gs, "$1")
		.replace(/\[DIM\](.*?)\[\/DIM\]/gs, "$1");
	let w = 0;
	for (const ch of plain) {
		const cp = ch.codePointAt(0) ?? 0;
		w += cp >= 0x4e00 && cp <= 0x9fff ? 2 : 1;
	}
	return w;
}

function simpleTruncate(str, maxWidth, ellipsis = "") {
	if (simpleVisibleWidth(str) <= maxWidth) return str;
	const ellW = simpleVisibleWidth(ellipsis);
	const budget = Math.max(0, maxWidth - ellW);
	let out = "";
	let used = 0;
	for (const ch of str) {
		const cw = (ch.codePointAt(0) ?? 0) >= 0x4e00 && (ch.codePointAt(0) ?? 0) <= 0x9fff ? 2 : 1;
		if (used + cw > budget) break;
		out += ch;
		used += cw;
	}
	return budget > 0 || ellW <= maxWidth ? out + (ellW <= maxWidth ? ellipsis : "") : "";
}

function simpleWrap(text, width) {
	const out = [];
	for (const rawLine of text.split("\n")) {
		if (!rawLine) {
			out.push("");
			continue;
		}
		let cur = "";
		let curW = 0;
		for (const ch of rawLine) {
			const cw = (ch.codePointAt(0) ?? 0) >= 0x4e00 && (ch.codePointAt(0) ?? 0) <= 0x9fff ? 2 : 1;
			if (curW + cw > width && cur.length > 0) {
				out.push(cur);
				cur = ch;
				curW = cw;
			} else {
				cur += ch;
				curW += cw;
			}
		}
		out.push(cur);
	}
	return out.length > 0 ? out : [""];
}

function createStubEditor({ paddingX = 0, autocomplete = false, focused = true } = {}) {
	let text = "";
	let autocompleteOpen = autocomplete;
	const inputs = [];
	const editor = {
		focused,
		onSubmit: undefined,
		getPaddingX: () => paddingX,
		isShowingAutocomplete: () => autocompleteOpen,
		setAutocompleteOpen: (open) => {
			autocompleteOpen = open;
		},
		getText: () => text,
		setText: (next) => {
			text = next;
		},
		handleInput: (data) => {
			inputs.push(data);
			if (data.length === 1 && data >= " ") {
				text += data;
			}
		},
		render: (width) => {
			const border = "─".repeat(Math.max(0, width));
			const body = text || " ";
			return [border, body.padEnd(Math.max(0, width), " ").slice(0, Math.max(0, width)), border];
		},
		invalidate: () => {},
		get receivedInputs() {
			return inputs;
		},
	};
	return editor;
}

test("renders dim placeholder when empty and accepts on Right Arrow", () => {
	let suggestion = "run just test";
	let renderCalls = 0;
	const submitted = [];
	const interceptedSubmits = [];

	const editor = createStubEditor({ paddingX: 1, focused: true });
	decorateEditorWithPlaceholder(editor, {
		cursorMarker: CURSOR_MARK,
		renderFakeCursor: (t) => `[FC]${t}[/FC]`,
		visibleWidth: simpleVisibleWidth,
		truncateToWidth: simpleTruncate,
		wrapLines: simpleWrap,
		isRightArrow: (d) => d === RIGHT_ARROW,
		getSuggestion: () => suggestion,
		clearSuggestion: () => {
			suggestion = undefined;
		},
		stylePlaceholder: (t) => `[DIM]${t}[/DIM]`,
		requestRender: () => {
			renderCalls++;
		},
		onSubmit: (t) => interceptedSubmits.push(t),
	});

	// Simulate InteractiveMode assigning onSubmit AFTER factory creates the editor.
	editor.onSubmit = (t) => submitted.push(t);

	for (const width of [1, 2, 3, 12, 40]) {
		const lines = editor.render(width);
		assert.ok(lines.length >= 3);
		for (const line of lines) {
			assert.ok(
				simpleVisibleWidth(line) <= width,
				`line "${line}" width ${simpleVisibleWidth(line)} exceeded ${width}`,
			);
		}
	}

	const lines40 = editor.render(40);
	assert.equal(lines40.length, 3);
	assert.ok(lines40[1].includes(`${CURSOR_MARK}[FC][DIM]r[/DIM][/FC][DIM]un just test[/DIM]`));

	// Left arrow does not accept; forwards to base editor.
	editor.handleInput(LEFT_ARROW);
	assert.equal(editor.getText(), "");
	assert.equal(suggestion, "run just test");
	assert.deepEqual(editor.receivedInputs, [LEFT_ARROW]);

	// Right arrow accepts suggestion into editor text, clears suggestion, and requests render.
	editor.handleInput(RIGHT_ARROW);
	assert.equal(editor.getText(), "run just test");
	assert.equal(suggestion, undefined);
	assert.equal(renderCalls, 1);

	// Subsequent Right arrow forwards normally to base editor.
	editor.handleInput(RIGHT_ARROW);
	assert.deepEqual(editor.receivedInputs, [LEFT_ARROW, RIGHT_ARROW]);

	// onSubmit assigned post-decoration triggers both hook and downstream handler.
	editor.onSubmit("run just test");
	assert.deepEqual(interceptedSubmits, ["run just test"]);
	assert.deepEqual(submitted, ["run just test"]);
});

test("hides placeholder and ignores Right Arrow when editor is non-empty or autocomplete is open", () => {
	let suggestion = "next step";
	const editor = createStubEditor({ autocomplete: true, focused: false });
	decorateEditorWithPlaceholder(editor, {
		cursorMarker: CURSOR_MARK,
		renderFakeCursor: (t) => `[FC]${t}[/FC]`,
		visibleWidth: simpleVisibleWidth,
		truncateToWidth: simpleTruncate,
		wrapLines: simpleWrap,
		isRightArrow: (d) => d === RIGHT_ARROW,
		getSuggestion: () => suggestion,
		clearSuggestion: () => {
			suggestion = undefined;
		},
		stylePlaceholder: (t) => `[DIM]${t}[/DIM]`,
	});

	// Autocomplete open -> no placeholder, Right Arrow not hijacked.
	assert.ok(!editor.render(30)[1].includes("[DIM]"));
	editor.handleInput(RIGHT_ARROW);
	assert.equal(editor.getText(), "");
	assert.equal(suggestion, "next step");

	// Close autocomplete -> unfocused editor renders placeholder without CURSOR_MARKER.
	editor.setAutocompleteOpen(false);
	const unfocusedLine = editor.render(30)[1];
	assert.ok(unfocusedLine.includes("[FC][DIM]n[/DIM][/FC][DIM]ext step[/DIM]"));
	assert.ok(!unfocusedLine.includes(CURSOR_MARK));

	// User types 'a' -> editor non-empty -> placeholder disappears & Right Arrow moves cursor normally.
	editor.handleInput("a");
	assert.equal(editor.getText(), "a");
	assert.ok(!editor.render(30)[1].includes("[DIM]"));
	editor.handleInput(RIGHT_ARROW);
	assert.equal(editor.getText(), "a");
	assert.equal(suggestion, "next step", "suggestion remains intact if user clears draft back to empty");
});

test("wrapped factory marker prevents double-wrapping", () => {
	const fn = () => createStubEditor();
	assert.equal(isWrappedEditorFactory(fn), false);
	markWrappedEditorFactory(fn);
	assert.equal(isWrappedEditorFactory(fn), true);
});
