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

/** What a word is made of once case, hyphens, spaces and punctuation are set aside. */
function lettersOf(text: string) {
	return Array.from(text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
}

/** Edit distance between two letter sequences. */
function distance(a: string[], b: string[]) {
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++)
			current[j] = Math.min(
				previous[j] + 1,
				current[j - 1] + 1,
				previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
			);
		previous = current;
	}
	return previous[b.length];
}

/** Whether `changed` has letters to spare for `word` once `rest` has taken its own. */
function hasRoomFor(word: string[], changed: string[], rest: string[]) {
	const spare = new Map<string, number>();
	for (const letter of changed) spare.set(letter, (spare.get(letter) ?? 0) + 1);
	for (const letter of rest) spare.set(letter, (spare.get(letter) ?? 0) - 1);
	return word.every((letter) => {
		const count = spare.get(letter) ?? 0;
		spare.set(letter, count - 1);
		return count > 0;
	});
}

/**
 * The words at either edge of `replaced` that `changed` leaves out, as one stretch an edge, in
 * offsets into `replaced`. A word is left out when the closest reading of the change against
 * the replaced text matches its letters to nothing - writing the change without the word costs
 * no more than writing it with the word mangled - and its letters are not elsewhere in the
 * change either, which is where a moved word is (`e akarsz` -> `akarsz-e`). That separates
 * `A Petőfi-híd` -> `Petőfi híd`, where the article is gone, from `kissebb mint` ->
 * `kisebb, mint`, where the edge word is still there with a letter fixed, and from
 * `helyesírás-ellenőrző és` -> `helyesírás- és`, where it lost only its utótag. Comparing
 * letters alone lets a merge, a split, a hyphen and a capital through untouched, and the last
 * word standing is the word being fixed, so it is never asked about.
 */
function leftOutStretches(replaced: string, changed: string): [start: number, end: number][] {
	const words = [...replaced.matchAll(/\S+/g)]
		.map((match) => ({
			start: match.index!,
			end: match.index! + match[0].length,
			letters: lettersOf(match[0])
		}))
		.filter((word) => word.letters.length);
	const target = lettersOf(changed);
	const lettersBetween = (first: number, last: number) =>
		words.slice(first, last + 1).flatMap((word) => word.letters);

	let first = 0;
	let last = words.length - 1;
	let cost = distance(lettersBetween(first, last), target);
	/** Whether the word at `index`, an edge of what is left, can go without costing anything. */
	const goes = (index: number) => {
		const rest =
			index === first ? lettersBetween(first + 1, last) : lettersBetween(first, last - 1);
		const without = distance(rest, target);
		if (without + words[index].letters.length > cost) return false;
		if (hasRoomFor(words[index].letters, target, rest)) return false;
		cost = without;
		return true;
	};
	// the first edge is settled before the second, so a doubled word is named once
	while (first < last && goes(first)) first++;
	const leading = first;
	while (last > first && goes(last)) last--;

	const leftOut: [number, number][] = [];
	if (leading > 0) leftOut.push([words[0].start, words[leading - 1].end]);
	if (last < words.length - 1) leftOut.push([words[last + 1].start, words.at(-1)!.end]);
	return leftOut;
}

type Segment = { originals: boolean; parts: Part[] };

const textOf = (segment: Segment) => segment.parts.map((part) => part.text).join('');

/** A block of originals with more places than this to go is not worth settling. */
const MAX_PLACES = 12;

/**
 * Where each segment sits in the input, in the reading that tiles it and fits the changes most
 * closely: the originals placed so that the letters each run of changes stands in for are as
 * near as they go to the letters it writes. The earliest placement will not do here. A bare
 * `" "` between `többnapos` and `továbbképzés` goes first to the space inside `több napos`,
 * and the second change then stands in for `napos tovább képzés`, the word `napos` with it -
 * 419 right answers in the session logs read that way. Undefined when no reading tiles the
 * input, or when one block could go to too many places to say.
 */
function closestReading(input: string, segments: Segment[]): [number, number][] | undefined {
	const blocks = segments.flatMap((segment, index) =>
		segment.originals ? [{ index, text: textOf(segment) }] : []
	);
	if (!blocks.length) return [[0, input.length]];

	// every reading places each block between where it goes earliest and where it goes latest
	const places: number[][] = [];
	let from = 0;
	for (const { text } of blocks) {
		const at = input.indexOf(text, from);
		if (at === -1) return undefined;
		places.push([at]);
		from = at + text.length;
	}
	let to = input.length;
	for (let i = blocks.length - 1; i >= 0; i--) {
		const { text } = blocks[i];
		const latest = to < text.length ? -1 : input.lastIndexOf(text, to - text.length);
		const earliest = places[i][0];
		if (latest < earliest) return undefined;
		let at = input.indexOf(text, earliest + 1);
		while (at !== -1 && at <= latest) {
			places[i].push(at);
			at = input.indexOf(text, at + 1);
		}
		if (places[i].length > MAX_PLACES) return undefined;
		to = latest;
	}

	/** What the segment at `index` costs standing in for the input from `start` to `end`. */
	const cost = (index: number, start: number, end: number) => {
		const run = segments[index];
		if (!run) return start === end ? 0 : Infinity;
		return distance(lettersOf(input.slice(start, end)), lettersOf(textOf(run)));
	};

	// for each place of each block: the cheapest reading up to it, and the place before it
	const best = places.map((options) => options.map(() => ({ total: Infinity, from: -1 })));
	places[0].forEach((at, k) => (best[0][k].total = cost(blocks[0].index - 1, 0, at)));
	for (let i = 1; i < blocks.length; i++)
		places[i].forEach((at, k) =>
			places[i - 1].forEach((previous, j) => {
				const end = previous + blocks[i - 1].text.length;
				if (end > at || best[i - 1][j].total === Infinity) return;
				const total = best[i - 1][j].total + cost(blocks[i].index - 1, end, at);
				if (total < best[i][k].total) best[i][k] = { total, from: j };
			})
		);
	const lastBlock = blocks.length - 1;
	let pick = -1;
	let cheapest = Infinity;
	places[lastBlock].forEach((at, k) => {
		const end = at + blocks[lastBlock].text.length;
		const total = best[lastBlock][k].total + cost(blocks[lastBlock].index + 1, end, input.length);
		if (total < cheapest) {
			cheapest = total;
			pick = k;
		}
	});
	if (pick === -1) return undefined;

	const spans: [number, number][] = [];
	for (let i = lastBlock; i >= 0; i--) {
		const at = places[i][pick];
		spans[blocks[i].index] = [at, at + blocks[i].text.length];
		pick = best[i][pick].from;
	}
	segments.forEach((segment, index) => {
		if (!segment.originals)
			spans[index] = [spans[index - 1]?.[1] ?? 0, spans[index + 1]?.[0] ?? input.length];
	});
	return spans;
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
 *
 * And a word a change swallows. `A Petőfi-híd felújítása jövőre kezdődik.` came back as
 * `Petőfi híd` corrected and the rest original, so the change stood in for `A Petőfi-híd` and
 * the article was in no part - once in three runs each for DeepSeek V4.1 Flash `-1214` and
 * `-1017` on 2026-12-14, the one mangling either snapshot produced. The loss check forgives up
 * to twelve characters, and the change is not the input again, so neither of the checks above
 * saw it.
 * Once the parts tile the input, the words at the edges of what each change stands in for are
 * asked about in the reading that fits the changes best (`closestReading`): a word whose
 * letters the change does not write is named. Replayed over the 11,590 answers in the session
 * logs on 2026-12-16 it sent back 40 that the checks before it let through - 39 wrong, and one
 * unlabelled input whose doubled article went as a corrected `a` instead of a removed one -
 * and no right answer.
 */
function alignmentProblems(input: string, parts: Part[]): string[] {
	// consecutive originals form one block; between two blocks sits a run of changes
	const segments: Segment[] = [];
	for (const part of parts) {
		const originals = part.type === 'original';
		const last = segments.at(-1);
		if (last?.originals === originals) last.parts.push(part);
		else segments.push({ originals, parts: [part] });
	}

	const dropped: string[] = [];
	const swallowed: string[] = [];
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

	// what a change stands in for is only worth asking about once the parts tile the input
	const reading = dropped.length || misplaced.length ? undefined : closestReading(input, segments);
	reading?.forEach(([start, end], index) => {
		const segment = segments[index];
		if (segment.originals || segment.parts.some((part) => part.type === 'removed')) return;
		const replaced = input.slice(start, end);
		const changed = textOf(segment);
		for (const [from, to] of leftOutStretches(replaced, changed))
			swallowed.push(
				`${inContext(input, start + from, start + to)} ` +
					`(${JSON.stringify(changed)} stands in for ${JSON.stringify(replaced)})`
			);
	});

	const problems: string[] = [];
	if (dropped.length)
		problems.push(
			`This text of the input is in no part: ${dropped.join('; ')}. ` +
				`Every character of the input belongs to some part - an original one if it stays, a removed one that says why if it goes.`
		);
	if (swallowed.length)
		problems.push(
			`${swallowed.length === 1 ? 'This text of the input is' : `These ${swallowed.length} stretches of the input are`} ` +
				`left out of every part, by a change that stands in for ${swallowed.length === 1 ? 'it' : 'them'} ` +
				`without writing ${swallowed.length === 1 ? 'it' : 'them'}: ${swallowed.join('; ')}. ` +
				`A change covers only the words it changes: a word that stays goes in an original part next to it, ` +
				`and a word you take out is a removed part that says why.`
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
