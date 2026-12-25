// Run from the repository root with a built standalone server, web client, Playwright and Chrome.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {cp, mkdtemp, rm} from "node:fs/promises";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startStandalone} from "./standalone.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const dir = await mkdtemp(join(tmpdir(), "environment-notifications-"));
const password = randomUUID();
let app, browser;
try {
    app = await startStandalone(dir, {password});
    const {base} = app;
    await cp("app-client/dist", join(dir, "web"), {recursive:true});
    browser = await chromium.launch({channel:"chrome", headless:true});
    const page = await browser.newPage({viewport:{width:1440, height:900}});
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));

    const state = {jdkDir:"/jdk", mavenDir:"/maven", os:"macOS", arch:"arm64", tools:[], roots:[], job:null};
    const sources = ["primary", "backup"].map(source => ({
        source, label:source, host:source+".example.test", versions:["21.0.1"]
    }));
    const failures = {scan:"模拟扫描失败", download:"模拟下载失败"};
    const downloads = [];
    await page.route("**/projectRunner/environment", async route => {
        const {action, source} = route.request().postDataJSON();
        if (action === "versions") return route.fulfill({json:sources});
        if (action === "scan" || action === "download") {
            if (action === "download") downloads.push(source);
            state.job = {
                id:randomUUID(), kind:action, source, status:"running", phase:"任务处理中",
                done:0, total:null, message:"", canCancel:false
            };
        } else if (action === "list") {
            const job = state.job;
            if (job?.status === "running") {
                job.status = "error";
                job.message = failures[job.kind];
            } else if (job?.kind === "scan") {
                // Confirm the drawer has rendered the refresh response with the same failed job.
                state.jdkDir = "/refreshed/jdk";
            }
        } else {
            errors.push("Unexpected environment action: "+action);
            return route.abort();
        }
        await route.fulfill({json:state});
    });

    await page.goto(base+"?server="+encodeURIComponent(base));
    await page.locator("#server").fill(base);
    await page.locator("#username").fill("root");
    await page.locator("#password").fill(password);
    await page.locator("button[type=submit]").click();
    await page.getByRole("menuitem", {name:"项目运行"}).click();
    await page.getByRole("button", {name:"构建工具管理"}).click();
    const drawer = page.getByRole("dialog", {name:"构建工具管理"});
    const notices = page.locator(".ant-notification-topRight .ant-notification-notice-error");
    const scan = notices.filter({hasText:failures.scan});
    await drawer.getByRole("button", {name:"快速扫描"}).click();
    await scan.waitFor();
    assert.equal(await drawer.locator(".ant-alert-error").count(), 0);
    await scan.locator(".ant-notification-notice-close").click();
    await scan.waitFor({state:"detached"});
    await drawer.getByRole("button", {name:/刷\s*新/}).click();
    await drawer.getByText("/refreshed/jdk", {exact:true}).waitFor();

    const modal = page.getByRole("dialog", {name:"在线下载 JDK"});
    await drawer.getByRole("button", {name:"在线下载"}).click();
    await modal.getByText(/primary\.example\.test/).waitFor();
    assert.equal(await scan.count(), 0);
    await modal.getByRole("button", {name:"开始下载"}).click();
    const download = notices.filter({hasText:failures.download});
    await download.getByRole("button", {name:"重新选择下载源"}).click();
    assert.equal(await drawer.locator(".ant-alert-error").count(), 0);
    await modal.getByRole("combobox", {name:"下载源"}).click();
    await page.locator(".ant-select-item-option-content").filter({hasText:/^backup$/}).click();
    await modal.getByText(/backup\.example\.test/).waitFor();
    await modal.getByRole("button", {name:"开始下载"}).click();
    await modal.waitFor({state:"hidden"});
    assert.deepEqual(downloads, ["primary", "backup"]);
    assert.deepEqual(errors, []);
    console.log("PASS environment scan notification, refresh deduplication and download source retry");
} finally {
    await browser?.close();
    if (app && app.service.exitCode === null) {
        const done = once(app.service, "close");
        app.service.kill();
        await done;
    }
    await rm(dir, {recursive:true, force:true});
}
