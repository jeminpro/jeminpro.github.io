// The text view: CodeMirror 6 with JSON colours, line numbers, folding,
// undo/redo and find (Ctrl+F). Colours come from CSS variables, so the light
// and dark themes and the tree share them.
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from "@codemirror/commands";
import { json } from "@codemirror/lang-json";
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorSelection, EditorState, StateEffect, StateField, Transaction } from "@codemirror/state";
import {
	Decoration,
	drawSelection,
	EditorView,
	highlightActiveLine,
	highlightActiveLineGutter,
	highlightSpecialChars,
	keymap,
	lineNumbers,
	placeholder,
	WidgetType,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";

const highlight = HighlightStyle.define([
	{ tag: tags.propertyName, color: "var(--jv-key)" },
	{ tag: tags.string, color: "var(--jv-str)" },
	{ tag: tags.number, color: "var(--jv-num)" },
	{ tag: tags.bool, color: "var(--jv-bool)" },
	{ tag: tags.null, color: "var(--jv-null)" },
	{ tag: [tags.brace, tags.squareBracket, tags.separator, tags.punctuation], color: "var(--text-muted)" },
	{ tag: tags.invalid, color: "var(--jv-bad)" },
]);

const theme = EditorView.theme({
	"&": { height: "100%", fontSize: "13.5px", backgroundColor: "transparent", color: "var(--text)" },
	".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.55" },
	".cm-content": { caretColor: "var(--brand)" },
	".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--brand)", borderLeftWidth: "2px" },
	"&.cm-focused": { outline: "none" },
	".cm-gutters": { backgroundColor: "var(--jv-gutter)", color: "var(--text-faint)", border: "none", borderRight: "1px solid var(--border)" },
	".cm-activeLine": { backgroundColor: "var(--jv-active-line)" },
	".cm-activeLineGutter": { backgroundColor: "var(--jv-active-line)", color: "var(--text-muted)" },
	"&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
		backgroundColor: "var(--jv-selection) !important",
	},
	".cm-selectionMatch": { backgroundColor: "var(--jv-match)" },
	".cm-matchingBracket": { backgroundColor: "var(--jv-match)", outline: "1px solid var(--border-strong)" },
	".cm-foldPlaceholder": { backgroundColor: "var(--bg-inset)", border: "1px solid var(--border)", color: "var(--text-muted)", padding: "0 0.4em" },
	".cm-placeholder": { color: "var(--text-faint)" },
	".cm-panels": { backgroundColor: "var(--bg-subtle)", color: "var(--text)" },
	".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
	".cm-searchMatch": { backgroundColor: "var(--jv-search)", outline: "1px solid var(--jv-search-edge)" },
	".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--jv-search-current)" },
	".cm-tooltip": { backgroundColor: "var(--bg-elevated)", border: "1px solid var(--border)", color: "var(--text)" },
	".cm-diagnostic-error": { borderLeftColor: "var(--jv-bad)" },
	".cm-diagnostic-warning": { borderLeftColor: "var(--jv-warn)" },
	".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy var(--jv-bad)", textUnderlineOffset: "3px" },
	".cm-lintRange-warning": { backgroundImage: "none", textDecoration: "underline wavy var(--jv-warn)", textUnderlineOffset: "3px" },
	".jv-fixed": { backgroundColor: "var(--jv-fixed)", borderRadius: "2px" },
	".jv-fixed-cut": { display: "inline-block", width: "2px", height: "1.1em", verticalAlign: "text-bottom", backgroundColor: "var(--jv-bad)" },
	".jv-linked": { backgroundColor: "var(--jv-linked)", borderRadius: "2px" },
});

// ---------- Marks: what Fix it changed, and the node selected in the tree ----------

class CutWidget extends WidgetType {
	toDOM() {
		const span = document.createElement("span");
		span.className = "jv-fixed-cut";
		span.title = "Removed here";
		return span;
	}
}

const setFixMarks = StateEffect.define();
const fixMarks = StateField.define({
	create: () => Decoration.none,
	update(marks, tr) {
		for (const e of tr.effects) if (e.is(setFixMarks)) return e.value;
		// Any other edit clears them: they describe the text just after the fix.
		return tr.docChanged ? Decoration.none : marks;
	},
	provide: (f) => EditorView.decorations.from(f),
});

const setLinked = StateEffect.define();
const linkedMark = StateField.define({
	create: () => Decoration.none,
	update(mark, tr) {
		for (const e of tr.effects) if (e.is(setLinked)) return e.value;
		return mark.map(tr.changes);
	},
	provide: (f) => EditorView.decorations.from(f),
});

/**
 * @param {HTMLElement} parent
 * @param {{
 *   onChange: () => void,
 *   onCursor: (offset: number) => void,
 *   onPasteIntoEmpty: (text: string) => void,
 *   keys: import("@codemirror/view").KeyBinding[],
 *   wrap: boolean,
 *   placeholderText: string,
 * }} options
 */
export function createEditor(parent, { onChange, onCursor, onPasteIntoEmpty, keys, wrap, placeholderText }) {
	const wrapping = new Compartment();
	let quiet = false;

	const view = new EditorView({
		parent,
		state: EditorState.create({
			doc: "",
			extensions: [
				lineNumbers(),
				highlightActiveLineGutter(),
				highlightSpecialChars(),
				history(),
				foldGutter({ openText: "▾", closedText: "▸" }),
				drawSelection(),
				EditorState.allowMultipleSelections.of(true),
				indentOnInput(),
				syntaxHighlighting(highlight),
				bracketMatching(),
				closeBrackets(),
				highlightActiveLine(),
				highlightSelectionMatches(),
				lintGutter(),
				json(),
				placeholder(placeholderText),
				fixMarks,
				linkedMark,
				theme,
				wrapping.of(wrap ? EditorView.lineWrapping : []),
				EditorState.tabSize.of(2),
				keymap.of([...keys, ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
				EditorView.contentAttributes.of({ "aria-label": "JSON text", spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
				EditorView.domEventHandlers({
					paste(event, v) {
						const text = event.clipboardData?.getData("text/plain");
						if (!text) return false;
						const { from, to } = v.state.selection.main;
						const all = v.state.doc.length === 0 || (from === 0 && to === v.state.doc.length);
						if (!all) return false;
						event.preventDefault();
						onPasteIntoEmpty(text);
						return true;
					},
				}),
				EditorView.updateListener.of((update) => {
					if (update.docChanged) {
						onChange();
					} else if (update.selectionSet && !quiet && update.view.hasFocus) {
						onCursor(update.state.selection.main.head);
					}
				}),
			],
		}),
	});

	return {
		view,
		text: () => view.state.doc.toString(),
		length: () => view.state.doc.length,
		/** Replace everything, as one step Ctrl+Z can undo. */
		replaceAll(text, { select = 0 } = {}) {
			view.dispatch({
				changes: { from: 0, to: view.state.doc.length, insert: text },
				selection: EditorSelection.cursor(Math.min(select, text.length)),
				scrollIntoView: true,
				userEvent: "input.replace",
			});
		},
		/** Load text with no undo step before it (opening the page). */
		reset(text) {
			view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, annotations: Transaction.addToHistory.of(false) });
		},
		change(changes, userEvent = "input") {
			view.dispatch({ changes, userEvent, scrollIntoView: false });
		},
		/** Apply Fix it's changes and mark them. ranges are on the new text. */
		applyFix(changes) {
			const tr = view.state.update({ changes, userEvent: "input.fix" });
			const marks = [];
			let shift = 0;
			for (const c of changes) {
				const from = c.from + shift;
				const len = c.insert.length;
				if (len) marks.push(Decoration.mark({ class: "jv-fixed" }).range(from, from + len));
				else marks.push(Decoration.widget({ widget: new CutWidget(), side: 1 }).range(from));
				shift += len - ((c.to ?? c.from) - c.from);
			}
			view.dispatch(tr);
			view.dispatch({ effects: setFixMarks.of(Decoration.set(marks, true)) });
		},
		diagnostics(list) {
			view.dispatch(setDiagnostics(view.state, list));
		},
		/** Select a range without taking focus, and show it. */
		reveal(from, to, { mark = true, focus = false } = {}) {
			const len = view.state.doc.length;
			from = Math.min(from, len);
			to = Math.min(to, len);
			quiet = true;
			view.dispatch({
				selection: EditorSelection.cursor(from),
				effects: [
					EditorView.scrollIntoView(from, { y: "center" }),
					setLinked.of(mark && to > from ? Decoration.set([Decoration.mark({ class: "jv-linked" }).range(from, to)]) : Decoration.none),
				],
			});
			quiet = false;
			if (focus) view.focus();
		},
		unmark() {
			view.dispatch({ effects: setLinked.of(Decoration.none) });
		},
		setWrap(on) {
			view.dispatch({ effects: wrapping.reconfigure(on ? EditorView.lineWrapping : []) });
		},
		undo: () => undo(view),
		redo: () => redo(view),
		focus: () => view.focus(),
	};
}
