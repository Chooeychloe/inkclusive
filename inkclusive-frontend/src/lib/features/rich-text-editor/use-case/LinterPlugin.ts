import { Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import type { TSuggestion } from '$lib/features/suggestion-bot/entities/suggestions';

type HighlightRange = { key: string; from: number; to: number; className: string };
type LinterState = { suggestions: TSuggestion[]; ranges: HighlightRange[] };

function suggestionKey(suggestion: TSuggestion): string {
	// Offsets shift as earlier suggestions are accepted, so use the backend's
	// stable finding identity to retain the mapped range for pending findings.
	return `${suggestion.correctionType}:${suggestion.indexReplacement}:${suggestion.originalText}`;
}

function classForCorrection(type: TSuggestion['correctionType']): string | undefined {
	switch (type) {
		case 'spelling': return 'linter-error';
		case 'grammar': return 'linter-grammar';
		case 'gfl': return 'linter-gfl';
	}
}

function computeRanges(doc: ProseMirrorNode, suggestions: TSuggestion[]): HighlightRange[] {
	const ranges: HighlightRange[] = [];
	doc.descendants((node, pos) => {
		if (!node.isText) return;
		const textLength = node.text?.length ?? 0;
		// Match the exact text sent to the backend, including paragraph breaks.
		const plainOffset = doc.textBetween(0, pos, '\n').length;
		for (const suggestion of suggestions) {
			const from = Math.max(suggestion.offSet, plainOffset);
			const to = Math.min(suggestion.endSet, plainOffset + textLength);
			const className = classForCorrection(suggestion.correctionType);
			if (className && from < to) {
				ranges.push({
					key: suggestionKey(suggestion),
					from: pos + from - plainOffset,
					to: pos + to - plainOffset,
					className
				});
			}
		}
	});

	return ranges;
}

function createDecorationSet(doc: ProseMirrorNode, ranges: HighlightRange[]): DecorationSet {
	const decorations = ranges
		.filter(({ from, to }) => from >= 0 && from < to && to <= doc.content.size)
		.map(({ from, to, className }) => Decoration.inline(from, to, { class: className }));
	return decorations.length ? DecorationSet.create(doc, decorations) : DecorationSet.empty;
}

export const linterPluginKey = new PluginKey<LinterState>('inkclusive-linter');

export function updateLinterSuggestions(transaction: Transaction, suggestions: TSuggestion[]) {
	transaction.setMeta(linterPluginKey, suggestions);
}

const createLinterPlugin = (initialSuggestions: TSuggestion[]) =>
	new Plugin<LinterState>({
		key: linterPluginKey,
		state: {
			init(_, { doc }) {
				return { suggestions: initialSuggestions, ranges: computeRanges(doc, initialSuggestions) };
			},
			apply(transaction, previous, _oldState, newState) {
				const incoming = transaction.getMeta(linterPluginKey) as TSuggestion[] | undefined;
				if (incoming) {
					// Keep mapped ranges for suggestions that are still pending. Compute
					// positions only for newly received findings, against the current doc.
					const existing = new Map<string, HighlightRange[]>();
					for (const range of previous.ranges) {
						const values = existing.get(range.key) ?? [];
						values.push(range);
						existing.set(range.key, values);
					}
					const additions = incoming.filter((item) => !existing.has(suggestionKey(item)));
					const addedRanges = computeRanges(newState.doc, additions);
					return {
						suggestions: incoming,
						ranges: incoming.flatMap((item) =>
							existing.get(suggestionKey(item)) ?? addedRanges.filter((range) => range.key === suggestionKey(item))
						)
					};
				}

				if (!transaction.docChanged) return previous;
				// Retain both endpoints through replacement. Keeping endpoints as
				// positions lets undo/redo restore the range after deleted text returns.
				return {
					suggestions: previous.suggestions,
					ranges: previous.ranges.map(({ key, from, to, className }) => ({
						key,
						from: transaction.mapping.map(from, -1),
						to: transaction.mapping.map(to, 1),
						className
					}))
				};
			}
		},
		props: {
			decorations(state) {
				return createDecorationSet(state.doc, linterPluginKey.getState(state)?.ranges ?? []);
			}
		}
	});

export default createLinterPlugin;
