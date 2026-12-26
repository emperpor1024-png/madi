import type { Db } from "../lib/db";

export const MEMORY_KINDS = ["preference", "value", "task", "done"] as const;

interface Memory {
  kind: (typeof MEMORY_KINDS)[number];
  key: string;
  value: string;
}

const LABELS = { preference: "취향", value: "자주 쓰는 값", task: "진행 중인 일", done: "끝낸 일" };

// 기억이 프롬프트를 차지하는 양의 상한. 취향이 앞에 오므로 넘치면 관련도가 낮은 것부터 빠진다.
const VALUE_CHARS = 300;
const TOTAL_CHARS = 3000;

/** 이번 말과 관련 있는 기억만 골라 프롬프트에 넣을 글로 만든다. */
export async function recall(db: Db, text: string): Promise<string> {
  const memories = await db.rpc<Memory>("relevant_memories", { q: text.slice(0, 1000) });
  let total = 0;
  return memories
    .map((m) => `- [${LABELS[m.kind]}] ${m.key}: ${m.value.replace(/\s+/g, " ").slice(0, VALUE_CHARS)}`)
    .filter((line) => (total += line.length) <= TOTAL_CHARS)
    .join("\n");
}
