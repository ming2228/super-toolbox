import {encodeBase64,decodeBase64,randomUUID} from "./native.js";
export {randomUUID};
function invoke(name,...args){
    const result=JSON.parse(host.git(name,JSON.stringify(args)));
    if(result.error)throw Error(result.error);
    return result.value;
}
const bytes=value=>({...value,includes:n=>n===0&&value.nul,toString:format=>format==="base64"?value.base64:decodeBase64(value.base64)});
export const Buffer={
    alloc:()=>bytes({base64:"",length:0,valid:true}),
    from:s=>bytes({base64:encodeBase64(s),length:host.bytes(s),valid:true,nul:s.includes("\0")}),
    byteLength:s=>host.bytes(s)
};
export class TextDecoder{decode(data){if(!data.valid)throw Error("非 UTF-8");return data.toString();}}
export function createHash(){
    const chunks=[];
    return {update(data){chunks.push(typeof data==="string"?encodeBase64(data):data.base64);return this;},
        digest(){return JSON.parse(host.crypto("hash",JSON.stringify(chunks),"")).value;}};
}
export const gitAuth=(op,body)=>invoke(op,body);
export async function execFile(file,args,options={}){
    if(file!=="git")throw Error("仅允许 Git");
    const result=invoke("git",args,"",options.encoding==="buffer",options.indexFile,options.remote);
    if(result.code)throw Object.assign(Error(result.stderr),result);
    if(options.encoding==="buffer")result.stdout=bytes(result.stdout);
    return result;
}
export function spawn(file,args,indexFile){
    if(file!=="git")throw Error("仅允许 Git");
    const callbacks={};
    const stream=name=>({setEncoding(){},on(event,fn){callbacks[name]=fn;}});
    return {stdout:stream("stdout"),stderr:stream("stderr"),on(event,fn){callbacks[event]=fn;},
        stdin:{on(){},end(data){
            try{
                const result=invoke("git",args,data,false,indexFile);
                callbacks.stdout(result.stdout);callbacks.stderr(result.stderr);callbacks.close(result.code);
            }catch(e){callbacks.error(e);}
        }}};
}
const real=p=>invoke("real",p);
export const revealWorktree=path=>invoke("reveal",path);
real.native=real;
function stat(op,p){
    const value=invoke(op,p);
    if(!value)throw Object.assign(Error("文件不存在"),{code:"ENOENT"});
    if(value.code==="EACCES")throw Object.assign(Error("没有权限"),{code:value.code});
    return {size:value.size,mtime:value.mtime,executable:value.executable,isDirectory:()=>value.dir,isFile:()=>value.file,isSymbolicLink:()=>value.link};
}
const resolve=(...paths)=>invoke("resolve",...paths);
export default {
    get sep(){return host.separator;},resolve,join:resolve,dirname:p=>invoke("parent",p),basename:p=>invoke("base",p),
    relative:(a,b)=>invoke("relative",a,b),isAbsolute:p=>host.absolute(p),tmpdir:()=>invoke("tmp"),
    realpathSync:real,existsSync:p=>invoke("exists",p),statSync:p=>stat("stat",p),lstatSync:p=>stat("lstat",p),
    readlinkSync:p=>invoke("link",p),readFileSync(p,encoding){const data=bytes(invoke("read",p));return encoding?data.toString():data;},
    mkdirSync:p=>invoke("mkdir",p),mkdtempSync:()=>invoke("preview"),rmSync:(p,opts)=>invoke(opts?.recursive?"remove-preview":"unlink",p),
    renameSync:(p,q)=>invoke("rename",p,q),symlinkSync:(p,q)=>invoke("symlink",p,q),
    writeFileSync:(p,b,opts)=>invoke("write",p,b.base64,opts?.mode)
};

export const workspaceStatus=(root,mode,paths=[])=>invoke("status",root,mode,paths);
