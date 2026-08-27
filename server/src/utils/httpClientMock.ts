import {spawnSync} from "node:child_process";
import http from "node:http";
import {interpolateTemplates, resolveMergedVars} from "./httpClientVars.js";
import {getVaultDb} from "./vaultDb.js";

const APP_STATE_ID = "default";

type RequestRow = {
	method: string;
	url: string;
	example_status: number | null;
	example_headers: string | null;
	example_body: string | null;
};

const servers = new Map<string, http.Server>();

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function activeEnvironmentId(): string | null {
	const row = getVaultDb()
		.prepare(`SELECT environment_id FROM http_app_state WHERE id = ?`)
		.get(APP_STATE_ID) as {environment_id: string | null} | undefined;
	const id = row?.environment_id ?? null;
	if (!id) return null;
	const env = getVaultDb()
		.prepare(`SELECT id FROM http_environment WHERE id = ?`)
		.get(id) as {id: string} | undefined;
	return env ? id : null;
}

function mockPathname(rawUrl: string, collectionId: string): string {
	let resolved = rawUrl;
	const envId = activeEnvironmentId();
	if (envId) {
		try {
			resolved = interpolateTemplates(rawUrl, resolveMergedVars(collectionId, envId));
		} catch {
			resolved = rawUrl;
		}
	}
	try {
		return new URL(resolved).pathname;
	} catch {
		const slash = resolved.indexOf("/");
		const fromSlash = slash >= 0 ? resolved.slice(slash) : "/";
		return fromSlash.split("?")[0] || "/";
	}
}

function incomingPathname(url: string | undefined): string {
	try {
		return new URL(url ?? "/", "http://127.0.0.1").pathname;
	} catch {
		return (url ?? "/").split("?")[0] || "/";
	}
}

function exampleHeaders(raw: string | null): Record<string, string> {
	if (raw == null || raw === "") return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string> = {};
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (value == null) continue;
			out[key] = String(value);
		}
		return out;
	} catch {
		return {};
	}
}

function handleMockRequest(collectionId: string, req: http.IncomingMessage, res: http.ServerResponse): void {
	const method = (req.method ?? "GET").toUpperCase();
	const pathname = incomingPathname(req.url);
	const rows = getVaultDb()
		.prepare(
			`SELECT method, url, example_status, example_headers, example_body
			 FROM http_request WHERE collection_id = ? ORDER BY id`
		)
		.all(collectionId) as RequestRow[];
	for (const row of rows) {
		if (row.method.toUpperCase() !== method) continue;
		if (mockPathname(row.url, collectionId) !== pathname) continue;
		const status = row.example_status == null ? 200 : row.example_status;
		res.writeHead(status, exampleHeaders(row.example_headers));
		res.end(row.example_body ?? "");
		return;
	}
	res.writeHead(404);
	res.end("Not Found");
}

function assertPortFree(port: number): void {
	const script = `const n=require("net");const s=n.createServer();s.once("error",e=>process.exit(e.code==="EADDRINUSE"?2:1));s.listen(${port},"127.0.0.1",()=>s.close(()=>process.exit(0)));`;
	const result = spawnSync(process.execPath, ["-e", script], {
		encoding: "utf8",
		windowsHide: true,
		timeout: 8000
	});
	if (result.status === 2) {
		throw httpError(400, "端口被占用");
	}
}

export function stopHttpMock(collectionId: string): void {
	const server = servers.get(collectionId);
	if (!server) return;
	servers.delete(collectionId);
	server.closeAllConnections();
	server.close();
}

export function stopAllHttpMocks(): void {
	for (const id of [...servers.keys()]) {
		stopHttpMock(id);
	}
}

export function startHttpMock(collectionId: string, port: number): void {
	stopHttpMock(collectionId);
	assertPortFree(port);
	const server = http.createServer((req, res) => {
		handleMockRequest(collectionId, req, res);
	});
	server.on("error", (err: NodeJS.ErrnoException) => {
		if (err.code === "EADDRINUSE") {
			servers.delete(collectionId);
		}
	});
	server.listen(port, "127.0.0.1");
	servers.set(collectionId, server);
}
