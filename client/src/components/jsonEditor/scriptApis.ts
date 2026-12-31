import type {Language} from "./scriptEngine.ts";

type Api = [signature: string, description: string, example: string];
export type ScriptDependency = {name: string; intro: string; apis: Api[]};

const operations = [
	["plus", "加法", "0.2"], ["minus", "减法", "0.1"], ["times", "乘法", "3"],
	["div", "除法", "2"], ["eq", "相等", "0.3"], ["lt", "小于", "1"], ["gt", "大于", "0"]
] as const;

function decimalApis(separator: "." | ":"): Api[] {
	return [
		["decimal(value)", "从字符串创建精确小数", 'return decimal("0.1234567890123456789")'],
		...operations.map(([name, meaning, operand]): Api => [
			"decimal(value)" + separator + name + "(other)", meaning,
			'return decimal("0.3")' + separator + name + '("' + operand + '")'
		]),
		["decimal(value)" + separator + "toFixed(digits)", "保留指定位数，返回字符串",
			'return decimal("1.236")' + separator + 'toFixed(2)']
	];
}

const javascript: ScriptDependency[] = [
	{
		name:"dayjs",
		intro:"按脚本运行环境的本地时区显示日期。秒级时间戳使用 dayjs.unix，毫秒级时间戳直接传入 dayjs。",
		apis:[
			["dayjs(value).format(pattern)", "格式化日期", 'return dayjs("2026-12-27 12:30:00").format("YYYY-MM-DD")'],
			["dayjs.unix(seconds)", "解析秒级时间戳", 'return dayjs.unix(1798369299).format("YYYY-MM-DD HH:mm:ss")'],
			["dayjs(value).unix()", "转换为秒级时间戳", 'return dayjs("2026-12-27 12:30:00").unix()'],
			["dayjs(value).valueOf()", "转换为毫秒时间戳", 'return dayjs("2026-12-27 12:30:00").valueOf()'],
			["dayjs(value).isValid()", "判断日期是否有效", 'return dayjs("2026-12-27").isValid()'],
			["dayjs(value).toISOString()", "转换为 UTC 时间字符串", 'return dayjs("2026-12-27 12:30:00").toISOString()'],
			["dayjs(value).add(count, unit)", "增加时间", 'return dayjs("2026-12-27").add(7, "day").format("YYYY-MM-DD")']
		]
	},
	{
		name:"decimal.js",
		intro:"无需导入。普通数字仍遵循 JavaScript 运算规则。用字符串创建 Decimal 做精确计算，运算默认保留 80 位有效数字，直接返回会输出 JSON 数字。",
		apis:[
			...decimalApis("."),
			["Decimal.isDecimal(value)", "判断是否为 Decimal", 'return Decimal.isDecimal(decimal("1.2"))'],
			["Decimal.sum(...values)", "求和", 'return Decimal.sum("0.1", "0.2")'],
			["Decimal.min(...values)", "最小值", 'return Decimal.min("1.5", "2.1")'],
			["Decimal.max(...values)", "最大值", 'return Decimal.max("1.5", "2.1")']
		]
	},
	{
		name:"lossless-json",
		intro:"已接入沙箱的 JSON 对象。超出安全范围的整数读为 bigint，无法安全表示的小数读为 Decimal。输入和返回值自动转换，手动处理 JSON 文本时可用以下方法。",
		apis:[
			["JSON.parse(text)", "解析 JSON 文本", "return JSON.parse('[9007199254740993]')[0] + 1n"],
			["JSON.stringify(value)", "序列化为字符串", "return JSON.stringify({id: 9007199254740993n})"],
			["BigInt(value)", "从整数字符串创建长整数", 'return BigInt("9007199254740993") + 1n']
		]
	}
];

export const scriptDependencies: Record<Language,ScriptDependency[]> = {
	javascript, typescript: javascript,
	lua: [
		{name:"JSON", intro:"解析 JSON 字符串或输出紧凑字符串。序列化时按 UTF-8 字节顺序排列对象键，数组保留原顺序。", apis:[
			["tryParseJson(text)", "返回解析是否成功和解析结果", 'local ok, value = tryParseJson("[1,2]")\nif ok then return value end\nreturn null'],
			["stringifyJson(value)", "将值序列化为 JSON 字符串", 'return stringifyJson({b=2, a=1})']
		]},
		{name:"decimal（JS 桥接）", intro:"Lua 的 decimal() 通过 Wasmoon 调用 JavaScript 的 decimal.js。高精度数字以文本传递，运算默认保留 80 位有效数字。Lua 原生整数为有符号 64 位，溢出会回绕。大整数和小数请在运算前用字符串创建 decimal，直接返回即可输出 JSON 数字。", apis: [
			...decimalApis(":"),
			["decimal(value):plus(1)", "跨过原生整数上限", 'return decimal("9223372036854775807"):plus(1)']
		]},
		{name:"os", intro:"仅开放日期与时间函数。时间戳以秒为单位，毫秒值可用 math.floor(ms / 1000) 转换。格式以 ! 开头使用 UTC，否则使用运行环境的本地时区。", apis:[
			["os.date(format, timestamp)", "格式化日期，格式最多 256 字节。省略时间戳时使用当前时间", 'return os.date("!%Y-%m-%d %H:%M:%S", 1700000000)'],
			["os.time([table])", "获取当前时间戳，或将本地日期表转换为时间戳", "return os.time({year=2026, month=1, day=1, hour=0, min=0, sec=0})"],
			["os.difftime(t2, t1)", "计算两个时间戳之差，单位为秒", "return os.difftime(1700003600, 1700000000)"]
		]},
		{name:"math", intro:"Lua 标准数学库，处理普通数字。", apis:[
			["math.floor(x)", "向下取整", "return math.floor(1.9)"],
			["math.ceil(x)", "向上取整", "return math.ceil(1.1)"],
			["math.max(...)", "最大值", "return math.max(2, 8, 3)"],
			["math.min(...)", "最小值", "return math.min(2, 8, 3)"]
		]},
		{name:"string", intro:"Lua 字符串库，位置从 1 开始，按字节计算。", apis:[
			["string.sub(text, i, j)", "截取字符串", 'return string.sub("abc", 1, 2)'],
			["string.gsub(text, pattern, replacement)", "替换匹配内容", 'return string.gsub("abc", "a", "A")'],
			["string.format(pattern, ...)", "格式化字符串", 'return string.format("%04d", 42)']
		]},
		{name:"table", intro:"处理 Lua 数组。下标从 1 开始，空数组用 array() 创建，JSON 空值写作 null。", apis:[
			["array()", "创建空数组", "return array()"],
			["table.insert(list, item)", "追加元素", "local a = array()\ntable.insert(a, 42)\nreturn a"],
			["table.sort(list)", "原地排序", "local a = {3, 1, 2}\ntable.sort(a)\nreturn a"],
			["table.concat(list, sep)", "用分隔符拼接", 'return table.concat({"a", "b"}, ",")']
		]},
		{name:"utf8", intro:"按 Unicode 码点处理文本。", apis:[
			["utf8.len(text)", "码点数", 'return utf8.len("你好")'],
			["utf8.char(...)", "按码点生成字符", "return utf8.char(65, 66)"],
			["utf8.codepoint(text)", "读取首个码点", 'return utf8.codepoint("你")']
		]}
	],
	python: [
		{name:"decimal", intro:"已引入 Decimal。输入的小数自动转换为 Decimal，整数使用 Python 任意精度整数。计算结果直接 return。", apis:[
			["Decimal(value)", "从字符串创建小数", 'return Decimal("0.1") + Decimal("0.2")'],
			["Decimal(value).quantize(unit)", "按指定精度舍入", 'return Decimal("1.238").quantize(Decimal("0.01"))'],
			["Decimal(value).is_finite()", "判断是否为有限数字", 'return Decimal("0.1").is_finite()']
		]},
		{name:"json", intro:"Python 标准 JSON 库。手动解析小数时传入 parse_float=Decimal。包含 Decimal 的结果直接 return。", apis:[
			["json.loads(text)", "解析 JSON 文本", 'return json.loads("[0.1]", parse_float=Decimal)'],
			["json.dumps(value)", "序列化普通 JSON 值", 'return json.dumps([1, 2])']
		]}
	],
	ruby: [
		{name:"bigdecimal", intro:"输入的小数自动转换为 BigDecimal，整数支持任意精度。计算结果直接 return。", apis:[
			["BigDecimal(value)", "从字符串创建小数", 'return BigDecimal("0.1") + BigDecimal("0.2")'],
			["BigDecimal(value).round(digits)", "按小数位舍入", 'return BigDecimal("1.238").round(2)'],
			["BigDecimal(value).abs", "绝对值", 'return BigDecimal("-1.2").abs']
		]},
		{name:"json", intro:"Ruby 标准 JSON 库。精确小数建议直接使用输入中的 BigDecimal 并返回运算结果。", apis:[
			["JSON.parse(text)", "解析普通 JSON 文本", 'return JSON.parse("[1,2]")'],
			["JSON.generate(value)", "序列化普通 JSON 值", 'return JSON.generate([1, 2])']
		]}
	],
	php: [
		{name:"decimal", intro:"工具内置的精确运算函数，接受字符串、整数及输入中的精确数字。请用字符串传入小数。", apis:[
			["decimal($value)", "创建精确数字", "return decimal('0.1234567890123456789');"],
			["decimal($value)->add($other)", "加法", "return decimal('0.1')->add('0.2');"],
			["decimal($value)->sub($other)", "减法", "return decimal('1.23')->sub(1);"],
			["decimal($value)->mul($other)", "乘法", "return decimal('1.2')->mul('3.4');"]
		]},
		{name:"JSON", intro:"工具提供的精确 JSON 函数。对象字段使用 -> 读取。", apis:[
			["json_decode_exact($text)", "解析 JSON 文本", "return json_decode_exact('[0.1]');"],
			["json_encode_exact($value)", "序列化为字符串", "return json_encode_exact([1, 2]);"]
		]}
	]
};
