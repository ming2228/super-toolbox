import assert from "node:assert/strict";
import {it} from "node:test";
import {cancellationLabel, compileItem, controlState} from "./controlState.ts";

it("disables compilation during the cache check and only recompiles with a usable cache", () => {
	assert(compileItem().disabled);
	assert.deepEqual(compileItem(false), {key: "compile", label: "编译", disabled: false});
	assert.deepEqual(compileItem(true), {key: "recompile", label: "重新编译", disabled: false});
});

it("separates compilation and startup cancellation from graceful shutdown", () => {
	assert.equal(cancellationLabel({status: "stopping", cancelling: "compile"}), "取消编译中");
	assert.equal(cancellationLabel({status: "stopping", cancelling: "start"}), "取消启动中");
	assert.equal(cancellationLabel({status: "stopping"}), undefined);
	assert.equal(cancellationLabel({status: "stopped", cancelling: "start"}), undefined);
});

const idle = {status: "idle"} as const;
const running = {status: "running"} as const;
const compiling = {status: "compiling", operation: "compile", launchRequested: true} as const;

it("keeps the instance button loading through compilation, startup, restart and stop", () => {
	for (const mode of ["normal", "debug"] as const) {
		const cases = [
			[idle, "start"],
			[compiling, "start"],
			[compiling, undefined],
			[{...compiling, restarting: true}, undefined],
			[{status: "starting"}, undefined],
			[{...running, launching: true}, undefined],
			[running, "restart"],
			[{status: "stopping", restarting: true}, undefined],
			[{status: "stopping"}, undefined],
			[compiling, "stop"],
		] as const;
		for (const [state, action] of cases) {
			const controls = controlState(mode === "normal" ? state : idle, mode === "debug" ? state : idle, {[mode]: action});
			assert.deepEqual(controls[mode].launch, {loading: true, disabled: false});
			assert(!controls[mode].running && !controls[mode].canRestart);
			assert(!controls.compile.loading && !controls.build.loading);
			assert.equal(controls[mode === "normal" ? "debug" : "normal"].launch.disabled, false);
		}
	}
});

it("allows concurrent starts, stops and independent recovery from a failed launch", () => {
	for (const status of ["idle", "failed", "stopped"] as const) {
		const state = controlState(running, {status});
		assert(state.normal.running && !state.normal.launch.disabled && state.normal.canRestart);
		assert(!state.debug.running && !state.debug.launch.disabled && !state.debug.launch.loading);
		assert(state.compile.disabled && state.build.disabled && !state.idle);
	}
	const both = controlState(running, running);
	for (const instance of [both.normal, both.debug]) {
		assert(instance.running && !instance.launch.disabled && instance.canRestart);
	}
	const pending = controlState(running, running, {debug: "stop", normal: "restart"});
	assert(pending.debug.launch.loading && pending.normal.launch.loading);
});

it("allows cancellation during launch and stop on the other instance while compiling", () => {
	for (const state of [compiling, {status: "starting"}, {...running, launching: true}] as const) {
		const controls = controlState(idle, state);
		assert(controls.debug.cancel && !controls.normal.cancel);
		assert(!controlState(idle, state, {debug: "stop"}).debug.cancel);
	}
	const mixed = controlState(running, compiling);
	assert(!mixed.normal.launch.disabled && mixed.normal.running && !mixed.normal.canRestart);
});

it("shows one manual compile or build spinner including while awaiting cancellation", () => {
	for (const operation of ["clean", "compile", "recompile", "package", "packageTest"] as const) {
		const state = {...compiling, operation, launchRequested: false};
		const packaging = operation === "package" || operation === "packageTest";
		for (const controls of [
			controlState(idle, idle, {normal: operation}),
			controlState(state, idle),
			controlState(state, idle, {normal: "stop"}),
			controlState({...state, status: "stopping"}, idle),
		]) {
			assert.equal(controls.build.loading, packaging);
			assert.equal(controls.compile.loading, !packaging);
			assert(!(packaging ? controls.build : controls.compile).disabled);
			assert(controls.debug.launch.disabled && controls.normal.launch.disabled);
			assert(!controls.normal.launch.loading);
		}
		assert(controlState(state, idle).normal.cancel);
	}
});

it("lets either mode join a launch build and cancel independently", () => {
	for (const first of [controlState(compiling, idle), controlState(idle, compiling)]) {
		assert(!first.normal.launch.disabled && !first.debug.launch.disabled);
	}
	const both = controlState(compiling, compiling);
	assert(both.normal.launch.loading && both.debug.launch.loading);
	assert(both.normal.cancel && both.debug.cancel);
	assert(both.compile.disabled && both.build.disabled);
	assert(controlState(compiling, compiling, {normal: "stop"}).debug.cancel);
});
