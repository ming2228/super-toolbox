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
	hasMore?: boolean;
};

export default {
	directory: () => defaultInstance.get<{directory: string}>(BASE + "/directory"),
	list: (query?: number | {limit: number; after?: number; before?: number}) =>
		defaultInstance.get<DownloadPage>(BASE, typeof query === "number" ? {after: query} : query),
	open: (id: number) => defaultInstance.post(BASE + "/open", {id}),
	reveal: (id: number) => defaultInstance.post(BASE + "/reveal", {id}),
	clear: () => defaultInstance.delete<{cursor: number}>(BASE + "?cursor=1"),
};
