// Executed only by the trusted Rust storage worker. A workspace owns its drafts,
// snapshots and inbox. Foreign access always projects from a published snapshot.
import {getVaultDb} from "../../../server/src/utils/vaultDb.ts";
import {vaultDecrypt,vaultEncrypt,createHash} from "./native.js";
import * as h from "../../../server/src/utils/httpClientStore.ts";

export function check(ok,message="资源不可用或没有操作权限"){
    if(!ok)throw Error(message);
}
export const uid=()=>host.uuid();
export const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export const raw=id=>id.slice(2);
export const parent=r=>r.requestId?"r:"+r.requestId:r.folderId?"f:"+r.folderId:
    r.parentId?"f:"+r.parentId:r.collectionId?"c:"+r.collectionId:null;
export function chain(rows,id){
    const ids=[];
    while(id && rows[id]){
        check(!ids.includes(id),"目录不能循环引用");
        ids.unshift(id);
        id=parent(rows[id]);
    }
    return ids;
}
import {addresses} from "../httpAddress.js";
export {addresses};
export function storage(){
    const db=getVaultDb();
    db.exec("CREATE TABLE IF NOT EXISTS http_collaboration (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    const cache=new Map();
    function read(id,fallback){
        if(!cache.has(id)){
            const row=db.prepare("SELECT data FROM http_collaboration WHERE id=?").get(id);
            cache.set(id,row?JSON.parse(vaultDecrypt(row.data,host.userDataKey())):fallback);
        }
        return cache.get(id);
    }
    function save(id,data){
        cache.set(id,data);
        db.prepare("INSERT OR REPLACE INTO http_collaboration(id,data) VALUES (?,?)")
            .run(id,vaultEncrypt(JSON.stringify(data),host.userDataKey()));
    }
    return {read,save,db};
}

import {environmentDraft,writeEnvironmentDraft} from "./httpEnvironments.js";
const cookie=/^(?:cookie|set-cookie)$/i;
const writable=new Set(("auth variables name method url path query headers formItems bodyMode bodyText authMode preScript postScript description exampleStatus exampleHeaders exampleBody bodyExample timeoutMs preOps postOps assertions skipInheritPre skipInheritPost skipInheritHeaders").split(" "));
const sensitive=/(?:authorization|cookie|token|secret|password|api[-_]?key)$/i;
export const confidential=row=>sensitive.test(row.key.trim())&&! /^\{\{[^{}]+\}\}$/.test(row.value);
export function clean(row,identity=true){
    const obj={};
    for(const [k,v] of Object.entries(row)){
        if(!writable.has(k)&&!(identity&&["id","collectionId","requestId","folderId","parentId","sortOrder"].includes(k)))continue;
        if(["headers","query","formItems","path"].includes(k))obj[k]=v.filter(item=>k!=="headers"||!cookie.test(item.key.trim()));
        else if(k==="exampleHeaders"&&v)obj[k]=Object.fromEntries(Object.entries(v).filter(([key])=>!cookie.test(key.trim())));
        else obj[k]=v;
    }
    return obj;
}
export function patchFields(patch){
    return Object.fromEntries(Object.entries(patch).filter(([key])=>writable.has(key)));
}
export function drafts(cid){
    if(cid.startsWith("env-"))return {["c:"+cid]:environmentDraft(cid.slice(4))};
    const variables=h.readCollectionVarRecords(cid).map(r=>({key:r.key,value:h.decryptStoredVar(r)}));
    const rows={["c:"+cid]:{...clean(h.getCollection(cid)),variables}};
    for(const f of h.listFolders(cid))rows["f:"+f.id]=clean(f);
    for(const r of h.listRequestSummaries(cid)){
        rows["r:"+r.id]=clean(h.getRequest(r.id));
        for(const e of r.cases)rows["e:"+e.id]=clean(h.getRequestCase(e.id));
    }
    return rows;
}
export function pathInfo(rows,id){
    const pathIds=chain(rows,id);
    return {id,parentId:parent(rows[id]),pathIds,path:pathIds.map(k=>rows[k].name)};
}
// Bind selection to the exact values shown in the preview, including personal drafts.
export function keyed(change){
    const hash=createHash("sha256").update(JSON.stringify([change.parameter,change.before,change.after,change.base])).digest("hex");
    return {...change,key:change.id+"/"+change.field+"/"+hash};
}
export function diff(base,next,other={}){
    const changes=[];
    for(const [id,row] of Object.entries(next)){
        if(row.pathOnly)continue;
        const old=base[id];
        const emit=(field,before,after,alt,parameter)=>{
            if(equal(before,after))return;
            const conflict=alt!==undefined&&!equal(alt,before)&&!equal(alt,after);
            changes.push(keyed({...pathInfo(next,id),field,parameter,before,after,conflict,...(conflict?{base:alt}:{})}));
        };
        if(!old||old.pathOnly){
            // Cases always inherit routing from the selected parent snapshot.
            if(id[0]==="e"){
                const {method,url,...example}=row;
                emit("create",undefined,example);
            }else emit("create",undefined,row);
        }
        else for(const [field,value] of Object.entries(row)){
            if(id[0]==="e"&&(field==="method"||field==="url"))continue;
            if(!writable.has(field)||equal(value,old[field]))continue;
            const previous=old[field],alternate=other[id]?.[field];
            // Repeated keys and reordered rows have positional semantics. Keep them atomic.
            if(["headers","query","path","formItems","variables"].includes(field)&&[previous,value,alternate??[]].every(
                a=>Array.isArray(a)&&a.every(x=>x.key)&&new Set(a.map(x=>x.key)).size===a.length)){
                const keys=new Set([...previous,...value].map(x=>x.key));
                const order=value.filter(x=>previous.some(y=>y.key===x.key)).map(x=>x.key);
                if(equal(order,previous.map(x=>x.key).filter(k=>order.includes(k)))&&
                    equal(value.map(x=>x.key),[...keys].filter(k=>value.some(x=>x.key===k)))){
                    for(const key of keys){
                        const find=items=>items.find(x=>x.key===key)??null;
                        emit(field,find(previous),find(value),alternate?find(alternate):undefined,key);
                    }
                    continue;
                }
            }
            emit(field,previous,value,alternate);
        }
    }
    return changes;
}
export function selected(changes,keys){
    check(Array.isArray(keys)&&keys.length,"请选择变更");
    const chosen=new Set(keys);
    const items=changes.filter(c=>chosen.has(c.key));
    check(items.length===chosen.size,"变更已失效，请刷新后重试");
    return items.sort((a,b)=>a.path.length-b.path.length);
}
export function setParameter(items,key,value){
    const result=items.slice();
    const at=result.findIndex(x=>x.key===key);
    if(at>=0)result.splice(at,1,...(value?[value]:[]));
    else if(value)result.push(value);
    return result;
}
export function assign(rows,change){
    const {id,field,after}=change;
    if(field==="create"){
        const p=parent(after);
        check(!p||rows[p],"请同时选择尚未创建的父级");
        rows[id]=structuredClone(after);
    }else if(change.parameter)rows[id][field]=setParameter(rows[id][field],change.parameter,after);
    else rows[id][field]=structuredClone(after);
}
export function writeDraft(id,field,value){
    const key=raw(id);
    const update={c:h.updateCollection,f:h.updateFolder,r:h.updateRequest,e:h.updateRequestCase}[id[0]];
    check(update&&writable.has(field));
    if(id[0]==="f"&&field==="name"){
        check(typeof value==="string"&&value.trim(),"文件夹名称不能为空");
        getVaultDb().prepare("UPDATE http_folder SET name=? WHERE id=?").run(value,key);
        return;
    }
    if(field==="variables"){
        check(id[0]==="c");
        if(key.startsWith("env-"))return writeEnvironmentDraft(key.slice(4),value);
        for(const r of h.readCollectionVarRecords(key))if(!value.some(x=>x.key===r.key))h.deleteCollectionVar(key,r.key);
        for(const r of value)h.putCollectionVar({collectionId:key,key:r.key,value:r.value,isSecret:true});
        return;
    }
    if(field==="headers"){
        const current={c:h.getCollection,f:h.getFolder,r:h.getRequest,e:h.getRequestCase}[id[0]](key);
        value=[...value,...(current[field]??[]).filter(r=>cookie.test(r.key.trim()))];
    }
    update(key,{[field]:value});
}
export function version(store,cid){
    return store.read("release:"+cid,{version:0,history:[],rows:{},hidden:{},removed:[],origins:{}});
}
export function release(store,cid,v,title,kind,ids){
    v.version++;
    v.history.unshift({version:v.version,at:Date.now(),title:title||"发布更新",kind,ids});
    store.save("release:"+cid,v);
    const index=store.read("index",{});
    index[cid]={version:v.version,name:v.rows["c:"+cid]?.name,hidden:!!v.hidden["c:"+cid]};
    store.save("index",index);
}

// Preserve private SQLite rows separately from the last published values.
// Physically removing them from the active tables also excludes them from
// mock routing, nested sends and other code that queries the stores directly.
const tables={c:"http_collection",f:"http_folder",r:"http_request",e:"http_request_case",v:"http_collection_var"};
function removeDraft(store,ids){
    const rows=[];
    function move(type,id){
        const table=tables[type];
        const col=type==="v"?"collection_id":"id";
        for(const row of store.db.prepare("SELECT * FROM "+table+" WHERE "+col+"=?").all(id))rows.push({type,row});
        store.db.prepare("DELETE FROM "+table+" WHERE "+col+"=?").run(id);
    }
    for(const k of ids){
        if(k[0]==="c")move("v",raw(k));
        move(k[0],raw(k));
    }
    return rows;
}
function restoreDraft(store,rows){
    for(const {type,row} of rows){
        const keys=Object.keys(row);
        check(tables[type]&&keys.every(k=>/^[a-z_]+$/.test(k)));
        store.db.prepare("INSERT INTO "+tables[type]+" ("+keys.join(",")+") VALUES ("+keys.map(()=>"?").join(",")+")").run(...Object.values(row));
    }
}
export function guard(blocked,url,owner=false){
    const address=addresses(url);
    if(address&&blocked?.includes(address))throw Error(owner?"该接口已下架，请从回收站恢复接口使用":"该接口已下架，无法使用");
}
export function blocked(store,cid){
    return Object.values(store.read("trash",{})).filter(t=>t.cid===cid).flatMap(t=>t.addresses);
}
export function remove(store,id){
    const item={c:h.getCollection,f:h.getFolder,r:h.getRequest,e:h.getRequestCase}[id[0]](raw(id));
    const cid=item.collectionId??(item.requestId?h.getRequest(item.requestId).collectionId:item.id);
    check(!h.getCollection(cid).mockEnabled,"请先关闭该合集的 Mock 服务");
    const draft=drafts(cid),v=version(store,cid);
    const children=rows=>Object.keys(rows).filter(k=>chain(rows,k).includes(id));
    const ids=children(draft),pub=children(v.rows).filter(k=>!v.hidden[k]);
    const urlSet=new Set();
    for(const k of new Set([...ids,...pub])){
        if(k[0]==="r")for(const row of [v.rows[k],draft[k]])if(row?.url)urlSet.add(addresses(row.url));
    }
    const trash=store.read("trash",{});
    trash[id]={id,cid,name:item.name,path:pathInfo(draft,id).path.join(" / "),deletedAt:Date.now(),pub,
        parentId:parent(item),addresses:[...urlSet],ancestors:chain(draft,id)};
    store.save("trash:"+id,removeDraft(store,ids));
    store.save("trash",trash);
    if(pub.length){
        for(const k of pub)v.hidden[k]=id;
        release(store,cid,v,"下架 · "+v.rows[id].name,"delete",pub);
    }
    store.save("stamp",uid());
}
export function recycle(store,id,purge){
    const trash=store.read("trash",{}),entry=trash[id];
    check(Object.hasOwn(trash,id),"回收站项目不存在");
    const {cid,parentId}=entry,v=version(store,cid);
    const entries=purge?Object.values(trash).filter(t=>t.ancestors.includes(id)):[entry];
    if(!purge){
        if(parentId)check(!Object.values(trash).some(t=>t.id!==id&&entry.ancestors.includes(t.id)),"请先恢复上级资源");
        restoreDraft(store,store.read("trash:"+id,[]));
    }
    const ids=entries.flatMap(t=>t.pub);
    for(const t of entries){
        store.db.prepare("DELETE FROM http_collaboration WHERE id=?").run("trash:"+t.id);
        delete trash[t.id];
    }
    store.save("trash",trash);
    if(purge){
        const removed=new Set(ids);
        for(const record of v.history){
            if(record.kind!=="publish"||!record.ids.some(k=>removed.has(k)))continue;
            const key="undo:"+cid+":"+record.version;
            const kept=store.read(key,[]).filter(([id])=>!removed.has(id));
            if(kept.length)store.save(key,kept);
            else store.db.prepare("DELETE FROM http_collaboration WHERE id=?").run(key);
        }
    }
    for(const k of ids){
        delete v.hidden[k];
        if(purge){
            delete v.rows[k];
            v.removed.push(k);
            delete v.origins[k];
        }
    }
    if(purge){
        const merges=store.read("merges",[]);
        for(const m of merges)if(m.cid===cid&&m.changes.some(c=>c.pathIds.includes(id))){
            m.changes=[];m.status="closed";
        }
        store.save("merges",merges);
        for(const record of v.history)if(record.ids.some(k=>ids.includes(k)))record.title="已永久删除的资源";
    }
    if(ids.length)release(store,cid,v,purge?"永久删除":"恢复 · "+v.rows[id].name,purge?"purge":"restore",ids);
    store.save("stamp",uid());
}
