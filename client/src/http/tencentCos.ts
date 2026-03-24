import defaultInstance from "./defaultInstance.ts";

const BASE_URL = "http://localhost:3000/tencentCos";

function getService() {
	return defaultInstance.post(BASE_URL + "/getService");
}

function fileList(options: {
	bucket: string;
	region: string;
	prefix: string;
}) {
	return defaultInstance.get(defaultInstance.formatUri(BASE_URL + "/list",options));
}

export default {
	getService,
	fileList
};