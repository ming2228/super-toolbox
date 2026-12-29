import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

const script = readFileSync(new URL("../src-tauri/src/window-keys.js", import.meta.url), "utf8");

function keyboard(platform, desktop = true, frame = false) {
    let handler;
    const window = {
        superToolboxDesktop: desktop,
        addEventListener(name, callback, capture) {
            assert.equal(name, "keydown");
            assert.equal(capture, true);
            handler = callback;
        }
    };
    window.top = frame ? {} : window;
    let hidden;
    runInNewContext(script, {window, navigator: {platform}, location: {
        assign(path) {
            assert.equal(path, "/__desktop/hide-main");
            hidden = true;
        }
    }});
    return options => {
        hidden = false;
        let prevented = false;
        handler?.({...options, preventDefault() { prevented = true; }, stopImmediatePropagation() {}});
        return hidden ? "hide" : prevented ? "blocked" : "pass";
    };
}

test("desktop close hides the window without taking over browser tabs or embedded frames", () => {
    for (const platform of ["Win32", "MacIntel"]) {
        const combo = platform === "Win32" ? {ctrlKey: true} : {metaKey: true};
        const send = keyboard(platform);
        for (const shiftKey of [false, true]) {
            const event = {...combo, key: shiftKey ? "W" : "w", shiftKey};
            assert.equal(send(event), "hide");
            assert.equal(send({...event, repeat: true}), "blocked");
            assert.equal(send({...event, altKey: true}), "pass");
            assert.equal(keyboard(platform, false)(event), "pass");
            assert.equal(keyboard(platform, true, true)(event), "pass");
        }
        for (const key of ["n", "t"]) assert.equal(send({...combo, key}), "blocked");
        for (const key of ["q", "c", "v"]) assert.equal(send({...combo, key}), "pass");
    }
    assert.equal(keyboard("MacIntel")({key: "w", ctrlKey: true}), "pass");
});
