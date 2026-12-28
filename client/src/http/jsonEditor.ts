import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/jsonEditor");

export type JsonEditMetaDto = {
	id: string;
	name: string;
	update_at: number;
	bytes?: number;
	large?: import("../utils/jsonPages.ts").LargeJson;
};
export type JsonEditFileDto = JsonEditMetaDto & {json_text: string};

function listFiles() {
	return defaultInstance.get<JsonEditMetaDto[]>(BASE + "/files");
}

function getFile(id: string) {
	return defaultInstance.get<JsonEditFileDto>(BASE + `/files/${encodeURIComponent(id)}`);
}

function createFile(body: {id: string; name: string; json_text: string}) {
	return defaultInstance.post<JsonEditFileDto>(BASE + "/files", body);
}

function updateFile(id: string, body: {name?: string; json_text?: string}) {
	return defaultInstance.put<JsonEditFileDto>(BASE + `/files/${encodeURIComponent(id)}`, body);
}

function deleteFile(id: string) {
	return defaultInstance.delete<{ok: boolean}>(BASE + `/files/${encodeURIComponent(id)}`);
}

function clearFiles() {
	return defaultInstance.delete<{ok: boolean}>(BASE + "/files");
}

function getActive() {
	return defaultInstance.get<{activeFileId: string | null}>(BASE + "/active");
}

function setActive(activeFileId: string | null) {
	return defaultInstance.put<{activeFileId: string | null}>(BASE + "/active", {activeFileId});
}

export default {
	listFiles,
	getFile,
	createFile,
	updateFile,
	deleteFile,
	clearFiles,
	getActive,
	setActive
};
