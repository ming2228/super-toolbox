import http from "./defaultInstance.ts";

export type ToolKind = "jdk" | "maven";
export type EnvSource = {
	source: string;
	label: string;
	host: string;
	versions: string[];
	archiveVersions?: string[];
};

export type EnvTool = {
	id: string;
	kind: ToolKind;
	home: string;
	version: string;
	major: number | null;
	vendor: string;
	arch: string;
	issue: string | null;
	source: string;
	managed: boolean;
	directory: string;
	isDefault: boolean;
};

export type EnvJob = {
	id: string;
	kind: "scan" | "download" | "storage";
	source?: string;
	phase: string;
	done: number;
	total: number | null;
	status: "running" | "error" | "success" | "cancelled";
	message: string;
	canCancel: boolean;
};

export type StorageState = {
	root: string;
	defaultRoot: string;
	target: string;
	revision: string;
	items: {kind: ToolKind | "git" | "ai"; directory: string; bytes: number; issue?: string}[];
	job: EnvJob | null;
};

export type EnvState = {
	jdkDir: string;
	mavenDir: string;
	roots: string[];
	tools: EnvTool[];
	os: string;
	arch: string;
	job: EnvJob | null;
};

export type EnvBindings = Record<ToolKind, string>;
type EnvMatch = {
	jdk: string | null;
	maven: string | null;
	issue: string | null;
};

export type EnvCheck = EnvMatch & {
	tools: EnvTool[];
	automatic: EnvMatch;
	major: number | null;
	profile: string | null;
	mavenProfile: string | null;
};

const url = "/projectRunner/environment";
export const envApi = {
	check: (version: string, id?: string, revision?: string) => http.post<EnvCheck>(url, {action: "check", version, id, revision}),
	bind: (bindings: EnvBindings, expected: EnvBindings, id: string, revision: string) =>
		http.post<EnvCheck>(url, {action: "bind", scope: "profile", bindings, expected, id, revision}),
	list: () => http.post<EnvState>(url, {action: "list"}),
	storage: () => http.post<StorageState>(url, {action: "storage"}),
	previewStorage: (path: string) => http.post<StorageState>(url, {action: "previewStorage", path}),
	saveStorage: (path: string, migrate: boolean, revision: string) =>
		http.post<StorageState>(url, {action: "saveStorage", path, migrate, revision}),
	cancelStorage: (id: string) => http.post<StorageState>(url, {action: "cancelStorage", id}),
	scan: (path?: string) => http.post<EnvState>(url, {action: "scan", path}),
	forgetRoot: (path: string) => http.post<EnvState>(url, {action: "forgetRoot", path}),
	add: (kind: ToolKind, path: string) => http.post<EnvState>(url, {action: "add", kind, path}),
	setDefault: (id: string) => http.post<EnvState>(url, {action: "default", id}),
	remove: (id: string) => http.post<EnvState>(url, {action: "remove", id}),
	delete: ({id, directory}: EnvTool) => http.post<EnvState>(url, {action: "delete", id, directory}),
	reveal: (id: string) => http.post<EnvState>(url, {action: "reveal", id}),
	versions: (kind: ToolKind, version: string) => http.post<EnvSource[]>(url, {action: "versions", kind, version}),
	download: (kind: ToolKind, source: string, version: string) => http.post<EnvState>(url, {action: "download", kind, source, version}),
	cancel: (id: string) => http.post<EnvState>(url, {action: "cancel", id}),
};
