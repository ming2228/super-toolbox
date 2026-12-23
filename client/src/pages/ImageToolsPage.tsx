import {randomId} from "../utils/randomId.ts";
import {useCallback, useEffect, useRef, useState} from "react";
import {Alert, Button, ColorPicker, Flex, Input, InputNumber, Modal, Segmented, Typography, message} from "antd";
import ImageBatchPanel from "../components/imageTools/ImageBatchPanel.tsx";
import ImageWatermarkPanel from "../components/watermark/ImageWatermarkPanel.tsx";
import {FileImageOutlined, PlusOutlined, UploadOutlined} from "@ant-design/icons";
import ImageProjectEditor from "../components/imageTools/ImageProjectEditor.tsx";
import {useImageCompute} from "../components/imageTools/useImageCompute.ts";
import {createImageLayer, validCanvasSize, MAX_IMAGE_EDGE} from "../utils/imageToolsDocument.ts";
import {decodeImageFile} from "../utils/imageToolsDecode.ts";
import {
	appendImageProjects, createCanvasProject, createImageWorkspace, createQuickImportProjects,
	selectImageProject, updateImageProject, type ImageProject
} from "../utils/imageToolsProjects.ts";

const ACCEPT = "image/jpeg,image/png,image/webp,image/gif,image/bmp,image/tiff,.jpg,.jpeg,.png,.webp,.gif,.bmp,.tif,.tiff";

export default function ImageToolsPage() {
	const [mode,setMode]=useState<'single'|'batch'|'watermark'|'analyze'>('single');
	const [workspace, setWorkspace] = useState(createImageWorkspace);
	const [creating, setCreating] = useState(false);
	const [quickImporting, setQuickImporting] = useState(false);
	const [name, setName] = useState("");
	const [width, setWidth] = useState<number | null>(800);
	const [height, setHeight] = useState<number | null>(600);
	const [background, setBackground] = useState<string | null>(null);
	const quickInput = useRef<HTMLInputElement>(null);
	const importBusy = useRef(false);
	const mounted = useRef(true);
	const {apply, error} = useImageCompute();
	const active = workspace.projects.find(project => project.id === workspace.activeId);
	useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);

	const updateProject = useCallback((id: string, update: (project: ImageProject) => ImageProject) => {
		setWorkspace(current => updateImageProject(current, id, update));
	}, []);

	const quickImport = async (files: File[]) => {
		if (!files.length || importBusy.current) return;
		importBusy.current = true; setQuickImporting(true);
		const layers = [];
		try {
			for (const file of files) {
				const result = await decodeImageFile(file);
				if (!mounted.current) return;
				if (!result.ok) {message.error(`${file.name}：${result.message}`); continue;}
				if (!validCanvasSize(result.buffer.width, result.buffer.height)) {
					message.error(`${file.name}：图片单边最多 16384 像素，总像素最多 3200 万`); continue;
				}
				layers.push(createImageLayer(randomId(), file.name, result.kind, result.buffer));
			}
			if (layers.length) {
				const projects = createQuickImportProjects(layers);
				setWorkspace(current => appendImageProjects(current, projects));
			}
		} finally {importBusy.current = false; if (mounted.current) setQuickImporting(false);}
	};

	const createCanvas = () => {
		if (width == null || height == null || !validCanvasSize(width, height)) {
			message.warning("请填写有效的画布尺寸：单边最多 16384 像素，总像素最多 3200 万"); return;
		}
		const project = createCanvasProject(randomId(), name.trim() || `未命名画布 ${workspace.projects.length + 1}`, width, height, background);
		setWorkspace(current => appendImageProjects(current, [project]));
		setCreating(false);
	};

	return <Flex vertical className="image-tools-mode-page" gap={12}>
	 <Segmented<typeof mode> aria-label="图片处理模式" options={[
		{value:'single',label:'单图编辑'}, {value:'batch',label:'批量处理'},
		{value:'watermark',label:'添加水印'}, {value:'analyze',label:'水印解析'}
	 ]} value={mode} onChange={setMode}/>
	 <div className="image-tools-mode-content" style={{display:mode==='single'?'flex':'none'}}>
	 <Flex className="image-tools-page image-tools-projects-page" gap={12}>
		<Flex vertical className="image-tools-left image-tools-project-list-panel" gap={12}>
			<Button block icon={<PlusOutlined/>} onClick={() => {setName("");setWidth(800);setHeight(600);setBackground(null);setCreating(true);}}>创建画布</Button>
			<Button block icon={<UploadOutlined/>} loading={quickImporting} onClick={() => quickInput.current?.click()}>快速导入</Button>
			<input ref={quickInput} type="file" multiple accept={ACCEPT} hidden onChange={event => {
				if (event.target.files) void quickImport(Array.from(event.target.files));
				event.target.value = "";
			}}/>
			{workspace.projects.length > 0 && <>
				<Flex justify="space-between" align="center" className="image-tools-project-list-heading"><Typography.Text strong>项目列表</Typography.Text><Typography.Text type="secondary">{workspace.projects.length}</Typography.Text></Flex>
				<div className="image-tools-project-list">
					{workspace.projects.map(project => <button type="button" key={project.id}
						className={`image-tools-project-entry${project.id === workspace.activeId ? " active" : ""}`}
						aria-label={`编辑项目 ${project.name}`} aria-pressed={project.id === workspace.activeId}
						onClick={() => setWorkspace(current => selectImageProject(current, project.id))}>
						<FileImageOutlined/>
						<span className="image-tools-project-entry-text"><span title={project.name}>{project.name}</span>
							<small>{project.history.present.canvas.width} × {project.history.present.canvas.height} · {project.history.present.layers.length} 个图层</small>
						</span>
					</button>)}
				</div>
			</>}
		</Flex>
		<Flex vertical flex={1} className="image-tools-project-main" gap={12}>
			{error && <Alert type="error" title={error} showIcon/>}
			{active ? <ImageProjectEditor key={active.id} project={active} apply={apply} shortcutsEnabled={!creating && mode==='single'} onUpdate={updateProject}/> :
				<div className="image-tools-start"><FileImageOutlined/><Typography.Title level={4}>开始图片编辑</Typography.Title>
					<Typography.Paragraph type="secondary">创建指定尺寸的画布，或快速导入图片。</Typography.Paragraph>
					<Typography.Text type="secondary">快速导入时，每张图片都会创建一个独立项目。</Typography.Text>
				</div>}
		</Flex>
		<Modal title="创建画布" open={creating} okText="创建" cancelText="取消" onOk={createCanvas} onCancel={() => setCreating(false)} destroyOnHidden>
			<Flex vertical gap={16} style={{marginTop:16}}>
				<label className="image-tools-field"><span>项目名称</span><Input aria-label="项目名称" value={name} placeholder={`未命名画布 ${workspace.projects.length + 1}`} onChange={event => setName(event.target.value)} onPressEnter={createCanvas}/></label>
				<Flex gap={16}>
					<label className="image-tools-field"><span>画布宽度（像素）</span><InputNumber aria-label="新画布宽度" min={1} max={MAX_IMAGE_EDGE} precision={0} value={width} onChange={setWidth}/></label>
					<label className="image-tools-field"><span>画布高度（像素）</span><InputNumber aria-label="新画布高度" min={1} max={MAX_IMAGE_EDGE} precision={0} value={height} onChange={setHeight}/></label>
				</Flex>
				<Flex align="center" gap={6}><Typography.Text>背景色：</Typography.Text>
					<ColorPicker aria-label="新画布背景色" value={background ?? ""} allowClear
						showText={color=>color.toRgb().a===0 ? "透明" : color.toHexString()}
						onChange={color=>setBackground(color.cleared ? null : color.toRgbString())} onClear={()=>setBackground(null)}/>
				</Flex>
				<Typography.Text type="secondary">创建后导入图片只添加图层，不改变画布尺寸。</Typography.Text>
			</Flex>
		</Modal>
	 </Flex>
	 </div>
	 <div className="image-tools-mode-content" style={{display:mode==='batch'?'flex':'none'}}><ImageBatchPanel visible={mode==='batch'}/></div>
	 <div className="image-tools-mode-content" style={{display:mode==='watermark'||mode==='analyze'?'flex':'none'}}><ImageWatermarkPanel mode={mode}/></div>
	</Flex>;
}
