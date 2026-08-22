import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/localFiles");

export interface LocalFilesFolder {
	id: string;
	name: string;
	alias: string;
	rootPath: string;
}

export interface LocalFilesFolderInput {
	id?: string;
	name: string;
	alias: string;
	rootPath: string;
}

export interface LocalFilesProject {
	id: string;
	name: string;
	route: string;
	folders: LocalFilesFolder[];
	createdAt: string;
	updatedAt: string;
}

export interface LocalFilesProjectInput {
	name: string;
	route: string;
	folders: LocalFilesFolderInput[];
}

export interface LocalFilesDirEntry {
	name: string;
	displayName?: string;
	type: "dir" | "file";
	size: number;
	mtime: string;
	isVideo: boolean;
	isImage: boolean;
}

export type ZipJobPublic = {
	jobId: string;
	status: "pending" | "running" | "ready" | "error";
	progress: {filesDone: number; bytesWritten: number};
	error?: string;
	filename?: string;
};


export interface LocalFilesListing {
	project: string;
	path: string;
	entries: LocalFilesDirEntry[];
}

export interface HostFsBrowseResult {
	path: string;
	parent: string | null;
	entries: {name: string; path: string}[];
}

export interface MediaMeta {
	contentMd5: string;
	lastPath: string;
	position: number;
	duration: number | null;
	hasCover: boolean;
	coverUrl?: string;
}

export function listProjects() {
	return defaultInstance.get<LocalFilesProject[]>(BASE + "/projects");
}

export function createProject(input: LocalFilesProjectInput) {
	return defaultInstance.post<LocalFilesProject>(BASE + "/projects", input);
}

export function updateProject(id: string, input: LocalFilesProjectInput) {
	return defaultInstance.post<LocalFilesProject>(BASE + `/projects/${id}/update`, input);
}

export function deleteProject(id: string) {
	return defaultInstance.post<{ok: boolean}>(BASE + `/projects/${id}/delete`, {});
}

export function browseHostFs(dirPath?: string) {
	const q = dirPath ? `?path=${encodeURIComponent(dirPath)}` : "";
	return defaultInstance.get<HostFsBrowseResult>(BASE + "/fs/browse" + q);
}

export function getLanAddresses() {
	return defaultInstance.get<{addresses: string[]}>(BASE + "/fs/lan");
}

export function resolveMediaMeta(projectId: string, path: string) {
	return defaultInstance.post<MediaMeta>(BASE + "/meta/resolve", {projectId, path});
}

export function saveMediaProgress(body: {
	projectId: string;
	contentMd5: string;
	path: string;
	position: number;
	duration?: number | null;
}) {
	return defaultInstance.post<MediaMeta>(BASE + "/meta/progress", body);
}

/** 关闭播放：保存进度；后端按需 ffmpeg 更新封面 */
export function endMediaSession(body: {
	projectId: string;
	contentMd5: string;
	path: string;
	position: number;
	duration?: number | null;
}) {
	return defaultInstance.post<MediaMeta & {coverUpdated?: boolean}>(BASE + "/meta/end", body);
}

export function batchMediaMeta(projectId: string, paths: string[]) {
	return defaultInstance.post<MediaMeta[]>(BASE + "/meta/batch", {projectId, paths});
}

/** 为无封面视频预生成封面（后端 ffmpeg，单次最多约 8 条） */
export function ensureMediaCovers(projectId: string, paths: string[]) {
	return defaultInstance.post<MediaMeta[]>(BASE + "/meta/ensure-covers", {projectId, paths});
}

export function listRecentMedia(projectId: string, limit = 20) {
	return defaultInstance.get<MediaMeta[]>(
		BASE + `/meta/recent?projectId=${encodeURIComponent(projectId)}&limit=${limit}`
	);
}

export function mediaCoverUrl(contentMd5: string): string {
	return apiUrl(`/localFiles/meta/cover/${encodeURIComponent(contentMd5)}`);
}

/** 列出项目目录；空 path 为项目根（文件夹列表） */
export function listDir(projectRoute: string, relPath = "") {
	const suffix = relPath
		? `/${relPath
				.split("/")
				.filter(Boolean)
				.map(encodeURIComponent)
				.join("/")}`
		: "";
	return defaultInstance.get<LocalFilesListing>(`${BASE}/${encodeURIComponent(projectRoute)}${suffix}`);
}

/** 浏览器直接访问的文件 URL（视频 Range 播放） */
export function fileUrl(projectRoute: string, relPath: string): string {
	const parts = relPath
		.split("/")
		.filter(Boolean)
		.map(encodeURIComponent)
		.join("/");
	return `${BASE}/${encodeURIComponent(projectRoute)}/${parts}`;
}

/** FLV 等需 ffmpeg 管道 remux 才能在浏览器播放 */
export function needsRemuxPlayback(relPath: string): boolean {
	return /\.flv$/i.test(relPath);
}

/**
 * 播放地址：普通视频直链；FLV 走 /remux 边转边播。
 * startSec>0 时作为续播/拖动起点（后端 -ss）。
 */
export function playbackUrl(projectRoute: string, relPath: string, startSec = 0): string {
	const parts = relPath
		.split("/")
		.filter(Boolean)
		.map(encodeURIComponent)
		.join("/");
	if (!needsRemuxPlayback(relPath)) {
		return `${BASE}/${encodeURIComponent(projectRoute)}/${parts}`;
	}
	const q = startSec > 0.25 ? `?t=${encodeURIComponent(String(startSec))}` : "";
	return `${BASE}/remux/${encodeURIComponent(projectRoute)}/${parts}${q}`;
}

export function downloadUrl(projectRoute: string, relPath: string): string {
	const parts = relPath
		.split("/")
		.filter(Boolean)
		.map(encodeURIComponent)
		.join("/");
	return `${BASE}/download/${encodeURIComponent(projectRoute)}/${parts}`;
}

export function getDirectoryTree(project: string, path: string) {
	const parts = path
		.split("/")
		.filter(Boolean)
		.map(encodeURIComponent)
		.join("/");
	return defaultInstance.get<{tree: AppClient.TreeNode; totalNodes: number; lazy: boolean}>(
		`${BASE}/tree/${encodeURIComponent(project)}/${parts}`
	);
}

/** Lazy-load direct children of a directory (used for the tree select modal) */
export function getDirectoryTreeChildren(project: string, path: string) {
	const parts = path
		.split("/")
		.filter(Boolean)
		.map(encodeURIComponent)
		.join("/");
	return defaultInstance.get<{children: AppClient.TreeNode[]; totalNodes: number}>(
		`${BASE}/tree-children/${encodeURIComponent(project)}/${parts}`
	);
}

/** Selected item descriptor: a file path or a directory path (relative to the modal's root) */
export interface SelectedItem {
	type: "file" | "dir";
	path: string;
}

export function createZipJob(project: string, path: string, items?: SelectedItem[]) {
	const payload = {
		project,
		path,
		items: items?.map((i) => i.path)
	};
	return defaultInstance.post<ZipJobPublic>(BASE + "/zip-jobs", payload);
}

export function getZipJob(jobId: string) {
	return defaultInstance.get<ZipJobPublic>(BASE + `/zip-jobs/${encodeURIComponent(jobId)}`);
}

export function zipJobFileUrl(jobId: string): string {
	return `${BASE}/zip-jobs/${encodeURIComponent(jobId)}/file`;
}

/** 分享页前端路由 */
export function sharePagePath(projectRoute: string, relPath = ""): string {
	const parts = relPath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
	return parts
		? `/share/${encodeURIComponent(projectRoute)}/${parts}`
		: `/share/${encodeURIComponent(projectRoute)}`;
}

export default {
	listProjects,
	createProject,
	updateProject,
	deleteProject,
	browseHostFs,
	getLanAddresses,
	resolveMediaMeta,
	saveMediaProgress,
	endMediaSession,
	batchMediaMeta,
	ensureMediaCovers,
	listRecentMedia,
	mediaCoverUrl,
	listDir,
	fileUrl,
	needsRemuxPlayback,
	playbackUrl,
	downloadUrl,
	getDirectoryTree,
	getDirectoryTreeChildren,
	createZipJob,
	getZipJob,
	zipJobFileUrl,
	sharePagePath
};
