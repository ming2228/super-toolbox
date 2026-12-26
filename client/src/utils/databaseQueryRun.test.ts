import assert from "node:assert/strict";
import test from "node:test";
import {managedQueryOptions, queryId, QueryMonitor, resumeDesktopRun, saveQueryRun, takeQueryRun, trackDesktopRun, type QueryView} from "./databaseQueryRun.ts";
import {initializeUserStorage} from "./userStorage.ts";
import {serviceSocketUrl, setDesktopOrigin} from "../http/apiBase.ts";

const success = <T>(result: T) => ({success: true as const, result, code: 200, message: ""});
const failure = {success: false as const, code: 500, message: "network error"};
const tick = () => new Promise(resolve => setImmediate(resolve));
const unexpected = () => assert.fail("unexpected call");
const noop = () => {};

function fakeSocket(messages: string[]) {
	const socket = {
		send(value: string) {messages.push(value);},
		close() {socket.onclose?.();},
		onopen: undefined as (() => void) | undefined,
		onclose: undefined as (() => void) | undefined,
		onmessage: undefined as ((event: {data: string}) => void) | undefined,
	};
	queueMicrotask(() => {
		socket.onopen?.();
		socket.onmessage?.({data: "ready"});
	});
	return socket;
}

test("recover a lost registration response and reattach using a fresh ticket without resubmitting SQL", async () => {
	const views: QueryView[] = [];
	const tickets: string[] = [];
	const actions: string[] = [];
	let socket!: ReturnType<typeof fakeSocket>;
	const monitor = new QueryMonitor<string>(async (action, attach) => {
		actions.push(action);
		if (action === "status" && tickets.length < 2) {
			assert.equal(attach, true);
			return success({state: "running", ticket: "watch" + tickets.length,
				progress: {from: 0, to: 1, statement: tickets.length + 1, status: "running"}});
		}
		return success({state: "done", result: "rows"});
	}, () => socket = fakeSocket(tickets) as WebSocket & typeof socket, view => views.push(view), unexpected);
	const finished = monitor.follow(async id => {
		assert.equal(id, "once");
		actions.push("start");
		return failure;
	}, "once");
	await tick();
	assert.equal(views.at(-1)?.progress?.statement, 1);
	socket.close();
	assert.equal(views.at(-1)?.reconnecting, true);
	await tick();
	assert.equal(views.at(-1)?.progress?.statement, 2);
	assert.equal(views.at(-1)?.reconnecting, false);
	assert.deepEqual(tickets, ["watch0", "watch1"]);
	assert.equal((await finished)?.result, "rows");
	assert.deepEqual(actions, ["start", "status", "status", "status", "ack"]);
	monitor.detach();
});

test("a stop requested before registration is sent once and keeps earlier statement results", async () => {
	const actions: string[] = [];
	const monitor = new QueryMonitor<number>(async action => {
		actions.push(action);
		return success({state: "done", stopped: true, result: 42});
	}, unexpected, noop, unexpected);
	const finished = monitor.follow(async () => success({state: "running"}));
	void monitor.stop();
	void monitor.stop();
	assert.deepEqual(await finished, {state: "done", stopped: true, result: 42});
	assert.deepEqual(actions, ["stop", "status", "ack"]);
});

test("reload only polls status, retries transient HTTP failures, and receives the finished page", async () => {
	const actions: string[] = [];
	const monitor = new QueryMonitor<string>(async action => {
		actions.push(action);
		return actions.length === 1 ? failure : success({state: "done", result: "page"});
	}, unexpected, noop, unexpected);
	assert.equal((await monitor.follow())?.result, "page");
	assert.deepEqual(actions, ["status", "status", "ack"]);
});

test("explicit close cancels an attached run, reload only releases its socket", async () => {
	for (const close of [false, true]) {
		const actions: string[] = [];
		const monitor = new QueryMonitor(async action => {
			actions.push(action);
			return success({state: "running", ticket: "watch"});
		}, () => fakeSocket([]) as unknown as WebSocket, noop, unexpected);
		const result = monitor.follow();
		await tick();
		monitor.detach(close);
		assert.equal(await result, undefined);
		assert.deepEqual(actions, close ? ["status", "close"] : ["status"]);
	}
});

test("a retained App query resumes by polling only, then acknowledges the unread result", async () => {
	const actions: [string, boolean | undefined][] = [];
	const monitor = new QueryMonitor<string>(async (action, attach) => {
		actions.push([action, attach]);
		if (actions.length === 1) return success({state: "running", retained: true, ticket: "ignored"});
		return success({state: "done", result: "rows"});
	}, unexpected, noop, unexpected);
	assert.equal((await monitor.follow())?.result, "rows");
	assert.deepEqual(actions, [["status", true], ["status", false], ["ack", false]]);
});

test("a server declining retention still receives a WebSocket even on a desktop registration", async () => {
	const tickets: string[] = [];
	const monitor = new QueryMonitor(async () => success({state: "running", retained: false, ticket: "watch"}),
		() => fakeSocket(tickets) as unknown as WebSocket, noop, unexpected);
	const pending = monitor.follow(async () => success({state: "running", retained: false}));
	await tick();
	monitor.detach();
	await pending;
	assert.deepEqual(tickets, ["watch"]);
});

test("App windows keep separate handles and cannot consume a live, closed or acknowledged query", async () => {
	const storage = Object.defineProperties({}, {
		getItem: {value: (key: string) => Reflect.get(storage, key)},
		setItem: {value: (key: string, value: string) => Reflect.set(storage, key, value)},
		removeItem: {value: (key: string) => Reflect.deleteProperty(storage, key)},
	});
	Object.defineProperty(globalThis, "localStorage", {configurable: true, value: storage});
	const tab = {id: 3, generation: 4, connectionId: "db", name: "", sql: "secret sql", database: null};
	const first = {kind: "query" as const, session: queryId(), runId: queryId(), from: 0};
	const second = {kind: "page" as const, session: queryId(), runId: queryId(), page: 3, statement: 1};
	initializeUserStorage("a", false, "first");
	const detachFirst = trackDesktopRun(tab, first);
	const detachSecond = trackDesktopRun(tab, second);
	assert.equal(await resumeDesktopRun(tab), undefined);
	detachFirst(true);
	await tick();
	assert.ok(!JSON.stringify(storage).includes(tab.sql));
	initializeUserStorage("b", false, "first");
	assert.equal(await resumeDesktopRun(tab), undefined);
	initializeUserStorage("a", false, "second");
	assert.equal(await resumeDesktopRun(tab), undefined);
	initializeUserStorage("a", false, "first");
	assert.equal(await resumeDesktopRun({...tab, generation: 5}), undefined);
	assert.equal(await resumeDesktopRun({...tab, connectionId: "other"}), undefined);
	assert.deepEqual(await resumeDesktopRun(tab), first);
	assert.equal(await resumeDesktopRun(tab), undefined);
	detachSecond(false);
	trackDesktopRun(tab, first)(false);
	assert.equal(await resumeDesktopRun(tab), undefined);
	assert.deepEqual(Object.keys(storage), []);
});

test("resume handles are consumed once and scoped by browser tab, server, user and console generation", () => {
	let entries = new Map<string, string>();
	Object.defineProperty(globalThis, "sessionStorage", {configurable: true, value: {
		getItem: (key: string) => entries.get(key),
		setItem: (key: string, value: string) => entries.set(key, value),
		removeItem: (key: string) => entries.delete(key),
	}});
	const tab = {id: 3, generation: 4, connectionId: "db", name: "", sql: "private", database: null};
	const run = {kind: "query" as const, session: queryId(), runId: queryId(), from: 7};
	assert.match(run.session, /^[0-9a-f]{32}$/);
	assert.notEqual(run.session, run.runId);
	initializeUserStorage("a", false, "first");
	saveQueryRun(tab, run);
	assert.ok(!JSON.stringify([...entries]).includes("private"));
	const original = entries;
	entries = new Map();
	assert.equal(takeQueryRun(tab), undefined);
	entries = original;
	initializeUserStorage("b", false, "first");
	assert.equal(takeQueryRun(tab), undefined);
	initializeUserStorage("a", false, "second");
	assert.equal(takeQueryRun(tab), undefined);
	initializeUserStorage("a", false, "first");
	assert.equal(takeQueryRun({...tab, generation: 5}), undefined);
	assert.deepEqual(takeQueryRun(tab), run);
	assert.equal(takeQueryRun(tab), undefined);
});

test("only the desktop client requests retention, including when Web runs on loopback", () => {
	for (const host of ["localhost", "127.0.0.1", "[::1]", "example.org"]) {
		Object.defineProperty(globalThis, "window", {configurable: true, value: {location: new URL("http://" + host)}});
		assert.deepEqual(managedQueryOptions(), {managed: true});
	}
	Object.defineProperty(globalThis, "window", {configurable: true, value: {nodeToolsDesktop: true}});
	assert.deepEqual(managedQueryOptions(), {managed: true, retainOnDisconnect: true});
});

test("sockets honor TLS and bypass the desktop HTTP proxy for remote services", () => {
	Object.defineProperty(globalThis, "window", {configurable: true, value: {
		location: new URL("http://127.0.0.1:47863"), nodeToolsDesktop: true
	}});
	assert.equal(serviceSocketUrl("/watch"), "ws://127.0.0.1:47863/watch");
	setDesktopOrigin("https://example.org");
	assert.equal(serviceSocketUrl("/watch"), "wss://example.org/watch");
});
