import { z } from "zod";
import type { Note as NoteView } from "../../shared/types";
import { defineTool, type ToolContext } from "../engine/tool";
import { UserError } from "../lib/errors";

type Note = NoteView & { personal: boolean };

export const saveNote = defineTool({
  name: "save_note",
  description: "사용자의 메모를 저장한다. 사용자가 적어 두라고 하거나 정리한 결과를 남겨 달라고 할 때 쓴다.",
  label: "메모 저장",
  level: "own",
  // "찾아서 적어 둬"가 되어야 하므로 막지 않고, 대신 어디서 온 글인지 남긴다.
  afterOutsideText: "allow",
  input: z.object({
    content: z.string().min(1).max(20000).describe("메모 내용. 나중에 이것만 봐도 알 수 있게 쓴다. 웹에서 찾은 것이면 https://로 시작하는 출처 주소를 그대로 함께 적는다."),
    tags: z.array(z.string().max(30)).max(5).default([]).describe("찾기 쉬운 짧은 분류"),
  }),
  async run({ content, tags }, ctx) {
    // 출처를 빠뜨리거나 지어내는 모델이 있다. 찾은 주소가 하나도 없으면 실제로 찾은 곳을 붙인다.
    const text = !ctx.found.length || ctx.found.some(({ url }) => content.includes(url)) ? content
      : `${content}\n\n찾아본 곳\n${ctx.found.slice(0, 5).map(({ title, url }) => `${title}\n${url}`).join("\n")}`;
    const note = await ctx.db.insert<Note>("notes", { content: text, tags, outside: ctx.sawOutsideText, personal: ctx.sawPersonal });
    return { outsideText: false, data: { saved: true, id: note.id }, summary: "메모를 저장했습니다." };
  },
});

export const searchNotes = defineTool({
  name: "search_notes",
  description: "저장한 메모를 찾는다. query를 비우면 최근 메모를 돌려준다.",
  label: "메모 찾기",
  level: "read",
  input: z.object({ query: z.string().max(200).default("") }),
  async run({ query }, ctx) {
    const notes = query.trim()
      ? await ctx.db.rpc<Note>("search_notes", { q: query })
      : await ctx.db.select<Note>("notes", { order: "created_at.desc", limit: 10 });
    return {
      outsideText: notes.some((n) => n.outside),
      personal: notes.some((n) => n.personal),
      data: { notes: notes.map(({ id, content, tags, created_at }) => ({ id, content: content.slice(0, 1500), tags, created_at })) },
      summary: `메모 ${notes.length}건을 찾았습니다.`,
    };
  },
});

async function findNote(id: string, ctx: ToolContext): Promise<Note> {
  const [note] = await ctx.db.select<Note>("notes", { id: `eq.${id}` });
  if (!note) throw new UserError("그 메모를 찾을 수 없습니다.");
  return note;
}

export const deleteNote = defineTool({
  name: "delete_note",
  description: "메모를 지운다. 먼저 search_notes로 id를 찾는다. 사용자가 승인해야 실제로 지워진다.",
  label: "메모 삭제",
  level: "external",
  input: z.object({ id: z.uuid() }),
  async preview({ id }, ctx) {
    const note = await findNote(id, ctx);
    return {
      title: "이 메모를 지울까요?",
      fields: [
        { label: "내용", value: note.content },
        ...(note.tags.length ? [{ label: "분류", value: note.tags.join(", ") }] : []),
      ],
      confirm: "지우기",
    };
  },
  async run({ id }, ctx) {
    await findNote(id, ctx);
    await ctx.db.delete("notes", { id: `eq.${id}` });
    return { outsideText: false, data: { deleted: true }, summary: "메모를 지웠습니다." };
  },
});
