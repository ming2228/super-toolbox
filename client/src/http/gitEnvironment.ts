import http from "./defaultInstance.ts";

export type GitTool = {
	id: string;
	path: string;
	source: "system" | "manual" | "download";
	version: string;
	capabilities: string[];
	issue: string | null;
	orphaned?: boolean;
};

export type GitEnvironment = {
	canManage: boolean;
	os: string;
	arch: string;
	directory: string;
	downloadSources?: {id: string; label: string}[];
	selected: string;
	active: string;
	tools: GitTool[];
};

export type GitRequest = {action: "list" | "refresh"}
	| {action: "select" | "remove" | "delete"; id: string}
	| {action: "add"; path: string}
	| {action: "download"; version: string; source?: string};

const url = "/projectRunner/gitEnvironment";
export const gitEnvApi = {
	run: (request: GitRequest) => http.post<GitEnvironment>(url, request,
		request.action === "download" ? {timeout: 15 * 60 * 1000} : undefined),
	versions: (source?: string) => http.post<string[]>(url, source ? {action: "versions", source} : {action: "versions"}),
};
