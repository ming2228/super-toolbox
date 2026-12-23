import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdir,writeFile} from "node:fs/promises";
import {createServer} from "node:net";
import {join,resolve} from "node:path";
import {createInterface} from "node:readline";

export async function startStandalone(dir,{env=process.env,profile="debug",password=randomUUID(),restart=false,legacyImport}={}){
    const web=join(dir,"web");
    await mkdir(web,{recursive:true});
    await writeFile(join(web,"index.html"),"fixture");
    const socket=createServer().listen(0,"127.0.0.1");
    await once(socket,"listening");
    const bind="127.0.0.1:"+socket.address().port;
    socket.close();
    await once(socket,"close");
    const base="http://"+bind;
    const binary=resolve((env.SUPER_TOOLBOX_TEST_BIN??env.NODE_TOOLS_TEST_BIN)||"rust-server/target/"+profile+"/super-toolbox-server");
    const service=spawn(binary,[],{
        cwd:dir,stdio:["ignore","pipe","pipe"],
        env:{
            ...env,
            NODE_TOOLS_ROOT_PASSWORD_FILE:undefined,NODE_TOOLS_ROOT_PASSWORD:undefined,NODE_TOOLS_IMPORT_SQLITE:undefined,
            SUPER_TOOLBOX_ROOT_PASSWORD_FILE:undefined,SUPER_TOOLBOX_ROOT_PASSWORD:restart?undefined:password,
            SUPER_TOOLBOX_IMPORT_SQLITE:legacyImport,SUPER_TOOLBOX_WEB:web,SUPER_TOOLBOX_DATA:join(dir,"data"),SUPER_TOOLBOX_BIND:bind
        }
    });
    const stdout=createInterface({input:service.stdout});
    const stderr=createInterface({input:service.stderr});
    const signal=AbortSignal.timeout(15000);
    try{
        const ready=once(stdout,"line",{signal});
        let unsupportedImport=false;
        stderr.on("line",line=>{
            if(legacyImport&&line.includes("不支持直接导入旧 SQLite"))unsupportedImport=true;
            else console.error(line);
        });
        const [line]=await Promise.race([
            ready,
            once(service,"close",{signal}).then(([status])=>{
                if(status===1&&unsupportedImport)throw Error("Legacy SQLite import rejected");
                throw Error("Server exited during startup: "+status);
            })
        ]);
        if(legacyImport)throw Error("Legacy SQLite import unexpectedly allowed");
        if(!line.endsWith(base))throw Error("Unexpected server address");
        const response=await fetch(base+"/accounts/login",{
            method:"POST",headers:{"content-type":"application/json"},signal,
            body:JSON.stringify({username:"root",password})
        });
        const packet=await response.json();
        const token=packet.result?.token;
        if(packet.code!==200||!token)throw Error("Root authentication failed: "+packet.message);
        const request=(url,options={})=>{
            if(new URL(url).origin!==base)throw Error("Unexpected destination");
            return fetch(url,{...options,redirect:"error",headers:{...options.headers,"x-node-tools-account":token}});
        };
        return {service,base,request};
    }catch(error){
        service.kill();
        throw error;
    }
}
