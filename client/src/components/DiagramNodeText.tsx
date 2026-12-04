import {useEffect, useRef, useState, type ComponentRef} from "react";
import {Input} from "antd";
import {newDiagramId} from "../../../shared/diagram.ts";
import {MIND_MAP_COMMENT_LIMIT, MIND_MAP_LABEL_LIMIT, type MindMapComment} from "../../../shared/mindMap.ts";

export type TopicField = "label" | "comment";
export type TopicEdit = {id: string; field: TopicField; commentId?: string};
export type TopicTextData = {
	label: string;
	comments?: MindMapComment[];
	showComments: boolean;
	editing?: TopicEdit;
	onEdit: (id: string, field?: TopicField, commentId?: string) => void;
	onSave: (edit: TopicEdit, text: string) => void;
	onCancel: (edit: TopicEdit) => void;
};

function TopicEditor({data, edit, initialText}: {data: TopicTextData; edit: TopicEdit; initialText: string}) {
	const finished = useRef(false);
	const inputRef = useRef<ComponentRef<typeof Input.TextArea>>(null);
	const [text, setText] = useState(initialText);
	const title = edit.field === "label";
	useEffect(() => {
		let frame: number;
		let attempts = 20;
		const focusEditor = () => {
			const editor = inputRef.current?.resizableTextArea?.textArea;
			if (editor === document.activeElement) return;
			if (editor && getComputedStyle(editor).visibility === "visible") {
				inputRef.current?.focus({cursor: "all", preventScroll: true});
			}
			// React Flow keeps a new node hidden until its dimensions are available.
			if (editor !== document.activeElement && --attempts) frame = requestAnimationFrame(focusEditor);
		};
		frame = requestAnimationFrame(focusEditor);
		return () => cancelAnimationFrame(frame);
	}, []);
	const save = () => {
		if (finished.current) return;
		finished.current = true;
		data.onSave(edit, text);
	};

	return (
		<div className="mind-map-topic-editor nodrag nopan nowheel"
			onDoubleClick={(event) => event.stopPropagation()}
			onBlur={save}
			onKeyDown={(event) => {
				if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
				event.stopPropagation();
				finished.current = true;
				data.onCancel(edit);
			}}>
			<Input.TextArea ref={inputRef} aria-label={title ? "节点标题" : "节点评论"} size="small"
				value={text} onChange={(event) => setText(event.target.value)}
				autoSize={{minRows: 2, maxRows: 10}} maxLength={title ? MIND_MAP_LABEL_LIMIT : MIND_MAP_COMMENT_LIMIT} />
		</div>
	);
}

function TopicTitleText({text}: {text: string}) {
	return <span className={`mind-map-node-text${/[\r\n]/.test(text) ? " has-line-break" : ""}`}>{text}</span>;
}

export function DiagramNodeText({id, data}: {id: string; data: TopicTextData}) {
	const {editing, comments, showComments} = data;
	const commentEdit = editing?.field === "comment" ? editing : undefined;
	return (
		<>
			{editing?.field === "label" ? <TopicEditor data={data} edit={editing} initialText={data.label} /> : (
				<div className="mind-map-label"><TopicTitleText text={data.label} /></div>
			)}
			{comments?.map((comment) => {
				if (commentEdit?.commentId === comment.id) {
					return <TopicEditor key={comment.id} data={data} edit={commentEdit} initialText={comment.text} />;
				}
				if (!showComments) return null;
				return (
					<div key={comment.id} className="mind-map-comment" onDoubleClick={(event) => {
						event.stopPropagation();
						data.onEdit(id, "comment", comment.id);
					}}><span className="mind-map-node-text">{comment.text}</span></div>
				);
			})}
			{commentEdit && commentEdit.commentId === undefined && <TopicEditor data={data} edit={commentEdit} initialText="" />}
		</>
	);
}

export function editDiagramNodes<T extends {id: string; label: string; comments?: MindMapComment[]}>(
	nodes: T[], {id, field, commentId}: TopicEdit, value: string, appended?: MindMapComment
): T[] {
	let changed = false;
	const next = nodes.map((node) => {
		if (node.id !== id) return node;
		if (field === "label") {
			if (!value || value === node.label) return node;
			changed = true;
			return {...node, label: value};
		}
		const comments = node.comments ?? [];
		if (appended) {
			changed = true;
			return {...node, comments: [...comments, appended]};
		}
		const previous = comments.find((comment) => comment.id === commentId);
		if (!previous || previous.text === value) return node;
		const nextComments = value
			? comments.map((comment) => comment === previous ? {...comment, text: value} : comment)
			: comments.filter((comment) => comment !== previous);
		changed = true;
		return {...node, comments: nextComments.length ? nextComments : undefined};
	});
	return changed ? next : nodes;
}

export function newDiagramComment({field, commentId}: TopicEdit, value: string): MindMapComment | undefined {
	if (field === "comment" && commentId === undefined && value) return {id: newDiagramId(), text: value};
}
