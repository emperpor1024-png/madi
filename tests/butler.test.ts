import { expect, test } from "vitest";
import { idsOf, piecesOf, tongueOf } from "../src/shared/butler";

const letters = Array.from({ length: 65536 }, (_, i) => (i < 32 || i === 0x2603 ? -1 : i));
const read = (text: string) => String.fromCodePoint(...idsOf(text, "ko", letters)!).normalize("NFC");

const GOLDEN = [
  ["네, 말씀하십시오", "<ko>네, 말씀하십시오.</ko>"],
  ["비 🌧️  소식 – “우산”을 챙기세요 !", "<ko>비 소식 - \"우산\"을 챙기세요!</ko>"],
  ["오후 3:30에 회의 (2층) 있음", "<ko>오후 3:30에 회의 (2층) 있음.</ko>"],
  ["음… 잠시만요", "<ko>음... 잠시만요.</ko>"],
  ["가격은 1,200원/개 입니다", "<ko>가격은 1,200원 개 입니다.</ko>"],
  ["AI, GPS e.g., test", "<ko>AI, GPS for example, test.</ko>"],
  ["ㅋㅋ 좋아요~", "<ko>ᄏᄏ 좋아요~.</ko>"],
  ["[메모] 할_일 | 정리 → 끝", "<ko>메모 할 일 정리 끝.</ko>"],
  ["a@b 로", "<ko>a at b 로.</ko>"],
  ["50% 할인!!", "<ko>50% 할인!!</ko>"],
  ["1️⃣ 첫째", "<ko>1⃣ 첫째.</ko>"],
  ["\"\"겹친 따옴표\"\"", "<ko>\"겹친 따옴표\"</ko>"],
  ["줄\n바꿈  둘", "<ko>줄 바꿈 둘.</ko>"],
  ["섭씨 25℃, ½컵", "<ko>섭씨 25°C, 1⁄2컵.</ko>"],
  ["마침표。", "<ko>마침표。</ko>"],
  ["café", "<ko>café.</ko>"],
  ["《책》", "<ko>《책》</ko>"],
  ["끝:", "<ko>끝:</ko>"],
] as const;

test("글자를 보고 어느 나라 말인지 고른다", () => {
  expect(["내일 3시에 meeting", "Good evening, sir.", "“Yes” — it’s 3pm", "雨の予報です", "Straße Größe", "3.5", ""].map(tongueOf)).toEqual(["ko", "en", "en", "ja", "na", "ko", "ko"]);
});

test("모델이 아는 번호로 바꾼다", () => {
  expect(read("네, 말씀하십시오")).toBe("<ko>네, 말씀하십시오.</ko>");
  expect(read("비 🌧️  소식 – “우산”을 챙기세요 !")).toBe("<ko>비 소식 - \"우산\"을 챙기세요!</ko>");
  // 한글은 자모로 풀어서 넘긴다.
  expect(idsOf("가", "ko", letters)!.slice(4, 6)).toEqual([0x1100, 0x1161]);
  // 모르는 글자를 빼고 읽으면 뜻이 바뀌므로 읽지 않는다. 기호는 뺀다.
  expect(idsOf("𠮷野家", "na", letters)).toBeNull();
  expect(read("시작☃")).toBe("<ko>시작.</ko>");
});

test("원래 도구와 똑같이 다듬는다", () => {
  // supertonic 1.3.1의 UnicodeProcessor._preprocess_text가 낸 답. 그림 문자에 딸린 보이지 않는 표시(U+FE0F)만 우리가 더 지운다.
  for (const [text, tidy] of GOLDEN) expect(read(text), text).toBe(tidy);
});

test("긴 문장은 쉼표나 띄어쓰기에서 나누고 빠뜨리는 글자가 없다", () => {
  expect(piecesOf("짧은 말.")).toEqual(["짧은 말."]);
  for (const long of ["오늘은 회의가 셋 있고, 저녁에는 비가 옵니다. ".repeat(12).trim(), "띄어쓰기만있는말 ".repeat(40).trim(), "가".repeat(300)]) {
    const pieces = piecesOf(long);
    expect(Math.max(...pieces.map((p) => p.length))).toBeLessThanOrEqual(120);
    expect(pieces.join("").replace(/\s/g, "")).toBe(long.replace(/\s/g, ""));
  }
});
