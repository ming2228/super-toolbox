import * as db from "../../../server/src/utils/mysqlConnStore.ts";
import * as tabs from "../../../server/src/utils/databaseWorkspaceStore.ts";
import * as consoles from "../../../server/src/utils/databaseConsoleStore.ts";
import * as redis from "../../../server/src/utils/redisAccountStore.ts";
import {storeDatabaseClipboard,matchDatabaseClipboard} from "../../../server/src/utils/databaseClipboardStore.ts";
import {requireVaultUnlocked,resolveActiveKeyMaterial} from "../../../server/src/utils/vaultService.ts";
import {fail} from "./main.js";

export function tools(area,method,parts,b){
    const [resource,id,action]=parts;
    const route=method+" "+[resource,...(id?[id==="history" && resource==="query-consoles"?id:
        resource==="workspace-tabs"?id:":id"]:[]),...parts.slice(2)].join("/");
    if(area==="databaseManager"){
        if(resource==="clipboard"){
            if(method==="PUT"&&!id&&Array.isArray(b.cells)&&b.cells.length&&b.cells.every(v=>typeof v==="string"))
                return storeDatabaseClipboard("local",b.cells,resolveActiveKeyMaterial());
            if(method==="POST"&&id==="resolve"&&typeof b.text==="string")
                return matchDatabaseClipboard("local",b.text,resolveActiveKeyMaterial());
            fail("剪贴板参数无效");
        }
        if(method==="POST"&&resource==="query-consoles"&&id==="close"){
            if(!Array.isArray(b.consoles)||!b.consoles.length)fail("请选择控制台");
            return consoles.closeDatabaseConsoles(b.consoles);
        }
        switch(route){
            case "GET connections":return db.listMysqlConns();
            case "POST connections":
            case "PATCH connections/:id":
                if(!b.host?.trim()||!b.user?.trim()||!Number.isInteger(b.port)||b.port<1||b.port>65535)fail("无效的连接参数");
                return id?db.updateMysqlConn(id,b):db.createMysqlConn({password:"",...b});
            case "DELETE connections/:id":return db.deleteMysqlConn(id);
            case "GET workspace-tabs":return tabs.listDatabaseWorkspaceTabs();
            case "POST workspace-tabs/tables":return tabs.openDatabaseTableTab(b);
            case "POST workspace-tabs/close":return tabs.closeDatabaseWorkspaceTabs(b.consoles,b.tableTabs);
            case "GET query-consoles":return consoles.listOpenDatabaseConsoles();
            case "GET query-consoles/history":return consoles.listClosedDatabaseConsoles();
            case "POST query-consoles":return consoles.createDatabaseConsole(b.connectionId,b);
            case "PATCH query-consoles/:id":return consoles.saveDatabaseConsole(Number(id),b.generation,b);
            case "PATCH query-consoles/:id/name":return consoles.renameDatabaseConsole(Number(id),b.generation,b.name);
            case "POST query-consoles/:id/reopen":return consoles.reopenDatabaseConsole(Number(id));
            case "DELETE query-consoles/:id":return consoles.deleteClosedDatabaseConsole(Number(id));
        }
    }
    fail("该操作尚未迁移，请使用 Node.js 服务",501);
}

// Only the Rust dispatcher can request credentials. No public route returns this packet.
export function credentials({area,id,body,headers}){
    requireVaultUnlocked();
    if(area==="redis"){
        if(!id)return body;
        const [base,index]=id.split("::db:");
        const cfg=redis.getRedisAccountForConnect(base);
        if(index!==undefined){
            if(!/^\d+$/.test(index)||!Number.isSafeInteger(+index))fail("DB 编号错误");
            cfg.db=+index;
        }
        return cfg;
    }
    if(id)return {...db.getDatabaseCredentials(id),id};
    if(headers["x-node-tools-database"]!=="1")fail("请求来源未授权",403);
    if(body.id?.startsWith("share-"))fail("共享连接不允许借用凭据测试",403);
    const saved=body.id?db.getDatabaseCredentials(body.id):null;
    if(saved && body.password===undefined && (saved.host!==body.host||saved.port!==body.port||saved.user!==body.user))fail("更改目标后请重新输入密码");
    const ssh=body.transport?.ssh,old=saved?.transport?.ssh;
    const unchanged=ssh&&old&&["host","user","port","auth","fingerprint"].every(k=>ssh[k]===old[k]);
    if(ssh&&!body.sshSecret&&!unchanged)fail("更改 SSH 连接后请重新输入密码或私钥");
    if(saved&&!body.password&&ssh&&!unchanged)fail("更改 SSH 连接后请重新输入数据库密码");
    return {...body,sshSecret:body.sshSecret??(unchanged?saved?.sshSecret:undefined),password:body.password??saved?.password??""};
}
