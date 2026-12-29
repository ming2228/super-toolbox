import mammoth from "mammoth";
import {serve} from "./runtime.ts";

serve<File>(async file => {
	try {
		const {value, messages} = await mammoth.convertToHtml({arrayBuffer: await file.arrayBuffer()});
		return {html: value, warnings: messages.filter(m => m.type === "warning").map(m => m.message)};
	} catch (err) {
		return {error: err instanceof Error ? err.message : "文件解析失败"};
	}
});
