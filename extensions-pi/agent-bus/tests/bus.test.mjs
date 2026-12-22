import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	AgentBusClient,
	busRootDir,
	encodePeerKey,
	formatHomePath,
	isValidAgentName,
	isValidBusName,
	listLivePeers,
} from "../bus.ts";

const base = mkdtempSync(join(tmpdir(), "pi-agent-bus-unit-"));

test.after(() => {
	rmSync(base, { recursive: true, force: true });
});

async function waitFor(predicate, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("waitFor timed out");
}

test("formatHomePath uses ~ inside home, keeps / as /, and preserves outside paths", () => {
	assert.equal(formatHomePath("/home/alice/dev/agent-skills", "/home/alice"), "~/dev/agent-skills");
	assert.equal(formatHomePath("/home/alice", "/home/alice"), "~");
	assert.equal(formatHomePath("/", "/home/alice"), "/");
	assert.equal(formatHomePath("/var/log/app", "/home/alice"), "/var/log/app");
	assert.equal(formatHomePath("/home/alice-other/proj", "/home/alice"), "/home/alice-other/proj");
	assert.equal(formatHomePath("/home/alice/my repo", "/home/alice"), "~/my_repo");
});

test("encodePeerKey produces flat traversal-safe filenames even for /, ~, dots, and long paths", () => {
	for (const name of ["/", "~", "~/dev/agent-skills", ".", "..", `~/${"segment/".repeat(60)}leaf`]) {
		const key = encodePeerKey(name);
		assert.doesNotMatch(key, /\//);
		assert.notEqual(key, ".");
		assert.notEqual(key, "..");
		assert.ok(Buffer.byteLength(key, "utf8") <= 220);
	}
	assert.notEqual(encodePeerKey(`~/${"a/".repeat(120)}one`), encodePeerKey(`~/${"a/".repeat(120)}two`));
});

test("validates bus and agent names", () => {
	assert.equal(isValidBusName("default"), true);
	assert.equal(isValidBusName("team_1.dev-a"), true);
	assert.equal(isValidBusName(".."), false);
	assert.equal(isValidBusName("a/b"), false);
	assert.equal(isValidAgentName("~/dev/app"), true);
	assert.equal(isValidAgentName("/"), true);
	assert.equal(isValidAgentName("*"), false);
	assert.equal(isValidAgentName("has space"), false);
});

test("busRootDir falls back to uid-scoped tmpdir when XDG_RUNTIME_DIR is unset", () => {
	const saved = process.env.XDG_RUNTIME_DIR;
	delete process.env.XDG_RUNTIME_DIR;
	try {
		assert.equal(busRootDir(), join(tmpdir(), `pi-agent-bus-${process.getuid()}`));
	} finally {
		if (saved !== undefined) process.env.XDG_RUNTIME_DIR = saved;
	}
});

test("claims unique ~-path names with #2/#3 suffixes on collision and reaps dead PIDs", () => {
	const root = join(base, "collisions");
	const livePids = new Set([1001, 1002, 1003]);
	const isAlive = (pid) => livePids.has(pid);

	const a = new AgentBusClient({ rootDir: root, cwd: "/home/u/dev/app", home: "/home/u", pid: 1001, isAlive });
	const b = new AgentBusClient({ rootDir: root, cwd: "/home/u/dev/app", home: "/home/u", pid: 1002, isAlive });
	const c = new AgentBusClient({ rootDir: root, cwd: "/", home: "/home/u", pid: 1003, isAlive });

	assert.equal(a.name, "~/dev/app");
	assert.equal(b.name, "~/dev/app#2");
	assert.equal(c.name, "/");
	assert.deepEqual(
		listLivePeers("default", { rootDir: root, isAlive }).map((p) => p.name).sort(),
		["/", "~/dev/app", "~/dev/app#2"],
	);

	// Simulate PID 1001 crashing without cleanup; a new client reaps and reclaims ~/dev/app.
	livePids.delete(1001);
	livePids.add(1004);
	const d = new AgentBusClient({ rootDir: root, cwd: "/home/u/dev/app", home: "/home/u", pid: 1004, isAlive });
	assert.equal(d.name, "~/dev/app");

	b.close();
	c.close();
	d.close();
	a.close();
});

test("delivers point-to-point and broadcast messages in FIFO order and rejects self/missing targets", async () => {
	const root = join(base, "messaging");
	const livePids = new Set([2001, 2002, 2003]);
	const isAlive = (pid) => livePids.has(pid);
	const inboxB = [];
	const inboxC = [];

	const a = new AgentBusClient({ rootDir: root, cwd: "/home/u/a", home: "/home/u", pid: 2001, isAlive, pollIntervalMs: 30 });
	const b = new AgentBusClient({ rootDir: root, cwd: "/home/u/b", home: "/home/u", pid: 2002, isAlive, pollIntervalMs: 30, onMail: (m) => inboxB.push(m) });
	const c = new AgentBusClient({ rootDir: root, cwd: "/home/u/c", home: "/home/u", pid: 2003, isAlive, pollIntervalMs: 30, onMail: (m) => inboxC.push(m) });

	assert.throws(() => a.send("~/a", "hi"), /yourself/);
	assert.throws(() => a.send("~/missing", "hi"), /Online peers: ~\/b, ~\/c/);

	a.send("~/b", "first");
	a.send("~/b", "second");
	const bc = a.send("*", "hello all");
	assert.deepEqual(bc.delivered.sort(), ["~/b", "~/c"]);

	await waitFor(() => inboxB.length === 3 && inboxC.length === 1);
	assert.deepEqual(
		inboxB.map((m) => [m.from, m.message, m.broadcast]),
		[
			["~/a", "first", false],
			["~/a", "second", false],
			["~/a", "hello all", true],
		],
	);
	assert.equal(inboxC[0].message, "hello all");
	assert.equal(inboxC[0].broadcast, true);

	a.close();
	b.close();
	c.close();
});

test("holds inbox during compaction pause and flushes in FIFO order on resume; restores mail on delivery error", async () => {
	const root = join(base, "compaction");
	const livePids = new Set([3001, 3002]);
	const isAlive = (pid) => livePids.has(pid);
	const received = [];
	let failNext = false;

	const sender = new AgentBusClient({ rootDir: root, cwd: "/home/u/s", home: "/home/u", pid: 3001, isAlive, pollIntervalMs: 25 });
	const target = new AgentBusClient({
		rootDir: root,
		cwd: "/home/u/t",
		home: "/home/u",
		pid: 3002,
		isAlive,
		pollIntervalMs: 25,
		onMail: (mail) => {
			if (failNext) {
				failNext = false;
				throw new Error("stale runtime during reload");
			}
			received.push(mail.message);
		},
	});

	target.pause("compacting");
	target.updateMeta({ status: "compacting" });

	const r1 = sender.send("~/t", "msg-1");
	const r2 = sender.send("~/t", "msg-2");
	assert.deepEqual(r1.compacting, ["~/t"]);
	assert.deepEqual(r2.compacting, ["~/t"]);

	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(received, [], "no mail delivered while compacting");

	target.updateMeta({ status: "idle" });
	target.resume("compacting", 20);
	await waitFor(() => received.length === 2);
	assert.deepEqual(received, ["msg-1", "msg-2"]);

	// Failed delivery (e.g. reload race) restores file to inbox so next drain succeeds.
	failNext = true;
	sender.send("~/t", "after-reload");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(target.drain() + (received.includes("after-reload") ? 1 : 0) >= 1, true);
	await waitFor(() => received.includes("after-reload"));
	assert.deepEqual(received, ["msg-1", "msg-2", "after-reload"]);

	sender.close();
	target.close();
});

test("rename migrates unread mail atomically and switchBus isolates rooms", () => {
	const root = join(base, "rename-switch");
	const livePids = new Set([4001, 4002]);
	const isAlive = (pid) => livePids.has(pid);
	const received = [];

	const a = new AgentBusClient({ rootDir: root, cwd: "/home/u/a", home: "/home/u", pid: 4001, isAlive, pollIntervalMs: 5000 });
	const b = new AgentBusClient({ rootDir: root, cwd: "/home/u/b", home: "/home/u", pid: 4002, isAlive, pollIntervalMs: 5000, onMail: (m) => received.push(m.message) });

	assert.throws(() => b.rename("~/a"), /already in use/);
	assert.equal(b.name, "~/b");

	b.pause("hold");
	a.send("~/b", "before-rename");
	b.rename("backend");
	assert.equal(b.name, "backend");
	b.resume("hold", 0);
	assert.deepEqual(received, ["before-rename"]);

	// Switch room -> no longer visible in "default", and old non-empty inbox is cleaned up
	b.pause("hold");
	a.send("backend", "stranded-in-old-room");
	const moved = b.switchBus("room-2");
	b.resume("hold", 0);
	assert.deepEqual(moved, { bus: "room-2", name: "backend" });
	assert.deepEqual(a.listPeers().map((p) => p.name), ["~/a"]);
	assert.deepEqual(b.listPeers().map((p) => p.name), ["backend"]);
	assert.equal(existsSync(join(root, "default", "inbox", encodePeerKey("backend"))), false, "old inbox removed on switchBus");

	a.close();
	b.close();
});

test("discards ghost mail written for a previous closed owner when a new agent reclaims the same name", () => {
	const root = join(base, "ghost-mail");
	const livePids = new Set([6001, 6002, 6003]);
	const isAlive = (pid) => livePids.has(pid);

	const sender = new AgentBusClient({ rootDir: root, cwd: "/home/u/s", home: "/home/u", pid: 6001, isAlive, pollIntervalMs: 5000 });
	const firstReview = new AgentBusClient({
		rootDir: root,
		requestedName: "review",
		cwd: "/home/u/r1",
		home: "/home/u",
		pid: 6002,
		isAlive,
		pollIntervalMs: 5000,
	});
	const oldInstanceId = firstReview.instanceId;
	firstReview.close();

	// Simulate an in-flight send() that resolved firstReview right before close() and wrote after close().
	const ghostInbox = join(root, "default", "inbox", encodePeerKey("review"));
	mkdirSync(ghostInbox, { recursive: true, mode: 0o700 });
	writeFileSync(
		join(ghostInbox, "000000000000001-000001-deadbeef.json"),
		JSON.stringify({
			id: "deadbeef",
			seq: 1,
			bus: "default",
			from: "~/s",
			to: "review",
			toInstanceId: oldInstanceId,
			broadcast: false,
			message: "stale instructions for dead agent",
			timestamp: Date.now(),
		}) + "\n",
	);

	const secondReceived = [];
	const secondReview = new AgentBusClient({
		rootDir: root,
		requestedName: "review",
		cwd: "/home/u/r2",
		home: "/home/u",
		pid: 6003,
		isAlive,
		pollIntervalMs: 5000,
		onMail: (m) => secondReceived.push(m.message),
	});
	secondReview.drain();
	assert.deepEqual(secondReceived, [], "ghost mail addressed to dead owner must be discarded");
	assert.deepEqual(readdirSync(secondReview.inboxDir), [], "ghost mail file removed from inbox");

	// Fresh mail addressed to secondReview arrives normally.
	sender.send("review", "for-new-owner");
	secondReview.drain();
	assert.deepEqual(secondReceived, ["for-new-owner"]);

	sender.close();
	secondReview.close();
});

test("enforces per-pair rate limit and cleans up empty directories on close", () => {
	const root = join(base, "ratelimit");
	const livePids = new Set([5001, 5002]);
	const isAlive = (pid) => livePids.has(pid);

	const a = new AgentBusClient({ rootDir: root, cwd: "/home/u/a", home: "/home/u", pid: 5001, isAlive, rateLimit: 2 });
	const b = new AgentBusClient({ rootDir: root, cwd: "/home/u/b", home: "/home/u", pid: 5002, isAlive, rateLimit: 2 });

	a.send("~/b", "1");
	a.send("~/b", "2");
	assert.throws(() => a.send("~/b", "3"), /Rate limit exceeded/);

	a.close();
	b.close();
	assert.equal(existsSync(root), false, "empty bus root removed on last close");
});

test("throwing onMail backs off watcher instead of livelocking and requeue preserves FIFO order", async () => {
	const root = join(base, "livelock-guard");
	const livePids = new Set([7001, 7002]);
	const isAlive = (pid) => livePids.has(pid);

	let attempts = 0;
	let failDelivery = true;
	const received = [];
	const sender = new AgentBusClient({ rootDir: root, cwd: "/home/u/s", home: "/home/u", pid: 7001, isAlive, pollIntervalMs: 200 });
	const receiver = new AgentBusClient({
		rootDir: root,
		cwd: "/home/u/r",
		home: "/home/u",
		pid: 7002,
		isAlive,
		pollIntervalMs: 200,
		onMail: (m) => {
			attempts++;
			if (failDelivery) throw new Error("runtime temporarily stale");
			received.push(m);
		},
	});

	sender.send("~/r", "first");
	sender.send("~/r", "second");
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.ok(attempts < 10, `expected bounded retries instead of fs.watch livelock, got ${attempts}`);

	failDelivery = false;
	receiver.resume("none", 0);
	await waitFor(() => received.length === 2);
	assert.deepEqual(received.map((m) => m.message), ["first", "second"]);

	// Requeueing the first message places it ahead of later messages in FIFO order.
	receiver.pause("hold");
	sender.send("~/r", "third");
	receiver.requeue(received[0]);
	received.length = 0;
	receiver.resume("hold", 0);
	assert.deepEqual(received.map((m) => m.message), ["first", "third"]);

	sender.close();
	receiver.close();
});
