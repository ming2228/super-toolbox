import type {MindMapDocument, MindMapTopic} from "../../../shared/mindMap.ts";
import type {DiagramCreate, DiagramDocument, DiagramPatch, DiagramSummary} from "../../../shared/diagram.ts";
import {apiUrl} from "./apiBase.ts";
import instance from "./defaultInstance.ts";

const base = apiUrl("/mindMap");
const pathFor = (id: string) => `${base}/documents/${encodeURIComponent(id)}`;

export default {
	list: () => instance.get<DiagramSummary[]>(`${base}/documents`),
	get: (id: string) => instance.get<DiagramDocument>(pathFor(id)),
	create: (input: DiagramCreate) => instance.post<DiagramDocument>(`${base}/documents`, input),
	importFile: (input: unknown) => instance.post<DiagramDocument>(`${base}/import`, input),
	migrate: (topics: MindMapTopic[]) => instance.post<MindMapDocument>(`${base}/migration`, {topics}),
	update: (id: string, patch: DiagramPatch) => instance.put<DiagramDocument>(pathFor(id), patch),
	remove: (id: string, revision: number) => instance.delete<null>(`${pathFor(id)}?revision=${revision}`)
};
