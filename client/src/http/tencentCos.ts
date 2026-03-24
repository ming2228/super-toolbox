import defaultInstance from "./defaultInstance.ts";

const BASE_URL = "http://localhost:3000/tencentCos";

function getService() {
	return defaultInstance.post<TencentCos.GetServiceResult>(BASE_URL + "/getService");
}

function fileList(options: {
	bucket: string;
	region: string;
	prefix?: string;
	delimiter?: string;
}) {
	return defaultInstance.get<TencentCos.GetBucketResult>(defaultInstance.formatUri(BASE_URL + "/list", options));
}

/**
 * 获取桶域名
 */
function getBucketDomain(options: {
	bucket: string;
	region: string;
}) {
	return defaultInstance.post<TencentCos.GetBucketDomainResult>(defaultInstance.formatUri(BASE_URL + "/getBucketDomain", options));
}

function getUrl(options: TencentCos.GetObjectUrlParams) {
	return defaultInstance.post<TencentCos.GetObjectUrlResult>(BASE_URL + "/url", options);
}

export default {
	getService,
	fileList,
	getBucketDomain,
	getUrl
};