import { z } from "zod";
import { GMAIL_WRITE, googleBatch, googleGet, googleWrite } from "../connections/google";
import { defineTool, sameAccount, type ToolContext, type ToolResult } from "../engine/tool";
import { UserError } from "../lib/errors";
import { gmail, header, link, type Mail } from "./mail";

const MARK = "X-Madi-Id";
const USER = "/gmail/v1/users/me";

/** 내 주소를 프롬프트에 넣으면 다른 AI로 넘어간 대화에도 실린다. 대신 "me"를 받아 서버가 바꾼다. */
const ME = "me";
const address = z.string().max(254).refine((a) => a === ME || z.email().safeParse(a).success, "메일 주소가 아닙니다.");
const fields = {
  to: z.array(address).max(10).describe("메일 주소. 이름은 빼고 주소만. 사용자 자신에게 보낼 때는 me"),
  cc: z.array(address).max(10).default([]),
  subject: z.string().trim().max(300).regex(/^[^\r\n]*$/).default("").describe("답장이면 비운다"),
  body: z.string().trim().min(1).max(10_000).describe("보낼 글 그대로. 꾸밈 없는 평문"),
  reply_to_id: z.string().regex(/^[A-Za-z0-9_-]{5,64}$/).optional().describe("답장할 메일의 id"),
};

interface Letter {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  /** 답장할 메일 */
  original?: { threadId: string; messageId?: string; references: string[]; title: string };
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
const encode = (text: string) => base64(new TextEncoder().encode(text));

/** 한글 제목은 한 조각이 75자를 넘지 않게 나눠 적어야 한다(RFC 2047). */
function encodeSubject(subject: string): string {
  if (/^[\x20-\x7e]*$/.test(subject)) return subject;
  const pieces: string[] = [];
  let piece = "";
  for (const char of subject) {
    if (new TextEncoder().encode(piece + char).length > 42) {
      pieces.push(piece);
      piece = "";
    }
    piece += char;
  }
  return [...pieces, piece].map((p) => `=?UTF-8?B?${encode(p)}?=`).join("\r\n ");
}

/** 메일 원문을 만든다. 보내는 사람은 Gmail이 채운다. */
export function compose(letter: Letter, mark?: string): string {
  const { to, cc, subject, body, original } = letter;
  return [
    ...(to.length ? [`To: ${to.join(",\r\n ")}`] : []),
    ...(cc.length ? [`Cc: ${cc.join(",\r\n ")}`] : []),
    `Subject: ${encodeSubject(subject)}`,
    ...(original?.messageId ? [
      `In-Reply-To: ${original.messageId}`,
      `References: ${[...original.references, original.messageId].join("\r\n ")}`,
    ] : []),
    ...(mark ? [`${MARK}: ${mark}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    encode(body.replace(/\r?\n/g, "\r\n")).replace(/.{76}/g, "$&\r\n"),
  ].join("\r\n");
}

const outgoing = (letter: Letter, mark?: string) => ({
  raw: encode(compose(letter, mark)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  ...(letter.original ? { threadId: letter.original.threadId } : {}),
});

/** 받은 메일의 머리글은 남이 쓴 값이다. 번호 꼴인 것만 골라 줄바꿈으로 새 머리글이 끼어들지 못하게 한다. */
const messageIds = (value: string): string[] => value.match(/<[!-;=?-~]+>/g) ?? [];

async function writable(ctx: ToolContext) {
  const access = await ctx.access("google");
  if (!access.scopes.includes(GMAIL_WRITE)) throw new UserError("메일을 쓸 권한이 없습니다. 설정에서 구글을 다시 연결하고 메일 항목을 체크해 주세요.");
  return access;
}

/** 답장이면 원래 메일에서 제목과 이어 줄 정보를 가져온다. 받은 메일은 바뀌지 않으므로 카드와 실제 발송이 같다. */
async function prepare(args: { to: string[]; cc: string[]; subject: string; body: string; reply_to_id?: string }, ctx: ToolContext): Promise<Letter> {
  const { reply_to_id, ...letter } = args;
  const { account } = await ctx.access("google");
  const real = (list: string[]) => list.map((a) => (a === ME ? account : a));
  const rest = { ...letter, to: real(letter.to), cc: real(letter.cc) };
  if (!reply_to_id) {
    if (!rest.subject) throw new UserError("메일 제목이 비어 있습니다.");
    return rest;
  }
  const want = ["Subject", "Message-ID", "References"].map((h) => `metadataHeaders=${h}`).join("&");
  const mail = await googleGet<Mail>(await gmail(ctx), `${USER}/messages/${reply_to_id}?format=metadata&${want}`);
  const title = header(mail, "subject").replace(/\s+/g, " ").trim();
  return {
    ...rest,
    // 제목이 달라지면 Gmail이 같은 대화로 묶지 않는다.
    subject: /^re:/i.test(title) ? title : `Re: ${title}`,
    original: { threadId: mail.threadId ?? "", messageId: messageIds(header(mail, "message-id"))[0], references: messageIds(header(mail, "references")).slice(-20), title },
  };
}

export const saveDraft = defineTool({
  name: "save_draft",
  description: "Gmail 임시보관함에 초안을 저장한다. 보내지 않는다. 초안을 저장해 달라고 할 때만 쓴다.",
  label: "초안 저장",
  level: "own",
  // 사용자가 Gmail에서 직접 보내야 나간다.
  afterOutsideText: "allow",
  needs: "google",
  input: z.object({ ...fields, to: fields.to.default([]) }),
  async run(args, ctx) {
    const { token } = await writable(ctx);
    await googleWrite(token, "POST", `${USER}/drafts`, { message: outgoing(await prepare(args, ctx)) });
    return {
      outsideText: false, personal: true, data: { saved: true, where: "Gmail 임시보관함" }, summary: "초안을 저장했습니다.",
      sources: [{ title: "Gmail 임시보관함", url: "https://mail.google.com/mail/u/0/#drafts" }],
    };
  },
});

const sent = (id: string, to: string[]): ToolResult => ({
  outsideText: false, personal: true, data: { sent: true }, summary: "메일을 보냈습니다.",
  report: `${to.join(", ")}에게 메일을 보냈습니다.`, sources: [{ title: "보낸 메일", url: link(id) }],
});

export const sendMail = defineTool({
  name: "send_mail",
  description: "내 Gmail로 메일을 보낸다. 답장이면 reply_to_id를 넣는다.",
  label: "메일 보내기",
  level: "external",
  needs: "google",
  input: z.object({ ...fields, to: fields.to.min(1) }),
  async preview(args, ctx) {
    const { account } = await writable(ctx);
    const letter = await prepare(args, ctx);
    return {
      title: letter.original ? "이 답장을 보낼까요?" : "이 메일을 보낼까요?",
      fields: [
        { label: "보내는 사람", value: account },
        { label: "받는 사람", value: letter.to.join("\n") },
        ...(letter.cc.length ? [{ label: "참조", value: letter.cc.join("\n") }] : []),
        { label: "제목", value: letter.subject },
        { label: "내용", value: letter.body },
      ],
      confirm: "보내기",
      pinned: account,
    };
  },
  async run(args, ctx) {
    const { token, account } = await writable(ctx);
    sameAccount(account, ctx);
    const letter = await prepare(args, ctx);
    const { id } = await googleWrite<{ id: string }>(token, "POST", `${USER}/messages/send`, outgoing(letter, ctx.approvalId));
    return sent(id, letter.to);
  },
  /** 받는 사람과 제목이 같다고 같은 메일은 아니다. 보낼 때 넣은 번호가 정확히 맞는 것만 찾는다. */
  async verify({ to }, ctx) {
    const token = await gmail(ctx);
    const names = to.map((a) => (a === ME ? ctx.pinned! : a));
    const { messages = [] } = await googleGet<{ messages?: { id: string }[] }>(token, `${USER}/messages?${new URLSearchParams({ q: "in:sent newer_than:2d", maxResults: "20" })}`);
    const mails = await googleBatch<Mail>(token, "gmail/v1", messages.map((m) => `${USER}/messages/${m.id}?format=metadata&metadataHeaders=${MARK}`));
    const found = mails.find((m) => m && header(m, MARK.toLowerCase()) === ctx.approvalId);
    return found ? sent(found.id, names) : null;
  },
});
