import { useLayoutEffect, useRef, useState } from "react";
import { clamp, type Point, type Rect } from "./annotations";

type Size = Pick<Rect,"width" | "height">;

function workspace(size: Size) {
	// Leave space for the dimensions above and the fixed toolbar (including tool options) below.
	const top = Math.min(64,size.height/5);
	const bottom = Math.min(size.width < 680 ? 164 : 124,size.height/2);
	return {top,bottom:size.height-bottom};
}

export function fitLongImage(source: Size, size: Size): Rect {
	const {top,bottom} = workspace(size);
	const scale = Math.min(1,Math.max(1,size.width-64)/source.width,Math.max(1,bottom-top)/source.height);
	const width = source.width*scale, height = source.height*scale;
	return {x:(size.width-width)/2,y:(top+bottom-height)/2,width,height};
}

export function keepVisible(area: Rect, size: Size): Rect {
	const {top,bottom} = workspace(size);
	const dx = Math.min(48,area.width,size.width/2), dy = Math.min(48,area.height,(bottom-top)/2);
	return {...area,x:clamp(area.x,dx-area.width,size.width-dx),y:clamp(area.y,top+dy-area.height,bottom-dy)};
}

export function zoomLongImage(area: Rect, source: Size, size: Size, point: Point, factor: number) {
	const fit = fitLongImage(source,size);
	const width = Math.min(source.width*8,area.width*factor);
	if (width <= fit.width) return fit;
	const ratio = width/area.width;
	return keepVisible({
		x:point.x-(point.x-area.x)*ratio, y:point.y-(point.y-area.y)*ratio,
		width,height:source.height*width/source.width
	},size);
}

export function useLongViewport(source: HTMLCanvasElement | undefined, size: Size) {
	const ref = useRef<HTMLDivElement>(null);
	const [area,setArea] = useState<Rect>();
	useLayoutEffect(() => {
		setArea(undefined);
		const element = ref.current;
		if (!source || !element) return;
		const image = source;
		function wheel(e: WheelEvent) {
			if ((e.target as Element).closest(".shot-modal,.shot-controls,.shot-ocr")) return;
			e.preventDefault();
			if (e.buttons || !e.deltaY) return;
			const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? size.height : 1;
			// Chromium sends trackpad pinch as finer Ctrl+wheel deltas.
			const factor = Math.exp(clamp(-e.deltaY*unit*(e.ctrlKey ? 0.01 : 0.0025),-0.5,0.5));
			const point = {x:e.clientX,y:e.clientY};
			setArea(current => zoomLongImage(current ?? fitLongImage(image,size),image,size,point,factor));
		}
		element.addEventListener("wheel",wheel,{passive:false});
		return () => element.removeEventListener("wheel",wheel);
	},[source,size]);

	if (!source) return;
	const view = area ?? fitLongImage(source,size);
	return {
		ref, area:view,
		fit:() => setArea(undefined),
		pan:(x:number,y:number) => setArea(keepVisible({...view,x,y},size))
	};
}

export type LongViewport = NonNullable<ReturnType<typeof useLongViewport>>;
