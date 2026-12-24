import assert from "node:assert/strict";

export async function checkSidebar(page, {desktop = false, local = true} = {}) {
    const button = name => page.getByRole("button", {name, exact: true});
    const footer = page.locator(".app-sider-footer");
    const icons = footer.getByRole("button");
    const labels = ["服务端设置", "当前用户 root", ...(desktop || local ? ["下载记录"] : []), "导出", "导入"];
    await button("当前用户 root").waitFor();
    assert.deepEqual(await icons.evaluateAll(nodes => nodes.map(node => node.ariaLabel)), labels);
    assert.equal(await page.locator(".app-sider-menu").getByText(/服务端设置|用户与权限|服务连接/).count(), 0);
    async function checkPositions(collapsed) {
        await page.waitForFunction(collapsed => {
            const sider = document.querySelector(".app-sider");
            return sider.offsetWidth === (collapsed ? 64 : 208);
        }, collapsed);
        const positions = await icons.evaluateAll(nodes => nodes.map(node => {
            const {x, y, right, bottom} = node.getBoundingClientRect();
            return {x, y, right, bottom, text: node.innerText};
        }));
        for (const [index, item] of positions.entries()) {
            assert.equal(item.text, "");
            assert.ok(item.x >= 0 && item.right <= (collapsed ? 64 : 208));
            if (!index) continue;
            const prev = positions[index - 1];
            assert.ok(collapsed ? item.x === prev.x && item.y >= prev.bottom : item.y === prev.y && item.x >= prev.right);
        }
    }
    await checkPositions(false);
    await button("折叠侧栏").click();
    await checkPositions(true);
    await button("当前用户 root").click();
    await page.getByRole("menuitem", {name: "切换服务"}).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#server").waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});
    await button("展开侧栏").click();
    await checkPositions(false);
    if (desktop || local) {
        await button("下载记录").click();
        await page.getByText(desktop ? /下载目录　/ : /浏览器下载列表中确认/).first().waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({state: "hidden"});
    }
    await button("服务端设置").click();
    await page.locator('.app-sider-footer button[aria-label="服务端设置"][aria-current="page"]').waitFor();
    await button("当前用户 root").click();
    await page.getByRole("menuitem", {name: "用户与权限"}).click();
    await page.locator('.app-sider-footer button[aria-label="当前用户 root"][aria-current="page"]').waitFor();
    assert.equal(await button("服务端设置").getAttribute("aria-current"), null);
}
