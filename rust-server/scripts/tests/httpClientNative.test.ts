import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {PortableBundle} from "../core/utils/httpClientPortable.js";

describe("httpClient native codec", () => {
	it("round-trips path and multipart formItems", async () => {
		const {nativeEncode, nativeDecode} = await import("../core/utils/httpClientCodecNative.js");
		const bundle: PortableBundle = {
			collections: [
				{
					name: "c",
					headers: [],
					variables: [],
					folders: [],
					requests: [
						{
							name: "up",
							method: "POST",
							url: "{{baseUrl}}/oa/{id}",
							path: [{key: "id", value: "9", enabled: true}],
							query: [],
							headers: [],
							bodyMode: "multipart",
							bodyText: "",
							formItems: [
								{key: "file", value: "", enabled: true, kind: "file"},
								{key: "note", value: "hi", enabled: true, kind: "text"}
							],
							authMode: "none",
							auth: {},
							description: ""
						}
					]
				}
			],
			environments: []
		};
		const files = nativeEncode(bundle);
		const decoded = nativeDecode(files.map((f) => ({filename: f.name, text: f.text})));
		const req = decoded.collections[0]!.requests[0]!;
		assert.equal(req.path?.[0]?.key, "id");
		assert.equal(req.path?.[0]?.value, "9");
		assert.equal(req.bodyMode, "multipart");
		assert.equal(req.formItems?.find((f) => f.key === "file")?.kind, "file");
		assert.equal(req.formItems?.find((f) => f.key === "note")?.value, "hi");
	});
});
