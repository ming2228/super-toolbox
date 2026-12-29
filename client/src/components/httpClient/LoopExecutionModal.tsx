import {memo, useEffect, useMemo, useRef, useState} from "react";
import {Alert, Button, ConfigProvider, Drawer, Flex, Modal, Select, Space, Table, Tabs, Tag, Typography, message} from "antd";
import type {LoopConfig, LoopResult, LoopRunSnapshot} from "../../../../shared/httpClientLoop.ts";
import httpClient, {type HttpAssertion, type HttpEnvironment, type HttpOp, type HttpRequest, type HttpRequestSummary} from "../../http/httpClient.ts";
import {initializeLoopConfig, loopAssertionLabel, loopVariableHints, shouldRefreshLoopDetail, mergeLoopAssertions, initialLoopResultsState, reduceLoopResults, needsLoopPage, needsTerminalLoopRefresh} from "./LoopState.ts";
import {LoopRequestEditor, LoopRunSettings} from "./LoopConfigEditor.tsx";
import {AssertionEditor, OpsEditor} from "./OpsPanel.tsx";
import {HttpResponsePanel} from "./HttpResponsePanel.tsx";
import {syncPathItems} from "./requestUrlParams.ts";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";
import {createLoopPoller} from "./LoopPolling.ts";
import {LoopExportButton} from "./LoopExportButton.tsx";
import "./LoopExecutionModal.css";

type Props = {
 open:boolean; source:HttpRequest & {caseId?:string|null}; environments:HttpEnvironment[]; environmentId:string|null;
 onClose:()=>void; beforeStart:()=>Promise<void>; onRunningChange?:(running:boolean)=>void;
 inheritedAssertions?:HttpAssertion[]; inheritedPreOps?:HttpOp[]; inheritedPostOps?:HttpOp[]; requests?:HttpRequestSummary[]; varNames?:string[]; sending?:boolean;
};
const active=(run:LoopRunSnapshot|null)=>run?.state==="running"||run?.state==="stopping";
const errorText=(e:unknown)=>e instanceof Error?e.message:String(e);
function unwrap<T>(result:AppClient.Result<T>):T { if(!result.success) throw new Error(result.message); return result.result; }

const LoopVariables=memo(function LoopVariables({values}:{values:LoopResult["variables"]}) {
 return <div className="http-loop-values">{Object.entries(values).map(([key,value])=><div key={key}><strong>{key}</strong> = {typeof value==="string"?value:JSON.stringify(value)}</div>)}</div>;
});

function VariableSnapshot({title,values}:{title:string;values:LoopResult["variables"]}) {
 const [viewed,setViewed]=useState(false);
 const text=useMemo(()=>viewed?JSON.stringify(values,null,2):"",[viewed,values]);
 return <details onToggle={e=>{if(e.currentTarget.open)setViewed(true);}}>
  <summary>{title}</summary>
  {viewed&&<pre className="http-client-code-block">{text}</pre>}
 </details>;
}

const LoopDetail=memo(function LoopDetail({detail,resetKey}:{detail:LoopResult;resetKey:string}) {
 return <>
  <Space wrap>
   <Typography.Text>{new Date(detail.startedAt).toLocaleString()} / {detail.durationMs} ms</Typography.Text>
   <Tag>断言：{loopAssertionLabel(detail.assertionStatus)}</Tag>
   {detail.truncated&&<Tag color="warning">结果已截断</Tag>}
  </Space>
  {detail.error&&<Alert type="error" title={detail.error}/>}
  <VariableSnapshot title="发送前变量快照" values={detail.variables}/>
  <VariableSnapshot title="后置变量" values={detail.postVariables}/>
  {(detail.response||detail.partialResponse)
   ?<div className="http-client-response"><HttpResponsePanel response={detail.response ?? detail.partialResponse!} resetKey={resetKey}/></div>
   :<Alert type="info" title="本轮尚无 HTTP 响应"/>}
 </>;
});

export function LoopExecutionModal({open,source,environments,environmentId,onClose,beforeStart,onRunningChange,inheritedAssertions=[],inheritedPreOps=[],inheritedPostOps=[],requests=[],varNames=[],sending=false}:Props) {
 const pageActive=useKeepAliveActive();
 const expanded=useRef(open);expanded.current=open;
 const canReadResults=()=>expanded.current&&pageActive&&!document.hidden;
 const [config,setConfig]=useState<LoopConfig>(()=>initializeLoopConfig(source,environmentId).config);
 const [maxConcurrency,setMaxConcurrency]=useState(1);
 const [mismatched,setMismatched]=useState(false);
 const [loading,setLoading]=useState(false);
 const [busy,setBusy]=useState(false);
 const [run,setRun]=useState<LoopRunSnapshot|null>(null);
 const runRef=useRef<LoopRunSnapshot|null>(null);
 const pollerRef=useRef<ReturnType<typeof createLoopPoller>|null>(null);
 const [results,setResults]=useState(initialLoopResultsState);
 const resultsRef=useRef(results);
 const pageRequestId=useRef(0);
 const refreshResultsRef=useRef<()=>void>(()=>{});
 const refreshDetailRef=useRef<(force?:boolean)=>void>(()=>{});
 const sourceEpoch=useRef(0);
 const mounted=useRef(true);
 const [pollError,setPollError]=useState("");
 const [preview,setPreview]=useState(false);
 const [files,setFiles]=useState<Record<string,File>>({});
 const [selected,setSelected]=useState<number|null>(null);
 const selectedRef=useRef<number|null>(null);
 const [detail,setDetail]=useState<LoopResult|null>(null);
 const loadedDetailRef=useRef<{runId:string;iteration:number;state:LoopResult["state"]}|null>(null);
 const [detailError,setDetailError]=useState("");
 const [detailLoading,setDetailLoading]=useState(false);
 const detailRequestId=useRef(0);
 const pendingDetail=useRef<{id:number;runId:string;iteration:number}|null>(null);
 const [configHeight,setConfigHeight]=useState(52);
 const layoutRef=useRef<HTMLDivElement>(null);
 const initialized=useRef(false);
 const running=active(run);
 const hints=useMemo(()=>loopVariableHints(config,varNames),[config,varNames]);
 const sourceRef=useRef(source);sourceRef.current=source;
 const envRef=useRef(environmentId);envRef.current=environmentId;
 const runningCallback=useRef(onRunningChange);runningCallback.current=onRunningChange;
 const changeResults=(action:Parameters<typeof reduceLoopResults>[1])=>{
  const next=reduceLoopResults(resultsRef.current,action);resultsRef.current=next;setResults(next);
 };
 refreshResultsRef.current=()=>{
  const current=resultsRef.current;
  if(!mounted.current||!canReadResults()||!current.runId||!needsLoopPage(current))return;
  const wasActive=active(runRef.current);
  const request={id:++pageRequestId.current,runId:current.runId,page:current.page,pageSize:current.pageSize};
  changeResults({type:"loading",request});
  void httpClient.getLoopResults(request.runId,request.page,request.pageSize).then(result=>{
   if(!mounted.current||resultsRef.current.pending!==request)return;
   const page=unwrap(result);changeResults({type:"loaded",request,result:page});
   if(wasActive&&needsTerminalLoopRefresh(runRef.current,request.runId,page.total,page.rows.map(row=>row.state)))refreshResultsRef.current();
  }).catch(e=>{if(mounted.current)changeResults({type:"failed",request,error:errorText(e)});});
 };
 refreshDetailRef.current=(force=false)=>{
  const current=runRef.current;const iteration=selectedRef.current;
  if(!mounted.current||!canReadResults()||!current||iteration===null||pendingDetail.current)return;
  if(!force&&!shouldRefreshLoopDetail(current.id,iteration,loadedDetailRef.current))return;
  const request={id:++detailRequestId.current,runId:current.id,iteration};pendingDetail.current=request;
  setDetailLoading(true);setDetailError("");
  let catchUp=false;
  void httpClient.getLoopResult(current.id,iteration).then(result=>{
   if(!mounted.current||pendingDetail.current!==request)return;
   const next=unwrap(result);loadedDetailRef.current={runId:request.runId,iteration,state:next.state};setDetail(next);
   catchUp=active(current)&&needsTerminalLoopRefresh(runRef.current,request.runId,null,[next.state]);
  }).catch(e=>{if(mounted.current&&pendingDetail.current===request)setDetailError(errorText(e));}).finally(()=>{
   if(mounted.current&&pendingDetail.current===request){pendingDetail.current=null;setDetailLoading(false);if(catchUp)refreshDetailRef.current();}
  });
 };
 const clearDetail=()=>{
  selectedRef.current=null;setSelected(null);setDetail(null);loadedDetailRef.current=null;pendingDetail.current=null;setDetailError("");setDetailLoading(false);
 };
 const applyRun=(next:LoopRunSnapshot|null)=>{
  if(runRef.current?.id!==next?.id)clearDetail();
  const prev=runRef.current;
  if(prev?.id!==next?.id||prev?.state!==next?.state||prev?.resultCount!==next?.resultCount||
     prev?.completed!==next?.completed||prev?.failed!==next?.failed||prev?.succeeded!==next?.succeeded||
     prev?.total!==next?.total||prev?.error!==next?.error){runRef.current=next;setRun(next);}
  changeResults({type:"run",runId:next?.id??null,total:next?.resultCount??0});
  refreshResultsRef.current();refreshDetailRef.current();
 };

 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;pendingDetail.current=null;};},[]);
 useEffect(()=>{
  ++sourceEpoch.current;initialized.current=false;setConfig(initializeLoopConfig(sourceRef.current,envRef.current).config);
  setFiles({});setPollError("");setMismatched(false);applyRun(null);
 },[source.id,source.caseId]);

 useEffect(()=>{
  if(!open || initialized.current) return;
  let cancelled=false;setLoading(true);
  Promise.all([httpClient.getLoopConfig(),httpClient.getLoopLimits()]).then(([result,limits])=>{
   if(cancelled)return;
   const saved=unwrap(result);const restored=initializeLoopConfig(sourceRef.current,envRef.current,saved);
   const max=unwrap(limits).maxConcurrency;
   setMaxConcurrency(max);
   const {execution}=restored.config;
   setConfig({...restored.config,execution:{...execution,concurrency:Math.min(max,execution.concurrency??1)}});setMismatched(restored.mismatched);initialized.current=true;
  }).catch(e=>{if(!cancelled)message.error(errorText(e));}).finally(()=>{if(!cancelled)setLoading(false);});
  return()=>{cancelled=true;};
 },[open,source.id,source.caseId]);
 useEffect(()=>{
  setConfig(prev=>({...prev,requestParams:{...prev.requestParams,path:syncPathItems(source.url,[...source.path,...prev.requestParams.path])}}));
 },[source.url,source.path]);
 // Source selection checks once; only an active task keeps the timer alive when collapsed.
 useEffect(()=>{
  const poller=createLoopPoller({expanded:()=>expanded.current,readRun:()=>runRef.current,
   current:async()=>unwrap(await httpClient.currentLoop(source.id,source.caseId)),
   getRun:async id=>unwrap(await httpClient.getLoopRun(id)),applyRun,
   onError:error=>setPollError(error===null?"":errorText(error))});
  pollerRef.current=poller;
  return()=>{poller.dispose();pollerRef.current=null;runningCallback.current?.(false);};
 },[source.id,source.caseId]);
 useEffect(()=>{
  const poller=pollerRef.current!;
  const sync=()=>{if(!pageActive||document.hidden)poller.pause();else void poller.resume();};
  document.addEventListener("visibilitychange",sync);sync();
  return()=>document.removeEventListener("visibilitychange",sync);
 },[source.id,source.caseId,pageActive]);
 useEffect(()=>{if(open)void pollerRef.current?.refresh();},[open]);
 useEffect(()=>{runningCallback.current?.(running);},[running]);
 useEffect(()=>{
  selectedRef.current=selected;pendingDetail.current=null;loadedDetailRef.current=null;setDetail(null);setDetailError("");setDetailLoading(false);
  refreshDetailRef.current();
 },[selected,run?.id]);
 const validate=()=>{
  const names=new Set<string>();
  for(const v of config.variables){if(!v.name.trim()||names.has(v.name))throw new Error("变量名不能为空或重复");names.add(v.name);if(v.valueType==="json"){try{JSON.parse(v.value);}catch{throw new Error(`变量 ${v.name} 的 JSON 无效`);}}}
  for(const r of config.indexRules){if(!r.name.trim()||names.has(r.name))throw new Error("索引变量名不能为空或与变量重复");names.add(r.name);if(!r.arrayPath)throw new Error("请选择索引的数组路径");}
 };
 const save=async(start:boolean)=>{
  const epoch=sourceEpoch.current;
  setBusy(true);
  try{
   validate();
   if(start)await beforeStart();
   if(epoch!==sourceEpoch.current)return;
   unwrap(await httpClient.saveLoopConfig(config));setMismatched(false);
   if(epoch!==sourceEpoch.current)return;
   if(start){
    const selectedFiles=config.requestParams.bodyMode==="multipart"?config.requestParams.formItems.filter(x=>x.kind==="file"&&x.enabled!==false&&x.key).flatMap(x=>files[x.id]?[{id:x.id,file:files[x.id]}]:[]):[];
    const next=unwrap(await httpClient.startLoop(config,selectedFiles));if(epoch===sourceEpoch.current){applyRun(next);void pollerRef.current?.refresh();}
   }else message.success("循环配置已保存");
  }catch(e){message.error(errorText(e));}finally{setBusy(false);}
 };
 const stop=async()=>{
  if(!run)return;setBusy(true);const epoch=sourceEpoch.current;
  try{const next=unwrap(await httpClient.stopLoop(run.id));if(epoch===sourceEpoch.current)applyRun(next);}catch(e){message.error(errorText(e));}finally{setBusy(false);}
 };
 const assertions=mergeLoopAssertions(source.assertions,inheritedAssertions);
 const preOps=[...inheritedPreOps,...source.preOps];const postOps=[...inheritedPostOps,...source.postOps];
 const summary=`已执行 ${run?.completed??0} 次 / 成功 ${run?.succeeded??0} / 失败 ${run?.failed??0}`;
 const pickFile=(id:string,file:File|null)=>setFiles(prev=>{const next={...prev};if(file)next[id]=file;else delete next[id];return next;});
 return <>
 <Modal open={open} title={`循环执行 · ${source.name}`} width={1200} className="http-loop-modal" style={{top:24,maxWidth:"calc(100vw - 48px)"}} onCancel={onClose} footer={<Flex justify="space-between" align="center" wrap gap={8}><Typography.Text>{summary}</Typography.Text><Space><Button onClick={onClose}>{running?"收起弹窗":"关闭"}</Button><Button disabled={running||busy||loading} loading={busy&&!running} onClick={()=>void save(false)}>保存配置</Button>{running?<Button danger loading={busy||run?.state==="stopping"} onClick={()=>void stop()}>终止执行</Button>:<Button type="primary" disabled={loading||busy||sending} loading={busy} onClick={()=>void save(true)}>开始执行</Button>}</Space></Flex>}>
  <div className="http-loop-top"><Flex gap={12} justify="space-between" align="center" wrap><Typography.Text code>{source.method} {source.url}</Typography.Text><Space>环境<Select aria-label="循环运行环境" value={config.environmentId??""} disabled={running||busy||loading} style={{width:180}} options={[{value:"",label:"不使用环境"},...environments.map(e=>({value:e.id,label:e.name}))]} onChange={id=>setConfig({...config,environmentId:id||null})}/></Space></Flex>
  <Flex gap={8} align="center" wrap><Typography.Text type="secondary">前置：沿用接口（{preOps.length}）　后置：沿用接口（{postOps.length}）　断言：沿用接口（{assertions.length}）</Typography.Text><Button type="link" size="small" onClick={()=>setPreview(true)}>查看</Button></Flex>
  {mismatched&&<Alert type="info" showIcon title="已保存配置属于其他接口或用例，当前从源请求初始化；保存会覆盖全局配置。"/>}
  {pollError&&<Alert type="warning" title={`状态刷新失败：${pollError}`} showIcon/>}
  </div>
  <div className="http-loop-layout" ref={layoutRef}>
   <div className="http-loop-config" style={{height:`${configHeight}%`}}>
    <Tabs items={[
     {key:"settings",label:"运行设置",children:<ConfigProvider componentDisabled={running||busy||loading}><LoopRunSettings maxConcurrency={maxConcurrency} config={config} onChange={setConfig} hints={hints}/></ConfigProvider>},
     {key:"request",label:"请求参数",children:<ConfigProvider componentDisabled={running||busy||loading}><LoopRequestEditor disabled={running||busy||loading} params={config.requestParams} onChange={requestParams=>setConfig({...config,requestParams})} hints={hints} files={files} onPickFile={pickFile}/></ConfigProvider>}
    ]}/>
   </div>
   <div className="http-loop-resize" role="separator" aria-label="调整配置与结果高度" tabIndex={0} onKeyDown={e=>{if(e.key==="ArrowUp"||e.key==="ArrowDown"){e.preventDefault();setConfigHeight(x=>Math.max(20,Math.min(75,x+(e.key==="ArrowUp"?-5:5))));}}} onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);}} onPointerMove={e=>{if(!e.currentTarget.hasPointerCapture(e.pointerId)||!layoutRef.current)return;const rect=layoutRef.current.getBoundingClientRect();setConfigHeight(Math.max(20,Math.min(75,(e.clientY-rect.top)/rect.height*100)));}} onPointerUp={e=>e.currentTarget.releasePointerCapture(e.pointerId)}/>
   <div className="http-loop-results"><Flex gap={8} align="center" wrap><Typography.Text strong>执行结果 · {summary}</Typography.Text>{run&&<Tag color={running?"processing":run.state==="error"?"error":"default"}>{({running:"执行中",stopping:"终止中",finished:"已完成",stopped:"已终止",error:"运行错误"})[run.state]}</Tag>}{run?.total!==null&&run&&<Typography.Text type="secondary">目标 {run.total} 次</Typography.Text>}
    {open&&run&&<LoopExportButton key={run.id} runId={run.id} completed={run.completed} onImported={onClose}/>}
   </Flex>
   {run?.error&&<Alert type="error" title={run.error}/>}
   {results.error&&<Alert type="warning" showIcon title={`结果加载失败：${results.error}`} action={<Button size="small" onClick={()=>refreshResultsRef.current()}>重试</Button>}/>}
   <Table size="small" pagination={{current:results.page,pageSize:results.pageSize,total:results.total,showSizeChanger:true,pageSizeOptions:[20,50,100],showTotal:total=>`共 ${total} 条`,onChange:(page,pageSize)=>{changeResults({type:"select",page,pageSize});refreshResultsRef.current();}}} loading={!!results.pending&&!results.loaded} rowKey="iteration" dataSource={results.rows} scroll={{x:850}} locale={{emptyText:results.error?"结果暂不可用":"尚未执行"}} columns={[
    {title:"轮次",dataIndex:"iteration",width:65},
    {title:"变量名与值",dataIndex:"variables",render:values=><LoopVariables values={values}/>},
    {title:"执行时间 / 耗时",width:175,render:(_,row)=><>{new Date(row.startedAt).toLocaleTimeString()} / {row.durationMs} ms</>},
    {title:"HTTP 状态",dataIndex:"status",width:100,render:status=>status??"—"},
    {title:"断言",dataIndex:"assertionStatus",width:85,render:status=><Tag color={status==="failed"?"error":status==="passed"?"success":"default"}>{loopAssertionLabel(status)}</Tag>},
    {title:"状态 / 操作",width:160,render:(_,row)=><><Typography.Text type={row.error?"danger":undefined}>{row.error??({running:"执行中",finished:"完成",error:"错误",stopped:"终止"})[row.state]}</Typography.Text><Button type="link" size="small" onClick={()=>setSelected(row.iteration)}>详情</Button></>}
   ]}/></div>
  </div>
 </Modal>
 <Modal open={preview} title="源接口处理器（只读）" onCancel={()=>setPreview(false)} footer={<Button onClick={()=>setPreview(false)}>关闭</Button>} width={1000}>
  <Tabs items={[{key:"pre",label:"前置",children:<fieldset disabled className="http-loop-preview"><OpsEditor ops={preOps} onChange={()=>{}} requests={requests} phase="pre" readOnly varNames={hints}/></fieldset>},{key:"post",label:"后置",children:<fieldset disabled className="http-loop-preview"><OpsEditor ops={postOps} onChange={()=>{}} requests={requests} phase="post" readOnly varNames={hints}/></fieldset>},{key:"assertions",label:"断言",children:<ConfigProvider componentDisabled><fieldset disabled className="http-loop-preview"><AssertionEditor assertions={assertions} onChange={()=>{}} readOnly varNames={hints}/></fieldset></ConfigProvider>}]} />
 </Modal>
 <Drawer open={selected!==null} width="min(900px, 90vw)" title={`第 ${selected??""} 轮详情`} onClose={()=>setSelected(null)} extra={running?<Button danger loading={busy||run?.state==="stopping"} onClick={()=>void stop()}>终止执行</Button>:null} className="http-loop-detail" loading={detailLoading&&!detail}>
  {detailError&&<Alert type="error" showIcon title={detailError} action={<Button size="small" onClick={()=>refreshDetailRef.current(true)}>重试</Button>}/>}
  {detail&&<LoopDetail detail={detail} resetKey={`${run?.id}:${selected}`}/>}
 </Drawer>
 </>;
}
