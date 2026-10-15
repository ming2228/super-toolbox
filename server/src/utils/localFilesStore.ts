import fs from "fs";
import path from "path";
import crypto from "crypto";
import {loadConfigFile, saveConfigFileMutate} from "./configStore.js";
import type {
	LocalFilesFolder,
	LocalFilesFolderInput,
	LocalFilesProject,
	LocalFilesProjectInput
} from "../types/config.js";

const RESERVED_ROUTES = new Set(["projects", "fs", "inbox"]);
const ROUTE_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,62}[a-zA-Z0-9])?$/;

function normalizeRoute(route: string, label = "访问路由"): string {
	const r = route.trim();
	if (!ROUTE_RE.test(r)) {
		throw Object.assign(
			new Error(`${label}仅允许字母、数字、下划线、短横线，且不以符号开头或结尾`),
			{statusCode: 400}
		);
	}
	if (RESERVED_ROUTES.has(r.toLowerCase())) {
		throw Object.assign(new Error(`${label}「${r}」为保留字，请换一个`), {statusCode: 400});
	}
	return r;
}

function normalizeRootPath(rootPath: string): string {
	const raw = rootPath.trim();
	if (!raw) {
		throw Object.assign(new Error("请填写访问目录"), {statusCode: 400});
	}
	const resolved = path.resolve(raw);
	if (!fs.existsSync(resolved)) {
		throw Object.assign(new Error(`目录不存在：${resolved}`), {statusCode: 400});
	}
	if (!fs.statSync(resolved).isDirectory()) {
		throw Object.assign(new Error(`路径不是目录：${resolved}`), {statusCode: 400});
	}
	return resolved;
}

function normalizeName(name: string, label = "名称"): string {
	const n = name.trim();
	if (!n) {
		throw Object.assign(new Error(`请填写${label}`), {statusCode: 400});
	}
	if (n.length > 64) {
		throw Object.assign(new Error(`${label}最长 64 字符`), {statusCode: 400});
	}
	return n;
}

function normalizeFolders(inputs: LocalFilesFolderInput[] | undefined): LocalFilesFolder[] {
	if (!Array.isArray(inputs) || inputs.length === 0) {
		throw Object.assign(new Error("请至少添加一个访问文件夹"), {statusCode: 400});
	}
	const folders: LocalFilesFolder[] = [];
	const aliasSet = new Set<string>();
	for (const input of inputs) {
		const name = normalizeName(input.name, "文件夹名称");
		const alias = normalizeRoute(input.alias, "文件夹别名");
		const key = alias.toLowerCase();
		if (aliasSet.has(key)) {
			throw Object.assign(new Error(`文件夹别名重复：${alias}`), {statusCode: 400});
		}
		aliasSet.add(key);
		folders.push({
			id: input.id?.trim() || crypto.randomUUID(),
			name,
			alias,
			rootPath: normalizeRootPath(input.rootPath)
		});
	}
	return folders;
}

/** 兼容旧版单 rootPath 配置 */
export function normalizeProject(raw: Omit<LocalFilesProject, "enabled"> & {enabled?: boolean}): LocalFilesProject {
	// 旧配置没有开关时保留原有可访问行为；新项目显式保存 false。
	const enabled = raw.enabled === undefined ? true : raw.enabled === true;
	if (Array.isArray(raw.folders) && raw.folders.length > 0) {
		const {rootPath: _drop, ...rest} = raw;
		return {...rest, enabled, folders: raw.folders};
	}
	if (raw.rootPath) {
		const base = path.basename(raw.rootPath) || "root";
		return {
			id: raw.id,
			name: raw.name,
			enabled,
			route: raw.route,
			folders: [
				{
					id: crypto.randomUUID(),
					name: base,
					alias: "root",
					rootPath: raw.rootPath
				}
			],
			createdAt: raw.createdAt,
			updatedAt: raw.updatedAt
		};
	}
	return {
		id: raw.id,
		name: raw.name,
		enabled,
		route: raw.route,
		folders: [],
		createdAt: raw.createdAt,
		updatedAt: raw.updatedAt
	};
}

export function listLocalFilesProjects(): LocalFilesProject[] {
	return (loadConfigFile().localFiles?.projects ?? []).map(normalizeProject);
}

export function getLocalFilesProjectByRoute(route: string): LocalFilesProject | undefined {
	const r = route.trim();
	return listLocalFilesProjects().find((p) => p.route === r);
}

export function getLocalFilesProjectById(id: string): LocalFilesProject | undefined {
	return listLocalFilesProjects().find((p) => p.id === id);
}

export function createLocalFilesProject(input: LocalFilesProjectInput): LocalFilesProject {
	const name = normalizeName(input.name, "项目名称");
	const route = normalizeRoute(input.route, "访问路由");
	const folders = normalizeFolders(input.folders);
	const projects = listLocalFilesProjects();
	if (projects.some((p) => p.route.toLowerCase() === route.toLowerCase())) {
		throw Object.assign(new Error("访问路由已存在"), {statusCode: 400});
	}
	if (projects.some((p) => p.name === name)) {
		throw Object.assign(new Error("项目名称已存在"), {statusCode: 400});
	}
	const now = new Date().toISOString();
	const project: LocalFilesProject = {
		id: crypto.randomUUID(),
		name,
		route,
		enabled: false,
		folders,
		createdAt: now,
		updatedAt: now
	};
	saveConfigFileMutate((cfg) => {
		if (!cfg.localFiles) cfg.localFiles = {projects: []};
		cfg.localFiles.projects.push(project);
	});
	return project;
}

export function updateLocalFilesProject(id: string, input: LocalFilesProjectInput): LocalFilesProject {
	const name = normalizeName(input.name, "项目名称");
	const route = normalizeRoute(input.route, "访问路由");
	const folders = normalizeFolders(input.folders);
	const projects = listLocalFilesProjects();
	const idx = projects.findIndex((p) => p.id === id);
	if (idx < 0) {
		throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	}
	if (projects.some((p) => p.id !== id && p.route.toLowerCase() === route.toLowerCase())) {
		throw Object.assign(new Error("访问路由已存在"), {statusCode: 400});
	}
	if (projects.some((p) => p.id !== id && p.name === name)) {
		throw Object.assign(new Error("项目名称已存在"), {statusCode: 400});
	}
	const prev = projects[idx];
	const next: LocalFilesProject = {
		id: prev.id,
		enabled: prev.enabled,
		name,
		route,
		folders,
		createdAt: prev.createdAt,
		updatedAt: new Date().toISOString()
	};
	saveConfigFileMutate((cfg) => {
		if (!cfg.localFiles) cfg.localFiles = {projects: []};
		const i = cfg.localFiles.projects.findIndex((p) => p.id === id);
		if (i >= 0) cfg.localFiles.projects[i] = next;
	});
	return next;
}

export function deleteLocalFilesProject(id: string) {
	const projects = listLocalFilesProjects();
	if (!projects.some((p) => p.id === id)) {
		throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	}
	saveConfigFileMutate((cfg) => {
		if (!cfg.localFiles) cfg.localFiles = {projects: []};
		cfg.localFiles.projects = cfg.localFiles.projects.filter((p) => p.id !== id);
	});
}

export function setLocalFilesProjectEnabled(id: string, enabled: boolean): LocalFilesProject {
	if (typeof enabled !== "boolean") {
		throw Object.assign(new Error("是否启用必须为布尔值"), {statusCode: 400});
	}
	const project = getLocalFilesProjectById(id);
	if (!project) {
		throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	}
	const next = {...project, enabled, updatedAt: new Date().toISOString()};
	saveConfigFileMutate((cfg) => {
		const projects = cfg.localFiles!.projects;
		projects[projects.findIndex((p) => p.id === id)] = next;
	});
	return next;
}

export function requireLocalFilesProjectEnabled(project: LocalFilesProject): void {
	if (!project.enabled) {
		throw Object.assign(new Error("该分享项目未启用"), {statusCode: 403});
	}
}

/** 将目录内相对路径解析为绝对路径；禁止越出根目录 */
export function resolveProjectPath(rootPath: string, relPath: string): string {
	const rootResolved = path.resolve(rootPath);
	const trimmed = (relPath || "").replace(/^[/\\]+/, "").replace(/\\/g, "/");
	const full = trimmed ? path.resolve(rootResolved, ...trimmed.split("/")) : rootResolved;
	const relative = path.relative(rootResolved, full);
	if (relative.startsWith("..") || path.isAbsolute(relative)) {
		throw Object.assign(new Error("路径越界，禁止访问"), {statusCode: 403});
	}
	return full;
}

export interface ResolvedProjectLocation {
	folder: LocalFilesFolder;
	/** 文件夹别名之后的相对路径 */
	innerPath: string;
	absPath: string;
}

/**
 * 解析 /{alias}/... ；空路径表示项目根（文件夹列表，不解析到磁盘）
 */
export function resolveProjectLocation(
	project: LocalFilesProject,
	relPath: string
): ResolvedProjectLocation | {kind: "root"} {
	requireLocalFilesProjectEnabled(project);
	const trimmed = (relPath || "").replace(/^[/\\]+/, "").replace(/\\/g, "/");
	if (!trimmed) {
		return {kind: "root"};
	}
	const parts = trimmed.split("/").filter(Boolean);
	const alias = parts[0];
	const folder = project.folders.find((f) => f.alias === alias);
	if (!folder) {
		throw Object.assign(new Error(`文件夹不存在：${alias}`), {statusCode: 404});
	}
	const innerPath = parts.slice(1).join("/");
	return {
		folder,
		innerPath,
		absPath: resolveProjectPath(folder.rootPath, innerPath)
	};
}

export interface HostFsBrowseResult {
	/** 当前目录；空字符串表示根（盘符列表 / Unix /） */
	path: string;
	parent: string | null;
	entries: {name: string; path: string}[];
}

function listWindowsDrives(): {name: string; path: string}[] {
	const drives: {name: string; path: string}[] = [];
	for (let i = 65; i <= 90; i++) {
		const letter = String.fromCharCode(i);
		const drivePath = `${letter}:\\`;
		try {
			if (fs.existsSync(drivePath)) {
				drives.push({name: `${letter}:`, path: drivePath});
			}
		} catch {
			// 忽略不可访问盘符
		}
	}
	return drives;
}

function parentDir(absPath: string): string | null {
	const resolved = path.resolve(absPath);
	if (process.platform === "win32") {
		const parsed = path.win32.parse(resolved);
		if (parsed.root === resolved || parsed.root.toLowerCase() === resolved.toLowerCase()) {
			return "";
		}
		return path.dirname(resolved);
	}
	if (resolved === "/") return null;
	return path.dirname(resolved);
}

export {listLanIpv4Addresses} from "./lanAddresses.js";

/** 浏览本机目录（仅子目录），供配置页选择访问根路径 */
export function browseHostDirectory(inputPath?: string): HostFsBrowseResult {
	const raw = (inputPath ?? "").trim();

	if (!raw) {
		if (process.platform === "win32") {
			return {path: "", parent: null, entries: listWindowsDrives()};
		}
		return {
			path: "/",
			parent: null,
			entries: listSubdirs("/")
		};
	}

	const resolved = path.resolve(raw);
	if (!fs.existsSync(resolved)) {
		throw Object.assign(new Error(`目录不存在：${resolved}`), {statusCode: 400});
	}
	if (!fs.statSync(resolved).isDirectory()) {
		throw Object.assign(new Error(`路径不是目录：${resolved}`), {statusCode: 400});
	}

	return {
		path: resolved,
		parent: parentDir(resolved),
		entries: listSubdirs(resolved)
	};
}

function listSubdirs(absPath: string): {name: string; path: string}[] {
	let names: string[];
	try {
		names = fs.readdirSync(absPath);
	} catch (err) {
		throw Object.assign(new Error(`无法读取目录：${(err as Error).message}`), {statusCode: 400});
	}
	const entries: {name: string; path: string}[] = [];
	for (const name of names) {
		if (name === "." || name === "..") continue;
		const full = path.join(absPath, name);
		try {
			if (fs.statSync(full).isDirectory()) {
				entries.push({name, path: full});
			}
		} catch {
			// 跳过无权限项
		}
	}
	entries.sort((a, b) => a.name.localeCompare(b.name, "zh", {sensitivity: "base"}));
	return entries;
}
