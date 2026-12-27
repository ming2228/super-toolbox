import {useState} from "react";
import {Alert, Button, Divider, Flex, Input, Popconfirm, Select, Tag, Typography} from "antd";
import {DeleteOutlined, EditOutlined, PlusOutlined} from "@ant-design/icons";
import {accountSummary, httpRisk, protocolCandidate, sshAddress, sshSummary, webAddress, type Auth} from "./gitRemoteAuth.ts";
import {transferBody, transferTargets, type Destination, type TransferState} from "./gitTransfer.ts";
import type {RemoteAccounts} from "./gitAccountsModel.ts";

const {Text} = Typography;
export const sshDenied = "只有 root 可使用服务端 SSH 身份，请改用 HTTPS。";
type Remote = Destination & {https?: RemoteAccounts; auth?: Auth};
export type RemoteState = Omit<TransferState, "remotes"> & {remotes: Remote[]; auth?: Auth; hasAuth?: boolean};
type Draft = {name: string; url: string; previous?: string};

export function AddressInput({value, change}: {value: string; change: (url: string) => void}) {
	const url = value.trim();
	const protocol = sshAddress(url) ? "ssh" : url.startsWith("http://") ? "http" : url.startsWith("https://") ? "https" : undefined;
	return <Flex vertical gap={8}>
		<Flex gap={8}>
			{protocol && <Select aria-label="切换协议" value={protocol} style={{width:110, flexShrink:0}}
				options={["https","ssh","http"].map(p => ({value:p, label:p.toUpperCase()}))}
				disabled={!protocolCandidate(url,"https")}
				onChange={(p: "http" | "https" | "ssh") => change(protocolCandidate(url, p))}/>}
			<Input aria-label="仓库地址" value={value} autoComplete="off" onChange={e => change(e.target.value)}
				placeholder="https://host/team/repo.git 或 git@host:team/repo.git"/>
		</Flex>
		{url.startsWith("http://") && <Alert type="warning" showIcon title={httpRisk}/>}
	</Flex>;
}

export function RemoteManager({state, busy, canSave, submit, clear}: {
	state: RemoteState; busy: string; canSave: boolean; clear: () => void;
	submit: (action: string, body: object, success: string, editAuth?: boolean) => Promise<boolean>;
}) {
	const empty = {name:state.remotes.length ? "" : "origin", url:""};
	const [draft, setDraft] = useState<Draft | undefined>(state.remotes.length ? undefined : empty);
	const [selected, select] = useState("");
	const {targets, pull} = transferTargets(state);
	const destination = state.remotes.find(r => r.name === (selected || pull?.name)) ?? state.remotes[0];
	const update = (next?: Draft) => {clear(); setDraft(next);};
	if (draft) {
		const {previous} = draft;
		const remote = draft.name.trim();
		const url = draft.url.trim();
		const blocked = sshAddress(url) && !canSave;
		const duplicate = !previous && state.remotes.some(r => r.name === remote);
		const save = async () => {
			const ok = previous
				? await submit("edit", {remote, url:previous, newUrl:url}, "已验证并更改远端地址")
				: await submit("add", {remote, url, verify:true}, "已验证并添加远端，可抓取分支");
			if (ok) {select(remote); setDraft(undefined);}
		};
		return <Flex vertical gap={12}>
			<Text strong>{previous ? "编辑远端" : "添加远端"}</Text>
			<Input aria-label="远端名称" placeholder="远端名称，例如 origin" disabled={!!previous || !!busy} value={draft.name}
				status={duplicate ? "error" : undefined} onChange={e => update({...draft, name:e.target.value})}/>
			{duplicate && <Text type="danger">该远端名称已存在</Text>}
			{previous && <Text type="secondary">原地址　{previous}</Text>}
			<AddressInput value={draft.url} change={url => update({...draft, url})}/>
			<Text type="secondary">切换协议后请核对主机、端口和仓库路径。确认后将验证读取权限，验证通过才会保存。</Text>
			{blocked && <Alert type="warning" title={sshDenied}/>}
			<Flex justify="end" gap={8}>
				{!!state.remotes.length && <Button onClick={() => update()}>取消</Button>}
				<Button type="primary" disabled={!remote || !url || duplicate || blocked || previous === url}
					loading={busy === "add" || busy === "edit"} onClick={save}>确认验证并{previous ? "修改" : "添加"}</Button>
			</Flex>
		</Flex>;
	}
	const {name:remote, url} = destination ?? {};
	const ssh = !!url && sshAddress(url);
	const network = ssh || (!!url && webAddress(url));
	const blocked = ssh && !canSave;
	const target = targets.find(t => t.name === remote);
	const guard = target && transferBody(state, target, true);
	const identity = ssh ? sshSummary(destination.auth ?? (state.hasAuth ? state.auth : undefined))
		+ (destination.auth ? " · 已绑定" : state.hasAuth ? " · 仓库默认" : "") : accountSummary(destination?.https);
	return <Flex vertical gap={14} style={{overflowWrap:"anywhere"}}>
		<Flex wrap gap={8}>
			<Select style={{flex:"1 1 150px", minWidth:0}} aria-label="远端" value={remote}
				options={state.remotes.map(r => ({value:r.name}))} onChange={name => {select(name); clear();}}/>
			<Button icon={<PlusOutlined/>} onClick={() => update(empty)}>添加远端</Button>
		</Flex>
		{destination && <>
			<Flex align="center" wrap gap={8}>
				<Text strong>仓库地址</Text>
				<Button size="small" icon={<EditOutlined/>} disabled={!url} onClick={() => url && update({name:remote, url, previous:url})}>编辑</Button>
				<Popconfirm title={"删除远端 " + remote + "？"} description="将移除本地远端配置和跟踪引用，远端仓库会保留。"
					okText="删除" okButtonProps={{danger:true}} cancelText="取消"
					onConfirm={() => submit("remove", {remote, url, confirm:remote}, "已删除远端 " + remote)}>
					<Button size="small" icon={<DeleteOutlined/>} danger disabled={!url} loading={busy === "remove"}>删除远端</Button>
				</Popconfirm>
			</Flex>
			{url ? <Text copyable>{url}</Text> : <Text type="danger">地址含凭证、多个目标或格式不受支持</Text>}
			{url?.startsWith("http://") && <Alert type="warning" showIcon title={httpRisk}/>}
			{network && <Flex wrap align="center" gap={8}>
				<Text strong>当前认证</Text><Tag>{canSave ? identity : "仅本次使用"}</Tag>
				{canSave && <Button size="small" onClick={() => submit("test", {remote, url}, "已验证远端读取权限", true)}>修改认证</Button>}
				{canSave && !ssh && guard && state.current && state.head &&
					<Button size="small" type="link" title={"公开仓库可通过模拟推送到 " + guard.confirm + " 验证凭证"}
						onClick={() => submit("checkPush", guard, guard.confirm + " 推送预检通过", true)}>选择凭证预检</Button>}
			</Flex>}
			{blocked && <Alert type="warning" title={sshDenied}/>}
			<Divider style={{margin:0}}/>
			<Flex gap={8} wrap>
				<Button type="primary" disabled={!url || blocked} loading={busy === "fetch"}
					onClick={() => submit("fetch", {remote, url}, "抓取完成")}>抓取</Button>
				<Button disabled={!url || blocked} loading={busy === "test"}
					onClick={() => submit("test", {remote, url}, "远端可读")}>测试连接</Button>
				<Button disabled={!url || blocked || !guard || !state.current || !state.head} title={target && "模拟推送到 " + target.ref}
					loading={busy === "checkPush"} onClick={() => guard && submit("checkPush", guard, guard.confirm + " 推送预检通过")}>预检推送</Button>
			</Flex>
			<Text type="secondary">抓取会同步分支并清理失效引用。测试连接只检查读取权限，预检推送不会发送提交。</Text>
		</>}
	</Flex>;
}
