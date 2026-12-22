import {fields,fieldKey,projectRow,previews,override,retainHidden,rebase} from "./httpFields.js";
import * as h from "../../../server/src/utils/httpClientStore.ts";
import {keyed,addresses,storage,version,release,uid,check,raw,parent,chain,pathInfo,clean,patchFields,
    diff,selected,assign,writeDraft,drafts,equal,blocked,guard,remove,recycle} from "./httpVersions.js";

const virtual=(owner,id)=>"hc-"+owner+"~"+id.replace(":","~");
export const shared=id=>typeof id==="string"&&id.startsWith("hc-");
const local=id=>id.split("~").slice(1).join(":");
const user=id=>id.split("~")[0].slice(3);
const kind={collections:"c",folders:"f",requests:"r",cases:"e"};
const emptyFolder={headers:[],preOps:[],postOps:[],skipInheritPre:[],skipInheritPost:[],skipInheritHeaders:[]};
const emptyRequest={...emptyFolder,url:"",method:"GET",path:[],query:[],bodyMode:"none",bodyText:"",formItems:[],
    assertions:[],preScript:"",postScript:"",authMode:"none",auth:{},timeoutMs:30000,bodyExample:"",description:"",
    exampleHeaders:null,exampleStatus:null,exampleBody:null};

const label=(cid,name)=>cid.startsWith("env-")?"环境 · "+name:name;
function policy(store,cid,v,rows=v.rows){
    if(!cid.startsWith("env-"))return v.visibility??{};
    const hidden=store.read("envHidden:"+cid.slice(4),[]);
    const keys=new Set([...hidden,...(rows["c:"+cid]?.variables??[]).map(x=>x.key)]);
    return Object.fromEntries([...keys].map(key=>[fieldKey("c:"+cid,"variables",key),hidden.includes(key)]));
}
function active(v){
    return Object.fromEntries(Object.entries(v.rows).filter(([id])=>!v.hidden[id]));
}
export function resources(store=storage()){
    const out=[];
    for(const cid of Object.keys(store.read("index",{}))){
        const rows=active(version(store,cid));
        for(const [id,row] of Object.entries(rows))if(id[0]!=="e")
            out.push({id,parentId:parent(row),name:label(cid,row.name),editor:true,delegate:true});
    }
    return out;
}
function project(v,access,actor,hydrate){
    const rights=new Map();
    for(const g of access)rights.set(g.resourceId,g.editor||rights.get(g.resourceId)||false);
    const modes={},rows={},origins={},names={};
    const history=[];
    const visible=new Set();
    for(const [id,row] of Object.entries(v.rows)){
        const path=chain(v.rows,id);
        if(!path.some(key=>rights.has(key)))continue;
        visible.add(id);
        if(path.some(k=>v.hidden[k]))continue;
        for(const k of path){
            const r=v.rows[k];
            if(modes[k]===undefined){
                modes[k]="path";
                if(hydrate)rows[k]={id:r.id,name:r.name,collectionId:r.collectionId,parentId:r.parentId,pathOnly:true};
            }
        }
        modes[id]=path.some(key=>rights.get(key))?"edit":"use";
        if(hydrate)rows[id]=row;
        if(rights.has(id))names[id]=row.name;
        if(v.origins[id]?.actor===actor)origins[id]=v.origins[id].key;
    }
    if(!visible.size&&!v.removed.some(id=>rights.has(id)))return null;
    if(hydrate)for(const {ids,title,kind,at,version} of v.history){
        if(ids.some(id=>visible.has(id)||v.removed.includes(id)&&rights.has(id)))
            history.push({at,version,kind,title:ids.every(k=>visible.has(k))?title:
                ({delete:"接口已下架",restore:"恢复资源",purge:"永久删除"}[kind]||"发布更新")});
    }
    return {version:v.version,modes,names,origins,history,rows,removed:v.removed};
}
function fresh(b,v){
    check(b.version===v.version,"公共版本已变化，请刷新差异后重试");
}

// Called only by the Rust bridge with the authenticated recipient's effective grants.
export function publicCall(req){
    const store=storage(),{body:b,httpAccess:access,actor}=req;
    const status=b.action==="status";
    const hydrate=!status||b.hydrate===true;
    check(["status","read","diff","reset","update","override","submit"].includes(b.action));
    const collections={};
    for(const cid of Object.keys(store.read("index",{}))){
        if(!status&&virtual(b.owner,"c:"+cid)!==b.collectionId)continue;
        const v=version(store,cid);
        const p=project(v,access,actor,hydrate);
        if(!p)continue;
        p.visibility=policy(store,cid,v);
        p.blocked=blocked(store,cid);
        collections[cid]=p;
        if(b.action==="submit"){
            fresh(b,v);
            const valid={...p.rows};
            check(Array.isArray(b.changes)&&b.changes.length);
            for(const change of b.changes){
                const {id,field,after}=change;
                if(field==="create"){
                    const par=parent(after);
                    check(!valid[id]&&/^[fre]:new-/.test(id)&&valid[par]&&p.modes[par]!=="path");
                    check(id[0]==="e"||p.modes[par]==="edit","使用者只能新增请求示例");
                    check(id[0]==="e"?par[0]==="r":["c","f"].includes(par[0]));
                    check(!Object.values(v.origins).some(o=>o.actor===actor&&o.key===id),"新增资源已合入，请等待持有人发版");
                    valid[id]=after;p.modes[id]=p.modes[par];
                }else check(["edit","use"].includes(p.modes[id])&&Object.hasOwn(clean(valid[id],false),field));
                if(field==="url"||field==="create")guard(p.blocked,field==="create"?after.url:after);
            }
            const merges=store.read("merges",[]);
            const id=uid();
            merges.unshift({id,cid,by:req.actorName||actor,actor,status:"pending",title:b.title||"申请合并",changes:b.changes});
            store.save("merges",merges);
            return {id};
        }
    }
    if(status)return {collections,stamp:store.read("stamp","")};
    check(b.action!=="submit"&&Object.keys(collections).length===1);
    return Object.values(collections)[0];
}

function openCopy(store,owner,cid,p){
    const key="copy:"+owner+":"+cid;
    const copy=store.read(key,{base:{},edits:{},baseVersion:p.version,grants:[]});
    const save=()=>store.save(key,copy);
    let changed=false;
    for(const id of p.removed){
        if(copy.base[id]||copy.edits[id]){
            delete copy.base[id];delete copy.edits[id];changed=true;
        }
    }
    // First receipt pins a base. Further releases are opt-in, even across restarts.
    if(p.rows?.["c:"+cid]){
        const grants=Object.keys(p.names),added=new Set(grants.filter(k=>!copy.grants.includes(k)));
        for(const [id,row] of Object.entries(p.rows)){
            if(copy.base[id]&&(!copy.base[id].pathOnly||row.pathOnly))continue;
            if(row.pathOnly||chain(p.rows,id).some(k=>added.has(k))){
                copy.base[id]=row;
                changed=true;
            }
        }
        if(!equal(copy.grants,grants)){copy.grants=grants;changed=true;}
    }
    if(changed)save();
    const modes={...p.modes},visible={},mine={};
    for(const [id,row] of Object.entries(copy.base)){
        if(!modes[id])continue;
        if(modes[id]==="path"||row.pathOnly){
            visible[id]={id:row.id,collectionId:row.collectionId,parentId:row.parentId,name:row.name,pathOnly:true};
            mine[id]=visible[id];
            continue;
        }
        visible[id]=row;
        mine[id]={...row,...copy.edits[id]};
    }
    for(const [id,row] of Object.entries(copy.edits)){
        if(copy.base[id])continue;
        const par=parent(row);
        if(!mine[par]||mine[par].pathOnly)continue;
        modes[id]=modes[par];
        mine[id]=row;
    }
    return {owner,cid,copy,save,visible,mine,modes,p};
}

function copies(store,req){
    const sessions=[];
    for(const [owner,{collections}] of Object.entries(req.httpStatus??{})){
        for(const [cid,p] of Object.entries(collections)){
            const session=openCopy(store,owner,cid,p);
            if(session.mine["c:"+cid])sessions.push(session);
        }
    }
    return sessions;
}
// Only link operations point into the collection tree. Keep script bodies and
// arbitrary JSON data untouched and use owner-local IDs in merge proposals.
function mapLinks(value,convert){
    if(Array.isArray(value))return value.map(v=>mapLinks(v,convert));
    if(!value||typeof value!=="object")return value;
    return Object.fromEntries(Object.entries(value).map(([k,v])=>[
        k,(k==="requestId"||k==="caseId")&&typeof v==="string"&&v?
            convert(k==="requestId"?"r":"e",v):mapLinks(v,convert)
    ]));
}
function translateOps(row,convert){
    for(const k of ["preOps","postOps"])if(row[k]?.length)row[k]=mapLinks(row[k],convert);
    return row;
}
function asClient(s,id,values){
    const row=s.visible[id]?projectRow(id,s.mine[id],s.p.visibility,s.visible[id],values):s.mine[id];
    check(row,"共享资源已下架或授权已失效");
    const link=(type,id)=>id?virtual(s.owner,type+":"+id):null;
    const result={...emptyFolder,...("re".includes(id[0])?emptyRequest:{}),...row,
        id:virtual(s.owner,id),shared:true,personal:!s.copy.base[id],editor:s.modes[id]==="edit",pathOnly:!!row.pathOnly,updateAt:0};
    translateOps(result,link);
    if(id[0]==="c")return {...result,mockEnabled:false,mockPort:18080,swaggerSourceUrl:null,swaggerBasicUsername:null,swaggerBasicPassword:null};
    if(id[0]==="e"){
        const req=asClient(s,"r:"+row.requestId,values);
        return {...result,requestId:link("r",row.requestId),method:req.method,url:req.url};
    }
    result.collectionId=link("c",s.cid);
    if(id[0]==="f")result.parentId=link("f",row.parentId);
    else result.folderId=link("f",row.folderId);
    return result;
}
function sharedTree(s){
    const folders=[],requests=[],cases={};
    for(const id of Object.keys(s.mine)){
        const row=asClient(s,id);
        if(id[0]==="f")folders.push(row);
        if(id[0]==="e")(cases[row.requestId]??=[]).push({id:row.id,name:row.name,shared:true,personal:row.personal,editor:row.editor});
        if(id[0]==="r"){
            const {id,name,method,url,folderId,editor,personal}=row;
            requests.push({id,name,method,url,folderId,editor,personal,shared:true});
        }
    }
    for(const row of requests)row.cases=cases[row.id]??[];
    return {folders,requests};
}
function find(sessions,id){
    const s=sessions.find(s=>s.owner===user(id)&&Object.hasOwn(s.mine,local(id)));
    check(s,"共享资源已下架或授权已失效");
    return s;
}
function edit(s,id,body){
    check(!s.mine[id].pathOnly);
    const row=s.mine[id],patch=translateOps(patchFields(body),(type,ref)=>{
        if(!shared(ref))return ref;
        check(user(ref)===s.owner&&local(ref)[0]===type,"不能关联其他持有人的请求");
        return raw(local(ref));
    });
    if(id[0]==="e"){delete patch.method;delete patch.url;}
    if("url" in patch)guard(s.p.blocked,patch.url);
    if(patch.name!==undefined)check(typeof patch.name==="string"&&patch.name.trim(),"名称不能为空");
    if("auth" in patch)check(patch.auth&&typeof patch.auth==="object"&&!Array.isArray(patch.auth)&&
        Object.values(patch.auth).every(v=>typeof v==="string"),"认证配置格式错误");
    if(patch.method)check(h.HTTP_METHODS.includes(patch.method),"无效的请求方法");
    for(const k of ["path","query","formItems","headers","preOps","postOps","assertions"]){
        if(k in patch)check(Array.isArray(patch[k])&&patch[k].every(v=>v&&typeof v==="object"&&
            (!["path","query","formItems","headers"].includes(k)||typeof v.key==="string")),"请求配置格式错误");
    }
    delete patch.variables;
    retainHidden(s,id,patch);
    const edits=s.copy.edits[id]??={};
    for(const [k,v] of Object.entries(patch)){
        if(s.copy.base[id]&&equal(v,s.copy.base[id][k]))delete edits[k];
        else edits[k]=v;
    }
    Object.assign(row,patch);
    s.save();
    return asClient(s,id);
}
function add(s,par,type,b){
    check(s.mine[par]&&!s.mine[par].pathOnly);
    check(type==="e"||s.modes[par]==="edit","使用者只能新增请求示例");
    check(type==="e"?par[0]==="r":["c","f"].includes(par[0]));
    check(b.name?.trim(),"名称不能为空");
    const id=type+":new-"+uid();
    const item={id:raw(id),name:b.name.trim(),sortOrder:Date.now()};
    if(type==="e"){
        Object.assign(item,{requestId:raw(par)},patchFields(asClient(s,par)),{name:b.name,preOps:[],postOps:[],assertions:[]});
    }else{
        Object.assign(item,type==="r"?emptyRequest:emptyFolder,{collectionId:s.cid});
        item[type==="f"?"parentId":"folderId"]=par[0]==="f"?raw(par):null;
    }
    s.modes[id]=s.modes[par];
    s.mine[id]=s.copy.edits[id]=item;
    const row=edit(s,id,b);
    if(type==="r"&&!b.skipDefaultCase)add(s,id,"e",{name:"默认用例"});
    return row;
}

function incoming(store,req,parts,b,ref){
    const [type,id,section]=parts,method=req.method;
    const s=find(copies(store,req),ref);
    check(!s.cid.startsWith("env-"));
    const key=local(ref);
    if(method==="POST"){
        if(type==="requests"&&section==="cases")return add(s,key,"e",b);
        check(["requests","folders"].includes(type)&&!id&&virtual(s.owner,"c:"+s.cid)===b.collectionId);
        const par=b.folderId??b.parentId??b.collectionId;
        check(user(par)===s.owner);
        return add(s,local(par),kind[type],b);
    }
    check(key[0]===kind[type]);
    if(section==="vars"&&method==="GET")return asClient(s,key).variables??[];
    if(section==="tree"&&method==="GET")return sharedTree(s);
    check(!section);
    if(method==="GET")return asClient(s,key);
    if(method==="DELETE"){
        check(!s.copy.base[key],"只有持有人可以删除公共资源");
        const ids=Object.keys(s.mine).filter(k=>chain(s.mine,k).includes(key));
        for(const k of ids)delete s.copy.edits[k];
        s.save();
        return null;
    }
    check(["PATCH","PUT"].includes(method)&&b.mockEnabled===undefined&&b.swaggerSourceUrl===undefined);
    return edit(s,key,b);
}
export function prepareShared(req,input,data){
    const store=storage();
    const s=find(copies(store,req),input.id),id=local(input.id);
    check(id[0]==="r");
    const key=input.caseId?local(input.caseId):id;
    if(input.caseId)check(user(input.caseId)===s.owner&&s.mine[key]?.requestId===raw(id));
    guard(s.p.blocked,input.url??s.mine[key].url);
    guard(s.p.blocked,s.mine[id].url);
    data.blocked=s.p.blocked;
    if(Object.keys(patchFields(input)).length)edit(s,key,input);
    data.maskedValues??=[];
    for(const k of Object.keys(s.mine)){
        const r=asClient(s,k,data.maskedValues);
        if(k[0]==="c")data.vars[r.id]=Object.fromEntries((r.variables??[]).map(x=>[x.key,x.value]));
        if(k[0]==="r"&&s.p.blocked.some(a=>a&&a===addresses(r.url)))continue;
        data[({c:"collections",f:"folders",r:"requests",e:"cases"})[k[0]]][r.id]=r;
    }
    return {input:{id:input.id,caseId:input.caseId,environmentId:input.environmentId},data};
}

function received(store,req,b){
    const s=find(copies(store,req),b.collectionId);
    const {owner,cid,mine,copy,visible}=s;
    const p=req.publicData;
    check(owner===b.owner&&p&&p.rows["c:"+cid]);
    const personal=Object.fromEntries(Object.entries(mine).map(([k,r])=>[k,r.pathOnly?r:clean(r)]));
    const updates=diff(visible,p.rows,personal),changes=diff(visible,personal,p.rows);
    const writesKey=(cid.startsWith("env-")?"envWrites:":"collectionVars:")+b.collectionId;
    if(b.action==="diff")return {changes:previews(changes,p.visibility),updates:previews(updates,p.visibility),
        fields:fields(visible,p.visibility,mine,store.read(writesKey,{})),history:p.history,version:p.version};
    fresh(b,p);
    if(b.action==="override"){
        override(s,b,store,writesKey);
        return null;
    }
    const items=selected(b.action==="update"?updates:changes,b.keys);
    if(b.action==="submit"){
        check(items.every(c=>c.field!=="create"||!Object.values(p.origins).includes(c.id)),"已合入，请先更新公共版本");
        return {changes:items,title:b.title,collectionId:b.collectionId,version:b.version};
    }
    check(["reset","update"].includes(b.action));
    // Resolve every selected identity before comparing linked drafts with the release.
    const mapped=new Map();
    if(b.action==="update")for(const c of items){
        const old=p.origins[c.id];
        if(c.field==="create"&&old)mapped.set(old,raw(c.id));
    }
    if(mapped.size)for(const row of Object.values(copy.edits)){
        for(const key of ["requestId","folderId","parentId"]){
            const target=mapped.get((key==="requestId"?"r:":"f:")+row[key]);
            if(target)row[key]=target;
        }
        translateOps(row,(type,ref)=>mapped.get(type+":"+ref)??ref);
    }
    for(const c of items){
        const previous=copy.base[c.id]?.[c.field];
        if(b.action==="update"){
            assign(copy.base,c);
            // Convert a contributor's private addition into the published identity.
            const old=p.origins[c.id];
            if(c.field==="create"&&old&&copy.edits[old]){
                const previous=copy.edits[old];
                delete copy.edits[old];
                copy.edits[c.id]=Object.fromEntries(Object.entries(patchFields(previous)).filter(([k,v])=>!equal(v,c.after[k])));
            }
        }else check(c.field!=="create","个人新增内容请在目录树中删除");
        const edit=copy.edits[c.id];
        if(c.field!=="create"&&edit)rebase(edit,c,previous,copy.base[c.id][c.field],b.action==="update"&&b.keepPersonal===true);
    }
    if(b.action==="update"&&!b.keepPersonal){
        const writes=store.read(writesKey,{});
        for(const c of items)if(c.field==="variables"){
            for(const row of c.parameter?[c.before,c.after]:[...c.before??[],...c.after??[]]){
                if(row)delete writes[row.key];
            }
        }
        store.save(writesKey,writes);
    }
    if(b.action==="update"){
        copy.mixed=items.length!==updates.length;
        if(!copy.mixed)copy.baseVersion=p.version;
    }
    s.save();
    return null;
}

function review(store,b){
    const merges=store.read("merges",[]);
    const m=merges.find(r=>r.id===b.mergeId&&r.status==="pending");
    check(m,"申请已处理或不存在");
    if(b.action==="reject"){
        m.status="rejected";m.note=b.title;m.changes=[];store.save("merges",merges);return null;
    }
    const current=drafts(m.cid),v=version(store,m.cid);
    const changes=m.changes.map(c=>{
        check(!c.pathIds.some(k=>v.hidden[k]||v.removed.includes(k)),"该申请涉及下架内容，暂不可合并");
        if(c.field==="create")return c;
        check(current[c.id],"资源不存在");
        const field=current[c.id][c.field];
        const before=c.parameter?field.find(x=>x.key===c.parameter)??null:field;
        return keyed({...c,before,base:c.before,conflict:!equal(before,c.before)&&!equal(before,c.after)});
    });
    if(b.action==="review")return {changes,updates:[],history:[],version:v.version};
    const chosen=selected(changes,b.keys),mapped={};
    for(const c of chosen){
        if(c.field==="url"||c.field==="create")guard(blocked(store,m.cid),c.field==="url"?c.after:c.after.url,true);
        if(c.field!=="create"){
            assign(current,c);
            writeDraft(c.id,c.field,current[c.id][c.field]);
            continue;
        }
        check(!Object.values(v.origins).some(o=>o.actor===m.actor&&o.key===c.id),"该新增资源已合入");
        const par=mapped[c.parentId]??c.parentId;
        check(current[par],"请同时选择新增的上级资源");
        const attrs=clean(c.after,false);
        const input={...attrs,collectionId:m.cid};
        const folder=par[0]==="f"?raw(par):null;
        let row;
        if(c.id[0]==="f"){
            row=h.createFolder({...input,parentId:folder});
            row=h.updateFolder(row.id,attrs);
        }else if(c.id[0]==="r")row=h.createRequest({...input,folderId:folder,skipDefaultCase:true});
        else row=h.createRequestCase({...attrs,requestId:raw(par)});
        const id=c.id[0]+":"+row.id;
        v.origins[id]={actor:m.actor,key:c.id};
        current[id]=row;mapped[c.id]=id;
    }
    // Remap links between newly accepted requests after allocating their permanent IDs.
    for(const c of chosen){
        const id=mapped[c.id]??c.id;
        const fields=c.field==="create"?c.after:{[c.field]:c.after};
        for(const field of ["preOps","postOps"]){
            if(!fields[field]?.length)continue;
            const value=mapLinks(fields[field],(type,ref)=>{
                const key=type+":"+ref;
                const target=mapped[key]??Object.keys(v.origins).find(k=>v.origins[k].actor===m.actor&&v.origins[k].key===key)??key;
                check(current[target],"关联请求不存在，请同时合入关联资源");
                return raw(target);
            });
            if(!equal(value,fields[field]))writeDraft(id,field,value);
        }
    }
    store.save("release:"+m.cid,v);
    m.note=b.title;
    m.status=chosen.length===changes.length?"accepted":"partial";
    m.changes=[];
    store.save("merges",merges);
    return null;
}
function stamps(store,req){
    const status=Object.entries(req.httpStatus??{});
    return {
        stamp:JSON.stringify([store.read("stamp",""),req.httpAccess?.map(r=>[r.id,r.editor]),status.map(([id,p])=>[id,p.stamp])]),
        latest:JSON.stringify([store.read("index",{}),status.map(([id,p])=>[id,Object.values(p.collections).map(c=>c.version)])])
    };
}
function collab(store,req,b){
    if(b.owner&&b.owner!==req.actor)return received(store,req,b);
    if(b.action==="stamp")return stamps(store,req);
    if(b.action==="resources"){
        const list=resources(store);
        for(const g of req.httpAccess??[]){
            if(!g.delegate)continue;
            for(const p of Object.values(req.httpStatus[g.owner].collections)){
                const name=p.names[g.resourceId];
                if(name)list.push({id:g.id,parentId:null,name:label(raw(g.resourceId),name),editor:g.editor,delegate:true,by:g.by});
            }
        }
        return {resources:list};
    }
    if(b.action==="overview"){
        const index=store.read("index",{});
        const collections=h.listCollections().map(({id,name})=>({id,name,version:index[id]?.version??0}));
        for(const env of h.listEnvironments()){
            const id="env-"+env.id;
            collections.push({id,name:label(id,env.name),version:index[id]?.version??0});
        }
        for(const s of copies(store,req)){
            const {id,name}=asClient(s,"c:"+s.cid);
            collections.push({id,name:label(s.cid,name),owner:s.owner,ownerName:req.httpAccess.find(g=>g.owner===s.owner)?.by,
                base:s.copy.baseVersion,version:s.p.version,mixed:s.copy.mixed});
        }
        const trash=Object.values(store.read("trash",{})).map(({id,name,path,deletedAt})=>({id,name,path,deletedAt}));
        const merges=store.read("merges",[]).map(({id,by,title,status})=>({id,by,title,status}));
        const events=[];
        for(const [owner,status] of Object.entries(req.httpStatus??{})){
            for(const p of Object.values(status.collections)){
                for(const entry of p.history)if(["delete","restore","purge"].includes(entry.kind)){
                    events.push({...entry,by:req.httpAccess.find(g=>g.owner===owner)?.by});
                }
            }
        }
        return {collections,merges,trash,events:events.sort((a,b)=>b.at-a.at),...stamps(store,req)};
    }
    if(["restore","purge"].includes(b.action)){
        recycle(store,b.id,b.action==="purge");return null;
    }
    if(["review","accept","reject"].includes(b.action))return review(store,b);
    check(["publish","reset","diff","visibility","history","restoreFields"].includes(b.action));
    const cid=b.collectionId;
    check(typeof cid==="string"&&!shared(cid));
    const v=version(store,cid),rows=drafts(cid),changes=diff(active(v),rows);
    if(b.action==="diff")return {changes,updates:[],fields:fields(rows,policy(store,cid,v,rows)),history:v.history,version:v.version};
    fresh(b,v);
    if(b.action==="visibility"){
        const item=fields(rows,policy(store,cid,v,rows)).find(x=>x.key===b.key);
        check(item&&typeof b.hidden==="boolean","字段不存在或可见性无效");
        if(cid.startsWith("env-")){
            const key="envHidden:"+cid.slice(4),names=new Set(store.read(key,[]));
            if(b.hidden)names.add(item.parameter);
            else names.delete(item.parameter);
            store.save(key,[...names]);
        }else{
            (v.visibility??={})[item.key]=b.hidden;
            store.save("release:"+cid,v);
        }
        store.save("stamp",uid());
        return null;
    }
    if(["history","restoreFields"].includes(b.action)){
        check(v.history.some(item=>item.version===b.target),"版本不存在");
        // Replay only changed records in reverse. Membership and tombstones
        // remain governed by the recycle bin, never by a field rollback.
        const then=active(v);
        for(const entry of v.history){
            if(entry.version<=b.target)break;
            if(entry.kind!=="publish")continue;
            for(const [id,old] of store.read("undo:"+cid+":"+entry.version,[])){
                if(!old)delete then[id];
                else if(then[id])then[id]=old;
            }
        }
        const fields=diff(rows,then).filter(c=>c.field!=="create");
        if(b.action==="history")return {changes:fields};
        for(const c of selected(fields,b.keys)){
            if(c.field==="url")guard(blocked(store,cid),c.after,true);
            assign(rows,c);
            writeDraft(c.id,c.field,rows[c.id][c.field]);
        }
        return null;
    }
    const items=selected(changes,b.keys);
    const ids=[...new Set(items.map(c=>c.id))];
    if(b.action==="publish")store.save("undo:"+cid+":"+(v.version+1),ids.map(id=>[id,v.rows[id]??null]));
    for(const c of items){
        if(b.action==="publish"){
            check(!v.hidden[c.id]&&!v.removed.includes(c.id));
            if(c.field==="url"||c.field==="create")guard(blocked(store,cid),c.field==="url"?c.after:c.after.url,true);
            assign(v.rows,c);
        }else{
            check(c.field!=="create","新增资源请在目录树中删除");
            assign(rows,{...c,after:c.before});
            writeDraft(c.id,c.field,rows[c.id][c.field]);
        }
    }
    if(b.action==="publish")release(store,cid,v,b.title,"publish",ids);
    return {version:v.version};
}

export function beforeHttp(req,parts){
    const [type,id,section]=parts,method=req.method,b=req.body??{};
    const store=storage();
    return store.db.transaction(()=>{
        if(type==="collab"){
            check(method==="POST"&&req.actor);
            return collab(store,req,b);
        }
        if(type==="collections"&&!id&&method==="GET"){
            return [...h.listCollections(),...copies(store,req).filter(s=>!s.cid.startsWith("env-")).map(s=>asClient(s,"c:"+s.cid))];
        }
        if(type==="import"&&parts.at(-1)==="commit"){
            for(const d of b.decisions??[]){
                if(d.action!=="overwrite"||d.kind!=="collection")continue;
                const cid=h.listCollections().find(c=>c.name===d.name)?.id;
                if(cid)check(!store.read("index",{})[cid]&&!Object.values(store.read("trash",{})).some(t=>t.cid===cid),"协作中或有下架资源的合集请改名导入");
            }
        }
        if(!Object.hasOwn(kind,type))return;
        const ref=id??b.collectionId;
        if(shared(ref))return incoming(store,req,parts,b,ref);
        if(method==="DELETE"&&id&&!section){
            remove(store,kind[type]+":"+id);return null;
        }
        if(type==="requests"&&id&&!section&&method==="PUT"&&b.folderId!==undefined){
            const r=h.getRequest(id);
            if(r.folderId!==b.folderId)check(!version(store,r.collectionId).rows["r:"+id],"已发布请求不能跨目录移动");
        }
        if(["requests","cases"].includes(type)&&b.url){
            const rid=type==="cases"?h.getRequestCase(id).requestId:id;
            const cid=rid?h.getRequest(rid).collectionId:b.collectionId;
            guard(blocked(store,cid),b.url,true);
        }
        if(type==="collections"&&["refreshSwagger","pruneSwagger"].includes(section))
            check(!store.read("index",{})[id]&&!blocked(store,id).length,"已进入协作的合集禁止直接批量覆盖，请导入新合集");
    })();
}
export function checkSend(input){
    const store=storage();
    const request=input.id?h.getRequest(input.id):null;
    const cid=request?.collectionId??input.collectionId;
    check(!shared(cid),"共享请求必须通过原请求发送");
    if(!cid)return;
    if(request&&!input.caseId&&input.folderId!==undefined&&request.folderId!==input.folderId)
        check(!version(store,cid).rows["r:"+request.id],"已发布请求不能跨目录移动");
    const denied=blocked(store,cid);
    guard(denied,request?.url,true);
    guard(denied,input.url,true);
    return denied;
}
