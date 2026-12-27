import type {Language} from "./scriptEngine.ts";

type Mode = "filter" | "transform";

// Compile one user function per batch. Only source code goes in the wrapper;
// values, including column names and raw database text, stay in the JSON input.
// The result has exactly one slot per input, including failed or hidden rows.
export function batchSource(language: Language, code: string, mode: Mode, distinguishFalse = false): string {
	const filter = mode === "filter";
	switch (language) {
		case "javascript":
		case "typescript":
			return `// database batch
function evaluate(data, raw, row, rawRow, index, column, columnType) {
${code}
}
function typed(value, raw, type) {
	if (value === null) return null;
	if (type === "bigint") return BigInt(raw);
	if (type === "decimal" || type === "numeric") return decimal(raw);
	if (type === "float" || type === "double" || type === "real") {
		const n = Number(raw);
		return Number.isInteger(n) && !Number.isSafeInteger(n) ? decimal(raw) : n;
	}
	return value;
}
const encode = JSON.stringify;
return data.map(item => {
	try {
		for (const key of item.textKeys ?? []) {
			item.row[key] = item.rawRow[key];
			if (key === item.column) item.raw = item.data = item.row[key];
		}
		const {raw, row, rawRow, index, column, columnType} = item;
		if (item.typed) {
			for (const key of Object.keys(row)) row[key] = typed(row[key], rawRow[key], item.types[key]);
		}
		const current = item.typed ? typed(item.data, raw, columnType) : item.data;
		const value = evaluate(current, raw, row, rawRow, index, column, columnType);
		if (typeof value?.then === "function") return {ok:false};
		${filter && distinguishFalse ? "return {ok:true, value:!!value};" : filter ? "return value ? {ok:true, value:true} : {ok:false};"
			: "const literal = encode(value); return literal === undefined ? {ok:false} : {ok:true, literal};"}
	} catch (error) {
		if (error instanceof InternalError && /out of memory|interrupted/.test(error.message)) throw error;
		return {ok:false};
	}
});`;
		case "lua":
			return `-- database batch
local function evaluate(data, raw, row, rawRow, index, column, columnType)
${code}
end
local function typed(value, raw, kind)
	if value ~= null and (kind == "decimal" or kind == "numeric" or kind == "bigint") then
		return decimal(raw)
	end
	return value
end
return _databaseRows(function(item)
	for _, key in ipairs(item.textKeys or {}) do
		item.row[key] = item.rawRow[key]
		if key == item.column then item.raw, item.data = item.row[key], item.row[key] end
	end
	if item.typed then
		for key, value in pairs(item.row) do
			item.row[key] = typed(value, item.rawRow[key], item.types[key])
		end
		item.data = typed(item.data, item.raw, item.columnType)
	end
	local value = evaluate(item.data, item.raw, item.row, item.rawRow, item.index, item.column, item.columnType)
	${filter && distinguishFalse ? "return not not value and value ~= null" : filter ? "if value and value ~= null then return true end" : "return value"}
end, ${!filter})`;
		case "python":
			return `evaluate = _script_function("evaluate(data, raw, row, rawRow, index, column, columnType)", ${JSON.stringify(code)})
def typed(value, raw, kind):
    if value is not None:
        if kind in ("decimal", "numeric"):
            return Decimal(raw)
        if kind in ("float", "double", "real"):
            return float(raw)
    return value
results = []
for item in data:
    try:
        row, raw_row = item["row"], item["rawRow"]
        for key in item.get("jsonKeys", ()):
            row[key] = json.loads(raw_row[key], parse_float=_decimal)
            if key == item["column"]:
                item["raw"] = raw_row[key]
                item["data"] = json.loads(item["raw"], parse_float=_decimal)
        for key in item.get("textKeys", ()):
            row[key] = raw_row[key]
            if key == item["column"]:
                item["raw"] = item["data"] = row[key]
        if item["typed"]:
            for key in row:
                row[key] = typed(row[key], raw_row[key], item["types"].get(key))
            item["data"] = typed(item["data"], item["raw"], item["columnType"])
        value = evaluate(item["data"], item["raw"], row, raw_row, item["index"], item["column"], item["columnType"])
        ${filter && distinguishFalse ? 'results.append({"ok": True, "value": bool(value)})' : filter ? 'results.append({"ok": True, "value": True} if value else {"ok": False})'
			: 'results.append({"ok": True, "literal": _dump(value)})'}
    except MemoryError:
        raise
    except Exception:
        results.append({"ok": False})
return results`;
		case "ruby":
			return `evaluate = lambda do |data, raw, row, rawRow, index, column, columnType|
${code}
end
typed = lambda do |value, raw, kind|
  return nil if value.nil?
  return BigDecimal(raw) if ["decimal", "numeric"].include?(kind)
  return Float(raw) if ["float", "double", "real"].include?(kind)
  value
end
return data.map do |item|
  begin
    row, raw_row = item["row"], item["rawRow"]
    item["jsonKeys"]&.each do |key|
      row[key] = JSON.parse(raw_row[key], decimal_class: ToolboxDecimal)
      if key == item["column"]
        item["raw"] = raw_row[key].dup
        item["data"] = JSON.parse(item["raw"], decimal_class: ToolboxDecimal)
      end
    end
    item["textKeys"]&.each do |key|
      row[key] = raw_row[key].dup
      if key == item["column"]
        item["raw"] = row[key].dup
        item["data"] = row[key].dup
      end
    end
    if item["typed"]
      row.each { |key, v| row[key] = typed.call(v, raw_row[key], item["types"][key]) }
      item["data"] = typed.call(item["data"], item["raw"], item["columnType"])
    end
    value = evaluate.call(item["data"], item["raw"], row, raw_row, item["index"], item["column"], item["columnType"])
    ${filter && distinguishFalse ? '{ok: true, value: !!value}' : filter ? 'value ? {ok: true, value: true} : {ok: false}' : '{ok: true, literal: JSON.generate(value)}'}
  rescue StandardError
    {ok: false}
  end
end`;
		case "php":
			return `$evaluate = static function($data, $raw, $row, $rawRow, $index, $column, $columnType) {
${code}
};
$typed = static function($value, $raw, $kind) {
    if ($value === null) return null;
    // The JSON decoder already preserved the exact, unpadded number.
    if ($kind === "decimal" || $kind === "numeric") return decimal($value);
    if (in_array($kind, ["float","double","real"], true)) return (float)$raw;
    return $value;
};
set_error_handler(static function($level, $message) {
    throw new ErrorException($message, 0, $level);
}, E_WARNING | E_NOTICE);
$results = [];
foreach ($data as $item) {
    try {
        if (is_string($item)) $item = json_decode_exact($item);
        foreach ($item->jsonKeys ?? [] as $key) {
            $item->row->$key = json_decode_exact($item->rawRow->$key);
            if ($key === $item->column) {
                $item->raw = $item->rawRow->$key;
                $item->data = json_decode_exact($item->raw);
            }
        }
        foreach ($item->textKeys ?? [] as $key) {
            $item->row->$key = $item->rawRow->$key;
            if ($key === $item->column) $item->raw = $item->data = $item->row->$key;
        }
        if ($item->typed) {
            foreach ($item->row as $key => $val) {
                $item->row->$key = $typed($val, $item->rawRow->$key, $item->types->$key ?? null);
            }
            $item->data = $typed($item->data, $item->raw, $item->columnType);
        }
        $value = $evaluate($item->data, $item->raw, $item->row, $item->rawRow, $item->index, $item->column, $item->columnType);
        ${filter && distinguishFalse ? '$results[] = ["ok"=>true, "value"=>(bool)$value];' : filter ? '$results[] = $value ? ["ok"=>true, "value"=>true] : ["ok"=>false];'
			: '$results[] = ["ok"=>true, "literal"=>json_encode_exact($value)];'}
    } catch (Throwable $e) {
        $results[] = ["ok"=>false];
    }
}
restore_error_handler();
return $results;`;
	}
}
