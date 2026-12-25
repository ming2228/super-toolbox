// Run against a built standalone server and web client with Playwright + Chrome.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {access, cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as pause} from "node:timers/promises";
import {startStandalone} from "./standalone.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const dir = await realpath(await mkdtemp(join(tmpdir(), "project-scan-")));
const password = randomUUID();
const first = join(dir, "first"), second = join(dir, "second-" + "long-path-".repeat(12));
const deep = join(first, "nested/".repeat(20), "demo-one");
const other = join(second, "demo-two");
const outside = join(dir, "outside");
let app, browser;
try {
    for (const project of [deep, other, outside]) {
        await mkdir(project, {recursive:true});
        await writeFile(join(project,"pom.xml"), "<project><artifactId>demo</artifactId></project>");
    }
    await symlink(outside, join(first, "link"), "junction");
    app = await startStandalone(dir, {password});
    const {base,request} = app;
    await cp("app-client/dist",join(dir,"web"),{recursive:true});
    async function api(path, body={}, code=200) {
        const response = await request(base+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
        const packet = await response.json();
        assert.equal(packet.code,code,path+" "+packet.message);
        return packet.result;
    }
    const {revision} = await api("/projectRunner/directories");
    await api("/projectRunner/saveDirectory",{revision,root:first});
    await api("/localFiles/fs/pick",{},403);
    browser = await chromium.launch({channel:"chrome",headless:true});
    const errors = [];
    async function login(username, password) {
        const page = await browser.newPage({viewport:{width:1440,height:900}});
        page.setDefaultTimeout(10000);
        page.on("pageerror",e=>errors.push(e.message));
        page.on("request",req=>{if(req.url().endsWith("/pick")) errors.push(req.url());});
        await page.goto(base+"?server="+encodeURIComponent(base));
        await page.locator("#server").fill(base);
        await page.locator("#username").fill(username);
        await page.locator("#password").fill(password);
        await page.locator("button[type=submit]").click();
        await page.getByRole("menuitem",{name:"项目运行"}).click();
        const tools = page.getByRole("button",{name:"构建工具管理"});
        await tools.waitFor();
        const addBox = await page.getByLabel("添加项目",{exact:true}).boundingBox();
        const toolBox = await tools.boundingBox();
        assert.ok(toolBox.x >= addBox.x + addBox.width && toolBox.y === addBox.y);
        await tools.click();
        const drawer = page.getByRole("dialog",{name:"构建工具管理"});
        const kind = drawer.getByRole("combobox",{name:"构建工具类型"});
        await kind.waitFor();
        await drawer.getByText(/^JDK · \d+$/).filter({visible:true}).first().waitFor();
        assert.equal(await drawer.getByRole("button",{name:"手动添加"}).count(),username==="root"?1:0);
        await kind.click();
        await page.locator(".ant-select-item-option-content").filter({hasText:/^Maven · \d+$/}).click();
        await drawer.getByText(/^Maven · \d+$/).filter({visible:true}).first().waitFor();
        await drawer.locator(".ant-drawer-close").click();
        await drawer.waitFor({state:"hidden"});
        await page.getByLabel("添加项目",{exact:true}).click();
        return page;
    }
    const page = await login("root",password);
    const manager = page.getByRole("dialog",{name:"管理信任目录"});
    const check = manager.getByRole("checkbox",{name:"信任子目录"});
    const save = manager.getByRole("button",{name:/保\s*存$/});
    const edit = manager.getByRole("button",{name:/编\s*辑/});
    assert.equal(await page.getByRole("menuitem",{name:"添加信任目录"}).count(),0);
    await page.getByRole("menuitem",{name:"管理信任目录"}).click();
    const addDirectory = manager.getByRole("button",{name:"添加目录"});
    await addDirectory.click();
    assert.equal(await addDirectory.isDisabled(),true);
    await manager.getByLabel("目录路径").fill(second);
    await check.check();
    await manager.getByRole("button",{name:/取\s*消/}).click();
    assert.equal((await api("/projectRunner/directories")).directories.length,1);
    await addDirectory.click();
    assert.equal(await manager.getByLabel("目录路径").inputValue(),"");
    assert.equal(await check.isChecked(),false);
    await page.getByRole("button",{name:"选择目录"}).click();
    await page.getByText("选择服务端目录",{exact:true}).waitFor();
    await page.keyboard.press("Escape");
    await page.getByLabel("目录路径").fill(second);
    await save.click();
    await manager.getByText(second,{exact:true}).waitFor();
    assert.equal(await manager.getByText("信任子目录",{exact:true}).count(),0);
    let status = await api("/projectRunner/startScan");
    for (let attempts=0; status.running && attempts<100; attempts++) {
        await pause(20);
        status = await api("/projectRunner/scanStatus",{id:status.id});
    }
    assert.equal(status.running,false);
    assert.equal(status.visited,2);
    assert.deepEqual(status.projects,[]);
    await edit.first().click();
    await check.check();
    await manager.getByRole("button",{name:/取\s*消/}).click();
    await edit.first().click();
    assert.equal(await check.isChecked(),false);
    await check.check();
    await save.click();
    await manager.getByText(first,{exact:true}).waitFor();
    await edit.last().click();
    await check.check();
    await save.click();
    await manager.getByText(second,{exact:true}).waitFor();
    assert.equal(await manager.getByText("信任子目录",{exact:true}).count(),2);
    const [shortRow,longRow] = await Promise.all([first,second].map(path =>
        manager.getByText(path,{exact:true}).evaluate(label => {
            const [name,tag,edit,remove] = [...label.parentElement.children].map(el => el.getBoundingClientRect());
            return {
                gap:Math.round(tag.left-name.right), clipped:label.scrollWidth>label.clientWidth,
                overflow:getComputedStyle(label).textOverflow, title:label.title, height:name.height,
                controls:[tag.width,edit.width,remove.width,edit.right,remove.right],
            };
        })));
    assert.equal(shortRow.gap,8);
    assert.equal(longRow.gap,8);
    assert.equal(longRow.clipped,true);
    assert.equal(longRow.overflow,"ellipsis");
    assert.equal(longRow.title,second);
    assert.equal(longRow.height,shortRow.height);
    assert.deepEqual(longRow.controls,shortRow.controls);
    await page.keyboard.press("Escape");
    await manager.waitFor({state:"hidden"});
    await page.getByLabel("添加项目",{exact:true}).click();
    await page.getByRole("menuitem",{name:"扫描项目"}).click();
    await page.getByText("扫描完成",{exact:true}).waitFor();
    await page.getByText(/2 个信任目录.*发现 2 个项目/).waitFor();
    assert.deepEqual((await api("/projectRunner/list")).roots,[]);
    await page.getByLabel("搜索项目").fill("demo-one");
    await page.getByText("全选搜索结果").click();
    await page.getByRole("button",{name:"确认添加"}).click();
    const remove = page.getByLabel("移出项目 "+deep,{exact:true});
    await remove.waitFor();
    assert.deepEqual((await api("/projectRunner/list")).roots,[deep]);
    const user = {username:"reader",password:randomUUID()};
    const {users} = await api("/accounts/change",{action:"create",...user});
    const target = users.find(u=>u.username===user.username).id;
    await api("/projectRunner/savePermissions",{target,previous:null,grant:"query"});
    const reader = await login(user.username,user.password);
    await reader.getByText("扫描完成",{exact:true}).waitFor();
    await reader.getByText("全选",{exact:true}).click();
    await reader.getByRole("button",{name:"确认添加"}).click();
    for (const path of [deep,other]) await reader.getByLabel("移出项目 "+path,{exact:true}).waitFor();
    await remove.click();
    await page.getByRole("button",{name:/^移\s*出$/}).click();
    await remove.waitFor({state:"detached"});
    assert.deepEqual((await api("/projectRunner/list")).roots,[]);
    await access(join(deep,"pom.xml"));
    await page.getByLabel("添加项目",{exact:true}).click();
    await page.getByRole("menuitem",{name:"管理信任目录"}).click();
    await manager.getByText(first,{exact:true}).waitFor();
    await manager.getByText(second,{exact:true}).waitFor();
    assert.equal(await manager.getByRole("button",{name:/编\s*辑/}).count(),2);
    assert.equal(await manager.getByRole("button",{name:/删\s*除/}).count(),2);
    await page.bringToFront();
    await edit.first().click();
    assert.equal(await check.isChecked(),true);
    await check.uncheck();
    await save.click();
    await manager.getByText(first,{exact:true}).waitFor();
    await reader.getByLabel("移出项目 "+deep,{exact:true}).waitFor({state:"detached"});
    await reader.getByLabel("移出项目 "+other,{exact:true}).waitFor();
    await access(join(deep,"pom.xml"));
    await page.locator('.ant-modal:not([class*="ant-zoom"])').filter({hasText:"管理信任目录"}).waitFor();
    await page.keyboard.press("Escape");
    await manager.waitFor({state:"hidden"});
    await page.getByRole("button",{name:"服务端设置"}).click();
    await page.getByText("扩展依赖下载目录",{exact:true}).waitFor();
    assert.equal(await page.getByText("项目运行信任目录",{exact:true}).count(),0);
    assert.deepEqual(errors,[]);
    console.log("PASS Web picker, trust, recursive discovery, selection, query account isolation and removal");
} finally {
    await browser?.close();
    if (app && app.service.exitCode === null) {
        const done = once(app.service,"close");
        app.service.kill();
        await done;
    }
    await rm(dir,{recursive:true,force:true});
}
