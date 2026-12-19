import {useEffect, useEffectEvent} from "react";
import type {ShareCategory, ShareDecision, SharePreviewItem} from "../http/dataShare.ts";

const eventName = "data-import-success";

export type DataImportDetail = {
	categories: ShareCategory[];
	// Source IDs in a backup are not the local IDs of overwritten items.
	overwritten: Partial<Record<ShareCategory, string[]>>;
};

export function emitDataImportSuccess(decisions: ShareDecision[], preview: SharePreviewItem[]) {
	const changed = decisions.filter(({action}) => action !== "skip");
	if (!changed.length) return;
	const names = new Map(preview.map(item => [item.kind + ":" + item.sourceId, item.name]));
	const overwritten: DataImportDetail["overwritten"] = {};
	for (const {kind, sourceId, action} of changed) {
		if (action !== "overwrite") continue;
		const name = names.get(kind + ":" + sourceId);
		if (name !== undefined) (overwritten[kind] ??= []).push(name);
	}
	const categories = [...new Set(changed.map(({kind}) => kind))];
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
