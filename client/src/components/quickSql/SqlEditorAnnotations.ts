import {StateEffect, StateField} from "@codemirror/state";
import {Decoration, EditorView, GutterMarker, gutter} from "@codemirror/view";
import type {DatabaseSqlDiagnostic} from "../../../../shared/databaseManager.ts";

export type SqlEditorAnnotations = {
	diagnostics: readonly DatabaseSqlDiagnostic[];
	statement?: {from: number; status: "running" | "error"; message?: string};
};

export const setSqlEditorAnnotations = StateEffect.define<SqlEditorAnnotations>();

const annotationField = StateField.define<SqlEditorAnnotations>({
	create: () => ({diagnostics: []}),
	update: (value, transaction) => {
		const effect = transaction.effects.find((item) => item.is(setSqlEditorAnnotations));
		if (effect) return effect.value;
		return transaction.docChanged ? {diagnostics: []} : value;
	}
});

class StatementMarker extends GutterMarker {
	readonly status: "running" | "error" | "spacer";
	readonly message?: string;

	constructor(status: StatementMarker["status"], message?: string) {
		super();
		this.status = status;
		this.message = message;
	}

	eq(other: StatementMarker): boolean {
		return this.status === other.status && this.message === other.message;
	}

	toDOM(view: EditorView): HTMLElement {
		const icon = view.dom.ownerDocument.createElement("span");
		icon.className = `database-sql-statement-marker is-${this.status}`;
		if (this.status !== "spacer") {
			const label = this.status === "running" ? "正在执行此语句" : this.message ?? "语句执行失败";
			icon.title = label;
			icon.setAttribute("aria-label", label);
			icon.setAttribute("role", "img");
		}
		if (this.status === "error") icon.textContent = "!";
		return icon;
	}
}

const spacer = new StatementMarker("spacer");

export const sqlEditorAnnotations = [
	annotationField,
	EditorView.decorations.compute([annotationField, "doc"], (state) => {
		const {diagnostics} = state.field(annotationField);
		return Decoration.set(diagnostics.filter(({from, to}) => from >= 0 && to <= state.doc.length && from < to).map(
			({from, to, message}) => Decoration.mark({class: "database-sql-diagnostic", attributes: {title: message}}).range(from, to)
		), true);
	}),
	gutter({
		class: "database-sql-execution-gutter",
		initialSpacer: () => spacer,
		lineMarker: (view, line) => {
			const {statement} = view.state.field(annotationField);
			if (!statement || statement.from < 0 || statement.from > view.state.doc.length ||
				view.state.doc.lineAt(statement.from).from !== line.from) return null;
			return new StatementMarker(statement.status, statement.message);
		},
		lineMarkerChange: (update) => update.docChanged || update.startState.field(annotationField) !== update.state.field(annotationField)
	})
];
