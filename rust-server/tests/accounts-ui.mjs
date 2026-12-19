import {generateKey, recoverRoot} from "./recovery-ui.mjs";
// Run from the ignored Rust accounts_ui test with Playwright available on NODE_PATH.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
const {chromium} = createRequire(import.meta.url)("playwright");
const {TEST_ORIGIN: origin, TEST_DESKTOP_TOKEN: token} = process.env;
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch({channel: "chrome", headless: true});
const page = await browser.newPage({viewport: {width: 1260,height: 840}});
page.setDefaultTimeout(30000);
page.on("pageerror", error => console.error(error.message));
await page.addInitScript(({origin,token})=>{
    if(location.origin===origin) Object.assign(window,{nodeToolsDesktop:true,nodeToolsSession:token});
},{origin,token});
const button = (name, scope=page) => scope.getByRole("button",{name: new RegExp(name.split("").join("\\s*"))});
const dialog = page.getByRole("dialog");
const password = "test-value-123";
try {
    await page.goto(origin+"/accounts");
    await button("我的密码").waitFor();
    await page.reload();
    await button("我的密码").waitFor();
    assert.equal(await page.getByText(/锁定 Vault|设置密钥|迁移旧版加密数据/).count(),0);
    const documents = [];
    const recordDocument = request => {
        if (request.resourceType() === "document") documents.push(request.url());
    };
    page.on("request", recordDocument);
    const menu = name => page.getByRole("menuitem", {name});
    const draft = page.getByPlaceholder("输入 JSON 字符串...");
    await menu("字符串工具").click();
    await draft.fill('{"keep":true}');
    await menu("代码转换").click();
    await page.getByPlaceholder("粘贴 Java 代码").waitFor();
    await draft.waitFor({state:"hidden"});
    await menu("字符串工具").click();
    await draft.waitFor();
    assert.equal(await draft.inputValue(), '{"keep":true}');
    await menu("用户与权限").click();
    await button("我的密码").waitFor();
    // Both mounted tools must update only their connection list, including the hidden KeepAlive page.
    const {tsImport} = await import("tsx/esm/api");
    const {sealShareInner} = await tsImport("../../server/src/utils/dataShareEnvelope.ts", import.meta.url);
    const envelope = sealShareInner({
        exportedAt: new Date().toISOString(), categories:["redis","mysql"], jsonEdit:[], sqlProjects:[], cos:[],
        redis:[{id:"r",name:"red-import",host:"127.0.0.1",port:6379,db:0,username:"",password:"fixture",tls:false}],
        mysql:[{id:"m",name:"sql-import",host:"127.0.0.1",port:3306,user:"demo",password:"fixture"}]
    }, "share-012");
    const redisPanel = page.locator(".redis-connections");
    const mysqlPanel = page.locator('aside[aria-label="MySQL 连接列表"]');
    await menu("Redis 管理").click();
    await redisPanel.waitFor();
    await menu("数据库管理").click();
    await mysqlPanel.waitFor();
    await button("导入",page.locator(".app-sider-share")).click();
    await dialog.locator('input[type=file]').setInputFiles({
        name:"fixture.ntshare",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(envelope))
    });
    await dialog.locator('input[type=password]').fill("share-012");
    await button("下一步",dialog).click();
    await button("提交",dialog).waitFor();
    const requests = [];
    const recordList = request => {
        const path = new URL(request.url()).pathname;
        if (/\/(redis|databaseManager)\//.test(path)) requests.push(path.slice(path.search(/\/(redis|databaseManager)\//)));
    };
    page.on("request",recordList);
    await button("提交",dialog).click();
    await dialog.waitFor({state:"hidden"});
    await mysqlPanel.getByText("sql-import").waitFor();
    await redisPanel.getByText("red-import").waitFor({state:"attached"});
    await menu("Redis 管理").click();
    await redisPanel.getByText("red-import").waitFor();
    page.off("request",recordList);
    assert.deepEqual(requests.sort(), ["/databaseManager/connections","/redis/config/status"]);
    await menu("用户与权限").click();
    page.off("request", recordDocument);
    assert.deepEqual(documents, []);
    const key = await generateKey(page);
    await button("我的密码").click();
    await dialog.locator("#password").fill(password);
    await dialog.locator("#confirm").fill(password);
    await button("确认",dialog).click();
    await dialog.waitFor({state:"hidden"});
    await menu("服务端设置").click();
    await page.getByLabel("授权访问目录").waitFor();
    const mcpCard = page.locator(".ant-card").filter({has: page.getByLabel("授权访问目录")});
    const mcpSwitch = mcpCard.getByRole("switch",{name:"启用 MCP"});
    await mcpSwitch.waitFor();
    assert.equal(await mcpSwitch.isChecked(), true);
    await mcpSwitch.click();
    const mcpCopy = mcpCard.getByRole("button",{name:/复制地址/});
    await mcpCard.locator('button[aria-label="启用 MCP"][aria-checked="false"]').waitFor();
    assert.equal(await mcpCopy.isDisabled(), true);
    assert.equal(await mcpCard.getByRole("switch",{name:"允许局域网访问"}).isDisabled(), true);
    assert.equal(await mcpCard.getByLabel("授权访问目录").isEditable(), true);
    assert.equal(await mcpCard.getByRole("button",{name:/保存目录/}).isEnabled(), true);
    await mcpSwitch.click();
    await mcpCard.locator('button[aria-label="启用 MCP"][aria-checked="true"]').waitFor();
    assert.equal(await mcpCopy.isEnabled(), true);
    const webSwitch = page.getByRole("switch", {name:"启用 Web 端"});
    await webSwitch.waitFor();
    assert.equal(await webSwitch.isChecked(), false);
    await webSwitch.click();
    const webAddress = page.getByLabel("Web 地址").first();
    await webAddress.waitFor();
    const webOrigin = await webAddress.inputValue();
    assert.match(webOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(webOrigin, origin);
    const visitor = await browser.newPage();
    const webCard = page.locator(".ant-card").filter({has: webSwitch});
    await webCard.getByText("本机访问",{exact:true}).waitFor();
    await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {configurable:true, value:{
            writeText: async text => { window.copiedWebLink = text; }
        }});
    });
    await webCard.getByRole("button",{name:/复制地址/}).click();
    const link = await page.evaluate(() => window.copiedWebLink);
    assert.equal(link, webOrigin+"/?server="+encodeURIComponent(webOrigin));
    await visitor.goto(link);
    assert.equal(await visitor.locator("#server").inputValue(),webOrigin);
    await visitor.getByText("登录 Node Tools").waitFor();
    assert.equal(await visitor.getByRole("menuitem").count(), 0);
    assert.equal((await (await visitor.request.get(webOrigin+"/accounts/session")).json()).result, null);
    await visitor.close();
    await webSwitch.click();
    await webAddress.waitFor({state:"detached"});
    assert.equal(await webSwitch.isChecked(), false);

    await menu("MCP 设置").click();
    await button("使用示例").click();
    await dialog.getByText(/Streamable HTTP/).waitFor();
    const example = JSON.parse(await dialog.locator("pre").innerText());
    assert.equal(example.mcpServers["node-tools"].headers.Authorization, "Bearer <MCP 密钥>");
    await dialog.getByText("Codex",{exact:true}).click();
    assert.match(await dialog.locator("pre").innerText(), /bearer_token_env_var = "NODE_TOOLS_MCP_KEY"/);
    assert.equal(await page.getByLabel("授权访问目录").count(), 0);
    assert.equal(await page.getByRole("switch", {name:"启用 MCP"}).count(), 0);
    await page.keyboard.press("Escape");
    await dialog.waitFor({state:"hidden"});
    await menu("用户与权限").click();
    await button("创建下级").click();
    await dialog.locator("#username").fill("alice");
    await dialog.locator("#password").fill(password);
    await dialog.locator("#confirm").fill(password);
    await button("确认",dialog).click();
    await dialog.waitFor({state:"hidden"});
    const alice = page.getByRole("row").filter({hasText:"alice"});
    const reset = password+"2";
    await button("重置密码",alice).click();
    await dialog.locator("#password").fill(reset);
    await dialog.locator("#confirm").fill(reset);
    await button("确认",dialog).click();
    await dialog.waitFor({state:"hidden"});
    await button("授权",alice).click();
    await dialog.getByText("JSON 编辑器",{exact:true}).click();
    await button("确认",dialog).click();
    await dialog.waitFor({state:"hidden"});
    await alice.getByText(/1 项/).waitFor();
    await page.getByRole("button",{name:"当前用户 root"}).click();
    await page.getByText("切换账号",{exact:true}).click();
    await dialog.locator("#username").fill("alice");
    await dialog.locator("#password").fill(reset);
    await button("切换账号",dialog).click();
    await page.getByRole("button",{name:"当前用户 alice"}).waitFor();
    await page.getByRole("menuitem",{name:/JSON 编辑器/}).waitFor();
    assert.equal(await page.getByRole("menuitem",{name:/数据库管理/}).count(),0);
    assert.equal(await menu("服务端设置").count(), 0);
    await page.goto(origin+"/server-settings");
    await page.waitForURL("**/json-editor");
    await page.goto(origin+"/database-manager");
    await page.waitForURL("**/json-editor");
    await page.getByRole("button",{name:"当前用户 alice"}).click();
    await page.getByText("退出登录",{exact:true}).click();
    await button("退出登录",dialog).click();
    await page.getByText("登录 Node Tools").waitFor();
    await recoverRoot(page,key);
} catch(error) {
    console.error((await page.locator("body").innerText()).replace(/NTK-[A-Z0-9-]+/g, "[redacted]").slice(-600));
    throw error;
} finally { await browser.close(); }
