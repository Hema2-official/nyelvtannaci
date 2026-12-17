import { describe, expect, it } from 'vitest';
import checkResultInvariants, { joinParts } from '$lib/logic/resultInvariants';
import type { Result } from '$lib/llm/promptConfig';

type PartInput = [text: string, type: Result['resultParts'][number]['type']];

function result(...parts: PartInput[]): Result {
	return {
		error: null,
		alternatives: [],
		resultParts: parts.map(([text, type]) => ({ text, type, explanation: '', references: [] }))
	};
}

describe('joinParts', () => {
	it('drops removed parts, since the reader never sees them', () => {
		const joined = joinParts(
			result(['Ez ', 'original'], ['a fölösleg ', 'removed'], ['jó.', 'corrected'])
		);
		expect(joined).toBe('Ez jó.');
	});
});

describe('checkResultInvariants', () => {
	const input = 'A kutató intézet munkatársai jól dolgoznak.';

	it('accepts a well-formed correction', () => {
		const problem = checkResultInvariants(
			input,
			result(
				['A ', 'original'],
				['kutatóintézet', 'corrected'],
				[' munkatársai jól dolgoznak.', 'original']
			)
		);
		expect(problem).toBeUndefined();
	});

	it('accepts an untouched input', () => {
		expect(checkResultInvariants(input, result([input, 'original']))).toBeUndefined();
	});

	it('rejects an empty parts list', () => {
		expect(checkResultInvariants(input, result())).toMatch(/no parts/i);
	});

	it('rejects a part with empty text', () => {
		expect(checkResultInvariants(input, result([input, 'original'], ['', 'corrected']))).toMatch(
			/empty text/i
		);
	});

	it('rejects a corrected part padded with spaces, which the reader sees highlighted', () => {
		const problem = checkResultInvariants(
			input,
			result(
				['A', 'original'],
				[' kutatóintézet ', 'corrected'],
				['munkatársai jól dolgoznak.', 'original']
			)
		);
		expect(problem).toMatch(/starts or ends with a space/i);
	});

	it('leaves an original part with spaces alone, because the input had them', () => {
		expect(
			checkResultInvariants(
				input,
				result(
					['A ', 'original'],
					['kutatóintézet', 'corrected'],
					[' munkatársai jól dolgoznak.', 'original']
				)
			)
		).toBeUndefined();
	});

	it('rejects an original part that is not a straight quote from the input', () => {
		const problem = checkResultInvariants(
			input,
			result(['A kutatóintézet munkatársai jól dolgoznak.', 'original'])
		);
		expect(problem).toMatch(/marked original/i);
	});

	// the measured defect: "belőle.Apja", where the space between two parts went missing
	it('rejects a full stop glued to the next sentence', () => {
		const twoSentences = 'Ez jó. Az is jó.';
		// between two originals the alignment names the very space that went missing
		expect(
			checkResultInvariants(twoSentences, result(['Ez jó.', 'original'], ['Az is jó.', 'original']))
		).toMatch(/in no part: " ", after "Ez jó\."/);
		// inside a change it cannot, and the joined text still shows it
		expect(
			checkResultInvariants(
				twoSentences,
				result(['Ez ', 'original'], ['jó.Az', 'corrected'], [' is jó.', 'original'])
			)
		).toMatch(/space lost/i);
	});

	it('allows a full stop glued to a letter when the input already had one', () => {
		const abbreviated = 'A pl.az rövidítés hibás.';
		expect(checkResultInvariants(abbreviated, result([abbreviated, 'original']))).toBeUndefined();
	});

	it('does not fire on a date, where the full stop is followed by a space', () => {
		const dated = 'Az ünnep 1848. március 15.-én van.';
		const problem = checkResultInvariants(
			dated,
			result(['Az ünnep 1848. március ', 'original'], ['15-én', 'corrected'], [' van.', 'original'])
		);
		expect(problem).toBeUndefined();
	});

	it('rejects a double space introduced at a part boundary', () => {
		const problem = checkResultInvariants(
			input,
			result(
				['A ', 'original'],
				[' kutatóintézet', 'added'],
				[' munkatársai jól dolgoznak.', 'original']
			)
		);
		// the padding check catches this one first, which is the more useful complaint
		expect(problem).toMatch(/space/i);
	});

	it('names every mangled quote at once, not just the first', () => {
		const problem = checkResultInvariants(
			input,
			result(
				['A kutató ', 'original'],
				['intezet ', 'original'],
				['munkatarsai jól dolgoznak.', 'original']
			)
		);
		expect(problem).toContain('"intezet "');
		expect(problem).toContain('"munkatarsai jól dolgoznak."');
		expect(problem).toMatch(/These 2 parts/);
	});

	it('rejects a clause that vanished from a short input', () => {
		// measured: this exact input came back as "Ez a doboz kisebb", the rest in no part at all
		const problem = checkResultInvariants(
			'Ez a doboz kissebb, mint a másik.',
			result(['Ez a doboz ', 'original'], ['kisebb', 'corrected'])
		);
		expect(problem).toMatch(/left out/i);
	});

	it('rejects a result that lost most of a long input', () => {
		const long =
			'A kutató intézet munkatársai jól dolgoznak, és az eredményeiket minden évben közzéteszik a saját kiadványukban is, amelyet az egyetem könyvtára is megőriz.';
		const problem = checkResultInvariants(
			long,
			result(['A ', 'original'], ['kutatóintézet', 'corrected'])
		);
		expect(problem).toMatch(/left out/i);
	});

	// the measured defect: complaining about length here made the model pad "tej" out to "telyj"
	it('does not call a short correction a loss, however much of the word it changes', () => {
		expect(checkResultInvariants('tely', result(['tej', 'corrected']))).toBeUndefined();
		expect(
			checkResultInvariants('testreszabott', result(['testre szabott', 'corrected']))
		).toBeUndefined();
	});

	// measured, Qwen4 35B A3B, 2026-12-04: the control case that exists to see a sentence left alone
	it('rejects a letter lost between two original parts', () => {
		const sentence = 'Aláírtunk egy hosszú távú szerződést.';
		const problem = checkResultInvariants(
			sentence,
			result(['Aláírtunk egy hosszú távú szerződés', 'original'], ['.', 'original'])
		);
		expect(problem).toMatch(/in no part/i);
		expect(problem).toContain('"t", after "…osszú távú szerződés" and before "."');
	});

	it('rejects a space lost between two original parts', () => {
		const sentence = 'A Váci utcán mentünk végig.';
		const problem = checkResultInvariants(
			sentence,
			result(['A Váci utcán', 'original'], ['mentünk végig.', 'original'])
		);
		expect(problem).toMatch(/in no part: " "/i);
	});

	it('rejects text lost before the first part and after the last', () => {
		expect(
			checkResultInvariants(
				input,
				result(['kutató intézet munkatársai jól dolgoznak.', 'original'])
			)
		).toContain('"A ", at the start');
		expect(
			checkResultInvariants(
				input,
				result(['A ', 'original'], ['kutatóintézet', 'corrected'], [' munkatársai jól', 'original'])
			)
		).toContain('" dolgoznak.", after "…ézet munkatársai jól", at the end');
	});

	// measured, same day: explained as "should be 14-én", and the text still said ".-én"
	it('rejects a correction whose text is still the input, naming every one', () => {
		const dated =
			'A minisztérium 2024. október 14.-én tartott ülésén az Európai Uniós pénzekről volt szó.';
		const problem = checkResultInvariants(
			dated,
			result(
				['A minisztérium 2024. október 14', 'original'],
				['.-én', 'corrected'],
				[' tartott ülésén az Európai ', 'original'],
				['Uniós', 'corrected'],
				[' pénzekről volt szó.', 'original']
			)
		);
		expect(problem).toMatch(/These 2 parts are marked as a change/);
		expect(problem).toContain('".-én", "Uniós"');
	});

	it('rejects an added part that only repeats the input', () => {
		const problem = checkResultInvariants(
			input,
			result(
				['A ', 'original'],
				['kutató', 'added'],
				[' intézet munkatársai jól dolgoznak.', 'original']
			)
		);
		expect(problem).toMatch(/exactly what the input already says: "kutató"/);
	});

	it('reports a lost letter and an unchanged correction in one complaint', () => {
		const problem = checkResultInvariants(
			input,
			result(
				['A ', 'original'],
				['kutató intézet', 'corrected'],
				[' munkatársai jól dolgozna', 'original'],
				['.', 'original']
			)
		);
		expect(problem).toMatch(/in no part: "k"/);
		expect(problem).toMatch(/exactly what the input already says: "kutató intézet"/);
	});

	it('rejects original parts that come out of order', () => {
		const problem = checkResultInvariants(
			input,
			result([' munkatársai jól dolgoznak.', 'original'], ['A kutató intézet', 'original'])
		);
		expect(problem).toMatch(/out of order or twice: "A kutató intézet"/);
	});

	// the last original also stood inside the text the change before it replaced; placed as early
	// as it goes, it would leave its own copy at the end looking dropped
	it('places the last original at the end when a change before it covers the same words', () => {
		expect(
			checkResultInvariants(
				'Ez nagyon nagyon',
				result(['Ez nagyon,', 'corrected'], [' nagyon', 'original'])
			)
		).toBeUndefined();
	});

	it('accepts a correction that inserts between two originals, such as a comma', () => {
		const clause = 'Nem jött el mert beteg volt.';
		expect(
			checkResultInvariants(
				clause,
				result(['Nem jött el', 'original'], [',', 'corrected'], [' mert beteg volt.', 'original'])
			)
		).toBeUndefined();
	});

	// measured, DeepSeek V4.1 Flash -1214 and -1017, 2026-12-14: once in three runs each
	it('rejects a change that swallows the article before the word it fixes', () => {
		const problem = checkResultInvariants(
			'A Petőfi-híd felújítása jövőre kezdődik.',
			result(['Petőfi híd', 'corrected'], [' felújítása jövőre kezdődik.', 'original'])
		);
		expect(problem).toMatch(/This text of the input is left out of every part/);
		expect(problem).toContain(
			'"A", at the start and before " Petőfi-híd felújítá…" ("Petőfi híd" stands in for "A Petőfi-híd")'
		);
	});

	it('accepts the same correction with the article kept, or taken out on purpose', () => {
		const sentence = 'A Petőfi-híd felújítása jövőre kezdődik.';
		expect(
			checkResultInvariants(
				sentence,
				result(
					['A ', 'original'],
					['Petőfi híd', 'corrected'],
					[' felújítása jövőre kezdődik.', 'original']
				)
			)
		).toBeUndefined();
		expect(
			checkResultInvariants(
				sentence,
				result(
					['A ', 'removed'],
					['Petőfi híd', 'corrected'],
					[' felújítása jövőre kezdődik.', 'original']
				)
			)
		).toBeUndefined();
	});

	it('names every swallowed stretch at once, at both edges and across changes', () => {
		const problem = checkResultInvariants(
			'A Petőfi-híd felújítása jövőre kezdődik, és a Margit-híd is.',
			result(
				['Petőfi híd', 'corrected'],
				[' jövőre kezdődik, és a ', 'original'],
				['Margit híd', 'corrected'],
				[' is.', 'original']
			)
		);
		expect(problem).toMatch(/These 2 stretches of the input are left out/);
		expect(problem).toContain('"A", at the start');
		expect(problem).toContain('"felújítása", after "A Petőfi-híd "');
		// the second change stood for exactly its own words, so it is not named
		expect(problem).not.toContain('"Margit híd" stands in for');
	});

	// measured: the loss check forgave these nine characters
	it('names a stretch of several words swallowed at the end', () => {
		expect(
			checkResultInvariants(
				'Rossz a munkaerő-piaci helyzet.',
				result(['Rossz a ', 'original'], ['munkaerőpiaci', 'corrected'])
			)
		).toContain('"helyzet.", after "…sz a munkaerő-piaci ", at the end');
		expect(
			checkResultInvariants(
				'Ez a doboz kissebb, mint a másik.',
				result(['Ez a doboz ', 'original'], ['kisebb', 'corrected'])
			)
		).toContain('"mint a másik.", after "Ez a doboz kissebb, ", at the end');
	});

	it('rejects a doubled word dropped by a correction rather than a removed part', () => {
		const doubled = 'Ez nem a a jó válasz.';
		expect(
			checkResultInvariants(
				doubled,
				result(['Ez nem ', 'original'], ['a', 'corrected'], [' jó válasz.', 'original'])
			)
		).toContain('("a" stands in for "a a")');
		expect(
			checkResultInvariants(
				doubled,
				result(['Ez nem ', 'original'], ['a ', 'removed'], ['a jó válasz.', 'original'])
			)
		).toBeUndefined();
	});

	it('lets a merge, a split, a hyphen, a capital and a fixed letter through', () => {
		const accepted: [string, PartInput[]][] = [
			['szilikon mentes', [['szilikonmentes', 'corrected']]],
			[
				'Ez testreszabott.',
				[
					['Ez ', 'original'],
					['testre szabott', 'corrected'],
					['.', 'original']
				]
			],
			['A Petőfi-híd', [['A Petőfi híd', 'corrected']]],
			[
				'Ez a doboz kissebb mint a másik.',
				[
					['Ez a doboz ', 'original'],
					['kisebb, mint', 'corrected'],
					[' a másik.', 'original']
				]
			],
			[
				'az Európai Uniós pénzek',
				[
					['az ', 'original'],
					['európai uniós', 'corrected'],
					[' pénzek', 'original']
				]
			],
			[
				'Holnap vissza térek.',
				[
					['Holnap visszatérek', 'corrected'],
					['.', 'original']
				]
			],
			['tely', [['tej', 'corrected']]]
		];
		for (const [text, parts] of accepted)
			expect(checkResultInvariants(text, result(...parts)), text).toBeUndefined();
	});

	it('lets a shared utótag go from the first member of a coordination', () => {
		expect(
			checkResultInvariants(
				'Magyar helyesírás-ellenőrző és nyelvtan-ellenőrző',
				result(['Magyar ', 'original'], ['helyesírás- és nyelvtanellenőrző', 'corrected'])
			)
		).toBeUndefined();
		expect(
			checkResultInvariants(
				'Mesterséges színezék, parabén és szilikon mentes!',
				result(['Mesterségesszínezék-, parabén- és szilikonmentes', 'corrected'], ['!', 'original'])
			)
		).toBeUndefined();
	});

	// the logs, 2026-12-16: 419 right answers read as swallowing when the " " went to the first space
	it('reads a bare space between two changes where it fits them, not where it comes first', () => {
		expect(
			checkResultInvariants(
				'Ez több napos tovább képzés volt.',
				result(
					['Ez ', 'original'],
					['többnapos', 'corrected'],
					[' ', 'original'],
					['továbbképzés', 'corrected'],
					[' volt.', 'original']
				)
			)
		).toBeUndefined();
	});

	// the logs again: 72 right answers on this case read as dropping the "e" they had moved
	it('does not call a moved word a dropped one', () => {
		expect(
			checkResultInvariants(
				'Nem e akarsz el menni a boltba',
				result(
					['Nem ', 'original'],
					['akarsz-e', 'corrected'],
					[' ', 'original'],
					['elmenni', 'corrected'],
					[' a boltba', 'original']
				)
			)
		).toBeUndefined();
	});

	it('does not count removed parts as loss, since removing is legitimate', () => {
		const withFiller = 'Ez a a mondat jó, és elég hosszú ahhoz, hogy a hányados ne essen le.';
		const problem = checkResultInvariants(
			withFiller,
			result(
				['Ez a ', 'original'],
				['a ', 'removed'],
				['mondat jó, és elég hosszú ahhoz, hogy a hányados ne essen le.', 'original']
			)
		);
		expect(problem).toBeUndefined();
	});
});
