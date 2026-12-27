import {useEffect, useMemo, useState} from "react";
import {Alert, Button, Input, Segmented, Space} from "antd";
import type {StringViewMode} from "../../utils/redisFormat.ts";
import {canUseJsonPretty, formatStringView, hexToText, isByteHex, textToHex, tryParseJson} from "../../utils/redisFormat.ts";

const {TextArea} = Input;

function resolveInitialMode(value: string, encoding: "utf8" | "binary"): StringViewMode {
	if (encoding === "binary") return "hex";
	return canUseJsonPretty(value) ? "json-pretty" : "text";
}

/** 加载 key 时标记：原始值是否为 JSON 对象/数组（不随 Hex 视图下的 draft 变化） */
function detectJsonStructure(value: string, encoding: "utf8" | "binary"): boolean {
	return encoding === "utf8" && canUseJsonPretty(value);
}

interface Props {
	value: string;
	encoding: "utf8" | "binary";
	onSave: (value: string, encoding: "binary" | "utf8") => void;
	saving?: boolean;
}

export default function StringEditor({value, encoding, onSave, saving}: Props) {
	const [mode, setMode] = useState<StringViewMode>(() => resolveInitialMode(value, encoding));
	const [draft, setDraft] = useState(value);
	const [hexError, setHexError] = useState("");
	/** 选中 key 时写入，切换 Hex 后仍保留，用于控制 JSON 视图是否可选 */
	const [valueIsJsonStructure, setValueIsJsonStructure] = useState(() => detectJsonStructure(value, encoding));

	useEffect(() => {
		setDraft(value);
		setHexError("");
		setValueIsJsonStructure(detectJsonStructure(value, encoding));
		setMode(resolveInitialMode(value, encoding));
	}, [value, encoding]);

	const displayValue = useMemo(() => formatStringView(draft, mode, encoding), [draft, mode, encoding]);
	const jsonError = mode.startsWith("json") && valueIsJsonStructure && !canUseJsonPretty(draft)
		? (tryParseJson(draft) as {ok: false; error: string}).error
		: "";

	const invalidHex = mode === "hex" && !isByteHex(draft);
	const handleModeChange = (next: StringViewMode) => {
		if (next.startsWith("json") && encoding === "utf8" && !valueIsJsonStructure) return;
		if (next === "hex" && encoding === "utf8") {
			if (mode !== "hex") {
				setDraft(textToHex(draft));
			}
			setMode("hex");
			return;
		}
		if (mode === "hex" && next !== "hex" && encoding === "utf8") {
			try {
				setDraft(hexToText(draft));
			} catch {
				setHexError("当前字节无法解码为 UTF-8，请使用 Hex 编辑");
				return;
			}
		}
		setMode(next);
	};

	const handleSave = () => {
		let out = displayValue;
		if (invalidHex) return;
		if (mode === "hex") {
			try {
				out = hexToText(draft);
			} catch {
				// A valid byte sequence need not be UTF-8. Never use replacement characters.
				onSave(draft, "binary");
				return;
			}
		}
		onSave(out, "utf8");
	};

	const jsonOptionsDisabled = encoding === "binary" || !valueIsJsonStructure;

	return (
		<Space orientation="vertical" style={{width: "100%"}} size="middle">
			<Segmented
				value={mode}
				onChange={(v) => handleModeChange(v as StringViewMode)}
				options={[
					{label: "JSON 美化", value: "json-pretty", disabled: jsonOptionsDisabled},
					{label: "JSON 压缩", value: "json-compact", disabled: jsonOptionsDisabled},
					{label: "文本", value: "text", disabled: encoding === "binary"},
					{label: "Hex", value: "hex"}
				]}
			/>
			{invalidHex && <Alert type="error" title="Hex 数据必须由完整的十六进制字节组成" />}
			{hexError && !invalidHex && <Alert type="warning" title={hexError} />}
			{jsonError && <Alert type="error" message={`JSON 无效: ${jsonError}`} />}
			<TextArea
				rows={12}
				value={mode === "text" || mode === "hex" ? draft : displayValue}
				onChange={(e) => {setHexError(""); setDraft(e.target.value);}}
			/>
			<Button type="primary" disabled={invalidHex} onClick={handleSave} loading={saving}>保存</Button>
		</Space>
	);
}
