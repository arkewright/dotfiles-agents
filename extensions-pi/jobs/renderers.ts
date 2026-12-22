import { keyText, truncateToVisualLines, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, MouseRegion, Text, truncateToWidth } from "@earendil-works/pi-tui";

export type JobAction = "start" | "watch" | "stop" | "rename";
export interface JobResultDetails {
	id?: string;
	pid?: number;
	dir?: string;
	name?: string;
	tmuxSession?: string;
	tmuxWindowId?: string;
	/** Display-only outcome supplied by execution, never inferred from a successful tool call. */
	summary?: string;
}

export interface TmuxJobsWidgetSnapshot {
	running: number;
	total: number;
	sessionName: string;
	attachCommand: string;
	inCurrentTmux: boolean;
}

/** Width-aware five-line previews shared by tool results and notifications. */
export function jobPreview(text: string, theme: Theme, keep: "start" | "end"): Component {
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

function textArg(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

export function createJobToolRenderers(
	action: JobAction,
	options: {
		watchTimeoutSeconds?: (timeout: number | undefined) => number;
		jobName?: (id: string) => string | undefined;
	} = {},
): ToolRenderers {
	return {
		renderCall(args, theme, context) {
			const input = (args ?? {}) as {
				command?: unknown;
				name?: unknown;
				id?: unknown;
				timeout?: unknown;
				pattern?: unknown;
				signal?: unknown;
			};
			const metadata: string[] = [];
			let title = `job ${action}`;
			if (action === "start") {
				const name = textArg(input.name);
				if (name) title += ` ${JSON.stringify(name)}`;
				if ((input as { pty?: unknown }).pty === true) metadata.push("pty");
				if (typeof input.timeout === "number") metadata.push(`timeout ${input.timeout}s`);
			} else if (action === "rename") {
				const id = textArg(input.id);
				const nextName = textArg(input.name);
				title += ` ${id ?? "..."}`;
				if (nextName) metadata.push(`→ ${JSON.stringify(nextName)}`);
			} else {
				const id = textArg(input.id);
				const state = context.state as { jobId?: string; jobName?: string };
				if (state.jobId !== id) {
					state.jobId = id;
					state.jobName = undefined;
				}
				const name = id ? textArg(options.jobName?.(id)) : undefined;
				if (name) state.jobName = name;
				title += ` ${id ?? "..."}${state.jobName ? ` ${JSON.stringify(state.jobName)}` : ""}`;
				if (action === "watch") {
					if (typeof input.pattern === "string") metadata.push(`/${input.pattern}/i`);
					const timeout = typeof input.timeout === "number" ? input.timeout : undefined;
					const seconds = options.watchTimeoutSeconds ? options.watchTimeoutSeconds(timeout) : timeout;
					if (seconds !== undefined) metadata.push(`${seconds}s`);
				} else {
					metadata.push(textArg(input.signal) ?? "SIGTERM");
				}
			}
			let display = theme.fg("toolTitle", theme.bold(title));
			if (metadata.length) display += theme.fg("muted", ` · ${metadata.join(" · ")}`);
			if (action === "start") {
				const command = (textArg(input.command) ?? "...").replaceAll("\n", "\n  ");
				display += `\n${theme.fg("toolOutput", `  $ ${command}`)}`;
			}
			const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
			component.setText(display);
			return component;
		},
		renderResult(result, options, theme, context) {
			const content = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
			const details = result.details as JobResultDetails | undefined;
			let summary = content;
			if (!context.isError && !options.isPartial) {
				if (action === "start" && typeof details?.id === "string" && typeof details.pid === "number") {
					const tmuxPart = typeof details.tmuxSession === "string" ? ` · tmux ${details.tmuxSession}` : "";
					summary = `started ${details.id}${tmuxPart} · pgid ${details.pid}`;
				} else if (action === "watch" && typeof details?.id === "string") {
					summary = "watching";
				} else if ((action === "stop" || action === "rename") && typeof details?.summary === "string") {
					summary = details.summary;
				}
			}
			const output = options.expanded ? content : summary;
			const pendingLabel =
				action === "start"
					? "starting"
					: action === "watch"
						? "watching"
						: action === "rename"
							? "renaming"
							: "stopping";
			const fallback = options.isPartial ? `${pendingLabel}...` : "(no output)";
			const styled = (output || fallback)
				.split("\n")
				.map((line, index) => theme.fg(context.isError ? "error" : "toolOutput", `${index === 0 ? "→ " : "  "}${line}`))
				.join("\n");
			return options.expanded ? new Text(styled, 0, 0) : jobPreview(styled, theme, "start");
		},
	};
}

/**
 * Single-line TUI widget highlighting live tmux job count and a copyable `tmux attach` command.
 * Left-click triggers clipboard copy via `onCopy`; plain text also stays drag-selectable.
 */
export function createTmuxJobsWidget(options: {
	getSnapshot: () => TmuxJobsWidgetSnapshot | undefined;
	onCopy: (command: string) => Promise<void> | void;
	requestRender: () => void;
	theme: Theme;
	copyFeedbackMs?: number;
}): Component & { dispose(): void } {
	const feedbackMs = options.copyFeedbackMs ?? 2_000;
	let feedback: { kind: "copied" | "error"; text: string } | undefined;
	let feedbackTimer: NodeJS.Timeout | undefined;
	let disposed = false;

	const clearFeedbackTimer = () => {
		if (feedbackTimer) clearTimeout(feedbackTimer);
		feedbackTimer = undefined;
	};

	const setFeedback = (next: { kind: "copied" | "error"; text: string }) => {
		if (disposed) return;
		clearFeedbackTimer();
		feedback = next;
		options.requestRender();
		feedbackTimer = setTimeout(() => {
			feedbackTimer = undefined;
			if (disposed) return;
			feedback = undefined;
			options.requestRender();
		}, feedbackMs);
		feedbackTimer.unref();
	};

	const inner: Component = {
		render(width) {
			const snap = options.getSnapshot();
			if (!snap) return [];
			const { theme } = options;
			const done = Math.max(0, snap.total - snap.running);
			let countBadge: string;
			if (snap.running > 0) {
				countBadge = theme.fg("warning", theme.bold(`● tmux jobs: ${snap.running} running`));
				if (done > 0) countBadge += theme.fg("muted", ` · ${done} done`);
			} else {
				countBadge = theme.fg("muted", `○ tmux jobs: 0 running${done > 0 ? ` · ${done} done` : ""}`);
			}
			const sep = theme.fg("dim", " │ ");
			const cmdText = theme.fg("accent", theme.bold(snap.attachCommand));
			let hint: string;
			if (feedback?.kind === "copied") {
				hint = ` ${theme.fg("success", theme.bold(feedback.text))}`;
			} else if (feedback?.kind === "error") {
				hint = ` ${theme.fg("error", feedback.text)}`;
			} else {
				hint = ` ${theme.fg("dim", "(click to copy)")}`;
			}
			return [truncateToWidth(` ${countBadge}${sep}${cmdText}${hint}`, width)];
		},
		invalidate() {},
	};

	const region = new MouseRegion(inner, (event) => {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const snap = options.getSnapshot();
		if (!snap) return undefined;
		try {
			const maybePromise = options.onCopy(snap.attachCommand);
			if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
				void (maybePromise as Promise<void>).then(
					() => setFeedback({ kind: "copied", text: "✓ copied" }),
					() => setFeedback({ kind: "error", text: "(copy failed)" }),
				);
			} else {
				setFeedback({ kind: "copied", text: "✓ copied" });
			}
		} catch {
			setFeedback({ kind: "error", text: "(copy failed)" });
		}
		return { handled: true, render: true };
	});

	return {
		render: (width) => region.render(width),
		invalidate: () => region.invalidate(),
		handleMouse: (event) => region.handleMouse(event),
		dispose() {
			disposed = true;
			clearFeedbackTimer();
		},
	};
}
