import {scriptSession} from "../../utils/jsonScriptHistory.ts";
import {applicationRisk} from "./applicationRisk.ts";
import {SampleDiagnosis,SampleNotice,type Location} from "./SampleDiagnosis.tsx";
import type {SampleReport} from "../../utils/jsonSampleDiagnostics.ts";
import {lintContexts,useScriptLint} from "./useScriptLint.ts";
import {sampleFieldNames} from "./pipelineFields.ts";
import {useEffect,useLayoutEffect,useMemo,useRef,useState} from "react";
import {Alert,App,Button,Flex,Modal,Popover,Popconfirm,Segmented,Select,Tooltip,Typography,theme} from "antd";
import {PlayCircleOutlined,StopOutlined} from "@ant-design/icons";
import {languages,type Language} from "./scriptEngine.ts";
import ScriptDependencies from "./ScriptDependencies.tsx";
import ScriptCode from "./ScriptCode.tsx";
import RuntimeControls from "./RuntimeControls.tsx";
import type {PipelineStats,PipelineSpec} from "../../utils/jsonPipeline.ts";
import type {JsonEditorFile} from "../../utils/jsonFile.ts";
import {releasePipelineFile} from "../../utils/jsonPipelineIndex.ts";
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
	onClose:()=>void;
	onApply:(before:Blob,after:Blob)=>Promise<void>;
	onCreate:(blob:Blob)=>Promise<void>;
};
const stages=[{label:"1 过滤",value:"filter"},{label:"2 排序",value:"sort"},{label:"3 转换",value:"transform"}];
function diagnosis(plans:string[]|undefined,script:PipelineSpec,stats?:Partial<PipelineStats>,sample?:React.ReactNode) {
	const {total,selected,replayed,replayKept,transformReplay}=stats??{};
	const row=(name:string,count?:number,original?:number)=>count!==undefined && original!==undefined &&
		<div>{name} · AST {(count-original).toLocaleString()} 条 · 原语言 {original.toLocaleString()} 条</div>;
	return <Flex vertical gap={6} style={{maxWidth:410,maxHeight:"50vh",overflowY:"auto",overflowWrap:"anywhere"}}>
		{plans?.length ? plans.map(text=><div key={text}>{text}</div>) :
			<Typography.Text type="secondary">{plans?"无法获取执行计划":"运行预览后可查看各步骤的执行计划"}</Typography.Text>}
		{stats && total!==undefined ? <>
			<strong>全文实际执行 · 共 {total.toLocaleString()} 条</strong>
			{script.filter && row("过滤",total,replayed)}
			{script.sort && row("排序键",selected,replayKept)}
			{script.transform && row("转换",selected,transformReplay)}
			{stats.elapsedMs!==undefined && <strong>总耗时 {seconds(stats.elapsedMs)}</strong>}
			{stats.selectionMs!==undefined && <div>读取、筛选与排序 {Math.round(stats.selectionMs)} ms
				{script.sort && stats.sortMs!==undefined && <>（含排序 {Math.round(stats.sortMs)} ms）</>}</div>}
			{stats.projectionMs!==undefined && <div>转换与输出 {Math.round(stats.projectionMs)} ms</div>}
			{stats.documentMs!==undefined && <div>文档保存与打开 {Math.round(stats.documentMs)} ms</div>}
			{stats.indexHit && <div>已复用同版本的筛选与排序索引</div>}
			{stats.fused && <div>索引与筛选在一次扫描中完成</div>}
			{stats.compiled && <div>转换使用寄存器指令</div>}
			{!!stats.cacheLookups && <div>转换缓存命中 {stats.cacheHits?.toLocaleString()} / {stats.cacheLookups.toLocaleString()}
				（{((stats.cacheHits??0)*100/stats.cacheLookups).toFixed(1)}%）</div>}
			{(!!replayed || !!transformReplay) && <div>未能由 AST 确定结果的记录已交给原语言执行。</div>}
		</> : sample?? <Typography.Text type="secondary">{stats?"服务端未返回执行统计":"样本检测不可用，预览结果仍由原语言生成。"}</Typography.Text>}
	</Flex>;
}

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
		{running ? "数据处理中 · "+(elapsed/1000).toFixed(1)+"秒" : timingLabels[action]+"耗时 "+seconds(elapsed)}
	</Typography.Text>;
}

export default function PipelineDialog({file,initial,start,onClose,onApply,onCreate}:Props) {
	const pendingJump=useRef<Location|undefined>(undefined);
	const [target,setTarget]=useState<Location>();
	const [stage,setStage]=useState(start);
	const [session]=useState(()=>scriptSession(file.id,initial && Object.hasOwn(languages,initial.lang) &&
		[initial.filter,initial.sort,initial.transform].every(v=>typeof v==="string") ? initial : empty));
	const [spec,setSpec]=useState(()=>session.forLanguage(session.current).spec);
	const draft=session.forLanguage(spec.lang);
	useLayoutEffect(()=>{session.current=spec.lang;draft.spec=spec;},[session,draft,spec]);
	const {token}=theme.useToken();
	const [headSample,setSample]=useState({text:"",truncated:false});
	const sample=headSample.text.trimStart();
	const [result,setResult]=useState<{
		reports?:SampleReport[];plans:string[];warnings:string[]|null;text:string;truncated:boolean;bytes:number;count:number;matched?:number;errors:number;scanned:number;limited:boolean;
	}>();
	const [error,setError]=useState("");
	const [running,setRunning]=useState(false);
	const [diagnosing,setDiagnosing]=useState(false);
	const [diagnosisOpen,setDiagnosisOpen]=useState(false);
	const {message,modal}=App.useApp();
	const [timing,setTiming]=useState<Timing>();
	const [actionPending,setActionPending]=useState<"apply"|"create"|"prefs">();
	const [confirming,setConfirming]=useState<"create"|"apply">();
	const saving=!!actionPending;
	const [executing,setExecuting]=useState(false);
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
	const fields=useMemo(()=>sampleFieldNames(sample),[sample]);
	const contexts=useMemo(()=>lintContexts(spec.lang,{filter:spec.filter,sort:object?"":spec.sort,transform:spec.transform},fields,object),[spec,fields,object]);
	const lint=useScriptLint(contexts);
	const canWrite=lint.ready && !lint.writeBlocked && !running && !!result && !saving && !(result.count===0 && result.errors>0);
	const canPreview=lint.ready && validRoot && !saving && [spec.filter,spec.sort,spec.transform].some(s=>s.trim());
	const script={
		...spec,
		filter:spec.filter.trim()?spec.filter:"",
		sort:spec.sort.trim()?(object?keyCode:spec.sort):"",
		transform:spec.transform.trim()?spec.transform:""
	};
	function change(patch:Partial<PipelineSpec>) {
		pendingJump.current=undefined;
		setTarget(undefined);
		task.current?.abort();
		setConfirming(undefined);
		setTiming(undefined);
		setDiagnosisOpen(false);
		setSpec(prev=>patch.lang ? session.forLanguage(patch.lang).spec : {...prev,...patch});
		setError("");
		setResult(undefined);
	}
	function close(){task.current?.abort();onClose();}
	async function run(showDiagnosis=false) {
		if(running || !canPreview) return;
		setDiagnosisOpen(false);
		setDiagnosing(showDiagnosis);
		setConfirming(undefined);
		const controller=new AbortController();
		task.current=controller;
		const {signal}=controller;
		setTiming({action:"preview",start:performance.now()});
		setRunning(true);
		setResult(undefined);
		setError("");
		try {
			const {after,count,matched,errors,scanned,limited,warnings,plans,reports}=await samplePipeline(file,script,signal);
			const preview=await previewHead(after,false,1024*1024);
			signal.throwIfAborted();
			setResult({warnings,plans,reports,count,matched,errors,scanned,limited,bytes:after.size,...preview});
			if(showDiagnosis) setDiagnosisOpen(true);
		} catch(e) {if(!signal.aborted)setError(describe(e));}
		finally {if(task.current===controller){setRunning(false);setDiagnosing(false);}}
	}
	async function save(action:"prefs"|"create"|"apply") {
		if(saving || running || (action!=="prefs" && !canWrite)) return;
		setConfirming(undefined);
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
				message.success("配置已保存");
				return;
			} else {
				// Never publish the sampled blob. Re-run the script against the complete document.
				setExecuting(true);
				const stats:Partial<PipelineStats>={};
				const {before,after}=await previewDocument(file,script,signal,action,stats);
				const documentStart=performance.now();
				let original=before;
				try {
					signal.throwIfAborted();
					if(action==="apply") {
						original??=await documentBlob(file,signal);
						await verifySnapshot(original,signal);
						signal.throwIfAborted();
					}
				} catch(error) {
					if(original) releasePipelineFile(original);
					releasePipelineFile(after);
					throw error;
				}
				setExecuting(false);
				if(action==="apply") await onApply(original!,after);
				else await onCreate(after);
				// The active document may have changed. Persist on the source only
				// after the result is visible, and never retry an already applied edit.
				stats.documentMs=performance.now()-documentStart;
				stats.elapsedMs=performance.now()-start;
				const done="已"+timingLabels[action]+"，耗时 "+seconds(stats.elapsedMs);
				try {
					await savePrefs(file.id,{pipeline:spec});
					const details=diagnosis(result?.plans,script,stats);
					const closeSuccess=message.success({duration:7,content:<>{done} <Button size="small" type="link"
						onClick={()=>{
							modal.info({title:"AST 执行诊断",content:details});
							closeSuccess();
						}}>查看诊断</Button></>});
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
	const risk=result && applicationRisk(result);
	const overwriteRisk=file.large && <div>
		当前文件较大，内存不足时可能无法保存修改历史，导致本次操作无法撤销。<br/>
		建议优先选择「应用到新文档」。
	</div>;
	function requestApply(action:"create"|"apply") {
		if(!canWrite) return;
		setDiagnosisOpen(false);
		if(risk || action==="apply") setConfirming(action);
		else void save(action);
	}
	function returnToScript() {
		pendingJump.current=risk?.target;
		setConfirming(undefined);
	}
	function focusAfterClose() {
		const at=pendingJump.current;
		pendingJump.current=undefined;
		if(at) {
			setStage(at.stage);
			setTarget({...at});
		}
	}
	const applyButton=<Tooltip title={confirming?null:"将脚本运行结果覆盖当前json文档"}>
		<span><Button type="primary" disabled={!canWrite} loading={actionPending==="apply"}
			onClick={risk?()=>requestApply("apply"):undefined}>应用到当前文档</Button></span>
	</Tooltip>;
	return <Modal open title="过滤、排序、转换" width={1140} centered maskClosable={false} closable={!saving}
		keyboard={!saving} onCancel={close} footer={null}>
		<div className="json-script-layout" style={{height:"clamp(510px,70dvh,720px)"}}>
			<Flex wrap gap="small" align="center">
				<Segmented disabled={saving} options={stages} value={stage} onChange={value=>setStage(value as Stage)}/>
				<Select aria-label="脚本语言" value={spec.lang} disabled={running||saving} style={{width:148}}
					options={Object.entries(languages).map(([value,label])=>({label,value}))}
					onChange={(lang:Language)=>change({lang})}/>
				<RuntimeControls language={spec.lang} onReady={ready}/>
				<Popover trigger="click" title="AST 执行诊断" content={diagnosis(result?.plans,script,undefined,
					result?.reports && <SampleDiagnosis reports={result.reports} jump={at=>{
						setDiagnosisOpen(false);
						setStage(at.stage);
						setTarget(at);
					}}/>)}
					open={diagnosisOpen && !!result} onOpenChange={open=>{
						if(!open || result) setDiagnosisOpen(open);
						else void run(true);
					}}>
					<Button type="link" size="small" loading={diagnosing} disabled={!result && (!canPreview||running)}>AST 执行诊断</Button>
				</Popover>
			</Flex>
			<Flex vertical gap={4} className="pipeline-inputs">
				<Flex wrap gap="middle" align="center">
					<PipelineVariables sample={sample} stage={stage} lang={spec.lang}/>
					<Typography.Text type="secondary">{
						stage==="filter"?"返回布尔值，保留为真的成员":stage==="sort"?object?"对象仅按键名排序":"返回数字或字符串，其他值排在末尾":"返回新值，保留原始键名或原始索引参数"}</Typography.Text>
				</Flex>
				<ScriptDependencies key={spec.lang} language={spec.lang}/>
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
						{!(object && stage==="sort") && <InsertExample key={spec.lang+stage} disabled={saving||running||!validRoot}
							sample={sample} stage={stage} lang={spec.lang} code={spec[stage]} onInsert={value=>change({[stage]:value})}/>}
						<Button size="small" disabled={saving||running||!spec[stage]} onClick={()=>change({[stage]:""})}>清空此步骤</Button>
					</div>
					<div className="json-script-code" inert={running||saving} style={{background:"#282c34"}}>
						{object && stage==="sort" ? <pre style={{padding:16,color:"white"}}>{spec.sort?keyCode:"保留原始顺序"}</pre> :
							<ScriptCode jumpTo={target?.stage===stage?target:undefined} getWorker={lint.getWorker} runDisabled={!canPreview||running} issues={lint.issues[stage]} checking={lint.pending} busy={saving||running} slot={draft.slots[stage]} pipeline source={sample} language={spec.lang} code={spec[stage]}
								onChange={value=>change({[stage]:value})} onRun={()=>void run()}/>}
					</div>
				</section>
				<section style={{borderColor:token.colorBorderSecondary}}>
					<PipelinePreview text={result?.text??sample} truncated={result?.truncated??headSample.truncated} result={result} sorting={!!script.sort}/>
				</section>
			</div>
			{lint.blocked && lint.blocked!==stage && <Button danger type="link" onClick={()=>setStage(lint.blocked as Stage)}>请先修复{stages.find(s=>s.value===lint.blocked)?.label.slice(2)}脚本错误</Button>}
			{lint.writeBlocked && !lint.blocked && <Typography.Text type="danger" role="alert">
				{stages.find(s=>s.value===lint.writeBlocked)?.label.slice(2)}脚本有错误，可运行预览，修复后才能应用到文档。
				<Button type="link" size="small" onClick={()=>{
					const stage=lint.writeBlocked as Stage;
					const issue=lint.issues[stage]?.find(i=>i.severity==="error");
					setStage(stage);
					setTarget({stage,line:spec[stage].slice(0,issue?.from??0).split("\n").length});
				}}>定位错误</Button>
			</Typography.Text>}
			{result?.reports && <SampleNotice reports={result.reports} open={()=>setDiagnosisOpen(true)}/>}
			{result && result.matched===0 && !result.errors && <Alert showIcon type="info"
				message={result.limited?"已检查 10,000 条，未命中。其余记录未检查，全文仍可能有结果。":"已检查的记录中没有匹配项。"}/>}
			{result && result.errors>0 && <Alert showIcon type="error" message={
				(result.errors>10000 ? "预览异常超过 10,000 次，已停止。":"预览已跳过异常项。")+
				(result.count===0?"没有可用样本，请检查脚本后重新预览。":"新建或应用时将执行全文，遇到脚本异常会停止写入。")
			}/>}
			{(error || (sample&&!validRoot)) && <Alert showIcon type="error" message={error||"逐项处理仅支持根节点为数组或对象的 JSON"}/>}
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
						<span><Button disabled={!canPreview}
							icon={<PlayCircleOutlined/>} onClick={()=>void run()}>运行预览</Button></span>
					</Tooltip>}
				<Tooltip title={confirming?null:"将脚本运行结果新建json文档查看"}>
					<span><Button loading={actionPending==="create"} disabled={!canWrite}
						onClick={()=>requestApply("create")}>应用到新文档</Button></span>
				</Tooltip>
				{risk?applyButton:<Popconfirm title="确认覆盖当前文档吗？" placement="topRight"
					description={overwriteRisk && <div style={{maxWidth:290}}>{overwriteRisk}</div>}
					okText={file.large?"确认覆盖":"确定"} cancelText="取消"
					disabled={!canWrite} open={confirming==="apply" && canWrite}
					onOpenChange={open=>setConfirming(open?"apply":undefined)}
					onConfirm={()=>{if(confirming==="apply") void save("apply");}}>
					<span style={{display:"inline-flex"}}>{applyButton}</span>
				</Popconfirm>}
			</Flex>
			{risk && <Modal open={!!confirming && canWrite} centered maskClosable={false}
				title={risk.slow?"全文执行可能很慢":"全文执行可能较慢"}
				okText={confirming==="apply"?"仍然执行并覆盖":"仍然执行"} cancelText="返回优化脚本"
				okButtonProps={{danger:confirming==="apply"}} onCancel={returnToScript}
				focusable={{focusTriggerAfterClose:false}} afterClose={focusAfterClose}
				onOk={()=>{if(confirming) void save(confirming);}}>
				<Flex vertical gap={10} style={{maxHeight:"60dvh",overflowY:"auto"}}>
					{confirming==="apply"?<Alert type="warning" showIcon message="执行结果将覆盖当前文档" description={overwriteRisk}/>:
						<Typography.Text>将对全文运行脚本并新建文档。</Typography.Text>}
					<Typography.Text>未加速的记录需要交给原语言处理，文件越大，耗时可能越长。</Typography.Text>
					<Flex vertical gap={4}>{risk.details.map((text,i)=><div key={i}>{text}</div>)}</Flex>
					<Typography.Text strong>优化建议</Typography.Text>
					{risk.advice.map(text=><div key={text}>{text}</div>)}
				</Flex>
			</Modal>}
		</div>
	</Modal>;
}
