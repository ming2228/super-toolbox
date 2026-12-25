import {useState} from "react";
import {Alert, Button, Checkbox, Dropdown, Flex, Modal, Popconfirm, Select, Space, Tag, Typography, theme} from "antd";
import {ArrowDownOutlined, ArrowUpOutlined, CheckOutlined, CloudDownloadOutlined, DownOutlined} from "@ant-design/icons";
import {CredentialsForm, type Credentials} from "./GitAuth.tsx";
import {transferBody, transferTargets, type Target, type TransferState} from "./gitTransfer.ts";

type Result = {success: boolean; message: string};
type Props = {
	state: TransferState; busy: string; locked: boolean; canUse: (target: Target) => boolean;
	submit: (action: string, body: object, success: string) => Promise<void>;
	pushMany: (targets: Target[], report: (ref: string, result: Result) => void, credentials?: Credentials) => Promise<void>;
	openSettings: () => void;
};

export default function GitTransfer({state, busy, locked, canUse, submit, pushMany, openSettings}: Props) {
	const {current, head, upstream, counts} = state;
	const {pull, push, targets} = transferTargets(state);
	const [mode, setMode] = useState<"pull" | "push" | "many" | "default">();
	const [chosen, setChosen] = useState<Target[]>([]);
	const [results, setResults] = useState<Map<string, Result>>(new Map());
	const {token} = theme.useToken();
	const ready = !!current && !!head;
	const counter = (value: number) => <span className="git-remote-count" style={value ?
		{color: token.colorPrimaryText, background: token.colorPrimaryBg} : {color: token.colorTextSecondary}}>
		{value > 999 ? "999+" : value}
	</span>;
	function open(next: NonNullable<typeof mode>, item?: Target) {
		setChosen(item ? [item] : []);
		setResults(new Map());
		setMode(next);
	}
	const runPush = (item: Target, temporary: boolean) =>
		submit("push", transferBody(state, item, temporary), "已推送到 " + item.ref);
	const runPull = (item: Target, temporary: boolean) =>
		submit("pull", transferBody(state, item, temporary), "已快进或当前分支已是最新");
	const fetchAll = () => submit("fetchAll", {}, "抓取完成");
	const pullHint = pull ? "刷新所有远端，仅从 " + pull.ref + " 快进" : "抓取所有远端并设置上游";
	const pushHint = push ? "推送到 " + push.ref : "请先选择推送目标";
	const linkAfterPush = !upstream && !state.pushRemote;
	const single = chosen[0];
	const selection = mode === "many";
	const report = (ref: string, result: Result) => setResults(prev => new Map(prev).set(ref, result));
	const confirm = () => {
		if (locked || !single) return;
		if (selection) return pushMany(chosen, report);
		setMode(undefined);
		if (mode === "default") return submit("setPushRemote", transferBody(state, single, false), "已设置默认推送远端");
		if (mode === "pull") return runPull(single, true);
		return runPush(single, true);
	};
	const menu = (kind: "push" | "pull") => {
		const pulling = kind === "pull";
		const active = pulling ? pull : push;
		return <Dropdown trigger={["click"]} placement="bottomRight" disabled={locked}
			menu={{items: [
				...targets.map((item, index) => ({key: String(index), label: item.ref,
					icon: item.ref === active?.ref ? <CheckOutlined/> : undefined,
					disabled: !ready || !canUse(item), onClick: () => open(kind, item)})),
				{type:"divider"},
				...(pulling ? [
					{key:"fetch", label:"抓取所有远端", icon:<CloudDownloadOutlined/>, onClick:fetchAll},
					{key:"track", label:"设置上游分支", onClick:openSettings}
				] : [
					{key:"many", label:"推送到多个远端…", disabled:!ready || targets.length < 2, onClick:() => open("many")},
					{key:"default", label:"设置默认推送目标…", disabled:!ready, onClick:() => open("default", push)}
				])
			]}}>
			<Button className="git-transfer-more" aria-label={pulling ? "选择拉取来源" : "选择推送目标"} icon={<DownOutlined/>}/>
		</Dropdown>;
	};
	const submitted = results.size > 0;
	const branchChoices = single ? Array.from(new Set([
		...targets.filter(t => t.name === single.name).map(t => t.branch),
		...state.branches.filter(b => b.remote === single.name).map(b => b.branch)
	])) : [];
	return <>
		<Space.Compact>
			<Button className="git-remote-pull" icon={<ArrowDownOutlined/>} title={pullHint} aria-label="拉取" aria-description={pullHint}
				disabled={locked} loading={busy === "pull" || busy === "fetchAll"}
				onClick={() => pull && canUse(pull) && ready ? runPull(pull, false) : submit("fetchAll", {setup:true}, "已刷新远端，请设置可用的上游分支")}>
				<span className="git-remote-action">拉取</span>{counts && counter(counts.behind)}
			</Button>
			{menu("pull")}
		</Space.Compact>
		<Space.Compact>
			<Popconfirm key={push?.ref} disabled={locked || !push} placement="bottomRight"
				styles={{root: {maxWidth: "min(420px, 95vw)", overflowWrap: "anywhere"}}}
				title={"推送 " + current + " 到 " + push?.ref + "？"} description={<div>
					{push?.url}<br/>本地提交 {head.slice(0, 10)}{linkAfterPush && "，推送后设置上游"}。
					{push && !push.cached && <div>本地未记录该远端分支，首次推送会尝试创建它。</div>}
				</div>} okText="确认推送" cancelText="取消" onConfirm={() => push && runPush(push, !linkAfterPush && push.ref !== upstream)}>
				<Button className="git-remote-push" icon={<ArrowUpOutlined/>} title={pushHint} aria-label="推送" aria-description={pushHint}
					disabled={locked || !ready || !push || !canUse(push)} loading={busy === "push"}>
					<span className="git-remote-action">推送</span>{counts && push?.ref === upstream && counter(counts.ahead)}
				</Button>
			</Popconfirm>
			{menu("push")}
		</Space.Compact>
		<Modal title={mode === "default" ? "设置默认推送目标" : selection ? "推送到多个远端" : mode === "pull" ? "临时拉取" : "临时推送"}
			destroyOnHidden open={!!mode} cancelButtonProps={{disabled:!!busy}} onCancel={() => {if (!busy) setMode(undefined);}} closable={!busy} mask={{closable: !busy}} keyboard={!busy}
			onOk={confirm} okButtonProps={{disabled: locked || !single || !chosen.every(canUse)}}
			okText={mode === "default" ? "保存" : mode === "pull" ? "确认拉取" : "确认推送"} cancelText="取消"
			footer={submitted ? <Button disabled={!!busy} onClick={() => setMode(undefined)}>关闭</Button> : undefined}>
			<Flex vertical gap={12} style={{overflowWrap:"anywhere"}}>
				<Typography.Text>本地分支 <strong>{current}</strong> · {head.slice(0, 10)}</Typography.Text>
				{selection ? targets.map(item => {
					const result = results.get(item.ref);
					const checked = chosen.some(t => t.ref === item.ref);
					const authNeeded = !result?.success && result?.message.includes("认证失败") && item.url && /^https?:\/\//.test(item.url);
					if (submitted && !checked) return null;
					return <div key={item.ref}>
						<Flex align="center" gap={8}>
							<Checkbox checked={checked} disabled={submitted || locked || !canUse(item)}
								onChange={e => setChosen(e.target.checked ? [...chosen,item] : chosen.filter(t => t.ref !== item.ref))}>{item.ref}</Checkbox>
							{!item.cached && <Tag>可能新建</Tag>}
							{result && <Tag color={result.success ? "success" : "error"}>{result.success ? "成功" : "失败"}</Tag>}
							{result && !result.success && !authNeeded && <Button size="small" disabled={locked} onClick={() => pushMany([item], report)}>重试</Button>}
						</Flex>
						<Typography.Text type="secondary">{item.url || "地址不受支持"}</Typography.Text>
						{result && !result.success && <div style={{whiteSpace:"pre-wrap", color:token.colorError}}>{result.message}</div>}
						{authNeeded && item.url && <CredentialsForm key={item.url} url={item.url} label="重试推送" canSave={false}
							busy={busy} onRun={credentials => pushMany([item], report, credentials)}/>}
					</div>;
				}) : <>
					{mode === "default" ? <Select value={single?.name} placeholder="选择远端"
						options={targets.map(item => ({label:item.ref, value:item.name, disabled:!canUse(item)}))}
						onChange={value => setChosen(targets.filter(item => item.name === value))}/> :
						single && <Select showSearch aria-label="选择远端分支" value={single.branch}
							options={branchChoices.map(name => ({value:name, label:single.name + "/" + name}))}
							onChange={branch => setChosen([{...single, branch, ref:single.name + "/" + branch,
								cached:state.branches.some(b => b.remote === single.name && b.branch === branch)}])}/>}
					<Typography.Text type="secondary">{single?.url}</Typography.Text>
				</>}
				<Alert type="info" showIcon title={mode === "pull" ? "刷新所有远端，只快进当前分支，不更改上游。" :
					mode === "default" ? "仅设置当前分支的推送远端，不更改拉取来源。" :
					"只推送所示提交，不更改上游。目标分支不存在时会尝试创建，已成功的推送不会回滚。"}/>
			</Flex>
		</Modal>
	</>;
}
