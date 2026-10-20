import {test} from "node:test";
import assert from "node:assert/strict";
import * as playlist from "./lanSharePlaylist.ts";

test("playlist contains only sibling videos in natural order without mutating the listing", () => {
	const entries = [
		{name: "第10集.flv", type: "file" as const, isVideo: true},
		{name: "第2集.mp4", type: "file" as const, isVideo: true},
		{name: "封面.jpg", type: "file" as const, isVideo: false},
		{name: "子目录", type: "dir" as const, isVideo: true},
		{name: "第1集.mp4", type: "file" as const, isVideo: true}
	];
	assert.deepEqual(playlist.buildPlaylist(entries, "root/课程").map(e => e.path), [
		"root/课程/第1集.mp4", "root/课程/第2集.mp4", "root/课程/第10集.flv"
	]);
	assert.equal(entries[0].name, "第10集.flv");
});

test("playlist navigation stops at boundaries and does not choose an unrelated video", () => {
	const episodes = [{name: "1.mp4", path: "root/1.mp4"}, {name: "2.mp4", path: "root/2.mp4"}];
	assert.equal(playlist.adjacentEpisode(episodes, "root/1.mp4", 1)?.path, "root/2.mp4");
	assert.equal(playlist.adjacentEpisode(episodes, "root/2.mp4", -1)?.path, "root/1.mp4");
	assert.equal(playlist.adjacentEpisode(episodes, "root/1.mp4", -1), undefined);
	assert.equal(playlist.adjacentEpisode(episodes, "root/2.mp4", 1), undefined);
	assert.equal(playlist.adjacentEpisode(episodes, "other/1.mp4", 1), undefined);
});
