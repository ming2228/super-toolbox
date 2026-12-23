// Run through the ignored Rust service_connections_ui test with Playwright on NODE_PATH.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
const {chromium} = createRequire(import.meta.url)("playwright");
const {TEST_ORIGIN: origin, TEST_DESKTOP_TOKEN: token, TEST_FIRST: first, TEST_SECOND: second} = process.env;
for (const url of [origin, first, second]) assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);

const browser = await chromium.launch({channel: "chrome", headless: true});
try {
    const page = await browser.newPage();
    page.on("pageerror", error => console.error(error.message));
    await page.addInitScript(({origin, token}) => {
        if (location.origin === origin) Object.assign(window, {nodeToolsDesktop: true, nodeToolsSession: token});
    }, {origin, token});
    const button = (name, scope = page) => scope.getByRole("button", {name: new RegExp([...name].join("\\s*"))});
    const trigger = page.getByRole("button", {name: "服务连接", exact: true});
    const user = page.getByRole("button", {name: "当前用户 root"});
    const row = name => page.locator(".service-row[data-service-id]").filter({has: page.getByText(name, {exact: true})});
    const loginForm = page.locator("#username");
    const active = name => trigger.and(page.getByTitle("服务连接 · " + name, {exact: true})).waitFor();

    async function login(password) {
        await loginForm.fill("root");
        await page.locator("#password").fill(password);
        await page.locator("button[type=submit]").click();
        await user.waitFor();
    }
    async function logout() {
        await user.click();
        await page.getByRole("menuitem", {name: "退出登录"}).click();
        await button("退出登录").click();
        await loginForm.waitFor();
    }
    async function add(name, url) {
        await button("添加服务").click();
        await page.getByLabel("服务名称").fill(name);
        await page.getByLabel("服务地址").fill(url);
        await button("测试连接").click();
        await page.getByText("连接成功 · " + url, {exact: true}).waitFor();
        await button("保存").click();
        await row(name).waitFor();
    }
    async function select(name, signedIn = true) {
        await trigger.click();
        await button("切换", row(name)).click();
        await button("确认切换").click();
        await active(name);
        await (signedIn ? user : loginForm).waitFor();
    }

    await page.goto(origin + "/accounts");
    await button("我的密码").click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#password").fill("local-123");
    await dialog.locator("#confirm").fill("local-123");
    await button("确认", dialog).click();
    await dialog.waitFor({state: "hidden"});
    await logout();
    await login("local-123");
    await trigger.click();
    await add("First", first);
    await add("Second", second);
    const secondId = await row("Second").getAttribute("data-service-id");
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});

    await select("First", false);
    await login("first-123");
    await select("Second", false);
    await login("second-123");
    await select("本地服务");
    await select("First");
    await logout();
    await select("Second");
    await select("本地服务");
    await select("First", false);
    await select("Second");

    // Simulate a failed session request only for the selected remote.
    await page.route("**/accounts/session", route =>
        route.request().headers()["x-node-tools-service"] === secondId ? route.abort("connectionfailed") : route.continue());
    await page.reload();
    await page.getByText("无法启动 Super Toolbox").waitFor();
    await select("本地服务");
    await page.unroute("**/accounts/session");
    await select("Second");
    await trigger.click();
    await button("删除", row("First")).click();
    await button("确认删除").click();
    await row("First").waitFor({state: "detached"});
    assert.equal(await button("删除", row("Second")).isDisabled(), true);
} finally {
    await browser.close();
}
