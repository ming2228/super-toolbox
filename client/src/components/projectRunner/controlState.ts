import type {Action, RunMode, RunStatus} from "../../http/projectRunner";

export type Pending = Partial<Record<RunMode, Action>>;

export function compileItem(available?: boolean) {
	return available
		? {key: "recompile" as const, label: "重新编译", disabled: false}
		: {key: "compile" as const, label: available === undefined ? "检查缓存中…" : "编译", disabled: available === undefined};
}

export function cancellationLabel({status, cancelling}: Pick<RunStatus, "status" | "cancelling">) {
	if (status !== "stopping" || !cancelling) return;
	return cancelling === "compile" ? "取消编译中" : "取消启动中";
}

type State = Pick<RunStatus, "status" | "operation" | "launching" | "restarting" | "launchRequested">;

export function packaging(action?: string | null) {
	return action === "package" || action === "packageTest";
}

export function inactive(p: State) {
	return ["idle", "stopped", "failed"].includes(p.status);
}

function button(loading: boolean, enabled: boolean) {
	return {loading, disabled: !loading && !enabled};
}

function launchCompilation(p: State, action?: Action) {
	return p.status === "compiling" && (!!p.launchRequested || !!p.restarting || action === "start" || action === "restart");
}

export function controlState(normal: State, debug: State, pending: Pending = {}) {
	const busy = !!pending.normal || !!pending.debug;
	const idle = inactive(normal) && inactive(debug);
	const manual = (normal.status === "compiling" && !launchCompilation(normal, pending.normal)) ||
		(normal.status === "stopping" && !!normal.operation && normal.launchRequested === false);
	const building = (manual && packaging(normal.operation)) || packaging(pending.normal);
	const compile = manual || ["compile", "clean", "recompile"].includes(pending.normal ?? "");
	const blocked = compile || building || pending.normal === "remove";

	function instance(p: State, action?: Action, manualTask = false) {
		const stopping = p.status === "stopping" || action === "stop";
		const launching = p.status === "starting" || !!p.launching || launchCompilation(p, action);
		const loading = launching || !!p.restarting || action === "start" || action === "restart" ||
			(stopping && !manualTask);
		const running = p.status === "running" && !loading;
		return {
			launch: button(loading, !action && (running || (inactive(p) && !blocked))),
			running,
			canRestart: running && !blocked && normal.status !== "compiling" && debug.status !== "compiling",
			cancel: !action && !stopping && (p.status === "compiling" || launching),
		};
	}

	return {
		idle, busy,
		compile: button(compile && !building, idle && !busy),
		build: button(building, idle && !busy),
		normal: instance(normal, pending.normal, manual),
		debug: instance(debug, pending.debug),
	};
}
