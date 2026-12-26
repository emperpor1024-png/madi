import { z } from "zod";
import type { Todo } from "../../shared/types";
import { defineTool, type ToolContext } from "../engine/tool";
import type { Db } from "../lib/db";
import { UserError } from "../lib/errors";

type Row = Todo & { personal: boolean };

const MAX_OPEN = 200;
const due_on = z.iso.date().describe("서울 날짜 YYYY-MM-DD");
const due_at = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe("서울 시각 HH:MM. 시각을 말했을 때만");
const title = z.string().trim().min(1).max(300);

/** 급한 것부터. 날짜가 없는 것은 뒤로, 시각이 없는 것은 그날의 뒤로 간다. */
export async function openTodos(db: Db): Promise<Row[]> {
  const rows = await db.select<Row>("todos", { done_at: "is.null", order: "created_at.asc", limit: MAX_OPEN });
  const key = (t: Row) => `${t.due_on ?? "9"} ${t.due_at ?? "9"}`;
  return rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

export async function addTodos(db: Db, rows: Partial<Row>[]): Promise<void> {
  const open = await openTodos(db);
  if (open.length + rows.length > MAX_OPEN) throw new UserError(`할 일은 ${MAX_OPEN}개까지 적을 수 있습니다. 끝낸 것을 체크해 주세요.`);
  await db.insertAll("todos", rows);
}

const dueText = (t: Pick<Todo, "due_on" | "due_at">) => (t.due_on ? [t.due_on, t.due_at].filter(Boolean).join(" ") : "날짜 없음");

export const addTodo = defineTool({
  name: "add_todo",
  description: "사용자의 할 일을 목록에 넣는다. 여러 개면 한 번에 넣는다. 그 시각에 알려 달라는 말이면 add_job, 캘린더에 넣어 달라는 말이면 add_event를 쓴다.",
  label: "할 일 적기",
  level: "own",
  afterOutsideText: "allow",
  input: z.object({ items: z.array(z.object({ title, due_on: due_on.optional(), due_at: due_at.optional() })).min(1).max(20) }),
  async run({ items }, ctx) {
    if (items.some((i) => i.due_at && !i.due_on)) throw new UserError("시각을 넣으려면 날짜(due_on)도 넣는다.");
    // 한꺼번에 넣으려면 모든 줄의 칸이 같아야 한다.
    await addTodos(ctx.db, items.map((i) => ({
      title: i.title, due_on: i.due_on ?? null, due_at: i.due_at ?? null, outside: ctx.sawOutsideText, personal: ctx.sawPersonal,
    })));
    return { outsideText: false, data: { saved: items.length }, summary: `할 일 ${items.length}개를 적었습니다.` };
  },
});

export const listTodos = defineTool({
  name: "list_todos",
  description: "아직 끝내지 않은 할 일을 급한 것부터 본다.",
  label: "할 일 보기",
  level: "read",
  input: z.object({}),
  async run(_, ctx) {
    const todos = (await openTodos(ctx.db)).slice(0, 50);
    return {
      outsideText: todos.some((t) => t.outside),
      personal: todos.some((t) => t.personal),
      data: { todos: todos.map((t) => ({ id: t.id, title: t.title, due: dueText(t) })) },
      summary: `할 일 ${todos.length}개를 찾았습니다.`,
    };
  },
});

async function find(id: string, ctx: ToolContext): Promise<Row> {
  const [todo] = await ctx.db.select<Row>("todos", { id: `eq.${id}` });
  if (!todo) throw new UserError("그 할 일을 찾을 수 없습니다. list_todos로 다시 찾는다.");
  return todo;
}

export const updateTodo = defineTool({
  name: "update_todo",
  description: "할 일을 끝낸 것으로 표시하거나 내용과 날짜를 고친다. 먼저 list_todos로 id를 찾는다. 지우는 것은 앱의 할 일 화면에서 한다.",
  label: "할 일 고치기",
  level: "own",
  // 남이 쓴 글이 할 일을 끝낸 것으로 바꾸거나 내용을 덮어쓰게 두지 않는다.
  afterOutsideText: "approve",
  input: z.object({
    id: z.uuid(), done: z.boolean().optional(), title: title.optional(),
    due_on: due_on.nullable().optional().describe("새 날짜 YYYY-MM-DD. 날짜를 없애려면 null"),
    due_at: due_at.nullable().optional().describe("새 시각 HH:MM. 시각을 없애려면 null"),
  }),
  async preview(args, ctx) {
    const before = await find(args.id, ctx);
    const after = changed(before, args);
    return {
      title: "이 할 일을 고칠까요?",
      fields: [
        { label: "지금", value: `${before.title}\n${dueText(before)}` },
        { label: "바꾸면", value: `${after.title}\n${dueText(after)}${after.done_at ? "\n끝냄" : ""}` },
      ],
      confirm: "고치기",
    };
  },
  async run(args, ctx) {
    const after = changed(await find(args.id, ctx), args);
    await ctx.db.update("todos", { id: `eq.${args.id}` }, {
      title: after.title, due_on: after.due_on, due_at: after.due_at, done_at: after.done_at,
      ...(ctx.sawOutsideText && args.title ? { outside: true } : {}), ...(ctx.sawPersonal && args.title ? { personal: true } : {}),
    });
    return { outsideText: false, data: { saved: true, title: after.title, due: dueText(after), done: !!after.done_at }, summary: after.done_at ? "할 일을 끝냈습니다." : "할 일을 고쳤습니다." };
  },
});

function changed(todo: Row, args: { done?: boolean; title?: string; due_on?: string | null; due_at?: string | null }): Row {
  const due = args.due_on === undefined ? todo.due_on : args.due_on;
  return {
    ...todo, title: args.title ?? todo.title, due_on: due,
    due_at: !due ? null : args.due_at === undefined ? todo.due_at : args.due_at,
    done_at: args.done === undefined ? todo.done_at : args.done ? todo.done_at ?? new Date().toISOString() : null,
  };
}
