import defaultInstance from "./defaultInstance.ts";

import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/tencentCos");

/**
 * 获取桶列表
 */
function getService() {
	return defaultInstance.post<TencentCos.GetServiceResult>(BASE_URL + "/getService");
}

/**
 * 获取文件列表
 * @param options
 */
function fileList(options: TencentCos.GetBucketParams & { SearchKeyword?: string }) {
	return defaultInstance.post<TencentCos.GetBucketResult>(BASE_URL + "/list", options);
}

/**
 * 获取桶域名
 */
function getBucketDomain(options: TencentCos.GetBucketDomainParams) {
	return defaultInstance.post<TencentCos.GetBucketDomainResult>(BASE_URL + "/getBucketDomain", options);
}

/**
 * 获取文件 url
 * @param options
 */
function getUrl(options: TencentCos.GetObjectUrlParams) {
	return defaultInstance.post<TencentCos.GetObjectUrlResult>(BASE_URL + "/url", options);
}

/**
 * 上传文件
 * @param params
 */
function uploadFile(params: {
	files: Array<File>;
	Bucket: string;
	Region: string;
	Prefix: string;
	renamePrefix?: string;
	/**
	 * 生成url配置
	 */
	urlConfig?: {
		Sign?: boolean;
		Expires?: number;
		UseAccelerate?: boolean;
		Domain?: string;
	}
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
 * @param params
 */
function deleteFile(params: TencentCos.DeleteObjectParams) {
	return defaultInstance.post<TencentCos.DeleteObjectResult>(BASE_URL + "/delete", params);
}

/**
 * 创建文件夹
 * @param params
 */
function createFolder(params: { Bucket: string; Region: string; Key: string }) {
	return defaultInstance.post<TencentCos.PutObjectResult>(BASE_URL + "/createFolder", params);
}

export default {
	getService,
	fileList,
	getBucketDomain,
	getUrl,
	uploadFile,
	deleteFile,
	createFolder
};