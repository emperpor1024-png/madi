import { expect, test } from "vitest";
import { idsOf, tongueOf } from "../src/shared/butler";

const letters = Array.from({ length: 65536 }, (_, i) => (i < 32 || i === 0x2603 ? -1 : i));
const read = (text: string) => String.fromCodePoint(...idsOf(text, "ko", letters)).normalize("NFC");

test("글자를 보고 어느 나라 말인지 고른다", () => {
  expect(["내일 3시에 meeting", "Good evening, sir.", "“Yes” — it’s 3pm", "雨の予報です", "Straße Größe", "3.5", ""].map(tongueOf)).toEqual(["ko", "en", "en", "ja", "na", "ko", "ko"]);
});

test("모델이 아는 번호로 바꾼다", () => {
  expect(read("네, 말씀하십시오")).toBe("<ko>네, 말씀하십시오.</ko>");
  expect(read("비 🌧️  소식 – “우산”을 챙기세요 !")).toBe("<ko>비 소식 - \"우산\"을 챙기세요!</ko>");
  // 한글은 자모로 풀어서 넘긴다.
  expect(idsOf("가", "ko", letters).slice(4, 6)).toEqual([0x1100, 0x1161]);
  // 모르는 글자와 넓은 글자는 뺀다.
  expect(idsOf("𠮷", "na", letters)).toEqual(idsOf("", "na", letters));
});
