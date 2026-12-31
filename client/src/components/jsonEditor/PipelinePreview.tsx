import {useLayoutEffect,useMemo,useRef} from "react";
import {EditorView,basicSetup} from "codemirror";
import {EditorState} from "@codemirror/state";
import {json} from "@codemirror/lang-json";
import {oneDarkTheme} from "@codemirror/theme-one-dark";
import {Typography} from "antd";
import {previewJsonWhitespace} from "../../utils/jsonWhitespace.ts";
import {scriptColors,scriptTheme} from "./ScriptCode.tsx";

// Never parse and reserialize a prefix. It may end inside a string or contain long IDs.
export function previewHead(blob:Blob,more=false,limit=32*1024) {
	return blob.slice(0,limit).arrayBuffer().then(bytes=>({
		text:new TextDecoder().decode(bytes,{stream:blob.size>limit}),
		truncated:more || blob.size>limit
	}));
}

type Props={
	text:string;
	truncated:boolean;
	sorting:boolean;
	result?:{bytes:number;count:number;matched?:number;errors:number;scanned:number;limited:boolean};
};

export default function PipelinePreview({text,truncated,result,sorting}:Props) {
	const resultBytes=result?.bytes;
	const host=useRef<HTMLDivElement>(null);
	const pretty=useMemo(()=>{
		try { return previewJsonWhitespace(text,result?2*1024*1024:128*1024); }
		catch { return {text,truncated:false}; } // Keep malformed input inspectable.
	},[text,result]);
	useLayoutEffect(()=>{
		const view=new EditorView({
			parent:host.current!,doc:pretty.text,
			extensions:[basicSetup,oneDarkTheme,scriptColors,scriptTheme,json(),EditorView.lineWrapping,
				EditorState.readOnly.of(true),EditorView.editable.of(false),
				EditorView.contentAttributes.of({"aria-label":"JSON 预览",tabindex:"0"})]
		});
		return ()=>view.destroy();
	},[pretty]);
	return <>
		<div className="json-script-bar" style={{flexWrap:"wrap"}}>
			<Typography.Text strong>{resultBytes!==undefined?"只读预览":"原文预览"}</Typography.Text>
			{result && <Typography.Text>样本 {result.count} 条</Typography.Text>}
			{(truncated||pretty.truncated) && <Typography.Text type="secondary">仅显示开头片段</Typography.Text>}
			{resultBytes!==undefined && <Typography.Text type="secondary" style={{marginLeft:"auto"}}
				title={resultBytes.toLocaleString()+" 字节"}>{resultBytes<1024 ? resultBytes+" B" :
					resultBytes<1048576 ? (resultBytes/1024).toFixed(2)+" KiB" : (resultBytes/1048576).toFixed(2)+" MiB"}</Typography.Text>}
		</div>
		<div className="json-script-viewer" ref={host}/>
		{result && <Typography.Text type="secondary" className="json-script-note">
			已检查 {result.scanned.toLocaleString()} 条
			{result.matched!==undefined && " · 命中 "+result.matched+" 条"}
			{" · 预览跳过 "+result.errors.toLocaleString()+" 条"}
			{sorting && " · 仅对样本排序"}
			{result.matched!==undefined && result.scanned===10000 && " · 已达检查上限"}
		</Typography.Text>}
	</>;
}
