import http from "./defaultInstance.ts";

export type ServerSettings = {
	desktop: boolean;
	webEnabled: boolean;
	lanEnabled: boolean;
	addresses: string[];
};

const path = "/serverSettings";
export const getServerSettings = () => http.get<ServerSettings>(path);
export const setServerSettings = (patch: {webEnabled: boolean} | {lanEnabled: boolean}) =>
	http.put<ServerSettings>(path, patch, {headers: {"X-Super-Toolbox-Server-Settings": "1"}});
