import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {redactGitText} from "../core/utils/git/redact.ts";
import {githubRejection} from "../core/utils/git/githubRejection.ts";

describe("GitHub push rejection diagnostics", () => {
	it("keeps multiple locations and discards remote text, tokens, links and unsafe paths", () => {
		const result = githubRejection([
			"remote: error: GH013: Repository rule violations found for refs/heads/private-name.",
			"remote: —— GITHUB PUSH PROTECTION ——",
			"remote: —— GitHub Personal Access Token ——",
			"remote:   - commit: 123456789",
			"remote:     path: 配置 文件/.env:23",
			"remote:   - commit: abcdef012",
			"remote:     path: src/demo.ts:12",
			"remote: path: https://user:fixture-secret@host/hidden:13",
			"remote: path: /Users/private-name/token:14",
			"remote: path: tmp/github_pat_fixture:15",
			"remote: Authorization: Bearer fixture-secret",
			"remote: https://github.com/user/project/security/secret-scanning/unblock-secret/fixture",
			"fatal: unable to access https://user:fixture-secret@host",
		].join("\r\n"));
		assert.ok(result);
		assert.match(result, /GH013.*推送保护.*GitHub Personal Access Token.*123456789.*配置 文件\/\.env:23.*abcdef012.*src\/demo.ts:12/s);
		assert.doesNotMatch(result, /fixture|private-name|https|Bearer|github_pat_|\/Users/);
	});

	it("separates branch rules, file size and unknown rejections", () => {
		assert.match(githubRejection("remote: error: GH006: Protected branch update failed\nremote: Changes must be made through a pull request.")!, /GH006.*Pull Request/s);
		assert.match(githubRejection("remote: error: GH001: Large files detected.\nremote: error: File demo.zip is 150.00 MB; this exceeds GitHub's file size limit")!, /demo.zip.*150.00 MB/);
		assert.doesNotMatch(githubRejection("remote: error: GH013: custom-rule fixture-secret")!, /fixture-secret/);
		assert.equal(githubRejection("fatal: authentication failed"), undefined);
	});
});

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
