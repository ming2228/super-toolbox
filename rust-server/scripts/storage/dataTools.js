import {z} from "zod";
import {uniqueFieldNames} from "../../../shared/databaseFieldNames.ts";
import {MCP_DATABASE_PERMISSIONS} from "../../../shared/mcpPermissions.ts";
import {requireVaultUnlocked} from "../core/utils/vaultService.ts";

const token=z.string().regex(/^[a-f0-9]{32}$/);
const script=z.strictObject({
    language:z.enum(["javascript","typescript","lua","python","ruby","php"]),
    code:z.string().min(1).max(65536).describe("函数体，输入 data（PHP 为 $data），return 返回结果")
});
const rule=script.extend({typed:z.boolean().default(true)});
const column=z.strictObject({
    index:z.int().min(0).max(16383).describe("原始列下标，从 0 开始"),
    alias:z.string().trim().min(1).max(256).optional(),
    selected:z.boolean().default(true),
    filter:rule.optional(),transform:rule.optional()
});
const chunk=z.strictObject({fileId:token,offset:z.int().nonnegative()});

function prepareExport(input,result,canScript){
    const {columns,columnTypes,rows}=result;
    const labels=uniqueFieldNames(columns);
    const fields=labels.map((name,i)=>({name,type:columnTypes[i]}));
    const aliases=uniqueFieldNames(columns,"_");
    const seen=new Set(), selected=new Set();
    let scripted=false;
    const projection=(input.columns??columns.map((_,index)=>({index,selected:true}))).map(c=>{
        const {index}=c;
        if(index>=columns.length||seen.has(index))throw Error("导出列下标无效或重复");
        seen.add(index);
        const alias=c.alias??aliases[index];
        if(c.selected){
            if(selected.has(alias))throw Error("导出列名重复，请指定不同别名");
            selected.add(alias);
        }
        const attach=(mode,r)=>{
            if(!r)return;
            if(!canScript)throw Error("未授权 JSON 脚本执行");
            scripted=true;
            return {...r,mode,index};
        };
        return {index,alias,selected:c.selected,filter:attach("filter",c.filter),
            transform:c.selected?attach("transform",c.transform):undefined};
    });
    if(!selected.size)throw Error("请至少选择一个导出字段");
    const {format,limit,limitBy,discardFilterErrors,keepTransformErrors}=input;
    return {format,limit,limitBy,scripted,offset:0,rows:rows.slice(0,limitBy==="query"?limit:undefined),
        plan:{source:"query",fields,columns:projection,discardFilterErrors,keepTransformErrors}};
}

export function registerDataTools(tools,scopes,keyId,workbench){
    const canScript=scopes.includes("json.script");
    const signature=MCP_DATABASE_PERMISSIONS.map(p=>p.value).filter(p=>scopes.includes(p)).join(",");
    function register(name,description,inputSchema,request){
        const mysql=name.startsWith("mysql_");
        const redis=name==="redis_scan_read";
        const owner=redis?keyId:JSON.stringify([keyId,mysql?signature:"json",canScript]);
        tools.set(name,{info:{description,inputSchema,annotations:{
            readOnlyHint:true,destructiveHint:false,openWorldHint:canScript&&!name.endsWith("_read")
        }},dataRequest:args=>{
            if(mysql||redis)requireVaultUnlocked();
            return {...request(args),name,owner};
        }});
    }
    const read="按 nextOffset 从临时结果读取下一段。按顺序拼接 base64 后解码，10 分钟内有效。";
    if(scopes.includes("redis.read"))register("redis_scan_read",read+"解码后为包含完整 Key 和游标的扫描 JSON。",chunk,args=>args);
    if(canScript){
        register("json_script_run","在隔离环境执行 JSON 转换。source 传 JSON 原文，结果 text 保留数字精度。大结果用 json_script_read。Python、Ruby、PHP 首次使用按需下载。",
            script.extend({source:z.string().min(1).max(1024*1024)}),args=>args);
        register("json_script_read",read,chunk,args=>args);
    }
    if(!scopes.includes("database.read"))return;
    register("mysql_export_results","导出当前会话已缓存的完整结果集，不重跑 SQL。index 从 0 开始。省略 columns 导出全部，提供则按所列顺序。filter 和 transform 需 JSON 脚本权限，变量 data、raw、row、rawRow、index、column、columnType。大结果用 mysql_export_read。",
        z.strictObject({connectionId:z.string().min(1).max(128),sessionId:token,batchId:token,index:z.int().min(0).default(0),
            format:z.enum(["json","csv","xlsx"]).default("json"),columns:z.array(column).min(1).max(1024).optional(),
            limit:z.int().positive().optional(),limitBy:z.enum(["filtered","query"]).default("filtered"),
            discardFilterErrors:z.boolean().default(true),keepTransformErrors:z.boolean().default(false)}),
        input=>prepareExport(input,workbench.exportResult(input.connectionId,keyId+":"+signature+":"+input.sessionId,input.batchId,input.index),canScript));
    register("mysql_export_read",read,chunk,args=>args);
}
