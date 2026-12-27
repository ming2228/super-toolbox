export const pythonScript = {
	command: ["python", "-B", "/script.py"], name: "script.py",
	header: "import ast, json; from decimal import Decimal, getcontext, InvalidOperation, Underflow; getcontext().prec = 80; getcontext().traps[Underflow] = True\n_source = (\n",
	footer: String.raw`
)

# Wrap parsed statements so indentation never changes multiline string contents.
def _script_function(signature, code):
    module = ast.parse("def " + signature + ": pass")
    filename = "/user-script.py"
    try:
        body = ast.parse("\n\n" + code, filename).body
    except IndentationError:
        # A pasted function body may already have a common indentation.
        block = ast.parse("\nif True:\n" + code, filename).body
        if len(block) != 1 or block[0].orelse:
            raise
        body = block[0].body
    if not body:
        raise SyntaxError("脚本不能为空")
    module.body[0].body = body
    namespace = {}
    exec(compile(module, filename, "exec"), globals(), namespace)
    return namespace[module.body[0].name]

transform = _script_function("transform(data)", _source)

def _decimal(token):
    try:
        return Decimal(token)
    except InvalidOperation as error:
        raise ValueError("数字超出 Decimal 范围") from error

def _json_key(key):
    if isinstance(key, str):
        return json.dumps(key, ensure_ascii=False)
    if key is None or isinstance(key, (int, float, bool)):
        return json.dumps(json.dumps(key, allow_nan=False))
    raise TypeError("JSON 对象键必须是字符串或基本类型")

def _dump(value):
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError("不能输出非有限 Decimal")
        return str(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(_dump(v) for v in value) + "]"
    if isinstance(value, dict):
        return "{" + ",".join(_json_key(k) + ":" + _dump(v) for k, v in value.items()) + "}"
    return json.dumps(value, allow_nan=False, ensure_ascii=False)

with open("/data.json", encoding="utf-8") as source:
    value = transform(json.load(source, parse_float=_decimal))
print("\n__TOOLBOX_RESULT__" + _dump(value))
`
};
