// Remote stderr can contain credentials, exception URLs and arbitrary hook output.
// Translate known rules and extract only bounded, structured location fields.
const rules: [RegExp, string][] = [
	[/github push protection|push cannot contain secrets|secret scanning/i, "推送保护检测到疑似密钥或令牌，请检查下列提交及其历史版本。"],
	[/changes must be made through a pull request|pull request is required/i, "目标分支要求通过 Pull Request 合并。"],
	[/cannot create (?:matching )?ref|creation of this (?:branch|ref) is restricted/i, "仓库规则限制创建此分支。"],
	[/cannot update (?:this |protected )?ref|restricted updates/i, "仓库规则限制更新此分支。"],
	[/verified signatures?|signed commits?/i, "提交需要经过验证的签名。"],
	[/required status check/i, "必需的状态检查尚未通过。"],
	[/linear history|must not contain merge commits/i, "目标分支要求线性历史，不能包含合并提交。"],
	[/commit message (?:must|does not match)/i, "提交信息不符合仓库规则。"],
	[/branch name (?:must|does not match)/i, "分支名称不符合仓库规则。"],
	[/GH007\b|publish a private email/i, "提交包含受隐私设置保护的邮箱地址。"],
	[/GH001\b|large files detected|exceeds .*file size limit/i, "文件超过 GitHub 的大小限制。"],
	[/GH006\b|protected branch update failed/i, "受保护分支拒绝了此次更新。"],
];

function displayPath(path: string) {
	if (path.length > 320 || !/^[\p{L}\p{N}_. /()+-]+$/u.test(path) ||
		path.startsWith("/") || path.split("/").includes("..") ||
		/gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16}|sk-[a-z0-9_-]{12,}|[a-z0-9_-]{32,}|(?:bearer|basic)\s/i.test(path)) {
		return "（路径已隐藏）";
	}
	return path;
}

export function githubRejection(stderr: string): string | undefined {
	const lines = stderr.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)
		.filter(line => /^remote:/i.test(line))
		.map(line => line.slice(7).trim());
	const text = lines.join("\n");
	const code = text.match(/\bGH\d{3}\b/i)?.[0].toUpperCase();
	if (!code && !/github push protection|repository rule violations|protected branch update failed/i.test(text)) return;
	const reasons = rules.filter(([pattern]) => pattern.test(text)).map(([, reason]) => reason);
	if (!reasons.length) reasons.push("推送违反仓库规则，请检查目标分支和提交限制。");
	const details: string[] = [];
	for (const line of lines) {
		if (details.length >= 20) {
			details.push("仅显示前 20 条详情。");
			break;
		}
		const secret = line.match(/^[-─—]+\s*(GitHub (?:Fine-Grained )?Personal Access Token|GitHub OAuth Access Token|AWS Access Key ID|AWS Secret Access Key|OpenAI API Key|Google API Key|Tencent Cloud Secret (?:ID|Key)|(?:RSA |OpenSSH )?Private Key)\s*[-─—]+$/i);
		if (secret) {
			details.push("检测类型：" + secret[1]);
			continue;
		}
		const hash = line.match(/^(?:-\s*)?commit:\s*([a-f0-9]{7,64})$/i);
		if (hash) {
			details.push("提交 " + hash[1]);
			continue;
		}
		const location = line.match(/^(?:-\s*)?path:\s*(.+):(\d{1,9})$/i);
		if (location) details.push("文件 " + displayPath(location[1]) + ":" + location[2]);
		const large = line.match(/^(?:error:\s*)?File (.+) is (\d{1,9}(?:\.\d{1,2})? MB); this exceeds/i);
		if (large) details.push("文件 " + displayPath(large[1]) + "（" + large[2] + "）");
	}
	return ["GitHub 拒绝推送" + (code ? " · " + code : ""), ...reasons, ...details].join("\n");
}
