import {useEffect, useMemo, useState} from "react";
import {Alert, Button, Input, Segmented, Space} from "antd";
import type {StringViewMode} from "../../utils/redisFormat.ts";
import {canUseJsonPretty, formatStringView, hexToText, textToHex, tryParseJson} from "../../utils/redisFormat.ts";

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
	onSave: (value: string) => void;
	saving?: boolean;
}

export default function StringEditor({value, encoding, onSave, saving}: Props) {
	const [mode, setMode] = useState<StringViewMode>(() => resolveInitialMode(value, encoding));
	const [draft, setDraft] = useState(value);
	/** 选中 key 时写入，切换 Hex 后仍保留，用于控制 JSON 视图是否可选 */
	const [valueIsJsonStructure, setValueIsJsonStructure] = useState(() => detectJsonStructure(value, encoding));

	useEffect(() => {
		setDraft(value);
		setValueIsJsonStructure(detectJsonStructure(value, encoding));
		setMode(resolveInitialMode(value, encoding));
	}, [value, encoding]);

	const displayValue = useMemo(() => formatStringView(draft, mode, encoding), [draft, mode, encoding]);
	const jsonError = mode.startsWith("json") && valueIsJsonStructure && !canUseJsonPretty(draft)
		? (tryParseJson(draft) as {ok: false; error: string}).error
		: "";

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
				/* keep draft */
			}
		}
		setMode(next);
	};

	const handleSave = () => {
		let out = draft;
		if (mode === "json-compact" || mode === "json-pretty") {
			const parsed = tryParseJson(draft.trim());
			if (parsed.ok) {
				out = mode === "json-compact" ? JSON.stringify(parsed.data) : JSON.stringify(parsed.data, null, 2);
			}
		}
		if (mode === "hex" && encoding === "utf8") {
			try {
				out = hexToText(draft);
			} catch {
				out = draft;
			}
		}
		onSave(out);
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
					{label: "文本", value: "text"},
					{label: "Hex", value: "hex", disabled: encoding === "binary"}
				]}
			/>
			{jsonError && <Alert type="error" message={`JSON 无效: ${jsonError}`} />}
			<TextArea
				rows={12}
				value={mode === "text" || mode === "hex" ? draft : displayValue}
				onChange={(e) => setDraft(e.target.value)}
			/>
			<Button type="primary" onClick={handleSave} loading={saving}>保存</Button>
		</Space>
	);
}
