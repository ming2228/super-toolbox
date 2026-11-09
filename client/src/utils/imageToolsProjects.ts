import {
	addImageLayers, createDocumentHistory, createImageDocument, endHistoryGroup,
	updateCanvas, validCanvasSize, type DocumentHistory, type ImageLayer
} from "./imageToolsDocument.ts";
import type {ExportFormat,TrimSides} from "./imageToolsTypes.ts";
import {DEFAULT_EXPORT_TRIM_SIDES} from "./imageToolsExport.ts";

export type ImageProjectExportSettings = {
	format: ExportFormat; quality: number; exportName: string;
	jpegMatte: string; trimTransparent: boolean;
	trimTransparentSides: TrimSides;
};
export type ImageProject = ImageProjectExportSettings & {
	id: string; name: string; history: DocumentHistory; lockAspect: boolean;
};
export type ImageWorkspace = {projects: ImageProject[]; activeId: string | null};

export function createImageWorkspace(): ImageWorkspace {
	return {projects: [], activeId: null};
}

export function createCanvasProject(id: string, name: string, width: number, height: number, background: string | null): ImageProject {
	if (!validCanvasSize(width, height)) throw new Error("画布单边最多 16384 像素，总像素最多 3200 万");
	const document = updateCanvas(createImageDocument(), {width, height, background});
	return {id, name, history: createDocumentHistory(document), format: "png", quality: 95, exportName: name,
		jpegMatte: "#ffffff", trimTransparent: false, trimTransparentSides:{...DEFAULT_EXPORT_TRIM_SIDES}, lockAspect: true};
}

export function createQuickImportProjects(layers: ImageLayer[]): ImageProject[] {
	return layers.map(layer => ({
		...createCanvasProject(layer.id, layer.name, layer.source.width, layer.source.height, null),
		history: createDocumentHistory(addImageLayers(createImageDocument(), [layer]))
	}));
}

export function appendImageProjects(workspace: ImageWorkspace, projects: ImageProject[]): ImageWorkspace {
	if (!projects.length) return workspace;
	return {...workspace, projects: [...workspace.projects, ...projects], activeId: projects[0].id};
}

export function selectImageProject(workspace: ImageWorkspace, id: string): ImageWorkspace {
	if (workspace.activeId === id || !workspace.projects.some(project => project.id === id)) return workspace;
	return {...workspace, activeId: id, projects: workspace.projects.map(project =>
		project.id === workspace.activeId ? {...project, history: endHistoryGroup(project.history)} : project)};
}

/** Always update by project id, including when an import finishes after switching. */
export function updateImageProject(workspace: ImageWorkspace, id: string, update: (project: ImageProject) => ImageProject): ImageWorkspace {
	let changed = false;
	const projects = workspace.projects.map(project => {
		if (project.id !== id) return project;
		const next = update(project);
		if (next !== project) changed = true;
		return next;
	});
	return changed ? {...workspace, projects} : workspace;
}
