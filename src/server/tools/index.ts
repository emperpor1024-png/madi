import { z } from "zod";
import type { ConnectionId } from "../../shared/types";
import type { Tool } from "../engine/tool";
import type { LlmMessage, ToolSpec } from "../llm/client";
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

/** 짧은 목록에 없는 도구가 필요할 때 모델이 부른다. 부르면 나머지를 모두 준다. */
export const MORE_TOOLS = "more_tools";
const MORE: ToolSpec = {
  type: "function",
  function: {
    name: MORE_TOOLS,
    description: "메일, 일정, 할 일, 메모, 기억, GitHub, 정해진 때 알림처럼 지금 목록에 없는 일을 하거나 찾아야 할 때 부른다. 부르면 필요한 도구가 생긴다.",
    parameters: { type: "object", properties: {} },
  },
};

/** 이런 말이 나오면 곧바로 필요할 도구. 빗나가도 MORE_TOOLS로 얻을 수 있어 틀려도 못 하는 일은 없다. */
const TOPICS: [RegExp, Tool[]][] = [
  [/메일|이메일|편지|답장|초안|gmail/i, [searchMail, readMail, saveDraft, sendMail]],
  [/일정|캘린더|약속|회의|미팅|예약|스케줄/, [listEvents, addEvent, editEvent]],
  [/할 ?일|해야|끝냈|투두/, [addTodo, listTodos, updateTodo]],
  [/메모|적어|노트|기억|취향|좋아하/, [saveNote, searchNotes, deleteNote, remember]],
  [/깃허브|깃헙|github|저장소|커밋|이슈|댓글/i, [githubRepos, githubList, githubRead, githubIssue, githubComment]],
  // "날씨 알려 줘"는 지금 답하라는 말이다. 때나 조건이 함께 나올 때만 예약으로 본다.
  [/알림|깨워|마다|매일|매주|자동|(?:에|전에|뒤에|후에|때|[가-힣]면) *(?:나한테 *)?(?:꼭 *)?알려/, [addJob, listJobs]],
];

/**
 * 말로 물으면 이야기에 나온 것의 도구만 보낸다. 도구 설명이 요청의 대부분이라, 다 보내면 늦고 무료 한도(1분 8,000토큰)에 두 번 만에 걸린다.
 * 한 번이라도 나온 이야기는 이어서 물을 수 있으므로 읽을 대화를 모두 본다.
 */
export function briefSpecs(all: ToolSpec[], messages: LlmMessage[]): ToolSpec[] {
  const talk = messages.filter((m) => m.role !== "system").map((m) => m.content).join("\n");
  const names = new Set([webSearch, ...TOPICS.filter(([words]) => words.test(talk)).flatMap(([, tools]) => tools)].map((t) => t.name));
  const some = all.filter((spec) => names.has(spec.function.name));
  return some.length < all.length ? [...some, MORE] : all;
}
