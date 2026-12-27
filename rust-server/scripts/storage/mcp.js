import {registerProjectTools,effectiveScopes} from "./projectTools.js";
import {registerGitTools,executeGitTool,gitFailure} from "./gitTools.js";
import {registerLogTools} from "../core/mcp/logTools.ts";
import {registerHttpTools} from "../core/mcp/httpTools.ts";
import {z} from "zod";
import {registerDatabaseTools} from "../core/mcp/databaseTools.ts";
import {workbench} from "./workbench.js";
import {mcpKeyFromAuthorization} from "../core/utils/mcpSettingsStore.ts";
import {registerStringTools} from "../core/mcp/stringTools.ts";
import {registerDataTools} from "./dataTools.js";
import {toolRegistrar} from "../core/mcp/tools.ts";
import {registerRedisTools} from "../core/mcp/redisTools.ts";

function registry(scopes,keyId){
    const tools=new Map();
    const tool=toolRegistrar({
        registerTool(name,info,call){tools.set(name,{info,call});}
    },scopes);
    registerStringTools(tool);
    registerLogTools(tool);
    registerHttpTools(tool,scopes,"allow-loopback");
    registerRedisTools(tool,scopes,keyId);
    registerDatabaseTools(tool,scopes,keyId,workbench);
    registerDataTools(tools,scopes,keyId,workbench);
    registerProjectTools(tool,tools,scopes);
    if(scopes.includes("git"))registerGitTools(tool,tools);
    return tools;
}

export async function mcp(body,authorization,allowedPermissions,git){
    const key=mcpKeyFromAuthorization(authorization);
    if(!key)throw Object.assign(Error("无效的 MCP 密钥"),{statusCode:401});
    key.permissions=effectiveScopes(key.permissions,allowedPermissions);
    const {method,id,params}=body??{};
    const validId=typeof id==="string"||Number.isSafeInteger(id);
    const reply={jsonrpc:"2.0",id:validId?id:null};
    const error=(code,message)=>({...reply,error:{code,message}});
    if(body?.jsonrpc!=="2.0"||typeof method!=="string")return error(-32600,"Invalid Request");
    if(id===undefined)return null;
    if(!validId)return error(-32600,"Invalid Request");
    const versions=["2025-11-25","2025-06-18","2025-03-26"];
    switch(method){
        case "initialize":return {...reply,result:{
            protocolVersion:versions.includes(params?.protocolVersion)?params.protocolVersion:versions[0],
            capabilities:{tools:{}},serverInfo:{name:"node-tools",version:__SERVER_VERSION__}
        }};
        case "ping":return {...reply,result:{}};
        case "tools/list":{
            const tools=Array.from(registry(key.permissions,key.id),([name,{info}])=>({
                name,description:info.description,annotations:info.annotations,
                inputSchema:z.toJSONSchema(info.inputSchema,{io:"input"})
            }));
            return {...reply,result:{tools}};
        }
        case "tools/call":{
            const tool=registry(key.permissions,key.id).get(params?.name);
            if(!tool)return error(-32602,"Unknown tool");
            const parsed=tool.info.inputSchema.safeParse(params.arguments??{});
            if(!parsed.success)return error(-32602,"Invalid arguments");
            if(tool.dataRequest){
                try { return {...reply,dataRequest:tool.dataRequest(parsed.data)}; }
                catch(e) { return {...reply,result:{isError:true,content:[{type:"text",text:e.message}]}}; }
            }
            if(tool.projectRequest)return {...reply,projectRequest:tool.projectRequest(parsed.data)};
            if(tool.gitRequest){
                let input;
                try {input=tool.gitRequest(parsed.data);}
                catch(error){return {...reply,result:gitFailure(error.message)};}
                if(!git)return {...reply,gitRequest:{method:input.method,path:input.path}};
                return {...reply,result:await executeGitTool(git,input)};
            }
            const result=await tool.call(parsed.data,{mcpReq:{}});
            if(result.scanText && (params.name==="redis_scan_keys"||params.name==="redis_scan_dbs")){
                return {...reply,dataRequest:{name:"redis_scan_store",owner:key.id,text:result.scanText}};
            }
            return {...reply,result};
        }
        default:return error(-32601,"Method not found");
    }
}
