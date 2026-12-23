import http from "../../http/defaultInstance";

export type Breakpoint = {
	class: string;
	line: number;
	kind: "pause" | "log" | "snapshot";
	condition?: string;
	message?: string;
};
export type Variable = {name: string; type: string; value: string; objectId?: string};
export type Frame = {id: string; class: string; method: string; line: number};
export type Bindings = Record<string, "bound" | "pending" | "invalid">;
export type DebugState = {
	bindings?: Bindings;
	status: "idle" | "starting" | "running" | "paused" | "failed";
	seq: number;
	pauseId: number;
	error?: string;
	thread?: string;
	remaining?: number;
	breakpoints: Breakpoint[];
	events: {seq: number; text: string; variables?: Variable[]; frames?: Frame[]; class?: string; line?: number}[];
};
export type Source = {class: string; path: string; text: string; origin: "project" | "jdk" | "dependency"; label: string; module?: string};
export type SearchHit = {path: string; module: string; class: string; line: number; text: string; start: number; end: number};
export type Entry = {name: string; path: string; directory: boolean};
type Context = {thread: string; frame: string};
type Commands = {
	state: [undefined, DebugState];
	start: [undefined, boolean];
	stop: [undefined, boolean];
	pause: [undefined, boolean];
	resume: [undefined, boolean];
	step: [{skipJdk?: boolean; skipDependencies?: boolean; kind: "into" | "over" | "out"}, boolean];
	setBreakpoint: [Breakpoint, boolean];
	clearBreakpoint: [{class: string; line: number}, boolean];
	hotSwap: [{class: string}, boolean];
	threads: [undefined, {id: string; name: string}[]];
	frames: [{thread: string}, Frame[]];
	variables: [Context, Variable[]];
	snapshot: [Context, boolean];
	expand: [{objectId: string; offset: number}, Variable[]];
	json: [{objectId: string}, unknown];
	evaluate: [Context & {expression: string}, Variable];
	search: [{query: string; kind: "files" | "code"; all: boolean; caseSensitive: boolean; whole: boolean; regex: boolean}, {items: SearchHit[]; truncated: boolean}];
	sources: [{path: string; module?: string}, Entry[]];
	source: [{path: string; module?: string} | {class: string}, Source];
	sourceDependency: [{class: string}, {coordinate: string} | null];
	downloadSource: [{class: string}, boolean];
};

export function debug<K extends keyof Commands>(id: string, action: K,
	...args: Commands[K][0] extends undefined ? [] : [Commands[K][0]]) {
	return http.post<Commands[K][1]>("/projectRunner/debug", {action, id, ...args[0]},
		action === "downloadSource" ? {timeout: 150_000} : undefined);
}
