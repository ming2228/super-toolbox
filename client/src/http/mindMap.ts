import type {MindMapDocument, MindMapSummary, MindMapTopic} from "../../../shared/mindMap.ts";
import {apiUrl} from "./apiBase.ts";
import instance from "./defaultInstance.ts";

const base = apiUrl("/mindMap");
const pathFor = (id: string) => `${base}/documents/${encodeURIComponent(id)}`;

export default {
	list: () => instance.get<MindMapSummary[]>(`${base}/documents`),
	get: (id: string) => instance.get<MindMapDocument>(pathFor(id)),
	create: (name: string, topics?: MindMapTopic[]) =>
		instance.post<MindMapDocument>(`${base}/documents`, {name, topics}),
	migrate: (topics: MindMapTopic[]) => instance.post<MindMapDocument>(`${base}/migration`, {topics}),
	update: (id: string, patch: {revision: number; name?: string; topics?: MindMapTopic[]}) =>
		instance.put<MindMapDocument>(pathFor(id), patch),
	remove: (id: string, revision: number) => instance.delete<null>(`${pathFor(id)}?revision=${revision}`)
};
