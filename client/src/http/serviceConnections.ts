import http from "./defaultInstance.ts";

export type ServiceAddress = {name: string; url: string};
export type ServiceConnection = ServiceAddress & {id: string};

const path = "/serviceConnections";

async function unwrap<T>(request: Promise<AppClient.Result<T>>) {
	const response = await request;
	if (!response.success) throw new Error(response.message || "服务连接操作失败");
	return response.result;
}

export const getConnections = () => unwrap(http.get<ServiceConnection[]>(path));
export const createConnection = (data: ServiceAddress) => unwrap(http.post<ServiceConnection>(path, data));
export const updateConnection = (id: string, data: ServiceAddress) =>
	unwrap(http.put<ServiceConnection>(path + "/" + encodeURIComponent(id), data));
export const deleteConnection = (id: string) => unwrap(http.delete<null>(path + "/" + encodeURIComponent(id)));
export const testConnection = (url: string) => unwrap(http.post<{url: string}>(path + "/test", {url}));
