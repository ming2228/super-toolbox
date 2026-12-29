import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/dataShare");

export const SHARE_CATEGORIES = ["json", "sql", "redis", "cos", "mysql", "http"] as const;
export type ShareCategory = (typeof SHARE_CATEGORIES)[number];

export type ShareEnvelope = {
	format: "super-toolbox-share" | "node-tools-share";
	innerVersion: number;
	ciphertext: string;
};

export type ShareAction = "create" | "skip" | "overwrite" | "rename";

export type ShareDecision = {
	kind: ShareCategory;
	sourceId: string;
	action: ShareAction;
	suffix?: string;
};

export type SharePreviewItem = {
	kind: ShareCategory;
	sourceId: string;
	name: string;
	conflict: boolean;
	summary?: string;
};

function exportShare(body: {
	categories: ShareCategory[];
	shareKey: string;
	confirmShareKey: string;
}) {
	return defaultInstance.post<ShareEnvelope>(BASE + "/export", body);
}

function previewShare(body: {envelope: ShareEnvelope; shareKey: string}) {
	return defaultInstance.post<{items: SharePreviewItem[]; importReceipt?: string}>(BASE + "/preview?receipt=1", body);
}

function cancelShare(importReceipt: string) {
	return defaultInstance.post<null>(BASE + "/cancel", {importReceipt});
}

function commitShare(body: ({envelope: ShareEnvelope} | {importReceipt: string}) & {
	shareKey: string;
	decisions: ShareDecision[];
}) {
	return defaultInstance.post<null>(BASE + "/commit", body);
}

export default {
	exportShare,
	previewShare,
	cancelShare,
	commitShare
};
