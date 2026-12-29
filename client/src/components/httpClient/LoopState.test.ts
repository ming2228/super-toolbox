import {test} from "node:test";
import assert from "node:assert/strict";
import {initializeLoopConfig, loopAssertionLabel} from "./LoopState.ts";
import type {HttpRequest} from "../../http/httpClient.ts";
const source = {id:"r1", caseId:null, url:"{{base}}/users/{id}", path:[{key:"id",value:"source"}], query:[{key:"q",value:"draft"}], headers:[], bodyMode:"json", bodyText:"{}", formItems:[], authMode:"none", auth:{}} as unknown as HttpRequest;
test("initializes an independent config from the effective draft", () => {
 const {config,mismatched}=initializeLoopConfig(source,"env");
 assert.equal(mismatched,false); assert.equal(config.environmentId,"env"); assert.equal(config.requestParams.query[0].value,"draft");
 config.requestParams.query[0].value="loop"; assert.equal(source.query[0].value,"draft");
 assert.equal(config.execution.mode,"count"); assert.equal(config.execution.count,1);
});
test("restores only the same request and case and synchronizes current path names",()=>{
 const {config}=initializeLoopConfig(source,"env"); config.requestParams.path=[{key:"id",value:"saved"},{key:"old",value:"gone"}]; config.requestParams.query=[];
 const saved={...config,updateAt:1};
 const restored=initializeLoopConfig({...source,url:"/users/{id}/{new}",path:[...source.path,{key:"new",value:"current"}]},null,saved);
 assert.deepEqual(restored.config.requestParams.path.map(x=>[x.key,x.value]),[["id","saved"],["new","current"]]); assert.deepEqual(restored.config.requestParams.query,[]);
 assert.equal(initializeLoopConfig({...source,caseId:"case"},null,saved).mismatched,true);
 assert.equal(initializeLoopConfig({...source,id:"r2"},null,saved).config.requestParams.query[0].value,"draft");
 assert.deepEqual(initializeLoopConfig({...source,url:"{{base}}/users"},null,saved).config.requestParams.path,[]);
});
test("keeps HTTP independent from assertion result labels",()=>{
 assert.equal(loopAssertionLabel("none"),"无断言"); assert.equal(loopAssertionLabel("not-run"),"未执行"); assert.equal(loopAssertionLabel("failed"),"失败"); assert.equal(loopAssertionLabel("running"),"执行中");
});
test("restored saved metadata never leaks into the strict configuration wire body",()=>{
 const {config}=initializeLoopConfig(source,null);
 const restored=initializeLoopConfig(source,null,{...config,updateAt:123}).config;
 assert.equal("updateAt" in restored,false);
});
test("offers typed nested arrays and dynamic index paths without hiding valid hints for incomplete JSON",async()=>{
 const {loopVariableHints,loopArrayOptions}=await import("./LoopState.ts");
 const {config}=initializeLoopConfig(source,null);
 config.variables=[{name:"data",valueType:"json",value:'{"users":[{"id":1},{"id":2}],"empty":[]}'},{name:"unfinished",valueType:"json",value:'{'}];
 config.indexRules=[{name:"i",arrayPath:"data.users",mode:"increment"}];
 assert.ok(loopVariableHints(config,["envToken"]).includes("data.users[i].id"));
 assert.ok(loopVariableHints(config,["envToken"]).includes("data.users.length"));
 assert.ok(loopVariableHints(config,["envToken"]).includes("envToken"));
 assert.deepEqual(loopArrayOptions(config),[{value:"data.users",label:"data.users（长度 2）"},{value:"data.empty",label:"data.empty（长度 0）"}]);
});
test("duplicate or incomplete variable drafts remain editable without crashing array suggestions",async()=>{
 const {loopArrayOptions}=await import("./LoopState.ts");const {config}=initializeLoopConfig(source,null);
 config.variables=[{name:"data",valueType:"json",value:'{"users":[]}'},{name:"data",valueType:"json",value:'{'}];
 assert.doesNotThrow(()=>loopArrayOptions(config));
});
test("preserves loaded terminal detail when its row is on another page",async()=>{
 const {shouldRefreshLoopDetail}=await import("./LoopState.ts");
 const loaded={runId:"run",iteration:1,state:"finished" as const};
 // Pagination can hide the selected row; the fetched terminal detail stays authoritative.
 assert.equal(shouldRefreshLoopDetail("run",1,loaded),false);
 assert.equal(shouldRefreshLoopDetail("run",null,loaded),false);
});
test("new selections and runs load detail, and running detail refreshes independently of the visible page",async()=>{
 const {shouldRefreshLoopDetail}=await import("./LoopState.ts");
 assert.equal(shouldRefreshLoopDetail("run",2,{runId:"run",iteration:1,state:"finished"}),true);
 assert.equal(shouldRefreshLoopDetail("new-run",1,{runId:"run",iteration:1,state:"finished"}),true);
 assert.equal(shouldRefreshLoopDetail("run",1,null),true);
 assert.equal(shouldRefreshLoopDetail("run",1,{runId:"run",iteration:1,state:"running"}),true);
 for(const state of ["finished","error","stopped"] as const) assert.equal(shouldRefreshLoopDetail("run",1,{runId:"run",iteration:1,state}),false);
});
test("case assertion preview includes inherited request assertions before local case assertions",async()=>{
 const {mergeLoopAssertions}=await import("./LoopState.ts");
 const inherited=[{type:"status",value:200}];const local=[{type:"body",value:"case"}];
 assert.deepEqual(mergeLoopAssertions(local,inherited),[...inherited,...local]);
 assert.deepEqual(mergeLoopAssertions(local),local);
 assert.notEqual(mergeLoopAssertions(local),local);
 assert.deepEqual(inherited,[{type:"status",value:200}]);
});
test("result pagination keeps the chosen page while results grow, and resets for a new run or page size",async()=>{
 const {initialLoopResultsState,reduceLoopResults}=await import("./LoopState.ts");
 let state=reduceLoopResults(initialLoopResultsState(),{type:"run",runId:"a",total:141});
 state=reduceLoopResults(state,{type:"select",page:6,pageSize:20});
 state=reduceLoopResults(state,{type:"run",runId:"a",total:160});
 assert.equal(state.page,6);assert.equal(state.total,160);
 state=reduceLoopResults(state,{type:"select",page:6,pageSize:50});
 assert.equal(state.page,1);assert.equal(state.pageSize,50);
 state=reduceLoopResults(state,{type:"run",runId:"b",total:1});
 assert.equal(state.page,1);assert.equal(state.total,1);assert.deepEqual(state.rows,[]);
 state=reduceLoopResults(state,{type:"run",runId:null,total:0});
 assert.equal(state.runId,null);assert.equal(state.total,0);
});
test("late result responses cannot replace a newer page, page size, or run",async()=>{
 const {initialLoopResultsState,reduceLoopResults}=await import("./LoopState.ts");
 const row={iteration:1,startedAt:1,durationMs:1,state:"finished" as const,variables:{},status:200,assertionStatus:"none" as const,error:null,truncated:false};
 let state=reduceLoopResults(initialLoopResultsState(),{type:"run",runId:"a",total:141});
 const first={id:1,runId:"a",page:1,pageSize:20};
 state=reduceLoopResults(state,{type:"loading",request:first});
 state=reduceLoopResults(state,{type:"select",page:2,pageSize:20});
 const second={id:2,runId:"a",page:2,pageSize:20};
 state=reduceLoopResults(state,{type:"loading",request:second});
 const waiting=state;
 state=reduceLoopResults(state,{type:"loaded",request:first,result:{runId:"a",page:1,pageSize:20,total:141,rows:[row]}});
 assert.equal(state,waiting);
 state=reduceLoopResults(state,{type:"failed",request:first,error:"old failure"});assert.equal(state,waiting);
 state=reduceLoopResults(state,{type:"loaded",request:second,result:{runId:"a",page:2,pageSize:20,total:141,rows:[{...row,iteration:21}]}});
 assert.equal(state.rows[0].iteration,21);
 state=reduceLoopResults(state,{type:"select",page:1,pageSize:50});
 const resized=state;
 assert.equal(reduceLoopResults(state,{type:"loaded",request:second,result:{runId:"a",page:2,pageSize:20,total:141,rows:[row]}}),resized);
 state=reduceLoopResults(state,{type:"run",runId:"b",total:0});
 assert.deepEqual(reduceLoopResults(state,{type:"loaded",request:second,result:{runId:"a",page:2,pageSize:20,total:141,rows:[row]}}).rows,[]);
});
test("poll refreshes keep existing rows and slow requests owned until completion, with failures retryable",async()=>{
 const {initialLoopResultsState,reduceLoopResults}=await import("./LoopState.ts");
 const row={iteration:1,startedAt:1,durationMs:1,state:"running" as const,variables:{},status:null,assertionStatus:"running" as const,error:null,truncated:false};
 let state=reduceLoopResults(initialLoopResultsState(),{type:"run",runId:"a",total:1});
 const request={id:1,runId:"a",page:1,pageSize:20};
 state=reduceLoopResults(state,{type:"loading",request});
 const pending=state;
 assert.equal(reduceLoopResults(state,{type:"loading",request:{...request,id:2}}),pending);
 state=reduceLoopResults(state,{type:"loaded",request,result:{runId:"a",page:1,pageSize:20,total:2,rows:[row]}});
 // A state lookup can predate the page response; its lower total must not rewind pagination.
 state=reduceLoopResults(state,{type:"run",runId:"a",total:1});assert.equal(state.total,2);
 const refresh={...request,id:3};state=reduceLoopResults(state,{type:"loading",request:refresh});
 assert.equal(state.rows[0].iteration,1);
 state=reduceLoopResults(state,{type:"failed",request:refresh,error:"offline"});
 assert.equal(state.pending,null);assert.equal(state.error,"offline");assert.equal(state.rows[0].iteration,1);
 const retry={...request,id:4};state=reduceLoopResults(state,{type:"loading",request:retry});
 state=reduceLoopResults(state,{type:"loaded",request:retry,result:{runId:"a",page:1,pageSize:20,total:2,rows:[{...row,state:"finished"}]}});
 assert.equal(state.error,"");assert.equal(state.rows[0].state,"finished");
});
test("an empty page remains loaded during background polling, while a page change needs a new initial load",async()=>{
 const {initialLoopResultsState,reduceLoopResults}=await import("./LoopState.ts");
 let state=reduceLoopResults(initialLoopResultsState(),{type:"run",runId:"a",total:0});
 const request={id:1,runId:"a",page:1,pageSize:20};
 state=reduceLoopResults(state,{type:"loading",request});assert.equal(state.loaded,false);
 state=reduceLoopResults(state,{type:"loaded",request,result:{runId:"a",page:1,pageSize:20,total:0,rows:[]}});
 state=reduceLoopResults(state,{type:"loading",request:{...request,id:2}});assert.equal(state.loaded,true);
 state=reduceLoopResults(state,{type:"select",page:2,pageSize:20});assert.equal(state.loaded,false);
});
test("terminal runs catch up a stale in-flight page or detail without restarting status polling",async()=>{
 const {needsTerminalLoopRefresh}=await import("./LoopState.ts");
 const run={id:"run",state:"finished" as const,resultCount:3};
 assert.equal(needsTerminalLoopRefresh(run,"run",2,["finished"]),true);
 assert.equal(needsTerminalLoopRefresh(run,"run",3,["finished","running"]),true);
 assert.equal(needsTerminalLoopRefresh(run,"run",3,["finished"]),false);
 assert.equal(needsTerminalLoopRefresh(run,"old",2,["running"]),false);
 assert.equal(needsTerminalLoopRefresh({...run,state:"running"},"run",2,["running"]),false);
 assert.equal(needsTerminalLoopRefresh(run,"run",null,["running"]),true);
 assert.equal(needsTerminalLoopRefresh(null,"run",2,["running"]),false);
});
test("refresh on new completions only, retaining immutable rows when a gap closes",async()=>{
 const {initialLoopResultsState,reduceLoopResults,needsLoopPage}=await import("./LoopState.ts");
 const row={iteration:2,startedAt:1,durationMs:1,state:"finished" as const,variables:{i:2},status:200,assertionStatus:"none" as const,error:null,truncated:false};
 let state=reduceLoopResults(initialLoopResultsState(),{type:"run",runId:"a",total:0});
 assert.equal(needsLoopPage(state),false);
 state=reduceLoopResults(state,{type:"run",runId:"a",total:1});
 assert.equal(needsLoopPage(state),true);
 const request={id:1,runId:"a",page:1,pageSize:20};
 state=reduceLoopResults(state,{type:"loading",request});
 assert.equal(needsLoopPage(state),false);
 state=reduceLoopResults(state,{type:"loaded",request,result:{...request,total:1,rows:[row]}});
 assert.equal(needsLoopPage(state),false);
 state=reduceLoopResults(state,{type:"run",runId:"a",total:2});
 assert.equal(needsLoopPage(state),true);
 state=reduceLoopResults(state,{type:"loading",request});
 state=reduceLoopResults(state,{type:"loaded",request,result:{...request,total:2,rows:[{...row,iteration:1},structuredClone(row)]}});
 assert.equal(state.rows[1],row);
 assert.equal(needsLoopPage({...state,total:3,pageSize:2}),false);
 assert.equal(needsLoopPage({...state,total:3,pageSize:2,rows:[row,{...row,iteration:3}]}),true);
});
