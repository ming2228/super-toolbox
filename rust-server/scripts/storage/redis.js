// Redis clients belong to a single trusted invocation. The Rust host drops
// sockets at the request boundary, including failed or cancelled requests.
const timers=new Set();
export const idleTimer=callback=>{timers.add(callback);return callback;};
export const cancelIdle=callback=>timers.delete(callback);
export function releaseRedis(){
    for(const callback of timers) callback();
    timers.clear();
}
function call(id,command,args){
    const result=JSON.parse(host.redis(id,command,JSON.stringify(args)));
    if(result.error)throw Error(result.error);
    return result.value;
}

// Only an explicit rejection of EVAL itself proves that no mutation ran.
// In particular a timeout, disconnect or an error inside Lua must not retry.
function evalRejected(error) {
    const message=String(error.message);
    return /^(?:.*? - )?NOPERM[: ]+.*?\b(?:run|execute) (?:the )?['"`]?eval\b/i.test(message)
        || /^(?:.*? - )?(?:(?:ERR|ResponseError)[: ]+)?unknown command ['"`]eval['"`](?:,|$)/i.test(message);
}

// All host calls are synchronous on the same request-local connection.
function watchedDelete(id,key,index,expected) {
    call(id,"watch",[key]);
    let cleanup="unwatch";
    try {
        const rows=call(id,"lrangeForDelete",[key,"0","-1"]);
        const item=rows[index];
        // Invalid UTF-8 is null. A literal U+FFFD is safe to compare and delete.
        if (typeof item!=="string" || (expected!==undefined && expected!==item)) return 0;
        const commands=[];
        let target=item, count="1";
        if (rows.indexOf(item)!==index) {
            if (rows.lastIndexOf(item)===index) count="-1";
            else {
                const used=new Set(rows);
                let n=0;
                do { target="\0super-toolbox:"+n++; } while (used.has(target));
                commands.push(["LSET",key,String(index),target]);
            }
        }
        commands.push(["LREM",key,count,target],["EXEC"]);
        // Never pipeline MULTI with writes: if MULTI is denied they would run unguarded.
        if (call(id,"multi",[])!=="OK") throw Error("无法启动 Redis 事务");
        cleanup="discard";
        const replies=call(id,"pipeline",commands);
        cleanup=null; // EXEC also clears WATCH on conflicts.
        const committed=replies[replies.length-1];
        return committed===null ? 0 : committed[committed.length-1];
    } finally {
        if (cleanup) {
            try { call(id,cleanup,[]); } catch { /* The request releases the connection. */ }
        }
    }
}
export default class Redis {
    constructor(options){this.config={...options,tls:!!options.tls};}
    async connect(){this.id=call(0,"connect",this.config);}
    disconnect(){}
    pipeline(){
        const pending=[];
        const execute=(name,...args)=>pending.push([name,...args.map(String)]);
        return {type:k=>execute("type",k),ttl:k=>execute("ttl",k),call:execute,
            exec:async()=>pending.length?call(this.id,"pipeline",pending).map(value=>[null,value]):[]};
    }
    async getBuffer(key){
        const value=call(this.id,"get",[key]);
        if(value===null)return null;
        return {valid:value.valid,toString:()=>value.text};
    }
    async deleteListIndex(script,key,index,expected){
        const args=[script,"1",key,String(index)];
        if(expected!==undefined)args.push(expected);
        try { return call(this.id,"eval",args); }
        catch(error) {
            if(!evalRejected(error))throw error;
            return watchedDelete(this.id,key,index,expected);
        }
    }
    async hset(key,field,value){
        const args=typeof field==="object"?Object.entries(field).flat():[field,value];
        return call(this.id,"hset",[key,...args].map(String));
    }
    async hgetall(key){
        const entries=call(this.id,"hgetall",[key]);
        const result=Object.create(null);
        for(let i=0;i<entries.length;i+=2)result[entries[i]]=entries[i+1];
        return result;
    }
}
for(const command of "ping exists type ttl expire persist set setHex del unlink hdel lindex lpush rpush lrem lrange sadd srem smembers zadd zrem zrange scan scanForDelete info config".split(" ")){
    Redis.prototype[command]=async function(...args){return call(this.id,command,args.map(String));};
}
