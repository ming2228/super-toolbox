import {checkSidebar} from "./sidebar-ui.mjs";
import {logUi} from "./log-ui.mjs";
import {generateKey, recoverRoot} from "./recovery-ui.mjs";
// Runs against an isolated Rust test workspace, without a desktop token.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
const {chromium} = createRequire(import.meta.url)("playwright");
const {TEST_ORIGIN: origin} = process.env;
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch({channel:"chrome", headless:true});
async function checkRootGrants(page, local) {
    await page.getByRole("button",{name:"功能授权"}).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox",{name:"项目运行",exact:true}).waitFor();
    await dialog.getByRole("checkbox",{name:"MCP 设置",exact:true}).waitFor();
    assert.equal(await dialog.getByRole("checkbox").count(),4);
    await page.keyboard.press("Escape");
    await dialog.waitFor({state:"hidden"});
    assert.equal(await page.getByRole("tab",{name:"项目操作记录"}).count(),local ? 1 : 0);
}
try {
    const root = await browser.newPage();
    const second = await browser.newPage();
    const password = "test-password";
    const signedIn = page => page.getByRole("button", {name:"当前用户 root"}).waitFor();
    if (process.env.TEST_REMOTE) {
        // Serve the real bundle on an insecure origin without binding any LAN interface.
        const lanPage = await browser.newPage({serviceWorkers:"block"});
        const lan = "http://192.0.2.1:51965";
        await lanPage.route("**/*", async route => {
            const req = route.request();
            if (new URL(req.url()).origin !== lan) return route.abort();
            const response = await route.fetch({
                url: origin + req.url().slice(lan.length), maxRedirects: 0,
                headers: {...req.headers(), host:new URL(origin).host, origin, referer:origin+"/"}
            });
            await route.fulfill({response});
        });
        await lanPage.goto(lan+"?server="+encodeURIComponent(lan));
        assert.equal(await lanPage.evaluate(()=>window.isSecureContext),false);
        await lanPage.locator("#username").fill("root");
        await lanPage.locator("#password").fill(password);
        await lanPage.locator("button[type=submit]").click();
        await signedIn(lanPage);
        await lanPage.getByRole("menuitem",{name:/\bGit$/}).waitFor();
        await checkSidebar(lanPage, {local: false});
        await checkRootGrants(lanPage,false);
        const menu = name => lanPage.getByRole("menuitem",{name}).click();
        await menu("JSON 编辑器");
        await lanPage.locator(".json-editor-page").getByRole("button",{name:/新\s*建/}).click();
        await lanPage.getByText("untitled-1.json",{exact:true}).first().waitFor();
        await menu("代码转换");
        const source = lanPage.getByPlaceholder("粘贴 Java 代码");
        await source.fill("class First { int a; }");
        await lanPage.locator('input[type=file][accept*=".java"]').setInputFiles(
            ["Second","Third"].map(n=>({name:n+".java",mimeType:"text/plain",buffer:Buffer.from("class "+n+" { int x; }")}))
        );
        await lanPage.waitForFunction(()=>[...document.querySelectorAll("textarea")].some(e=>e.value.includes("class Third")));
        assert.equal((await source.inputValue()).match(/class /g).length,3);
        const [conversion] = await Promise.all([
            lanPage.waitForRequest(r=>r.url().endsWith("/codeConvert/javaToDts")),
            lanPage.locator(".code-convert-workspace button.ant-btn-primary").click()
        ]);
        assert.equal(conversion.postDataJSON().sources.length,3);
        await lanPage.waitForFunction(()=>["First","Second","Third"].every(n=>
            document.querySelector('textarea[placeholder="转换结果将显示在这里"]').value.includes(n)));
        // The settings view may still be fetching Git credential metadata.
        await lanPage.unrouteAll({behavior:"wait"});
        await lanPage.close();
        const remote = await browser.newPage();
        const api = process.env.TEST_REMOTE;
        const leaks = [];
        remote.on("request", req => {
            if (req.headers()["x-node-tools-account"] && new URL(req.url()).origin !== api) leaks.push("wrong origin");
        });
        await remote.goto(origin+"?server="+encodeURIComponent(api));
        assert.equal(await remote.locator("#server").inputValue(), api);
        await remote.locator("#username").fill("root");
        await remote.locator("#password").fill("remote-password");
        await remote.locator("button[type=submit]").click();
        await signedIn(remote);
        await remote.reload();
        await signedIn(remote);
        await remote.goto(origin+"/accounts");
        await signedIn(remote);
        assert.deepEqual(leaks, []);
        const switchTo = async (url, loginPassword) => {
            await remote.getByRole("button", {name:"当前用户 root"}).click();
            await remote.getByRole("menuitem", {name:"切换服务"}).click();
            const form = remote.getByRole("dialog");
            await form.locator("#server").fill(url);
            if (loginPassword) {
                await form.locator("#username").fill("root");
                await form.locator("#password").fill(loginPassword);
            }
            await Promise.all([
                remote.waitForEvent("domcontentloaded"),
                form.getByRole("button", {name:loginPassword ? "登录并切换" : "使用已保存的登录"}).click(),
            ]);
            await signedIn(remote);
            assert.equal(await remote.evaluate(() => sessionStorage.getItem("super-toolbox:web-server")), url);
        };
        await switchTo(origin, password);
        await switchTo(api);
        await remote.close();
    }
    await root.goto(origin+"?server=bad");
    assert.equal(await root.locator("#server").inputValue(), "");
    await root.locator("#server").fill(origin);
    await root.locator("#username").fill("root");
    await root.locator("#password").fill(password);
    await root.locator("button[type=submit]").click();
    await signedIn(root);
    await root.reload();
    await signedIn(root);
    await checkSidebar(root);
    await checkRootGrants(root,true);
    await logUi(root,false);
    await root.goto(origin+"/server-settings");
    await root.getByLabel("授权访问目录").waitFor();
    await root.getByText(process.env.TEST_API_ONLY ? /Web 端已关闭/ : /Web 端已开启/).waitFor();
    assert.equal(await root.getByRole("switch",{name:"启用 Web 端"}).count(),0);
    await second.goto(origin+"?server="+encodeURIComponent("http://127.0.0.1:1"));
    assert.equal(await second.locator("#server").inputValue(), "http://127.0.0.1:1");
    await second.locator("#server").fill(origin);
    await second.locator("#username").fill("root");
    await second.locator("#password").fill(password);
    await second.locator("button[type=submit]").click();
    await signedIn(second);
    await second.getByRole("button",{name:"当前用户 root"}).click();
    await second.getByRole("menuitem",{name:"退出登录"}).click();
    await second.getByRole("button",{name:"退出登录"}).click();
    await second.locator("#username").waitFor();
    await root.reload();
    await signedIn(root);
    await root.goto(origin+"/accounts");
    const key = await generateKey(root,password);
    await root.getByRole("button", {name:"下载记录"}).click();
    const drawer = root.getByRole("dialog");
    await drawer.getByText("super-toolbox-recovery.txt", {exact:true}).waitFor();
    assert.equal(await drawer.getByText("打开文件").count(), 0);
    await drawer.getByText("清空记录", {exact:true}).click();
    await root.locator(".ant-popconfirm").getByRole("button", {name:/清\s*空/}).click();
    await drawer.getByText("暂无下载记录").waitFor();
    await second.locator("#server").fill(origin);
    await recoverRoot(second,key);
    await root.reload();
    await root.locator("#username").waitFor();
} finally {
    await browser.close();
}
