import {defaultWatermark, normalizeWatermark, type WatermarkOptions} from "../watermark/watermark";
import type {CaptureDocument} from "./annotations";

declare global {
	interface Window {
		readonly toolboxCapture?: {mac:boolean; ticket?:string; defaultShortcut?:string};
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
	frame(x:number,y:number,auto:boolean,up?:boolean):Promise<HTMLCanvasElement | null>;
	pin(document:CaptureDocument):Promise<void>;
	exportImage(canvas:HTMLCanvasElement,action:"copy"|"save"):Promise<boolean>;
	cancel():void;
	persist(tools:Record<string,unknown>,watermark:WatermarkOptions):void;
};
export const defaults:Preferences = {
	smart:true, magnifier:true, remember:true, format:"png", autoMark:false,
	watermark:defaultWatermark, tools:{}, shortcut:"Alt+A", enabled:true, directory:""
};

// A hidden CEF window may suspend animation frames until it is shown.
export function afterFirstPaint(ready:()=>void, host:Pick<Window,"requestAnimationFrame"|"cancelAnimationFrame"|"setTimeout"|"clearTimeout"> = window) {
	let frame = host.requestAnimationFrame(() => {
		frame = host.requestAnimationFrame(finish);
	});
	const fallback = host.setTimeout(finish,100);
	function cancel() {
		host.cancelAnimationFrame(frame);
		host.clearTimeout(fallback);
	}
	function finish() {
		cancel();
		ready();
	}
	return cancel;
}

export async function request(action:string, payload:unknown = {}, signal?:AbortSignal) {
	const credential = window.toolboxCapture?.ticket ?? window.superToolboxSession;
	if (!window.toolboxCapture || !credential) throw new Error("仅桌面应用可用");
	const result = await fetch("/__capture/" + action, {
		method:"POST", cache:"no-store", redirect:"error", signal,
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
export function readFrame(action:"first"|"livePreview"|"liveFinish"):Promise<HTMLCanvasElement>;
export function readFrame(action:"frame",data:unknown):Promise<HTMLCanvasElement | null>;
export async function readFrame(action:"first"|"frame"|"livePreview"|"liveFinish",data:unknown = {}) {
	// Bound the whole scroll request, including reading the pixel buffer.
	// Save dialogs and the other interactive actions have no such deadline.
	const signal = action === "first" ? undefined : AbortSignal.timeout(12000);
	try {
		const response = await request(action,data,signal);
		// A native recovery dialog already explained this failure.
		if (action === "frame" && response.status === 204) return null;
		const buffer = new Uint8ClampedArray(await response.arrayBuffer());
		const canvas = document.createElement("canvas");
		canvas.width = Number(response.headers.get("x-width"));
		canvas.height = Number(response.headers.get("x-height"));
		canvas.getContext("2d")!.putImageData(new ImageData(buffer,canvas.width,canvas.height),0,0);
		return canvas;
	} catch (error) {
		if (signal?.aborted) throw new Error("滚动截图超时，已暂停。可重试或按 Esc 退出截图。");
		throw error;
	}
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
