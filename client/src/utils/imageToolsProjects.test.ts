import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {addImageLayers, commitDocument, createImageLayer, patchLayer, undoDocument} from "./imageToolsDocument.ts";
import {
	createImageWorkspace, createCanvasProject, createQuickImportProjects,
	appendImageProjects, selectImageProject, updateImageProject
} from "./imageToolsProjects.ts";

const source=(width:number,height:number)=>({width,height,data:new Uint8ClampedArray(width*height*4)});
const image=(id:string,width=100,height=100)=>createImageLayer(id,`${id}.png`,"png",source(width,height));

describe("image editing projects",()=>{
	it("starts with no project or default canvas",()=>{
		assert.deepEqual(createImageWorkspace(),{projects:[],activeId:null});
	});
	it("creates a fixed canvas that imports cannot resize",()=>{
		const project=createCanvasProject("p","新画布",200,300,null);
		assert.equal(project.jpegMatte,"#ffffff");
		assert.equal(project.trimTransparent,false);
		assert.deepEqual(project.trimTransparentSides,{top:true,bottom:true,left:true,right:true});
		const doc=addImageLayers(project.history.present,[image("a")]);
		assert.equal(doc.canvas.width,200);assert.equal(doc.canvas.height,300);
		assert.deepEqual(doc.layers[0].frame,{x:50,y:100,width:100,height:100});
		assert.equal(project.history.past.length,0);
	});
	it("quick imports each image as its own project at its own source dimensions",()=>{
		const layers=[image("a",100,80),image("b",200,300)];
		const projects=createQuickImportProjects(layers);
		assert.equal(projects.length,2);
		assert.deepEqual(projects.map(p=>[p.name,p.history.present.canvas.width,p.history.present.canvas.height,p.history.present.layers.length]),[["a.png",100,80,1],["b.png",200,300,1]]);
		assert.equal(projects[0].history.present.layers[0].source,layers[0].source);
		assert.deepEqual(projects[0].history.present.layers[0].frame,{x:0,y:0,width:100,height:80});
		assert.notEqual(projects[0].id,projects[1].id);
	});
	it("appends projects, selects the first new one, and retains earlier projects",()=>{
		const existing=createCanvasProject("p","已有画布",200,200,null);
		const workspace=appendImageProjects(appendImageProjects(createImageWorkspace(),[existing]),createQuickImportProjects([image("a"),image("b")]));
		assert.equal(workspace.projects.length,3);
		assert.equal(workspace.projects[0],existing);
		assert.equal(workspace.activeId,workspace.projects[1].id);
		assert.equal(appendImageProjects(workspace,[]),workspace);
	});
	it("keeps each project's editing history and export settings isolated when switching",()=>{
		let workspace=appendImageProjects(createImageWorkspace(),createQuickImportProjects([image("a"),image("b")]));
		const [a,b]=workspace.projects;
		workspace=updateImageProject(workspace,a.id,p=>({...p,exportName:"a-output",format:"jpeg",quality:70,jpegMatte:"#ff0000",trimTransparent:true,trimTransparentSides:{top:true,bottom:false,left:false,right:false},history:commitDocument(p.history,patchLayer(p.history.present,"a",{visible:false}))}));
		workspace=selectImageProject(workspace,b.id);
		workspace=updateImageProject(workspace,b.id,p=>({...p,history:commitDocument(p.history,patchLayer(p.history.present,"b",{frame:{x:10,y:20,width:100,height:100}}))}));
		workspace=updateImageProject(workspace,b.id,p=>({...p,history:undoDocument(p.history)}));
		workspace=selectImageProject(workspace,a.id);
		const restored=workspace.projects.find(p=>p.id===a.id)!;
		assert.equal(restored.history.present.layers[0].visible,false);
		assert.equal(restored.history.past.length,1);
		assert.equal(restored.exportName,"a-output");assert.equal(restored.format,"jpeg");assert.equal(restored.quality,70);
		assert.equal(restored.jpegMatte,"#ff0000");assert.equal(restored.trimTransparent,true);
		assert.deepEqual(restored.trimTransparentSides,{top:true,bottom:false,left:false,right:false});
		assert.deepEqual(workspace.projects[1].trimTransparentSides,{top:true,bottom:true,left:true,right:true});
		assert.equal(workspace.projects[1].jpegMatte,"#ffffff");assert.equal(workspace.projects[1].trimTransparent,false);
		assert.equal(workspace.projects[1].history.present.layers[0].frame.x,0);
		assert.equal(workspace.projects[1].history.future.length,1);
	});
	it("routes a completed asynchronous import to the originating project after selection changes",()=>{
		let workspace=appendImageProjects(createImageWorkspace(),[createCanvasProject("a","A",200,200,null),createCanvasProject("b","B",300,300,null)]);
		workspace=selectImageProject(workspace,"b");
		workspace=updateImageProject(workspace,"a",p=>({...p,history:commitDocument(p.history,addImageLayers(p.history.present,[image("late")]))}));
		assert.equal(workspace.activeId,"b");
		assert.equal(workspace.projects[0].history.present.layers[0].id,"late");
		assert.equal(workspace.projects[1].history.present.layers.length,0);
		assert.equal(workspace.projects[0].history.present.canvas.width,200);
	});
	it("rejects invalid canvas sizes without adding a project",()=>{
		assert.throws(()=>createCanvasProject("a","A",0,100,null));
		const workspace=createImageWorkspace();
		assert.equal(selectImageProject(workspace,"missing"),workspace);
		assert.equal(updateImageProject(workspace,"missing",p=>p),workspace);
	});
});
