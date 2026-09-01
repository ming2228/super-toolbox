import fs from "fs";
import path from "path";
import crypto from "crypto";
import {spawn} from "child_process";
import {loadConfigFile, saveConfigFileMutate} from "./configStore.js";
import {listLanIpv4Addresses} from "./localFilesStore.js";
import type {LocalFilesInbox} from "../types/config.js";
import {reservedDestBasenames} from "./lanReceiveInboxChunks.js";

export const INBOX_CHUNKS_DIR = ".inbox-chunks";

export type InboxPublicStatus = {
	enabled: boolean;
	hasStorage: boolean;
	hasPassword: boolean;
	storagePath: string;
};

function httpErr(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function normalizeStoragePath(storagePath: string): string {
	const raw = storagePath.trim();
	if (!raw) {
		throw httpErr(400, "请填写存储目录");
	}
	const resolved = path.resolve(raw);
	if (!fs.existsSync(resolved)) {
		throw httpErr(400, `目录不存在：${resolved}`);
	}
	if (!fs.statSync(resolved).isDirectory()) {
		throw httpErr(400, `路径不是目录：${resolved}`);
	}
	return resolved;
}

function hashPassword(password: string): string {
	const salt = crypto.randomBytes(16);
	const hash = crypto.scryptSync(password, salt, 32);
	return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function verifyPassword(password: string, stored: string): boolean {
	const parts = stored.split("$");
	if (parts.length !== 3 || parts[0] !== "scrypt") return false;
	const salt = Buffer.from(parts[1], "hex");
	const expected = Buffer.from(parts[2], "hex");
	if (salt.length === 0 || expected.length === 0) return false;
	const actual = crypto.scryptSync(password, salt, expected.length);
	if (actual.length !== expected.length) return false;
	return crypto.timingSafeEqual(actual, expected);
}

function ensureInbox(cfg: {localFiles?: {projects: unknown[]; inbox?: LocalFilesInbox}}): LocalFilesInbox {
	if (!cfg.localFiles) cfg.localFiles = {projects: []};
	if (!cfg.localFiles.inbox) cfg.localFiles.inbox = {};
	return cfg.localFiles.inbox;
}

function publicStatus(inbox: LocalFilesInbox): InboxPublicStatus {
	const storagePath = inbox.storagePath?.trim() ? String(inbox.storagePath) : "";
	return {
		enabled: Boolean(inbox.enabled),
		hasStorage: Boolean(storagePath),
		hasPassword: Boolean(inbox.passwordHash?.trim()),
		storagePath
	};
}

export function getInboxRecord(): {
	enabled: boolean;
	storagePath: string;
	passwordHash: string;
	rev: number;
	tokenSecret: string;
} {
	const cfg = loadConfigFile();
	const inbox = ensureInbox(cfg);
	let tokenSecret = inbox.tokenSecret ?? "";
	if (!tokenSecret) {
		tokenSecret = crypto.randomBytes(32).toString("hex");
		saveConfigFileMutate((c) => {
			const row = ensureInbox(c);
			row.tokenSecret = tokenSecret;
		});
	}
	return {
		enabled: Boolean(inbox.enabled),
		storagePath: inbox.storagePath ?? "",
		passwordHash: inbox.passwordHash ?? "",
		rev: typeof inbox.rev === "number" ? inbox.rev : 0,
		tokenSecret
	};
}

export function getInboxSettings(): {storagePath: string; password: string} {
	const cfg = loadConfigFile();
	const inbox = ensureInbox(cfg);
	return {
		storagePath: inbox.storagePath?.trim() ? String(inbox.storagePath) : "",
		password: typeof inbox.password === "string" ? inbox.password : ""
	};
}

export function saveInboxSettings(input: {
	storagePath: string;
	password?: string;
	clearPassword?: boolean;
}): InboxPublicStatus {
	const storagePath = normalizeStoragePath(input.storagePath);
	const clearPassword = Boolean(input.clearPassword);
	const password = typeof input.password === "string" ? input.password : undefined;
	const currentHash = getInboxRecord().passwordHash;
	const samePassword = Boolean(
		password && password.length > 0 && currentHash.trim() && verifyPassword(password, currentHash)
	);
	const bumpRev = clearPassword || (password !== undefined && password.length > 0 && !samePassword);

	let status: InboxPublicStatus = {enabled: false, hasStorage: false, hasPassword: false, storagePath: ""};
	saveConfigFileMutate((cfg) => {
		const inbox = ensureInbox(cfg);
		inbox.storagePath = storagePath;
		if (clearPassword) {
			inbox.passwordHash = "";
			inbox.password = "";
		} else if (password !== undefined && password.length > 0) {
			inbox.password = password;
			if (!samePassword) {
				inbox.passwordHash = hashPassword(password);
			}
		}
		if (bumpRev) {
			inbox.rev = (typeof inbox.rev === "number" ? inbox.rev : 0) + 1;
		}
		if (!inbox.tokenSecret) {
			inbox.tokenSecret = crypto.randomBytes(32).toString("hex");
		}
		status = publicStatus(inbox);
	});
	return status;
}

export function enableInbox(): InboxPublicStatus {
	const current = getInboxRecord();
	if (!current.storagePath.trim()) {
		throw httpErr(400, "请先设置存储目录");
	}
	normalizeStoragePath(current.storagePath);
	let status: InboxPublicStatus = {enabled: false, hasStorage: false, hasPassword: false, storagePath: ""};
	saveConfigFileMutate((cfg) => {
		const inbox = ensureInbox(cfg);
		inbox.enabled = true;
		status = publicStatus(inbox);
	});
	return status;
}

export function disableInbox(): InboxPublicStatus {
	let status: InboxPublicStatus = {enabled: false, hasStorage: false, hasPassword: false, storagePath: ""};
	saveConfigFileMutate((cfg) => {
		const inbox = ensureInbox(cfg);
		inbox.enabled = false;
		inbox.rev = (typeof inbox.rev === "number" ? inbox.rev : 0) + 1;
		status = publicStatus(inbox);
	});
	return status;
}

export function inboxHasPassword(): boolean {
	return Boolean(getInboxRecord().passwordHash.trim());
}

export function verifyInboxPassword(password: string): boolean {
	const hash = getInboxRecord().passwordHash;
	if (!hash.trim()) return false;
	return verifyPassword(password, hash);
}

export function requireInboxEnabled(): void {
	if (!getInboxRecord().enabled) {
		throw httpErr(403, "当前未开启接收");
	}
}

export function requireInboxStoragePath(): string {
	const storagePath = getInboxRecord().storagePath;
	if (!storagePath.trim()) {
		throw httpErr(400, "请先设置存储目录");
	}
	return normalizeStoragePath(storagePath);
}

export const INBOX_TOKEN_TTL_MS = 60 * 60 * 1000;
export const INBOX_RENEW_WINDOW_MS = 20 * 60 * 1000;

function signInboxPayload(payloadB64: string, secret: string): Buffer {
	return crypto.createHmac("sha256", secret).update(payloadB64).digest();
}

export function issueInboxToken(now?: number): {token: string; expiresAt: number} {
	requireInboxEnabled();
	const t = now ?? Date.now();
	const expiresAt = t + INBOX_TOKEN_TTL_MS;
	const {rev, tokenSecret} = getInboxRecord();
	const payloadB64 = Buffer.from(JSON.stringify({exp: expiresAt, rev}), "utf8").toString("base64url");
	const mac = signInboxPayload(payloadB64, tokenSecret).toString("base64url");
	return {token: `${payloadB64}.${mac}`, expiresAt};
}

export function verifyInboxToken(token: string, now?: number): {exp: number; rev: number} {
	const t = now ?? Date.now();
	const {rev, tokenSecret} = getInboxRecord();
	const parts = token.split(".");
	if (parts.length !== 2) {
		throw httpErr(401, "无效的上传令牌");
	}
	const [payloadB64, macB64] = parts;
	const expected = signInboxPayload(payloadB64, tokenSecret);
	let actual: Buffer;
	try {
		actual = Buffer.from(macB64, "base64url");
	} catch {
		throw httpErr(401, "无效的上传令牌");
	}
	if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
		throw httpErr(401, "无效的上传令牌");
	}
	let payload: {exp?: unknown; rev?: unknown};
	try {
		payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
	} catch {
		throw httpErr(401, "无效的上传令牌");
	}
	if (typeof payload.exp !== "number" || typeof payload.rev !== "number") {
		throw httpErr(401, "无效的上传令牌");
	}
	if (payload.exp <= t) {
		throw httpErr(401, "上传令牌已过期");
	}
	if (payload.rev !== rev) {
		throw httpErr(401, "上传令牌已失效");
	}
	return {exp: payload.exp, rev: payload.rev};
}

export function heartbeatInboxToken(token: string, now?: number): {expiresAt: number; token?: string} {
	requireInboxEnabled();
	const t = now ?? Date.now();
	const {exp} = verifyInboxToken(token, t);
	if (exp - t > INBOX_RENEW_WINDOW_MS) {
		return {expiresAt: exp};
	}
	const issued = issueInboxToken(t);
	return {expiresAt: issued.expiresAt, token: issued.token};
}

export function requireInboxUploadAuth(header: string | undefined, now?: number): void {
	if (!inboxHasPassword()) return;
	const raw = typeof header === "string" ? header.trim() : "";
	const prefix = "Bearer ";
	if (!raw.startsWith(prefix)) {
		throw httpErr(401, "需要上传令牌");
	}
	const token = raw.slice(prefix.length).trim();
	if (!token) {
		throw httpErr(401, "需要上传令牌");
	}
	verifyInboxToken(token, now);
}

export type InboxListEntry = {
	name: string;
	type: "file" | "dir";
	size: number;
	mtime: string;
};

export function isLoopbackProxyAddress(ip: string): boolean {
	const normalized = ip.startsWith("::ffff:") ? ip.slice("::ffff:".length) : ip;
	return (
		normalized === "127.0.0.1" ||
		normalized === "::1" ||
		normalized === "0:0:0:0:0:0:0:1"
	);
}

export function isLocalClientIp(ip: string): boolean {
	const normalized = ip.startsWith("::ffff:") ? ip.slice("::ffff:".length) : ip;
	if (isLoopbackProxyAddress(normalized)) return true;
	return listLanIpv4Addresses().includes(normalized);
}

export function uniqueFileName(dir: string, fileName: string): string {
	const parsed = path.parse(fileName);
	const stem = parsed.name;
	const ext = parsed.ext;
	let candidate = fileName;
	let n = 0;
	while (fs.existsSync(path.join(dir, candidate)) || reservedDestBasenames(dir).has(candidate)) {
		n += 1;
		candidate = `${stem} (${n})${ext}`;
	}
	return candidate;
}

function inboxWriteAbs(originalName: string, relativePath?: string): string {
	requireInboxEnabled();
	const storagePath = requireInboxStoragePath();
	const raw = (relativePath || originalName).replace(/\\/g, "/");
	const segments = raw.split("/");
	if (segments.some((s) => s === ".." || s === "." || s === "")) {
		throw httpErr(400, "路径不合法");
	}
	if (segments[0] === INBOX_CHUNKS_DIR) {
		throw httpErr(400, "路径不合法");
	}
	const fileName = segments[segments.length - 1];
	const subDirs = segments.slice(0, -1);
	const targetDir = subDirs.length > 0 ? path.join(storagePath, ...subDirs) : storagePath;
	const resolvedDir = path.resolve(targetDir);
	const relToRoot = path.relative(storagePath, resolvedDir);
	if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
		throw httpErr(400, "路径不合法");
	}
	fs.mkdirSync(resolvedDir, {recursive: true});
	const unique = uniqueFileName(resolvedDir, fileName);
	return path.join(resolvedDir, unique);
}

export function resolveInboxWriteAbs(originalName: string, relativePath?: string): string {
	return inboxWriteAbs(originalName, relativePath);
}

export function reserveInboxWriteAbs(originalName: string, relativePath?: string): string {
	return inboxWriteAbs(originalName, relativePath);
}

export function resolveInboxRootChild(name: string, kind: "file" | "dir" | "any"): string {
	requireInboxEnabled();
	const storagePath = requireInboxStoragePath();
	if (!name || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
		throw httpErr(400, "路径不合法");
	}
	const abs = path.resolve(storagePath, name);
	const rel = path.relative(storagePath, abs);
	if (rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
		throw httpErr(400, "路径不合法");
	}
	if (!fs.existsSync(abs)) {
		throw httpErr(404, "文件不存在");
	}
	const st = fs.statSync(abs);
	if (kind === "file" && !st.isFile()) {
		throw httpErr(404, "文件不存在");
	}
	if (kind === "dir" && !st.isDirectory()) {
		throw httpErr(404, "目录不存在");
	}
	return abs;
}

export function deleteInboxRootChild(name: string): void {
	if (name === INBOX_CHUNKS_DIR) {
		throw httpErr(400, "路径不合法");
	}
	const abs = resolveInboxRootChild(name, "any");
	fs.rmSync(abs, {recursive: true});
}

export function listInboxRoot(): InboxListEntry[] {
	requireInboxEnabled();
	const storagePath = requireInboxStoragePath();
	let names: string[];
	try {
		names = fs.readdirSync(storagePath);
	} catch (err) {
		throw httpErr(400, `无法读取目录：${(err as Error).message}`);
	}
	const rows: InboxListEntry[] = [];
	for (const name of names) {
		if (name === "." || name === ".." || name === INBOX_CHUNKS_DIR) continue;
		const full = path.join(storagePath, name);
		let st: fs.Stats;
		try {
			st = fs.statSync(full);
		} catch {
			continue;
		}
		const isDir = st.isDirectory();
		rows.push({
			name,
			type: isDir ? "dir" : "file",
			size: isDir ? 0 : st.size,
			mtime: st.mtime.toISOString()
		});
	}
	rows.sort((a, b) => {
		if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
		return a.name.localeCompare(b.name, "zh");
	});
	return rows;
}

/** Empty name → storage root; with name → must be a root-level directory. */
export function revealInboxAbs(name?: string): string {
	requireInboxEnabled();
	const storagePath = requireInboxStoragePath();
	if (!name) {
		return path.resolve(storagePath);
	}
	return resolveInboxRootChild(name, "dir");
}

export function openInboxPath(abs: string): void {
	const platform = process.platform;
	const cmd = platform === "darwin" ? "open" : platform === "win32" ? "explorer" : "xdg-open";
	const child = spawn(cmd, [abs], {detached: true, stdio: "ignore"});
	child.unref();
}
