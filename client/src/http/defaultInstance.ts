import {attachAccountSession} from "./accountSession.ts";
import axios, {type AxiosInstance, type AxiosRequestConfig, type AxiosResponse} from "axios";

const instance: AxiosInstance = axios.create({
	timeout: 60 * 1000,
	headers: {
		"Content-Type": "application/json"
	}
});

attachAccountSession(instance);
instance.interceptors.request.use(function (config) {
	// FormData 时删除 Content-Type，让浏览器自动设置 boundary
	if (config.data instanceof FormData) {
		config.headers.set("Content-Type", void 0);
	}
	return config;
});

function normalizeResult<T>(data: unknown): AppClient.Result<T> {
	if (typeof data === "object" && data !== null && "code" in data && "message" in data && "success" in data) {
		return data as AppClient.Result<T>;
	}
	return {
		result: data as T,
		code: 200,
		success: true,
		message: "success"
	};
}

function errorResult<T>(error: unknown): AppClient.Result<T> {
	return {
		result: null as T,
		code: 500,
		success: false,
		message: error instanceof Error ? error.message : typeof error === "string" ? error : "fail"
	};
}

async function execute<T>(run: () => Promise<AxiosResponse<T>>): Promise<AppClient.Result<T>> {
	try {
		const response = await run();
		return normalizeResult<T>(response.data);
	} catch (error: unknown) {
		return errorResult<T>(error);
	}
}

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
	const url = formatUri(uri, data);
	return execute(() => instance.get<T>(url, config));
}

function post<T = any>(uri: string, data?: any, config?: AxiosRequestConfig) {
	return execute(() => instance.post<T>(uri, data, config));
}

function put<T = any>(uri: string, data?: any, config?: AxiosRequestConfig) {
	return execute(() => instance.put<T>(uri, data, config));
}

function del<T = any>(uri: string, config?: AxiosRequestConfig) {
	return execute(() => instance.delete<T>(uri, config));
}

function patch<T = any>(uri: string, data?: any, config?: AxiosRequestConfig) {
	return execute(() => instance.patch<T>(uri, data, config));
}

export default {
	formatUri,
	get,
	post,
	put,
	patch,
	delete: del
};
