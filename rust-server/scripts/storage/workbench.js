import {getDatabaseCredentials} from "../../../server/src/utils/mysqlConnStore.ts";
import {assertReadOnlySql,databaseError} from "../../../server/src/utils/mysqlWorkbench.js";
import {validateMysqlQueryEditor} from "../../../server/src/utils/mysqlQueryDiagnostics.ts";
import {buildManagerDdl} from "../../../server/src/utils/mysqlManagerDdl.ts";
import {mysqlColumnDefinition,mysqlTableReference,mysqlHoverReference} from "../../../server/src/utils/mysqlTableReference.ts";
import {createHash} from "./native.js";
import {getVaultDb} from "../../../server/src/utils/vaultDb.ts";
import mysql from "./databases.js";

export function invalidateDdl(id){
    const prefix=JSON.stringify(["mysql-ddl",id]).slice(0,-1)+",";
    getVaultDb().prepare("DELETE FROM node_cache.cache_entry WHERE instr(id,?)=1").run(prefix);
}
function ddlCache(id,{host,port,user,transport}){
    const identity=createHash("sha256").update(JSON.stringify([host,port,user,transport])).digest("hex");
    const cache=getVaultDb();
    return async(parts,load)=>{
        const key=JSON.stringify(["mysql-ddl",id,identity,...parts]);
        const now=Math.floor(Date.now()/1000);
        const row=cache.prepare("SELECT value FROM node_cache.cache_entry WHERE id=? AND type='json' AND end_time>?").get(key,now);
        if(row)try{
            const value=JSON.parse(row.value);
            if(parts[0]==="context"?typeof value.caseMode==="number"&&typeof value.sqlMode==="string":
                value.definition?.target?.connectionId===id&&typeof value.definition.sql==="string"&&Array.isArray(value.columns))return value;
        }catch{}
        const value=await load();
        cache.prepare("INSERT OR REPLACE INTO node_cache.cache_entry(id,value,type,end_time) VALUES(?,?,'json',?)").run(key,JSON.stringify(value),now+300);
        return value;
    };
}
async function connect(id){
    const cfg=getDatabaseCredentials(id);
    if(!cfg.host)databaseError(400,"缺少主机");
    const conn=await mysql.createConnection({...cfg,serverPublicKey:cfg.transport?.serverPublicKey,
        ssl:cfg.transport?.tls?{ca:cfg.transport.ca}:undefined});
    if(cfg.settings?.readOnly)try{await conn.query("SET SESSION TRANSACTION READ ONLY");}catch(e){await conn.end();throw e;}
    return {conn,cfg};
}
export async function editor(id,action,b){
    if(typeof b!=="object"||!b)databaseError(400,"缺少参数");
    if(action==="query/diagnostics"){
        if(typeof b.sql!=="string"||b.sql.length>300000)databaseError(400,"SQL 无效");
        return validateMysqlQueryEditor(b.sql);
    }
    const {conn,cfg}=await connect(id);
    try{
        if(["ddl/reference","query/hover","ddl/column","ddl/definition"].includes(action)){
            const cached=ddlCache(id,cfg);
            const context=await cached(["context"],async()=>{
                const [modes]=await conn.query("SELECT @@session.sql_mode AS mode,@@lower_case_table_names AS caseMode");
                return {caseMode:Number(modes[0].caseMode),sqlMode:modes[0].mode};
            });
            const normalize=n=>context.caseMode===0?n:n.toLowerCase();
            const lookup=async({database=b.database,table},name)=>{
                if(!database)databaseError(400,"请先选择数据库");
                if(cfg.settings?.databases&&!cfg.settings.databases.includes(database))databaseError(403,"未选择该数据库");
                if(b.temporary==="true")databaseError(409,"需要临时表所在的会话");
                const result=await cached(["definition",normalize(database),normalize(table)],async()=>{
                    const [rows]=await conn.query("SHOW CREATE TABLE "+mysql.escapeId(database)+"."+mysql.escapeId(table));
                    const kind=rows[0]["Create View"]?"view":"table";
                    const sql=rows[0]["Create View"]??rows[0]["Create Table"];
                    const target={connectionId:id,database,table};
                    const [cols]=await conn.query("SELECT COLUMN_NAME AS name,COLUMN_TYPE AS colType,IS_NULLABLE AS nullable,COLUMN_DEFAULT AS defaultValue,COLUMN_COMMENT AS colComment,EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION",[database,table]);
                    const columns=cols.map(c=>({name:c.name,type:c.colType,nullable:c.nullable==="YES",defaultValue:c.defaultValue,extra:c.extra,comment:c.colComment}));
                    const [meta]=await conn.query("SELECT TABLE_COMMENT AS description FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?",[database,table]);
                    const [indexes]=await conn.query("SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY INDEX_NAME",[database,table]);
                    return {definition:{target,kind,sql},columns,comment:meta[0]?.description??"",indexes:indexes.map(i=>i.name)};
                });
                if(!name)return result.definition;
                const {target,kind,sql}=result.definition;
                const column=result.columns.find(c=>c.name.toLowerCase()===name.toLowerCase());
                if(!column)return null;
                return {kind:"column",target,tableKind:kind,column,sql:kind==="view"?undefined:mysqlColumnDefinition(sql,column.name)};
            };
            if(action==="ddl/definition")return await lookup(b);
            if(action==="ddl/column")return await lookup(b,b.column);
            if(typeof b.sql!=="string"||b.sql.length>300000||!Number.isInteger(b.position))databaseError(400,"SQL 位置无效");
            const args=[b.sql,b.position,context.sqlMode,context.caseMode];
            if(action==="ddl/reference"){
                const ref=mysqlTableReference(...args);
                if(!ref)return {definition:null};
                try{return {definition:await lookup(ref)}}catch(e){return {definition:null,unavailable:e.message}}
            }
            const ref=mysqlHoverReference(...args);
            if(!ref||ref.kind==="alias")return ref??null;
            const {from,to}=ref;
            try{
                if(ref.kind==="table")return {from,to,kind:"table",definition:await lookup(ref.table)};
                let match=null;
                for(const t of ref.tables){
                    const found=await lookup(t,ref.name);
                    if(!found)continue;
                    if(match)throw Error("多个表中存在同名字段，请使用表名或别名限定");
                    match=found;
                }
                return match?{from,to,...match}:null;
            }catch(e){return {from,to,kind:"unavailable",message:e.message}}
        }
        if(cfg.settings?.databases&&!cfg.settings.databases.includes(b.database))databaseError(403,"未选择该数据库");
        if(action==="collations"){
            const [entries]=await conn.query("SELECT CHARACTER_SET_NAME AS charset,COLLATION_NAME AS collation FROM INFORMATION_SCHEMA.COLLATIONS ORDER BY COLLATION_NAME");
            const [schema]=await conn.query("SELECT DEFAULT_COLLATION_NAME AS collation FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME=?",[b.database]);
            return {entries,current:schema[0]?.collation??""};
        }
        if(cfg.settings?.readOnly)databaseError(403,"只读连接");
        const sql=await buildManagerDdl(conn,b.database,b.table,b.change);
        if(!sql)databaseError(400,"DDL 类型无效");
        if(b.apply===true)await conn.query(sql);
        return {sql};
    }finally{await conn.end();}
}

const sessions=new Map();
const ref=(id,key)=>JSON.stringify([id,key]);
function release(id,key){
    const name=ref(id,key);
    const s=sessions.get(name);
    sessions.delete(name);
    if(s)s.conn.end().catch(()=>{});
}
export function expireSessions(id){
    for(const s of sessions.values())if(!id||s.id===id)release(s.id,s.key);
}
export const workbench={
    release,
    page(id,key,batch,index,page,size){
        const s=sessions.get(ref(id,key));
        const rows=s?.batch===batch?s.rows[index]:null;
        if(!rows)databaseError(404,"查询结果不存在");
        s.last=Date.now();
        return {rows:rows.slice((page-1)*size,page*size),total:rows.length,readOnly:true};
    },
    async query(id,key,sql,database,guard){
        for(const s of sessions.values())if(Date.now()-s.last>=600000)release(s.id,s.key);
        let s=sessions.get(ref(id,key));
        if(!s){
            if(guard.existingSession)databaseError(409,"会话已失效");
            if(sessions.size>=12)databaseError(429,"会话过多");
            s={...await connect(id),id,key,pending:false};
            sessions.set(ref(id,key),s);
        }
        const start=Date.now();
        s.last=start;
        if(database){
            if(s.cfg.settings?.databases&&!s.cfg.settings.databases.includes(database))databaseError(403,"未选择该数据库");
            await s.conn.query("USE "+mysql.escapeId(database,true));
        }
        const plan=await guard.prepare(s.conn);
        if(s.cfg.settings?.readOnly)for(const item of plan)assertReadOnlySql(item.sql);
        s.rows=[];s.batch=host.uuid().replaceAll("-","");
        const results=[];
        let bytes=0;
        for(const [i,item] of plan.entries()){
            if(Date.now()-start>30000)databaseError(408,"查询超时");
            guard.verify();
            await item.check?.();
            const [rows,fields]=await s.conn.query(item.sql);
            await item.completed?.();
            const result={statement:i+1,part:1,summary:item.summary,readOnly:true};
            if(Array.isArray(rows)){
                const columns=fields.map(f=>f.name);
                const output=[];
                for(const row of rows){
                    const cells=columns.map(name=>row[name]);
                    bytes+=host.bytes(JSON.stringify(cells));
                    if(bytes>4*1024*1024){result.truncated=true;break;}
                    output.push(cells);
                }
                s.rows.push(output);
                Object.assign(result,{columns,rows:output.slice(0,25),rowCount:output.length});
            }else{
                result.affectedRows=rows.affectedRows;
                s.rows.push([]);
            }
            results.push(result);
            if(/^\s*(START TRANSACTION|BEGIN)\b/i.test(item.sql))s.pending=true;
            if(/^\s*(COMMIT|ROLLBACK)\b/i.test(item.sql))s.pending=false;
        }
        return {batchId:s.batch,results,elapsedMs:Date.now()-start,pendingTransaction:s.pending};
    }
};

// Reference parsing runs in the trusted store VM. Metadata queries must use the
// SQL tab's live MySQL connection because temporary tables are session-local.
export function sessionReference({action,input,mode,caseMode}){
    if(action==="ddl/definition"||action==="ddl/column")return {targets:[input]};
    if(typeof input.sql!=="string"||input.sql.length>300000||!Number.isInteger(input.position))databaseError(400,"SQL 位置无效");
    const args=[input.sql,input.position,mode,caseMode];
    if(action==="ddl/reference"){
        const ref=mysqlTableReference(...args);
        return {targets:ref?[ref]:[]};
    }
    const ref=mysqlHoverReference(...args);
    return {ref,targets:ref?.kind==="table"?[ref.table]:ref?.tables??[]};
}
export function sessionDefinition({action,input,ref,results}){
    const first=results[0];
    if(action==="ddl/definition")return first?.definition??null;
    if(action==="ddl/reference")return {definition:first?.definition??null,unavailable:first?.error};
    if(action==="query/hover"&&(!ref||ref.kind==="alias"))return ref??null;
    const range=ref?{from:ref.from,to:ref.to}:{};
    if(ref?.kind==="table")return first?.definition?{...range,kind:"table",definition:first.definition}:
        {...range,kind:"unavailable",message:first?.error??"查询DDL失败"};
    let match;
    for(const {definition,columns,error} of results){
        if(error){
            if(action==="ddl/column")databaseError(409,error);
            return {...range,kind:"unavailable",message:error};
        }
        const name=input.column??ref?.name;
        const column=columns.find(c=>c.name.toLowerCase()===name?.toLowerCase());
        if(!column)continue;
        if(match)return {...range,kind:"unavailable",message:"多个表中存在同名字段，请使用表名或别名限定"};
        const {target,kind,sql}=definition;
        match={...range,kind:"column",target,tableKind:kind,column,sql:kind==="view"?undefined:mysqlColumnDefinition(sql,column.name)};
    }
    return match??null;
}
