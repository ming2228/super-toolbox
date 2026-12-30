import {useEffect,useLayoutEffect,useRef,useState} from "react";
import {Alert,App,Button,Flex,Modal,Popconfirm,Segmented,Select,Tooltip,Typography,theme} from "antd";
import {PlayCircleOutlined,StopOutlined} from "@ant-design/icons";
import {languages,type Language} from "./scriptEngine.ts";
import ScriptCode from "./ScriptCode.tsx";
import RuntimeControls from "./RuntimeControls.tsx";
import type {PipelineSpec} from "../../utils/jsonPipeline.ts";
import type {JsonEditorFile} from "../../utils/jsonFile.ts";
import {documentBlob,previewDocument} from "../../utils/jsonDocumentPipeline.ts";
import {samplePipeline} from "../../utils/jsonSamplePipeline.ts";
import {verifySnapshot} from "../../utils/jsonSnapshot.ts";
import {savePrefs} from "../../utils/jsonPreferences.ts";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";

import PipelinePreview,{previewHead} from "./PipelinePreview.tsx";
import PipelineVariables,{InsertExample} from "./PipelineVariables.tsx";
import "./ScriptDialog.css";

export type Stage="filter"|"sort"|"transform";
type Props={
	file:JsonEditorFile; initial?:PipelineSpec; start:Stage;
	onClose:()=>void; onLegacy?:()=>void;
	onApply:(before:Blob,after:Blob)=>Promise<void>;
	onCreate:(blob:Blob)=>Promise<void>;
};
const stages=[{label:"1 过滤",value:"filter"},{label:"2 排序",value:"sort"},{label:"3 转换",value:"transform"}];
const empty:PipelineSpec={lang:"javascript",filter:"",sort:"",transform:"",desc:false};
const describe=(error:unknown)=>error instanceof Error ? error.message : String(error);

const timingLabels={preview:"预览",create:"应用到新文档",apply:"应用到当前文档"};
type Timing={start:number;action:keyof typeof timingLabels};
const seconds=(ms:number)=>(ms/1000).toFixed(1)+" 秒";

function OperationTime({start,action,running}:Timing & {running:boolean}) {
	const [elapsed,setElapsed]=useState(0);
	useLayoutEffect(()=>{
		const tick=()=>setElapsed(performance.now()-start);
		tick();
		if(!running) return;
		const timer=window.setInterval(tick,100);
		return ()=>clearInterval(timer);
	},[running,start]);
	return <Typography.Text type="secondary" style={{fontVariantNumeric:"tabular-nums"}}>
		{timingLabels[action]}{running?"中":"耗时"} {seconds(elapsed)}
	</Typography.Text>;
}

export default function PipelineDialog({file,initial,start,onClose,onLegacy,onApply,onCreate}:Props) {
	const [stage,setStage]=useState(start);
	const [spec,setSpec]=useState<PipelineSpec>(()=>initial && Object.hasOwn(languages,initial.lang) &&
		[initial.filter,initial.sort,initial.transform].every(v=>typeof v==="string") ? initial : empty);
	const {token}=theme.useToken();
	const [headSample,setSample]=useState({text:"",truncated:false});
	const sample=headSample.text.trimStart();
	const [result,setResult]=useState<{
		text:string;truncated:boolean;bytes:number;count:number;matched?:number;errors:number;scanned:number;limited:boolean;
	}>();
	const [error,setError]=useState("");
	const [running,setRunning]=useState(false);
	const {message}=App.useApp();
	const [timing,setTiming]=useState<Timing>();
	const [actionPending,setActionPending]=useState<"apply"|"create"|"prefs">();
	const [confirming,setConfirming]=useState(false);
	const saving=!!actionPending;
	const [executing,setExecuting]=useState(false);
	const canWrite=!!result && !saving && !(result.count===0 && result.errors>0);
	const [,ready]=useState(false);
	const task=useRef<AbortController|null>(null);
	const active=useKeepAliveActive();
	useEffect(()=>{
		if(!active) {onClose();return;}
		const controller=new AbortController();
		async function head() {
			const meta=file.large;
			let text=file.content;
			if(meta) {
				const {readPage}=await import("../../utils/largeJson.tsx");
				text=(meta.array ? "[" : meta.object ? "{" : "")+await readPage(file.id,meta,0);
				if(meta.parts===1) text+=meta.array?"]":meta.object?"}":"";
			}
			const prefix=text.trimStart().slice(0,32769);
			const data=await previewHead(new Blob([prefix]),!!meta && meta.parts>1);
			if(!controller.signal.aborted) setSample(data);
		}
		void head().catch(e=>{if(!controller.signal.aborted)setError(describe(e));});
		return ()=>{controller.abort();task.current?.abort();};
	},[active,file]);
	const object=sample.startsWith("{");
	const php=spec.lang==="php";

	const keyCode=php?"return $key;":"return key";
	const validRoot=object || sample.startsWith("[");
	const script={
		...spec,
		filter:spec.filter.trim()?spec.filter:"",
		sort:spec.sort.trim()?(object?keyCode:spec.sort):"",
		transform:spec.transform.trim()?spec.transform:""
	};
	function change(patch:Partial<PipelineSpec>) {
		task.current?.abort();
		setConfirming(false);
		setTiming(undefined);
		setSpec(prev=>({...prev,...patch}));
		setError("");
		setResult(undefined);
	}
	function close(){task.current?.abort();onClose();}
	async function run() {
		if(saving || running || !validRoot) return;
		setConfirming(false);
		const controller=new AbortController();
		task.current=controller;
		const {signal}=controller;
		setTiming({action:"preview",start:performance.now()});
		setRunning(true);
		setResult(undefined);
		setError("");
		try {
			const {after,count,matched,errors,scanned,limited}=await samplePipeline(file,script,signal);
			const preview=await previewHead(after,false,1024*1024);
			signal.throwIfAborted();
			setResult({count,matched,errors,scanned,limited,bytes:after.size,...preview});
		} catch(e) {if(!signal.aborted)setError(describe(e));}
		finally {if(task.current===controller)setRunning(false);}
	}
	async function save(action:"prefs"|"create"|"apply") {
		if(saving || running || (action!=="prefs" && !canWrite)) return;
		setConfirming(false);
		const controller=new AbortController();
		task.current=controller;
		const {signal}=controller;
		const start=performance.now();
		if(action!=="prefs") setTiming({action,start});
		setActionPending(action);
		setError("");
		try {
			if(action==="prefs") {
				await savePrefs(file.id,{pipeline:spec});
			} else {
				// Never publish the sampled blob. Re-run the script against the complete document.
				setExecuting(true);
				const {before,after}=await previewDocument(file,script,signal,action);
				signal.throwIfAborted();
				if(action==="apply") {
					const original=before ?? await documentBlob(file,signal);
					await verifySnapshot(original,signal);
					signal.throwIfAborted();
					setExecuting(false);
					await onApply(original,after);
				} else {
					setExecuting(false);
					await onCreate(after);
				}
				// The active document may have changed. Persist on the source only
				// after the result is visible, and never retry an already applied edit.
				const done="已"+timingLabels[action]+"，耗时 "+seconds(performance.now()-start);
				try {
					await savePrefs(file.id,{pipeline:spec});
					message.success(done);
				} catch(e) {
					message.warning(done+"，但脚本配置保存失败："+describe(e));
				}
			}
			onClose();
		} catch(e){if(!signal.aborted) setError(describe(e));}
		finally {
			setExecuting(false);
			setActionPending(undefined);
		}
	}
	return <Modal open title="过滤、排序、转换" width={1140} centered maskClosable={false} closable={!saving}
		keyboard={!saving} onCancel={close} footer={null}>
		<div className="json-script-layout" style={{height:"clamp(510px,70dvh,720px)"}}>
			<Flex wrap gap="small" align="center">
				<Segmented disabled={saving} options={stages} value={stage} onChange={value=>setStage(value as Stage)}/>
				<Select aria-label="脚本语言" value={spec.lang} disabled={running||saving} style={{width:148}}
					options={Object.entries(languages).map(([value,label])=>({label,value}))}
					onChange={(lang:Language)=>change({lang})}/>
				<RuntimeControls language={spec.lang} onReady={ready}/>
				{onLegacy && <Button type="link" disabled={saving||running} onClick={onLegacy}>整篇脚本（data）</Button>}
			</Flex>
			<Flex wrap gap="middle" align="center">
				<PipelineVariables sample={sample} stage={stage} lang={spec.lang}/>
				<Typography.Text type="secondary">{
					stage==="filter"?"返回布尔值，保留为真的成员":stage==="sort"?object?"对象仅按键名排序":"返回数字或字符串，其他值排在末尾":"返回新值，保留原始键名或原始索引参数"}</Typography.Text>
			</Flex>
			<div className="json-script-main">
				<section style={{borderColor:token.colorBorderSecondary}}>
					<div className="json-script-bar" style={{flexWrap:"wrap"}}>
						<Typography.Text strong style={{marginRight:"auto"}}>{{filter:"过滤",sort:"排序",transform:"转换"}[stage]}脚本</Typography.Text>
						{stage==="sort" && <>
							{object && <Button type={spec.sort?"primary":"default"} disabled={saving||running}
								onClick={()=>change({sort:spec.sort?"":keyCode})}>{spec.sort?"已启用键名排序":"启用键名排序"}</Button>}
							<Segmented disabled={saving||running} value={spec.desc?"desc":"asc"} options={[{label:"升序",value:"asc"},{label:"降序",value:"desc"}]}
								onChange={v=>change({desc:v==="desc"})}/>
						</>}
						{!(object && stage==="sort") && <InsertExample key={stage} disabled={saving||running||!validRoot}
							sample={sample} stage={stage} lang={spec.lang} code={spec[stage]} onInsert={value=>change({[stage]:value})}/>}
						<Button size="small" disabled={saving||running||!spec[stage]} onClick={()=>change({[stage]:""})}>清空此步骤</Button>
					</div>
					<div className="json-script-code" inert={running||saving} style={{background:"#282c34"}}>
						{object && stage==="sort" ? <pre style={{padding:16,color:"white"}}>{spec.sort?keyCode:"保留原始顺序"}</pre> :
							<ScriptCode key={stage} source="" language={spec.lang} code={spec[stage]}
								onChange={value=>change({[stage]:value})} onRun={()=>void run()}/>}
					</div>
				</section>
				<section style={{borderColor:token.colorBorderSecondary}}>
					<PipelinePreview text={result?.text??sample} truncated={result?.truncated??headSample.truncated} result={result} sorting={!!script.sort}/>
				</section>
			</div>
			{result && result.matched===0 && !result.errors && <Alert showIcon type="info"
				message={result.limited?"已检查 10,000 条，未命中。其余记录未检查，全文仍可能有结果。":"已检查的记录中没有匹配项。"}/>}
			{result && result.errors>0 && <Alert showIcon type="warning" message={
				(result.errors>10000 ? "预览异常超过 10,000 次，已停止。":"预览已跳过异常项。")+
				(result.count===0?"没有可用样本，请检查脚本后重新预览。":"新建或应用时将执行全文，遇到脚本异常会停止写入。")
			}/>}
			{(error || (sample&&!validRoot)) && <Alert showIcon type="error" message={error||"逐项处理需要数组或对象，请使用整篇脚本"}/>}
			<Flex className="json-pipeline-actions" wrap gap="small" justify="end" align="center">
				<Typography.Text type="secondary" style={{marginRight:"auto"}}>
					{executing?"正在执行全文脚本…":actionPending==="create"?"正在创建文档…":actionPending==="apply"?"正在应用结果…":(script.filter?"过滤最多检查 10,000 条 · ":"")+"预览最多 100 条 · 新建和应用时执行全文"}
				</Typography.Text>
				{timing && <OperationTime {...timing} running={timing.action==="preview"?running:actionPending===timing.action}/>}
				<Tooltip title="仅保存 过滤、排序、转换 脚本，不修改数据">
					<span><Button loading={actionPending==="prefs"} disabled={running||saving} onClick={()=>void save("prefs")}>保存配置</Button></span>
				</Tooltip>
				{running||executing?<Button icon={<StopOutlined/>} onClick={()=>task.current?.abort()}>停止</Button>:
					<Tooltip title="选取少量数据运行脚本预览脚本处理结果">
						<span><Button disabled={!validRoot||saving||![spec.filter,spec.sort,spec.transform].some(s=>s.trim())}
							icon={<PlayCircleOutlined/>} onClick={()=>void run()}>运行预览</Button></span>
					</Tooltip>}
				<Tooltip title="将脚本运行结果新建json文档查看">
					<span><Button loading={actionPending==="create"} disabled={!canWrite} onClick={()=>void save("create")}>应用到新文档</Button></span>
				</Tooltip>
				<Popconfirm title="确认覆盖当前文档吗？" placement="topRight"
					description={file.large && <div style={{maxWidth:290}}>
						当前文件较大，内存不足时可能无法保存修改历史，导致本次操作无法撤销。<br/>
						建议优先选择「应用到新文档」。
					</div>}
					okText={file.large?"确认覆盖":"确定"} cancelText="取消"
					disabled={!canWrite} open={confirming && canWrite} onOpenChange={setConfirming}
					onConfirm={()=>{if(confirming) void save("apply");}}>
					<span style={{display:"inline-flex"}}>
						<Tooltip title={confirming?null:"将脚本运行结果覆盖当前json文档"}>
							<span><Button type="primary" disabled={!canWrite} loading={actionPending==="apply"}>应用到当前文档</Button></span>
						</Tooltip>
					</span>
				</Popconfirm>
			</Flex>
		</div>
	</Modal>;
}
