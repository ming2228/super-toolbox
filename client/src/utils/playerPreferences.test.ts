import {test} from "node:test";
import assert from "node:assert/strict";
import {createPlayerPreferences} from "./playerPreferences.ts";

function storage() {
	const values = new Map<string, string>();
	return {getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }};
}

test("volume, mute and speed persist across players in the same browser, independently from other browsers", () => {
	const disk = storage();
	createPlayerPreferences(disk).save({volume: 0.35, muted: true, speed: 1.5});
	assert.deepEqual(createPlayerPreferences(disk).load(), {volume: 0.35, muted: true, speed: 1.5});
	assert.deepEqual(createPlayerPreferences(storage()).load(), {volume: 1, muted: false, speed: 1});
});

test("separate volume and rate changes preserve the other saved preferences, including zero volume", () => {
	const preferences = createPlayerPreferences(storage());
	preferences.save({volume: 0.6, speed: 2});
	preferences.save({volume: 0, muted: true});
	assert.deepEqual(preferences.load(), {volume: 0, muted: true, speed: 2});
	preferences.save({speed: 0.75});
	assert.deepEqual(preferences.load(), {volume: 0, muted: true, speed: 0.75});
});

test("invalid stored settings are normalized and unsupported speeds do not reach the player", () => {
	const preferences = createPlayerPreferences({getItem: () => JSON.stringify({volume: 3, muted: "true", speed: 999}), setItem: () => {}});
	assert.deepEqual(preferences.load(), {volume: 1, muted: false, speed: 1});
});

test("damaged or blocked browser storage does not stop playback", () => {
	for (const disk of [{getItem: () => "{broken", setItem: () => {}}, {getItem: () => {throw new Error("denied");}, setItem: () => {throw new Error("quota");}}]) {
		const preferences = createPlayerPreferences(disk);
		assert.deepEqual(preferences.load(), {volume: 1, muted: false, speed: 1});
		assert.doesNotThrow(() => preferences.save({volume: 0.2, speed: 1.25}));
	}
});
