# Image Layer Canvas Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement task by task. User requested direct implementation; do not commit or push.

**Goal:** 实现多图层画布、图片裁剪弹窗和文档撤销/重做。
**Architecture:** 纯函数文档模型记录画布和图层；源像素共享；原图处理管线输出图片，Canvas 负责图层合成。页面拆分为编辑器、裁剪弹窗与模型。
**Tech Stack:** React 19 / TypeScript / Ant Design 6 / Canvas / existing Worker.
**Spec:** 2026-11-07-image-layer-canvas-design.md

## Global Constraints
- 不新增依赖，不修改项目规则，不提交推送；过程文档保存项目根目录。
- 画布尺寸和图片尺寸独立，裁剪只改变图片。
- 预览与导出使用相同图层次序和位置；源图不被历史拷贝。

## Review Focus
- 全隐藏/删除全部图层后画布可用，且可撤销恢复。
- 异步导入、切换选择和裁剪计算不会把结果应用到错误图层。
- 缩放后的预览坐标与原始画布像素保持一致。
- 连续拖动/滑杆只记一步，撤销后新编辑清空重做。
- 透明背景和半透明图片正确合成，预览标记不进入导出。

## Task 1: 文档模型、历史与几何
**Files:** `client/src/utils/imageToolsDocument.ts`, `client/src/utils/imageToolsDocument.test.ts`
**Interfaces:** `ImageDocument`, `ImageLayer`, `LayerFrame`, `DocumentHistory`; create/add/update/remove/reorder/select layer; commit/undo/redo; hitTest/resize geometry.
- [x] 先写测试：100×100→200×200、初始化、层级/隐藏/删除、历史分支/限制/源引用、反向缩放/命中。
- [x] 运行 `node --import tsx --test client/src/utils/imageToolsDocument.test.ts` 确认失败。
- [x] 实现模型和历史，运行相同测试确认通过。

## Task 2: 多图层编辑界面与裁剪弹窗
**Files:** `client/src/pages/ImageToolsPage.tsx`, `client/src/components/imageTools/ImageCanvasEditor.tsx`, `ImageCropModal.tsx`, `imageToolsRender.ts`, `client/src/App.css`
**Interfaces:** 消费 Task 1 文档/图层/历史；图层通过现有 `applyImageOps` 计算，渲染/导出共享合成函数。
- [x] 添加合成边界测试：背景/层级/透明/输出尺寸与裁剪草稿。
- [x] 实现画布/图层面板、选中层控制、拖拽/缩放、预览缓存、快捷键。
- [x] 实现独立裁剪弹窗、应用/取消与导出合成。
- [x] 运行图片相关测试与 `npm run build`。

## Task 3: 验证与交付
**Files:** `docs/README.md`, `2026-11-07-image-layer-canvas-task.md`
- [x] 更新功能说明，执行全量测试与浏览器交互验证。
- [x] 独立代码审查并修正重要问题，复查最终差异。
- [x] 记录实际结果与限制，不自动提交。
