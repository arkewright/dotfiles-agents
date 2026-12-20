#!/usr/bin/env node
/**
 * Host-side tmux pane runner for the jobs extension.
 *
 * Launched inside a tmux window by `jobs.ts`. Connects back to Pi's short-lived local control
 * socket, receives the job spec in memory (so env/secrets never touch disk), spawns the command
 * in its own detached process group (`pgid = child.pid`), tees stdout/stderr to both the job's
 * separate log files and this tmux pane's TTY, and reports exact spawn/exit events back to Pi.
 */

import { spawn } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { connect } from "node:net";
import { constants as osConstants } from "node:os";

const MAX_TTY_BACKLOG_BYTES = 1024 * 1024;
const CLOSE_GRACE_MS = 150;

function killGroup(pid, signal = "SIGKILL") {
	try {
		process.kill(-pid, signal);
	} catch {
		// Already gone.
	}
}

function exitCodeOf(code, signal) {
	if (typeof code === "number") return code;
	if (signal) return 128 + (osConstants.signals[signal] ?? 0);
	return 1;
}

function parseEndpoint(raw) {
	if (!raw) throw new Error("Missing control endpoint");
	if (raw.startsWith("unix:")) {
		return { kind: "unix", path: raw.slice("unix:".length) };
	}
	if (raw.startsWith("tcp:")) {
		const rest = raw.slice("tcp:".length);
		const colon = rest.indexOf(":");
		if (colon <= 0) throw new Error("Invalid TCP control endpoint");
		const port = Number(rest.slice(0, colon));
		const token = rest.slice(colon + 1);
		if (!Number.isInteger(port) || port <= 0 || !token) throw new Error("Invalid TCP control endpoint");
		return { kind: "tcp", port, token };
	}
	throw new Error(`Unsupported control endpoint: ${raw}`);
}

function connectEndpoint(endpoint) {
	return new Promise((resolve, reject) => {
		const socket =
			endpoint.kind === "unix"
				? connect({ path: endpoint.path })
				: connect({ host: "127.0.0.1", port: endpoint.port });
		socket.once("connect", () => resolve(socket));
		socket.once("error", reject);
	});
}

function readOneJsonLine(socket) {
	return new Promise((resolve, reject) => {
		let buffer = "";
		const onData = (chunk) => {
			buffer += chunk.toString("utf8");
			const nl = buffer.indexOf("\n");
			if (nl < 0) return;
			cleanup();
			try {
				resolve(JSON.parse(buffer.slice(0, nl)));
			} catch (error) {
				reject(error);
			}
		};
		const onClose = () => {
			cleanup();
			reject(new Error("Control socket closed before receiving job spec"));
		};
		const onError = (error) => {
			cleanup();
			reject(error);
		};
		const cleanup = () => {
			socket.off("data", onData);
			socket.off("close", onClose);
			socket.off("error", onError);
		};
		socket.on("data", onData);
		socket.once("close", onClose);
		socket.once("error", onError);
	});
}

function sendJson(socket, payload) {
	if (socket.destroyed || !socket.writable) return;
	try {
		socket.write(`${JSON.stringify(payload)}\n`);
	} catch {
		// Parent may have already exited.
	}
}

function writeAllSync(fd, chunk) {
	let offset = 0;
	while (offset < chunk.length) {
		const written = writeSync(fd, chunk, offset, chunk.length - offset);
		if (written <= 0) break;
		offset += written;
	}
}

function createTtyMirror(stream, logPath) {
	let dropped = false;
	return (chunk) => {
		if (stream.destroyed || !stream.writable) return;
		if (stream.writableLength > MAX_TTY_BACKLOG_BYTES) {
			if (!dropped) {
				dropped = true;
				try {
					stream.write(`\n[pi-jobs: tmux pane backpressure — echoing paused; full log in ${logPath}]\n`);
				} catch {
					// Ignore TTY errors.
				}
			}
			return;
		}
		if (dropped && stream.writableLength < MAX_TTY_BACKLOG_BYTES / 4) {
			dropped = false;
		}
		try {
			stream.write(chunk);
		} catch {
			// Ignore TTY errors if pane closes.
		}
	};
}

async function main() {
	const endpoint = parseEndpoint(process.argv[2]);
	const socket = await connectEndpoint(endpoint);
	socket.on("error", () => {});

	if (endpoint.kind === "tcp") {
		sendJson(socket, { type: "auth", token: endpoint.token });
	}

	const msg = await readOneJsonLine(socket);
	if (msg?.type !== "spec" || !msg.spec) {
		throw new Error("Expected job spec message");
	}
	const spec = msg.spec;

	const isPty = spec.pty === true;
	let outFd;
	let errFd;
	if (!isPty) {
		try {
			outFd = openSync(spec.stdoutPath, "w", 0o600);
			errFd = openSync(spec.stderrPath, "w", 0o600);
		} catch (error) {
			if (outFd !== undefined) closeSync(outFd);
			if (errFd !== undefined) closeSync(errFd);
			sendJson(socket, {
				type: "error",
				message: error instanceof Error ? error.message : String(error),
				code: error?.code,
			});
			socket.end();
			process.exit(1);
		}
	}

	const headerTitle = spec.name ? `[pi-job ${spec.id} "${spec.name}"]` : `[pi-job ${spec.id}]`;
	if (!isPty) {
		try {
			process.stdout.write(`${headerTitle} $ ${spec.command}\n`);
		} catch {
			// Ignore TTY write errors.
		}
	}

	const commandFromStdin = !isPty && spec.shell.commandTransport === "stdin";
	const ptyFromStdin = isPty && spec.shell.commandTransport === "stdin";
	const commandFromEnv = spec.shell.commandTransport === "env" || ptyFromStdin;
	const args = ptyFromStdin
		? ['-c', ': "${PI_BASH_COMMAND?}"; eval -- "unset PI_BASH_COMMAND; $PI_BASH_COMMAND"']
		: commandFromStdin || commandFromEnv
			? spec.shell.args
			: [...spec.shell.args, spec.command];
	const childEnv = commandFromEnv ? { ...spec.env, PI_BASH_COMMAND: spec.command } : spec.env;
	// In PTY mode the child shares the tmux pane's controlling TTY and process group (runner is the
	// pane's session/group leader), so interactive TUI apps like `pi` receive a real TTY and SIGWINCH.
	const child = spawn(spec.shell.shell, args, {
		cwd: spec.cwd,
		env: childEnv,
		detached: !isPty,
		stdio: isPty ? "inherit" : [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
	});

	if (commandFromStdin) {
		child.stdin?.on("error", () => {});
		child.stdin?.end(spec.command);
	}

	const mirrorOut = isPty ? undefined : createTtyMirror(process.stdout, spec.stdoutPath);
	const mirrorErr = isPty ? undefined : createTtyMirror(process.stderr, spec.stderrPath);
	let fdsClosed = isPty;
	const closeFds = () => {
		if (fdsClosed) return;
		fdsClosed = true;
		try {
			if (outFd !== undefined) closeSync(outFd);
		} catch {}
		try {
			if (errFd !== undefined) closeSync(errFd);
		} catch {}
	};

	if (!isPty) {
		child.stdout?.on("data", (chunk) => {
			if (!fdsClosed && outFd !== undefined) {
				try {
					writeAllSync(outFd, chunk);
				} catch {}
			}
			mirrorOut?.(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			if (!fdsClosed && errFd !== undefined) {
				try {
					writeAllSync(errFd, chunk);
				} catch {}
			}
			mirrorErr?.(chunk);
		});
	}

	let spawnedPid;
	const forwardSignal = (sig) => {
		if (isPty) {
			// In PTY mode the runner shares the pane's process group with the child, so the kernel
			// delivers process-group signals directly to the child. Keep the runner alive until the
			// child exits so the exit status is reported cleanly over the control socket.
			return;
		}
		if (spawnedPid !== undefined) {
			killGroup(spawnedPid, sig);
		}
	};
	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(sig, () => forwardSignal(sig));
	}

	child.once("error", (error) => {
		closeFds();
		sendJson(socket, {
			type: "error",
			message: error instanceof Error ? error.message : String(error),
			code: error?.code,
		});
		socket.end(() => process.exit(1));
		setTimeout(() => process.exit(1), 200).unref();
	});

	child.once("spawn", () => {
		spawnedPid = isPty ? process.pid : child.pid;
		sendJson(socket, { type: "spawn", pid: spawnedPid, childPid: child.pid, runnerPid: process.pid });
	});

	let exitInfo;
	let settled = false;
	let graceTimer;
	const finish = () => {
		if (settled || !exitInfo) return;
		settled = true;
		if (graceTimer) clearTimeout(graceTimer);
		child.stdout?.destroy();
		child.stderr?.destroy();
		closeFds();
		if (!isPty) {
			const statusText = exitInfo.code !== null ? `exit ${exitInfo.code}` : `killed by ${exitInfo.signal}`;
			try {
				process.stdout.write(`\n--- ${headerTitle} ${statusText} ---\n`);
			} catch {}
		}
		sendJson(socket, { type: "exit", code: exitInfo.code, signal: exitInfo.signal });
		const code = exitCodeOf(exitInfo.code, exitInfo.signal);
		socket.end(() => process.exit(code));
		setTimeout(() => process.exit(code), 200).unref();
	};

	child.once("exit", (code, signal) => {
		if (!isPty && spec.reapGroup && spawnedPid !== undefined) {
			killGroup(spawnedPid, "SIGKILL");
		}
		exitInfo = { code, signal };
		if (isPty) {
			finish();
			return;
		}
		// Wait briefly for buffered stdout/stderr pipes to flush ("close"), without letting a
		// detached grandchild holding stdio open hang exit reporting.
		graceTimer = setTimeout(finish, CLOSE_GRACE_MS);
		graceTimer.unref();
	});
	child.once("close", finish);
}

main().catch((error) => {
	try {
		process.stderr.write(`[pi-jobs runner error] ${error instanceof Error ? error.message : String(error)}\n`);
	} catch {}
	process.exit(1);
});
