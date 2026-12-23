import {useEffect, useState} from "react";
import {Alert, Button, Flex, Modal, Select, Spin, Tag, Typography, theme} from "antd";
import {CoffeeOutlined, DownOutlined, ReloadOutlined, WarningOutlined} from "@ant-design/icons";
import type {Profile, Project} from "../../http/projectRunner";
import {envApi, type EnvBindings, type EnvCheck, type EnvTool, type ToolKind} from "../../http/runnerEnvironment";
import {useKeepAliveActive} from "../../layout/keepAliveActive";
import {toolNames} from "./EnvironmentDialog";
import {useEnvironment} from "./EnvironmentManager";

function toolName(tool: EnvTool) {
	return [tool.vendor, tool.version, tool.arch].filter(Boolean).join(" · ") || tool.home;
}

export function environmentPreview(check: EnvCheck, draft: Partial<EnvBindings>) {
	const saved = {jdk: check.profile ?? "", maven: check.mavenProfile ?? ""};
	const bindings = {...saved, ...draft};
	const changed = bindings.jdk !== saved.jdk || bindings.maven !== saved.maven;
	const find = (kind: ToolKind) => {
		const id = bindings[kind] === saved[kind] ? check[kind] : bindings[kind] || check.automatic?.[kind];
		return check.tools.find(t => t.id === id && t.kind === kind && !t.issue &&
			(kind !== "jdk" || check.major == null || t.major === check.major));
	};
	const jdk = find("jdk"), maven = find("maven");
	const invalid = !!((bindings.jdk && !jdk) || (bindings.maven && !maven));
	const issue = invalid ? "所选工具不可用，请重新选择或恢复自动匹配。" :
		bindings.jdk === saved.jdk ? check.issue : jdk ? null : check.automatic?.issue;
	return {bindings, saved, changed, jdk, maven, invalid, issue};
}

export default function EnvironmentCheck({profile}: {profile: Project | Profile}) {
	const {token} = theme.useToken();
	const [state, setState] = useState<EnvCheck>();
	const [draft, setDraft] = useState<Partial<EnvBindings>>({});
	const [error, setError] = useState("");
	const [open, setOpen] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const [saving, setSaving] = useState(false);
	const [pending, setPending] = useState(true);
	const active = useKeepAliveActive();
	const {editable, revision: environmentRevision, manage} = useEnvironment();
	const id = "id" in profile ? profile.id : undefined;
	const revision = "revision" in profile ? profile.revision : undefined;
	const version = profile.jdk;
	useEffect(() => {
		setOpen(false);
		setDraft({});
	}, [active, editable, id, revision]);

	useEffect(() => {
		if (!active) return;
		let stale = false;
		setPending(true);
		setError("");
		envApi.check(version, id, revision).then(res => {
			if (stale) return;
			setPending(false);
			setState(res.success ? res.result : undefined);
			if (!res.success) setError(res.message || "无法检测服务端环境");
		});
		return () => {stale = true;};
	}, [active, id, revision, version, refresh, environmentRevision]);

	const savedJdk = state?.tools.find(t => t.id === state.jdk);
	const savedMaven = state?.tools.find(t => t.id === state.maven);
	const missing = !savedJdk || !savedMaven;
	const summary = [savedJdk ? "JDK " + (savedJdk.major || savedJdk.version || "已匹配") : "缺少 JDK", savedMaven ? "Maven " + savedMaven.version : "缺少 Maven"].join(" · ");
	const preview = state && environmentPreview(state, draft);
	const {jdk, maven} = preview ?? {};
	const canSave = editable && id && revision && !pending && !saving && preview?.changed && !preview.invalid;

	function close() {
		setOpen(false);
		setDraft({});
		if (state) setError("");
	}

	async function confirm() {
		if (!canSave || !preview || !id || !revision) return;
		setSaving(true);
		setError("");
		const res = await envApi.bind(preview.bindings, preview.saved, id, revision);
		if (res.success) {
			setState(res.result);
			close();
		} else setError(res.message || "无法保存运行环境");
		setSaving(false);
	}

	const actions = <Flex gap={8} wrap>
		{state && !jdk && state.major && [8, 11, 17, 21, 25].includes(state.major) &&
			<Button type="link" size="small" disabled={saving} onClick={() => manage("jdk", String(state.major))}>下载 JDK {state.major}</Button>}
		{state && !maven && <Button type="link" size="small" disabled={saving} onClick={() => manage("maven", "latest")}>下载 Maven</Button>}
		<Button type="link" size="small" disabled={saving} onClick={() => manage(!maven && jdk ? "maven" : "jdk")}>管理 JDK 与 Maven</Button>
	</Flex>;
	if (!id) return <Alert showIcon type={pending ? "info" : error || missing ? "warning" : "success"}
		title={pending ? "正在检测服务端环境" : error || summary} description={!pending && missing && <>{state?.issue}{actions}</>} />;

	function selection(kind: ToolKind, check: EnvCheck) {
		const selected = preview?.bindings[kind] ?? "";
		const tool = preview?.[kind];
		const label = "当前启动配置的 " + toolNames[kind];
		return <Flex key={kind} vertical gap={6}>
			<Flex align="center" gap={8}>
				<Tag color={tool ? "success" : "warning"}>{toolNames[kind]}</Tag>
				<Typography.Text>{tool ? toolName(tool) : "未找到匹配的安装"}</Typography.Text>
				{!editable && <Typography.Text type="secondary">{selected ? "手动指定" : "自动匹配"}</Typography.Text>}
			</Flex>
			{editable && <Select aria-label={label} value={selected} disabled={pending || saving}
				onChange={value => {
					setDraft(current => ({...current, [kind]: value}));
					setError("");
				}}
				options={[
					{value: "", label: "自动匹配"},
					...(selected && !check.tools.some(t => t.id === selected) ? [{value: selected, label: "已移除", disabled: true}] : []),
					...check.tools.filter(t => t.kind === kind && (!t.issue || t.id === selected)).map(t => ({
						value: t.id, label: (t.issue ? "不可用" : toolName(t)) + " · " + t.home,
						disabled: !!t.issue || (kind === "jdk" && check.major != null && t.major !== check.major),
					})),
				]} />}
			{tool && <Typography.Text type="secondary" copyable>{tool.home}</Typography.Text>}
		</Flex>;
	}

	return <>
		<Button type="text" loading={pending} disabled={saving} onClick={() => setOpen(true)}
			title={state ? "运行环境 · " + summary : "检测环境"}
			icon={missing ? <WarningOutlined /> : <CoffeeOutlined />}
			style={{maxWidth: "100%", paddingInline: 10, color: missing ? token.colorWarningText : token.colorText,
				background: missing ? token.colorWarningBg : token.colorFillTertiary}}>
			<span style={{overflow: "hidden", textOverflow: "ellipsis"}}>{!state ? "检测环境" : summary}</span>
			<DownOutlined style={{fontSize: 10, color: token.colorTextSecondary}} />
		</Button>
		<Modal open={open && active} title="运行环境" onCancel={() => {if (!saving) close();}} width={620}
			closable={!saving} keyboard={!saving}
			footer={<Flex align="center" justify="space-between" gap={12} wrap>{actions}
				<Flex gap={8} style={{marginInlineStart: "auto"}}>
					<Button disabled={pending || saving} icon={<ReloadOutlined />} onClick={() => setRefresh(n => n + 1)}>重新检测</Button>
					<Button disabled={saving} onClick={close}>{editable ? "取消" : "关闭"}</Button>
					{editable && <Button type="primary" disabled={!canSave} loading={saving} onClick={confirm}>确认</Button>}
				</Flex>
			</Flex>}>
			<Spin spinning={pending || saving}>
				<Flex vertical gap={16} style={{marginBlock: 16, overflowWrap: "anywhere"}}>
					{error && <Alert type="error" showIcon title={error} />}
					{state && <>
						<Typography.Text type="secondary">{version && `JDK 要求 ${version}。`}{editable ? "确认后保存到此服务端，仅用于当前启动配置，从下次启动起生效。" : "查询权限可查看和下载工具。"}</Typography.Text>
						{preview?.issue && <Alert type="warning" showIcon title={preview.issue} />}
						{selection("jdk", state)}
						{selection("maven", state)}
					</>}
				</Flex>
			</Spin>
		</Modal>
	</>;
}
