# utility-model

Configures a lightweight helper model and thinking level in `~/.pi/agent/utility-model.json`
(respecting `PI_CODING_AGENT_DIR`) for other extensions to discover via `pi.events` without tight
coupling.

## Configuration semantics

Only two effective states exist:

- **Unset (`{}`)**: `model` and `thinkingLevel` are both `undefined`. Consumers fall back to the
  active main model (`ctx.model`).
- **Paired (`{ "model": "provider/modelId", "thinkingLevel": "low" }`)**: consumers use the
  configured utility model and thinking level (clamped to levels supported by the model).

If `~/.pi/agent/utility-model.json` is edited manually with `model` set and `thinkingLevel`
missing (or any invalid/partial shape), the extension emits a `warning` and clears the effective
configuration back to unset so consumers safely fall back to the main model.

## Commands & flags

| Command / Flag | Purpose |
| --- | --- |
| `/utility-model` | Interactive TUI picker: choose `(unset — fallback to main model)` or an available model, then choose a supported thinking level. Cancelling at either step saves nothing. |
| `/utility-model status` | Show current configuration, effective resolved model, and config path. |
| `/utility-model clear` | Clear configuration back to `{}` (fall back to main model). |
| `/utility-model <provider/modelId> [thinkingLevel]` | Set directly; in TUI, omitting `thinkingLevel` prompts for it. |
| `/utility-model thinking <level>` | Update the thinking level of an already-configured utility model. |
| `--utility-model <provider/modelId>` | Session-level CLI override (requires `--utility-thinking` or a paired config). |
| `--utility-thinking <level>` | Session-level CLI thinking override (`off\|minimal\|low\|medium\|high\|xhigh\|max`). |

## Discovering from another extension

Consumers do not import this extension at runtime. Probe synchronously over `pi.events`:

```ts
let utilityProvider;
pi.events.emit("pi.utility-model:get", (provider) => {
	utilityProvider = provider;
});

const resolved = utilityProvider?.resolve(ctx, { fallbackThinking: "off" });
// When utility-model is absent or unset, `resolved` falls back to `ctx.model` (source: "main")
// or consumers can fall back to `ctx.model` directly when `utilityProvider` is undefined.
```

`provider.completeText(ctx, { systemPrompt, prompt, maxTokens, signal, fallbackThinking })` runs a
tool-free, context-isolated single-turn text completion using the resolved model.

## Verification

```bash
just link
just check
just test
```
