import {useEffect, useMemo, useState} from "react";
import {Alert, Button, ConfigProvider, Flex, Input, Modal, Select, Typography} from "antd";
import {FolderOpenOutlined} from "@ant-design/icons";
import {envApi, type EnvSource, type EnvState, type ToolKind} from "../../http/runnerEnvironment";
import DirectoryPicker from "./DirectoryPicker";

const {Text} = Typography;
export const toolNames = {jdk: "JDK", maven: "Maven"};
const jdkSeries = ["8", "11", "17", "21", "25"];
const numeric = new Intl.Collator("en", {numeric: true});
const newestFirst = (a: string, b: string) => numeric.compare(b, a);
export type EnvDialog =
	| {action: "download"; version?: string}
	| {action: "settings" | "scan" | "add"};

function DirectoryInput({label, value, onChange, canBrowse}: {
	canBrowse: boolean;
	label: string;
	value: string;
	onChange: (path: string) => void;
}) {
	const [browsing, setBrowsing] = useState(false);
	return <Flex gap={8} wrap>
		<Input aria-label={label} placeholder="输入服务端绝对路径" value={value} style={{flex: "1 1 220px"}}
			onChange={event => onChange(event.target.value)} />
		{canBrowse && <Button icon={<FolderOpenOutlined />} onClick={() => setBrowsing(true)}>选择目录</Button>}
		{canBrowse && browsing && <DirectoryPicker onCancel={() => setBrowsing(false)} onConfirm={path => {
			onChange(path);
			setBrowsing(false);
		}} />}
	</Flex>;
}

export type DownloadChoice = {series: string; source: string};

export function selectRelease(sources?: EnvSource[], preferred?: string, release?: string) {
	const source = sources?.find(item => item.source === preferred) ?? sources?.[0];
	const version = release && source?.versions.includes(release) ? release : source?.versions[0];
	return {source, version};
}

export function mavenReleases(catalog: EnvSource[], requested?: string) {
	const available = new Set<string>();
	const stable = catalog.map(source => ({
		...source,
		versions: source.versions.filter(version => {
			const match = /^(\d+\.\d+)\.\d+$/.exec(version);
			if (match) available.add(match[1]);
			return !!match;
		}),
	}));
	const seriesList = [...available].sort(newestFirst);
	const series = requested && available.has(requested) ? requested : seriesList[0];
	const sources = stable.flatMap(source => {
		const versions = source.versions.filter(version => version.startsWith(series + "."));
		return versions.length ? [{...source, versions: [...new Set(versions)].sort(newestFirst)}] : [];
	});
	// Prefer the newest patch for a fresh choice, retaining source order for ties.
	const latest = sources.reduce<EnvSource | undefined>((best, item) =>
		!best || newestFirst(item.versions[0], best.versions[0]) < 0 ? item : best, undefined);
	return {seriesList, series, sources, latest: latest?.source};
}

export function downloadHost(source: EnvSource, version?: string) {
	return version && source.archiveVersions?.includes(version) ? "archive.apache.org" : source.host;
}

function useReleases(kind: ToolKind, requested: string | undefined, enabled: boolean) {
	const [mavenSeries, setMavenSeries] = useState(requested);
	const initialJdk = requested && jdkSeries.includes(requested) ? requested : "21";
	const [query, setQuery] = useState({series: kind === "maven" ? "" : initialJdk});
	const [catalog, setCatalog] = useState<{query: typeof query; sources: EnvSource[]; error?: string}>();
	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		void envApi.versions(kind, query.series).then(response => {
			if (cancelled) return;
			const sources = response.success ? response.result.filter(item => item.versions?.length) : [];
			const error = response.success ? undefined : response.message || "未能获取版本列表";
			setCatalog({query, sources, error});
		});
		return () => {cancelled = true;};
	}, [kind, enabled, query]);

	// 快速切回原主版本时也不能提交上次请求的列表。
	const current = catalog?.query === query ? catalog : undefined;
	const maven = useMemo(() => kind === "maven" && current ? mavenReleases(current.sources, mavenSeries) : undefined,
		[kind, current, mavenSeries]);
	const seriesList = kind === "jdk" ? jdkSeries : maven?.seriesList ?? [];
	const series = kind === "jdk" ? query.series : maven?.series;
	const sources = maven?.sources ?? current?.sources;
	const loadError = current?.error ?? (sources?.length === 0 ? "当前平台暂无可用的发行版本" : undefined);
	function setSeries(series: string) {
		if (kind === "maven") setMavenSeries(series);
		else setQuery({series});
	}
	return {seriesList, series, sources, latest: maven?.latest, loadError, setSeries, retry: () => setQuery({...query})};
}

export default function EnvironmentDialog({state, kind, dialog, canBrowse, previous, onClose, onChange}: {
	canBrowse: boolean;
	state: EnvState;
	kind: ToolKind;
	dialog: EnvDialog;
	onClose: () => void;
	previous?: DownloadChoice;
	onChange: (next: EnvState, choice?: DownloadChoice) => void;
}) {
	const {action} = dialog;
	const name = toolNames[kind];
	const target = dialog.action === "download" ? dialog.version ?? previous?.series : undefined;
	const requested = kind === "maven" && target === "latest" ? undefined : target;
	const {seriesList, series, sources, latest, loadError, setSeries, retry} = useReleases(kind, requested, action === "download");
	const [preferred, setPreferred] = useState(target === "latest" ? undefined : previous?.source);
	const [release, setRelease] = useState<string>();
	const {source, version} = selectRelease(sources, preferred ?? latest, release);
	const choice = source && series ? {series, source: source.source} : undefined;
	const [value, setValue] = useState("");
	const [dirs, setDirs] = useState({jdk: state.jdkDir, maven: state.mavenDir});
	const defaults = {jdk: state.defaultJdkDir, maven: state.defaultMavenDir};
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [title, okText] = {
		settings: ["下载目录", "保存目录"],
		scan: ["扫描指定目录", "递归扫描"],
		add: ["手动添加 " + name, "添加"],
		download: ["在线下载 " + name, "开始下载"],
	}[action];

	function submit() {
		switch (dialog.action) {
			case "download": return choice && version ? envApi.download(kind, choice.source, version) : undefined;
			case "scan": return envApi.scan(value.trim());
			case "add": return envApi.add(kind, value.trim());
			case "settings": return envApi.settings(
				dirs.jdk.trim() === defaults.jdk ? "" : dirs.jdk.trim(),
				dirs.maven.trim() === defaults.maven ? "" : dirs.maven.trim(),
			);
		}
	}

	async function apply(forget?: string) {
		const request = forget ? envApi.forgetRoot(forget) : submit();
		if (!request) return;
		setBusy(true);
		setError("");
		const response = await request;
		setBusy(false);
		if (!response.success) return setError(response.message || "操作失败");
		onChange(response.result, choice);
		if (!forget) onClose();
	}

	const missing = ((action === "add" || action === "scan") && !value.trim())
		|| (action === "download" && (!choice || !version))
		|| (action === "settings" && (!dirs.jdk.trim() || !dirs.maven.trim()));
	const running = state.job?.status === "running";
	return <Modal open title={title} width={action === "download" ? 690 : 620} onCancel={onClose} onOk={() => apply()}
		okText={okText} cancelText="取消" confirmLoading={busy} okButtonProps={{disabled: missing || running}}
		cancelButtonProps={{disabled: busy}} closable={!busy} keyboard={!busy} mask={{closable: false}}>
		<ConfigProvider componentDisabled={busy}>
			<Flex vertical gap={14} style={{marginTop: 16, overflowWrap: "anywhere"}}>
				{action === "settings" && <>
					<Text type="secondary">修改后只影响新下载，已有安装保留在原位置。</Text>
					{(["jdk", "maven"] as const).map(key => <Flex vertical gap={6} key={key}>
						<Flex align="center" justify="space-between">
							<Text strong>{toolNames[key]} 下载目录</Text>
							<Button size="small" type="link" disabled={dirs[key] === defaults[key] || busy}
								onClick={() => setDirs({...dirs, [key]: defaults[key]})}>恢复默认</Button>
						</Flex>
						<DirectoryInput canBrowse={canBrowse} label={toolNames[key] + " 下载目录"} value={dirs[key]}
							onChange={path => setDirs({...dirs, [key]: path})} />
						<Text type="secondary">默认目录　{defaults[key]}</Text>
					</Flex>)}
				</>}
				{action === "download" && <>
					<Flex gap={12} wrap>
						<Flex vertical gap={6} style={{flex: "1 1 128px", minWidth: 0}}>
							<Text strong>主版本</Text>
							<Select aria-label="主版本" value={series} loading={!series && !sources} disabled={busy || !series}
								placeholder={loadError ? "暂无可用版本" : "正在加载"} onChange={next => {
									setSeries(next);
									setRelease(undefined);
									setError("");
								}} options={seriesList.map(value => ({label: name + " " + value, value}))} />
						</Flex>
						<Flex vertical gap={6} style={{flex: "2 1 216px", minWidth: 0}}>
							<Text strong>下载源</Text>
							<Select aria-label="下载源" value={source?.source} loading={!sources}
								placeholder={loadError ? "暂无可用源" : "正在加载"} disabled={busy || !source}
								options={sources?.map(item => ({value: item.source, label: item.label}))}
								onChange={next => {
									setPreferred(next);
									setRelease(undefined);
									setError("");
								}} />
						</Flex>
						<Flex vertical gap={6} style={{flex: "2 1 180px", minWidth: 0}}>
							<Text strong>发行版本</Text>
							<Select aria-label="发行版本" value={version} loading={!sources}
								placeholder={loadError ? "暂无可用版本" : "正在加载"} disabled={busy || !source}
								options={source?.versions.map(value => ({value, label: value}))}
								onChange={next => {setRelease(next); setError("");}} />
						</Flex>
					</Flex>
					{loadError && <Alert type="warning" showIcon title={loadError}
						action={<Button size="small" onClick={retry}>重试</Button>} />}
					{source && <Text>下载域名　{downloadHost(source, version)}</Text>}
					<Text>服务端平台　{state.os} · {state.arch}</Text>
					<Text>下载位置　{kind === "jdk" ? state.jdkDir : state.mavenDir}</Text>
					{requested && !!seriesList.length && !seriesList.includes(requested) &&
						<Alert type="warning" showIcon title={"不支持在线下载 " + name + " " + requested + "，请确认所选版本。"} />}
					{running && <Alert type="info" title="请等当前任务结束后再下载。" />}
				</>}
				{action === "add" && <>
					<Text>请填写服务端已安装的 {name} 主目录，目录下应包含 {kind === "jdk" ? "bin/java 和 bin/javac" : "bin/mvn 或 bin/mvn.cmd"}。</Text>
					<DirectoryInput canBrowse={canBrowse} label={name + " 主目录"} value={value} onChange={setValue} />
				</>}
				{action === "scan" && <>
					<Text>递归查找 JDK 和 Maven，并记住所选目录。建议选择安装目录，避免扫描整个磁盘。</Text>
					<DirectoryInput canBrowse={canBrowse} label="扫描目录" value={value} onChange={setValue} />
					{!!state.roots.length && <Text strong>已记住的目录</Text>}
					{state.roots.map(path => <Flex key={path} align="center" gap={8} wrap>
						<Text style={{flex: "1 1 210px"}}>{path}</Text>
						<Button size="small" disabled={busy} onClick={() => setValue(path)}>选用</Button>
						<Button size="small" type="text" danger disabled={busy} onClick={() => apply(path)}>移除记录</Button>
					</Flex>)}
				</>}
				{error && <Alert showIcon type="error" title={error} />}
			</Flex>
		</ConfigProvider>
	</Modal>;
}
