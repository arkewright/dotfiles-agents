import {
	keyText,
	type MessageRenderer,
	type Theme,
	type ToolRenderers,
	truncateToVisualLines,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, MouseRegion, Text, truncateToWidth } from "@earendil-works/pi-tui";

export type AgentBusToolAction = "list" | "send" | "rename" | "kill";

export interface AgentBusToolDetails {
	summary?: string;
	bus?: string;
	name?: string;
	previousName?: string;
	to?: string;
	delivered?: string[];
	compacting?: string[];
	reason?: string;
}

function textArg(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function previewComponent(text: string, theme: Theme, keep: "start" | "end"): Component {
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;
	return {
		render(width) {
			if (cachedLines !== undefined && cachedWidth === width) return cachedLines;
			const { visualLines, skippedCount } = truncateToVisualLines(text, 5, width, 0, keep);
			const direction = keep === "end" ? "earlier" : "more";
			const hint =
				theme.fg("muted", `... (${skippedCount} ${direction} lines, `) +
				theme.fg("dim", keyText("app.tools.expand")) +
				theme.fg("muted", " to expand)");
			cachedLines =
				skippedCount > 0
					? keep === "end"
						? [truncateToWidth(hint, width), ...visualLines]
						: [...visualLines, truncateToWidth(hint, width)]
					: [...visualLines];
			cachedWidth = width;
			return cachedLines;
		},
		invalidate() {
			cachedWidth = undefined;
			cachedLines = undefined;
		},
	};
}

export function createAgentToolRenderers(action: AgentBusToolAction): ToolRenderers {
	return {
		renderCall(args, theme, context) {
			const input = (args ?? {}) as { to?: unknown; message?: unknown; name?: unknown; reason?: unknown };
			let title = `agent ${action}`;
			const metadata: string[] = [];
			if (action === "send") {
				const to = textArg(input.to);
				title += ` ${to ?? "..."}`;
			} else if (action === "rename") {
				const next = textArg(input.name);
				if (next) metadata.push(`→ ${JSON.stringify(next)}`);
			} else if (action === "kill") {
				const reason = textArg(input.reason);
				if (reason) metadata.push(reason);
			}
			let display = theme.fg("toolTitle", theme.bold(title));
			if (metadata.length > 0) display += theme.fg("muted", ` · ${metadata.join(" · ")}`);
			if (action === "send") {
				const message = textArg(input.message);
				if (message) {
					const indented = message.replaceAll("\n", "\n  ");
					display += `\n${theme.fg("toolOutput", `  ${indented}`)}`;
				}
			}
			const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
			component.setText(display);
			return component;
		},
		renderResult(result, options, theme, context) {
			const content = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			const details = result.details as AgentBusToolDetails | undefined;
			const summary = !context.isError && !options.isPartial && typeof details?.summary === "string"
				? details.summary
				: content;
			const output = options.expanded ? content : summary;
			const fallback = options.isPartial
				? `${action === "list" ? "listing" : action === "send" ? "sending" : action === "rename" ? "renaming" : "shutting down"}...`
				: "(no output)";
			const styled = (output || fallback)
				.split("\n")
				.map((line, index) => theme.fg(context.isError ? "error" : "toolOutput", `${index === 0 ? "→ " : "  "}${line}`))
				.join("\n");
			return options.expanded ? new Text(styled, 0, 0) : previewComponent(styled, theme, "start");
		},
	};
}

function mailTitle(header: string): string {
	const match = /^\[agent-mail (.*)\]$/.exec(header);
	return match ? `agent mail · ${match[1]}` : header;
}

function mailBox(content: string, expanded: boolean, outputPad: number, theme: Theme): Box {
	const newline = content.indexOf("\n");
	const header = newline < 0 ? content : content.slice(0, newline);
	const body = newline < 0 ? "" : content.slice(newline + 1);
	const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
	const title = theme.fg("customMessageLabel", theme.bold(mailTitle(header)));
	box.addChild(
		expanded
			? new Text(title, 0, 0)
			: {
					render: (width) => [truncateToWidth(title, width)],
					invalidate() {},
				},
	);
	if (body) {
		const styledBody = body
			.split("\n")
			.map((line) => theme.fg("customMessageText", line))
			.join("\n");
		box.addChild(expanded ? new Text(styledBody, 0, 0) : previewComponent(styledBody, theme, "start"));
	}
	return box;
}

/** Collapsible `agent-mail` renderer with per-message left-click toggle in fullscreen mode. */
export function createAgentMailMessageRenderer(): MessageRenderer {
	const states = new WeakMap<object, { expanded: boolean; globalExpanded: boolean }>();
	return (message, { expanded, outputPad }, theme) => {
		let state = states.get(message);
		if (!state) {
			state = { expanded, globalExpanded: expanded };
			states.set(message, state);
		} else if (state.globalExpanded !== expanded) {
			state.expanded = expanded;
			state.globalExpanded = expanded;
		}
		const viewState = state;
		const content =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("\n");
		let box: Box | undefined;
		let boxExpanded: boolean | undefined;
		const component: Component = {
			render(width) {
				if (!box || boxExpanded !== viewState.expanded) {
					box = mailBox(content, viewState.expanded, outputPad, theme);
					boxExpanded = viewState.expanded;
				}
				return box.render(width);
			},
			invalidate() {
				box = undefined;
			},
		};
		return new MouseRegion(component, (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			viewState.expanded = !viewState.expanded;
			component.invalidate();
			return { handled: true, render: true };
		});
	};
}
