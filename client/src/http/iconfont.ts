import axios from "axios";

const BASE_URL = "http://localhost:3000/iconfont";

export interface IconfontPreviewResult {
	fontName: string;
	css: string;
	codepoints: Record<string, number>;
	fileList: string[];
	warnings?: string[];
}

export function previewIconfont(
	files: File[],
	options?: {fontName?: string; prefix?: string; startUnicode?: string}
) {
	const formData = new FormData();
	files.forEach((file) => formData.append("file", file));

	const params = new URLSearchParams();
	if (options?.fontName) params.set("fontName", options.fontName);
	if (options?.prefix) params.set("prefix", options.prefix);
	if (options?.startUnicode) params.set("startUnicode", options.startUnicode);

	const query = params.toString();
	const url = `${BASE_URL}/preview${query ? `?${query}` : ""}`;

	// 勿手动设置 Content-Type，需由浏览器自动带上 boundary
	return axios.post<AppClient.Result<IconfontPreviewResult>>(url, formData, {
		timeout: 120000
	}).then((res) => res.data);
}

export async function downloadIconfontZip(
	files: File[],
	options?: {fontName?: string; prefix?: string; startUnicode?: string}
): Promise<{blob: Blob; filename: string}> {
	const formData = new FormData();
	files.forEach((file) => formData.append("file", file));

	const params = new URLSearchParams();
	if (options?.fontName) params.set("fontName", options.fontName);
	if (options?.prefix) params.set("prefix", options.prefix);
	if (options?.startUnicode) params.set("startUnicode", options.startUnicode);

	const query = params.toString();
	const url = `${BASE_URL}/build${query ? `?${query}` : ""}`;

	const res = await axios.post(url, formData, {
		responseType: "blob",
		timeout: 120000
	});

	const contentType = res.headers["content-type"] as string | undefined;
	if (contentType?.includes("application/json")) {
		const text = await (res.data as Blob).text();
		const json = JSON.parse(text) as AppClient.Result<null>;
		throw new Error(json.message || "生成 iconfont 失败");
	}

	const disposition = res.headers["content-disposition"] as string | undefined;
	let filename = `${options?.fontName || "iconfont"}.zip`;
	const match = disposition?.match(/filename="?([^"]+)"?/);
	if (match?.[1]) filename = match[1];

	return {blob: res.data, filename};
}

export default {
	previewIconfont,
	downloadIconfontZip
};
