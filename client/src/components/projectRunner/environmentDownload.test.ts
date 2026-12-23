import assert from "node:assert/strict";
import {it} from "node:test";
import http from "../../http/defaultInstance.ts";
import {envApi} from "../../http/runnerEnvironment.ts";
import {downloadHost, mavenReleases, selectRelease} from "./EnvironmentDialog.tsx";
import {bytes} from "./EnvironmentManager.tsx";

const first = {source: "a", host: "a.test", label: "A", versions: ["21.0.10", "21.0.9"]};
const second = {source: "b", host: "b.test", label: "B", versions: ["21.0.8", "21.0.7"]};

it("keeps a compatible source and defaults to the first concrete release in server order", () => {
	const sources = [first, second];
	assert.deepEqual(selectRelease(sources), {source: first, version: "21.0.10"});
	assert.deepEqual(selectRelease(sources, "b"), {source: second, version: "21.0.8"});
	assert.deepEqual(selectRelease(sources, "b", "21.0.7"), {source: second, version: "21.0.7"});
	assert.deepEqual(selectRelease([first], "b", "21.0.7"), {source: first, version: "21.0.10"});
	assert.deepEqual(selectRelease(undefined, "b", "21.0.7"), {source: undefined, version: undefined});
	assert.deepEqual(selectRelease([]), {source: undefined, version: undefined});
});

it("sorts stable Maven series and patches numerically while preserving compatible source order", () => {
	const catalog = [
		{...first, versions: ["3.9.8", "3.10.9", "3.10.10", "3.10.9", "3.10.11-rc1"]},
		{...second, versions: ["4.0.0-rc-5", "3.10.7", "3.1.0"]},
	];
	const {seriesList, series, sources} = mavenReleases(catalog);
	assert.deepEqual(seriesList, ["3.10", "3.9", "3.1"]);
	assert.equal(series, "3.10");
	assert.deepEqual(sources.map(source => source.source), ["a", "b"]);
	assert.deepEqual(sources[0].versions, ["3.10.10", "3.10.9"]);
	assert.equal(selectRelease(sources, "b").version, "3.10.7");
	assert.equal(mavenReleases([...catalog].reverse()).latest, "a");
	assert.equal(mavenReleases([first, {...second, versions: first.versions}]).latest, "a");
	const older = mavenReleases(catalog, "3.1");
	assert.deepEqual(older.sources, [{...second, versions: ["3.1.0"]}]);
	assert.equal(selectRelease(older.sources, "a", "3.10.9").version, "3.1.0");
	assert.equal(mavenReleases(catalog, "3.8").series, "3.10");
	assert.deepEqual(mavenReleases([{...first, versions: ["4.0.0-beta", "3.9"]}]),
		{seriesList: [], series: undefined, sources: [], latest: undefined});
});

it("shows Apache's archive host only for the selected archived release", () => {
	const apache = {source: "apache", label: "Apache", host: "dlcdn.apache.org",
		versions: ["3.9.16", "3.9.9"], archiveVersions: ["3.9.9"]};
	const [source] = mavenReleases([apache]).sources;
	assert.equal(downloadHost(source, "3.9.16"), apache.host);
	assert.equal(downloadHost(source, "3.9.9"), "archive.apache.org");
	assert.equal(downloadHost(first, "21.0.9"), first.host);
});

it("queries all Maven series and sends only the chosen source and release on failure", async t => {
	const calls: unknown[] = [];
	t.mock.method(http, "post", async (path: string, body: unknown) => {
		assert.equal(path, "/projectRunner/environment");
		calls.push(body);
		return {success: false, message: "源暂时不可用"};
	});
	await envApi.versions("maven", "");
	const result = await envApi.download("maven", "central", "3.9.16");
	assert.equal(result.success, false);
	assert.deepEqual(calls, [
		{action: "versions", kind: "maven", version: ""},
		{action: "download", kind: "maven", source: "central", version: "3.9.16"},
	]);
});

it("uses decimal transfer units for bytes and bytes per second", () => {
	assert.equal(bytes(800), "800 B");
	assert.equal(bytes(10_000), "10.0 KB");
	assert.equal(bytes(1_000_000), "1.0 MB");
	assert.equal(bytes(12_500_000), "12.5 MB");
});
