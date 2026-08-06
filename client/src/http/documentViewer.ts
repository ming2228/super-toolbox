import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/documentViewer");

export interface DocToHtmlResult {
	html: string;
	filename: string;
}

export function docToHtml(file: File) {
	const formData = new FormData();
	formData.append("file", file);
	return defaultInstance.post<DocToHtmlResult>(`${BASE_URL}/doc-to-html`, formData, {
		timeout: 120000
	});
}

export default {docToHtml};
