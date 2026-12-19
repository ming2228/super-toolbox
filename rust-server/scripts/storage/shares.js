import {resources} from "./httpCollab.js";
import {listMysqlConns,getDatabaseCredentials} from "../../../server/src/utils/mysqlConnStore.ts";
import {listRedisAccounts,getRedisAccountForConnect} from "../../../server/src/utils/redisAccountStore.ts";
import {listCosAccounts,getCosAccountSecrets} from "../../../server/src/utils/cosAccountStore.ts";
import {setConnectionShares} from "../../../server/src/utils/connectionShares.ts";

const stores=new Map([
    ["mysql",[listMysqlConns,getDatabaseCredentials]],
    ["redis",[listRedisAccounts,getRedisAccountForConnect]],
    ["cos",[listCosAccounts,getCosAccountSecrets]]
]);

// Internal packets go only to Rust. Resolve from local rows, never from an
// incoming grant, and decrypt only explicitly requested records.
export function shareResources({kind,ids,secrets}){
    if(kind==="http"||kind==="httpEditor")return resources().filter(row=>ids.includes(row.id));
    const [list,read]=stores.get(kind);
    const selected=new Set(ids);
    return list().filter(p=>selected.has(p.id)).map(profile=>({
        id:profile.id,name:profile.name,profile,
        credentials:secrets===true?read(profile.id):undefined
    }));
}

export function installShares({op,path="",shares=[]}){
    const kind=op==="cos"?"cos":op==="editorFallback"?"mysql":op==="credentials"?null:
        /^databaseManager\/(connections|workspace-tabs|query-consoles)(\/|$)/.test(path)?"mysql":
        /^redis\/(connections|batch|config\/status)(\/|$)/.test(path)?"redis":undefined;
    setConnectionShares(shares.filter(s=>s.id.startsWith("share-") && (kind===null||kind===s.kind)));
}

const lists=new Map([
    ["databaseManager/connections","mysql"],
    ["tencentCos/connections","cos"],
    ["redis/connections","redis"],
    ["redis/config/status","redis"]
]);
export function appendShares({method,path,shares=[]},response){
    if(!path||method!=="GET"||!response.success||!shares.length)return;
    const kind=lists.get(path.replace(/\/$/,""));
    if(!kind)return;
    const list=Array.isArray(response.result)?response.result:response.result.connections;
    for(const s of shares){
        if(s.kind===kind && s.id.startsWith("share-"))list.push({
            ...s.resource.profile,id:s.id,shared:true,sharedBy:s.sharedBy,canDelegate:s.canDelegate===true
        });
    }
}
