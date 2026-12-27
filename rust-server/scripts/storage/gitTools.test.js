import assert from "node:assert/strict";
import {test} from "node:test";
import {z} from "zod";
import {toolRegistrar} from "../core/mcp/tools.ts";
import {registerGitTools,executeGitTool} from "./gitTools.js";
import {effectiveScopes} from "./projectTools.js";

function registry(scopes) {
    const tools=new Map();
    const tool=toolRegistrar({registerTool(name,info){
        assert.ok(!tools.has(name));
        tools.set(name,{info});
    }},scopes);
    registerGitTools(tool,tools);
    return tools;
}

test("Git tools require both the selected scope and account access",()=>{
    for (const [key,allowed] of [[["git"],undefined],[["git"],[]],[["project"],["git"]],[[],["git"]]]) {
        assert.equal(registry(effectiveScopes(key,allowed)).size,0);
    }
    const tools=registry(effectiveScopes(["git"],["git"]));
    assert.ok(tools.has("git_commit") && tools.has("git_push") && tools.has("git_reset"));
    for (const [name,{info,gitRequest}] of tools) {
        assert.equal(typeof gitRequest,"function",name);
        assert.equal(z.toJSONSchema(info.inputSchema,{io:"input"}).additionalProperties,false);
        assert.doesNotMatch(name,/credentials|ssh|reveal|environment|exec/);
    }
});

test("Git MCP routes and authentication cannot be supplied by a client",()=>{
    const tools=registry(["git"]);
    const repoId="87871b05-7f1a-48e4-bcf5-c30f706507a9";
    const input={repoId,remote:"origin",branch:"main",current:"main",head:"f".repeat(40),
        confirm:"origin/main",url:"https://example.invalid/repo"};
    const {info,gitRequest}=tools.get("git_push");
    const request=gitRequest(info.inputSchema.parse(input));
    assert.equal(request.method,"POST");
    assert.equal(request.path,"git/repos/"+repoId+"/remote");
    assert.equal(request.body.action,"push");
    const fetch = tools.get("git_fetch");
    const anonymous = {repoId, remote:"origin", url:"http://example.invalid/repo", selection:"anonymous", insecureConfirmed:true};
    assert.equal(fetch.gitRequest(fetch.info.inputSchema.parse(anonymous)).body.selection, "anonymous");
    for (const extra of [{selection:"system"},{selection:repoId},{gitAdmin:true},{repoId:"../other"},{credentials:{}},{auth:{}},{action:"sshTrust"},{route:"credentials"},{cursor:""}]) {
        assert.equal(info.inputSchema.safeParse({...input,...extra}).success,false);
    }
    assert.ok(info.annotations.destructiveHint);
    const status=tools.get("git_commit_diff");
    assert.ok(!status.info.inputSchema.safeParse({repoId,path:"../../else",hash:"a".repeat(40)}).success);
    assert.equal(tools.get("git_fetch").info.annotations.openWorldHint,true);
});

test("remote metadata excludes identities and a large merge result preserves conflict state",async ()=>{
    const run=async (method,path,result)=>executeGitTool(async()=>({success:true,result}),{method,path});
    const safe=await run("GET","git/repos/id/remote",{auth:{key:"private"},systemHelper:"private",
        remotes:[{name:"origin",url:null,accounts:["private"]}]});
    assert.doesNotMatch(JSON.stringify(safe),/private/);
    const large=await run("POST","git/repos/id/merge",{status:"conflicts",merge:{conflicts:["x".repeat(100000)]}});
    assert.equal(large.structuredContent.status,"conflicts");
    assert.equal(large.structuredContent.conflictCount,1);
    assert.equal(large.structuredContent.truncated,true);
    assert.ok(!large.structuredContent.success);
});
