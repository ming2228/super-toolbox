import fs from "fs";
import path from "path";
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
	updateLocalFilesProject
} from "../utils/localFilesStore.js";
import {
	batchByPaths,
	getCoverAbsPath,
	listRecent,
	lookupMediaItemByPathCache,
	markHasCover,
	resolveMediaItem,
	updateProgress,
	type MediaItemRow
} from "../utils/mediaMetaStore.js";

const COVER_MAX_BYTES = 2 * 1024 * 1024;

const VIDEO_EXT = new Set([
	".mp4",
	".webm",
	".mkv",
	".avi",
	".mov",
	".m4v",
	".ts",
	".flv",
	".wmv",
	".mpg",
	".mpeg"
]);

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

function isVideo(filePath: string): boolean {
	return VIDEO_EXT.has(path.extname(filePath).toLowerCase());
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

function wrapError(err: unknown) {
	const e = err as Error & {statusCode?: number};
	return Result.error(e.statusCode || 500, e.message || "failed");
}

interface DirEntry {
	name: string;
	/** 显示名（项目根下列文件夹时用） */
	displayName?: string;
	type: "dir" | "file";
	size: number;
	mtime: string;
	isVideo: boolean;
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
			isVideo: st.isFile() && isVideo(name)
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
			isVideo: false
		};
	});
	entries.sort((a, b) => a.name.localeCompare(b.name, "zh"));
	return {
		project: projectRoute,
		path: "",
		entries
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
			return Result.ok(withCoverUrl(row));
		} catch (err) {
			return wrapError(err);
		}
	});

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
					return Result.error(409, "contentMd5 与文件不匹配，请重新 resolve");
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
					return Result.error(409, "contentMd5 与文件不匹配，请重新 resolve");
				}
			}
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
			reply.type("image/jpeg");
			reply.header("Cache-Control", "private, max-age=86400");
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
			if (!projectRoute || projectRoute === "projects" || projectRoute === "fs" || projectRoute === "meta") {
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
					isVideo: isVideo(absPath)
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
