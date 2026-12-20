import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function findNodeModulesParent() {
	if (process.env.PI_SDK_PATH && existsSync(process.env.PI_SDK_PATH)) {
		// Walk up from dist/index.js to the directory whose node_modules holds @earendil-works/*
		let dir = dirname(resolve(process.env.PI_SDK_PATH));
		for (let i = 0; i < 5; i++) {
			if (existsSync(join(dir, "node_modules", "@earendil-works"))) {
				return join(dir, "node_modules", "_resolver.js");
			}
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}
	const currentVersionFile = join(homedir(), ".pi", "agent", "install", "current-version");
	if (existsSync(currentVersionFile)) {
		const version = readFileSync(currentVersionFile, "utf8").trim();
		const candidate = join(homedir(), ".pi", "agent", "install", "releases", version, "node_modules");
		if (existsSync(candidate)) return join(candidate, "_resolver.js");
	}
	if (existsSync("/usr/lib/node_modules/pi/node_modules/@earendil-works")) {
		return "/usr/lib/node_modules/pi/node_modules/_resolver.js";
	}
	return undefined;
}

const parentFile = findNodeModulesParent();
const parentURL = parentFile ? pathToFileURL(parentFile).href : undefined;

if (parentURL) {
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (
				specifier.startsWith("@earendil-works/") ||
				specifier === "typebox" ||
				specifier.startsWith("typebox/")
			) {
				return nextResolve(specifier, { ...context, parentURL });
			}
			return nextResolve(specifier, context);
		},
	});
}
