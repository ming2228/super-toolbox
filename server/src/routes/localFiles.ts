import fs from "fs";
import path from "path";
import {pipeline} from "node:stream/promises";
import type {FastifyInstance, FastifyReply, FastifyRequest} from "fastify";
import {Result} from "../entity/Result.js";
import type {LocalFilesProjectInput} from "../types/config.js";
import {
	browseHostDirectory,
	createLocalFilesProject,
	deleteLocalFilesProject,
	getLocalFilesProjectById,
	getLocalFilesProjectByRoute,
	listLanIpv4Addresses,
	listLocalFilesProjects,
	resolveProjectLocation,
	requireLocalFilesProjectEnabled,
	setLocalFilesProjectEnabled,
	updateLocalFilesProject
} from "../utils/localFilesStore.js";
import {
	batchByPaths,
	getCoverAbsPath,
	getMediaItem,
	listRecent,
	lookupMediaItemByPathCache,
	markHasCover,
	resolveMediaItem,
	shouldRefreshCover,
	updateProgress,
	type MediaItemRow
} from "../utils/mediaMetaStore.js";
import {extractVideoFrame} from "../utils/extractVideoFrame.js";
import {needsRemux, probePlaybackInfo, spawnRemuxToFmp4} from "../utils/streamRemux.js";
import {isImage, isVideo} from "../utils/localFilesMedia.js";
import {
	createOrReuseZipJob,
	finalizeZipJobDownload,
	getZipJob,
	getZipJobFilePath,
	getZipJobProjectId,
	markZipJobDownloading,
	sweepExpiredZipJobs
} from "../utils/lanShareZipJobs.js";
import {
	disableInbox,
	enableInbox,
	getInboxRecord,
	getInboxSettings,
	heartbeatInboxToken,
	inboxHasPassword,
	isLocalClientIp,
	issueInboxToken,
	listInboxRoot,
	openInboxPath,
	requireInboxEnabled,
	requireInboxUploadAuth,
	resolveInboxRootChild,
	resolveInboxWriteAbs,
	revealInboxAbs,
	deleteInboxRootChild,
	saveInboxSettings,
	verifyInboxPassword
} from "../utils/lanReceiveInbox.js";
import {
	completeInboxChunkFile,
	initInboxChunkFile,
	purgeInboxChunkSessions,
	sweepExpiredInboxChunks,
	writeInboxChunk
} from "../utils/lanReceiveInboxChunks.js";
import {extractInboxZipBuffer} from "../utils/lanReceiveInboxZip.js";
import type {TreeNode} from "../types/lanShare.js";

const COVER_MAX_BYTES = 2 * 1024 * 1024;

const MIME: Record<string, string> = {
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mkv": "video/x-matroska",
	".avi": "video/x-msvideo",
	".mov": "video/quicktime",
	".m4v": "video/x-m4v",
	".ts": "video/mp2t",
	".flv": "video/x-flv",
	".wmv": "video/x-ms-wmv",
	".mpg": "video/mpeg",
	".mpeg": "video/mpeg",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".flac": "audio/flac",
	".aac": "audio/aac",
	".ogg": "audio/ogg",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".pdf": "application/pdf",
	".txt": "text/plain; charset=utf-8",
	".json": "application/json",
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8"
};

function guessMime(filePath: string): string {
	const ext = path.extname(filePath).toLowerCase();
	return MIME[ext] || "application/octet-stream";
}

function parseRange(rangeHeader: string, size: number): {start: number; end: number} | null {
	const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
	if (!m) return null;
	const startStr = m[1];
	const endStr = m[2];
	let start: number;
	let end: number;
	if (startStr === "" && endStr === "") return null;
	if (startStr === "") {
		const suffix = Number(endStr);
		if (!Number.isFinite(suffix) || suffix <= 0) return null;
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(startStr);
		end = endStr === "" ? size - 1 : Number(endStr);
	}
	if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= size) {
		return null;
	}
	end = Math.min(end, size - 1);
	return {start, end};
}

function requireLocalClient(request: {ip: string}) {
	if (!isLocalClientIp(request.ip)) {
		throw Object.assign(new Error("仅本机可操作"), {statusCode: 403});
	}
}

function wrapError(err: unknown) {
	const e = err as Error & {statusCode?: number};
	return Result.error(e.statusCode || 500, e.message || "failed");
}

function inboxAuthHeader(request: FastifyRequest): string | undefined {
	const h = request.headers.authorization;
	return typeof h === "string" ? h : undefined;
}

function inboxBearerToken(header: string | undefined): string {
	const raw = typeof header === "string" ? header.trim() : "";
	const prefix = "Bearer ";
	if (!raw.startsWith(prefix)) return "";
	return raw.slice(prefix.length).trim();
}

function inboxMultipartField(
	fields: Record<string, {type?: string; value?: unknown} | {type?: string; value?: unknown}[] | undefined> | undefined,
	name: string
): string | undefined {
	if (!fields) return undefined;
	const raw = fields[name];
	const one = Array.isArray(raw) ? raw[0] : raw;
	if (!one || one.type === "file") return undefined;
	const v = typeof one.value === "string" ? one.value.trim() : "";
	return v || undefined;
}

interface DirEntry {
	name: string;
	/** 显示名（项目根下列文件夹时用） */
	displayName?: string;
	type: "dir" | "file";
	size: number;
	mtime: string;
	isVideo: boolean;
	isImage: boolean;
}

async function listDirectory(absPath: string, projectRoute: string, relPath: string) {
	const names = await fs.promises.readdir(absPath);
	const entries: DirEntry[] = [];
	for (const name of names) {
		if (name === "." || name === "..") continue;
		const full = path.join(absPath, name);
		let st: fs.Stats;
		try {
			st = await fs.promises.stat(full);
		} catch {
			continue;
		}
		entries.push({
			name,
			type: st.isDirectory() ? "dir" : "file",
			size: st.isFile() ? st.size : 0,
			mtime: st.mtime.toISOString(),
			isVideo: st.isFile() && isVideo(name),
			isImage: st.isFile() && isImage(name)
		});
	}
	entries.sort((a, b) => {
		if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
		return a.name.localeCompare(b.name, "zh");
	});
	return {
		project: projectRoute,
		path: relPath.replace(/\\/g, "/"),
		entries
	};
}

function listProjectFolders(projectRoute: string, folders: {alias: string; name: string; rootPath: string}[]) {
	const entries: DirEntry[] = folders.map((f) => {
		let mtime = new Date(0).toISOString();
		try {
			mtime = fs.statSync(f.rootPath).mtime.toISOString();
		} catch {
			// ignore
		}
		return {
			name: f.alias,
			displayName: f.name,
			type: "dir" as const,
			size: 0,
			mtime,
			isVideo: false,
			isImage: false
		};
	});
	entries.sort((a, b) => a.name.localeCompare(b.name, "zh"));
	return {
		project: projectRoute,
		path: "",
		entries
	};
}

const MAX_TREE_NODES = 10000;
const MAX_TREE_DEPTH = 20;
const MAX_DIR_ENTRY_CHILDREN = 5000;

async function buildFolderTreeSingleLevel(
	absPath: string,
	relPath: string,
	stats: {nodeCount: number}
): Promise<TreeNode | null> {
	let st: fs.Stats;
	try {
		st = await fs.promises.stat(absPath);
	} catch {
		return null;
	}

	stats.nodeCount++;

	const name = path.basename(absPath);
	const key = relPath.replace(/\\/g, "/");

	if (st.isFile()) {
		return {
			key,
			title: name,
			type: "file",
			size: st.size,
			isVideo: isVideo(name),
			isImage: isImage(name)
		};
	}

	if (!st.isDirectory()) {
		return null;
	}

	let names: string[];
	try {
		names = await fs.promises.readdir(absPath);
	} catch {
		return null;
	}

	const children: TreeNode[] = [];
	for (const childName of names) {
		if (childName === "." || childName === "..") continue;
		if (children.length >= MAX_DIR_ENTRY_CHILDREN) break;
		const childAbsPath = path.join(absPath, childName);
		const childRelPath = path.join(relPath, childName);

		let childStat: fs.Stats;
		try {
			childStat = await fs.promises.stat(childAbsPath);
		} catch {
			continue;
		}

		const childNode: TreeNode = {
			key: childRelPath.replace(/\\/g, "/"),
			title: childName,
			type: childStat.isDirectory() ? "dir" : "file"
		};
		if (childStat.isFile()) {
			childNode.size = childStat.size;
			childNode.isVideo = isVideo(childName);
			childNode.isImage = isImage(childName);
		}
		// Mark dirs with hasChildren flag for lazy loading
		if (childStat.isDirectory()) {
			(childNode as TreeNode & {hasChildren?: boolean}).hasChildren = true;
		}
		children.push(childNode);
	}

	children.sort((a, b) => {
		if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
		return a.title.localeCompare(b.title, "zh");
	});

	return {
		key,
		title: name,
		type: "dir",
		children
	};
}

async function buildFolderTree(
	absPath: string,
	relPath: string,
	depth: number,
	stats: {nodeCount: number}
): Promise<TreeNode | null> {
	if (depth > MAX_TREE_DEPTH) {
		throw new Error("目录层级过深");
	}
	if (stats.nodeCount > MAX_TREE_NODES) {
		throw new Error("文件数量过多，请分批下载");
	}

	let st: fs.Stats;
	try {
		st = await fs.promises.stat(absPath);
	} catch {
		return null;
	}

	stats.nodeCount++;

	const name = path.basename(absPath);
	const key = relPath.replace(/\\/g, "/");

	if (st.isFile()) {
		return {
			key,
			title: name,
			type: "file",
			size: st.size,
			isVideo: isVideo(name),
			isImage: isImage(name)
		};
	}

	if (!st.isDirectory()) {
		return null;
	}

	let names: string[];
	try {
		names = await fs.promises.readdir(absPath);
	} catch {
		return null;
	}

	const children: TreeNode[] = [];
	for (const childName of names) {
		if (childName === "." || childName === "..") continue;
		if (stats.nodeCount > MAX_TREE_NODES) break;
		const childAbsPath = path.join(absPath, childName);
		const childRelPath = path.join(relPath, childName);
		const childNode = await buildFolderTree(childAbsPath, childRelPath, depth + 1, stats);
		if (childNode) {
			children.push(childNode);
		}
	}

	children.sort((a, b) => {
		if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
		return a.title.localeCompare(b.title, "zh");
	});

	return {
		key,
		title: name,
		type: "dir",
		children
	};
}

async function sendFile(request: FastifyRequest, reply: FastifyReply, absPath: string) {
	const st = await fs.promises.stat(absPath);
	const size = st.size;
	const mime = guessMime(absPath);
	const rangeHeader = request.headers.range;

	reply.header("Accept-Ranges", "bytes");
	reply.header("Content-Type", mime);
	reply.header("Last-Modified", st.mtime.toUTCString());
	reply.header("Cache-Control", "private, max-age=0, must-revalidate");

	if (rangeHeader) {
		const range = parseRange(rangeHeader, size);
		if (!range) {
			reply.header("Content-Range", `bytes */${size}`);
			return reply.code(416).send("Range Not Satisfiable");
		}
		const {start, end} = range;
		reply.code(206);
		reply.header("Content-Range", `bytes ${start}-${end}/${size}`);
		reply.header("Content-Length", end - start + 1);
		const stream = fs.createReadStream(absPath, {start, end});
		return reply.send(stream);
	}

	reply.header("Content-Length", size);
	if (request.method === "HEAD") {
		return reply.code(200).send();
	}
	return reply.send(fs.createReadStream(absPath));
}

function collectRelPath(params: {project: string; "*": string} | {project: string}): string {
	const star = "*" in params ? params["*"] : "";
	return typeof star === "string" ? star : "";
}

function normalizeRelPath(relPath: string): string {
	return (relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function coverUrlFor(md5: string, hasCover: boolean): string | undefined {
	return hasCover ? `/localFiles/meta/cover/${md5}` : undefined;
}

function publicRow(row: MediaItemRow) {
	return {
		contentMd5: row.contentMd5,
		lastPath: row.lastPath,
		position: row.position,
		duration: row.duration,
		hasCover: row.hasCover
	};
}

function withCoverUrl(row: MediaItemRow) {
	return {
		...publicRow(row),
		coverUrl: coverUrlFor(row.contentMd5, row.hasCover)
	};
}

function resolveProjectRef(projectRef: string) {
	const ref = (projectRef || "").trim();
	if (!ref) {
		throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	}
	const project = getLocalFilesProjectById(ref) || getLocalFilesProjectByRoute(ref);
	if (!project) {
		throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	}
	requireLocalFilesProjectEnabled(project);
	return project;
}

function assertProjectFile(projectRef: string, relPath: string) {
	const project = resolveProjectRef(projectRef);
	const located = resolveProjectLocation(project, relPath);
	if ("kind" in located) {
		throw Object.assign(new Error("路径不能为空"), {statusCode: 400});
	}
	if (!fs.existsSync(located.absPath)) {
		throw Object.assign(new Error("文件或目录不存在"), {statusCode: 404});
	}
	const st = fs.statSync(located.absPath);
	if (!st.isFile()) {
		throw Object.assign(new Error("不是文件"), {statusCode: 400});
	}
	return {project, located, st};
}

function normalizeCoverMd5Param(raw: string): string {
	const name = path.basename((raw || "").trim()).toLowerCase();
	return name.endsWith(".jpg") ? name.slice(0, -4) : name;
}

export async function localFilesRoutes(fastify: FastifyInstance) {
	let zipSweepTimer: ReturnType<typeof setInterval> | undefined;
	let inboxChunkSweepTimer: ReturnType<typeof setInterval> | undefined;
	fastify.addHook("onReady", async () => {
		zipSweepTimer = setInterval(() => sweepExpiredZipJobs(), 60_000);
		inboxChunkSweepTimer = setInterval(() => sweepExpiredInboxChunks(), 60_000);
	});
	fastify.addHook("onClose", async () => {
		if (zipSweepTimer) clearInterval(zipSweepTimer);
		if (inboxChunkSweepTimer) clearInterval(inboxChunkSweepTimer);
	});

	fastify.get("/inbox/status", async (request) => {
		try {
			const rec = getInboxRecord();
			const storagePath = rec.storagePath.trim() ? rec.storagePath : "";
			return Result.ok({
				enabled: rec.enabled,
				hasStorage: Boolean(storagePath),
				hasPassword: inboxHasPassword(),
				storagePath,
				isLocal: isLocalClientIp(request.ip)
			});
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.get("/inbox/settings", async () => {
		try {
			return Result.ok(getInboxSettings());
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/settings", async (request) => {
		try {
			requireLocalClient(request);
			const body = (request.body || {}) as {
				storagePath?: string;
				password?: string;
				clearPassword?: boolean;
			};
			return Result.ok(
				saveInboxSettings({
					storagePath: typeof body.storagePath === "string" ? body.storagePath : "",
					password: body.password,
					clearPassword: body.clearPassword
				})
			);
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/enable", async (request) => {
		try {
			requireLocalClient(request);
			return Result.ok(enableInbox());
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/disable", async (request) => {
		try {
			requireLocalClient(request);
			const status = disableInbox();
			purgeInboxChunkSessions();
			return Result.ok(status);
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.get("/inbox/list", async () => {
		try {
			return Result.ok(listInboxRoot());
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/login", async (request) => {
		try {
			requireInboxEnabled();
			if (!inboxHasPassword()) {
				throw Object.assign(new Error("当前不需要密码"), {statusCode: 400});
			}
			const body = (request.body || {}) as {password?: string};
			const password = typeof body.password === "string" ? body.password : "";
			if (!verifyInboxPassword(password)) {
				throw Object.assign(new Error("密码错误"), {statusCode: 400});
			}
			return Result.ok(issueInboxToken());
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/heartbeat", async (request) => {
		try {
			const header = inboxAuthHeader(request);
			requireInboxUploadAuth(header);
			return Result.ok(heartbeatInboxToken(inboxBearerToken(header)));
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/upload", async (request) => {
		try {
			requireInboxEnabled();
			requireInboxUploadAuth(inboxAuthHeader(request));
			const mp = await request.file();
			if (!mp) {
				return Result.error(400, "缺少文件");
			}
			const relativePath = inboxMultipartField(mp.fields, "relativePath");
			let dest: string;
			try {
				dest = resolveInboxWriteAbs(mp.filename, relativePath);
			} catch (err) {
				mp.file.resume();
				throw err;
			}
			try {
				await pipeline(mp.file, fs.createWriteStream(dest));
			} catch (err) {
				try {
					if (fs.existsSync(dest)) fs.unlinkSync(dest);
				} catch {
					// ignore cleanup
				}
				throw err;
			}
			return Result.ok({ok: true, name: path.basename(dest)});
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/upload-zip", async (request) => {
		try {
			requireInboxEnabled();
			requireInboxUploadAuth(inboxAuthHeader(request));
			const mp = await request.file();
			if (!mp) {
				return Result.error(400, "缺少文件");
			}
			const chunks: Buffer[] = [];
			for await (const c of mp.file) chunks.push(c);
			const {names} = await extractInboxZipBuffer(new Uint8Array(Buffer.concat(chunks)));
			return Result.ok({ok: true, names});
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/upload-init", async (request) => {
		try {
			requireInboxEnabled();
			requireInboxUploadAuth(inboxAuthHeader(request));
			const body = (request.body || {}) as {relativePath?: string; size?: number; chunkSize?: number};
			return Result.ok(
				initInboxChunkFile({
					relativePath: String(body.relativePath || ""),
					size: Number(body.size),
					chunkSize: Number(body.chunkSize)
				})
			);
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/upload-chunk", async (request) => {
		try {
			requireInboxEnabled();
			requireInboxUploadAuth(inboxAuthHeader(request));
			const mp = await request.file();
			if (!mp) return Result.error(400, "缺少文件");
			const fileId = inboxMultipartField(mp.fields, "fileId") || "";
			const index = Number(inboxMultipartField(mp.fields, "index"));
			const chunks: Buffer[] = [];
			for await (const c of mp.file) chunks.push(c);
			writeInboxChunk(fileId, index, Buffer.concat(chunks));
			return Result.ok({ok: true});
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/upload-complete", async (request) => {
		try {
			requireInboxEnabled();
			requireInboxUploadAuth(inboxAuthHeader(request));
			const body = (request.body || {}) as {fileId?: string};
			return Result.ok(completeInboxChunkFile(String(body.fileId || "")));
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.get<{Params: {name: string}}>("/inbox/download/:name", async (request, reply) => {
		try {
			const abs = resolveInboxRootChild(request.params.name, "file");
			reply.header(
				"Content-Disposition",
				`attachment; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}`
			);
			return reply.send(fs.createReadStream(abs));
		} catch (err) {
			const e = err as Error & {statusCode?: number};
			return reply.code(e.statusCode || 500).send(Result.error(e.statusCode || 500, e.message || "failed"));
		}
	});

	fastify.post("/inbox/zip", async (request) => {
		try {
			const body = (request.body || {}) as {name?: string};
			const name = typeof body.name === "string" ? body.name : "";
			const absDir = resolveInboxRootChild(name, "dir");
			return Result.ok(
				createOrReuseZipJob({
					projectRoute: "__inbox__",
					relPath: name,
					absDir
				})
			);
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/reveal", async (request) => {
		try {
			if (!isLocalClientIp(request.ip)) {
				throw Object.assign(new Error("仅本机可打开"), {statusCode: 403});
			}
			const body = (request.body || {}) as {name?: string};
			const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
			const abs = revealInboxAbs(name);
			openInboxPath(abs);
			return Result.ok({ok: true});
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/inbox/delete", async (request) => {
		try {
			if (!isLocalClientIp(request.ip)) {
				throw Object.assign(new Error("仅本机可删除"), {statusCode: 403});
			}
			const body = (request.body || {}) as {name?: string};
			const name = typeof body.name === "string" ? body.name.trim() : "";
			if (!name) {
				throw Object.assign(new Error("路径不合法"), {statusCode: 400});
			}
			deleteInboxRootChild(name);
			return Result.ok({ok: true});
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.get("/projects", async () => {
		try {
			return Result.ok(listLocalFilesProjects());
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/projects", async (request) => {
		try {
			const body = request.body as LocalFilesProjectInput;
			return Result.ok(createLocalFilesProject(body));
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post<{Params: {id: string}}>("/projects/:id/update", async (request) => {
		try {
			const body = request.body as LocalFilesProjectInput;
			return Result.ok(updateLocalFilesProject(request.params.id, body));
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post<{Params: {id: string}}>("/projects/:id/delete", async (request) => {
		try {
			deleteLocalFilesProject(request.params.id);
			return Result.ok({ok: true});
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post<{Params: {id: string}}>("/projects/:id/enabled", async (request) => {
		try {
			const body = request.body as {enabled?: boolean} | undefined;
			return Result.ok(setLocalFilesProjectEnabled(request.params.id, body?.enabled as boolean));
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.get("/fs/browse", async (request) => {
		try {
			const q = request.query as {path?: string};
			return Result.ok(browseHostDirectory(q.path));
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.get("/fs/lan", async () => {
		try {
			return Result.ok({addresses: listLanIpv4Addresses()});
		} catch (err) {
			return wrapError(err);
		}
	});

	// /meta/* must be registered before /:project catch-alls
	fastify.post("/meta/resolve", async (request) => {
		try {
			const body = request.body as {projectId?: string; path?: string};
			if (!body?.projectId || typeof body.path !== "string") {
				return Result.error(400, "缺少 projectId 或 path");
			}
			const {project, located, st} = assertProjectFile(body.projectId, body.path);
			const lastPath = normalizeRelPath(body.path);
			const row = await resolveMediaItem({
				projectId: project.id,
				lastPath,
				absPath: located.absPath,
				size: st.size,
				mtimeMs: Math.trunc(st.mtimeMs)
			});
			if (needsRemux(lastPath)) {
				// fMP4 pipes may report Infinity or only the buffered duration in the browser.
				const info = await probePlaybackInfo(located.absPath);
				return Result.ok({...withCoverUrl(row), duration: info.duration ?? row.duration});
			}
			return Result.ok(withCoverUrl(row));
		} catch (err) {
			return wrapError(err);
		}
	});

	async function assertMediaIdentity(body: {
		projectId: string;
		contentMd5: string;
		path: string;
	}) {
		const {project, located, st} = assertProjectFile(body.projectId, body.path);
		const lastPath = normalizeRelPath(body.path);
		const size = st.size;
		const mtimeMs = Math.trunc(st.mtimeMs);
		const md5 = body.contentMd5.toLowerCase();
		const cached = lookupMediaItemByPathCache({
			projectId: project.id,
			lastPath,
			size,
			mtimeMs
		});
		if (cached) {
			if (cached.contentMd5 !== md5) {
				throw Object.assign(new Error("contentMd5 与文件不匹配，请重新 resolve"), {statusCode: 409});
			}
		} else {
			const resolved = await resolveMediaItem({
				projectId: project.id,
				lastPath,
				absPath: located.absPath,
				size,
				mtimeMs
			});
			if (resolved.contentMd5 !== md5) {
				throw Object.assign(new Error("contentMd5 与文件不匹配，请重新 resolve"), {statusCode: 409});
			}
		}
		return {project, located, lastPath, md5};
	}

	fastify.post("/meta/progress", async (request) => {
		try {
			const body = request.body as {
				projectId?: string;
				contentMd5?: string;
				path?: string;
				position?: number;
				duration?: number | null;
			};
			if (!body?.projectId || !body.contentMd5 || typeof body.path !== "string") {
				return Result.error(400, "缺少 projectId、contentMd5 或 path");
			}
			if (typeof body.position !== "number" || !Number.isFinite(body.position) || body.position < 0) {
				return Result.error(400, "position 无效");
			}
			const {project, lastPath, md5} = await assertMediaIdentity({
				projectId: body.projectId,
				contentMd5: body.contentMd5,
				path: body.path
			});
			const row = updateProgress({
				projectId: project.id,
				contentMd5: md5,
				lastPath,
				position: body.position,
				duration: body.duration
			});
			return Result.ok(withCoverUrl(row));
		} catch (err) {
			return wrapError(err);
		}
	});

	/** 关闭播放：保存进度；若封面进度不一致则用 ffmpeg 重抽 */
	fastify.post("/meta/end", async (request) => {
		try {
			const body = request.body as {
				projectId?: string;
				contentMd5?: string;
				path?: string;
				position?: number;
				duration?: number | null;
			};
			if (!body?.projectId || !body.contentMd5 || typeof body.path !== "string") {
				return Result.error(400, "缺少 projectId、contentMd5 或 path");
			}
			if (typeof body.position !== "number" || !Number.isFinite(body.position) || body.position < 0) {
				return Result.error(400, "position 无效");
			}

			const {project, located, lastPath, md5} = await assertMediaIdentity({
				projectId: body.projectId,
				contentMd5: body.contentMd5,
				path: body.path
			});

			const prev = getMediaItem(project.id, md5);
			const needCover = shouldRefreshCover(prev, body.position);

			const row = updateProgress({
				projectId: project.id,
				contentMd5: md5,
				lastPath,
				position: body.position,
				duration: body.duration
			});

			let coverUpdated = false;
			if (needCover) {
				const coverPath = getCoverAbsPath(md5);
				const seekAt = body.position > 0.2 ? body.position : Math.min(1, (body.duration || 0) * 0.05 || 1);
				await extractVideoFrame({
					videoAbsPath: located.absPath,
					positionSec: seekAt,
					outputJpgPath: coverPath
				});
				markHasCover(project.id, md5, body.position);
				coverUpdated = true;
			}

			const latest = getMediaItem(project.id, md5) || row;
			return Result.ok({
				...withCoverUrl(latest),
				coverUpdated
			});
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.post("/meta/cover", async (request) => {
		try {
			let projectId = "";
			let contentMd5 = "";
			let fileBuffer: Buffer | undefined;
			let mimetype = "";

			for await (const part of request.parts()) {
				if (part.type === "file") {
					if (part.fieldname === "file" || part.fieldname === "cover") {
						mimetype = part.mimetype || "";
						fileBuffer = await part.toBuffer();
					} else {
						await part.toBuffer();
					}
					continue;
				}
				const value = String(part.value ?? "").trim();
				if (part.fieldname === "projectId") projectId = value;
				else if (part.fieldname === "contentMd5") contentMd5 = value;
			}

			contentMd5 = contentMd5.toLowerCase();
			if (!projectId || !contentMd5) {
				return Result.error(400, "缺少 projectId 或 contentMd5");
			}
			if (!/^[a-f0-9]{32}$/.test(contentMd5)) {
				return Result.error(400, "contentMd5 无效");
			}
			if (!fileBuffer || fileBuffer.length === 0) {
				return Result.error(400, "缺少封面文件");
			}
			if (mimetype !== "image/jpeg") {
				return Result.error(400, "封面仅支持 image/jpeg");
			}
			if (fileBuffer.length > COVER_MAX_BYTES) {
				return Result.error(400, "封面过大（最大 2MB）");
			}

			const project = resolveProjectRef(projectId);
			const coverPath = getCoverAbsPath(contentMd5);
			fs.mkdirSync(path.dirname(coverPath), {recursive: true});
			fs.writeFileSync(coverPath, fileBuffer);
			markHasCover(project.id, contentMd5);
			return Result.ok({
				ok: true,
				contentMd5,
				coverUrl: coverUrlFor(contentMd5, true)
			});
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.get<{Params: {contentMd5: string}}>("/meta/cover/:contentMd5", async (request, reply) => {
		try {
			const contentMd5 = normalizeCoverMd5Param(request.params.contentMd5);
			if (!contentMd5 || !/^[a-fA-F0-9]{32}$/.test(contentMd5)) {
				return reply.code(404).send(Result.error(404, "封面不存在"));
			}
			const coverPath = getCoverAbsPath(contentMd5.toLowerCase());
			if (!fs.existsSync(coverPath)) {
				return reply.code(404).send(Result.error(404, "封面不存在"));
			}
			// 封面按内容哈希共用，至少需要一个启用的分享项目仍引用该内容。
			const shared = listLocalFilesProjects().some(
				(project) => project.enabled && getMediaItem(project.id, contentMd5.toLowerCase())
			);
			if (!shared) {
				return reply.code(403).send(Result.error(403, "该内容的分享项目未启用或已删除"));
			}
			reply.type("image/jpeg");
			reply.header("Cache-Control", "no-store");
			return reply.send(fs.createReadStream(coverPath));
		} catch (err) {
			const e = err as Error & {statusCode?: number};
			return reply.code(e.statusCode || 500).send(Result.error(e.statusCode || 500, e.message || "failed"));
		}
	});

	fastify.post("/meta/batch", async (request) => {
		try {
			const body = request.body as {projectId?: string; paths?: string[]};
			if (!body?.projectId || !Array.isArray(body.paths)) {
				return Result.error(400, "缺少 projectId 或 paths");
			}
			const project = resolveProjectRef(body.projectId);
			const paths = body.paths
				.filter((p): p is string => typeof p === "string")
				.map(normalizeRelPath)
				.filter(Boolean);
			const rows = batchByPaths(project.id, paths);
			return Result.ok(rows.map(withCoverUrl));
		} catch (err) {
			return wrapError(err);
		}
	});

	/**
	 * 为尚无封面的视频用 ffmpeg 在约 1s 处抽帧（列表预热，不要求先播放）。
	 * 单次最多处理 8 条，前端可分批调用。
	 */
	fastify.post("/meta/ensure-covers", async (request) => {
		try {
			const body = request.body as {projectId?: string; paths?: string[]};
			if (!body?.projectId || !Array.isArray(body.paths)) {
				return Result.error(400, "缺少 projectId 或 paths");
			}
			const project = resolveProjectRef(body.projectId);
			const paths = body.paths
				.filter((p): p is string => typeof p === "string")
				.map(normalizeRelPath)
				.filter(Boolean)
				.filter((p) => isVideo(p))
				.slice(0, 8);

			const out: ReturnType<typeof withCoverUrl>[] = [];
			for (const rel of paths) {
				try {
					const {located, st} = assertProjectFile(project.id, rel);
					const row = await resolveMediaItem({
						projectId: project.id,
						lastPath: rel,
						absPath: located.absPath,
						size: st.size,
						mtimeMs: Math.trunc(st.mtimeMs)
					});
					const coverPath = getCoverAbsPath(row.contentMd5);
					if (row.hasCover && fs.existsSync(coverPath)) {
						out.push(withCoverUrl(row));
						continue;
					}
					const seekAt = 1;
					await extractVideoFrame({
						videoAbsPath: located.absPath,
						positionSec: seekAt,
						outputJpgPath: coverPath
					});
					markHasCover(project.id, row.contentMd5, seekAt);
					const latest = getMediaItem(project.id, row.contentMd5) || row;
					out.push(withCoverUrl({...latest, hasCover: true}));
				} catch {
					// 单条失败跳过，继续其余
				}
			}
			return Result.ok(out);
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.get("/meta/recent", async (request) => {
		try {
			const q = request.query as {projectId?: string; limit?: string};
			if (!q.projectId) {
				return Result.error(400, "缺少 projectId");
			}
			const project = resolveProjectRef(q.projectId);
			const limit = Math.min(Number(q.limit) || 20, 100);
			const rows = listRecent(project.id, limit);
			return Result.ok(rows.map(withCoverUrl));
		} catch (err) {
			return wrapError(err);
		}
	});

	/**
	 * FLV 等：ffmpeg 管道 remux 为 fMP4 边转边播（不落盘）。
	 * 查询参数 t=秒 用于续播/拖动后重开流。
	 */
	const serveRemux = async (
		request: FastifyRequest<{
			Params: {project: string; "*": string} | {project: string};
			Querystring: {t?: string; transcode?: string};
		}>,
		reply: FastifyReply
	) => {
		try {
			const projectRoute = request.params.project;
			const project = getLocalFilesProjectByRoute(projectRoute);
			if (!project) {
				return reply.code(404).send(Result.error(404, "项目不存在或未配置"));
			}
			const relPath = normalizeRelPath(collectRelPath(request.params as {project: string; "*": string}));
			if (!relPath) {
				return reply.code(400).send(Result.error(400, "缺少文件路径"));
			}
			if (!needsRemux(relPath)) {
				return reply.code(400).send(Result.error(400, "该格式无需 remux，请直接访问文件"));
			}
			const located = resolveProjectLocation(project, relPath);
			if ("kind" in located) {
				return reply.code(400).send(Result.error(400, "路径不能为空"));
			}
			if (!fs.existsSync(located.absPath) || !fs.statSync(located.absPath).isFile()) {
				return reply.code(404).send(Result.error(404, "文件不存在"));
			}

			const tRaw = Number(request.query?.t);
			const startSec = Number.isFinite(tRaw) && tRaw > 0 ? tRaw : 0;

			if (request.method === "HEAD") {
				reply.header("Content-Type", "video/mp4");
				reply.header("Cache-Control", "no-store");
				return reply.code(200).send();
			}

			const controller = new AbortController();
			reply.raw.once("close", () => controller.abort());
			const child = await spawnRemuxToFmp4(located.absPath, startSec, request.query?.transcode === "1", controller.signal);
			const kill = () => {
				try {
					if (!child.killed) child.kill("SIGKILL");
				} catch {
					// ignore
				}
			};

			request.raw.on("aborted", kill);
			reply.raw.on("close", kill);

			let stderr = "";
			child.stderr.on("data", chunk => {
				stderr = (stderr + chunk.toString()).slice(-2000);
			});

			// Don't commit a successful response before FFmpeg has produced any media.
			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(() => { kill(); reject(new Error("FFmpeg 准备播放超时")); }, 30000);
				child.stdout.once("readable", () => {
					if (child.stdout.readableLength > 0) { clearTimeout(timeout); resolve(); }
				});
				child.on("error", err => { clearTimeout(timeout); reject(err); });
				child.on("close", code => {
					clearTimeout(timeout);
					if (code !== 0) {
						const err = new Error(`FFmpeg 转换失败：${stderr.slice(-600) || code}`);
						if (!controller.signal.aborted) request.log.error(err);
						reject(err);
						if (reply.sent) child.stdout.destroy(err);
					} else if (!child.stdout.readableLength && !reply.sent) {
						reject(new Error("FFmpeg 未输出视频数据"));
					}
				});
			});

			reply.header("Content-Type", "video/mp4");
			reply.header("Cache-Control", "no-store");
			reply.header("Connection", "keep-alive");
			// 管道流不支持 Range
			return reply.send(child.stdout);
		} catch (err) {
			const e = err as Error & {statusCode?: number};
			return reply.code(e.statusCode || 500).send(Result.error(e.statusCode || 500, e.message || "failed"));
		}
	};

	fastify.get<{Params: {project: string; "*": string}; Querystring: {t?: string; transcode?: string}}>(
		"/remux/:project/*",
		serveRemux
	);

	// /zip-jobs/* and /download/* must be registered before /:project catch-alls
	fastify.post("/zip-jobs", async (request) => {
		try {
			const body = request.body as {project?: string; path?: string; items?: string[]};
			const projectRoute = String(body.project || "");
			const relPath = normalizeRelPath(String(body.path || ""));
			const items = body.items;

			// Validate items parameter
			if (items !== undefined) {
				if (!Array.isArray(items)) {
					return Result.error(400, "items 参数必须是数组");
				}
				if (items.length === 0) {
					return Result.error(400, "请至少选择一个文件或目录");
				}
			}

			const project = getLocalFilesProjectByRoute(projectRoute);
			if (!project) return Result.error(404, "项目不存在或未配置");
			const located = resolveProjectLocation(project, relPath);
			if ("kind" in located) return Result.error(400, "不能打包项目根，请选择具体文件夹");
			if (!fs.existsSync(located.absPath) || !fs.statSync(located.absPath).isDirectory()) {
				return Result.error(400, "路径不是目录");
			}
			return Result.ok(
				createOrReuseZipJob({
					projectRoute,
					projectId: project.id,
					relPath,
					absDir: located.absPath,
					items
				})
			);
		} catch (err) {
			return wrapError(err);
		}
	});

	const getTreeChildren = async (
		request: FastifyRequest<{Params: {project: string; "*": string}}>,
		reply: FastifyReply
	) => {
		try {
			const projectRoute = request.params.project;
			const project = getLocalFilesProjectByRoute(projectRoute);
			if (!project) return reply.code(404).send(Result.error(404, "项目不存在或未配置"));
			if (!project.folders.length) {
				return reply.code(403).send(Result.error(403, "项目未配置任何访问文件夹"));
			}

			const relPath = collectRelPath(request.params);
			if (!relPath) {
				return reply.code(400).send(Result.error(400, "路径不能为空"));
			}

			const located = resolveProjectLocation(project, relPath);
			if ("kind" in located) {
				return reply.code(400).send(Result.error(400, "路径不能为空"));
			}

			if (!fs.existsSync(located.absPath)) {
				return reply.code(404).send(Result.error(404, "目录不存在"));
			}

			const st = await fs.promises.stat(located.absPath);
			if (!st.isDirectory()) {
				return reply.code(400).send(Result.error(400, "不是目录"));
			}

			const stats = {nodeCount: 0};
			const tree = await buildFolderTreeSingleLevel(located.absPath, relPath, stats);

			if (!tree) {
				return reply.code(500).send(Result.error(500, "无法读取目录结构"));
			}

			return Result.ok({children: tree.children ?? [], totalNodes: stats.nodeCount});
		} catch (err) {
			const e = err as Error & {statusCode?: number};
			const code = e.statusCode || 500;
			return reply.code(code).send(Result.error(code, e.message || "failed"));
		}
	};

	fastify.get<{Params: {project: string; "*": string}}>("/tree-children/:project/*", getTreeChildren);

	fastify.get<{Params: {jobId: string}}>("/zip-jobs/:jobId", async (request) => {
		try {
			const projectId = getZipJobProjectId(request.params.jobId);
			if (projectId) resolveProjectRef(projectId);
			const job = getZipJob(request.params.jobId);
			if (!job) return Result.error(404, "Zip job not found");
			return Result.ok(job);
		} catch (err) {
			return wrapError(err);
		}
	});

	fastify.get<{Params: {jobId: string}}>("/zip-jobs/:jobId/file", async (request, reply) => {
		try {
			const jobId = request.params.jobId;
			const projectId = getZipJobProjectId(jobId);
			if (projectId) resolveProjectRef(projectId);
			const {absZipPath, filename} = getZipJobFilePath(jobId);
			markZipJobDownloading(jobId);
			const st = await fs.promises.stat(absZipPath);
			reply.header("Content-Type", "application/zip");
			reply.header(
				"Content-Disposition",
				`attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
			);
			reply.header("Content-Length", st.size);
			reply.header("Cache-Control", "no-store");

			const finalize = () => finalizeZipJobDownload(jobId);
			reply.raw.once("close", finalize);
			reply.raw.once("finish", finalize);

			return reply.send(fs.createReadStream(absZipPath));
		} catch (err) {
			const e = err as Error & {statusCode?: number};
			return reply.code(e.statusCode || 500).send(Result.error(e.statusCode || 500, e.message || "failed"));
		}
	});

	const serveDownload = async (
		request: FastifyRequest<{Params: {project: string; "*": string} | {project: string}}>,
		reply: FastifyReply
	) => {
		try {
			const projectRoute = request.params.project;
			const project = getLocalFilesProjectByRoute(projectRoute);
			if (!project) {
				return reply.code(404).send(Result.error(404, "项目不存在或未配置"));
			}
			const relPath = normalizeRelPath(collectRelPath(request.params as {project: string; "*": string}));
			if (!relPath) {
				return reply.code(400).send(Result.error(400, "缺少文件路径"));
			}
			const located = resolveProjectLocation(project, relPath);
			if ("kind" in located) {
				return reply.code(400).send(Result.error(400, "路径不能为空"));
			}
			if (!fs.existsSync(located.absPath)) {
				return reply.code(404).send(Result.error(404, "文件不存在"));
			}
			const st = await fs.promises.stat(located.absPath);
			if (!st.isFile()) {
				return reply.code(400).send(Result.error(400, "不是文件"));
			}
			reply.header(
				"Content-Disposition",
				`attachment; filename*=UTF-8''${encodeURIComponent(path.basename(located.absPath))}`
			);
			return await sendFile(request, reply, located.absPath);
		} catch (err) {
			const e = err as Error & {statusCode?: number};
			return reply.code(e.statusCode || 500).send(Result.error(e.statusCode || 500, e.message || "failed"));
		}
	};

	fastify.get<{Params: {project: string; "*": string}}>("/download/:project/*", serveDownload);

	const getTreeStructure = async (
		request: FastifyRequest<{Params: {project: string; "*": string}; Querystring: {deep?: string}}>,
		reply: FastifyReply
	) => {
		try {
			const projectRoute = request.params.project;
			const project = getLocalFilesProjectByRoute(projectRoute);
			if (!project) {
				return reply.code(404).send(Result.error(404, "项目不存在或未配置"));
			}
			if (!project.folders.length) {
				return reply.code(403).send(Result.error(403, "项目未配置任何访问文件夹"));
			}

			const relPath = collectRelPath(request.params);
			if (!relPath) {
				return reply.code(400).send(Result.error(400, "路径不能为空"));
			}

			const located = resolveProjectLocation(project, relPath);
			if ("kind" in located) {
				return reply.code(400).send(Result.error(400, "路径不能为空"));
			}

			if (!fs.existsSync(located.absPath)) {
				return reply.code(404).send(Result.error(404, "目录不存在"));
			}

			const st = await fs.promises.stat(located.absPath);
			if (!st.isDirectory()) {
				return reply.code(400).send(Result.error(400, "不是目录"));
			}

			// Lazy mode by default (deep=1) for fast initial load;
			// pass ?deep=full for legacy recursive tree.
			const isDeep = request.query.deep === "full";
			const stats = {nodeCount: 0};
			const tree = isDeep
				? await buildFolderTree(located.absPath, relPath, 0, stats)
				: await buildFolderTreeSingleLevel(located.absPath, relPath, stats);

			if (!tree) {
				return reply.code(500).send(Result.error(500, "无法读取目录结构"));
			}

			return Result.ok({tree, totalNodes: stats.nodeCount, lazy: !isDeep});
		} catch (err) {
			const e = err as Error & {statusCode?: number};
			const code = e.statusCode || 500;
			return reply.code(code).send(Result.error(code, e.message || "failed"));
		}
	};

	fastify.get<{Params: {project: string; "*": string}; Querystring: {deep?: string}}>(
		"/tree/:project/*",
		getTreeStructure
	);

	const serveProjectPath = async (
		request: FastifyRequest<{Params: {project: string; "*": string} | {project: string}}>,
		reply: FastifyReply
	) => {
		const preferJson = (request.headers.accept || "").includes("application/json");
		const fail = (code: number, message: string) => {
			if (preferJson) return Result.error(code, message);
			return reply.code(code).send(Result.error(code, message));
		};

		try {
			const projectRoute = request.params.project;
			if (
				!projectRoute ||
				projectRoute === "projects" ||
				projectRoute === "fs" ||
				projectRoute === "meta" ||
				projectRoute === "remux" ||
				projectRoute === "zip-jobs" ||
				projectRoute === "download" ||
				projectRoute === "inbox"
			) {
				return fail(404, "Not Found");
			}

			const project = getLocalFilesProjectByRoute(projectRoute);
			if (!project) {
				return fail(404, "项目不存在或未配置");
			}
			if (!project.folders.length) {
				return fail(403, "项目未配置任何访问文件夹");
			}

			const relPath = collectRelPath(request.params as {project: string; "*": string});
			const located = resolveProjectLocation(project, relPath);

			if ("kind" in located) {
				return Result.ok(listProjectFolders(project.route, project.folders));
			}

			const {absPath} = located;
			const logicalPath = relPath.replace(/\\/g, "/");

			if (!fs.existsSync(absPath)) {
				return fail(404, "文件或目录不存在");
			}

			const st = await fs.promises.stat(absPath);

			if (st.isDirectory()) {
				return Result.ok(await listDirectory(absPath, project.route, logicalPath));
			}

			if (preferJson) {
				return Result.ok({
					project: project.route,
					path: logicalPath,
					type: "file" as const,
					name: path.basename(absPath),
					size: st.size,
					mtime: st.mtime.toISOString(),
					isVideo: isVideo(absPath),
					isImage: isImage(absPath)
				});
			}

			return await sendFile(request, reply, absPath);
		} catch (err) {
			const e = err as Error & {statusCode?: number};
			const code = e.statusCode || 500;
			return fail(code, e.message || "failed");
		}
	};

	// Fastify 会为 GET 自动挂载 HEAD，勿再单独注册 head
	fastify.get<{Params: {project: string}}>("/:project", serveProjectPath);
	fastify.get<{Params: {project: string; "*": string}}>("/:project/*", serveProjectPath);
}
