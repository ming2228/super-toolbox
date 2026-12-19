import assert from "node:assert/strict";

// In desktop tests the Rust picker supplies an isolated fixture. On Web,
// use a real browser directory handle and actual bundled Web Workers.
export async function logUi(page, desktop) {
    if (!desktop) {
        await page.evaluate(async () => {
            const root = await navigator.storage.getDirectory();
            const file = await root.getFileHandle("sample.log", {create:true});
            const stream = await file.createWritable();
            await stream.write("普通行\r\n".repeat(499)+"needle first\n"+"ordinary\n".repeat(40000)+"NEEDLE last");
            await stream.close();
            window.showDirectoryPicker = async () => root;
            window.showOpenFilePicker = async () => [file];
        });
    }
    const methods = [];
    const record = req => {
        if (new URL(req.url()).pathname === "/desktopLogs") methods.push(req.postDataJSON().method);
    };
    page.on("request", record);
    await page.getByRole("menuitem",{name:"日志分析"}).click();
    await page.locator(".log-analyzer-header button").filter({hasText:"打开文件夹"}).click();
    const input = page.getByLabel("搜索日志",{exact:true});
    await input.fill("needle");
    await input.press("Enter");
    const entries = page.locator(".log-analyzer-item");
    await entries.filter({hasText:"NEEDLE last"}).waitFor();
    assert.equal(await entries.count(), 2);
    assert.match(await entries.first().innerText(), /第 500 行/);
    assert.match(await entries.last().innerText(), /第 40,501 行/);
    await input.press("Enter");
    await page.getByText("磁盘缓存 1/1 文件").waitFor();
    if (desktop) {
        for (const method of ["open","search","status","rows"]) assert.ok(methods.includes(method));
    } else {
        assert.deepEqual(methods, []);
    }
    page.off("request", record);
}
