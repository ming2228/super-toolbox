import type {AxiosProgressEvent} from "axios";

import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/localFiles");

// Video, image and anchor requests cannot set the desktop API header.
function mediaUrl(url: string): string {
    const ticket = typeof window !== "undefined" && window.superToolboxMedia;
    return ticket ? url + (url.includes("?") ? "&" : "?") + "__media=" + encodeURIComponent(ticket) : url;
}
const INBOX_BASE = BASE + "/inbox";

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
	enabled: boolean;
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
	type?: "file";
	isVideo?: boolean;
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

export function setProjectEnabled(id: string, enabled: boolean) {
	return defaultInstance.post<LocalFilesProject>(BASE + `/projects/${id}/enabled`, {enabled});
}

export function pickHostDirectory() {
	return defaultInstance.post<string | null>(BASE + "/fs/pick", {}, {timeout: 0});
}

export function browseHostFs(dirPath?: string) {
	const q = dirPath ? `?path=${encodeURIComponent(dirPath)}` : "";
	return defaultInstance.get<HostFsBrowseResult>(BASE + "/fs/browse" + q);
}

export function getLanAddresses() {
	return defaultInstance.get<{addresses: string[]}>(BASE + "/fs/lan", undefined, {timeout: 5000});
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
	return mediaUrl(apiUrl(`/localFiles/meta/cover/${encodeURIComponent(contentMd5)}`));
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
	return mediaUrl(`${BASE}/${encodeURIComponent(projectRoute)}/${parts}`);
}

/** FLV 等需 ffmpeg 管道 remux 才能在浏览器播放 */
export function needsRemuxPlayback(relPath: string): boolean {
	return /\.flv$/i.test(relPath);
}

/**
 * 播放地址：普通视频直链；FLV 走 /remux 边转边播。
 * startSec>0 时作为续播/拖动起点（后端 -ss）。
 */
export function playbackUrl(projectRoute: string, relPath: string, startSec = 0, forceTranscode = false): string {
	const parts = relPath
		.split("/")
		.filter(Boolean)
		.map(encodeURIComponent)
		.join("/");
	if (!needsRemuxPlayback(relPath)) {
		return mediaUrl(`${BASE}/${encodeURIComponent(projectRoute)}/${parts}`);
	}
	const query = new URLSearchParams();
	if (startSec > 0.25) query.set("t", String(startSec));
	if (forceTranscode) query.set("transcode", "1");
	const q = query.size ? `?${query}` : "";
	return mediaUrl(`${BASE}/remux/${encodeURIComponent(projectRoute)}/${parts}${q}`);
}

export function downloadUrl(projectRoute: string, relPath: string): string {
	const parts = relPath
		.split("/")
		.filter(Boolean)
		.map(encodeURIComponent)
		.join("/");
	return mediaUrl(`${BASE}/download/${encodeURIComponent(projectRoute)}/${parts}`);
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
	return mediaUrl(`${BASE}/zip-jobs/${encodeURIComponent(jobId)}/file`);
}

/** 分享页前端路由 */
export function sharePagePath(projectRoute: string, relPath = ""): string {
	const parts = relPath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
	return parts
		? `/share/${encodeURIComponent(projectRoute)}/${parts}`
		: `/share/${encodeURIComponent(projectRoute)}`;
}

export type InboxStatus = {
	enabled: boolean;
	hasStorage: boolean;
	hasPassword: boolean;
	storagePath: string;
	isLocal: boolean;
};

export type InboxEntry = {name: string; type: "file" | "dir"; size: number; mtime: string};

function inboxAuthConfig(token: string | undefined, onUploadProgress?: (e: AxiosProgressEvent) => void) {
	return {
		...(token ? {headers: {Authorization: `Bearer ${token}`}} : {}),
		...(onUploadProgress ? {onUploadProgress} : {})
	};
}

export function inboxStatus() {
	return defaultInstance.get<InboxStatus>(INBOX_BASE + "/status");
}

export function getInboxSettings() {
	return defaultInstance.get<{storagePath: string; password: string}>(INBOX_BASE + "/settings");
}

export function inboxSettings(body: {storagePath: string; password?: string; clearPassword?: boolean}) {
	return defaultInstance.post(INBOX_BASE + "/settings", body);
}

export function inboxEnable() {
	return defaultInstance.post(INBOX_BASE + "/enable", {});
}

export function inboxDisable() {
	return defaultInstance.post(INBOX_BASE + "/disable", {});
}

export function inboxList() {
	return defaultInstance.get<InboxEntry[]>(INBOX_BASE + "/list");
}

export function inboxQrTicket() {
	return defaultInstance.post<{token: string; expiresAt: number}>(INBOX_BASE + "/qr-ticket", {}, {timeout: 5000});
}

export function inboxLogin(body: {password: string} | {ticket: string}) {
	return defaultInstance.post<{token: string; expiresAt: number}>(INBOX_BASE + "/login", body, {timeout: 10000});
}

export function inboxHeartbeat(token: string) {
	return defaultInstance.post<{expiresAt: number; token?: string}>(
		INBOX_BASE + "/heartbeat",
		{},
		inboxAuthConfig(token)
	);
}

export function inboxUpload(
	file: File,
	relativePath: string | undefined,
	token: string | undefined,
	onUploadProgress?: (e: AxiosProgressEvent) => void
) {
	const formData = new FormData();
	formData.append("file", file);
	if (relativePath !== undefined) {
		formData.append("relativePath", relativePath);
	}
	return defaultInstance.post<{ok: true; name: string}>(
		INBOX_BASE + "/upload",
		formData,
		{...inboxAuthConfig(token, onUploadProgress), timeout: 0}
	);
}

export function inboxUploadZip(
	file: Blob,
	token: string | undefined,
	signal?: AbortSignal,
	onUploadProgress?: (e: AxiosProgressEvent) => void
) {
	const formData = new FormData();
	formData.append("file", file);
	return defaultInstance.post<{ok: true; names: string[]}>(
		INBOX_BASE + "/upload-zip",
		formData,
		{...inboxAuthConfig(token, onUploadProgress), ...(signal ? {signal} : {}), timeout: 0}
	);
}

export function inboxUploadInit(
	body: {relativePath: string; size: number; chunkSize: number},
	token: string | undefined
) {
	return defaultInstance.post<{fileId: string; chunkCount: number; name: string}>(
		INBOX_BASE + "/upload-init",
		body,
		{...inboxAuthConfig(token), timeout: 0}
	);
}

export function inboxUploadChunk(
	fileId: string,
	index: number,
	blob: Blob,
	token: string | undefined,
	signal?: AbortSignal
) {
	const formData = new FormData();
	formData.append("fileId", fileId);
	formData.append("index", String(index));
	formData.append("file", blob);
	return defaultInstance.post<{ok: true}>(
		INBOX_BASE + "/upload-chunk",
		formData,
		{...inboxAuthConfig(token), ...(signal ? {signal} : {}), timeout: 0}
	);
}

export function inboxUploadComplete(fileId: string, token: string | undefined) {
	return defaultInstance.post<{name: string}>(
		INBOX_BASE + "/upload-complete",
		{fileId},
		{...inboxAuthConfig(token), timeout: 0}
	);
}

export function inboxReveal(body: {name?: string}) {
	return defaultInstance.post<{ok: true}>(INBOX_BASE + "/reveal", body);
}

export function inboxDelete(body: {name: string}) {
	return defaultInstance.post<{ok: true}>(INBOX_BASE + "/delete", body);
}

export function inboxZip(body: {name: string}) {
	return defaultInstance.post<ZipJobPublic>(INBOX_BASE + "/zip", body);
}

export function inboxDownloadUrl(name: string): string {
	return mediaUrl(apiUrl("/localFiles/inbox/download/" + encodeURIComponent(name)));
}

export default {
	listProjects,
	createProject,
	updateProject,
	setProjectEnabled,
	deleteProject,
	pickHostDirectory,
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
	sharePagePath,
	inboxStatus,
	getInboxSettings,
	inboxSettings,
	inboxEnable,
	inboxDisable,
	inboxList,
	inboxQrTicket,
	inboxLogin,
	inboxHeartbeat,
	inboxUpload,
	inboxUploadZip,
	inboxUploadInit,
	inboxUploadChunk,
	inboxUploadComplete,
	inboxReveal,
	inboxDelete,
	inboxZip,
	inboxDownloadUrl
};
