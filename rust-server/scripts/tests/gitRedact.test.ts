import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {redactGitText} from "../core/utils/git/redact.ts";

describe("redactGitText", () => {
	it("masks user:password in scheme URLs and leaves other text", () => {
		const raw = "fatal: https://alice:s3cret@github.com/a/b not found; ssh://bob@host/x";
		assert.equal(
			redactGitText(raw),
			"fatal: https://alice:***@github.com/a/b not found; ssh://bob@host/x"
		);
	});

	it("masks several URLs in one message", () => {
		assert.equal(
			redactGitText("http://u:p@h/a and https://u2:p2@h2/b"),
			"http://u:***@h/a and https://u2:***@h2/b"
		);
	});
});
