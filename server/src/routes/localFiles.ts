import fs from "fs";
import path from "path";
import type {FastifyInstance, FastifyReply, FastifyRequest} from "fastify";
import {Result} from "../entity/Result.js";
import type {LocalFilesProjectInput} from "../types/config.js";
import {
	browseHostDirectory,
	createLocalFilesProject,
	deleteLocalFilesProject,
	getLocalFilesProjectByRoute,
	listLocalFilesProjects,
	resolveProjectLocation,
	updateLocalFilesProject
} from "../utils/localFilesStore.js";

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
			if (!projectRoute || projectRoute === "projects" || projectRoute === "fs") {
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
