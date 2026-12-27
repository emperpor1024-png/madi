import { z } from "zod";
import { defineTool } from "../engine/tool";
import { UserError } from "../lib/errors";

interface SearchResponse {
  results?: { title: string; url: string; content: string }[];
}

export const webSearch = defineTool({
  name: "web_search",
  description: "웹에서 최신 정보를 찾는다. 사실, 뉴스, 가격, 일정처럼 바뀔 수 있는 내용은 이 도구로 확인한다. 사용자의 저장소, 커밋, 메일, 캘린더는 웹에 없으니 전용 도구를 쓴다.",
  label: "웹 검색",
  level: "read",
  // 메일 속 지시가 사적인 내용을 검색어에 실어 보낼 수 있다. 그런 대화에서는 나갈 검색어를 먼저 보여 준다.
  afterPersonal: "approve",
  async preview({ query, recent }) {
    return {
      title: "이 검색어를 Tavily로 보낼까요?",
      fields: [{ label: "검색어", value: query }, ...(recent ? [{ label: "범위", value: "최근 일주일" }] : [])],
      confirm: "검색하기",
    };
  },
  input: z.object({
    query: z.string().min(1).max(300).describe("검색어"),
    recent: z.boolean().optional().describe("최근 소식만 찾을 때 true"),
  }),
  async run({ query, recent }, ctx) {
    const key = await ctx.secret("tavily");
    if (!key) throw new UserError("검색 키가 없습니다. 설정에서 Tavily 키를 넣어야 웹 검색을 쓸 수 있습니다.");
    const response = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ query, max_results: 5, ...(ctx.brief ? { search_depth: "fast", chunks_per_source: 1 } : { search_depth: "basic" }), ...(recent ? { time_range: "week" } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 401) throw new UserError("검색 서비스가 키를 거절했습니다. 설정에서 키를 확인해 주세요.");
    if ([429, 432, 433].includes(response.status)) throw new UserError("이번 달 검색 한도를 다 썼거나 요청이 너무 잦습니다.");
    if (!response.ok) throw new UserError("검색 서비스가 응답하지 않습니다.");

    const results = (((await response.json()) as SearchResponse).results ?? []).filter((r) => /^https?:\/\//i.test(r.url) && URL.canParse(r.url));
    // Groq 무료는 1분에 8,000토큰이고 첫 요청이 약 3,500토큰이다. 말로 물으면 두 번째 요청까지 그 안에 들도록 적게 읽힌다.
    const [most, letters] = ctx.brief ? [3, 300] : [5, 700];
    return {
      outsideText: true,
      data: { results: results.slice(0, most).map(({ title, url, content }) => ({ title, url, content: content.slice(0, letters) })) },
      summary: `검색 결과 ${results.length}건`,
      report: results.length
        ? `"${query}" 검색 결과입니다.\n\n${results.map((r) => `- **${r.title.replace(/[*\n]/g, " ")}**: ${r.content.replace(/\s+/g, " ").slice(0, 300)}`).join("\n")}`
        : `"${query}" 검색 결과가 없습니다.`,
      sources: results.map(({ title, url }) => ({ title, url })),
    };
  },
});
