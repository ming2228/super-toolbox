import {listArrayPaths, listLoopVariableHints, markJsonVariables, readVariable} from "../../../../shared/httpClientLoopValues.ts";
import type {HttpRequest} from "../../http/httpClient.ts";
import type {LoopConfig, LoopSavedConfig, LoopAssertionStatus, LoopResultsPage, LoopResultSummary, LoopRunSnapshot} from "../../../../shared/httpClientLoop.ts";
import {syncPathItems} from "./requestUrlParams.ts";

export function needsTerminalLoopRefresh(run:Pick<LoopRunSnapshot,"id"|"state"|"resultCount">|null, runId:string, total:number|null, states:string[]):boolean {
 return !!run&&run.id===runId&&run.state!=="running"&&run.state!=="stopping"&&
  ((total!==null&&total<run.resultCount)||states.includes("running"));
}

export function initializeLoopConfig(source: HttpRequest & {caseId?: string | null}, environmentId: string | null, saved?: LoopSavedConfig | null): {config: LoopConfig; mismatched: boolean} {
 const matches = !!saved && saved.requestId === source.id && saved.caseId === (source.caseId ?? null);
 const restored = matches ? structuredClone(saved) : null;
 if (restored) delete (restored as Partial<LoopSavedConfig>).updateAt;
 const config: LoopConfig = restored ?? {
  requestId: source.id, caseId: source.caseId ?? null, environmentId,
  variables: [], indexRules: [], execution: {mode:"count",count:1,stopCondition:{join:"and",items:[]},intervalMs:0,onError:"stop"},
  requestParams: structuredClone({path:source.path ?? [],query:source.query ?? [],headers:source.headers ?? [],bodyMode:source.bodyMode,bodyText:source.bodyText,formItems:source.formItems ?? [],authMode:source.authMode,auth:source.auth})
 };
 // Keep matching saved values; newly introduced placeholders take their current source value.
 config.requestParams.path=syncPathItems(source.url,[...(source.path ?? []),...config.requestParams.path]);
 return {config,mismatched:!!saved && !matches};
}
export function loopAssertionLabel(status: LoopAssertionStatus): string {
 return {running:"执行中",passed:"通过",failed:"失败",none:"无断言","not-run":"未执行"}[status];
}
export function loopVariableHints(config: LoopConfig, base: string[]): string[] {
 return [...new Set([...base,...listLoopVariableHints(config.variables,config.indexRules)])];
}
export function loopArrayOptions(config: LoopConfig): {value:string;label:string}[] {
 const vars=Object.fromEntries(config.variables.map(v=>[v.name,v.value]));
 markJsonVariables(vars,config.variables.filter(v=>v.valueType==="json").map(v=>v.name));
 return listArrayPaths(config.variables).map(value=>{
  try {
   const array=readVariable(value,vars);
   return {value,label: value + (Array.isArray(array) ? `（长度 ${array.length}）` : "")};
  } catch { return {value,label:value}; }
 });
}
export function shouldRefreshLoopDetail(runId: string, iteration: number | null, loaded: {runId:string;iteration:number;state:"running"|"finished"|"error"|"stopped"} | null): boolean {
 if (iteration === null) return false;
 return !loaded || loaded.runId !== runId || loaded.iteration !== iteration || loaded.state === "running";
}
export function mergeLoopAssertions<T>(local: T[], inherited: T[] = []): T[] { return [...inherited, ...local]; }

export type LoopPageRequest = {id:number;runId:string;page:number;pageSize:number};
export type LoopResultsState = {
 runId:string|null;page:number;pageSize:number;total:number;rows:LoopResultSummary[];
 pending:LoopPageRequest|null;loaded:boolean;error:string;
};
type LoopResultsAction =
 | {type:"run";runId:string|null;total:number}
 | {type:"select";page:number;pageSize:number}
 | {type:"loading";request:LoopPageRequest}
 | {type:"loaded";request:LoopPageRequest;result:LoopResultsPage}
 | {type:"failed";request:LoopPageRequest;error:string};
export function initialLoopResultsState():LoopResultsState {
 return {runId:null,page:1,pageSize:20,total:0,rows:[],pending:null,loaded:false,error:""};
}
export function reduceLoopResults(state:LoopResultsState,action:LoopResultsAction):LoopResultsState {
 if(action.type==="run") {
  if(action.runId!==state.runId)return {...initialLoopResultsState(),pageSize:state.pageSize,runId:action.runId,total:action.total};
  return {...state,total:Math.max(state.total,action.total)};
 }
 if(action.type==="select") {
  const page=action.pageSize===state.pageSize?Math.max(1,action.page):1;
  if(page===state.page&&action.pageSize===state.pageSize)return state;
  return {...state,page,pageSize:action.pageSize,rows:[],pending:null,loaded:false,error:""};
 }
 const request=action.request;
 if(request.runId!==state.runId||request.page!==state.page||request.pageSize!==state.pageSize)return state;
 if(action.type==="loading")return state.pending?state:{...state,pending:request,error:""};
 if(state.pending?.id!==request.id)return state;
 if(action.type==="failed")return {...state,pending:null,error:action.error};
 if(action.result.runId!==state.runId||action.result.page!==state.page||action.result.pageSize!==state.pageSize)return state;
 return {...state,rows:action.result.rows,total:Math.max(state.total,action.result.total),pending:null,loaded:true,error:""};
}
