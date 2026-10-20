import {test} from "node:test";
import assert from "node:assert/strict";
import * as volume from "./playerVolume.ts";

test("wheel changes volume by five percent in the expected direction", () => {
	assert.deepEqual(volume.wheelVolume(0.5, false, -120), {volume: 0.55, muted: false});
	assert.deepEqual(volume.wheelVolume(0.5, false, 120), {volume: 0.45, muted: false});
});

test("wheel volume clamps at zero and full volume and updates mute", () => {
	assert.deepEqual(volume.wheelVolume(0.98, false, -1), {volume: 1, muted: false});
	assert.deepEqual(volume.wheelVolume(0.02, false, 1), {volume: 0, muted: true});
	assert.deepEqual(volume.wheelVolume(1, true, -1), {volume: 0.05, muted: false});
	assert.deepEqual(volume.wheelVolume(1, true, 1), {volume: 0, muted: true});
});

test("horizontal or invalid wheel movement leaves volume alone", () => {
	assert.equal(volume.wheelVolume(0.5, false, 0), null);
	assert.equal(volume.wheelVolume(0.5, false, NaN), null);
});
