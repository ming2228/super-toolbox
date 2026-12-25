// Run with Playwright on NODE_PATH and Chrome installed. No desktop session or server needed.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

const {chromium} = createRequire(import.meta.url)("playwright");
const {outputFiles} = await build({
    stdin: {
        resolveDir: fileURLToPath(new URL("../../client/src/components/capture/", import.meta.url)),
        loader: "jsx",
        contents: `
            import {createRoot} from "react-dom/client";
            import {App} from "antd";
            import CaptureRoot from "./CaptureRoot";
            createRoot(document.body).render(<App><CaptureRoot /></App>);
        `
    },
    jsx: "automatic", bundle: true, write: false, outdir: "memory", minify: true
});

function mockDesktop() {
    window.toolboxCapture = {ticket: "test", mac: false};
    window.calls = [];
    function frame(width, height) {
        // Narrow stripes make both mosaic tools visible in the pixel comparisons.
        const rgba = new Uint8Array(width * height * 4).fill(255);
        for (let i = 0; i < rgba.length; i += 16) rgba[i] = 0;
        return new Response(rgba, {
            headers: {"x-width": width, "x-height": height}
        });
    }
    window.fetch = async (url, {body, signal}) => {
        const action = url.split("/").at(-1);
        window.calls.push(action);
        switch (action) {
            case "preferences": return Response.json({smart: false, magnifier: false});
            case "first": return frame(innerWidth, innerHeight);
            case "liveFinish": return frame(720, 1600);
            case "liveView":
            case "liveBackground":
                return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
            case "copy":
            case "save": {
                const image = await createImageBitmap(body);
                const canvas = document.querySelector(".shot-crop > canvas, .shot-pin > canvas");
                const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d");
                ctx.drawImage(image, 0, 0);
                const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
                const expected = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
                window.output = [action, body.type, image.width, image.height, pixels.every((v, i) => v === expected[i])];
                return Response.json(true);
            }
            default: return Response.json(true);
        }
    };
}

async function checkEditor(page, mode) {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await page.evaluate(mockDesktop);
    await page.addStyleTag({content: outputFiles.find(file => file.path.endsWith(".css")).text});
    await page.addScriptTag({content: outputFiles.find(file => file.path.endsWith(".js")).text});
    const tool = title => page.getByTitle(title, {exact: true});
    const remove = page.getByRole("button", {name: "删除标注"});
    const canvas = page.locator(".shot-crop > canvas");
    const input = page.locator("textarea.shot-inline-text");
    const outline = page.locator(".shot-outline");
    const snapshot = () => canvas.evaluate(c => c.toDataURL());
    const {mouse, keyboard} = page;
    async function drag(x, y, dx, dy) {
        await mouse.move(x, y);
        await mouse.down();
        await mouse.move(x + dx, y + dy, {steps: 4});
        await mouse.up();
    }
    await page.locator(".shot-root").waitFor();
    if (mode === "long") await page.getByText("滚动截图", {exact: true}).click();
    await drag(280, 180, 720, 420);
    if (mode === "long") {
        await mouse.move(640, 390);
        await mouse.wheel(0, 120);
        await page.waitForFunction(() => window.calls.includes("liveInput"));
        await page.getByText("结束并编辑", {exact: true}).click();
        await canvas.waitFor();
        const {width} = await canvas.boundingBox();
        await mouse.move(640, 420);
        await mouse.wheel(0, -160);
        await page.waitForFunction(w => document.querySelector(".shot-crop").offsetWidth > w + 5, width);
    } else if (mode === "pin") {
        await tool("钉图").click();
        await page.locator(".shot-pin canvas").click({button: "right"});
        await page.getByRole("menuitem", {name: /编辑/}).click();
    }
    await canvas.waitFor();
    const area = await canvas.boundingBox();
    const x = Math.round(area.x + area.width * 0.25), y = Math.round(area.y + area.height * 0.4);
    const empty = await snapshot();
    for (const kind of ["方框", "圆圈", "箭头", "涂鸦", "马赛克画笔", "矩形马赛克"]) {
        await tool(kind).click();
        await drag(x, y, 80, 40);
        assert.ok(await snapshot() !== empty, kind);
        assert.ok(await remove.isEnabled(), kind);
        await remove.click();
        assert.ok(await remove.isDisabled() && await snapshot() === empty, kind);
    }

    await tool("文字").click();
    await mouse.click(x, y);
    await input.waitFor();
    const box = await input.boundingBox();
    assert.ok(Math.abs(box.x - x) < 12 && Math.abs(box.y - y) < 12);
    await keyboard.insertText("取消");
    assert.equal(await input.inputValue(), "取消");
    await keyboard.press("Escape");
    await input.waitFor({state: "detached"});
    assert.ok(await snapshot() === empty);

    if (mode === "long") {
        await mouse.click(x, y);
        await input.fill("字");
        await mouse.click(x - 40, y - 40);
        const size = page.locator('.shot-options input[type="range"]');
        await size.press("Home");
        const tiny = await outline.boundingBox();
        assert.ok(tiny.height < 10);
        await mouse.dblclick(tiny.x + tiny.width / 2, tiny.y + tiny.height / 2);
        assert.equal(await input.inputValue(), "字");
        await keyboard.press("Escape");
        await remove.click();
        for (let i = 10; i < 24; i++) await size.press("ArrowRight");
    }

    await tool("文字").click();
    await mouse.click(x, y);
    await input.waitFor();
    await keyboard.insertText("Hello");
    await tool("加粗").click();
    await keyboard.press("Enter");
    await keyboard.insertText("World");
    assert.equal(await input.inputValue(), "Hello\nWorld");
    await mouse.click(x - 40, y - 40);
    await input.waitFor({state: "detached"});
    const written = await snapshot();
    assert.ok(written !== empty);
    assert.ok(await remove.isEnabled());
    await mouse.click(x + 16, y + 10);
    await outline.waitFor();
    const before = await outline.boundingBox();
    await drag(x + 16, y + 10, 38, 24);
    const after = await outline.boundingBox();
    assert.ok(Math.abs(after.x - before.x - 38) < 2 && Math.abs(after.y - before.y - 24) < 2);
    assert.ok(await snapshot() !== written);
    assert.equal(await page.locator(".shot-text-handle").count(), 4);
    for (const corner of ["se", "nw", "sw", "ne"]) {
        const handle = await page.locator(`.shot-text-handle[data-corner="${corner}"]`).boundingBox();
        const prev = await outline.boundingBox();
        await drag(handle.x + handle.width / 2, handle.y + handle.height / 2,
            corner.includes("e") ? 12 : -12, corner.includes("s") ? 12 : -12);
        const next = await outline.boundingBox();
        assert.ok(next.width > prev.width && next.height > prev.height, corner);
    }
    const resized = await snapshot();
    const rect = await outline.boundingBox();
    const edit = () => mouse.dblclick(rect.x + rect.width / 2, rect.y + rect.height / 4);
    await edit();
    await input.fill("取消改字");
    await keyboard.press("Escape");
    assert.ok(await snapshot() === resized);
    await edit();
    assert.equal(await input.inputValue(), "Hello\nWorld");
    await input.fill("修改");
    await mouse.click(x - 40, y - 40);
    await input.waitFor({state: "detached"});
    const changed = await snapshot();
    assert.ok(changed !== resized && changed !== empty);
    await tool("撤销").click();
    assert.ok(await snapshot() === resized);
    await tool("重做").click();
    assert.ok(await snapshot() === changed);
    assert.equal(await page.evaluate(() => window.calls.some(c => ["close", "copy", "save"].includes(c))), false);
    if (mode === "pin") {
        await tool("完成 (Enter)").click();
        const pinned = page.locator(".shot-pin canvas");
        assert.ok(await pinned.evaluate(c => c.toDataURL()) === changed);
        await pinned.click({button: "right"});
        await page.getByRole("menuitem", {name: /复制/}).click();
    } else if (mode === "long") {
        // Repeat the same edit, this time saving directly with the draft still focused.
        await tool("撤销").click();
        await edit();
        await input.fill("修改");
        await tool("另存为").click();
        assert.ok(await snapshot() === changed);
    }
    else await keyboard.press("Enter");
    await page.waitForFunction(() => window.output);
    const output = await page.evaluate(() => window.output);
    assert.deepEqual(output, [mode === "long" ? "save" : "copy", "image/png", 720, mode === "long" ? 1600 : 420, true]);
    assert.deepEqual(errors, []);
    console.log(mode, "passed", output);
}

const browser = await chromium.launch({channel: "chrome", headless: true});
try {
    for (const mode of ["shot", "long", "pin"]) {
        const page = await browser.newPage({viewport: {width: 1280, height: 900}});
        await checkEditor(page, mode);
        await page.close();
    }
} finally {
    await browser.close();
}
