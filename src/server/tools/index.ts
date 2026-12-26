import { z } from "zod";
import type { ConnectionId } from "../../shared/types";
import type { Tool } from "../engine/tool";
import type { ToolSpec } from "../llm/client";
import { addEvent, editEvent, listEvents } from "./calendar";
import { githubComment, githubIssue, githubList, githubRead, githubRepos } from "./github";
import { addJob, listJobs } from "./jobs";
import { readMail, searchMail } from "./mail";
import { saveDraft, sendMail } from "./mail-write";
import { deleteNote, saveNote, searchNotes } from "./notes";
import { remember } from "./remember";
import { addTodo, listTodos, updateTodo } from "./todos";
import { webSearch } from "./web-search";

/** 도구를 추가하려면 파일을 만들고 여기에 한 줄을 더한다. */
export const TOOLS: Tool[] = [webSearch, saveNote, searchNotes, deleteNote, addTodo, listTodos, updateTodo, remember,
  searchMail, readMail, saveDraft, sendMail, listEvents, addEvent, editEvent,
  githubRepos, githubList, githubRead, githubIssue, githubComment, addJob, listJobs];

/** 예약된 일이 혼자 돌 때 쓰는 도구. 읽기만 있고, 보내거나 고치거나 저장하는 도구는 아예 없다. */
export const UNATTENDED: Tool[] = [webSearch, listTodos, searchMail, readMail, listEvents, githubRepos, githubList, githubRead];

/** 값은 서버가 다시 검사한다. 모델에게는 길고 도움이 안 되는 정규식과 길이 제한을 빼고 보내 토큰을 아낀다. */
const slim = (schema: object) => JSON.parse(JSON.stringify(schema, (key, value) =>
  (["$schema", "pattern", "minLength", "maxLength", "maxItems", "exclusiveMinimum"].includes(key) || value === Number.MAX_SAFE_INTEGER ? undefined : value))) as object;

/** 모델에게 보낼 도구 설명. 요청마다 만들면 CPU 한도(10ms)를 갉아먹으므로 시작할 때 한 번만 만든다. */
const SPECS: ToolSpec[] = TOOLS.map((tool) => {
  const parameters = slim(z.toJSONSchema(tool.input, { io: "input" }));
  return { type: "function", function: { name: tool.name, description: tool.description, parameters } };
});

/** 연결하지 않은 서비스의 도구는 빼고 보낸다. 고를 것이 적을수록 AI가 덜 헷갈리고 토큰도 덜 쓴다. */
export function specsFor(connected: ConnectionId[], tools = TOOLS): ToolSpec[] {
  return SPECS.filter((_, i) => {
    const { needs } = TOOLS[i]!;
    return tools.includes(TOOLS[i]!) && (!needs || connected.includes(needs));
  });
}
