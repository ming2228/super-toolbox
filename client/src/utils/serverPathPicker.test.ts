import assert from "node:assert/strict";
import {it} from "node:test";
import localFiles from "../http/localFiles.ts";
import {pickServerDirectory} from "./serverPathPicker.ts";

it("uses the desktop dialog only for built-in service paths and distinguishes cancellation from failure", async t => {
	const page = {location: new URL("http://localhost/"), superToolboxDesktop: false};
	Object.assign(globalThis, {window: page});
	t.after(() => Reflect.deleteProperty(globalThis, "window"));
	const selected: string[] = [];
	const browse = t.mock.fn(() => {});
	const pick = t.mock.method(localFiles, "pickHostDirectory", async () => ({
		success: true, result: "/my repo", code: 200, message: "success",
	}));
	const choose = () => pickServerDirectory(path => {selected.push(path);}, browse);
	await choose();
	assert.equal(pick.mock.callCount(), 0);
	assert.equal(browse.mock.callCount(), 1);

	page.superToolboxDesktop = true;
	await choose();
	assert.deepEqual(selected, ["/my repo"]);
	assert.equal(browse.mock.callCount(), 1);

	pick.mock.mockImplementationOnce(async () => ({success: true, result: null, code: 200, message: "success"}));
	await choose();
	assert.equal(browse.mock.callCount(), 1);
	pick.mock.mockImplementationOnce(async () => ({success: false, result: null, code: 500, message: "unavailable"}));
	await choose();
	assert.equal(browse.mock.callCount(), 2);
	pick.mock.mockImplementationOnce(async () => {throw new Error("unavailable");});
	await choose();
	assert.equal(browse.mock.callCount(), 3);
	assert.deepEqual(selected, ["/my repo"]);

	await assert.rejects(pickServerDirectory(() => {throw new Error("invalid repo");}, browse), /invalid repo/);
	assert.equal(browse.mock.callCount(), 3);
});
