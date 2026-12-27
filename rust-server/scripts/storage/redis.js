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
for(const command of "ping exists type ttl expire persist set del unlink hdel lindex lpush rpush lrem lrange sadd srem smembers zadd zrem zrange scan scanForDelete info config".split(" ")){
    Redis.prototype[command]=async function(...args){return call(this.id,command,args.map(String));};
}
