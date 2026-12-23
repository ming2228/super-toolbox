import {apiUrl} from "./apiBase.ts";
import defaultInstance from "./defaultInstance.ts";

const BASE = apiUrl("/appDownloads");

export type DownloadRecord = {
	id: number;
	name: string;
	path: string;
	size: number;
	createdAt: number;
	kind: "export" | "download" | "batch" | "image";
};

export type DownloadPage = {
	directory: string;
	records: DownloadRecord[];
	cursor: number;
};

export default {
	directory: () => defaultInstance.get<{directory: string}>(BASE + "/directory"),
	list: (after?: number) => defaultInstance.get<DownloadPage>(BASE, after === undefined ? undefined : {after}),
	open: (id: number) => defaultInstance.post(BASE + "/open", {id}),
	reveal: (id: number) => defaultInstance.post(BASE + "/reveal", {id}),
	clear: () => defaultInstance.delete(BASE),
};
