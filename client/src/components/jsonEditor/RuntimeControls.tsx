import {App, Button, Popconfirm, Typography} from "antd";
import {useEffect, useRef, useState} from "react";
import {cachedRuntime, downloadRuntime, removeRuntime, runtimes, type OptionalLanguage} from "./scriptRuntimes.ts";
import {isBuiltin, languages, type Language} from "./scriptEngine.ts";

type Props = {language:Language; onReady:(value:boolean)=>void};

export default function RuntimeControls({language,onReady}:Props) {
	const builtin = isBuiltin(language);
	useEffect(() => {onReady(builtin);}, [language, builtin, onReady]);
	return builtin ? <Typography.Text type="secondary">内置</Typography.Text> :
		<PackageControl key={language} language={language} onReady={onReady}/>;
}

function PackageControl({language,onReady}:{language:OptionalLanguage; onReady:Props["onReady"]}) {
	const {message} = App.useApp();
	const [state,setState] = useState<"loading"|"missing"|"ready"|"update"|"error">("loading");
	const [percent,setPercent] = useState<number>();
	const controller = useRef<AbortController | null>(null);
	const runtime = runtimes[language];
	useEffect(() => {
		let alive = true;
		cachedRuntime(language).then(pkg => {
			if (alive) setState(!pkg ? "missing" : pkg.hash === runtime.hash ? "ready" : "update");
		}).catch(() => {if (alive) setState("error");});
		return () => {alive = false; controller.current?.abort();};
	}, [language, runtime]);
	useEffect(() => {onReady(state === "ready");}, [onReady, state]);

	const download = async () => {
		const current = new AbortController();
		controller.current = current;
		setPercent(0);
		try {
			await downloadRuntime(language,current.signal,setPercent);
			setState("ready");
		} catch (error) {
			if (!current.signal.aborted) message.error(error instanceof Error ? error.message : "运行环境下载失败");
		} finally {
			controller.current = null;
			setPercent(undefined);
		}
	};
	const label = languages[language] + " " + runtime.version;
	if (state === "loading") return <span>检查缓存…</span>;
	if (state === "error") return <Typography.Text type="danger">本地缓存不可用</Typography.Text>;
	if (percent !== undefined) return <Button onClick={() => controller.current?.abort()}>取消下载 {percent}%</Button>;
	if (state === "ready") return <Popconfirm title={"删除 " + label + " 的本地缓存？"} onConfirm={async () => {
		try {await removeRuntime(language); setState("missing");} catch {message.error("删除缓存失败");}
	}}><Button type="text" title="删除运行环境">{label} · 已缓存</Button></Popconfirm>;
	return <Popconfirm title={"下载 " + label + "？"} okText="确认下载" onConfirm={download}
		description={"来源 " + new URL(runtime.url).hostname + "，仅下载解释器，缓存到当前设备。"}>
		<Button>{state === "update" ? "更新" : "下载"} {label} · {(runtime.size / 1048576).toFixed(2)} MiB</Button>
	</Popconfirm>;
}
