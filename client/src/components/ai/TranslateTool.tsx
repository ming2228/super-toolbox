import {Alert, AutoComplete, Button, Collapse, Flex, Input, Select, Typography} from "antd";
import {SwapOutlined, TranslationOutlined} from "@ant-design/icons";
import {useState} from "react";
import {infer, type AiModel, type ModelId} from "../../http/ai";
import {errorText, ResultPanel} from "./ResultPanel";

type Translator = "hy18" | "hy7";
type Translation = {text: string; device: string} | {error: string};
const detect = "自动检测";
const languages = ["中文", "英语", "日语", "韩语", "法语", "德语", "西班牙语", "俄语", "葡萄牙语", "阿拉伯语", "意大利语", "泰语", "越南语"]
	.map(value => ({value}));

export type ToolProps = {
	models: AiModel[];
	blocked: (id: ModelId) => boolean;
	running: (id: ModelId) => boolean;
	cancelling: (id: ModelId) => boolean;
	cancel: (id: ModelId) => void;
	run: (id: ModelId, work: (signal: AbortSignal, requestId: string) => Promise<void>) => void;
	manage: () => void;
};

export function TranslateTool({models, blocked, running, cancel, cancelling, run, manage, text, setText}: ToolProps & {
	text: string; setText: (value: string) => void;
}) {
	const [choice, setChoice] = useState<Translator | "both">(models.find(m => m.id === "hy7" && m.installed) &&
		!models.find(m => m.id === "hy18" && m.installed) ? "hy7" : "hy18");
	const [source, setSource] = useState(detect);
	const [target, setTarget] = useState("中文");
	const [terms, setTerms] = useState("");
	const [context, setContext] = useState("");
	const [results, setResults] = useState<Partial<Record<Translator, Translation>>>({});
	const translators = models.filter((m): m is AiModel & {id: Translator} => m.id !== "ocr");
	const selected = translators.filter(m => choice === "both" || m.id === choice);
	const missing = selected.filter(m => !m.installed);
	const length = Array.from(text).length;
	const busy = selected.some(m => running(m.id));
	const canStart = !busy && !selected.some(m => blocked(m.id)) && !missing.length && text.trim() && length <= 6000 && target.trim() && target.trim() !== detect;
	function translate() {
		if (!canStart) return;
		setResults({});
		for (const {id} of selected) {
			run(id, async (signal, requestId) => {
				try {
					const response = await infer({action: "translate", id, requestId, text, target: target.trim(),
						source: source.trim() || detect, terms, context}, signal);
					if (!signal.aborted) setResults(prev => ({...prev, [id]: response}));
				} catch (e) {
					if (!signal.aborted) setResults(prev => ({...prev, [id]: {error: errorText(e)}}));
				}
			});
		}
	}
	return <div className="ai-stack" onChangeCapture={() => setResults({})}>
		<Flex wrap align="center" gap={8}>
			<Select aria-label="翻译模型" value={choice} style={{minWidth: 190}} disabled={busy}
				options={[...translators.map(m => ({label: m.name, value: m.id})), {label: "双模型对比", value: "both"}]}
				onChange={value => { setChoice(value); setResults({}); }} />
			<Flex align="center" gap={4}>
				<AutoComplete aria-label="源语言" disabled={busy} value={source} allowClear placeholder={detect}
					style={{width: 120}} options={[{value: detect}, ...languages]}
					onChange={value => { setSource(value); setResults({}); }} />
				<Button type="text" icon={<SwapOutlined />} aria-label="交换语言" disabled={busy || !source || source === detect || !target}
					onClick={() => { setSource(target); setTarget(source); setResults({}); }} />
				<AutoComplete aria-label="目标语言" disabled={busy} value={target} allowClear placeholder="输入目标语言"
					style={{width: 140}} options={languages} onChange={value => { setTarget(value); setResults({}); }} />
			</Flex>
			<Button type="primary" loading={busy} icon={<TranslationOutlined />} disabled={!canStart}
				onClick={translate}>{choice === "both" ? "对比翻译" : "开始翻译"}</Button>
			{selected.filter(m => running(m.id)).map(({id, name}) =>
				<Button key={id} loading={cancelling(id)} onClick={() => cancel(id)}>
					{choice === "both" ? "取消 " + name + " 推理" : "取消推理"}
				</Button>)}
		</Flex>
		{missing.length > 0 && <Alert type="info" showIcon title={missing.map(m => m.name).join("、") + " 尚未安装"}
			action={<Button onClick={manage}>管理模型</Button>} />}
		<Collapse size="small" items={[{key: "advanced", label: "术语与上下文", children: <div className="ai-grid ai-advanced">
			<div>
				<Input.TextArea aria-label="术语" disabled={busy} maxLength={1000} rows={3} value={terms} onChange={e => setTerms(e.target.value)}
					placeholder="每行一个术语，格式为 原文=译文" />
				<Typography.Text className="ai-count" type="secondary">{terms.length} / 1000</Typography.Text>
			</div>
			<div>
				<Input.TextArea aria-label="上下文" disabled={busy} maxLength={1000} rows={3} value={context} onChange={e => setContext(e.target.value)}
					placeholder="补充前文或领域背景，帮助模型选择译法" />
				<Typography.Text className="ai-count" type="secondary">{context.length} / 1000</Typography.Text>
			</div>
		</div>}]} />
		<div className="ai-grid ai-translation">
			<div className="ai-panel">
				<Flex align="center" justify="space-between">
					<Typography.Text strong>原文</Typography.Text>
					<Button type="text" disabled={busy || !text} onClick={() => { setText(""); setResults({}); }}>清空</Button>
				</Flex>
				<Input.TextArea aria-label="原文" value={text} disabled={busy} placeholder="输入待翻译内容，Ctrl + Enter 翻译"
					onChange={e => setText(e.target.value)} onPressEnter={e => {
						if (e.ctrlKey || e.metaKey) { e.preventDefault(); translate(); }
					}} />
				<Typography.Text type={length > 6000 ? "danger" : "secondary"}>{length} / 6000 字符{length > 6000 && "，请分段翻译"}</Typography.Text>
			</div>
			{selected.map(({id, name}) => {
				const result = results[id];
				return <ResultPanel key={id} title={name} text={result && "text" in result ? result.text : ""}
					detail={result && "device" in result ? result.device : undefined} filename={name + ".txt"}
					error={result && "error" in result ? result.error : undefined}
					placeholder={!result && running(id) ? "正在翻译…" : "译文"} />;
			})}
		</div>
	</div>;
}
