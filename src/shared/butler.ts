/** 집사 목소리에 붙이는 말의 표시 */
export type Tongue = "ko" | "en" | "ja" | "na";

/** 글자를 보고 어느 나라 말인지 고른다. 숫자뿐이면 한국어로 읽는다. */
export const tongueOf = (text: string): Tongue =>
  /[가-힣]/.test(text) ? "ko" : /[ぁ-ヿ]/.test(text) ? "ja" : /[a-z]/i.test(text) && !/[^\x00-\x7f‘-”–—…]/.test(text) ? "en" : /\p{L}/u.test(text) ? "na" : "ko";

const SWAPS: [RegExp, string][] = [
  [/[\u{1f000}-\u{1faff}\u2600-\u27bf\ufe0f\u200d]+/gu, ""],
  [/[–‑—]/g, "-"], [/[“”]/g, '"'], [/[‘’´`]/g, "'"], [/[_[\]|/#→←¯]/g, " "], [/[♥☆♡©\\]/g, ""],
  [/@/g, " at "], [/e\.g\.,/g, "for example, "], [/i\.e\.,/g, "that is, "],
  [/ ([,.!?;:'])/g, "$1"], [/(["'])\1+/g, "$1"], [/\s+/g, " "],
];

/** 글을 모델이 아는 번호로 바꾼다. supertonic 1.3.1의 순서를 따른다. 모르는 글자가 있으면 뜻이 바뀌므로 null이다. 기호는 뺀다. */
export function idsOf(text: string, tongue: Tongue, letters: number[]): number[] | null {
  let plain = text.normalize("NFKD");
  for (const [from, to] of SWAPS) plain = plain.replace(from, to);
  plain = plain.trim();
  if (!/[.!?;:,'")\]}…。」』】〉》›»]$/.test(plain)) plain += ".";
  if ([...plain].some((c) => /[\p{L}\p{N}]/u.test(c) && (letters[c.codePointAt(0)!] ?? -1) < 0)) return null;
  return [...`<${tongue}>${plain}</${tongue}>`].map((c) => letters[c.codePointAt(0)!] ?? -1).filter((id) => id >= 0);
}

/** 첫마디는 짧을수록 빨리 나온다. 쉼표가 있으면 거기까지만 먼저 만든다. 숫자 속 쉼표에서는 나누지 않는다. */
export const openingOf = (sentence: string): string[] => {
  const cut = /^.{6,40}?[,、](?=\s)/s.exec(sentence)?.[0];
  return cut ? [cut, sentence.slice(cut.length).trim()].filter(Boolean) : [sentence];
};

/** 너무 긴 문장은 늦게 나오므로 쉼표나 띄어쓰기에서 나눈다. */
export const piecesOf = (sentence: string): string[] =>
  sentence.length <= 120 ? [sentence] : sentence.match(/.{40,119}[,、;:](?=\s|$)|.{1,120}(?=\s|$)|.{1,120}/gs)!.map((s) => s.trim()).filter(Boolean);
