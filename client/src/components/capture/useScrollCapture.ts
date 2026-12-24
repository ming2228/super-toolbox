import { useEffect, useRef, useState } from "react";
import { type CaptureApi, request, readFrame } from "./api";
import { contains, drawCapture, type Point, type Rect } from "./annotations";
import { canvasOf, matchScroll } from "./stitch";

// putImageData ignores canvas clipping. Restrict writes to the four strips
// around the selection so a slower desktop frame never overwrites it.
export function backgroundStrips(w:number,h:number,{x,y,width,height}:Rect){
	return [
		{x:0,y:0,width:w,height:y},
		{x:0,y:y+height,width:w,height:h-y-height},
		{x:0,y,width:x,height},
		{x:x+width,y,width:w-x-width,height},
	].filter(rect=>rect.width>0 && rect.height>0);
}

export function crop(source: HTMLCanvasElement, r: Rect) {
	const result = canvasOf(r.width, r.height);
	result.getContext("2d")!.drawImage(source,r.x,r.y,r.width,r.height,0,0,r.width,r.height);
	return result;
}

export async function readScrollStep(api: Pick<CaptureApi,"frame">, selection: Rect, before: ImageData,
	progressed: boolean, cancelled: () => boolean, pointer?: Point, up=false) {
	const {x,y,width,height} = selection;
	// The middle of a wide selection can be a fixed panel. A real wheel
	// gesture identifies the intended pane, but must never target outside it.
	const target = pointer && contains(selection,pointer) ? pointer :
		{x:Math.floor(x+width/2),y:Math.floor(y+height/2)};
	// The page can repaint after the native capture. Send the wheel only once
	// and compare every retry with the last frame that actually got stitched.
	for (let attempt = 0; attempt < 3; attempt++) {
		if (attempt) await new Promise(resolve => setTimeout(resolve,180));
		if (cancelled()) return null;
		const screen = await api.frame(target.x,target.y,attempt === 0,up);
		if (!screen || cancelled()) return null;
		const pixels = screen.getContext("2d")!.getImageData(x,y,width,height);
		const match = up ? matchScroll(pixels,before) : matchScroll(before,pixels);
		if (match === "missing") return {message:"未找到可靠重叠区域，已保留上次拼接结果"};
		if (match !== "same") return {screen,pixels,match};
	}
	return {message:up ? "画面未变化，可能已到顶部" : progressed ? "画面未变化，可能已到底部" : "未检测到滚动，请确认选区内存在可滚动内容"};
}

export function coveredRange(cursor:number,total:number,height:number,delta:number){
	const position=cursor+delta;
	return {cursor:Math.max(0,position),prepend:Math.max(0,-position),append:Math.max(0,position+height-total)};
}

async function copySelection(api:CaptureApi,source:HTMLCanvasElement){
	let out=source;
	if(api.preferences.autoMark && api.preferences.watermark.mode!=="off"){
		out=canvasOf(source.width,source.height);
		drawCapture(out.getContext("2d")!,{source,marks:[],watermark:api.preferences.watermark});
	}
	if(await api.exportImage(out,"copy"))api.cancel();
}

// Compatibility path for older Macs and systems without overlay exclusion.
function useLegacyScroll(api: CaptureApi, selection: Rect | undefined, report: (message:string) => void) {
	const [image,setImage] = useState<HTMLCanvasElement>();
	const [auto,setAuto] = useState(false);
	const [busy,setBusy] = useState(false);
	const [done,setDone] = useState(false);
	const [view,setView]=useState<HTMLCanvasElement>();
	const [prepended,setPrepended]=useState(false);
	const cursor=useRef(0);
	const previous = useRef<ImageData | undefined>(undefined);
	const lastTarget = useRef<Point | undefined>(undefined);
	const locked = useRef(false);
	const cancelled = useRef(false);

	useEffect(() => {
		cancelled.current = false;
		return () => { cancelled.current = true; };
	},[]);

	async function step(pointer?:Point,delta=120) {
		if (!selection || locked.current || done) return;
		locked.current = true;
		setBusy(true);
		report("");
		try {
			const {width,height} = selection;
			const base = image ?? crop(api.initial,selection);
			const before = previous.current ?? base.getContext("2d")!.getImageData(0,0,width,height);
			const target = pointer && contains(selection,pointer) ? pointer : lastTarget.current;
			const result = await readScrollStep(api,selection,before,!!image,()=>cancelled.current,target,delta<0);
			if (cancelled.current) return;
			if (!result || result.message !== undefined) {
				if (result) report(result.message);
				setAuto(false);
				return;
			}
			const {shift,seam}=result.match;
			const range=coveredRange(cursor.current,base.height,height,delta<0 ? -shift : shift);
			if(range.prepend || range.append){
				const joined=canvasOf(width,base.height+range.prepend+range.append);
				const ctx=joined.getContext("2d")!;
				ctx.drawImage(base,0,range.prepend);
				const top=delta<0 ? 0 : seam;
				const rows=delta<0 ? shift+seam : height-seam;
				ctx.drawImage(result.screen,selection.x,selection.y+top,width,rows,0,range.cursor+top,width,rows);
				setPrepended(range.prepend>0);
				setImage(joined);
			}
			cursor.current=range.cursor;
			setView(result.screen);
			lastTarget.current = target;
			previous.current = result.pixels;
		} catch (e) {
			if (cancelled.current) return;
			report(String(e));
			setAuto(false);
		} finally {
			locked.current = false;
			if (!cancelled.current) setBusy(false);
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
		cursor.current=0;
		setView(undefined);
		lastTarget.current = undefined;
	}

	return {image, prepended, view, auto, busy, done, step, reset, toggle: () => setAuto(!auto), finish: () => {
		setAuto(false);
		setDone(true);
		report("");
	}};
}

export function wheelPixels(delta:number,mode:number,height:number) {
	const distance=delta*(mode===1 ? 40 : mode===2 ? height*0.65 : 1);
	return Math.sign(distance)*Math.max(1,Math.min(360,Math.round(Math.abs(distance))));
}

export function useScrollCapture(api: CaptureApi, selection: Rect | undefined, report: (message:string) => void,
	backdrop: React.RefObject<HTMLCanvasElement | null>) {
	const fallback=useLegacyScroll(api,selection,report);
	const [legacy,setLegacy]=useState(false);
	const [live,setLive]=useState(false);
	const [auto,setAuto]=useState(false);
	const [busy,setBusy]=useState(false);
	const [image,setImage]=useState<HTMLCanvasElement>();
	const [prepended,setPrepended]=useState(false);
	const [preview,setPreview]=useState<HTMLCanvasElement>();
	const [height,setHeight]=useState(0);
	const [done,setDone]=useState(false);
	const [failed,setFailed]=useState(false);
	const active=useRef(false);
	const sending=useRef(false);
	const finishing=useRef(false);
	const target=useRef<Point | undefined>(undefined);
	const pending=useRef<{auto:boolean;delta:number} | undefined>(undefined);
	const stopped=useRef(false);
	const [copyRequested,setCopyRequested]=useState(false);
	useEffect(()=>{
		stopped.current=false;
		return ()=>{stopped.current=true;};
	},[]);

	function stopOnError(error:unknown){
		if(stopped.current || finishing.current)return;
		setAuto(false);
		pending.current=undefined;
		if(active.current){
			setFailed(true);
			void request("liveStop",{},AbortSignal.timeout(2000)).catch(()=>{});
		}
		report(String(error));
	}

	// The viewport always uses the latest native frame. Never draw the joined
	// image into the viewport or wait for preview generation on this path.
	useEffect(()=>{
		if (!selection || !live || done || failed) return;
		const {x,y,width,height}=selection;
		const abort=new AbortController();
		let previewing=false;
		let lastPreview=height;
		let updated=0;
		// Limit background traffic on high DPI screens without reducing sharpness.
		const {width:sw,height:sh}=api.initial;
		const strips=backgroundStrips(sw,sh,selection);
		const interval=Math.max(50,sw*sh/50000);
		async function desktop(){
			while(!abort.signal.aborted){
				const start=performance.now();
				const response=await request("liveBackground",{},AbortSignal.any([abort.signal,AbortSignal.timeout(4000)]));
				if(response.status!==204){
					const data=new Uint8ClampedArray(await response.arrayBuffer());
					if(abort.signal.aborted)return;
					const w=Number(response.headers.get("x-width")),h=Number(response.headers.get("x-height"));
					const out=backdrop.current?.getContext("2d");
					if(!out)return;
					if(w!==sw || h!==sh || w!==out.canvas.width || h!==out.canvas.height)throw new Error("屏幕尺寸变化");
					const pixels=new ImageData(data,w,h);
					for(const r of strips)out.putImageData(pixels,0,0,r.x,r.y,r.width,r.height);
				}
				await new Promise(resolve=>setTimeout(resolve,Math.max(0,interval-(performance.now()-start))));
			}
		}
		if(strips.length){
			void desktop().catch(()=>{if(!abort.signal.aborted&&!finishing.current)report("桌面预览暂停，选区仍在采集");});
		}
		async function display(){
			while(!abort.signal.aborted){
				const response=await request("liveView",{},AbortSignal.any([abort.signal,AbortSignal.timeout(5000)]));
				const data=await response.arrayBuffer();
				if(abort.signal.aborted) return;
				if(data.byteLength){
					const pixels=new ImageData(new Uint8ClampedArray(data),width,height);
					backdrop.current?.getContext("2d")?.putImageData(pixels,x,y);
				}
				const total=Number(response.headers.get("x-height"));
				setHeight(total);
				const notice=response.headers.get("x-notice");
				if(notice && !finishing.current){
					setAuto(false);
					report(notice==="top" ? "画面未变化，可能已到顶部" : notice==="overlap" ? "未找到可靠重叠区域，已保留上次拼接结果" :
						total>height ? "画面未变化，可能已到底部" : "未检测到滚动，请确认选区内存在可滚动内容");
				}
				if(total>lastPreview && !previewing && performance.now()-updated>=120){
					previewing=true;
					updated=performance.now();
					void readFrame("livePreview").then(view=>{
						if(!abort.signal.aborted){
							setPrepended(response.headers.get("x-prepended")==="1");
							setPreview(view);
							lastPreview=total;
						}
					}).catch(e=>{if(!abort.signal.aborted && !finishing.current)report(String(e));})
						.finally(()=>{previewing=false;});
				}
			}
		}
		void display().catch(e=>{
			if(!abort.signal.aborted)stopOnError(e);
		});
		return ()=>abort.abort();
	},[selection,live,done,failed,backdrop,report]);

	async function send(nextAuto:boolean,delta:number,pointer?:Point) {
		if(!selection || failed || finishing.current || stopped.current) return;
		if(pointer && contains(selection,pointer)) target.current=pointer;
		const point=target.current ?? {x:selection.x+Math.floor(selection.width/2),y:selection.y+Math.floor(selection.height/2)};
		const tail=pending.current?.delta??0;
		pending.current={auto:nextAuto,delta:Math.sign(delta)*Math.min(360,Math.abs(delta)+(tail*delta>0?Math.abs(tail):0))};
		setAuto(nextAuto);
		report("");
		if(sending.current)return;
		sending.current=true;
		try{
			if(!active.current){
				setBusy(true);
				const response=await request("liveStart",selection,AbortSignal.timeout(15000));
				if(stopped.current)return;
				if(response.status===204){
					setLegacy(true);
					const cmd=pending.current;
					pending.current=undefined;
					if(cmd?.auto) fallback.toggle();
					else if(cmd?.delta) void fallback.step(point,cmd.delta);
					return;
				}
				active.current=true;
				setLive(true);
			}
			while(pending.current && !stopped.current){
				const cmd=pending.current;
				pending.current=undefined;
				await request("liveInput",{...(target.current??point),...cmd},AbortSignal.timeout(3000));
			}
		}catch(e){
			stopOnError(e);
		}finally{
			sending.current=false;
			if(!finishing.current)setBusy(false);
		}
	}
	async function finish(copy=false){
		if(finishing.current||busy)return;
		finishing.current=true;
		pending.current=undefined;
		setAuto(false);
		setBusy(true);
		try{
			const source=active.current ? await readFrame("liveFinish") : selection && crop(api.initial,selection);
			active.current=false;
			setLive(false);
			report("");
			try{
				if(copy && source){
					await copySelection(api,source);
					return;
				}
			}catch(error){
				// Preserve the finished image for a retry if clipboard access fails.
				setImage(source);
				setDone(true);
				throw error;
			}
			setImage(source);
			setPreview(undefined);
			setDone(true);
		}catch(e){
			finishing.current=false;
			report(String(e));
		}finally{setBusy(false);}
	}
	function reset(){
		target.current=undefined;
		if(legacy)fallback.reset();
	}
	// Enter can arrive while starting the stream or waiting for a legacy
	// step. Queue a single confirmation so the last captured rows are kept.
	useEffect(()=>{
		if(!copyRequested || busy || fallback.busy || done || !selection)return;
		setCopyRequested(false);
		if(legacy){
			fallback.finish();
			void copySelection(api,fallback.image??crop(api.initial,selection)).catch(e=>report(String(e)));
		}else void finish(true);
	});
	const copy=()=>setCopyRequested(true);
	if(legacy)return {...fallback,copy,failed:false,legacy:true,live:false,height:fallback.image?.height,preview:fallback.image};
	return {image,prepended,auto,busy,done,live,failed,view:undefined,legacy:false,height:height||undefined,preview,
		step:(pointer?:Point,delta=120)=>send(false,delta,pointer),reset,toggle:()=>send(!auto,0),copy,finish:()=>finish()};
}
