import crypto from "crypto";
import fs from "fs";
import path from "path";
import {
	INBOX_CHUNKS_DIR,
	requireInboxEnabled,
	requireInboxStoragePath,
	reserveInboxWriteAbs
} from "./lanReceiveInbox.js";

export {INBOX_CHUNKS_DIR};
export const INBOX_CHUNK_SIZE = 8 * 1024 * 1024;
export const INBOX_CHUNK_TTL_MS = 24 * 60 * 60 * 1000;

type ChunkMeta = {
	fileId: string;
	destAbs: string;
	size: number;
	chunkSize: number;
	chunkCount: number;
	createdAt: number;
};

function httpErr(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function chunksRoot(): string {
	return path.join(requireInboxStoragePath(), INBOX_CHUNKS_DIR);
}

function resolveSessionDir(fileId: string): string {
	if (!fileId || fileId.includes("/") || fileId.includes("\\") || fileId === "." || fileId === "..") {
		throw httpErr(400, "分片会话不存在");
	}
	const root = path.resolve(chunksRoot());
	const dir = path.resolve(root, fileId);
	const rel = path.relative(root, dir);
	if (rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
		throw httpErr(400, "分片会话不存在");
	}
	return dir;
}

function readMeta(fileId: string): {dir: string; meta: ChunkMeta} {
	const dir = resolveSessionDir(fileId);
	const metaPath = path.join(dir, "meta.json");
	if (!fs.existsSync(metaPath)) {
		throw httpErr(400, "分片会话不存在");
	}
	let meta: ChunkMeta;
	try {
		meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ChunkMeta;
	} catch {
		throw httpErr(400, "分片会话不存在");
	}
	return {dir, meta};
}

export function reservedDestBasenames(dir: string): Set<string> {
	const names = new Set<string>();
	let root: string;
	try {
		root = chunksRoot();
	} catch {
		return names;
	}
	if (!fs.existsSync(root)) return names;
	const resolvedDir = path.resolve(dir);
	let fileIds: string[];
	try {
		fileIds = fs.readdirSync(root);
	} catch {
		return names;
	}
	for (const fileId of fileIds) {
		try {
			const raw = fs.readFileSync(path.join(root, fileId, "meta.json"), "utf8");
			const meta = JSON.parse(raw) as {destAbs?: string};
			if (typeof meta.destAbs !== "string") continue;
			if (path.dirname(meta.destAbs) === resolvedDir) {
				names.add(path.basename(meta.destAbs));
			}
		} catch {
			continue;
		}
	}
	return names;
}

export function initInboxChunkFile(input: {
	relativePath: string;
	size: number;
	chunkSize: number;
}): {fileId: string; chunkCount: number; name: string} {
	requireInboxEnabled();
	if (input.chunkSize !== INBOX_CHUNK_SIZE) {
		throw httpErr(400, "分片大小无效");
	}
	if (!Number.isFinite(input.size) || input.size <= INBOX_CHUNK_SIZE) {
		throw httpErr(400, "文件过小，无需分片");
	}
	const destAbs = reserveInboxWriteAbs(input.relativePath);
	const chunkCount = Math.ceil(input.size / input.chunkSize);
	const fileId = crypto.randomBytes(16).toString("hex");
	const dir = path.join(chunksRoot(), fileId);
	fs.mkdirSync(dir, {recursive: true});
	const meta: ChunkMeta = {
		fileId,
		destAbs,
		size: input.size,
		chunkSize: input.chunkSize,
		chunkCount,
		createdAt: Date.now()
	};
	fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
	return {fileId, chunkCount, name: path.basename(destAbs)};
}

export function writeInboxChunk(fileId: string, index: number, bytes: Buffer): void {
	requireInboxEnabled();
	const {dir, meta} = readMeta(fileId);
	if (!Number.isInteger(index) || index < 0 || index >= meta.chunkCount) {
		throw httpErr(400, "分片序号无效");
	}
	const chunkPath = path.join(dir, String(index));
	if (fs.existsSync(chunkPath)) return;
	const expected =
		index === meta.chunkCount - 1 ? meta.size - index * meta.chunkSize : meta.chunkSize;
	if (bytes.length !== expected) {
		throw httpErr(400, "分片长度无效");
	}
	fs.writeFileSync(chunkPath, bytes);
}

export function completeInboxChunkFile(fileId: string): {name: string} {
	requireInboxEnabled();
	const {dir, meta} = readMeta(fileId);
	for (let i = 0; i < meta.chunkCount; i++) {
		if (!fs.existsSync(path.join(dir, String(i)))) {
			throw httpErr(400, "分片不完整");
		}
	}
	try {
		const fd = fs.openSync(meta.destAbs, "w");
		try {
			for (let i = 0; i < meta.chunkCount; i++) {
				fs.writeSync(fd, fs.readFileSync(path.join(dir, String(i))));
			}
		} finally {
			fs.closeSync(fd);
		}
	} catch (err) {
		try {
			if (fs.existsSync(meta.destAbs)) fs.unlinkSync(meta.destAbs);
		} catch {
			// ignore cleanup
		}
		throw err;
	}
	fs.rmSync(dir, {recursive: true, force: true});
	return {name: path.basename(meta.destAbs)};
}

export function purgeInboxChunkSessions(): void {
	let root: string;
	try {
		root = chunksRoot();
	} catch {
		return;
	}
	fs.rmSync(root, {recursive: true, force: true});
}

export function sweepExpiredInboxChunks(now?: number): void {
	const t = now ?? Date.now();
	let root: string;
	try {
		root = chunksRoot();
	} catch {
		return;
	}
	if (!fs.existsSync(root)) return;
	let fileIds: string[];
	try {
		fileIds = fs.readdirSync(root);
	} catch {
		return;
	}
	for (const fileId of fileIds) {
		const sessionDir = path.join(root, fileId);
		try {
			const meta = JSON.parse(fs.readFileSync(path.join(sessionDir, "meta.json"), "utf8")) as {
				createdAt?: number;
			};
			const createdAt = typeof meta.createdAt === "number" ? meta.createdAt : 0;
			if (t - createdAt >= INBOX_CHUNK_TTL_MS) {
				fs.rmSync(sessionDir, {recursive: true, force: true});
			}
		} catch {
			continue;
		}
	}
}
