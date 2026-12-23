import {defaultWatermark, normalizeWatermark, type WatermarkOptions} from "../watermark";

declare global {
	interface Window {
		readonly toolboxCapture?: {mac:boolean; ticket?:string};
	}
}
export type Preferences = {
	smart:boolean; magnifier:boolean; remember:boolean; format:"png"|"jpeg"; autoMark:boolean;
	watermark:WatermarkOptions; tools:Record<string,unknown>;
	shortcut:string; enabled:boolean; directory:string; error?:string;
};
export type CaptureApi = {
	initial:HTMLCanvasElement; preferences:Preferences;
	elements(x:number,y:number):Promise<[number,number,number,number][]>;
	frame(x:number,y:number,auto:boolean):Promise<HTMLCanvasElement>;
	finish(canvas:HTMLCanvasElement,action:"copy"|"save"|"pin"):Promise<boolean>;
	cancel():void;
	persist(tools:Record<string,unknown>,watermark:WatermarkOptions):void;
};
export const defaults:Preferences = {
	smart:true, magnifier:true, remember:true, format:"png", autoMark:false,
	watermark:defaultWatermark, tools:{}, shortcut:"Alt+A", enabled:true, directory:""
};
export async function request(action:string, payload:unknown = {}) {
	const credential = window.toolboxCapture?.ticket ?? window.nodeToolsSession;
	if (!window.toolboxCapture || !credential) throw new Error("仅桌面应用可用");
	const result = await fetch("/__capture/" + action, {
		method:"POST", cache:"no-store", redirect:"error",
		headers:{"x-capture-session":credential},
		body:payload instanceof Blob ? payload : JSON.stringify(payload)
	});
	if (!result.ok) throw new Error(await result.text() || "截图操作失败");
	return result;
}
export async function settings(action = "preferences", data = {}):Promise<Preferences> {
	const item = await (await request(action, data)).json();
	return {...defaults,...item,watermark:normalizeWatermark(item.watermark)};
}
export async function readFrame(action:string,data = {}) {
	const response = await request(action,data);
	const canvas = document.createElement("canvas");
	canvas.width = Number(response.headers.get("x-width"));
	canvas.height = Number(response.headers.get("x-height"));
	const buffer = new Uint8ClampedArray(await response.arrayBuffer());
	canvas.getContext("2d")!.putImageData(new ImageData(buffer,canvas.width,canvas.height),0,0);
	return canvas;
}
export function imageBlob(canvas:HTMLCanvasElement, format:"png"|"jpeg") {
	return new Promise<Blob>((resolve,reject) => canvas.toBlob(
		b => b ? resolve(b) : reject(new Error("图像过大，无法编码，请缩小选区或缩短滚动长度")),
		"image/"+format, 0.95
	));
}

export function keyLabel(key:string, mac:boolean) {
	return key.split("+").map(k => mac ? ({Meta:"⌘",Alt:"⌥",Ctrl:"⌃",Shift:"⇧"} as Record<string,string>)[k] || k
		: k === "Meta" ? "Win" : k).join(mac ? " " : " + ");
}
export function readKey(e:Pick<KeyboardEvent,"ctrlKey"|"altKey"|"metaKey"|"shiftKey"|"code">) {
	const key = e.code.replace(/^(Key|Digit)/,"");
	if (!/^(?:[A-Z0-9]|F(?:[1-9]|1[0-2]))$/.test(key)) return "";
	if (!(e.ctrlKey || e.altKey || e.metaKey) && key.length === 1) return "";
	return [e.ctrlKey && "Ctrl",e.altKey && "Alt",e.shiftKey && "Shift",e.metaKey && "Meta",key].filter(Boolean).join("+");
}
