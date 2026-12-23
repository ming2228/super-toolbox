import {saveRequestTabs} from "../components/httpClient/requestTabs.ts";
import {useEffect, useEffectEvent} from "react";
import type {ShareAction, ShareCategory, ShareDecision, SharePreviewItem} from "../http/dataShare.ts";

const eventName = "data-import-success";

export function rowKey(item: Pick<SharePreviewItem, "kind" | "sourceId">) {
	return item.kind + ":" + item.sourceId;
}

export function canRename(item: SharePreviewItem) {
	return item.conflict && item.kind !== "http";
}

export function initialImportActions(items: SharePreviewItem[]) {
	const actions: Record<string, ShareAction> = {};
	for (const item of items) actions[rowKey(item)] = item.conflict ? "skip" : "create";
	return actions;
}

export function applyBatchRename(items: SharePreviewItem[], actions: Record<string, ShareAction>) {
	const next = {...actions};
	for (const item of items) {
		if (canRename(item)) next[rowKey(item)] = "rename";
	}
	return next;
}

export type DataImportDetail = {
	categories: ShareCategory[];
	// Source IDs in a backup are not the local IDs of overwritten items.
	overwritten: Partial<Record<ShareCategory, string[]>>;
};

export function emitDataImportSuccess(decisions: ShareDecision[], preview: SharePreviewItem[]) {
	const changed = decisions.filter(({action}) => action !== "skip");
	if (!changed.length) return;
	const names = new Map(preview.map(item => [rowKey(item), item.name]));
	const overwritten: DataImportDetail["overwritten"] = {};
	for (const {kind, sourceId, action} of changed) {
		if (action !== "overwrite") continue;
		const name = names.get(rowKey({kind, sourceId}));
		if (name !== undefined) (overwritten[kind] ??= []).push(name);
	}
	const categories = [...new Set(changed.map(({kind}) => kind))];
	if (categories.includes("http")) saveRequestTabs({keys: [], activeKey: null});
	window.dispatchEvent(new CustomEvent<DataImportDetail>(eventName, {detail: {categories, overwritten}}));
}

type Listener = (detail: DataImportDetail) => void;

export function subscribeDataImport(category: ShareCategory, listener: Listener) {
	const handle = (event: Event) => {
		const detail = (event as CustomEvent<DataImportDetail>).detail;
		if (detail?.categories.includes(category)) listener(detail);
	};
	window.addEventListener(eventName, handle);
	return () => window.removeEventListener(eventName, handle);
}

export function useDataImportSuccess(category: ShareCategory, listener: Listener) {
	const onImport = useEffectEvent(listener);
	useEffect(() => subscribeDataImport(category, onImport), [category]);
}
