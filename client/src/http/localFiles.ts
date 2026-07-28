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
}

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
	listDir,
	fileUrl,
	sharePagePath
};
