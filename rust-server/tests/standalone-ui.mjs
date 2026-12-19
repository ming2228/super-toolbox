import {logUi} from "./log-ui.mjs";
import {generateKey, recoverRoot} from "./recovery-ui.mjs";
// Runs against an isolated Rust test workspace, without a desktop token.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
const {chromium} = createRequire(import.meta.url)("playwright");
const {TEST_ORIGIN: origin} = process.env;
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch({channel:"chrome", headless:true});
try {
    const root = await browser.newPage();
    const second = await browser.newPage();
    const password = "test-password";
    const signedIn = page => page.getByRole("button", {name:"当前用户 root"}).waitFor();
    if (process.env.TEST_REMOTE) {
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
    await second.locator("#server").fill(origin);
    await recoverRoot(second,key);
    await root.reload();
    await root.locator("#username").waitFor();
} finally {
    await browser.close();
}
