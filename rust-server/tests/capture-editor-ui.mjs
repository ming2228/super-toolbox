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
            import "../../App.css";
            import CaptureRoot from "./CaptureRoot";
            createRoot(document.body).render(<App><CaptureRoot /></App>);
        `
    },
    jsx: "automatic", bundle: true, write: false, outdir: "memory", minify: true
});

function mockDesktop(mac) {
    window.toolboxCapture = {ticket: "test", mac};
    window.calls = [];
    window.pinEdits = [];
    window.textCopies = [];
    window.ocrResponses = [];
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
            case "editPin":
                window.pinEdits.push(JSON.parse(body).editing);
                return Response.json(true);
            case "copyText":
                window.textCopies.push(JSON.parse(body));
                return Response.json(true);
            case "ocr":
            case "copy":
            case "save": {
                const image = await createImageBitmap(body);
                const canvas = document.querySelector(".shot-crop > canvas, .shot-pin > canvas");
                const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d");
                ctx.drawImage(image, 0, 0);
                const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
                const expected = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
                const output = [action, body.type, image.width, image.height, pixels.every((v, i) => v === expected[i])];
                if (action === "ocr") {
                    window.ocrImage = output;
                    switch (window.ocrResponses.shift()) {
                        case "pending":
                            window.ocrSignal = signal;
                            return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
                        case "error": return new Response("识别服务暂不可用", {status: 500});
                        case "empty": return Response.json({lines: []});
                    }
                    return Response.json({lines: ["截图", "文字", "Hello", "World"].map((text, i) => ({
                        text, x: 20, y: 20 + i * 32, width: 90, height: 24, confidence: 0.98
                    }))});
                }
                window.output = output;
                return Response.json(true);
            }
            default: return Response.json(true);
        }
    };
}

const ocrCalls = page => page.evaluate(() => window.calls.filter(action => action === "ocr").length);

async function openPinOcr(page) {
    await page.locator(".shot-pin canvas").click({button: "right"});
    await page.getByRole("menuitem", {name: /提取文字/}).click();
}

async function checkOcr(page, mode, mac, fromMenu = false) {
    const dialog = page.getByRole("dialog");
    const result = dialog.getByRole("textbox", {name: "识别结果"});
    const open = page.getByTitle("提取文字", {exact: true});
    const before = await ocrCalls(page);
    const copies = await page.evaluate(() => window.textCopies.length);
    if (fromMenu) await openPinOcr(page);
    else if (mode === "shot") {
        await page.evaluate(() => window.ocrResponses.push("pending", "error", "empty"));
        await open.click();
        await page.waitForFunction(() => window.ocrSignal);
        await dialog.getByRole("button", {name: "取消"}).click();
        await page.waitForFunction(() => window.ocrSignal.aborted);
        await dialog.waitFor({state: "detached"});

        await open.click();
        await dialog.getByText(/识别服务暂不可用/).waitFor();
        const retry = dialog.getByRole("button", {name: "重试"});
        await retry.click();
        await dialog.getByText(/未识别到文字/).waitFor();
        await retry.click();
    } else await open.click();
    await result.waitFor();
    assert.deepEqual(await dialog.locator("footer button").allTextContents(),
        ["返回截图", "关闭截图", "合并换行", "复制全部"]);
    assert.ok(await dialog.evaluate(el => {
        const box = el.getBoundingClientRect();
        return Math.abs(box.x*2 + box.width - innerWidth) < 2 && Math.abs(box.y*2 + box.height - innerHeight) < 2;
    }), "OCR dialog should open at the centre of the screen");
    assert.deepEqual(await page.evaluate(() => window.ocrImage),
        ["ocr", "image/png", 720, mode === "long" ? 1600 : 420, true]);
    const text = "截图\n文字\nHello\nWorld";
    assert.equal(await result.inputValue(), text);
    const calls = before + (fromMenu ? 0 : mode === "shot" ? 4 : 1);
    assert.equal(await ocrCalls(page), calls, "a saved pin should reuse the editor's recognition");
    if (mode === "long") {
        await result.hover({position: {x: 24, y: 24}});
        await dialog.locator(".shot-ocr-preview i").waitFor();
        await page.mouse.wheel(0, -120);
    }
    await result.focus();
    await page.keyboard.press(mac ? "Meta+c" : "Control+c");
    // Enter activates the focused control without copying the image or committing the pin.
    await dialog.getByRole("button", {name: "合并换行"}).press("Enter");
    assert.equal(await result.inputValue(), "截图文字Hello World");
    await dialog.getByRole("button", {name: "恢复换行"}).click();
    assert.equal(await result.inputValue(), text);
    const copied = fromMenu ? "已校对的钉图文字" : text;
    if (fromMenu) await result.fill(copied);
    await dialog.getByRole("button", {name: "复制全部"}).click();
    await page.waitForFunction(n => window.textCopies.length > n, copies);
    assert.deepEqual(await page.evaluate(n => window.textCopies.slice(n), copies), [{text: copied}]);
    await result.fill("手动校对\n第二行");
    await dialog.getByRole("button", {name: "合并换行"}).click();
    await dialog.getByRole("button", {name: "返回截图"}).click();
    await dialog.waitFor({state: "detached"});
    if (fromMenu) await openPinOcr(page);
    else await open.click();
    await result.waitFor();
    assert.equal(await result.inputValue(), text, "reopen with the unedited, unmerged OCR lines");
    assert.ok(await dialog.getByRole("button", {name: "合并换行"}).isEnabled());
    assert.equal(await ocrCalls(page), calls, "returning to the same image must not repeat OCR");
    if (mode === "long") await dialog.getByRole("button", {name: "关闭文字识别"}).click();
    else await page.keyboard.press("Escape");
    await dialog.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => window.calls.some(c => ["hideCopy", "close", "copy", "save"].includes(c))), false);
    if (mode === "pin") {
        assert.deepEqual(await page.evaluate(() => window.pinEdits), fromMenu ? [true, false, true, false, true, false] : [true]);
    }
}

async function checkEditor(page, mode, mac, discard = false) {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await page.evaluate(mockDesktop, mac);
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
        if (discard && !mac) {
            // Pin a previously recognized crop, then reopen it in the pin editor.
            await tool("提取文字").click();
            await page.getByRole("textbox", {name: "识别结果"}).waitFor();
            await page.getByRole("button", {name: "返回截图"}).click();
        }
        await tool("钉图").click();
        if (mac) {
            await page.locator(".shot-pin canvas").click({modifiers: ["Control"]});
            assert.equal(await page.evaluate(() => window.calls.includes("drag")), false);
        }
        await page.locator(".shot-pin canvas").click({button: "right"});
        await page.getByRole("menuitem", {name: discard && mac ? /提取文字/ : /编辑/}).click();
    }
    await canvas.waitFor();
    if (discard) {
        const dialog = page.getByRole("dialog");
        const result = dialog.getByRole("textbox", {name: "识别结果"});
        if (mode !== "pin" || !mac) await tool("提取文字").click();
        await result.waitFor();
        assert.equal(await ocrCalls(page), 1);
        if (mode === "shot") {
            await dialog.getByRole("button", {name: "返回截图"}).click();
            const previous = await canvas.boundingBox();
            await keyboard.press("ArrowRight");
            assert.deepEqual(await canvas.boundingBox(), {...previous, x: previous.x + 1});
            await page.evaluate(() => window.ocrResponses.push("pending"));
            await tool("提取文字").click();
            await page.waitForFunction(() => window.ocrSignal);
            assert.equal(await ocrCalls(page), 2, "moving a crop must invalidate OCR even at the same size");
        } else if (mode === "pin" && mac) {
            await dialog.getByRole("button", {name: "返回截图"}).click();
            await openPinOcr(page);
            await result.waitFor();
            assert.equal(await ocrCalls(page), 1, "OCR started from the pin menu must survive closing its editor");
        }
        const start = await page.evaluate(() => window.calls.length);
        await dialog.getByRole("button", {name: "关闭截图", exact: true}).click();
        await dialog.waitFor({state: "detached"});
        await page.waitForFunction(() => window.calls.includes("close"));
        assert.deepEqual(await page.evaluate(i => window.calls.slice(i), start), ["close"]);
        if (mode === "shot") assert.ok(await page.evaluate(() => window.ocrSignal.aborted));
        assert.deepEqual(errors, []);
        console.log(mode, {mac}, "discard passed");
        return;
    }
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
    await checkOcr(page, mode, mac);
    assert.ok(await snapshot() === changed);
    assert.deepEqual(await canvas.boundingBox(), area);
    if (mode === "pin") {
        await tool("完成 (Enter)").click();
        const pinned = page.locator(".shot-pin canvas");
        assert.ok(await pinned.evaluate(c => c.toDataURL()) === changed);
        await checkOcr(page, mode, mac, true);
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
    else {
        const before = await ocrCalls(page);
        await tool("矩形马赛克").click();
        await drag(x + 100, y, 80, 40);
        assert.ok(await snapshot() !== changed);
        await tool("提取文字").click();
        await page.getByRole("textbox", {name: "识别结果"}).waitFor();
        assert.equal(await ocrCalls(page), before + 1, "masking an image must invalidate the old text");
        assert.deepEqual(await page.evaluate(() => window.ocrImage), ["ocr", "image/png", 720, 420, true]);
        await page.getByRole("button", {name: "返回截图"}).click();
        await keyboard.press("Enter");
    }
    await page.waitForFunction(() => window.output);
    const output = await page.evaluate(() => window.output);
    assert.deepEqual(output, [mode === "long" ? "save" : "copy", "image/png", 720, mode === "long" ? 1600 : 420, true]);
    assert.deepEqual(errors, []);
    console.log(mode, {mac}, "passed", output);
}

const browser = await chromium.launch({channel: "chrome", headless: true});
try {
    for (const mac of [false, true]) {
        for (const mode of ["shot", "long", "pin"]) {
            for (const discard of [false, true]) {
                const page = await browser.newPage({viewport: {width: 1280, height: 900}});
                await checkEditor(page, mode, mac, discard);
                await page.close();
            }
        }
    }
} finally {
    await browser.close();
}
