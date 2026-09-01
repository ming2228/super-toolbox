import {afterEach, describe, it} from "node:test";
import assert from "node:assert/strict";
import {copyToClipboard, startBrowserDownload} from "./utils.ts";

const originalNavigator = globalThis.navigator;
const originalDocument = globalThis.document;

afterEach(() => {
	Object.defineProperty(globalThis, "navigator", {
		value: originalNavigator,
		configurable: true,
		writable: true
	});
	Object.defineProperty(globalThis, "document", {
		value: originalDocument,
		configurable: true,
		writable: true
	});
});

function mockNavigatorClipboard(writeText: ((text: string) => Promise<void>) | undefined) {
	Object.defineProperty(globalThis, "navigator", {
		value: writeText ? {clipboard: {writeText}} : {},
		configurable: true,
		writable: true
	});
}

function mockExecCommand(ok = true) {
	const copied: {value: string} = {value: ""};
	const textarea = {
		style: {} as Record<string, string>,
		value: "",
		select() {
			copied.value = this.value;
		}
	};
	Object.defineProperty(globalThis, "document", {
		value: {
			createElement() {
				return textarea;
			},
			body: {
				appendChild() {},
				removeChild() {}
			},
			execCommand(cmd: string) {
				assert.equal(cmd, "copy");
				return ok;
			}
		},
		configurable: true,
		writable: true
	});
	return copied;
}

describe("copyToClipboard", () => {
	it("uses clipboard API when writeText succeeds", async () => {
		let written = "";
		mockNavigatorClipboard(async (text: string) => {
			written = text;
		});
		await copyToClipboard("http://192.168.1.8:3000/lan-upload");
		assert.equal(written, "http://192.168.1.8:3000/lan-upload");
	});

	it("falls back to execCommand when clipboard write is blocked", async () => {
		mockNavigatorClipboard(async () => {
			throw new Error("NotAllowedError");
		});
		const copied = mockExecCommand(true);
		await copyToClipboard("http://192.168.1.8:3000/lan-upload");
		assert.equal(copied.value, "http://192.168.1.8:3000/lan-upload");
	});

	it("falls back when clipboard API is missing", async () => {
		mockNavigatorClipboard(undefined);
		const copied = mockExecCommand(true);
		await copyToClipboard("lan-url");
		assert.equal(copied.value, "lan-url");
	});
});

describe("startBrowserDownload", () => {
	it("clicks a same-tab anchor instead of opening a new window", () => {
		const clicks: string[] = [];
		const created: Array<{href: string; download: string; rel: string; target: string}> = [];
		const anchor = {
			href: "",
			download: "",
			rel: "",
			target: "",
			style: {} as Record<string, string>,
			click() {
				clicks.push(this.href);
			}
		};
		Object.defineProperty(globalThis, "document", {
			value: {
				createElement(tag: string) {
					assert.equal(tag, "a");
					created.push(anchor);
					return anchor;
				},
				body: {
					appendChild() {},
					removeChild() {}
				}
			},
			configurable: true,
			writable: true
		});
		startBrowserDownload("/localFiles/inbox/download/a.txt", "a.txt");
		assert.equal(created.length, 1);
		assert.equal(anchor.href, "/localFiles/inbox/download/a.txt");
		assert.equal(anchor.download, "a.txt");
		assert.equal(anchor.target, "");
		assert.deepEqual(clicks, ["/localFiles/inbox/download/a.txt"]);
	});
});
