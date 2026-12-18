// Run from the ignored Rust accounts_ui test with Playwright available on NODE_PATH.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
const {chromium} = createRequire(import.meta.url)("playwright");
const {TEST_ORIGIN: origin, TEST_DESKTOP_TOKEN: token} = process.env;
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch({channel: "chrome", headless: true});
const page = await browser.newPage({viewport: {width: 1260,height: 840}});
page.setDefaultTimeout(10000);
page.on("pageerror", error => console.error(error.message));
await page.addInitScript(({origin,token})=>{
    if(location.origin===origin) Object.assign(window,{nodeToolsDesktop:true,nodeToolsSession:token});
},{origin,token});
const button = (name, scope=page) => scope.getByRole("button",{name: new RegExp(name.split("").join("\\s*"))});
const dialog = page.getByRole("dialog");
const password = "test-value-123";
try {
    await page.goto(origin+"/accounts");
    await button("我的密码").click();
    await dialog.locator("#password").fill(password);
    await dialog.locator("#confirm").fill(password);
    await button("确认",dialog).click();
    await dialog.waitFor({state:"hidden"});
    await button("创建下级").click();
    await dialog.locator("#username").fill("alice");
    await dialog.locator("#password").fill(password);
    await dialog.locator("#confirm").fill(password);
    await button("确认",dialog).click();
    await dialog.waitFor({state:"hidden"});
    const alice = page.getByRole("row").filter({hasText:"alice"});
    await button("授权",alice).click();
    await dialog.getByText("JSON 编辑器",{exact:true}).click();
    await button("确认",dialog).click();
    await dialog.waitFor({state:"hidden"});
    await alice.getByText(/1 项/).waitFor();
    await page.getByRole("button",{name:"当前用户 root"}).click();
    await page.getByText("切换账号",{exact:true}).click();
    await dialog.locator("#username").fill("alice");
    await dialog.locator("#password").fill(password);
    await button("切换账号",dialog).click();
    await page.getByRole("button",{name:"当前用户 alice"}).waitFor();
    await page.getByRole("menuitem",{name:/JSON 编辑器/}).waitFor();
    assert.equal(await page.getByRole("menuitem",{name:/数据库管理/}).count(),0);
    await page.goto(origin+"/database-manager");
    await page.waitForURL("**/json-editor");
    await page.getByRole("button",{name:"当前用户 alice"}).click();
    await page.getByText("退出登录",{exact:true}).click();
    await button("退出登录",dialog).click();
    await page.getByText("登录 Node Tools").waitFor();
} catch(error) {
    console.error((await page.locator("body").innerText()).slice(-600));
    throw error;
} finally { await browser.close(); }
