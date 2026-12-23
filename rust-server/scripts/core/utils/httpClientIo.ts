import {apifoxDecode, apifoxEncode} from "./httpClientCodecApifox.js";
import {nativeDecode, nativeEncode} from "./httpClientCodecNative.js";
import {openapiDecode, openapiEncode} from "./httpClientCodecOpenapi.js";
import {postmanDecode, postmanEncode} from "./httpClientCodecPostman.js";
import {stopHttpMock} from "../../storage/native.js";
import {
	collectionToPortable,
	environmentToPortable,
	writePortableBundle,
	type HttpZipDecision,
	type PortableBundle,
	type PortableFolder
} from "./httpClientPortable.js";
import {listCollections, listEnvironments} from "./httpClientStore.js";
import {httpIoError, readImportBytes, writeEncryptedZip} from "../../storage/native.js";
import {requireVaultUnlocked} from "./vaultService.js";

export type HttpIoPlatform = "native" | "postman" | "apifox" | "openapi";
export type HttpZipPreviewItem = {name: string; conflict: boolean};
export type {HttpZipAction, HttpZipDecision} from "./httpClientPortable.js";
export {
	fetchSpringBootSwagger,
	previewFromUrl,
	importFromUrl,
	refreshFromUrl,
	previewSwaggerPrune,
	pruneSwaggerOrphans,
	normalizeSwaggerOrigin
} from "./httpClientSwaggerFetch.js";
export type {SwaggerOrphanRequest, SwaggerFetchAuth} from "./httpClientSwaggerFetch.js";

function stripNative(bundle: PortableBundle): void {
	for (const col of bundle.collections) {
		delete col.native;
		col.headers = [];
		const walk = (folder: PortableFolder) => {
			delete folder.native;
			folder.headers = [];
			for (const r of folder.requests) delete r.native;
			for (const f of folder.folders) walk(f);
		};
		for (const r of col.requests) delete r.native;
		for (const f of col.folders) walk(f);
	}
}

function encodeBundle(platform: HttpIoPlatform, bundle: PortableBundle): {name: string; text: string}[] {
	if (platform === "native") return nativeEncode(bundle);
	if (platform === "postman") return postmanEncode(bundle);
	if (platform === "openapi") return openapiEncode(bundle);
	if (platform === "apifox") return apifoxEncode(bundle);
	throw httpIoError(400, "不支持的平台");
}

function decodeBundle(platform: HttpIoPlatform, files: {filename: string; text: string}[]): PortableBundle {
	if (platform === "native") return nativeDecode(files);
	if (platform === "postman") return postmanDecode(files);
	if (platform === "openapi") return openapiDecode(files);
	if (platform === "apifox") return apifoxDecode(files);
	throw httpIoError(400, "不支持的平台");
}

function requireNativePassword(password: string, platform: HttpIoPlatform): void {
	if (platform === "native" && (!password || password.length < 6)) {
		throw httpIoError(400, "密码长度不能少于 6 位");
	}
}

export async function exportHttpClientZip(opts: {
	collectionIds: string[];
	environmentIds: string[];
	password: string;
	platform?: HttpIoPlatform;
}): Promise<Uint8Array> {
	if (!opts.password || opts.password.length < 6) {
		throw httpIoError(400, "密码长度不能少于 6 位");
	}
	requireVaultUnlocked();
	const platform = opts.platform ?? "native";
	const bundle: PortableBundle = {
		collections: [...new Set(opts.collectionIds)].map(collectionToPortable),
		environments:
			platform === "openapi" ? [] : [...new Set(opts.environmentIds)].map(environmentToPortable)
	};
	if (platform !== "native") {
		stripNative(bundle);
	}
	const files = encodeBundle(platform, bundle);
	return writeEncryptedZip(files, opts.password);
}

export async function previewHttpClientZip(
	bytes: Uint8Array,
	password: string,
	platform?: HttpIoPlatform
): Promise<{collections: HttpZipPreviewItem[]; environments: HttpZipPreviewItem[]}> {
	const resolved = platform ?? "native";
	requireNativePassword(password, resolved);
	const files = await readImportBytes(bytes, password);
	const bundle = decodeBundle(resolved, files);
	const collectionNames = new Set(listCollections().map((c) => c.name));
	const environmentNames = new Set(listEnvironments().map((e) => e.name));
	return {
		collections: bundle.collections.map((c) => ({
			name: c.name,
			conflict: collectionNames.has(c.name)
		})),
		environments: bundle.environments.map((e) => ({
			name: e.name,
			conflict: environmentNames.has(e.name)
		}))
	};
}

export async function importHttpClientZip(
	bytes: Uint8Array,
	password: string,
	decisions: HttpZipDecision[],
	platform?: HttpIoPlatform
): Promise<void> {
	const resolved = platform ?? "native";
	requireNativePassword(password, resolved);
	requireVaultUnlocked();
	const files = await readImportBytes(bytes, password);
	const bundle = decodeBundle(resolved, files);
	const overwriteNames = new Set(
		decisions
			.filter((d) => d.kind === "collection" && d.action === "overwrite")
			.map((d) => d.name)
	);
	for (const col of listCollections()) {
		if (overwriteNames.has(col.name)) await stopHttpMock(col.id);
	}
	writePortableBundle(bundle, decisions);
}
