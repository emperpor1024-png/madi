import { z } from "zod";
import { defineTool } from "../engine/tool";
import { MEMORY_KINDS } from "../memory/store";

export const remember = defineTool({
  name: "remember",
  description:
    "다음 대화에서도 알아야 할 것을 기억한다. 사용자의 취향, 자주 쓰는 값, 진행 중인 일, 끝낸 일이 해당한다. " +
    "같은 kind와 key로 다시 저장하면 새 값으로 바뀐다. 한 번 쓰고 말 내용은 기억하지 않는다. 해야 할 일은 add_todo로 적는다.",
  label: "기억",
  level: "own",
  afterOutsideText: "approve",
  input: z.object({
    kind: z.enum(MEMORY_KINDS).describe("preference 취향, value 자주 쓰는 값, task 진행 중인 일, done 끝낸 일"),
    key: z.string().min(1).max(200).describe("짧은 이름. 예: 커피, 회사 주소"),
    value: z.string().min(1).max(2000),
  }),
  async preview({ key, value }) {
    return { title: "이 내용을 기억할까요?", fields: [{ label: key, value }], confirm: "기억하기" };
  },
  async run(memory, ctx) {
    await ctx.db.insert("memories", { ...memory, status: "active", updated_at: new Date().toISOString() },
      "user_id,kind,key");
    return { outsideText: false, data: { remembered: true }, summary: "기억했습니다." };
  },
});
