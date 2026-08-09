import defaultInstance from "./defaultInstance.ts";

import {apiUrl} from "./apiBase.ts";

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
	urlConfig?: {
		Sign?: boolean;
		Expires?: number;
		UseAccelerate?: boolean;
		Domain?: string;
	};
}): Promise<AppClient.Result<TencentCos.UploadFileResult>> {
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
	params.renamePrefix && formData.append("renamePrefix", params.renamePrefix);
	params.urlConfig && formData.append("urlConfig", JSON.stringify(params.urlConfig));

	for (const file of params.files) {
		formData.append("file", file);
	}

	return defaultInstance.post<TencentCos.UploadFileResult>(BASE_URL + "/upload", formData);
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
	uploadFile,
	deleteFile,
	createFolder
};
