import type { Db } from "../lib/db";

export const MEMORY_KINDS = ["preference", "value", "task", "done"] as const;

interface Memory {
  kind: (typeof MEMORY_KINDS)[number];
  key: string;
  value: string;
}

const LABELS = { preference: "취향", value: "자주 쓰는 값", task: "진행 중인 일", done: "끝낸 일" };

/** 이번 말과 관련 있는 기억만 골라 프롬프트에 넣을 글로 만든다. */
export async function recall(db: Db, text: string): Promise<string> {
  const memories = await db.rpc<Memory>("relevant_memories", { q: text.slice(0, 1000) });
  return memories.map((m) => `- [${LABELS[m.kind]}] ${m.key}: ${m.value}`).join("\n");
}
