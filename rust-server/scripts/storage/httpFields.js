import {HTTP_METHODS} from "../../../server/src/utils/httpClientStore.ts";
import {check,equal,confidential,pathInfo,setParameter,guard} from "./httpVersions.js";

const lists=new Set(["headers","query","path","formItems","variables"]);
const scalar=new Set(["method","url","bodyMode","bodyText","authMode","preScript","postScript","description",
    "exampleStatus","exampleHeaders","exampleBody","bodyExample","timeoutMs","preOps","postOps","assertions",
    "skipInheritPre","skipInheritPost","skipInheritHeaders"]);
export const fieldKey=(id,field,parameter)=>JSON.stringify([id,field,parameter??null]);

// Use the same identity for policy, previews, execution and private edits.
function* entries(id,row,policy){
    if(row.pathOnly)return;
    for(const [field,data] of Object.entries(row)){
        if(id.startsWith("e:")&&["url","method"].includes(field))continue;
        function entry(value,parameter,hidden=false){
            const key=fieldKey(id,field,parameter);
            return {id,key,field,parameter,hidden:policy?.[key]??hidden,value};
        }
        if(lists.has(field)){
            for(const item of data)yield entry(item.value,item.key,item.hidden??confidential(item));
        }else if(field==="auth"){
            for(const [k,v] of Object.entries(data??{}))yield entry(v,k,true);
        }else if(scalar.has(field)){
            yield entry(data,undefined,field==="exampleHeaders"&&Object.keys(data??{}).some(key=>confidential({key})));
        }
    }
}
function get(row,{field,parameter}){
    if(field==="auth")return row.auth?.[parameter];
    if(lists.has(field))return row[field]?.find(x=>x.key===parameter)?.value;
    return row[field];
}
function put(row,{field,parameter},value){
    if(field==="auth")row.auth={...row.auth,[parameter]:value};
    else if(lists.has(field))row[field]=row[field].map(x=>x.key===parameter?{...x,value}:x);
    else row[field]=value;
}
export function fields(rows,policy,mine,writes={}){
    const result=new Map();
    for(const [id,row] of Object.entries(rows)){
        const path=pathInfo(rows,id).path;
        for(const item of entries(id,row,policy)){
            const {field,parameter,value:sharedValue,hidden,key}=item;
            const runtime=field==="variables"&&Object.hasOwn(writes,parameter);
            const value=runtime?writes[parameter]:mine?get(mine[id],item):sharedValue;
            const overridden=!!mine&&(runtime||!equal(value,sharedValue));
            const output={...item,path,overridden,value,sharedValue};
            if(mine&&hidden){
                delete output.sharedValue;
                if(!overridden)delete output.value;
            }
            result.set(key,output);
        }
    }
    return [...result.values()];
}
function placeholder(value){
    if(Array.isArray(value))return [];
    if(typeof value==="number")return 0;
    if(value&&typeof value==="object")return {};
    return "加密数据";
}
function collect(values,value){
    if(typeof value==="string"&&value)values.push(value);
    else if(value&&typeof value==="object")for(const part of Object.values(value))collect(values,part);
}
export function projectRow(id,row,policy,base=row,values){
    const result={...row};
    for(const item of entries(id,base,policy)){
        if(!item.hidden)continue;
        if(values)collect(values,item.value);
        else if(lists.has(item.field)){
            result[item.field]=(result[item.field]??[]).map(x=>x.key===item.parameter&&
                base[item.field].some(y=>y.key===x.key&&equal(x.value,y.value))?{...x,value:placeholder(x.value)}:x);
        }else if(equal(get(row,item),item.value))put(result,item,placeholder(item.value));
    }
    return result;
}
export function previews(changes,policy){
    return changes.map(c=>{
        const out={...c};
        for(const k of ["before","after","base"]){
            const value=c[k];
            if(value==null)continue;
            if(c.field==="create")out[k]=projectRow(c.id,value,policy);
            else{
                const part=projectRow(c.id,{[c.field]:c.parameter?[value]:value},policy)[c.field];
                out[k]=c.parameter?part[0]:part;
            }
        }
        return out;
    });
}
// A request editor may submit a full parameter list after changing just one cell.
export function retainHidden(s,id,patch){
    const base=s.visible[id];
    if(!base)return;
    const current=s.mine[id];
    for(const item of entries(id,base,s.p.visibility)){
        if(!item.hidden||!Object.hasOwn(patch,item.field))continue;
        if(lists.has(item.field)){
            const old=current[item.field].filter(x=>x.key===item.parameter);
            let i=0;
            patch[item.field]=patch[item.field].map(x=>{
                if(x.key!==item.parameter)return x;
                const previous=old[i++];
                return previous&&x.value==="加密数据"?{...x,value:previous.value}:x;
            });
        }else if(equal(get(patch,item),placeholder(item.value)))put(patch,item,get(current,item));
    }
}
export function override(s,b,store,writesKey){
    const {visible,mine,copy,p}=s;
    const item=fields(visible,p.visibility,mine).find(x=>x.key===b.key);
    check(item,"字段不存在或无权操作");
    const {id,field,parameter}=item;
    const row={...mine[id]},base=visible[id];
    const original=get(base,item),value=b.reset?original:b.value;
    if(!b.reset){
        if(["timeoutMs","exampleStatus"].includes(field))check(Number.isSafeInteger(value)&&value>0||field==="exampleStatus"&&value===null);
        else if(field==="exampleHeaders")check(value===null||value&&typeof value==="object"&&!Array.isArray(value));
        else if(Array.isArray(original))check(Array.isArray(value));
        else check(typeof value==="string","请输入文本值");
    }
    if(field==="url")guard(p.blocked,value);
    if(field==="method")check(HTTP_METHODS.includes(value),"无效的请求方法");
    if(field==="bodyMode")check(["none","json","raw","urlencoded","multipart"].includes(value),"请求体类型无效");
    if(field==="authMode")check(["none","bearer","basic","custom"].includes(value),"认证方式无效");
    if(lists.has(field)&&!row[field].some(x=>x.key===parameter))row[field]=setParameter(row[field],parameter,base[field].find(x=>x.key===parameter));
    put(row,item,value);
    if(field==="variables"){
        const writes=store.read(writesKey,{});
        delete writes[parameter];
        store.save(writesKey,writes);
    }
    const edits=copy.edits[id]??={};
    if(equal(row[field],base[field]))delete edits[field];
    else edits[field]=row[field];
    s.save();
}

export function rebase(edit,c,previous,base,keep){
    const {field,parameter}=c,current=edit[field];
    if(!Object.hasOwn(edit,field))return;
    if(lists.has(field)){
        const match=(items,key)=>items?.find(x=>x.key===key);
        if(parameter){
            if(!keep||equal(match(current,parameter),match(previous,parameter)))
                edit[field]=setParameter(current,parameter,match(base,parameter));
        }else{
            let result=[...base];
            for(const key of new Set([...current,...previous??[]].map(x=>x.key))){
                const local=match(current,key),old=match(previous,key);
                if(keep?!equal(local,old):local&&!old&&confidential(local)&&!match(base,key))
                    result=setParameter(result,key,local);
            }
            edit[field]=result;
        }
    }else if(keep&&field==="auth"){
        edit[field]={...base,...Object.fromEntries(Object.entries(current).filter(([k,v])=>!equal(v,previous?.[k])))};
    }else if(!keep)delete edit[field];
    if(equal(edit[field],base))delete edit[field];
}
