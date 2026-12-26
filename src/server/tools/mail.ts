import { z } from "zod";
import { GMAIL, googleBatch, googleGet } from "../connections/google";
import { defineTool, type ToolContext } from "../engine/tool";
import { UserError } from "../lib/errors";

const BODY_CHARS = 8000;
/** 큰 HTML 메일을 다 풀면 CPU 한도(10ms)를 넘는다. 앞부분만 푼다. */
const DECODE_CHARS = 80_000;

export interface Part {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number };
  parts?: Part[];
}

export interface Mail {
  id: string;
  threadId?: string;
  snippet?: string;
  labelIds?: string[];
  payload?: Part;
}

export async function gmail(ctx: ToolContext): Promise<string> {
  const { token, scopes } = await ctx.access("google");
  if (!scopes.includes(GMAIL)) throw new UserError("메일을 읽을 권한이 없습니다. 설정에서 구글을 다시 연결하고 메일 항목을 체크해 주세요.");
  return token;
}

export const header = (mail: Mail, name: string) =>
  mail.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";

export const link = (id: string) => `https://mail.google.com/mail/u/0/#all/${id}`;

function decode(data: string): string {
  const cut = data.slice(0, DECODE_CHARS - (DECODE_CHARS % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return new TextDecoder().decode(Uint8Array.from(atob(cut), (c) => c.charCodeAt(0)));
}

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'" };

function plain(html: string): string {
  return html
    .replace(/<(style|script|head|title)\b[\s\S]*?(<\/\1>|$)/gi, " ")
    .replace(/<!--[\s\S]*?(-->|$)/g, " ")
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*(>|$)/g, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (_, name: string) => ENTITIES[name]!);
}

export function readBody(payload: Part | undefined): { text: string; attachments: string[] } {
  const attachments: string[] = [];
  const found: Record<string, string> = {};
  const walk = (part: Part) => {
    if (part.filename) attachments.push(part.filename);
    else if (part.body?.data && part.mimeType) found[part.mimeType] ??= part.body.data;
    part.parts?.forEach(walk);
  };
  if (payload) walk(payload);
  const raw = found["text/plain"] ? decode(found["text/plain"]) : found["text/html"] ? plain(decode(found["text/html"])) : "";
  // 눈에 보이지 않는 글자와 늘어진 빈칸을 줄인다.
  const text = raw.replace(/[\u200b-\u200f\u2060\ufeff\u00ad\u034f]/g, "").replace(/[ \t\r]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text, attachments };
}

export const searchMail = defineTool({
  name: "search_mail",
  description: "Gmail에서 메일을 찾는다. 보낸 사람, 제목, 날짜, 첫 부분만 나온다. 내용을 봐야 하면 read_mail을 쓴다.",
  label: "메일 찾기",
  level: "read",
  needs: "google",
  input: z.object({
    query: z.string().max(300).default("in:inbox").describe('Gmail 검색식. 예: "is:unread newer_than:2d", "from:kim 견적", "subject:영수증 after:2026/12/01"'),
    limit: z.number().int().min(1).max(15).default(8),
  }),
  async run({ query, limit }, ctx) {
    const token = await gmail(ctx);
    const search = new URLSearchParams({ q: query, maxResults: String(limit) });
    const { messages = [] } = await googleGet<{ messages?: { id: string }[] }>(token, `/gmail/v1/users/me/messages?${search}`);
    const want = "format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date";
    const mails = (await googleBatch<Mail>(token, "gmail/v1", messages.map((m) => `/gmail/v1/users/me/messages/${m.id}?${want}`)))
      .filter((m) => m !== null);
    return {
      outsideText: mails.length > 0,
      personal: true,
      data: {
        mails: mails.map((m) => ({
          id: m.id, from: header(m, "from"), subject: header(m, "subject"), date: header(m, "date"),
          unread: m.labelIds?.includes("UNREAD") ?? false, snippet: m.snippet?.slice(0, 200),
        })),
        ...(mails.length < messages.length ? { note: `${messages.length - mails.length}건은 읽지 못했습니다.` } : {}),
      },
      summary: `메일 ${mails.length}건을 찾았습니다.`,
      sources: mails.map((m) => ({ title: header(m, "subject") || "제목 없음", url: link(m.id) })),
    };
  },
});

export const readMail = defineTool({
  name: "read_mail",
  description: "메일 한 통의 본문을 읽는다. search_mail이 돌려준 id를 넣는다. 첨부 파일은 이름만 나온다.",
  label: "메일 읽기",
  level: "read",
  needs: "google",
  input: z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{5,64}$/) }),
  async run({ id }, ctx) {
    const mail = await googleGet<Mail>(await gmail(ctx), `/gmail/v1/users/me/messages/${id}?format=full`);
    const { text, attachments } = readBody(mail.payload);
    const subject = header(mail, "subject");
    return {
      outsideText: true,
      personal: true,
      data: {
        from: header(mail, "from"), to: header(mail, "to").slice(0, 500), subject, date: header(mail, "date"),
        ...(header(mail, "reply-to") ? { reply_to: header(mail, "reply-to").slice(0, 500) } : {}),
        body: text.slice(0, BODY_CHARS) || mail.snippet || "", cut: text.length > BODY_CHARS, attachments,
      },
      summary: "메일 한 통을 읽었습니다.",
      sources: [{ title: subject || "제목 없음", url: link(mail.id) }],
    };
  },
});
