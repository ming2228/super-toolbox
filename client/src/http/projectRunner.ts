import http from "./defaultInstance.ts";

export type LogEncoding = "auto" | "utf-8" | "gbk" | "gb18030";
export type Profile = {
	buildLogEncoding: LogEncoding;
	runLogEncoding: LogEncoding;
	root: string;
	name: string;
	module: string;
	mainClass: string;
	jdk: string;
	shortenCommandLine: "auto" | "none" | "manifest" | "argfile";
	settings: string;
	profile: string;
	workDir: string;
	springProfile: string;
	buildEnv: string[];
	runEnv: string[];
	missing: string[];
	vmOptions: number;
	args: number;
};

export type BuildAction = "clean" | "compile" | "recompile" | "package" | "packageTest";
export type RunMode = "normal" | "debug";
export type Project = Profile & RunStatus & {
	logRevision: string;
	normalRun: RunStatus;
	debugRun: RunStatus;
	debugPort?: number | null;
	debugSpringProfile?: string;
	missingBuild: string[];
	missingRun: string[];
	port?: number | null;
	id: string;
	revision: string;
};
export type RunStatus = {
	cancelling?: "compile" | "start" | null;
	forcing?: boolean;
	stoppingMs?: number;
	generation?: string;
	logError?: string | null;
	launchRequested?: boolean;
	configChanged?: boolean;
	activePort?: number | null;
	activeMainClass?: string;
	status: "idle" | "compiling" | "starting" | "running" | "stopping" | "stopped" | "failed";
	pid: number | null;
	ready: boolean;
	launching?: boolean;
	restarting?: boolean;
	compiled: boolean;
	operation?: BuildAction | null;
	artifacts?: string[];
	debug: boolean;
	exitCode: number | null;
};

export type Directory = {path: string; trustSubdirectories: boolean};
export type DirectorySettings = {desktop: boolean; directories: Directory[]; revision: string};
export type ProjectScan = {id: string; running: boolean; projects: string[]; visited: number; directoryCount: number; skipped: number};
type DirectoryInput = {revision: string; root: string; original?: string; trustSubdirectories: boolean};
export type Discovery = {modules: string[]; mains: {module: string; mainClass: string}[]; profile: string; required: string[]; suggested: string[]; optional: string[]; profiles: string[]};
export type ConfigFields = Pick<Profile, "name" | "module" | "mainClass" | "jdk" | "shortenCommandLine" | "settings" | "profile" | "workDir" | "springProfile" | "buildLogEncoding" | "runLogEncoding">;
type ConfigInput = {
	copyFrom?: string;
	root: string;
	id?: string;
	revision?: string;
	port?: number;
	debugPort?: number | null;
	debugSpringProfile?: string;
	config: ConfigFields & {
		buildEnv: Record<string, string | null>;
		runEnv: Record<string, string | null>;
		vmOptions?: string[];
		args?: string[];
	};
};
export type Grant = "query" | "full";
export type Workspace = {grant?: Grant; warnings: string[]; issues?: {root: string; message: string; canRestore: boolean}[]; projects: Project[]; roots: string[]; desktop: boolean};
export type LogMode = "raw" | "sensitive" | "strict";
export type Line = {seq: number; text: string; stream: "out" | "err" | "system"};
export type Action = BuildAction | "start" | "stop" | "forceStop" | "restart" | "remove";

const path = "/projectRunner/";
export type EditValues = {buildEnv: Record<string, string | null>; runEnv: Record<string, string | null>; vmOptions: string[]; args: string[]};
export const runner = {
	cacheAvailable: (id: string) => http.post<boolean>(path + "cacheAvailable", {id}),
	editValues: ({id, root, revision}: Project, readOnly?: boolean) => http.post<EditValues>(path + "editValues", {id, root, revision, readOnly}),
	directories: () => http.post<DirectorySettings>(path + "directories", {}),
	browse: (root: string) => http.post<{path: string; name: string}[]>(path + "browse", {root}),
	startScan: () => http.post<ProjectScan>(path + "startScan", {}),
	scanStatus: (id: string) => http.post<ProjectScan>(path + "scanStatus", {id}),
	stopScan: (id: string) => http.post<ProjectScan>(path + "stopScan", {id}),
	addProjects: (id: string, projects: string[]) => http.post<unknown>(path + "addProjects", {id, projects}),
	removeProject: (root: string) => http.post<unknown>(path + "removeProject", {root}),
	saveDirectory: (input: DirectoryInput) => http.post<DirectorySettings>(path + "saveDirectory", input),
	deleteDirectory: (revision: string, original: string) => http.post<DirectorySettings>(path + "deleteDirectory", {revision, original}),
	rescan: (root: string) => http.post<unknown>(path + "rescan", {root}),
	restore: (root: string) => http.post<unknown>(path + "restore", {root}),
	list: (reload = false) => http.post<Workspace>(path + (reload ? "reload" : "list"), {}),
	preview: (root: string) => http.post<Profile[]>(path + "preview", {root}),
	discover: (root: string, profile?: string, module?: string) => http.post<Discovery>(path + "discover", {root, profile, module}),
	saveConfig: (input: ConfigInput) => http.post<Project>(path + "saveConfig", input),
	import: (root: string, name: string, port?: number, revision?: string) =>
		http.post<Project>(path + "import", {root, name, port, overwrite: revision !== undefined, revision}),
	run: (action: Action, id: string, mode?: RunMode) => http.post<boolean>(path + action, {id, mode}),
	logs: (id: string, after: number | undefined, logMode: LogMode, mode?: RunMode, before?: number, query?: string) =>
		http.post<{project: Project; lines: Line[]; generation: string; latest: number; hasOlder: boolean; hasNewer: boolean}>(
			path + "logs", {id, after, logMode, mode, before, query}),
};
