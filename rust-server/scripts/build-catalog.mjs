// Generate discovery metadata from the actual Zod registry. Keep all callable
// functions out of the catalog. Independent permission groups avoid a Cartesian
// product, and schema variants (notably MySQL export) are interned by content.
import {runInNewContext} from "node:vm";
export function catalog(bundle,serverInfo){
    const ctx={host:{}};
    runInNewContext(bundle,ctx);
    const list=permissions=>JSON.parse(JSON.stringify(ctx.describeTools({permissions,id:"catalog"}).tools));
    const groups=[["strings"],["logs.read"],["http.read","http.execute"],["redis.read","redis.write","redis.delete"],
        ["database.read","database.insert","database.update","database.delete","database.drop","json.script"],
        ["project.query","project.full"],["git"]];
    const all=groups.flat().filter(x=>x!=="project.query");
    const keys=list(all).map(t=>t.name);
    const pool=[], index=new Map();
    const tables=groups.map(scopes=>{
        const entries=[];
        for(let mask=0;mask<2**scopes.length;mask++){
            const enabled=scopes.filter((_,i)=>mask&(1<<i));
            entries.push(list(enabled).map(tool=>{
                const key=JSON.stringify(tool);
                if(!keys.includes(tool.name))throw Error("Missing order for "+tool.name);
                if(!index.has(key)){index.set(key,pool.length);pool.push(tool)}
                return index.get(key);
            }));
        }
        return {scopes,entries};
    });
    for(const scopes of [all,groups.flat().filter(x=>x!=="project.full"),["database.read","redis.read","json.script","http.execute"]]){
        const merged=tables.flatMap(t=>t.entries[t.scopes.reduce((m,s,i)=>m|(scopes.includes(s)?1<<i:0),0)])
            .map(i=>pool[i]).sort((a,b)=>keys.indexOf(a.name)-keys.indexOf(b.name));
        if(JSON.stringify(merged)!==JSON.stringify(list(scopes)))throw Error("MCP registry grouping changed");
    }
    return JSON.stringify({serverInfo,tables,keys,pool});
}
