import fs from "fs";
import path from "path";
import crypto from "crypto";
import {loadConfigFile, saveConfigFileMutate} from "./configStore.js";
import type {LocalFilesInbox} from "../types/config.js";

export type InboxPublicStatus = {
	enabled: boolean;
	hasStorage: boolean;
	hasPassword: boolean;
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
	return {
		enabled: Boolean(inbox.enabled),
		hasStorage: Boolean(inbox.storagePath?.trim()),
		hasPassword: Boolean(inbox.passwordHash?.trim())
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

export function saveInboxSettings(input: {
	storagePath: string;
	password?: string;
	clearPassword?: boolean;
}): InboxPublicStatus {
	const storagePath = normalizeStoragePath(input.storagePath);
	const clearPassword = Boolean(input.clearPassword);
	const password = typeof input.password === "string" ? input.password : undefined;
	const bumpRev = clearPassword || (password !== undefined && password.length > 0);

	let status: InboxPublicStatus = {enabled: false, hasStorage: false, hasPassword: false};
	saveConfigFileMutate((cfg) => {
		const inbox = ensureInbox(cfg);
		inbox.storagePath = storagePath;
		if (clearPassword) {
			inbox.passwordHash = "";
		} else if (password !== undefined && password.length > 0) {
			inbox.passwordHash = hashPassword(password);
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
	let status: InboxPublicStatus = {enabled: false, hasStorage: false, hasPassword: false};
	saveConfigFileMutate((cfg) => {
		const inbox = ensureInbox(cfg);
		inbox.enabled = true;
		status = publicStatus(inbox);
	});
	return status;
}

export function disableInbox(): InboxPublicStatus {
	let status: InboxPublicStatus = {enabled: false, hasStorage: false, hasPassword: false};
	saveConfigFileMutate((cfg) => {
		const inbox = ensureInbox(cfg);
		inbox.enabled = false;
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
