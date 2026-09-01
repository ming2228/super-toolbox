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
