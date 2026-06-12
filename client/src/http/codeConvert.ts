import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/codeConvert");

export interface JavaSourcePayload {
	name?: string;
	content: string;
}

export interface JavaToDtsError {
	name?: string;
	message: string;
}

export interface JavaToDtsResponse {
	dts: string;
	errors: JavaToDtsError[];
}

export function javaToDts(sources: JavaSourcePayload[]) {
	return defaultInstance.post<JavaToDtsResponse>(BASE_URL + "/javaToDts", {sources});
}

export default {javaToDts};
