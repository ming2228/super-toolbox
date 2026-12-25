import {useEffect, useState} from "react";
import {Alert, App, Button, Card, Collapse, Flex, Input, Segmented, Switch, Tag, Typography} from "antd";
import {CameraOutlined, CheckOutlined, EditOutlined, ReloadOutlined} from "@ant-design/icons";
import {WatermarkSettings} from "../watermark";
import {defaults, keyLabel, readKey, request, settings, type Preferences} from "./api";

const options = [
	["smart","智能识别窗口和控件","悬停预选，识别不到时拖动框选"],
	["magnifier","显示放大镜","框选前查看光标附近的像素"],
	["remember","记住标注参数","保留画笔颜色、粗细和马赛克参数"],
	["autoMark","自动添加水印","仅添加到截图，不影响客户端界面"]
] as const;
const {Text} = Typography;

export default function CaptureSettings() {
	const {message} = App.useApp();
	const [prefs,setPrefs]=useState<Preferences>();
	const [shortcut,setShortcut]=useState(defaults.shortcut);
	const [enabled,setEnabled]=useState(true);
	const [listening,listen]=useState(false);
	const [busy,setBusy]=useState("");
	const [error,report]=useState("");
	const mac=!!window.toolboxCapture?.mac;

	useEffect(()=>{
		void settings().then(value=>{
			setPrefs(value);
			setShortcut(value.shortcut);
			setEnabled(value.enabled);
		}).catch(e=>report(e.message));
	},[]);
	if(!prefs)return error?<Alert type="warning" title={error}/>:<Card loading/>;
	const dirty=enabled!==prefs.enabled || shortcut!==prefs.shortcut;
	async function save(hotkey:boolean,reset=false) {
		if(!prefs || busy)return;
		const {smart,magnifier,remember,format,autoMark,directory,watermark}=prefs;
		const patch=hotkey?(reset?{enabled:true,shortcut:window.toolboxCapture?.defaultShortcut ?? defaults.shortcut}:{enabled,shortcut})
			:{smart,magnifier,remember,format,autoMark,directory:directory.trim(),watermark,...(!remember?{tools:{}}:{})};
		setBusy(hotkey?"shortcut":"preferences");
		report("");
		listen(false);
		try{
			const result=await settings("update",patch);
			setPrefs(hotkey?{...prefs,enabled:result.enabled,shortcut:result.shortcut,error:result.error}:result);
			if(hotkey) {setEnabled(result.enabled);setShortcut(result.shortcut);}
			message.success(hotkey?"快捷键已生效":"截图设置已保存");
		}catch(e){report(String(e instanceof Error?e.message:e));}
		finally{setBusy("");}
	}
	return <>
		<Card title="快捷键管理" extra={<Tag>当前设备</Tag>}>
			<Flex vertical gap={12}>
				<Text type="secondary">系统级快捷键在托盘运行期间仍然生效，切换所连接的服务器不会改变本机配置。</Text>
				<Flex align="center" wrap gap={14}>
					<CameraOutlined/><Text strong>截图</Text>
					<Button icon={<EditOutlined/>} type={listening?"primary":"default"} disabled={!!busy}
						aria-label="修改截图快捷键" onClick={()=>listen(true)} onBlur={()=>listen(false)}
						onKeyDown={e=>{
							if(!listening)return;
							e.stopPropagation(); e.preventDefault();
							if(e.key==="Escape"){listen(false);return;}
							if(["Shift","Control","Alt","Meta"].includes(e.key))return;
							const value=readKey(e);
							if(!value || /^(Ctrl|Meta)\+(Shift\+)?(W|T|N|Q|C|V|X|A|Z|S)$/.test(value)){
								message.warning("请选择其他组合键，避免占用系统或编辑快捷键");
								return;
							}
							setShortcut(value);listen(false);report("");
						}}>
						{listening?"请按下组合键，Esc 取消":keyLabel(shortcut,mac)}
					</Button>
					<Switch aria-label="启用截图快捷键" checked={enabled} disabled={!!busy} onChange={setEnabled}/>
					<Button type="link" disabled={!!busy} onClick={()=>void save(true,true)}>恢复默认</Button>
					<Button type="primary" style={{marginInlineStart:"auto"}} loading={busy==="shortcut"}
						disabled={busy==="preferences" || (!dirty && !prefs.error && !error)} onClick={()=>void save(true)}>保存快捷键</Button>
				</Flex>
				{(prefs.error||error)&&<Alert type="warning" showIcon title={error||prefs.error}/>}
			</Flex>
		</Card>
		<Card title="截图设置" extra={<Button icon={<CameraOutlined/>} onClick={()=>void request("start").catch(e=>message.error(e.message))}>立即截图</Button>}>
			<Flex vertical gap={16}>
				<Flex gap={20} wrap>
					{options.map(([field,label,hint])=><Flex key={field} align="center" gap={12} style={{flex:"1 1 340px"}}>
						<Switch aria-label={label} checked={prefs[field]} disabled={!!busy} onChange={v=>setPrefs({...prefs,[field]:v})}/>
						<Flex vertical><Text>{label}</Text><Text type="secondary">{hint}</Text></Flex>
					</Flex>)}
				</Flex>
				<Flex wrap align="center" gap={12}>
					<Text>保存格式</Text>
					<Segmented<Preferences["format"]> options={[{value:"png",label:"PNG"},{value:"jpeg",label:"JPEG"}]} value={prefs.format}
						onChange={format=>setPrefs({...prefs,format})}/>
					<Input style={{flex:"1 1 300px"}} aria-label="截图保存目录" value={prefs.directory} allowClear
						placeholder="本机保存目录，留空则每次选择保存位置" onChange={e=>setPrefs({...prefs,directory:e.target.value})}/>
				</Flex>
				<Collapse size="small" items={[{key:"watermark",label:"截图水印 · "+({off:"关闭",visible:"明水印",hidden:"隐形水印",both:"双重水印"})[prefs.watermark.mode],
					children:<div style={{maxWidth:600}}><WatermarkSettings value={prefs.watermark} onChange={watermark=>setPrefs({...prefs,watermark})}/></div>}]}/>
				{prefs.autoMark && prefs.watermark.mode==="off" && <Text type="warning">请展开截图水印，选择模式并填写内容。</Text>}
				<Flex gap={10} justify="flex-end">
					<Button icon={<ReloadOutlined/>} disabled={!!busy} onClick={()=>setPrefs({...defaults,shortcut:prefs.shortcut,enabled:prefs.enabled,error:prefs.error})}>重置截图选项</Button>
					<Button icon={<CheckOutlined/>} type="primary" loading={busy==="preferences"} disabled={busy==="shortcut"} onClick={()=>void save(false)}>保存截图设置</Button>
				</Flex>
			</Flex>
		</Card>
	</>;
}
