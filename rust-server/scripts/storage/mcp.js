import {mcpKeyFromAuthorization} from "../core/utils/mcpSettingsStore.ts";
import {effectiveScopes} from "./projectTools.js";
import {listTools,callTool} from "./mcpTools.js";

const legacy=["2025-11-25","2025-06-18","2025-03-26"];
const current="2026-07-28";
const supported=[current,...legacy];
const capabilities={tools:{}};
const versionKey="io.modelcontextprotocol/protocolVersion";
const capabilitiesKey="io.modelcontextprotocol/clientCapabilities";

// Legacy HTTP clients can omit the version header. Never downgrade a modern
// request with missing metadata to legacy semantics.
function protocol(body,headers,error){
    const {method,params}=body;
    const meta=params?._meta;
    const version=meta?.[versionKey];
    const modern=version!==undefined || meta?.[capabilitiesKey]!==undefined ||
        method==="server/discover" || (headers.version!==undefined && !legacy.includes(headers.version));
    const nameField=method==="resources/read"?"uri":
        (method==="tools/call" || method==="prompts/get"?"name":null);
    if(headers.invalid || (headers.method!==undefined && headers.method!==method) ||
        (headers.name!==undefined && (!nameField || headers.name!==params?.[nameField])) ||
        (modern && (headers.version===undefined || headers.method===undefined ||
            (nameField && headers.name===undefined) || (version!==undefined && version!==headers.version)))){
        return error(-32020,"Header mismatch",400);
    }
    if(!modern)return false;
    if(!legacy.includes(headers.version) && headers.version!==current){
        return error(-32022,"Unsupported protocol version",400,{supported,requested:headers.version});
    }
    const caps=meta?.[capabilitiesKey];
    if(version!==current || !caps || typeof caps!=="object" || Array.isArray(caps)){
        return error(-32602,"Invalid request metadata",400);
    }
    return true;
}

export async function mcp(req,git){
    const key=mcpKeyFromAuthorization(req.authorization);
    if(!key)throw Object.assign(Error("无效的 MCP 密钥"),{statusCode:401});
    key.permissions=effectiveScopes(key.permissions,req.allowedPermissions);
    const {body}=req;
    const {method,id,params}=body??{};
    const validId=typeof id==="string"||Number.isSafeInteger(id);
    const reply={jsonrpc:"2.0",...(validId?{id}:{})};
    const error=(code,message,httpStatus,data)=>({...reply,error:{code,message,data},httpStatus});
    if(body?.jsonrpc!=="2.0"||typeof method!=="string"||(id!==undefined&&!validId)){
        return error(-32600,"Invalid Request",400);
    }
    const modern=protocol(body,req.mcpHeaders??{},error);
    if(typeof modern!=="boolean")return modern;
    if(id===undefined)return null;

    // Rust completes deferred data, project and Git calls before adding result metadata.
    const success=payload=>modern?{...reply,...payload,modernServerInfo:__MCP_SERVER_INFO__}:{...reply,...payload};
    const result=value=>success({result:value});
    switch(method){
        case "initialize":
            if(modern)break;
            return result({
                protocolVersion:legacy.includes(params?.protocolVersion)?params.protocolVersion:legacy[0],
                capabilities,serverInfo:__MCP_SERVER_INFO__
            });
        case "server/discover":return result({supportedVersions:supported,capabilities});
        case "ping":return result({});
        case "tools/list":return result(listTools(key));
        case "tools/call":{
            const args=params?.arguments;
            if(modern && (typeof params?.name!=="string" ||
                (args!==undefined && (!args || typeof args!=="object" || Array.isArray(args))))){
                return error(-32602,"Invalid arguments");
            }
            const output=await callTool(key,params,git);
            if(modern && output.validation){
                return result({isError:true,content:[{type:"text",text:output.invalid}]});
            }
            return output.invalid?error(-32602,output.invalid):success(output);
        }
    }
    return error(-32601,"Method not found",modern?404:undefined);
}
