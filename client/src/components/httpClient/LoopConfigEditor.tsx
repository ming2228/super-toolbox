import {useMemo} from "react";
import {AutoComplete, Button, Flex, Input, InputNumber, Radio, Select, Space, Typography} from "antd";
import type {LoopConfig, LoopConditionExpr, LoopCompareOp, LoopRequestParams} from "../../../../shared/httpClientLoop.ts";
import {loopArrayOptions} from "./LoopState.ts";
import {VarHintInput} from "./VarHintInput.tsx";
import {KvTable} from "./KvTable.tsx";
import {FormItemsEditor} from "./FormItemsEditor.tsx";
import {JsonBodyEditor} from "./JsonBodyEditor.tsx";
import {Tabs} from "antd";
import {formItemsAfterBodyModeChange} from "./formItems.ts";

const operators: [LoopCompareOp,string][] = [["eq","等于"],["neq","不等于"],["gt","大于"],["gte","大于等于"],["lt","小于"],["lte","小于等于"],["contains","包含"],["notContains","不包含"],["exists","存在"],["notExists","不存在"],["empty","为空"],["notEmpty","不为空"]];
const emptyCondition = (): LoopConditionExpr => ({source:"var",key:"",op:"eq",value:""});
function ConditionEditor({value,onChange,hints}: {value:LoopConditionExpr;onChange:(v:LoopConditionExpr)=>void;hints:string[]}) {
 if ("join" in value) return <div className="http-loop-condition">
  <Flex gap={8} align="center" wrap>
   <Select value={value.join} options={[{value:"and",label:"AND · 全部满足"},{value:"or",label:"OR · 任一满足"}]} onChange={join=>onChange({...value,join})} />
   <Button size="small" onClick={()=>onChange({...value,items:[...value.items,emptyCondition()]})}>添加条件</Button>
   <Button size="small" onClick={()=>onChange({...value,items:[...value.items,{join:"and",items:[emptyCondition()]}]})}>添加条件组</Button>
  </Flex>
  {value.items.map((item,i)=><Flex key={i} gap={4} align="start" style={{marginTop:8}}><div style={{flex:1,minWidth:0}}><ConditionEditor value={item} hints={hints} onChange={next=>onChange({...value,items:value.items.map((x,n)=>n===i?next:x)})}/></div><Button size="small" onClick={()=>onChange({...value,items:value.items.filter((_,n)=>n!==i)})}>删除</Button></Flex>)}
 </div>;
 const unary=["exists","notExists","empty","notEmpty"].includes(value.op);
 return <Flex gap={6} wrap>
  <AutoComplete aria-label="变量路径" placeholder="变量路径，如 data.users[i].id" value={value.key} style={{minWidth:170,flex:1}} options={hints.map(value=>({value}))} filterOption={(input,option)=>String(option?.value).toLowerCase().includes(input.toLowerCase())} onChange={key=>onChange({...value,key})}/>
  <Select value={value.op} options={operators.map(([value,label])=>({value,label}))} style={{width:115}} onChange={op=>onChange({...value,op})}/>
  {!unary&&<VarHintInput value={value.value??""} varNames={hints} placeholder="比较值，支持 {{data.users.length}}" onChange={v=>onChange({...value,value:v})} style={{flex:1,minWidth:170}}/>}
 </Flex>;
}
export function LoopRunSettings({config,onChange,hints,maxConcurrency}: {maxConcurrency:number;config:LoopConfig;onChange:(c:LoopConfig)=>void;hints:string[]}) {
 const execution=config.execution;
 const arrayOptions=useMemo(()=>loopArrayOptions(config),[config.variables]);
 return <div className="http-loop-settings">
 <div><Typography.Title level={5}>初始化变量</Typography.Title>
  {config.variables.map((variable,i)=><div key={i} className="http-loop-variable">
   <Flex gap={6}><Input aria-label="变量名称" placeholder="变量名" value={variable.name} onChange={e=>onChange({...config,variables:config.variables.map((v,n)=>n===i?{...v,name:e.target.value}:v)})}/><Select value={variable.valueType} style={{width:100}} options={[{value:"text",label:"文本"},{value:"json",label:"JSON"}]} onChange={valueType=>onChange({...config,variables:config.variables.map((v,n)=>n===i?{...v,valueType}:v)})}/><Button onClick={()=>onChange({...config,variables:config.variables.filter((_,n)=>n!==i)})}>删除</Button></Flex>
   <Input.TextArea aria-label={`${variable.name || "变量"}的值`} value={variable.value} autoSize={{minRows:1,maxRows:7}} placeholder={variable.valueType==="json"?'例如 {"users":[{"id":1}]}':"文本值"} onChange={e=>onChange({...config,variables:config.variables.map((v,n)=>n===i?{...v,value:e.target.value}:v)})}/>
  </div>)}
  <Button block type="dashed" onClick={()=>onChange({...config,variables:[...config.variables,{name:"",valueType:"text",value:""}]})}>添加变量</Button>
  <Typography.Title level={5}>索引规则</Typography.Title>
  {config.indexRules.map((rule,i)=><Flex key={i} gap={6} wrap style={{marginBottom:8}}>
   <Input aria-label="索引变量" value={rule.name} placeholder="索引变量，如 i" style={{width:120}} onChange={e=>onChange({...config,indexRules:config.indexRules.map((v,n)=>n===i?{...v,name:e.target.value}:v)})}/>
   <Select showSearch value={rule.arrayPath || undefined} placeholder="选择数组路径" style={{minWidth:150,flex:1}} options={arrayOptions} onChange={arrayPath=>onChange({...config,indexRules:config.indexRules.map((v,n)=>n===i?{...v,arrayPath}:v)})}/>
   <Select value={rule.mode} options={[{value:"increment",label:"自增"},{value:"random",label:"随机"}]} onChange={mode=>onChange({...config,indexRules:config.indexRules.map((v,n)=>n===i?{...v,mode}:v)})}/>
   <Button onClick={()=>onChange({...config,indexRules:config.indexRules.filter((_,n)=>n!==i)})}>删除</Button>
  </Flex>)}
  <Button block type="dashed" onClick={()=>onChange({...config,indexRules:[...config.indexRules,{name:"",arrayPath:arrayOptions[0]?.value??"",mode:"increment"}]})}>添加索引规则</Button>
 </div>
 <div><Typography.Title level={5}>结束方式</Typography.Title>
  <Radio.Group value={execution.mode} onChange={e=>onChange({...config,execution:{...execution,mode:e.target.value}})} options={[{value:"count",label:"固定次数"},{value:"condition",label:"条件判断"}]}/>
  <div style={{margin:"12px 0"}}>{execution.mode==="count"?<Space>执行次数<InputNumber aria-label="执行次数" min={1} precision={0} value={execution.count} onChange={count=>onChange({...config,execution:{...execution,count:count??1}})}/></Space>:<><Typography.Paragraph type="secondary">满足以下条件时停止（每轮发送前判断）</Typography.Paragraph><ConditionEditor value={execution.stopCondition} hints={hints} onChange={stopCondition=>onChange({...config,execution:{...execution,stopCondition}})}/></>}</div>
  <Flex wrap gap="12px 24px" align="center">
   <Space wrap><span>最大并发线程数</span><Select aria-label="最大并发线程数" style={{width:110}} value={execution.concurrency??1}
    options={Array.from({length:maxConcurrency},(_,i)=>({value:i+1,label:i===0?"1（串行）":String(i+1)}))}
    onChange={concurrency=>onChange({...config,execution:{...execution,concurrency}})}/>
   </Space>
   <Space wrap><span>请求间隔（毫秒）</span><InputNumber aria-label="请求间隔" min={0} precision={0} value={execution.intervalMs} onChange={intervalMs=>onChange({...config,execution:{...execution,intervalMs:intervalMs??0}})}/></Space>
  </Flex>
  <div style={{marginTop:12}}><Space>遇错处理<Select value={execution.onError} style={{width:150}} options={[{value:"stop",label:"停止执行"},{value:"continue",label:"继续执行"}]} onChange={onError=>onChange({...config,execution:{...execution,onError}})}/></Space></div>
 </div></div>;
}
export function LoopRequestEditor({params,onChange,hints,files,onPickFile,disabled}: {disabled?:boolean;params:LoopRequestParams;onChange:(p:LoopRequestParams)=>void;hints:string[];files:Record<string,File>;onPickFile:(id:string,file:File|null)=>void}) {
 const patch=(p:Partial<LoopRequestParams>)=>onChange({...params,...p});
 const kv=(kind:"path"|"query"|"headers")=><KvTable items={params[kind]} onChange={v=>patch({[kind]:v})} varNames={hints} keyReadOnly={kind==="path"}/>;
 return <Tabs size="small" items={[
  ...(params.path.length?[{key:"path",label:"Path",children:kv("path")}]:[]),
  {key:"query",label:"Query",children:kv("query")},
  {key:"body",label:"Body",children:<><Select style={{width:180,marginBottom:10}} value={params.bodyMode} options={["none","json","raw","urlencoded","multipart"].map(value=>({value,label:value}))} onChange={bodyMode=>patch({bodyMode,formItems:formItemsAfterBodyModeChange(bodyMode,params.formItems)})}/>
   {params.bodyMode==="json"||params.bodyMode==="raw"?<JsonBodyEditor value={params.bodyText} onChange={bodyText=>patch({bodyText})} varNames={hints} templateMode disabled={disabled}/>:params.bodyMode==="urlencoded"||params.bodyMode==="multipart"?<FormItemsEditor items={params.formItems} onChange={formItems=>patch({formItems})} showKind={params.bodyMode==="multipart"} varNames={hints} files={files} onPickFile={onPickFile}/>:null}
  </>},
  {key:"headers",label:"Headers",children:kv("headers")},
  {key:"auth",label:"Auth",children:<Space direction="vertical" style={{width:"100%"}}><Select style={{width:180}} value={params.authMode} options={["none","bearer","basic","custom"].map(value=>({value,label:value}))} onChange={authMode=>patch({authMode})}/>
   {(params.authMode==="custom"?["scheme","token"]:params.authMode==="bearer"?["token"]:params.authMode==="basic"?["username","password"]:[]).map(key=><VarHintInput key={key} placeholder={key} value={params.auth[key as keyof typeof params.auth]??""} password={key==="token"||key==="password"} varNames={hints} onChange={value=>patch({auth:{...params.auth,[key]:value}})}/>)}
  </Space>}
 ]}/>;
}
