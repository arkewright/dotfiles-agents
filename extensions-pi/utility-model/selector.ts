/**
 * Interactive TUI picker for `/utility-model`.
 *
 * Step 1 picks either "(unset — fallback to main model)" or an available model (with live fuzzy
 * search). Step 2 forces an explicit thinking-level selection supported by that model. Cancelling
 * at either step aborts without saving a partial configuration.
 */

import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import {
	DynamicBorder,
	type ExtensionCommandContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	type Focusable,
	fuzzyFilter,
	getSelectPageIndex,
	Input,
	Key,
	matchesKey,
	Spacer,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { isConfigured, type UtilityModelConfig, type UtilityThinkingLevel } from "./config.ts";

const MAX_VISIBLE = 10;

const THINKING_DESCRIPTIONS: Record<UtilityThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning",
	low: "Light reasoning",
	medium: "Moderate reasoning",
	high: "Deep reasoning",
	xhigh: "Extra-high reasoning",
	max: "Maximum reasoning",
};

type PickerItem =
	| { kind: "clear"; searchText: string }
	| { kind: "model"; ref: string; model: Model<Api>; searchText: string };

export type UtilityModelSelection =
	| { kind: "clear" }
	| { kind: "set"; model: string; thinkingLevel: UtilityThinkingLevel };

function modelRef(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

function modelLabel(model: Model<Api>): string | undefined {
	const candidate = (model as { label?: unknown }).label;
	return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

class ClippedText {
	private text: string;
	constructor(text: string) {
		this.text = text;
	}
	render(width: number): string[] {
		return [truncateToWidth(this.text, width)];
	}
	invalidate(): void {}
}

export class UtilityModelPickerComponent extends Container implements Focusable {
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly allItems: PickerItem[];
	private readonly currentConfig: UtilityModelConfig;
	private readonly onSelect: (item: PickerItem) => void;
	private readonly onCancel: () => void;
	private readonly searchInput: Input;
	private readonly listContainer: Container;
	private filteredItems: PickerItem[];
	private selectedIndex = 0;
	private _focused = false;

	constructor(options: {
		theme: Theme;
		keybindings: KeybindingsManager;
		models: readonly Model<Api>[];
		currentConfig: UtilityModelConfig;
		onSelect: (item: PickerItem) => void;
		onCancel: () => void;
	}) {
		super();
		this.theme = options.theme;
		this.keybindings = options.keybindings;
		this.currentConfig = options.currentConfig;
		this.onSelect = options.onSelect;
		this.onCancel = options.onCancel;

		const clearItem: PickerItem = {
			kind: "clear",
			searchText: "unset clear none empty default fallback main model",
		};
		const modelItems: PickerItem[] = options.models.map((model) => {
			const ref = modelRef(model);
			const label = modelLabel(model);
			const parts = [ref, model.id, model.name, model.provider];
			if (label) parts.push(label);
			return { kind: "model", ref, model, searchText: parts.join(" ") };
		});
		this.allItems = [clearItem, ...modelItems];
		this.filteredItems = [...this.allItems];

		if (isConfigured(this.currentConfig)) {
			const currentIdx = this.filteredItems.findIndex(
				(item) => item.kind === "model" && item.ref === this.currentConfig.model,
			);
			if (currentIdx >= 0) this.selectedIndex = currentIdx;
		}

		const borderColor = (s: string) => this.theme.fg("accent", s);
		const currentDesc = isConfigured(this.currentConfig)
			? `${this.currentConfig.model} · ${this.currentConfig.thinkingLevel}`
			: "(unset — fallback to main model)";

		this.addChild(new DynamicBorder(borderColor));
		this.addChild(new Spacer(1));
		this.addChild(new Text(this.theme.fg("accent", this.theme.bold("Utility Model")), 1, 0));
		this.addChild(new ClippedText(this.theme.fg("muted", ` Current: ${currentDesc}`)));
		this.addChild(new Spacer(1));

		this.searchInput = new Input();
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.listContainer = new Container();
		this.addChild(this.listContainer);

		this.addChild(new Spacer(1));
		this.addChild(new ClippedText(this.theme.fg("dim", " ↑/↓ navigate · enter select · esc cancel")));
		this.addChild(new DynamicBorder(borderColor));
		this.updateList();
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	private refresh(): void {
		const query = this.searchInput.getValue().trim();
		this.filteredItems = query
			? fuzzyFilter(this.allItems, query, (item) => item.searchText)
			: [...this.allItems];
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredItems.length - 1));
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();
		if (this.filteredItems.length === 0) {
			this.listContainer.addChild(new Text(this.theme.fg("muted", "  No matching models"), 0, 0));
			return;
		}

		const start = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE / 2), this.filteredItems.length - MAX_VISIBLE),
		);
		const end = Math.min(start + MAX_VISIBLE, this.filteredItems.length);
		const currentModel = this.currentConfig.model;

		for (let i = start; i < end; i++) {
			const item = this.filteredItems[i]!;
			const isSelected = i === this.selectedIndex;
			const pointer = isSelected ? this.theme.fg("accent", "→ ") : "  ";
			if (item.kind === "clear") {
				const active = currentModel === undefined ? this.theme.fg("accent", "✓ ") : "  ";
				const label = "(unset — fallback to main model)";
				const styled = isSelected ? this.theme.fg("accent", this.theme.bold(label)) : this.theme.fg("warning", label);
				this.listContainer.addChild(new ClippedText(`${pointer}${active}${styled}`));
				continue;
			}
			const active = currentModel === item.ref ? this.theme.fg("accent", "✓ ") : "  ";
			const idText = isSelected ? this.theme.fg("accent", item.model.id) : item.model.id;
			const nameText = item.model.name && item.model.name !== item.model.id
				? this.theme.fg("muted", ` (${item.model.name})`)
				: "";
			const label = modelLabel(item.model);
			const labelText = label ? this.theme.fg("muted", ` · ${label}`) : "";
			const providerBadge = this.theme.fg("muted", ` [${item.model.provider}]`);
			this.listContainer.addChild(new ClippedText(`${pointer}${active}${idText}${nameText}${labelText}${providerBadge}`));
		}

		if (start > 0 || end < this.filteredItems.length) {
			this.listContainer.addChild(
				new ClippedText(this.theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredItems.length})`)),
			);
		}
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.up")) {
			if (this.filteredItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filteredItems.length - 1 : this.selectedIndex - 1;
			this.updateList();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down")) {
			if (this.filteredItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.filteredItems.length - 1 ? 0 : this.selectedIndex + 1;
			this.updateList();
			return;
		}
		const pageIndex = getSelectPageIndex(this.keybindings, data, this.selectedIndex, this.filteredItems.length, MAX_VISIBLE);
		if (pageIndex !== undefined) {
			if (this.filteredItems.length === 0) return;
			this.selectedIndex = pageIndex;
			this.updateList();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			const item = this.filteredItems[this.selectedIndex];
			if (item) this.onSelect(item);
			return;
		}
		if (matchesKey(data, Key.ctrl("c"))) {
			if (this.searchInput.getValue()) {
				this.searchInput.setValue("");
				this.selectedIndex = 0;
				this.refresh();
			} else {
				this.onCancel();
			}
			return;
		}
		if (matchesKey(data, Key.escape) || this.keybindings.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		const previous = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		const next = this.searchInput.getValue();
		if (next === previous) return;
		this.selectedIndex = 0;
		this.refresh();
	}
}

export async function pickThinkingLevel(
	ctx: ExtensionCommandContext,
	model: Model<Api>,
	currentLevel?: UtilityThinkingLevel,
): Promise<UtilityThinkingLevel | undefined> {
	const levels = getSupportedThinkingLevels(model) as UtilityThinkingLevel[];
	const options = levels.map((level) => {
		const suffix = level === currentLevel ? " (current)" : "";
		return `${level} — ${THINKING_DESCRIPTIONS[level]}${suffix}`;
	});
	const picked = await ctx.ui.select(`Thinking level for ${modelRef(model)}`, options);
	if (!picked) return undefined;
	const index = options.indexOf(picked);
	return index >= 0 ? levels[index] : undefined;
}

export async function pickUtilityModel(
	ctx: ExtensionCommandContext,
	currentConfig: UtilityModelConfig,
): Promise<UtilityModelSelection | undefined> {
	const models = ctx.modelRegistry.getAvailable();
	const chosen = await ctx.ui.custom<PickerItem | undefined>(
		(_tui, theme, keybindings, done) =>
			new UtilityModelPickerComponent({
				theme,
				keybindings,
				models,
				currentConfig,
				onSelect: (item) => done(item),
				onCancel: () => done(undefined),
			}),
		{
			blocked: { kind: "question", message: "Select utility model" },
		},
	);
	if (!chosen) return undefined;
	if (chosen.kind === "clear") return { kind: "clear" };

	const currentLevel = isConfigured(currentConfig) && currentConfig.model === chosen.ref
		? currentConfig.thinkingLevel
		: undefined;
	const thinkingLevel = await pickThinkingLevel(ctx, chosen.model, currentLevel);
	if (!thinkingLevel) return undefined;
	return { kind: "set", model: chosen.ref, thinkingLevel };
}
