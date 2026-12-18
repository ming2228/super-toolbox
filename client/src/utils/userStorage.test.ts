import {test} from "node:test";
import assert from "node:assert/strict";
import {initializeUserStorage, userStorage} from "./userStorage.ts";

test("desktop accounts cannot restore or remove another user's history", () => {
	const entries = new Map([["history", "legacy"]]);
	Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
		getItem: (key: string) => entries.get(key) ?? null,
		setItem: (key: string, value: string) => entries.set(key, value),
		removeItem: (key: string) => entries.delete(key),
	}});
	assert.equal(userStorage.getItem("history"), "legacy");
	initializeUserStorage("one");
	assert.equal(userStorage.getItem("history"), null);
	userStorage.setItem("history", "mine");
	initializeUserStorage("two");
	assert.equal(userStorage.getItem("history"), null);
	userStorage.removeItem("history");
	initializeUserStorage("one");
	assert.equal(userStorage.getItem("history"), "mine");
	initializeUserStorage("root");
	assert.equal(userStorage.getItem("history"), "legacy");
});
