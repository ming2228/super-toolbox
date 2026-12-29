import type {MindMapDocument, MindMapTopic} from "../../../shared/mindMap.ts";
import type {DiagramCreate, DiagramDocument, DiagramPatch, DiagramSummary} from "../../../shared/diagram.ts";
import {apiUrl} from "./apiBase.ts";
import instance from "./defaultInstance.ts";

const base = apiUrl("/mindMap");
const pathFor = (id: string) => `${base}/documents/${encodeURIComponent(id)}`;

// Only send a splice after this document's service has confirmed support.
// The editor uses immutable objects, so unchanged ranges need no serialization.
function changes<T>(before: T[], after: T[]) {
	let start = 0;
	while (start < before.length && before[start] === after[start]) start++;
	if (start === before.length && start === after.length) return;
	let end = 0;
	while (end < Math.min(before.length, after.length) - start &&
		before[before.length - end - 1] === after[after.length - end - 1]) end++;
	return {start, remove: before.length - start - end, insert: after.slice(start, after.length - end)};
}

export function contentPatch(file: DiagramDocument, document: DiagramDocument, incremental: boolean) {
	const {revision} = file;
	if (incremental && file.kind === "mind-map" && document.kind === "mind-map") {
		const topics = changes(file.topics, document.topics);
		if (topics && topics.insert.length < document.topics.length) return {revision, splice: {topics}};
	}
	if (incremental && file.kind === "flowchart" && document.kind === "flowchart") {
		const nodes = changes(file.flow.nodes, document.flow.nodes);
		const edges = changes(file.flow.edges, document.flow.edges);
		if (nodes || edges) return {revision, splice: {nodes, edges}};
	}
	return document.kind === "flowchart" ? {revision, flow: document.flow} : {revision, topics: document.topics};
}

type Ack = DiagramSummary & {splice: true};

export async function saveContent(file: DiagramDocument, document: DiagramDocument, incremental: boolean) {
	const reply = await instance.put<DiagramDocument | Ack>(pathFor(file.id) + "?ack=1", contentPatch(file, document, incremental));
	const saved = reply.result;
	if (!reply.success || !saved) throw Error(reply.message || "图文档保存失败");
	if (saved.id !== file.id || saved.kind !== file.kind || saved.revision !== file.revision + 1)
		throw Error("图文档保存响应无效，请核对文档版本");
	if ("splice" in saved) {
		return {saved: {...document, name:saved.name, revision:saved.revision, updatedAt:saved.updatedAt}, incremental:true};
	}
	// Legacy servers and servers that normalized the submitted content return a full document.
	return {saved, incremental:false};
}

export default {
	list: () => instance.get<DiagramSummary[]>(`${base}/documents`),
	get: (id: string) => instance.get<DiagramDocument>(pathFor(id)),
	create: (input: DiagramCreate) => instance.post<DiagramDocument>(`${base}/documents`, input),
	importFile: (input: unknown) => instance.post<DiagramDocument>(`${base}/import`, input),
	migrate: (topics: MindMapTopic[]) => instance.post<MindMapDocument>(`${base}/migration`, {topics}),
	update: (id: string, patch: DiagramPatch) => instance.put<DiagramDocument>(pathFor(id), patch),
	remove: (id: string, revision: number) => instance.delete<null>(`${pathFor(id)}?revision=${revision}`)
};
