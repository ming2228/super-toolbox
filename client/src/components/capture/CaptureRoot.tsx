import {Component, type ReactNode, useEffect, useLayoutEffect, useRef, useState} from "react";
import {App, Button, Result} from "antd";
import CaptureOverlay from "./CaptureOverlay";
import {CapturePin} from "./CapturePin";
import type {CaptureDocument} from "./annotations";
import {afterFirstPaint, imageBlob, readFrame, request, settings, type CaptureApi} from "./api";

const close = () => request("close").catch(() => window.close());

function Ready() {
	const {message} = App.useApp();
	useLayoutEffect(() => afterFirstPaint(() => {
		void request("ready").catch(e => message.error(e.message));
	}),[message]);
	return null;
}

function Failure({title,error}:{title:string;error:string}) {
	return <>
		<Result status="error" title={title} subTitle={error}
			extra={<Button autoFocus onClick={()=>void close()}>关闭</Button>}/>
		<Ready/>
	</>;
}

export default class CaptureRoot extends Component {
	state = {error:""};
	static getDerivedStateFromError(error:unknown) {
		return {error:error instanceof Error ? error.message : "请重新截图"};
	}
	render():ReactNode {
		return this.state.error ? <Failure title="截图处理失败" error={this.state.error}/> : <CaptureSession/>;
	}
}

function CaptureSession(){
	const [api,setApi]=useState<CaptureApi>();
	const [pin,setPin]=useState<CaptureDocument>();
	const [error,setError]=useState("");
	const {message}=App.useApp();
	const started=useRef(false);
	const pinned=useRef(false);
	useEffect(()=>{
		if(started.current)return;
		started.current=true;
		void Promise.all([readFrame("first"),settings()]).then(([initial,preferences])=>{
			let pending=Promise.resolve();
			setApi({
				initial,preferences,
				elements:async(x,y)=>(await request("elements",{x,y})).json(),
				frame:(x,y,auto,up)=>readFrame("frame",{x,y,auto,up}),
				cancel:()=>{void pending.then(close);},
				persist(tools,watermark){
					Object.assign(preferences,{tools,watermark});
					pending=pending.then(async()=>{await request("persist",{tools,watermark});})
						.catch(e=>{void message.error(e.message);});
				},
				async pin(document){
					await pending;
					const {width,height}=document.source;
					const ratio=Math.min(1,initial.width*0.78/width,initial.height*0.8/height);
					await request("pin",{width:Math.round(width*ratio),height:Math.round(height*ratio)});
					pinned.current=true;
					setPin(document);
					initial.width=0;
				},
				async exportImage(canvas,action){
					// Start encoding right away. Only the capture overlay should
					// disappear during copy. Copying a pin leaves the pin in place.
					const hide=action==="copy" && !pinned.current;
					const hidden=hide ? request("hideCopy").catch(()=>undefined) : Promise.resolve();
					try{
						const blob=await imageBlob(canvas,action==="save"?preferences.format:"png");
						await hidden;
						return await (await request(action,blob)).json();
					}catch(error){
						if(hide){await hidden;await request("recoverCopy");}
						throw error;
					}
				}
			});
		}).catch(e=>setError(e.message));
	},[message]);
	if(error)return <Failure title="无法打开截图" error={error}/>;
	if(!api)return null;
	if(pin)return <CapturePin api={api} document={pin} onChange={setPin}/>;
	return <><CaptureOverlay api={api}/><Ready/></>;
}
