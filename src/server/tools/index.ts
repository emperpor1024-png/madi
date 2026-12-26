import { z } from "zod";
import type { ConnectionId } from "../../shared/types";
import type { Tool } from "../engine/tool";
import type { ToolSpec } from "../llm/client";
import { listEvents } from "./calendar";
import { githubList, githubRead, githubRepos } from "./github";
import { readMail, searchMail } from "./mail";
import { deleteNote, saveNote, searchNotes } from "./notes";
import { remember } from "./remember";
import { webSearch } from "./web-search";

/** 도구를 추가하려면 파일을 만들고 여기에 한 줄을 더한다. */
export const TOOLS: Tool[] = [webSearch, saveNote, searchNotes, deleteNote, remember,
  searchMail, readMail, listEvents, githubRepos, githubList, githubRead];

/** 모델에게 보낼 도구 설명. 요청마다 만들면 CPU 한도(10ms)를 갉아먹으므로 시작할 때 한 번만 만든다. */
const SPECS: ToolSpec[] = TOOLS.map((tool) => {
  const { $schema: _, ...parameters } = z.toJSONSchema(tool.input, { io: "input" });
  return { type: "function", function: { name: tool.name, description: tool.description, parameters } };
});

/** 연결하지 않은 서비스의 도구는 빼고 보낸다. 고를 것이 적을수록 AI가 덜 헷갈리고 토큰도 덜 쓴다. */
export function specsFor(connected: ConnectionId[]): ToolSpec[] {
  return SPECS.filter((_, i) => {
    const { needs } = TOOLS[i]!;
    return !needs || connected.includes(needs);
  });
}
