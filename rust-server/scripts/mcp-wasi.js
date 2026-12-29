import {wasiScript} from "../../client/src/components/jsonEditor/wasiScript.ts";
import {pythonScript} from "../../client/src/components/jsonEditor/pythonScript.ts";
import {rubyScript} from "../../client/src/components/jsonEditor/rubyScript.ts";
import {phpScript} from "../../client/src/components/jsonEditor/phpScript.ts";

// JavaScriptCore's standalone C API has no DOM codecs. Keep the UTF-8
// implementation here, without exposing native callbacks to the script.
globalThis.TextEncoder ??= class {
    encode(text = "") {
        const bytes = new Uint8Array(text.length * 3);
        let p = 0;
        for (let i=0; i<text.length; i++) {
            let n = text.codePointAt(i);
            if (n >= 0xd800 && n <= 0xdfff) n = 0xfffd;
            if (n < 128) bytes[p++] = n;
            else {
                if (n >= 65536) {
                    i++;
                    bytes[p++] = 240 | n >> 18;
                    bytes[p++] = 128 | (n >> 12 & 63);
                } else if (n >= 2048) bytes[p++] = 224 | n >> 12;
                if (n >= 2048) bytes[p++] = 128 | (n >> 6 & 63);
                else bytes[p++] = 192 | n >> 6;
                bytes[p++] = 128 | (n & 63);
            }
        }
        return bytes.subarray(0,p);
    }
};

globalThis.TextDecoder ??= class {
    constructor(){ this.reset(); }
    reset(){
        this.first = true;
        this.left = this.value = 0;
        this.low = 128;
        this.high = 191;
    }
    decode(input = new Uint8Array(), options = {}) {
        const bytes = ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer,input.byteOffset,input.byteLength) : new Uint8Array(input);
        let text = "";
        const units = [];
        const emit = n => {
            if (!this.first || n !== 0xfeff) units.push(n);
            this.first = false;
            if (units.length >= 4096) {
                text += String.fromCodePoint(...units);
                units.length = 0;
            }
        };
        for (let i=0; i<bytes.length; i++) {
            const b = bytes[i];
            if (!this.left) {
                if (b < 128) emit(b);
                else if (b < 194 || b > 244) emit(0xfffd);
                else {
                    this.left = b < 224 ? 1 : b < 240 ? 2 : 3;
                    this.value = b & (63 >> this.left);
                    if (b === 224) this.low = 160;
                    if (b === 237) this.high = 159;
                    if (b === 240) this.low = 144;
                    if (b === 244) this.high = 143;
                }
            } else {
                if (b < this.low || b > this.high) {
                    this.left = 0;
                    emit(0xfffd);
                    i--;
                } else {
                    this.value = (this.value << 6) | (b & 63);
                    if (--this.left === 0) emit(this.value);
                }
                this.low = 128;
                this.high = 191;
            }
        }
        if (!options.stream) {
            if (this.left) emit(0xfffd);
            this.reset();
        }
        return text + String.fromCodePoint(...units);
    }
};
const epoch = Date.now();
globalThis.performance ??= {now:()=>Date.now()-epoch};

const programs = {python:pythonScript,php:phpScript,ruby:rubyScript};
globalThis.runWasi = (language,bytes,code,source) => {
    try {
        JSON.parse(source);
        const logs = [];
        const result = wasiScript(programs[language],bytes,code,source,logs);
        if (result.length > 16*1024*1024) throw Error("脚本结果过大");
        JSON.parse(result);
        return JSON.stringify({result,logs});
    } catch (error) {
        return JSON.stringify({error:(error?.line ? "第 " + error.line + " 行 " : "") +
            String(error?.message || "脚本执行失败").slice(0,3000)});
    }
};
