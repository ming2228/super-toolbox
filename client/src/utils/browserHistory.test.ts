import {test} from "node:test";
import assert from "node:assert/strict";
import {createBrowserHistory, playbackLinkValidity} from "./browserHistory.ts";

function storage() {
	const values = new Map<string, string>();
	return {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => { values.set(key, value); }
	};
}

const video = {contentMd5: "a".repeat(32), lastPath: "files/lesson.mp4", position: 27, duration: 90, hasCover: false};

test("playback history persists in one browser and is isolated by browser and share", () => {
	const disk = storage();
	const first = createBrowserHistory(disk);
	first.savePlayback("one", video);
	assert.equal(createBrowserHistory(disk).listPlayback("one")[0]?.position, 27);
	assert.deepEqual(first.listPlayback("two"), []);
	assert.deepEqual(createBrowserHistory(storage()).listPlayback("one"), []);
});

test("shared metadata never supplies personal playback position; content identity retains local progress after rename", () => {
	const history = createBrowserHistory(storage());
	assert.equal(history.withPlayback("one", video).position, 0);
	history.savePlayback("one", {...video, position: 12});
	const renamed = history.withPlayback("one", {...video, lastPath: "files/renamed.mp4"});
	assert.equal(renamed.position, 12);
	history.savePlayback("one", renamed);
	assert.deepEqual(history.listPlayback("one").map(item => item.lastPath), ["files/renamed.mp4"]);
	assert.equal(history.withPlayback("one", {...video, contentMd5: "b".repeat(32)}).position, 0);
});

test("recent playback is ordered by latest activity and replaces an entry for the same file", () => {
	const history = createBrowserHistory(storage());
	history.savePlayback("one", video);
	history.savePlayback("one", {...video, contentMd5: "b".repeat(32), lastPath: "files/second.mp4"});
	history.savePlayback("one", {...video, position: 50});
	assert.deepEqual(history.listPlayback("one").map(item => item.position), [50, 27]);
});

test("expired shares and missing files are removed, while temporary failures keep browser history", async () => {
	const history = createBrowserHistory(storage());
	for (const [index, name] of ["closed", "missing", "expired", "directory", "offline", "busy", "valid"].entries()) {
		history.savePlayback("one", {...video, contentMd5: String(index).repeat(32), lastPath: name});
	}
	await history.prunePlayback("one", async item => {
		if (item.lastPath === "offline") throw new Error("offline");
		return {closed: "invalid", missing: "invalid", expired: "invalid", directory: "invalid", busy: "unknown", valid: "valid"}[item.lastPath] as "invalid" | "unknown" | "valid";
	});
	assert.deepEqual(history.listPlayback("one").map(item => item.lastPath).sort(), ["busy", "offline", "valid"]);
	assert.deepEqual(createBrowserHistory(storage()).listPlayback("one"), []);
});

test("only definitive missing or disabled shares and non-video targets invalidate playback links", () => {
	for (const code of [403, 404, 410]) assert.equal(playbackLinkValidity({code}), "invalid");
	for (const code of [408, 429, 500, 503]) assert.equal(playbackLinkValidity({code}), "unknown");
	assert.equal(playbackLinkValidity({code: 200, result: {type: "file", isVideo: true}}), "valid");
	assert.equal(playbackLinkValidity({code: 200, result: {type: "file", isVideo: false}}), "invalid");
	assert.equal(playbackLinkValidity({code: 200, result: {}}), "invalid");
});

test("a delayed invalid-link check cannot delete a newly refreshed playback record", async () => {
	const history = createBrowserHistory(storage());
	history.savePlayback("one", video);
	let finish!: (value: "invalid") => void;
	const pending = history.prunePlayback("one", () => new Promise(resolve => { finish = resolve; }));
	history.savePlayback("one", {...video, lastPath: "files/new.mp4", position: 40});
	finish("invalid");
	await pending;
	assert.equal(history.listPlayback("one")[0]?.lastPath, "files/new.mp4");
});

test("document progress restores locally and remains independent from other browsers", () => {
	const disk = storage();
	const history = createBrowserHistory(disk);
	const input = {contentMd5: "c".repeat(32), fileName: "book.pdf", docType: "pdf" as const, pageNumber: 7, numPages: 20, zoom: 1.5, scrollRatio: 0.3};
	history.saveReading(input);
	assert.equal(createBrowserHistory(disk).getReading(input.contentMd5)?.pageNumber, 7);
	assert.equal(createBrowserHistory(disk).getReading(input.contentMd5)?.scrollRatio, 0.3);
	assert.equal(createBrowserHistory(storage()).getReading(input.contentMd5), null);
});

test("corrupt or unavailable browser storage does not break playback or reading", () => {
	for (const disk of [{getItem: () => "{broken", setItem: () => {}}, {getItem: () => {throw new Error("denied");}, setItem: () => {throw new Error("quota");}}]) {
		const history = createBrowserHistory(disk);
		assert.deepEqual(history.listPlayback("one"), []);
		assert.equal(history.getReading("c".repeat(32)), null);
		assert.doesNotThrow(() => history.savePlayback("one", video));
	}
});
