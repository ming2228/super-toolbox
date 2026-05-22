/**
 * CLI: SVG 目录 → iconfont 字体包
 *
 * 用法:
 *   npm run iconfont -- -i ./icons -o ./dist/iconfont
 *   npm run iconfont -- -i ./icons -o ./dist/iconfont --name myfont --prefix ic
 */
import path from "path";
import {fileURLToPath} from "url";
import {
	buildIconfontFromDirectory,
	writeIconfontToDirectory
} from "../server/src/utils/svgToIconfont.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function printHelp() {
	console.log(`
SVG → Iconfont 本地构建

用法:
  npm run iconfont -- -i <输入目录> -o <输出目录> [选项]

选项:
  -i, --input <dir>       SVG 图标目录（必填）
  -o, --output <dir>      输出目录（必填）
  --name <name>           字体名称，默认 iconfont
  --prefix <prefix>       CSS 类名前缀，默认 icon
  --unicode <hex>         起始 Unicode，十六进制，默认 e600
  --height <number>       字体高度，默认 1000
  --no-normalize          关闭图标尺寸归一化
  -h, --help              显示帮助

示例:
  npm run iconfont -- -i ./icons -o ./dist/iconfont
  npm run iconfont -- -i ./icons -o ./dist/iconfont --name my-icons --prefix ic
`);
}

function parseArgs(argv: string[]) {
	const args: Record<string, string | boolean> = {help: false};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = argv[i + 1];

		switch (arg) {
			case "-h":
			case "--help":
				args.help = true;
				break;
			case "-i":
			case "--input":
				args.input = next;
				i++;
				break;
			case "-o":
			case "--output":
				args.output = next;
				i++;
				break;
			case "--name":
				args.name = next;
				i++;
				break;
			case "--prefix":
				args.prefix = next;
				i++;
				break;
			case "--unicode":
				args.unicode = next;
				i++;
				break;
			case "--height":
				args.height = next;
				i++;
				break;
			case "--no-normalize":
				args.normalize = false;
				break;
			default:
				break;
		}
	}

	return args;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));

	if (args.help) {
		printHelp();
		process.exit(0);
	}

	const input = args.input as string | undefined;
	const output = args.output as string | undefined;

	if (!input || !output) {
		console.error("错误: 请指定 -i 输入目录 和 -o 输出目录\n");
		printHelp();
		process.exit(1);
	}

	const inputDir = path.resolve(process.cwd(), input);
	const outputDir = path.resolve(process.cwd(), output);

	try {
		const result = await buildIconfontFromDirectory(inputDir, {
			fontName: (args.name as string) || "iconfont",
			prefix: (args.prefix as string) || "icon",
			startUnicode: args.unicode
				? parseInt(args.unicode as string, 16)
				: 0xe600,
			fontHeight: args.height ? parseInt(args.height as string, 10) : 1000,
			normalize: args.normalize !== false
		});

		writeIconfontToDirectory(result, outputDir);

		console.log(`✓ 已生成 ${Object.keys(result.files).length} 个文件 → ${outputDir}`);
		console.log(`  字体名: ${result.fontName}`);
		console.log(`  图标数: ${Object.keys(result.codepoints).length}`);
		console.log("  码点映射:");
		for (const [name, code] of Object.entries(result.codepoints)) {
			console.log(`    ${name}: \\u${code.toString(16).padStart(4, "0")}`);
		}
	} catch (err) {
		console.error("生成失败:", err instanceof Error ? err.message : err);
		process.exit(1);
	}
}

main();
