import {useEffect, useLayoutEffect, useRef, useState} from "react";
import {App} from "antd";
import {CloseOutlined, CopyOutlined, EditOutlined, ScanOutlined} from "@ant-design/icons";
import {imageBlob, request, type CaptureApi} from "./api";
import {drawCapture, type CaptureDocument, type Point} from "./annotations";
import {CaptureEditor} from "./CaptureEditor";

type Props = {
	api: CaptureApi;
	document: CaptureDocument;
	onChange: (document: CaptureDocument) => void;
};

export function CapturePin({api,document,onChange}:Props) {
	const {source} = document;
	const [editing,setEditing] = useState<"edit"|"ocr">();
	const [menu,setMenu] = useState<Point>();
	const canvas = useRef<HTMLCanvasElement>(null);
	const {message} = App.useApp();
	const opening = useRef(false);
	const ratio = useRef(Math.min(1,innerWidth*devicePixelRatio/source.width,innerHeight*devicePixelRatio/source.height));

	useLayoutEffect(() => {
		if (!editing) drawCapture(canvas.current!.getContext("2d")!,document);
	},[editing,document]);

	function copy() {
		setMenu(undefined);
		if (!canvas.current || opening.current) return;
		void imageBlob(canvas.current,"png").then(blob => request("copy",blob))
			.then(() => message.success("已复制")).catch(e => message.error(e.message));
	}
	async function edit(mode:"edit"|"ocr") {
		setMenu(undefined);
		if (opening.current) return;
		opening.current = true;
		try {
			await request("editPin",{editing:true});
			setEditing(mode);
		} catch (e) {
			void message.error(String(e));
		} finally {
			opening.current = false;
		}
	}
	async function exit(next?:CaptureDocument) {
		await request("editPin",{editing:false});
		if (next) onChange(next);
		setEditing(undefined);
	}
	useEffect(() => {
		if (editing) return;
		const dismiss = () => setMenu(undefined);
		const key = (e:KeyboardEvent) => {
			if (e.key === "Escape") dismiss();
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
				e.preventDefault();
				copy();
			}
		};
		window.addEventListener("keydown",key);
		window.addEventListener("blur",dismiss);
		window.addEventListener("resize",dismiss);
		return () => {
			window.removeEventListener("keydown",key);
			window.removeEventListener("blur",dismiss);
			window.removeEventListener("resize",dismiss);
		};
	},[editing,message]);

	if (editing) return <PinEditor api={api} document={document} exit={exit} ocr={editing === "ocr"}/>;
	return <div className="shot-pin" onContextMenu={e => {
		e.preventDefault();
		if (!opening.current) setMenu({x:e.clientX,y:e.clientY});
	}} onWheel={e => {
		if (menu || opening.current) return;
		ratio.current = Math.max(0.05,Math.min(5,ratio.current * (e.deltaY < 0 ? 1.12 : 1/1.12)));
		void request("resize",{width:Math.round(source.width*ratio.current),height:Math.round(source.height*ratio.current)})
			.catch(e => message.error(e.message));
	}}>
		<canvas ref={canvas} width={source.width} height={source.height} onMouseDown={e => {
			if (menu) setMenu(undefined);
			else if (e.button === 0 && !opening.current && !(window.toolboxCapture?.mac && e.ctrlKey)) {
				void request("drag").catch(e => message.error(e.message));
			}
		}}/>
		{menu && <div className="shot-pin-menu" role="menu" style={{
			left:Math.max(0,Math.min(menu.x,innerWidth-124)),top:Math.max(0,Math.min(menu.y,innerHeight-140))
		}}>
			<button role="menuitem" onClick={copy}><CopyOutlined />复制</button>
			<button role="menuitem" onClick={() => edit("ocr")}><ScanOutlined />提取文字</button>
			<button role="menuitem" onClick={() => edit("edit")}><EditOutlined />编辑</button>
			<button role="menuitem" onClick={api.cancel}><CloseOutlined />关闭</button>
		</div>}
	</div>;
}

function PinEditor({api,document,exit,ocr}: Omit<Props,"onChange"> & {exit:(next?:CaptureDocument) => Promise<void>;ocr:boolean}) {
	const [message,report] = useState("");
	const [zoom,setZoom] = useState(false);
	const [size,setSize] = useState({width:innerWidth,height:innerHeight});
	useLayoutEffect(() => {
		const resize = () => setSize({width:innerWidth,height:innerHeight});
		window.addEventListener("resize",resize);
		return () => window.removeEventListener("resize",resize);
	},[]);
	const {source} = document;
	const available = Math.max(1,size.height-190);
	const fit = Math.min(2,Math.max(1,size.width-48)/source.width,available/source.height);
	const scale = zoom ? 1 : fit;
	const width = source.width*scale, height = source.height*scale;
	const area = {width,height,x:Math.max(24,(size.width-width)/2),y:60+Math.max(0,(available-height)/2)};
	return <div className="shot-root" onContextMenu={e => e.preventDefault()}>
		<div className="shot-viewport">
			<div className="shot-crop" style={{left:area.x,top:area.y,width,height}}>
				<CaptureEditor api={api} pin={{document,exit,ocr}} source={source} area={area} long moving={false} report={report}/>
			</div>
		</div>
		{fit !== 1 && <div className="shot-top">
			<div className="shot-bar"><button onClick={() => setZoom(!zoom)}>{zoom ? "完整预览" : "原始尺寸"}</button></div>
		</div>}
		{message && <div role="alert" className="shot-error">{message}</div>}
	</div>;
}
