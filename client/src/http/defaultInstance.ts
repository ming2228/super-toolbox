import axios, {type AxiosInstance, type AxiosRequestConfig} from "axios";

const instance: AxiosInstance = axios.create({
	timeout: 60 * 1000,
	headers: {
		"Content-Type": "application/json"
	}
});

instance.interceptors.request.use(function (config) {
	console.log("axiosConfig", config);
	return config;
}, (error): AppClient.Result => {
	return {
		result: null,
		code: 500,
		message: typeof error === "string" ? error : typeof error.message === "string" ? error.message : "fail"
	};
});

instance.interceptors.response.use(function (response) {
	console.log("axiosResponse", response);
	return response;
}, function (error): AppClient.Result {
	console.log("axiosResponseError", error);
	return {
		result: null,
		code: 500,
		message: typeof error === "string" ? error : typeof error.message === "string" ? error.message : "fail"
	};
});

function formatUri(uri: string, data: any) {
	if (data === null || data === void 0) {
		return uri;
	}

	if (typeof data === "string") {
		return uri + data;
	}

	let queryParams = "";

	if (typeof data === "object") {
		Object.keys(data).forEach(key => {
			queryParams += `${queryParams ? "&" : "?"}${key}=${encodeURIComponent(data[key])}`;
		});
	}

	return uri + queryParams;
}

function get<T = any>(uri: string, data?: any, config?: AxiosRequestConfig) {
	return instance.get<T, AppClient.Result<T>>(formatUri(uri, data), config);
}

function post<T = any>(uri: string, data?: any, config?: AxiosRequestConfig) {
	return instance.post<T, AppClient.Result<T>>(uri, data, config);
}

export default {
	formatUri,
	get,
	post
};