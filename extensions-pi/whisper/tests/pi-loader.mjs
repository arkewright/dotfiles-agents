import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SYSTEM_PI_ROOT = "/usr/lib/node_modules/pi";
const SYSTEM_PKG_DIRS = {
	"@earendil-works/pi-coding-agent": "coding-agent",
	"@earendil-works/pi-tui": "tui",
	"@earendil-works/pi-ai": "ai",
	"@earendil-works/pi-agent-core": "agent",
};

function findNodeModulesParent() {
	if (process.env.PI_SDK_PATH && existsSync(process.env.PI_SDK_PATH)) {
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
	if (existsSync(join(SYSTEM_PI_ROOT, "node_modules", "@earendil-works"))) {
		return join(SYSTEM_PI_ROOT, "node_modules", "_resolver.js");
	}
	return undefined;
}

function resolveSystemPiPackage(specifier) {
	if (!existsSync(join(SYSTEM_PI_ROOT, "packages"))) return undefined;
	for (const [pkgName, dirName] of Object.entries(SYSTEM_PKG_DIRS)) {
		if (specifier === pkgName) {
			const entry = join(SYSTEM_PI_ROOT, "packages", dirName, "dist", "index.js");
			if (existsSync(entry)) return pathToFileURL(entry).href;
		} else if (specifier.startsWith(`${pkgName}/`)) {
			const sub = specifier.slice(pkgName.length + 1);
			for (const candidate of [
				join(SYSTEM_PI_ROOT, "packages", dirName, "dist", `${sub}.js`),
				join(SYSTEM_PI_ROOT, "packages", dirName, "dist", sub, "index.js"),
			]) {
				if (existsSync(candidate)) return pathToFileURL(entryOrCandidate(candidate)).href;
			}
		}
	}
	return undefined;
}

function entryOrCandidate(candidate) {
	return candidate;
}

const parentFile = findNodeModulesParent();
const parentURL = parentFile ? pathToFileURL(parentFile).href : undefined;
const systemNodeModulesParentURL = existsSync(join(SYSTEM_PI_ROOT, "node_modules"))
	? pathToFileURL(join(SYSTEM_PI_ROOT, "node_modules", "_resolver.js")).href
	: undefined;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.startsWith("@earendil-works/")) {
			if (parentURL) {
				return nextResolve(specifier, { ...context, parentURL });
			}
			const directUrl = resolveSystemPiPackage(specifier);
			if (directUrl) {
				return { url: directUrl, shortCircuit: true };
			}
		}
		if (specifier === "typebox" || specifier.startsWith("typebox/")) {
			const fallbackParent = parentURL ?? systemNodeModulesParentURL;
			if (fallbackParent) {
				return nextResolve(specifier, { ...context, parentURL: fallbackParent });
			}
		}
		return nextResolve(specifier, context);
	},
});
