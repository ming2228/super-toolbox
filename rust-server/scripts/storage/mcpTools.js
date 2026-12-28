import {registerProjectTools} from "./projectTools.js";
import {registerGitTools,executeGitTool,gitFailure} from "./gitTools.js";
import {registerLogTools} from "../core/mcp/logTools.ts";
import {registerHttpTools} from "../core/mcp/httpTools.ts";
import {z} from "zod";
import {registerDatabaseTools} from "../core/mcp/databaseTools.ts";
import {workbench} from "./workbench.js";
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

export function listTools(key){
    const tools=Array.from(registry(key.permissions,key.id),([name,{info}])=>({
        name,description:info.description,annotations:info.annotations,
        inputSchema:z.toJSONSchema(info.inputSchema,{io:"input"})
    }));
    return {tools};
}

export async function callTool(key,params,git){
    const invalid=message=>({invalid:message});
    const tool=registry(key.permissions,key.id).get(params?.name);
    if(!tool)return invalid("Unknown tool");
    const parsed=tool.info.inputSchema.safeParse(params.arguments??{});
    if(!parsed.success)return {invalid:"Invalid arguments",validation:true};
    if(tool.dataRequest){
        try { return {dataRequest:tool.dataRequest(parsed.data)}; }
        catch(e) { return {result:{isError:true,content:[{type:"text",text:e.message}]}}; }
    }
    if(tool.projectRequest)return {projectRequest:tool.projectRequest(parsed.data)};
    if(tool.gitRequest){
        let input;
        try {input=tool.gitRequest(parsed.data);}
        catch(error){return {result:gitFailure(error.message)};}
        if(!git)return {gitRequest:{method:input.method,path:input.path}};
        return {result:await executeGitTool(git,input)};
    }
    const result=await tool.call(parsed.data,{mcpReq:{}});
    if(result.scanText && (params.name==="redis_scan_keys"||params.name==="redis_scan_dbs")){
        return {dataRequest:{name:"redis_scan_store",owner:key.id,text:result.scanText}};
    }
    return {result};
}
