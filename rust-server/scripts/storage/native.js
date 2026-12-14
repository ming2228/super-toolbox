// The host accepts SQL only from bundled store code in this VM.
function unwrap(raw) {
    const r=JSON.parse(raw);
    if(r.error) throw Error(r.error);
    return r.value;
}
function query(op,sql,args=[]) {
    return unwrap(host.sql(op,sql,JSON.stringify(args)));
}
let depth=0;
export default class Database {
    static join(){return "app-store.db";}
    pragma(name){if(name!=="journal_mode = WAL") throw Error("不支持该 PRAGMA");}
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
export const ensureSqliteDir=()=>".";
const cryptoOp=(op,value="",key="")=>unwrap(host.crypto(op,value,key));
export const VAULT_CANARY_PLAIN="node-tools-key-canary-v1";
export const getDeviceKeyMaterial=()=>cryptoOp("device");
export const vaultEncrypt=(value,key)=>cryptoOp("encrypt",value,key);
export const vaultDecrypt=(value,key)=>cryptoOp("decrypt",value,key);
export const encodeBase64=s=>cryptoOp("encode64",s);
export const decodeBase64=s=>cryptoOp("decode64",s);
export const formatJsonText=(s,space=2)=>JSON.stringify(JSON.parse(s),null,space);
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
export function databaseError(statusCode,message){throw Object.assign(Error(message),{statusCode});}
export const basename=p=>p.split(/[\\/]/).pop();
export const isAbsolute=p=>host.absolute(p);
export const parse=p=>({root:host.root(p)});
export const realpath=async p=>unwrap(host.directory(p));
export const stat=async p=>({isDirectory:()=>!!unwrap(host.directory(p))});
export const listLanIpv4Addresses=()=>[];
export const stopHttpMock=async id=>unwrap(host.mock(id,0));
export const startHttpMock=async (id,port)=>unwrap(host.mock(id,port));
// Imports retained by TypeScript modules whose network handlers are not bundled.
function unsupported(){throw Error("该网络操作不在存储运行时中执行");}
export {unsupported as isIP,unsupported as networkInterfaces,unsupported as validateHeaderName,unsupported as validateHeaderValue};
globalThis.URL=class {constructor(value){Object.assign(this,unwrap(host.url(value)));}};

export function httpIoError(statusCode,message){return Object.assign(Error(message),{statusCode});}
export function writeEncryptedZip(files,password){return unwrap(host.archive(true,JSON.stringify(files),password));}
export function readImportBytes(base64,password=""){return unwrap(host.archive(false,base64,password));}
export const httpClientAccessFromRequest=()=>"allow-loopback";
export class HttpLoopbackDenied extends Error {}
globalThis.AbortSignal={timeout:ms=>({timeout:ms})};
let docs=[];
export function useDocs(value){docs=value??[];}
export async function fetchHttpDestination(url,options){
    const auth=options.headers.Authorization??"";
    const cached=docs.find(d=>d.url===url.href&&d.auth===auth);
    if(!cached)throw Object.assign(new HttpLoopbackDenied("等待 Swagger 文档"),{fetchDoc:{url:url.href,auth}});
    const {status,body}=cached;
    return {status,json:async()=>JSON.parse(body)};
}
