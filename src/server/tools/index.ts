import { z } from "zod";
import type { Tool } from "../engine/tool";
import type { ToolSpec } from "../llm/client";
import { deleteNote, saveNote, searchNotes } from "./notes";
import { remember } from "./remember";
import { webSearch } from "./web-search";

/** 도구를 추가하려면 파일을 만들고 여기에 한 줄을 더한다. */
export const TOOLS: Tool[] = [webSearch, saveNote, searchNotes, deleteNote, remember];

/** 모델에게 보낼 도구 설명. 요청마다 만들면 CPU 한도(10ms)를 갉아먹으므로 시작할 때 한 번만 만든다. */
export const TOOL_SPECS: ToolSpec[] = TOOLS.map((tool) => {
  const { $schema: _, ...parameters } = z.toJSONSchema(tool.input, { io: "input" });
  return { type: "function", function: { name: tool.name, description: tool.description, parameters } };
});
