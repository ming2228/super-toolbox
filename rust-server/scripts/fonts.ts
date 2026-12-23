import svg2ttf from "svg2ttf";

function toCssUnicode(code: number): string {
	return code.toString(16).padStart(4, "0");
}

function buildCssWithFormats(
	fontName: string,
	prefix: string,
	entries: {name: string; code: number}[],
	formats: {woff2: boolean; woff: boolean}
): string {
	const fontUrl = (ext: string) => `url("${fontName}.${ext}")`;
	const srcList: string[] = [];
	if (formats.woff2) srcList.push(`${fontUrl("woff2")} format("woff2")`);
	if (formats.woff) srcList.push(`${fontUrl("woff")} format("woff")`);
	srcList.push(`${fontUrl("ttf")} format("truetype")`);

	const rules = entries.map(({name, code}) => {
		const hex = toCssUnicode(code);
		return `.${prefix}-${name}::before { content: "\\${hex}"; }`;
	}).join("\n");

	return `@font-face {
  font-family: "${fontName}";
  src: ${srcList.join(",\n       ")};
  font-display: swap;
}

.${fontName} {
  font-family: "${fontName}" !important;
  font-style: normal;
  font-weight: normal;
  line-height: 1;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

${rules}
`;
}

function buildHtml(
	fontName: string,
	prefix: string,
	entries: {name: string; code: number}[]
): string {
	const items = entries.map(({name, code}) => {
		const hex = toCssUnicode(code);
		return `    <div class="icon-item">
      <i class="${fontName} ${prefix}-${name}"></i>
      <span class="name">${name}</span>
      <span class="code">\\${hex}</span>
    </div>`;
	}).join("\n");

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>${fontName} preview</title>
  <link rel="stylesheet" href="${fontName}.css" />
  <style>
    body { font-family: sans-serif; background: #141414; color: #fff; padding: 24px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 16px; }
    .icon-item { background: #1f1f1f; border: 1px solid #303030; border-radius: 8px; padding: 16px; text-align: center; }
    .${fontName} { font-size: 32px; color: #1677ff; display: block; margin-bottom: 8px; }
    .name { display: block; font-size: 12px; margin-bottom: 4px; }
    .code { display: block; font-size: 11px; color: #888; font-family: monospace; }
  </style>
</head>
<body>
  <h1>${fontName}</h1>
  <div class="grid">
${items}
  </div>
</body>
</html>
`;
}

globalThis.ttf = (svg: string) => new Uint8Array(svg2ttf(svg, {copyright: "Super Toolbox"}).buffer).buffer;
globalThis.templates = (name: string, prefix: string, list: string) => {
	const entries = JSON.parse(list);
	return JSON.stringify([buildCssWithFormats(name, prefix, entries, {woff: true, woff2: true}), buildHtml(name, prefix, entries)]);
};
