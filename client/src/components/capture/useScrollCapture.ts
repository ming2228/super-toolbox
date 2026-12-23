import { useEffect, useRef, useState } from "react";
import type { CaptureApi } from "./api";
import type { Rect } from "./annotations";
import { appendScroll, canvasOf, matchScroll } from "./stitch";

export function crop(source: HTMLCanvasElement, r: Rect) {
	const result = canvasOf(r.width, r.height);
	result.getContext("2d")!.drawImage(source,r.x,r.y,r.width,r.height,0,0,r.width,r.height);
	return result;
}

export function useScrollCapture(api: CaptureApi, selection: Rect | undefined, report: (message:string) => void) {
	const [image,setImage] = useState<HTMLCanvasElement>();
	const [auto,setAuto] = useState(false);
	const [busy,setBusy] = useState(false);
	const [done,setDone] = useState(false);
	const previous = useRef<ImageData | undefined>(undefined);
	const locked = useRef(false);
	const cancelled = useRef(false);

	useEffect(() => {
		cancelled.current = false;
		return () => { cancelled.current = true; };
	},[]);

	async function step() {
		if (!selection || locked.current || done) return;
		locked.current = true;
		setBusy(true);
		report("");
		try {
			const {x,y,width,height} = selection;
			const base = image ?? crop(api.initial,selection);
			const before = previous.current ?? base.getContext("2d")!.getImageData(0,0,width,height);
			const screen = await api.frame(Math.floor(x+width/2),Math.floor(y+height/2),true);
			if (cancelled.current) return;
			const next = crop(screen,selection);
			const pixels = next.getContext("2d")!.getImageData(0,0,width,height);
			const match = matchScroll(before,pixels);
			if (match === "same") {
				report("画面未变化，可能已到底部");
				setAuto(false);
			} else if (match === "missing") {
				report("未找到可靠重叠区域，已保留上次拼接结果");
				setAuto(false);
			} else {
				setImage(appendScroll(base,next,match));
				previous.current = pixels;
			}
		} catch (e) {
			report(String(e));
			setAuto(false);
		} finally {
			locked.current = false;
			setBusy(false);
		}
	}

	useEffect(() => {
		if (!auto || busy || done) return;
		const timer = setTimeout(step,300);
		return () => clearTimeout(timer);
	});

	function reset() {
		setAuto(false);
		setDone(false);
		setImage(undefined);
		previous.current = undefined;
	}

	return {image, auto, busy, done, step, reset, toggle: () => setAuto(!auto), finish: () => {
		setAuto(false);
		setDone(true);
		report("");
	}};
}
