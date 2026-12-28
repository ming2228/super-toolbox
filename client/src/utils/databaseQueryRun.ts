import type {DatabaseConsole, DatabaseQueryAction, DatabaseQueryRegistration, DatabaseQueryStatus, DatabaseStatementProgress} from "../../../shared/databaseManager.ts";
import {userStorageKey} from "./userStorage.ts";
import {isDesktopApp} from "../http/apiBase.ts";

export type QueryRun = {session: string; runId: string; stopping?: boolean} & (
	{kind: "query"; from: number} | {kind: "page" | "refresh"; countIndex?: number; page: number; statement: number}
);
export type QueryView = {stopping: boolean; reconnecting: boolean; retained?: boolean; progress?: DatabaseStatementProgress;
	phase?: DatabaseQueryStatus<unknown>["phase"] | "submitting" | "confirming"};
export type QueryStart = (id: string) => Promise<AppClient.Result<DatabaseQueryRegistration>>;
type Control<T> = (action: DatabaseQueryAction, attach?: boolean, signal?: AbortSignal, timeout?: number) =>
	Promise<AppClient.Result<DatabaseQueryStatus<T>>>;
type Socket = Pick<WebSocket, "onopen" | "onmessage" | "onclose" | "close" | "send">;

const runKey = (console: DatabaseConsole) =>
	userStorageKey(`database-query:${console.connectionId}:${console.id}:${console.generation}`);

export const managedQueryOptions = () => isDesktopApp() ? {managed: true, retainOnDisconnect: true} : {managed: true};

function parseRun(value: string): QueryRun | undefined {
	try {
		const run = JSON.parse(value);
		const id = /^[a-f0-9]{32}$/;
		if (id.test(run.session) && id.test(run.runId) && ["query", "refresh", "page"].includes(run.kind)) return run;
	} catch { /* Ignore malformed handles. */ }
}

// Web stores a handle only on pagehide so a duplicated live tab cannot clone its query.
// Never persist SQL, tickets or results. Server-side ownership and expiry remain authoritative.
export function saveQueryRun(console: DatabaseConsole, run: QueryRun) {
	try {
		sessionStorage.setItem(runKey(console), JSON.stringify(run));
	} catch { /* Storage may be disabled. */ }
}

export function takeQueryRun(console: DatabaseConsole): QueryRun | undefined {
	try {
		const key = runKey(console);
		const value = sessionStorage.getItem(key);
		if (!value) return;
		sessionStorage.removeItem(key);
		return parseRun(value);
	} catch { /* Ignore unavailable or invalid session storage. */ }
}

export function saveDesktopRun(console: DatabaseConsole, run: QueryRun) {
	try {
		localStorage.setItem(runKey(console) + ":" + run.runId, JSON.stringify(run));
	} catch { /* Storage unavailable. */ }
}

// A console may be open in several windows. Each query gets its own key and an
// exclusive lock until detach. The browser releases locks even on renderer death.
export function trackDesktopRun(console: DatabaseConsole, run: QueryRun) {
	const key = runKey(console) + ":" + run.runId;
	let release: (() => void) | undefined;
	try {
		if (navigator.locks) {
			const held = new Promise<void>(resolve => { release = resolve; });
			void navigator.locks.request(key, () => held).catch(() => {});
			saveDesktopRun(console, run);
		}
	} catch { /* Without locks, publish only when leaving. */ }
	return (keep: boolean) => {
		if (keep) saveDesktopRun(console, run);
		else {
			try { localStorage.removeItem(key); } catch { /* Storage unavailable. */ }
		}
		release?.();
	};
}

export async function resumeDesktopRun(console: DatabaseConsole): Promise<QueryRun | undefined> {
	const prefix = runKey(console) + ":";
	try {
		for (const key of Object.keys(localStorage)) {
			if (!key.startsWith(prefix)) continue;
			const take = () => {
				const value = localStorage.getItem(key);
				if (!value) return;
				localStorage.removeItem(key);
				const run = parseRun(value);
				return run && key === prefix + run.runId ? run : undefined;
			};
			const run = navigator.locks
				? await navigator.locks.request(key, {ifAvailable: true}, lock => lock ? take() : undefined)
				: take();
			if (run) return run;
		}
	} catch { /* Storage unavailable. */ }
}

export const queryId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");

export class QueryMonitor<T> {
	private readonly control: Control<T>;
	private readonly open: () => Socket;
	private readonly publish: (view: QueryView) => void;
	private readonly report: (message: string) => void;
	private socket?: Socket;
	private ready = false;
	private disconnected = false;
	private retryAt = 0;
	private registered = false;
	private phase?: QueryView["phase"];
	private stopPending = false;
	private cancelledBeforeStart = false;
	private stopFailed = false;
	private retained?: boolean;
	private stopping = false;
	private stopSent = false;
	private detached = false;
	private closing = false;
	private offline = false;
	private progress?: DatabaseStatementProgress;
	private request?: AbortController;
	private wake?: () => void;

	constructor(control: Control<T>, open: () => Socket, publish: (view: QueryView) => void, report: (message: string) => void) {
		this.control = control;
		this.open = open;
		this.publish = publish;
		this.report = report;
	}

	private update() {
		if (!this.detached) this.publish({phase: this.phase, stopping: this.stopping, retained: this.retained, reconnecting: this.offline || this.disconnected, progress: this.progress});
	}

	private connect(ticket: string) {
		let socket: Socket;
		try {
			socket = this.open();
		} catch {
			this.disconnected = true;
			this.retryAt = Date.now() + 1500;
			return;
		}
		this.socket = socket;
		const timer = setTimeout(() => socket.close(), 8000);
		socket.onopen = () => {
			if (socket === this.socket) socket.send(ticket);
		};
		socket.onmessage = event => {
			if (socket !== this.socket || event.data !== "ready") return;
			clearTimeout(timer);
			this.ready = true;
			this.disconnected = false;
			this.update();
		};
		socket.onclose = () => {
			clearTimeout(timer);
			if (socket !== this.socket) return;
			this.socket = undefined;
			this.retryAt = this.ready ? 0 : Date.now() + 1500;
			this.disconnected = true;
			this.ready = false;
			this.update();
			this.wake?.();
		};
	}

	async stop() {
		if (this.detached || this.stopSent) return;
		this.stopping = true;
		this.update();
		this.stopFailed = false;
		this.stopSent = true;
		this.stopPending = true;
		const response = await this.control("stop", false, undefined, 12000);
		this.stopPending = false;
		if (this.detached) return;
		if (response.success && response.result?.state === "done" && response.result.stopped) {
			// Only a pre-registration cancellation returns a terminal stop response.
			this.cancelledBeforeStart = true;
			this.request?.abort();
		} else if (!response.success) {
			this.stopFailed = true;
			this.stopSent = this.stopping = false;
			this.report(/timeout of \d+ms exceeded/i.test(response.message) ? "停止请求超时，正在核对查询状态" : response.message);
			this.update();
		}
		this.wake?.();
	}

	detach(close = false) {
		this.detached = true;
		this.closing = close;
		this.socket?.close();
		this.socket = undefined;
		this.request?.abort();
		this.wake?.();
		if (close) void this.control("close");
	}

	private wait(delay: number) {
		return new Promise<void>(resolve => {
			const timer = setTimeout(() => this.wake?.(), delay);
			this.wake = () => {
				clearTimeout(timer);
				this.wake = undefined;
				resolve();
			};
		});
	}

	async follow(start?: QueryStart, runId = ""): Promise<DatabaseQueryStatus<T> | undefined> {
		// An ambiguous registration response must never cause a second POST of the SQL.
		const registration: {response?: Awaited<ReturnType<QueryStart>>} = {};
		if (start) {
			const submitted = start(runId).then(response => {
				registration.response = response;
				if (this.closing) void this.control("close");
				this.wake?.();
			});
			// The stop response can settle before the original POST.
			if (!this.cancelledBeforeStart && !this.detached) await Promise.race([submitted, new Promise<void>(resolve => {
				// A failed stop tells us nothing about whether the pending SQL was registered.
				this.wake = () => { if (this.detached || this.cancelledBeforeStart || !this.stopFailed) resolve(); };
			})]);
			this.wake = undefined;
		}
		let missing = 0;
		let timeout = 8000;
		while (!this.detached) {
			if (this.cancelledBeforeStart) return {state: "done", stopped: true};
			if (!this.registered && start) {
				const initial = registration.response;
				if (initial?.success) {
					if (initial.result.state === "done") return initial.result;
					this.registered = true;
					this.retained = initial.result.retained;
				} else {
					if (initial && initial.code < 500) return {state: "error", error: initial.message};
					this.phase = "confirming";
					this.update();
				}
			}
			const attach = !this.retained && !this.socket && Date.now() >= this.retryAt;
			this.request = new AbortController();
			const checkStop = this.stopSent && !this.stopPending;
			const response = await this.control("status", attach, this.request.signal, timeout);
			if (this.detached) return;
			if (this.cancelledBeforeStart) return {state: "done", stopped: true};
			if (!response.success) {
				if (response.code < 500) return {state: "error", error: response.message};
				this.offline = true;
				this.update();
				// A completed result may require longer to download than a progress response.
				timeout = Math.min(timeout * 2, 120000);
				await this.wait(1000);
				continue;
			}
			timeout = 8000;
			this.offline = false;
			const status = response.result;
			if (status?.state === "missing") {
				if (this.stopPending) {
					await this.wait(250);
					continue;
				}
				// Bound only repeated "missing" replies, never the duration of a running query.
				if (!this.registered && ++missing < (start ? 61 : 4)) {
					await this.wait(500);
					continue;
				}
				if (this.stopFailed) return {state: "error", error: "未收到停止确认，请核对查询是否已执行"};
				if (start && !this.registered) return {state: "error", error: "未能确认查询状态，请先核对数据库执行情况，避免重复执行"};
				return {state: "missing", error: "查询已过期或服务已重启，请核对执行结果"};
			}
			if (status?.state === "done" || status?.state === "error") {
				// The server admits another run in this session only after ACK.
				const ack = await this.control("ack", false, undefined, 3000);
				if (!ack.success && !this.detached) await this.control("ack", false, undefined, 3000);
				if (this.detached) return;
				return status;
			}
			if (status?.state !== "running" && status?.state !== "stopping") return {state: "error", error: "查询状态无效"};
			this.registered = true;
			this.phase = status.phase;
			this.retained = status.retained === true;
			if (status.state === "stopping") this.stopping = this.stopSent = true;
			else if (checkStop) this.stopping = this.stopSent = false;
			if (status.progress) this.progress = status.progress;
			// After a network switch the browser may still think the old socket is open.
			if (status.reconnect && this.ready) {
				const stale = this.socket;
				this.socket = undefined;
				this.ready = false;
				this.disconnected = true;
				stale?.close();
			}
			if (!this.retained && status.ticket && !this.socket) this.connect(status.ticket);
			this.update();
			await this.wait(300);
		}
	}
}
