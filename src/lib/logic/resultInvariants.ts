import type { Result } from '../llm/promptConfig';

/**
 * Everything below is decidable from the input and the parts, so none of it needs a model
 * turn. Anything that needs judgement does not belong here.
 */

export function joinParts(result: Result) {
	return result.resultParts
		.filter((part) => part.type !== 'removed')
		.map((part) => part.text)
		.join('');
}

/** Count how many times a pattern matches */
function count(text: string, pattern: RegExp) {
	return text.match(pattern)?.length ?? 0;
}

const GLUED_SENTENCE = /[.!?…][\p{Lu}\p{Ll}]/gu;
const DOUBLE_SPACE = /\p{L} {2,}\p{L}/gu;

type Part = Result['resultParts'][number];

/** How a stretch of dropped text is shown back: with the end of what precedes it and the start of what follows. */
function inContext(input: string, start: number, end: number) {
	const before = input.slice(Math.max(0, start - 20), start);
	const after = input.slice(end, end + 20);
	return (
		JSON.stringify(input.slice(start, end)) +
		(before ? `, after ${JSON.stringify((start > 20 ? '…' : '') + before)}` : ', at the start') +
		(after
			? ` and before ${JSON.stringify(after + (end + 20 < input.length ? '…' : ''))}`
			: ', at the end')
	);
}

/**
 * Lays the parts over the input, the `original` ones as fixed points, and says what the quote
 * check cannot: it asks only whether each quote is somewhere in the input, so a quote that
 * stops one letter short still is one. Both of these were measured on Qwen4 35B A3B on
 * 2026-12-04, and both read to the reader as a correction nobody made.
 *
 * - Text in no part. `Aláírtunk egy hosszú távú szerződést.` came back as two originals,
 *   `…szerződés` and `.`, and the `t` between them was simply gone - in the control case that
 *   exists to see a correct sentence left alone. Originals that follow each other with nothing
 *   between them have to follow each other in the input too.
 * - A change that changes nothing. `14.-én` was marked corrected, explained as "should be
 *   14-én", and its text was still `.-én`; one session did that to all six of its corrections.
 *   A run of changes standing in for exactly the text it replaces is the input again.
 *
 * The originals are placed as early as they go, which is as early as any reading that loses
 * nothing would place them, so a gap found that way is in every reading. The last one is tried
 * at the very end first, where a preceding change can make it belong. A change that removes
 * something is left alone: what it covers is the model's to say.
 */
function alignmentProblems(input: string, parts: Part[]): string[] {
	// consecutive originals form one block; between two blocks sits a run of changes
	const segments: { originals: boolean; parts: Part[] }[] = [];
	for (const part of parts) {
		const originals = part.type === 'original';
		const last = segments.at(-1);
		if (last?.originals === originals) last.parts.push(part);
		else segments.push({ originals, parts: [part] });
	}

	const dropped: string[] = [];
	const unchanged: string[] = [];
	const misplaced: string[] = [];
	let cursor = 0;
	let changes: Part[] | undefined;

	/** The input from the cursor to `end` is what the run of changes before it stands in for. */
	const settle = (end: number) => {
		const replaced = input.slice(cursor, end);
		if (!changes) {
			if (replaced) dropped.push(inContext(input, cursor, end));
		} else if (
			replaced &&
			!changes.some((part) => part.type === 'removed') &&
			changes.map((part) => part.text).join('') === replaced
		) {
			unchanged.push(...changes.map((part) => JSON.stringify(part.text)));
		}
		changes = undefined;
		cursor = end;
	};

	segments.forEach((segment, index) => {
		if (!segment.originals) {
			changes = segment.parts;
			return;
		}
		const block = segment.parts.map((part) => part.text).join('');
		const isLast = index === segments.length - 1;
		const atEnd = input.length - block.length;
		const at =
			isLast && atEnd >= cursor && input.endsWith(block) ? atEnd : input.indexOf(block, cursor);
		if (at !== -1) {
			settle(at);
			cursor = at + block.length;
			return;
		}
		// the block is not one stretch of the input: something between its parts went missing
		for (const part of segment.parts) {
			const found = input.indexOf(part.text, cursor);
			if (found === -1) {
				misplaced.push(JSON.stringify(part.text));
				continue;
			}
			settle(found);
			cursor = found + part.text.length;
		}
	});
	settle(input.length);

	const problems: string[] = [];
	if (dropped.length)
		problems.push(
			`This text of the input is in no part: ${dropped.join('; ')}. ` +
				`Every character of the input belongs to some part - an original one if it stays, a removed one that says why if it goes.`
		);
	if (unchanged.length)
		problems.push(
			`${unchanged.length === 1 ? 'This part is' : `These ${unchanged.length} parts are`} marked as a change, ` +
				`but the text is exactly what the input already says: ${unchanged.join(', ')}. ` +
				`Write the corrected form into the text, or mark the part original if the input was right.`
		);
	if (misplaced.length)
		problems.push(
			`${misplaced.length === 1 ? 'This original part comes' : `These ${misplaced.length} original parts come`} ` +
				`out of order or twice: ${misplaced.join(', ')}. The parts follow the input, each stretch of it once.`
		);
	return problems;
}

/** Returns a complaint to send back to the model, or undefined if the result is well formed. */
export default function checkResultInvariants(input: string, result: Result): string | undefined {
	const parts = result.resultParts;

	if (parts.length === 0)
		return 'The result had no parts. Every word of the input has to end up in some part.';

	const empty = parts.findIndex((part) => part.text === '');
	if (empty !== -1)
		return `Part ${empty + 1} has empty text. Drop the part instead of sending an empty one.`;

	// removed parts are exempt: taking out a duplicated "a " has to take its space with it
	const padded = parts.find(
		(part) => (part.type === 'corrected' || part.type === 'added') && part.text !== part.text.trim()
	);
	if (padded)
		return (
			`The ${padded.type} part ${JSON.stringify(padded.text)} starts or ends with a space. ` +
			`A part that is not original covers exactly the text that changed: move the space into the neighbouring original part.`
		);

	const invented = parts.filter((part) => part.type === 'original' && !input.includes(part.text));
	if (invented.length)
		return (
			`${invented.length === 1 ? 'This part is' : `These ${invented.length} parts are`} marked original, ` +
			`but that text is not in the input: ${invented.map((part) => JSON.stringify(part.text)).join(', ')}. ` +
			`Mark each one corrected or added, or quote the input exactly. Check the others the same way before sending.`
		);

	// every defect at once: the model rewrites the whole array on a retry, and the budget is two
	const misaligned = alignmentProblems(input, parts);
	if (misaligned.length) return misaligned.join(' ');

	const joined = joinParts(result);

	if (count(joined, GLUED_SENTENCE) > count(input, GLUED_SENTENCE))
		return (
			'In the joined result a sentence-ending full stop is followed straight away by a letter, with the space lost ' +
			'between two parts. Join the parts yourself and check: every part boundary has to keep the spacing the input had.'
		);

	if (count(joined, DOUBLE_SPACE) > count(input, DOUBLE_SPACE))
		return 'The joined result has a double space that the input did not have, at a part boundary.';

	// That is what makes the check safe on a short input, where a ratio alone is not: "tely" ->
	// "tej" accounts for three characters of four, and complaining about it once made the model
	// pad the word back to "telyj". A whole clause going missing is a different size of loss,
	// and it happens on short inputs too - "Ez a doboz kissebb, mint a másik." came back as
	// "Ez a doboz kisebb", with the rest in no part at all and nothing to catch it.
	const accounted = parts.reduce((total, part) => total + part.text.length, 0);
	const lost = input.length - accounted;
	if (lost > 12 && accounted < input.length * 0.85)
		return (
			`The parts account for only ${accounted} characters of the input's ${input.length}. ` +
			`Something was left out. What you genuinely take out is a removed part that says why; nothing may simply disappear.`
		);

	return undefined;
}
