/** ITU-R M.1677 Morse code, plus common prosigns without a single-character form. */
const MORSE: Record<string, string> = {
	'.-': 'A',
	'-...': 'B',
	'-.-.': 'C',
	'-..': 'D',
	'.': 'E',
	'..-.': 'F',
	'--.': 'G',
	'....': 'H',
	'..': 'I',
	'.---': 'J',
	'-.-': 'K',
	'.-..': 'L',
	'--': 'M',
	'-.': 'N',
	'---': 'O',
	'.--.': 'P',
	'--.-': 'Q',
	'.-.': 'R',
	'...': 'S',
	'-': 'T',
	'..-': 'U',
	'...-': 'V',
	'.--': 'W',
	'-..-': 'X',
	'-.--': 'Y',
	'--..': 'Z',
	'-----': '0',
	'.----': '1',
	'..---': '2',
	'...--': '3',
	'....-': '4',
	'.....': '5',
	'-....': '6',
	'--...': '7',
	'---..': '8',
	'----.': '9',
	'.-.-.-': '.',
	'--..--': ',',
	'..--..': '?',
	'.----.': "'",
	'-.-.--': '!',
	'-..-.': '/',
	'-.--.': '(',
	'-.--.-': ')',
	'.-...': '&',
	'---...': ':',
	'-.-.-.': ';',
	'-...-': '=',
	'.-.-.': '+',
	'-....-': '-',
	'..--.-': '_',
	'.-..-.': '"',
	'...-..-': '$',
	'.--.-.': '@',
	'...-.-': '<SK>',
	'-.-.-': '<KA>',
	'...-.': '<SN>',
	'........': '<HH>',
};

/** Translate one character's dot/dash pattern; unknown patterns become `*`. */
export function morseToText(pattern: string): string {
	return MORSE[pattern] ?? '*';
}

const TEXT_TO_MORSE = new Map(Object.entries(MORSE).map(([pattern, text]) => [text, pattern]));

/** Dot/dash pattern for a character or prosign, used by keying generators. */
export function textToMorse(text: string): string | undefined {
	return TEXT_TO_MORSE.get(text.toUpperCase());
}
