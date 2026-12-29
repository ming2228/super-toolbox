export function maxLoopConcurrency() { return globalThis.host?.maxLoopConcurrency ?? 1; }

// The host accepts SQL only from bundled store code in this VM.
function unwrap(raw) {
    const r=JSON.parse(raw);
    if(r.error) throw Error(r.error);
    return r.value;
}
export function persistLoop(id,iteration,summary,detail,snapshot,key){
    return unwrap(host.persistLoop(id,iteration,summary,detail,snapshot,key));
}
export const supportsLoopWrite=()=>typeof globalThis.host?.persistLoop==="function";
function query(op,sql,args=[]) {
    return unwrap(host.sql(op,sql,JSON.stringify(args)));
}
let depth=0;
export default class Database {
    exec(sql){query("exec",sql);}
    get inTransaction(){return depth>0;}
    prepare(sql){
        return {get:(...args)=>query("get",sql,args) ?? undefined,
            all:(...args)=>query("all",sql,args),run:(...args)=>query("run",sql,args)};
    }
    transaction(fn){
        const run=(...args)=>{
            const name="nested_"+depth;
            this.exec("SAVEPOINT "+name);
            depth++;
            try{
                const result=fn(...args);
                this.exec("RELEASE "+name);
                return result;
            }catch(e){
                this.exec("ROLLBACK TO "+name+"; RELEASE "+name);
                throw e;
            }finally{depth--;}
        };
        run.immediate=run;
        return run;
    }
}
const cryptoOp=(op,value="",key="")=>unwrap(host.crypto(op,value,key));
export const VAULT_CANARY_PLAIN="node-tools-key-canary-v1";
export const getDeviceKeyMaterial=()=>cryptoOp("device");
export const vaultEncrypt=(value,key)=>cryptoOp("encrypt",value,key);
export const vaultDecrypt=(value,key)=>cryptoOp("decrypt",value,key);
export const encodeBase64=s=>cryptoOp("encode64",s);
export const decodeBase64=s=>cryptoOp("decode64",s);
import {formatJsonWhitespace} from "../../../client/src/utils/jsonWhitespace.ts";
export function formatJsonText(s,space=2) {
    JSON.parse(s); // Validate syntax without re-encoding numbers through Number.
    return formatJsonWhitespace(s, space, 96000);
}
export const randomUUID=()=>host.uuid();
export const randomBytes=n=>{
    if(n===16)return {toString:()=>host.uuid().replaceAll("-","")};
    if(n!==32) throw Error("随机数长度不受支持");
    const bytes=cryptoOp("random");
    return {toString:()=>bytes};
};
export const timingSafeEqual=(a,b)=>cryptoOp("equal",a,b)==="true";
export const createHash=algorithm=>{
    if(algorithm!=="sha256") throw Error("不支持该算法");
    return {update:value=>({digest:()=>cryptoOp("hash",value)})};
};
export function databaseError(statusCode,message){throw Object.assign(Error(message),{statusCode});}
export const basename=p=>p.split(/[\\/]/).pop();
export const isAbsolute=p=>host.absolute(p);
export const parse=p=>({root:host.root(p)});
export const realpath=async p=>unwrap(host.directory(p));
export const stat=async p=>({isDirectory:()=>!!unwrap(host.directory(p))});
export const stopHttpMock=async id=>unwrap(host.mock(id,0));
export const startHttpMock=async (id,port)=>unwrap(host.mock(id,port));

export const readLogs = input => unwrap(host.logs(JSON.stringify(input)));
export function httpIoError(statusCode,message){return Object.assign(Error(message),{statusCode});}
export function writeEncryptedZip(files,password){return unwrap(host.archive(true,JSON.stringify(files),password));}
export function readImportBytes(base64,password=""){return unwrap(host.archive(false,base64,password));}
export class HttpLoopbackDenied extends Error {}
let docs=[];
export function useDocs(value){docs=value??[];}
export async function fetchHttpDestination(url,options){
    const auth=options.headers.Authorization??"";
    const cached=docs.find(d=>d.url===url.href&&d.auth===auth);
    if(!cached)throw Object.assign(new HttpLoopbackDenied("等待 Swagger 文档"),{fetchDoc:{url:url.href,auth}});
    const {status,body}=cached;
    return {status,json:async()=>JSON.parse(body)};
}

export function installNativeGlobals(){
    globalThis.Buffer={
        isBuffer:v=>typeof v?.$binary==="string",
        from:(s,encoding)=>encoding==="utf8"?{equals:buf=>buf.valid,subarray:(_,len)=>({toString:()=>host.prefix(s,len)}),toString:()=>encodeBase64(s)}:s,
        byteLength:s=>host.bytes(s),
        allocUnsafe:n=>{
            let text="";
            return {write(s){text=host.prefix(s,n);return host.bytes(text);},toString:()=>text};
        }
    };
    globalThis.structuredClone=value=>value===undefined?value:JSON.parse(JSON.stringify(value));
    globalThis.URL=class {constructor(value){Object.assign(this,unwrap(host.url(value)));}};
    globalThis.AbortSignal={timeout:ms=>({timeout:ms})};
}
