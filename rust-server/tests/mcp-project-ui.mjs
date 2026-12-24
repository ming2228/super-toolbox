// Run explicitly after building Web and Rust. Set TEST_MCP_DOWNLOAD=1 for a real Maven install.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {access, cp, mkdir, mkdtemp, realpath, rm, writeFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {DatabaseSync} from "node:sqlite";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as pause} from "node:timers/promises";
import {startStandalone} from "./standalone.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const dir = await realpath(await mkdtemp(join(tmpdir(), "mcp-project-ui-")));
const password = randomUUID();
const root = join(dir,"demo");
const jdk = join(dir,"tools","sdk");
const maven = join(dir,"apache-maven-3.9.9");
let app, browser;
try {
    await mkdir(join(root,".idea"), {recursive:true});
    await writeFile(join(root,"pom.xml"), "<project><artifactId>demo</artifactId></project>");
    await writeFile(join(root,".idea/workspace.xml"), '<project><component name="RunManager"><configuration name="Main" type="Application"><module name="demo"/><option name="MAIN_CLASS_NAME" value="demo.Main"/></configuration></component></project>');
    await mkdir(join(jdk,"bin"), {recursive:true});
    for (const name of ["java","javac"]) {
        await writeFile(join(jdk,"bin",name + (process.platform === "win32"?".exe":"")), "", {mode:0o755});
    }
    await writeFile(join(jdk,"release"), 'JAVA_VERSION="17.0.1"\nIMPLEMENTOR="Fixture"\n');
    await mkdir(join(maven,"bin"), {recursive:true});
    await writeFile(join(maven,"bin", process.platform === "win32"?"mvn.cmd":"mvn"), "", {mode:0o755});
    app = await startStandalone(dir, {password, env:{...process.env,SUPER_TOOLBOX_RUNNER_ROOTS:root}});
    const {base,request} = app;
    await cp("app-client/dist", join(dir,"web"), {recursive:true});
    const api = async (path, body) => {
        const res = await request(base+path, {method:body?"POST":"GET",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
        const packet = await res.json();
        assert.equal(packet.code,200,packet.message);
        return packet.result;
    };
    const path = join(dir,"storage");
    const preview = await api("/projectRunner/environment",{action:"previewStorage",path});
    const storage = await api("/projectRunner/environment",{action:"saveStorage",path,migrate:false,revision:preview.revision});
    assert.equal(storage.root,join(path,".super-toolbox"));
    const profile = (await api("/projectRunner/list",{})).projects.find(p=>p.name==="Main");
    assert.ok(profile);
    browser = await chromium.launch({channel:"chrome",headless:true});
    const page = await browser.newPage({viewport:{width:1280,height:800}});
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on("pageerror", e=>errors.push(e.message));
    const button = name => page.getByRole("button",{name:new RegExp(name.split("").join("\\s*")+"$")}).last();
    const dialog = page.getByRole("dialog");
    const option = name => dialog.getByRole("treeitem").filter({has:page.getByText(name,{exact:true})}).getByRole("checkbox");
    const project = option("项目运行"), git = option("Git"), server = option("服务端权限"), regular = option("常规权限");
    await page.goto(base+"?server="+encodeURIComponent(base));
    await page.locator("#server").fill(base);
    await page.locator("#username").fill("root");
    await page.locator("#password").fill(password);
    await page.locator("button[type=submit]").click();
    await page.getByRole("menuitem",{name:/\bGit$/}).waitFor();
    await page.getByRole("menuitem",{name:"MCP 设置"}).click();
    await button("添加密钥").click();
    if (process.env.TEST_MCP_SCREENSHOT) {
        await option("Git").waitFor();
        await dialog.locator("#name").click();
        await pause(600);
        await page.screenshot({path:process.env.TEST_MCP_SCREENSHOT,clip:await dialog.boundingBox()});
    }
    await dialog.locator("#name").fill("project-test");
    assert.equal(await dialog.getByText(/Java 项目调试/).count(),0);
    assert.equal(await dialog.getByRole("radio").count(),0);
    assert.equal(await server.getAttribute("aria-checked"),"false");
    await regular.click();
    assert.equal(await regular.getAttribute("aria-checked"),"true");
    assert.equal(await server.getAttribute("aria-checked"),"false");
    await regular.click();
    for (const name of ["项目运行","Git"]) {
        const info = dialog.getByRole("button",{name:name+"权限说明"});
        await info.hover();
        const tip = page.getByRole("tooltip").filter({hasText:name==="Git"?"仅 root":"源码"});
        await tip.waitFor({state:"visible"});
        await info.click();
        assert.equal(await option(name).getAttribute("aria-checked"),"false");
        await dialog.locator("#name").click();
        await tip.waitFor({state:"hidden"});
    }
    await server.click();
    assert.equal(await regular.getAttribute("aria-checked"),"false");
    assert.equal(await git.getAttribute("aria-checked"),"true");
    assert.equal(await project.getAttribute("aria-checked"),"true");
    await button("创建").click();
    const token = await page.getByLabel("完整 MCP 密钥").inputValue();
    await button("完成").click();
    await dialog.waitFor({state:"hidden"});
    const rpc = async (name,args={},key=token) => {
        const r = await fetch(base+"/mcp",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+key},
            body:JSON.stringify({jsonrpc:"2.0",id:1,method:name?"tools/call":"tools/list",params:{name,arguments:args}})});
        assert.equal(r.status,200);
        return r.json();
    };
    const tools = async key => (await rpc(undefined,{},key)).result.tools.map(t=>t.name);
    const env = async (name,args={}) => {
        const reply = await rpc("project_environment_"+name,args);
        assert.ok(reply.result && !reply.result.isError,JSON.stringify(reply.error ?? reply.result?.content));
        return reply.result.structuredContent;
    };
    const change = async checked => {
        await page.getByRole("button",{name:"设置权限 project-test"}).click();
        assert.equal(await project.getAttribute("aria-checked"),String(!checked));
        await project.click();
        await button("保存").click();
        await dialog.waitFor({state:"hidden"});
    };
    const grants = async () => (await api("/mcpSettings/")).keys[0].permissions.filter(p=>p==="project"||p.startsWith("project."));
    assert.deepEqual(await grants(),["project"]);
    assert.deepEqual((await api("/mcpSettings/")).keys[0].permissions.sort(),["git","project"]);
    assert.ok((await tools()).includes("git_push"));
    assert.deepEqual((await rpc("git_list_repos")).result.structuredContent.items,[]);
    await page.getByRole("button",{name:"查看详情 · project-test"}).click();
    await dialog.getByText("服务端权限",{exact:true}).waitFor();
    await dialog.getByText("Git",{exact:true}).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({state:"hidden"});
    await page.getByRole("button",{name:"设置权限 project-test"}).click();
    await git.click();
    await button("保存").click();
    await dialog.waitFor({state:"hidden"});
    assert.equal((await rpc("git_list_repos")).error.code,-32602);
    console.log("Independent permission groups, tooltips, details, root Git selection and revocation verified");
    // Seed just the disposable key with its original grant. The token must work before editing.
    const db = new DatabaseSync(join(dir,"data","app-store.db"));
    try {
        assert.equal(db.prepare("UPDATE mcp_key SET permissions = ? WHERE name = ?")
            .run(JSON.stringify(["strings","project.debug"]), "project-test").changes,1);
    } finally { db.close(); }
    assert.deepEqual(await grants(),["project"]);
    await page.reload();
    await page.getByRole("menuitem",{name:"MCP 设置"}).click();
    const names = await tools();
    assert.ok(names.includes("project_environment_delete") && names.includes("debug_start"));
    for (const name of ["project_save_directory","project_delete_directory","project_environment_save_storage","project_environment_reveal"]) {
        assert.equal((await rpc(name)).error.code,-32602);
    }
    assert.equal((await rpc("project_environment_list",{action:"saveStorage",path})).error.code,-32602);
    console.log("Web key editor, root project tools and administrative boundaries verified");
    async function finish(state) {
        for (let n=0; n<300; n++) {
            const next = await env("list");
            assert.equal(next.job.id,state.job.id);
            if (next.job.status !== "running") {
                assert.equal(next.job.status,"success",next.job.message);
                return next;
            }
            await pause(500);
        }
        assert.fail("Timed out waiting for an environment job");
    }
    const scanned = await finish(await env("scan",{path:join(dir,"tools")}));
    const sdk = scanned.tools.find(t=>t.home===jdk);
    assert.ok(sdk && !sdk.managed);
    const more = await env("list",{offset:1});
    assert.deepEqual(more.tools,scanned.tools.slice(1));
    assert.equal(more.job.id,scanned.job.id);
    const mvn = (await env("add",{kind:"maven",path:maven})).tools.find(t=>t.home===maven);
    assert.ok(mvn && !mvn.managed);
    const set = await env("toggle_default",{id:sdk.id});
    assert.ok(set.tools.find(t=>t.id===sdk.id).isDefault);
    const ref = {id:profile.id,revision:profile.revision};
    const current = await env("check",ref);
    const expected = {jdk:current.profile??"",maven:current.mavenProfile??""};
    const bindings = {jdk:sdk.id,maven:mvn.id};
    const bound = await env("bind",{...ref,bindings,expected});
    assert.equal(bound.profile,sdk.id);
    assert.equal(bound.mavenProfile,mvn.id);
    await env("bind",{...ref,bindings:expected,expected:bindings});
    assert.ok((await rpc("project_environment_delete",{id:sdk.id,directory:sdk.directory})).result.isError);
    await env("remove",{id:sdk.id});
    await env("remove",{id:mvn.id});
    await access(join(jdk,"release"));
    await access(join(maven,"bin"));
    console.log("Scan, add, shared default, bindings, removal and unmanaged deletion guard verified");
    if (process.env.TEST_MCP_DOWNLOAD === "1") {
        const {data} = await env("versions",{kind:"maven",version:"3.9"});
        const choice = data.find(item=>item.source==="aliyun");
        const version = choice.versions[0];
        const state = await finish(await env("download",{kind:"maven",version,source:choice.source}));
        const owned = state.tools.find(t=>t.managed && t.kind==="maven");
        assert.ok(owned.directory.startsWith(join(storage.root,".mavens")));
        await env("delete",{id:owned.id,directory:owned.directory});
        await assert.rejects(access(owned.directory));
        console.log("Maven",version,"download and managed deletion verified");
    }
    await change(false);
    assert.deepEqual(await grants(),[]);
    assert.ok(!(await tools()).some(n=>n.startsWith("debug_")||n.startsWith("project_")));
    await change(true);
    assert.deepEqual(await grants(),["project"]);
    assert.ok((await tools()).includes("project_start"));
    assert.deepEqual(errors,[]);
    console.log("Legacy debug permission upgraded, revoked and restored on the same key");
    const login = {username:"reader",password:randomUUID()};
    const {users} = await api("/accounts/change",{action:"create",...login});
    const target = users.find(user=>user.username===login.username).id;
    await api("/accounts/change",{action:"grant",to:target,feature:"mcp-settings"});
    const grant = (previous,grant)=>api("/projectRunner/savePermissions",{target,previous,grant});
    await grant(null,"query");
    const child = async (path,body,account="")=>{
        const response = await fetch(base+path,{method:"POST",headers:{"content-type":"application/json",
            "x-node-tools-mcp-settings":"1","x-node-tools-account":account},body:JSON.stringify(body)});
        const packet = await response.json();
        assert.equal(packet.code,200,packet.message);
        return packet.result.token;
    };
    const account = await child("/accounts/login",login);
    const denied = await fetch(base+"/mcpSettings/keys",{method:"POST",headers:{"content-type":"application/json",
        "x-node-tools-mcp-settings":"1","x-node-tools-account":account},body:JSON.stringify({name:"denied",permissions:["git"]})});
    assert.equal((await denied.json()).code,403);
    const childKey = await child("/mcpSettings/keys",{name:"reader",permissions:["project"]},account);
    const reader=await browser.newPage();
    reader.setDefaultTimeout(12000);
    await reader.goto(base+"?server="+encodeURIComponent(base));
    await reader.locator("#server").fill(base);
    await reader.locator("#username").fill(login.username);
    await reader.locator("#password").fill(login.password);
    await reader.locator("button[type=submit]").click();
    await reader.getByRole("menuitem",{name:"MCP 设置"}).click();
    assert.equal(await reader.getByRole("menuitem",{name:/\bGit$/}).count(),0);
    await reader.getByRole("button",{name:/添加密钥/}).click();
    await reader.getByRole("dialog").getByText("项目运行",{exact:true}).waitFor();
    assert.equal(await reader.getByRole("dialog").getByText("Git",{exact:true}).count(),0);
    await reader.close();
    assert.ok((await tools(childKey)).includes("debug_get_variables"));
    assert.equal((await rpc("project_environment_list",{},childKey)).error.code,-32602);
    await grant("query","full");
    assert.ok((await tools(childKey)).includes("project_environment_delete"));
    assert.equal((await rpc("git_list_repos",{},childKey)).error.code,-32602);
    assert.ok((await rpc("project_environment_list",{},childKey)).result.structuredContent);
    await grant("full","query");
    assert.equal((await rpc("debug_start",{id:profile.id},childKey)).error.code,-32602);
    await grant("query",null);
    assert.deepEqual(await tools(childKey),[]);
    console.log("Child key follows query, full, downgrade and revocation");
} finally {
    await browser?.close();
    if (app && app.service.exitCode === null) {
        const done = once(app.service,"exit");
        app.service.kill();
        await done;
    }
    await rm(dir,{recursive:true,force:true});
}
