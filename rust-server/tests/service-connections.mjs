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
        if (location.origin === origin) Object.assign(window, {superToolboxDesktop: true, superToolboxSession: token});
    }, {origin, token});
    const button = (name, scope = page) => scope.getByRole("button", {name: new RegExp([...name].join("\\s*"))});
    const trigger = page.getByRole("button", {name: "服务连接", exact: true});
    const user = page.getByRole("button", {name: "当前用户 root"});
    const row = name => page.locator(".service-row[data-service-id]").filter({has: page.getByText(name, {exact: true})});
    const loginForm = page.locator("#username");
    const dialog = page.getByRole("dialog");
    async function openSwitch() {
        await user.click();
        await page.getByRole("menuitem", {name: "切换服务"}).click();
        await dialog.locator("#server").waitFor();
    }
    async function switchTo(url, password) {
        await openSwitch();
        const loaded = page.waitForEvent("domcontentloaded");
        if (!url) {
            await button("切换到本地服务").click();
        } else {
            await dialog.locator("#server").fill(url);
            if (password) {
                await dialog.locator("#username").fill("root");
                await dialog.locator("#password").fill(password);
                await button("登录并切换").click();
            } else {
                await button("使用已保存的登录").click();
            }
        }
        await loaded;
        await user.waitFor();
    }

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
        await page.locator("#url").fill(url);
        await button("测试连接").click();
        await page.getByText("连接成功 · " + url, {exact: true}).waitFor();
        await button("保存", dialog.filter({has: page.locator("#url")})).click();
        await row(name).waitFor();
    }
    async function fallback(name) {
        await trigger.click();
        await button("切换", row(name)).click();
        const loaded = page.waitForEvent("domcontentloaded");
        await button("确认切换").click();
        await loaded;
        await user.waitFor();
    }

    await page.goto(origin + "/accounts");
    await openSwitch(); // A passwordless local root can still select a remote.
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});
    await button("我的密码").click();
    await dialog.locator("#password").fill("local-123");
    await dialog.locator("#confirm").fill("local-123");
    await button("确认", dialog).click();
    await dialog.waitFor({state: "hidden"});
    await logout();
    await login("local-123");
    await openSwitch();
    await button("管理连接").click();
    await add("First", first);
    await add("Second", second);
    const secondId = await row("Second").getAttribute("data-service-id");
    await page.keyboard.press("Escape");
    await row("Second").waitFor({state: "hidden"});
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});
    let checkedPending = false;
    await page.route("**/accounts/login", async route => {
        assert.equal(route.request().headers()["x-node-tools-account"], undefined);
        assert.equal(route.request().headers()["x-super-toolbox-account"], undefined);
        await page.keyboard.press("Escape");
        assert.equal(await dialog.isVisible(), true);
        checkedPending = true;
        await route.continue();
    }, {times:1});
    await switchTo(first, "first-123");
    assert.equal(checkedPending, true);
    await switchTo(second, "second-123");
    await switchTo();
    await switchTo(first);
    await logout();
    await fallback("Second");
    await switchTo();
    await switchTo(first, "first-123");
    await switchTo(second);

    // Simulate a failed session request only for the selected remote.
    await page.route("**/accounts/session", route =>
        route.request().headers()["x-super-toolbox-service"] === secondId ? route.abort("connectionfailed") : route.continue());
    await page.reload();
    await page.getByText("无法启动 Super Toolbox").waitFor();
    await fallback("本地服务");
    await page.unroute("**/accounts/session");
    await switchTo(second);
    await openSwitch();
    await dialog.locator("#server").fill(first);
    await button("使用已保存的登录").waitFor();
    await dialog.locator("#password").fill("not-submitted");
    await button("管理连接").click();
    await button("删除", row("First")).click();
    await button("确认删除").click();
    await row("First").waitFor({state: "detached"});
    assert.equal(await button("删除", row("Second")).isDisabled(), true);
    await dialog.filter({has: page.locator(".service-list")}).locator(".ant-modal-close").click();
    await row("Second").waitFor({state:"hidden"});
    assert.equal(await dialog.locator("#server").inputValue(), "");
    assert.equal(await dialog.locator("#password").inputValue(), "");
} finally {
    await browser.close();
}
