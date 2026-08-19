import {describe, it} from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
	buildConvertedObjectKey,
	convertUploadImage,
	isConvertibleImage,
	originalExtension,
	sourceMatchesConvertFormat,
	targetContentType,
	targetExtension
} from "../src/utils/convertUploadImage.js";
import {
	DEFAULT_IMAGE_CONVERT_CONFIG,
	normalizeImageConvertConfig,
	type ImageConvertConfig
} from "../src/utils/imageConvertConfig.js";

async function rgbaPng(r: number, g: number, b: number, a: number) {
	return sharp({
		create: {width: 2, height: 2, channels: 4, background: {r, g, b, alpha: a}}
	}).png().toBuffer();
}

describe("convertUploadImage helpers", () => {
	it("maps target extension and content type", () => {
		assert.equal(targetExtension("none"), null);
		assert.equal(targetExtension("jpeg"), ".jpg");
		assert.equal(targetExtension("png"), ".png");
		assert.equal(targetExtension("webp"), ".webp");
		assert.equal(targetContentType("jpeg"), "image/jpeg");
		assert.equal(targetContentType("png"), "image/png");
		assert.equal(targetContentType("webp"), "image/webp");
		assert.equal(targetContentType("none"), null);
	});

	it("accepts listed rasters and rejects svg", () => {
		assert.equal(isConvertibleImage("image/png", "a.png"), true);
		assert.equal(isConvertibleImage("image/jpeg", "a.jpg"), true);
		assert.equal(isConvertibleImage("image/svg+xml", "a.svg"), false);
		assert.equal(isConvertibleImage("video/mp4", "a.mp4"), false);
		assert.equal(isConvertibleImage("application/octet-stream", "photo.tiff"), true);
	});

	it("detects when source already matches target format", () => {
		assert.equal(sourceMatchesConvertFormat("image/png", "a.png", "png"), true);
		assert.equal(sourceMatchesConvertFormat("image/jpeg", "a.jpg", "jpeg"), true);
		assert.equal(sourceMatchesConvertFormat("", "photo.JPEG", "jpeg"), true);
		assert.equal(sourceMatchesConvertFormat("image/png", "a.png", "webp"), false);
		assert.equal(sourceMatchesConvertFormat("image/gif", "a.gif", "png"), false);
		assert.equal(sourceMatchesConvertFormat("image/png", "a.png", "none"), false);
	});
});

describe("convertUploadImage", () => {
	it("skips when format is none or type is not convertible", async () => {
		const png = await rgbaPng(255, 0, 0, 1);
		const skippedNone = await convertUploadImage({
			body: png,
			mime: "image/png",
			originalName: "a.png",
			convert: DEFAULT_IMAGE_CONVERT_CONFIG
		});
		assert.equal(skippedNone.skipped, true);
		if (skippedNone.skipped) assert.equal(skippedNone.body, png);

		const txt = Buffer.from("hello");
		const skippedTxt = await convertUploadImage({
			body: txt,
			mime: "text/plain",
			originalName: "a.txt",
			convert: {...DEFAULT_IMAGE_CONVERT_CONFIG, format: "jpeg"}
		});
		assert.equal(skippedTxt.skipped, true);
	});

	it("flattens transparent png to jpeg with matte and drops alpha", async () => {
		const png = await rgbaPng(255, 0, 0, 0);
		const convert: ImageConvertConfig = {
			...DEFAULT_IMAGE_CONVERT_CONFIG,
			format: "jpeg",
			jpegQuality: 100,
			matteColor: "#0000ff"
		};
		const out = await convertUploadImage({
			body: png,
			mime: "image/png",
			originalName: "a.png",
			convert
		});
		assert.equal(out.skipped, false);
		if (out.skipped) return;
		assert.equal(out.ext, ".jpg");
		assert.equal(out.contentType, "image/jpeg");
		const meta = await sharp(out.body).metadata();
		assert.equal(meta.format, "jpeg");
		assert.notEqual(meta.hasAlpha, true);
		const {data} = await sharp(out.body).raw().toBuffer({resolveWithObject: true});
		assert.ok(data[2] > data[0] && data[2] > data[1]);
	});

	it("keeps alpha for lossless webp", async () => {
		const png = await rgbaPng(0, 255, 0, 0);
		const out = await convertUploadImage({
			body: png,
			mime: "image/png",
			originalName: "a.png",
			convert: {...DEFAULT_IMAGE_CONVERT_CONFIG, format: "webp", webpLossless: true}
		});
		assert.equal(out.skipped, false);
		if (out.skipped) return;
		assert.equal(out.ext, ".webp");
		const meta = await sharp(out.body).metadata();
		assert.equal(meta.format, "webp");
		assert.equal(meta.hasAlpha, true);
	});

	it("skips when source format already matches the target", async () => {
		const png = await rgbaPng(0, 0, 255, 1);
		const pngOut = await convertUploadImage({
			body: png,
			mime: "image/png",
			originalName: "a.png",
			convert: {...DEFAULT_IMAGE_CONVERT_CONFIG, format: "png"}
		});
		assert.equal(pngOut.skipped, true);
		if (pngOut.skipped) assert.equal(pngOut.body, png);

		const jpeg = await sharp({
			create: {width: 2, height: 2, channels: 3, background: {r: 1, g: 2, b: 3}}
		}).jpeg().toBuffer();
		const jpegOut = await convertUploadImage({
			body: jpeg,
			mime: "image/jpeg",
			originalName: "a.jpg",
			convert: {...DEFAULT_IMAGE_CONVERT_CONFIG, format: "jpeg", jpegQuality: 50}
		});
		assert.equal(jpegOut.skipped, true);
		if (jpegOut.skipped) assert.equal(jpegOut.body, jpeg);
	});

	it("writes gif as a single png frame", async () => {
		const gif = await sharp({
			create: {width: 1, height: 1, channels: 3, background: {r: 1, g: 2, b: 3}}
		}).gif().toBuffer();
		const gifOut = await convertUploadImage({
			body: gif,
			mime: "image/gif",
			originalName: "a.gif",
			convert: {...DEFAULT_IMAGE_CONVERT_CONFIG, format: "png"}
		});
		assert.equal(gifOut.skipped, false);
		if (!gifOut.skipped) {
			const meta = await sharp(gifOut.body).metadata();
			assert.equal(meta.format, "png");
			assert.equal(meta.pages == null || meta.pages === 1, true);
		}
	});
});

describe("upload convert prepare", () => {
	it("originalExtension keeps leading dot", () => {
		assert.equal(originalExtension("a.PNG"), ".PNG");
		assert.equal(originalExtension("noext"), ".noext");
	});

	it("invalid convert JSON normalizes to none", () => {
		assert.equal(normalizeImageConvertConfig(undefined).format, "none");
		let parsed: unknown = null;
		try {
			parsed = JSON.parse("{");
		} catch {
			parsed = null;
		}
		assert.equal(normalizeImageConvertConfig(parsed).format, "none");
	});

	it("buildConvertedObjectKey uses converted ext", () => {
		const key = buildConvertedObjectKey("folder/", "pre", ".jpg");
		assert.match(key, /^folder\/pre_\d+_[A-Za-z0-9]{8}\.jpg$/);
	});
});
