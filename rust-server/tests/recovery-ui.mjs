import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";

export async function generateKey(page, password) {
    const dialog = page.getByRole("dialog");
    await page.getByRole("button", {name:"我的恢复密钥"}).click();
    if (password) await dialog.locator("#currentPassword").fill(password);
    await dialog.getByRole("button",{name:"生成恢复密钥",exact:true}).click();
    const key = await dialog.locator("code").innerText();
    assert.ok(/^NTK(-[A-Z2-9]{4}){8}$/.test(key));
    const download = password ? page.waitForEvent("download") :
        page.waitForResponse(res => new URL(res.url()).pathname === "/appDownloads/save");
    await dialog.getByRole("button",{name:"下载 TXT"}).click();
    const result = await download;
    if (password) {
        assert.ok(await readFile(await result.path(), "utf8") === key);
    } else {
        assert.equal((await result.json()).success, true);
    }
    await dialog.getByRole("button",{name:"我已保存"}).click();
    await dialog.waitFor({state:"hidden"});
    assert.ok(!await page.evaluate(value =>
        [localStorage,sessionStorage].some(storage => JSON.stringify(storage).includes(value)),key));
    return key;
}

export async function recoverRoot(page,key) {
    await page.getByRole("button",{name:"忘记密码"}).click();
    await page.locator("#username").fill("root");
    await page.locator("#recoveryKey").fill(key);
    const password = "replacement-test-password";
    await page.locator("#newPassword").fill(password);
    await page.locator("#confirmPassword").fill(password);
    await page.getByRole("button",{name:"重置密码"}).click();
    await page.locator("#password").fill(password);
    await page.locator("#username").fill("root");
    await page.locator("button[type=submit]").click();
    await page.getByRole("button",{name:"当前用户 root"}).waitFor();
}
