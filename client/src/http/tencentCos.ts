import axios from "./rawInstance.ts";
import defaultInstance from "./defaultInstance.ts";

import {apiUrl} from "./apiBase.ts";
import type {ImageConvertConfig} from "../utils/cosImageConvert.ts";

import {browserParsing, queue} from "../parsing/dispatch.ts";

const localConvert = queue(() => new Worker(new URL("../parsing/cos.worker.ts", import.meta.url), {type: "module"}), 10_000);
const BASE_URL = apiUrl("/tencentCos");

function listConnections() {
	return defaultInstance.get<TencentCos.CosConnection[]>(BASE_URL + "/connections");
}

function createConnection(data: TencentCos.CosConnectionInput) {
	return defaultInstance.post<TencentCos.CosConnection>(BASE_URL + "/connections", data);
}

function updateConnection(id: string, data: TencentCos.CosConnectionInput) {
	return defaultInstance.put<TencentCos.CosConnection>(BASE_URL + "/connections/" + id, data);
}

function deleteConnection(id: string) {
	return defaultInstance.delete<null>(BASE_URL + "/connections/" + id);
}

/**
 * 获取桶列表
 */
function getService(connectionId: string) {
	return defaultInstance.post<TencentCos.GetServiceResult>(BASE_URL + "/getService", {connectionId});
}

/**
 * 获取文件列表
 */
function fileList(options: TencentCos.GetBucketParams & {connectionId: string; SearchKeyword?: string}) {
	return defaultInstance.post<TencentCos.GetBucketResult>(BASE_URL + "/list", options);
}

/**
 * 获取桶域名
 */
function getBucketDomain(options: TencentCos.GetBucketDomainParams & {connectionId: string}) {
	return defaultInstance.post<TencentCos.GetBucketDomainResult>(BASE_URL + "/getBucketDomain", options);
}

/**
 * 获取文件 url
 */
function getUrl(options: TencentCos.GetObjectUrlParams & {connectionId: string}) {
	return defaultInstance.post<TencentCos.GetObjectUrlResult>(BASE_URL + "/url", options);
}

function getImageConvertConfig() {
	return defaultInstance.get<ImageConvertConfig>(BASE_URL + "/imageConvertConfig");
}

function saveImageConvertConfig(data: Partial<ImageConvertConfig>) {
	return defaultInstance.put<ImageConvertConfig>(BASE_URL + "/imageConvertConfig", data);
}

function canPreviewLocally(file: File, convert: ImageConvertConfig) {
	// libwebp and unsupported input types retain their native conversion path.
	return browserParsing() && (convert.format === "jpeg" || convert.format === "png")
		&& ["image/jpeg", "image/png", "image/webp"].includes(file.type)
		&& file.size <= 24 * 1024 * 1024
		&& /^#[a-f\d]{6}$/i.test(convert.matteColor)
		&& Number.isInteger(convert.jpegQuality) && convert.jpegQuality >= 1 && convert.jpegQuality <= 100;
}

async function previewConvert(file: File, convert: ImageConvertConfig, allowServer?: () => Promise<boolean>): Promise<{ok: true; blob: Blob} | {ok: false; message: string}> {
	if (canPreviewLocally(file, convert)) {
		const blob = await localConvert<Blob | null>({file, config: convert}).catch(() => null);
		if (blob?.size) return {ok: true, blob};
		if (!await allowServer?.()) return {ok: false, message: "本地转换失败，未上传原图"};
	}
	const formData = new FormData();
	formData.append("file", file);
	formData.append("convert", JSON.stringify(convert));
	try {
		const res = await axios.post(BASE_URL + "/previewConvert", formData, {
			responseType: "blob",
			timeout: 60 * 1000
		});
		const contentType = String(res.headers["content-type"] || res.data?.type || "");
		if (contentType.includes("json")) {
			const json = JSON.parse(await res.data.text()) as {code?: number; message?: string};
			if (json.code !== 200) {
				return {ok: false, message: json.message || "预览失败"};
			}
			return {ok: false, message: "预览失败"};
		}
		return {ok: true, blob: res.data};
	} catch (err: unknown) {
		const e = err as {message?: string; response?: {data?: Blob}};
		if (e.response?.data instanceof Blob) {
			try {
				const json = JSON.parse(await e.response.data.text()) as {message?: string};
				return {ok: false, message: json.message || "预览失败"};
			} catch {
				// fall through
			}
		}
		return {ok: false, message: typeof e.message === "string" ? e.message : "预览失败"};
	}
}

/**
 * 上传文件
 */
function uploadFile(params: {
	connectionId: string;
	files: Array<File>;
	Bucket: string;
	Region: string;
	Prefix: string;
	renamePrefix?: string;
	randomName?: boolean;
	overwrite?: boolean;
	urlConfig?: {
		Sign?: boolean;
		Expires?: number;
		UseAccelerate?: boolean;
		Domain?: string;
	};
	convert?: ImageConvertConfig;
}): Promise<AppClient.Result<TencentCos.UploadFileResult & {conflict?: {key: string; name: string}}>> {
	if (!params.files.length) {
		return Promise.resolve({
			code: 500,
			message: "No file uploaded",
			success: false,
			result: {} as TencentCos.UploadFileResult
		});
	}

	const formData = new FormData();
	formData.append("connectionId", params.connectionId);
	formData.append("Bucket", params.Bucket);
	formData.append("Region", params.Region);
	formData.append("Prefix", params.Prefix);
	formData.append("randomName", String(params.randomName !== false));
	if (params.overwrite === true) formData.append("overwrite", "true");
	params.renamePrefix && formData.append("renamePrefix", params.renamePrefix);
	params.urlConfig && formData.append("urlConfig", JSON.stringify(params.urlConfig));
	if (params.convert) {
		formData.append("convert", JSON.stringify(params.convert));
	}

	for (const file of params.files) {
		formData.append("file", file);
	}

	return defaultInstance.post<TencentCos.UploadFileResult & {conflict?: {key: string; name: string}}>(BASE_URL + "/upload", formData);
}

/**
 * 删除文件
 */
function deleteFile(params: TencentCos.DeleteObjectParams & {connectionId: string}) {
	return defaultInstance.post<TencentCos.DeleteObjectResult>(BASE_URL + "/delete", params);
}

/**
 * 创建文件夹
 */
function createFolder(params: {connectionId: string; Bucket: string; Region: string; Key: string}) {
	return defaultInstance.post<TencentCos.PutObjectResult>(BASE_URL + "/createFolder", params);
}

export default {
	listConnections,
	createConnection,
	updateConnection,
	deleteConnection,
	getService,
	fileList,
	getBucketDomain,
	getUrl,
	getImageConvertConfig,
	saveImageConvertConfig,
	canPreviewLocally,
	previewConvert,
	uploadFile,
	deleteFile,
	createFolder
};
