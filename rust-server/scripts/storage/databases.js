import {existsSync} from "./file.js";
function call(op,params){
    const result=JSON.parse(host.database(op,JSON.stringify(params)));
    if(result.error)throw Error(result.error);
    return result.value;
}
export class Client {
    constructor(cfg){this.cfg=cfg;}
    async connect(){this.id=call("open",{...this.cfg,dialect:"pgsql"});}
    async query(sql,params=[]){return {rows:call("query",{id:this.id,sql,params})};}
    async end(){call("close",{id:this.id});}
}
export default class Database {
    static escapeId(value){if(typeof value!=="string"||!value||value.includes("\0"))throw Error("无效名称");return "\x60"+value.replaceAll("\x60","\x60\x60")+"\x60";}
    static escape(value){return "'"+String(value).replaceAll("\\","\\\\").replaceAll("'","''")+"'";}
    static existsSync=existsSync;
    constructor(path){this.id=call("open",{dialect:"sqlite",path});}
    prepare(sql){return {all:(...params)=>call("query",{id:this.id,sql,params})};}
    close(){call("close",{id:this.id});}
    static async createConnection(cfg){
        const id=call("open",{...cfg,dialect:"mysql",transport:{...cfg.transport,serverPublicKey:cfg.serverPublicKey,tls:!!cfg.ssl,ca:cfg.ssl?.ca}});
        return {
            async query(input,params=[]){return call("query",{id,sql:typeof input==="string"?input:input.sql,params});},
            async execute(input,params=[]){return this.query(input,params);},
            async end(){call("close",{id});}
        };
    }
}
