import {it} from "node:test";
import assert from "node:assert/strict";
import {ConversionPreview, CosPreviewQueue, freezeUploadBatch, originalPreview, UploadDefaults} from "./cosPreview.ts";
import {ConvertedImages, DEFAULT_IMAGE_CONVERT_CONFIG} from "./cosImageConvert.ts";
import {setImmediate} from "node:timers/promises";

it("ignores late upload defaults after edits, close and reopen", () => {
	const defaults = new UploadDefaults();
	const first = defaults.open();
	assert.equal(first.acceptConfig(), true);
	defaults.editDomain();
	assert.equal(first.acceptDomain(), false);
	assert.equal(first.active(), true); // Still populate the list.
	assert.equal(first.acceptConfig(), true);
	defaults.close();
	assert.equal(first.active(), false);
	const second = defaults.open();
	assert.equal(first.acceptConfig(), false);
	const saved = defaults.editConfig();
	assert.equal(second.acceptConfig(), false);
	assert.equal(second.acceptDomain(), true);
	const latestSaved = defaults.editConfig();
	saved();
	defaults.close();
	const third = defaults.open();
	assert.equal(second.active(), false);
	assert.equal(second.acceptDomain(), false);
	assert.equal(third.acceptConfig(), false);
	latestSaved();
	assert.equal(defaults.open().acceptConfig(), true);
});

it("freezes defaults for the entire upload without blocking the domain list or the next dialog", () => {
	const defaults = new UploadDefaults();
	const session = defaults.open();
	defaults.freezeDefaults();
	assert.equal(session.acceptConfig(), false);
	assert.equal(session.acceptDomain(), false);
	assert.equal(session.active(), true);
	defaults.close();
	const next = defaults.open();
	assert.equal(next.acceptConfig(), true);
	assert.equal(next.acceptDomain(), true);
});

it("keeps queued image settings in sync with the request while thumbnails finish", () => {
	const first = {id:"a", convert:{...DEFAULT_IMAGE_CONVERT_CONFIG}, convertCustomized:false, preview:""};
	const second = {...first, id:"b", convert:{...first.convert, format:"jpeg" as const}, convertCustomized:true};
	const batch = freezeUploadBatch([first, second]);
	second.convert.jpegQuality = 60;
	const later = {...first, id:"c"};
	const displayed = batch.syncSettings([
		{...first, convert:{...first.convert, format:"png"}},
		{...second, convertCustomized:false, preview:"blob:b"},
		later
	]);
	assert.equal(batch.files[0].convert.format, "none");
	assert.equal(batch.files[1].convert.jpegQuality, 100);
	assert.deepEqual(displayed, [batch.files[0], {...batch.files[1], preview:"blob:b"}, later]);
});

it("discards stale conversion results after file changes, resets and global updates", () => {
	const preview = new ConversionPreview();
	const first = preview.start({id:"a", convertCustomized:false});
	assert.equal(preview.invalidate("b"), false);
	assert.equal(first(), true);
	assert.equal(preview.invalidate("a"), true);
	assert.equal(first(), false);

	const customized = preview.start({id:"a", convertCustomized:true});
	assert.equal(preview.invalidate(), false);
	assert.equal(customized(), true);
	assert.equal(preview.invalidate("a"), true);
	assert.equal(customized(), false);

	const inherited = preview.start({id:"a", convertCustomized:false});
	assert.equal(preview.invalidate(), true);
	const retry = preview.start({id:"a", convertCustomized:false});
	assert.equal(inherited(), false);
	assert.equal(retry(), true);
	const replacement = preview.start({id:"a", convertCustomized:false});
	assert.equal(retry(), false);
	preview.clear();
	assert.equal(replacement(), false);
});

it("resolves the original by file id when the conversion finishes before the thumbnail", async () => {
	let files = [{id:"a", preview:"other"}, {id:"b", preview:""}];
	const selected = files[1];
	const queue = new CosPreviewQueue((id, preview) => {
		files = files.map(file => file.id === id ? {...file, preview} : file);
	}, async () => "10×10");
	queue.add(selected.id, new File(["b"], "photo"), "image");
	assert.equal(originalPreview(files, selected.id), null);
	await setImmediate();
	assert.match(originalPreview(files, selected.id)!, /^blob:/);
	assert.equal(originalPreview(files, null), null);
	queue.clear();
	assert.equal(originalPreview([], selected.id), null);
});

it("shares three slots, skips removed items and releases failed or closed previews", async t => {
	const revoked = t.mock.method(URL, "revokeObjectURL");
	const reads: Array<(size:string) => void> = [];
	const ready:string[] = [];
	const queue = new CosPreviewQueue(id => ready.push(id), (_url, _type, signal) =>
		new Promise(resolve => {
			reads.push(resolve);
			signal.addEventListener("abort", () => resolve(""));
		}));
	for (let i = 0; i < 6; i++) queue.add(String(i), new File(["a"], "photo"), "image");
	assert.equal(reads.length, 3);
	queue.remove("3");
	reads[1]("10×10");
	await setImmediate();
	assert.deepEqual(ready, ["1"]);
	assert.equal(reads.length, 4);
	reads[0]("");
	reads[3]("20×20");
	await setImmediate();
	assert.deepEqual(ready, ["1", "4"]);
	assert.equal(revoked.mock.callCount(), 1);
	queue.clear();
	await setImmediate();
	assert.equal(revoked.mock.callCount(), 5);
	assert.equal(new Set(revoked.mock.calls.map(c => c.arguments[0])).size, 5);
	assert.deepEqual(ready, ["1", "4"]);
});

it("reuses the exact preview on upload only for the same source and settings", () => {
	const images = new ConvertedImages();
	const file = new File(["12345678"], "demo.图.PNG");
	const config = {...DEFAULT_IMAGE_CONVERT_CONFIG, format: "jpeg" as const};
	const preview = new Blob(["bytes"], {type: "image/jpeg"});
	images.put(file, config, preview);
	const prepared = images.upload(file, {...config});
	assert.equal(prepared.files[0].name, "demo.图.jpg");
	assert.equal(prepared.files[0].size, preview.size);
	assert.equal(prepared.convert.format, "none");
	assert.equal(images.upload(file, {...config, jpegQuality: 10}).files[0], file);
	assert.equal(images.get(new File(["other"], file.name), config), undefined);
	images.clear();
	assert.equal(images.get(file, config), undefined);
	images.put(file, config, new Blob(["large JPEG"], {type: "image/jpeg"}));
	assert.equal(images.upload(file, config).files[0], file);
	images.put(file, config, new Blob(["not jpeg"], {type: "image/png"}));
	assert.equal(images.get(file, config), undefined);
});
