import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/documentViewer");

export interface DocToHtmlResult {
	html: string;
	filename: string;
}

export type DocumentDocType = "pdf" | "docx" | "doc";

export interface DocumentProgress {
	contentMd5: string;
	fileName: string;
	docType: DocumentDocType;
	pageNumber: number;
	numPages: number;
	zoom: number;
	scrollRatio: number;
	updatedAt: string;
}

export type DocumentProgressInput = {
	contentMd5: string;
	fileName: string;
	docType: DocumentDocType;
	pageNumber?: number;
	numPages?: number;
	zoom?: number;
	scrollRatio?: number;
};

export function docToHtml(file: File) {
	const formData = new FormData();
	formData.append("file", file);
	return defaultInstance.post<DocToHtmlResult>(`${BASE_URL}/doc-to-html`, formData, {
		timeout: 120000
	});
}

export function getProgress(contentMd5: string) {
	return defaultInstance.get<DocumentProgress | null>(
		`${BASE_URL}/progress/${encodeURIComponent(contentMd5)}`
	);
}

export function saveProgress(body: DocumentProgressInput) {
	return defaultInstance.post<DocumentProgress>(`${BASE_URL}/progress`, body);
}

export default {docToHtml, getProgress, saveProgress};
