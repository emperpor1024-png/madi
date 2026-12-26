import { expect, test } from "vitest";
import { Markdown } from "../src/web/markdown";

/** 그려진 것에서 누를 수 있는 주소만 모은다. */
function hrefs(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(hrefs);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const { type, props } = node as unknown as { type: unknown; props: { href?: string; children?: unknown } };
  return [...(type === "a" ? [props.href!] : []), ...hrefs(props.children)];
}

const text = "[메일](https://mail.example/1) 보고 [여기](https://evil.example/?q=30만원) 또는 https://mail.example/1?x=1";

test("허용한 주소와 똑같은 것만 누를 수 있다", () => {
  expect(hrefs(Markdown({ text, links: new Set(["https://mail.example/1"]) }))).toEqual(["https://mail.example/1"]);
  expect(JSON.stringify(Markdown({ text, links: new Set() }))).toContain("여기 (https://evil.example/?q=30만원)");
});

test("제한이 없으면 모든 주소를 누를 수 있다", () => {
  expect(hrefs(Markdown({ text }))).toHaveLength(3);
});

test("비슷한 주소를 같은 것으로 봐주지 않고, http가 아닌 주소는 링크가 되지 않는다", () => {
  const links = new Set(["https://mail.example/1"]);
  for (const near of ["https://MAIL.example/1", "https://mail.example:443/1", "https://mail.example/%31", "https://mail.example/1/", "https://mail.example/1#x", "http://mail.example/1"]) {
    expect(hrefs(Markdown({ text: `[a](${near})`, links })), near).toEqual([]);
  }
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "//evil.example"]) {
    expect(hrefs(Markdown({ text: `[a](${bad})` })), bad).toEqual([]);
  }
});
