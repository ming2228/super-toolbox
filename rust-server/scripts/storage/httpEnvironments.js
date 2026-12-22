import * as h from "../../../server/src/utils/httpClientStore.ts";
import * as c from "../../../server/src/utils/httpClientCookie.ts";
import {check,storage,uid} from "./httpVersions.js";

// A virtual environment is never inserted in the recipient's local environment
// table. Keep its jar in that recipient's encrypted workspace, outside exports.
function jar(store,id){
    return store.read("envCookies:"+id,{cookieAuto:true,cookies:[]});
}
function saveJar(store,id,state){
    store.save("envCookies:"+id,state);
}
function cookies(store,env,method,key,b){
    const {id,shared}=env;
    const state=shared?jar(store,id):{cookieAuto:env.cookieAuto,cookies:c.listCookies(id)};
    if(method==="GET"&&!key)return state;
    if(method==="PATCH"&&!key){
        if(b.cookieAuto!==undefined){
            check(typeof b.cookieAuto==="boolean");
            state.cookieAuto=b.cookieAuto;
            if(!shared)h.setEnvironmentCookieAuto(id,b.cookieAuto);
        }
        if(b.clear){
            state.cookies=[];
            if(!shared)c.clearCookies(id);
        }
        if(shared)saveJar(store,id,state);
        return state;
    }
    const at=state.cookies.findIndex(row=>row.id===key);
    if(method==="DELETE"&&key){
        check(at>=0,"Cookie 不存在");
        if(shared){
            state.cookies.splice(at,1);
            saveJar(store,id,state);
        }else c.deleteCookie(id,key);
        return null;
    }
    check(method==="POST"&&!key||method==="PUT"&&key&&at>=0,"Cookie 不存在");
    if(!shared)return key?c.updateCookie(key,b):c.createCookie(id,b);
    const row={id:key||uid(),name:b.name.trim(),domain:b.domain.trim(),path:b.path.trim()||"/",value:b.value};
    check(row.name&&row.domain&&typeof row.value==="string","Cookie 名称和域名不能为空");
    if(key)state.cookies[at]=row;
    else state.cookies.push(row);
    saveJar(store,id,state);
    return row;
}
function receiveCookies(store,id,entries){
    const state=jar(store,id);
    if(!state.cookieAuto)return;
    for(const entry of entries){
        const domain=new URL(entry.url).hostname;
        for(const header of entry.values){
            const pair=c.parseSetCookiePair(header);
            if(!pair)continue;
            const old=state.cookies.find(r=>r.domain===domain&&r.path==="/"&&r.name===pair.name);
            if(old)old.value=pair.value;
            else state.cookies.push({id:uid(),domain,path:"/",...pair});
        }
    }
    saveJar(store,id,state);
}

const isShared=id=>typeof id==="string"&&id.startsWith("hc-");
const activeKey="activeSharedEnvironment";
const privateKey=id=>"envWrites:"+id;
const hiddenKey=id=>"envHidden:"+id;
function environments(store,req){
    const sessions=[];
    for(const [owner,status] of Object.entries(req?.httpStatus??{})){
        for(const [cid,p] of Object.entries(status.collections)){
            const key="c:"+cid;
            if(!cid.startsWith("env-")||!["use","edit"].includes(p.modes[key]))continue;
            const copyKey="copy:"+owner+":"+cid;
            const copy=store.read(copyKey,null)??{base:{},edits:{},baseVersion:p.version,grants:[key]};
            const save=()=>store.save(copyKey,copy);
            if(!copy.base[key]&&p.rows[key]){
                copy.base[key]=p.rows[key];
                save();
            }
            if(copy.base[key])sessions.push({owner,cid,copy,save,visibility:p.visibility,mine:{[key]:{...copy.base[key],...copy.edits[key]}}});
        }
    }
    const list=h.listEnvironments();
    for(const s of sessions){
        const id="hc-"+s.owner+"~c~"+s.cid;
        list.push({id,name:s.mine["c:"+s.cid].name,shared:true,cookieAuto:jar(store,id).cookieAuto,updateAt:0,session:s});
    }
    return list;
}
function findEnv(list,id){
    const env=list.find(x=>x.id===id);
    check(env,"环境不存在或授权已失效");
    return env;
}
function publicEnv({session,...env}){
    return env;
}
function ownVars(id){
    return Object.fromEntries(h.listEnvVars(id).map(r=>[r.key,r.value]));
}
function sharedVars(session){
    const key="c:"+session.cid;
    const base=session.copy.base[key].variables??[];
    const mine=session.mine[key].variables??[];
    const original=new Map(base.map(r=>[r.key,r.value]));
    const hidden=row=>session.visibility?.[JSON.stringify([key,"variables",row.key])]??row.hidden;
    const overridden=row=>original.get(row.key)!==row.value;
    return {base,mine,hidden,overridden};
}
function column(store,env){
    const {id,shared}=env;
    const personal=store.read(privateKey(id),{});
    if(!shared){
        const local=ownVars(id);
        const baseValues=Object.fromEntries(Object.keys(personal).map(k=>[k,local[k]??""]));
        return {...publicEnv(env),values:{...local,...personal},baseValues,
            hiddenKeys:store.read(hiddenKey(id),[]),overrideKeys:Object.keys(personal)};
    }
    const {base,mine,hidden,overridden}=sharedVars(env.session);
    const hiddenKeys=base.filter(hidden).map(r=>r.key);
    const baseValues=Object.fromEntries(base.map(r=>[r.key,hidden(r)?"":r.value]));
    const values={...Object.fromEntries(mine.map(r=>[r.key,!overridden(r)&&hidden(r)?"":r.value])),...personal};
    const overrideKeys=[...new Set([...Object.keys(personal),...mine.filter(overridden).map(r=>r.key)])];
    return {...publicEnv(env),baseValues,values,hiddenKeys,overrideKeys};
}
function matrix(store,list){
    const defaults=h.readEnvVarDefaults();
    const environments=list.map(e=>column(store,e));
    const keys=[...new Set([...Object.keys(defaults),...environments.flatMap(e=>Object.keys(e.values))])].sort();
    return {keys,defaults,environments};
}

// Script and extraction writes are private. Never turn them into publishable
// changes just because an unrelated matrix cell was saved.
export function environmentDraft(id){
    const env=findEnv(h.listEnvironments(),id);
    const defaults=h.readEnvVarDefaults();
    const variables=Object.entries(ownVars(id)).map(([key,value])=>({
        key,value:value||defaults[key]||""
    }));
    return {id:"env-"+id,name:env.name,variables};
}
export function writeEnvironmentDraft(id,variables){
    findEnv(h.listEnvironments(),id);
    const store=storage();
    const incoming=new Map(variables.map(r=>[r.key,r]));
    for(const key of Object.keys(ownVars(id)))if(!incoming.has(key))
        store.db.prepare("DELETE FROM http_env_var WHERE environment_id=? AND key=?").run(id,key);
    const current=new Map(environmentDraft(id).variables.map(r=>[r.key,r.value]));
    for(const {key,value} of variables){
        if(current.get(key)!==value)h.putEnvVar({environmentId:id,key,value,isSecret:true});
    }
    // Applying a merge or historical value must not replace the owner's current visibility policy.
}
function replaceMatrix(store,list,rows){
    const localKeys=new Set(h.listEnvVarKeys());
    const retained=new Set();
    const hasShared=list.some(e=>e.shared);
    const seen=new Set();
    for(const row of rows){
        row.key=row.key.trim();
        check(row.key&&!seen.has(row.key),"变量名为空或重复");
        seen.add(row.key);
        if(localKeys.has(row.key)||row.defaultValue)retained.add(row.key);
        check(row.values&&typeof row.values==="object"&&Object.values(row.values).every(v=>typeof v==="string"));
        for(const id of Object.keys(row.values))if(isShared(id))findEnv(list,id);
    }
    for(const env of list){
        const {id,shared,session}=env;
        const personal=store.read(privateKey(id),{});
        const keep=[];
        const original=shared?{}:ownVars(id);
        const {base,mine}=shared?sharedVars(session):{base:[],mine:[]};
        const next=new Map(base.map(r=>[r.key,r]));
        for(const row of rows){
            const {key}=row,value=row.values[id]??"";
            if(Object.hasOwn(personal,key)&&row.overridden?.[id]!==false){
                keep.push([key,value]);
                if(!shared)row.values[id]=original[key]??"";
                else if(mine.some(r=>r.key===key))next.set(key,mine.find(r=>r.key===key));
                continue;
            }
            if(shared){
                if(row.overridden?.[id]??(value!==(next.get(key)?.value??""))){
                    next.set(key,{...next.get(key),key,value});
                }
            }else if(value||row.hidden?.[id])retained.add(key);
        }
        if(shared){
            const key="c:"+session.cid;
            const edits=session.copy.edits[key]??={};
            const values=[...next.values()];
            if(JSON.stringify(values)===JSON.stringify(base))delete edits.variables;
            else edits.variables=values;
            session.mine[key]={...session.copy.base[key],...edits};
            session.save();
        }else {
            const previous=store.read(hiddenKey(id),[]);
            // A removed key may still be pinned by another account.
            const hidden=[...previous.filter(k=>!seen.has(k)),...rows.filter(r=>r.hidden?.[id]??previous.includes(r.key)).map(r=>r.key)];
            store.save(hiddenKey(id),hidden);
            if(JSON.stringify(previous)!==JSON.stringify(hidden))store.save("stamp",uid());
        }
        store.save(privateKey(id),Object.fromEntries(keep));
    }
    h.replaceEnvVarMatrix(rows.filter(r=>retained.has(r.key)||!hasShared));
}

export function environmentRoute(store,req,parts){
    const [type,id,section,key]=parts,{method,body:b}=req;
    const list=environments(store,req);
    if(type==="envVarMatrix"){
        check(method==="GET"||method==="PUT");
        if(method==="PUT")replaceMatrix(store,list,b.rows);
        return matrix(store,list);
    }
    if(!id&&method==="GET"){
        const active=store.read(activeKey,null)??h.getActiveEnvironmentId();
        const activeId=list.some(e=>e.id===active)?active:null;
        return {environments:list.map(publicEnv),activeId};
    }
    if(!id&&method==="POST")return h.createEnvironment(b.name,b.vars);
    if(method==="PUT"&&id==="active"){
        const activeId=b.id||null;
        if(activeId)findEnv(list,activeId);
        h.setActiveEnvironment(isShared(activeId)?null:activeId);
        store.save(activeKey,isShared(activeId)?activeId:null);
        return {activeId};
    }
    const env=findEnv(list,id);
    if(section==="cookies")return cookies(store,env,method,key,b);
    if(method==="PATCH"&&!section){
        const {cookieAuto}=cookies(store,env,method,null,{cookieAuto:b.cookieAuto});
        return {...publicEnv(env),cookieAuto};
    }
    if(method==="DELETE"&&!section){
        check(!env.shared&&!store.read("index",{})["env-"+id],"共享或已发布的环境不能直接删除");
        h.deleteEnvironment(id);
        store.save(privateKey(id),{});
        store.save(hiddenKey(id),[]);
        return null;
    }
    check(section==="vars");
    if(method==="PUT"||method==="DELETE"){
        const updates=method==="DELETE"?[{key,value:""}]:b;
        const personal=store.read(privateKey(id),{});
        for(const row of updates){
            const k=row.key.trim();
            check(k&&typeof row.value==="string");
            delete personal[k];
            if(env.shared){
                const s=env.session,ref="c:"+s.cid;
                const {base,mine}=sharedVars(s);
                const next=new Map(mine.map(r=>[r.key,r]));
                if(method==="DELETE"){
                    const original=base.find(r=>r.key===k);
                    if(original)next.set(k,original);
                    else next.delete(k);
                }else next.set(k,{...next.get(k),key:k,value:row.value});
                (s.copy.edits[ref]??={}).variables=[...next.values()];
                s.mine[ref]={...s.mine[ref],variables:[...next.values()]};
                s.save();
            }else if(method==="DELETE")h.deleteEnvVar(id,k);
            else h.putEnvVar({environmentId:id,key:k,value:row.value,isSecret:true});
        }
        store.save(privateKey(id),personal);
    }else check(method==="GET");
    return Object.entries(column(store,env).values).map(([key,value])=>({key,value,isSecret:true,hasValue:!!value}));
}

export function prepareEnvironment(data,id,req){
    const store=storage();
    const env=findEnv(environments(store,req),id);
    const personal=store.read(privateKey(id),{});
    if(env.shared){
        const {mine,hidden,overridden}=sharedVars(env.session);
        data.vars[id]={...Object.fromEntries(mine.map(r=>[r.key,r.value])),...personal};
        for(const key of Object.keys(data.vars[id]))delete data.defaults[key];
        for(const row of mine){
            if(!overridden(row)&&hidden(row)&&!Object.hasOwn(personal,row.key))(data.maskedValues??=[]).push(row.value);
        }
    }else data.vars[id]={...ownVars(id),...personal};
    if(env.cookieAuto)data.cookies=env.shared?jar(store,id).cookies:c.listCookies(id);
}

export function finishEnvironment(id,writes,entries){
    const store=storage();
    if(Object.keys(writes).length)store.save(privateKey(id),{...store.read(privateKey(id),{}),...writes});
    if(!entries?.length)return;
    if(isShared(id))receiveCookies(store,id,entries);
    else for(const entry of entries)c.storeSetCookie(id,entry.url,entry.values);
}
