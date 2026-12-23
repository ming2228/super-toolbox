import {Component, type ReactNode, useEffect, useRef, useState} from "react";
import {App, Button, Result} from "antd";
import CaptureOverlay from "./CaptureOverlay";
import {imageBlob, readFrame, request, settings, type CaptureApi} from "./api";

const close = () => request("close").catch(() => window.close());
const size = (canvas:HTMLCanvasElement, ratio:number) => ({
	width:Math.round(canvas.width * ratio), height:Math.round(canvas.height * ratio)
});

function Pin({canvas}:{canvas:HTMLCanvasElement}) {
	const root = useRef<HTMLDivElement>(null);
	const {message} = App.useApp();
	const ratio = useRef(Math.min(1,innerWidth*devicePixelRatio/canvas.width, innerHeight*devicePixelRatio/canvas.height));
	useEffect(()=>{
		canvas.style.cssText = "display:block;width:100%;height:100%;object-fit:contain;";
		root.current!.append(canvas);
		const key = (e:KeyboardEvent) => {
			if (e.key === "Escape") void close();
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
				e.preventDefault();
				void imageBlob(canvas,"png").then(blob => request("copy",blob))
					.then(()=>message.success("已复制")).catch(e=>message.error(e.message));
			}
		};
		window.addEventListener("keydown",key);
		return ()=>{window.removeEventListener("keydown",key); canvas.remove();};
	},[canvas,message]);
	const resize = (factor:number) => {
		ratio.current=Math.max(0.05,Math.min(5,ratio.current*factor));
		void request("resize",size(canvas,ratio.current)).catch(e=>message.error(e.message));
	};
	return <div style={{position:"fixed",inset:0,background:"#141414",cursor:"move",userSelect:"none"}}
		onWheel={e=>resize(e.deltaY<0?1.12:1/1.12)}>
		<div ref={root} style={{width:"100%",height:"100%"}} onMouseDown={e=>{
			if(e.button===0) void request("drag").catch(e=>message.error(e.message));
		}}/>
		<Button type="primary" shape="circle" size="small" title="关闭钉图 (Esc)" aria-label="关闭钉图"
			style={{position:"absolute",right:5,top:5,background:"#101927aa",color:"white"}} onClick={()=>void close()}>×</Button>
	</div>;
}

export default class CaptureRoot extends Component {
	state = {error:""};
	static getDerivedStateFromError(error:unknown) {
		return {error:error instanceof Error ? error.message : "请重新截图"};
	}
	render():ReactNode {
		return this.state.error ? <Result status="error" title="截图处理失败" subTitle={this.state.error}
			extra={<Button autoFocus onClick={()=>void close()}>关闭</Button>}/> : <CaptureSession/>;
	}
}

function CaptureSession(){
	const [api,setApi]=useState<CaptureApi>();
	const [pin,setPin]=useState<HTMLCanvasElement>();
	const [error,setError]=useState("");
	const {message}=App.useApp();
	const started=useRef(false);
	useEffect(()=>{
		if(started.current)return;
		started.current=true;
		void Promise.all([readFrame("first"),settings()]).then(([initial,preferences])=>{
			let pending=Promise.resolve();
			setApi({
				initial,preferences,
				elements:async(x,y)=>(await request("elements",{x,y})).json(),
				frame:(x,y,auto)=>readFrame("frame",{x,y,auto}),
				cancel:()=>{void pending.then(close);},
				persist(tools,watermark){
					Object.assign(preferences,{tools,watermark});
					pending=pending.then(async()=>{await request("persist",{tools,watermark});})
						.catch(e=>{void message.error(e.message);});
				},
				async finish(canvas,action){
					await pending;
					if(action==="pin"){
						const ratio=Math.min(1,initial.width*0.78/canvas.width,initial.height*0.8/canvas.height);
						const copy=document.createElement("canvas");
						copy.width=canvas.width; copy.height=canvas.height;
						copy.getContext("2d")!.drawImage(canvas,0,0);
						await request("pin",size(copy,ratio));
						setPin(copy);
						initial.width=0;
						setApi(undefined);
					}else{
						const blob=await imageBlob(canvas,action==="save"?preferences.format:"png");
						if(!await (await request(action,blob)).json())return false;
						await close();
					}
					return true;
				}
			});
		}).catch(e=>setError(e.message));
	},[message]);
	if(error)return <Result status="error" title="无法打开截图" subTitle={error}
		extra={<Button onClick={()=>void close()}>关闭</Button>}/>;
	if(pin)return <Pin canvas={pin}/>;
	return api ? <CaptureOverlay api={api}/> : null;
}
