import axios, {type AxiosInstance, type AxiosRequestConfig} from "axios";

const instance: AxiosInstance = axios.create({
	timeout: 60 * 1000,
	headers: {
		"Content-Type": "application/json"
	}
});

let vaultUnlockHandler: (() => void) | null = null;

export function setVaultUnlockHandler(handler: () => void) {
	vaultUnlockHandler = handler;
}

instance.interceptors.request.use(function (config) {
	// FormData 时删除 Content-Type，让浏览器自动设置 boundary
	if (config.data instanceof FormData) {
		config.headers.set("Content-Type", void 0);
	}
	return config;
}, (error): AppClient.Result => {
	return {
		result: null,
		code: 500,
		success: false,
		message: typeof error === "string" ? error : typeof error.message === "string" ? error.message : "fail"
	};
});

instance.interceptors.response.use(function (response) {
	const data: AppClient.Result = typeof response.data === "object" ? response.data : {
		result: response.data,
		code: 200,
		message: "success"
	};
	
	// 统一处理 vaultLocked 错误
	if (!data.success && data.vaultLocked && vaultUnlockHandler) {
		vaultUnlockHandler();
	}
	
	return data;
}, function (error): AppClient.Result {
	return {
		result: null,
		code: 500,
		success: false,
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

function put<T = any>(uri: string, data?: any, config?: AxiosRequestConfig) {
	return instance.put<T, AppClient.Result<T>>(uri, data, config);
}

function del<T = any>(uri: string, config?: AxiosRequestConfig) {
	return instance.delete<T, AppClient.Result<T>>(uri, config);
}

export default {
	formatUri,
	get,
	post,
	put,
	delete: del
};