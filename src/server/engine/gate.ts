import type { Approval, Source } from "../../shared/types";
import type { Db } from "../lib/db";
import { publicMessage, Unsure, UserError } from "../lib/errors";
import type { Tool, ToolContext, ToolResult } from "./tool";

const MAX_LOGGED = 4000;
const STUCK_MS = 120_000;

type Outcome =
  | { kind: "result"; result: ToolResult }
  | { kind: "approval"; approval: Approval }
  | { kind: "error"; message: string };

interface ApprovalRow extends Approval {
  args: unknown;
  pinned: string | null;
}

const UNSURE = "요청을 보냈지만 결과를 받지 못했습니다. 실제로 처리됐는지 확인해 주세요. 마디가 다시 시도하지는 않습니다.";

/** 모든 도구 실행이 지나가는 문. external 도구는 approve()를 거치지 않고는 실행되지 않는다. */
export class Gate {
  constructor(
    private readonly tools: Tool[],
    private readonly server: Db,
    private readonly base: Omit<ToolContext, "sawOutsideText" | "sawPersonal" | "found">,
  ) {}

  async request(name: string, rawArgs: string, turn: { chatId: string | null; sawOutsideText: boolean; sawPersonal: boolean; unattended?: boolean; found?: Source[]; brief?: boolean; /** 바로 해도 되는 도구라도 카드를 만든다. */ cardOnly?: boolean }): Promise<Outcome> {
    const ctx = { ...this.base, sawOutsideText: turn.sawOutsideText, sawPersonal: turn.sawPersonal, found: turn.found ?? [], brief: turn.brief };
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) return { kind: "error", message: `없는 도구입니다: ${name}` };

    let json: unknown;
    try {
      json = JSON.parse(rawArgs || "{}");
    } catch {
      return { kind: "error", message: "인자가 올바른 JSON이 아닙니다." };
    }
    let args = tool.input.safeParse(json);
    // 쓰지 않는 칸을 null로 채워 보내는 모델이 있다. 그것만 빼면 맞는지 본다.
    if (!args.success && json && typeof json === "object") args = tool.input.safeParse(Object.fromEntries(Object.entries(json).filter(([, value]) => value !== null)));
    if (!args.success) return { kind: "error", message: `인자가 맞지 않습니다: ${args.error.message}` };

    try {
      const askFirst = tool.level === "external"
        || (tool.level === "own" && tool.afterOutsideText === "approve" && turn.sawOutsideText)
        || (tool.level === "read" && "afterPersonal" in tool && turn.sawPersonal);
      if (!askFirst) {
        if (turn.cardOnly) return { kind: "error", message: "카드로 다시 할 수 없는 일입니다." };
        return { kind: "result", result: await this.execute(tool, args.data, ctx, { chat_id: turn.chatId }) };
      }
      if (turn.unattended) return { kind: "error", message: "혼자 도는 중이라 승인을 받을 수 없어 실행하지 않았습니다. 이미 읽은 것으로 답한다." };
      const { pinned = null, ...preview } = await tool.preview(args.data, ctx);
      const row = await this.server.insert<ApprovalRow>("approvals", {
        user_id: ctx.userId, chat_id: turn.chatId, tool: tool.name, args: args.data, preview, pinned,
      });
      return { kind: "approval", approval: visible(row) };
    } catch (error) {
      return { kind: "error", message: error instanceof Unsure ? UNSURE : publicMessage(error) };
    }
  }

  /** 저장해 둔 인자 그대로 한 번만 실행한다. 두 번 눌러도 첫 번째만 통과한다. */
  async approve(id: string): Promise<{ approval: Approval; summary: string; result?: ToolResult }> {
    const [row] = await this.server.update<ApprovalRow>("approvals", {
      id: `eq.${id}`, user_id: `eq.${this.base.userId}`,
      status: "eq.pending", expires_at: `gt.${new Date().toISOString()}`,
    }, { status: "approved", decided_at: new Date().toISOString() });
    if (!row) throw new UserError("이미 처리했거나 시간이 지난 요청입니다.", 409);

    const tool = this.tools.find((t) => t.name === row.tool);
    let result: ToolResult;
    try {
      if (!tool) throw new UserError("이 작업은 더 이상 지원하지 않습니다.");
      result = await this.execute(tool, tool.input.parse(row.args), this.approved(row), {
        chat_id: row.chat_id, approval_id: row.id,
      });
    } catch (error) {
      if (error instanceof Unsure) return { approval: await this.settle(id, { status: "unknown", error: UNSURE }), summary: UNSURE };
      const message = publicMessage(error);
      return {
        approval: await this.settle(id, { status: "failed", error: message }),
        summary: `실행하지 못했습니다. ${message}`,
      };
    }
    // 여기부터는 이미 실행됐다. 기록하지 못해도 실패로 적지 않는다. 실행 기록을 보고 나중에 바로잡는다.
    const approval = await this.settle(id, { status: "done" }).catch((error): Approval => {
      console.error("settle", id, error);
      return { ...visible(row), status: "done" };
    });
    return { approval, summary: result.report ?? result.summary, result };
  }

  async cancel(id: string): Promise<Approval> {
    const [row] = await this.server.update<ApprovalRow>("approvals", {
      id: `eq.${id}`, user_id: `eq.${this.base.userId}`, status: "eq.pending",
    }, { status: "cancelled", decided_at: new Date().toISOString() });
    if (!row) throw new UserError("이미 처리한 요청입니다.", 409);
    return visible(row);
  }

  /**
   * 실행 중에 서버가 멈춰 결과가 남지 않은 승인을 마감한다.
   * 이미 나갔을 수 있으므로 다시 실행하지 않는다. 한 번 넘게 보내는 것보다 확인을 부탁하는 편이 낫다.
   */
  async closeStuck(approvals: Approval[]): Promise<Approval[]> {
    const before = new Date(Date.now() - STUCK_MS).toISOString();
    return Promise.all(approvals.map(async (approval) => {
      if (approval.status !== "approved") return approval;
      const mine = { user_id: `eq.${this.base.userId}` };
      const [row] = await this.server.select<ApprovalRow>("approvals", {
        id: `eq.${approval.id}`, ...mine, status: "eq.approved", decided_at: `lt.${before}`,
      });
      if (!row) return approval;
      const [run] = await this.server.select<{ id: string; status: string; error: string | null }>("runs", {
        select: "id,status,error", approval_id: `eq.${approval.id}`, ...mine,
      });
      const patch = !run ? { status: "failed", error: "시작하기 전에 끊겼습니다. 아무것도 실행하지 않았습니다." }
        : run.status === "succeeded" ? { status: "done" }
        : run.status === "failed" ? { status: "failed", error: run.error }
        : (await this.found(row)) ? { status: "done" }
        : { status: "unknown", error: UNSURE };
      const [closed] = await this.server.update<ApprovalRow>("approvals",
        { id: `eq.${approval.id}`, ...mine, status: "eq.approved", decided_at: `lt.${before}` }, patch);
      if (!closed) return approval;
      return visible(closed);
    }));
  }

  private approved(row: ApprovalRow): ToolContext {
    return { ...this.base, sawOutsideText: false, sawPersonal: false, found: [], approvalId: row.id, pinned: row.pinned ?? undefined };
  }

  /** 멈춘 실행이 남긴 표시를 찾는다. 찾지 못했다고 실행되지 않은 것은 아니다. */
  private async found(row: ApprovalRow): Promise<boolean> {
    const tool = this.tools.find((t) => t.name === row.tool);
    return !!tool && !!(await verified(tool, tool.input.parse(row.args), this.approved(row)));
  }

  /** 승인을 따낸 실행 하나만 부른다. 먼저 "모름"으로 마감됐어도 실제 결과로 바로잡고, 확정된 결과는 바꾸지 않는다. */
  private async settle(id: string, patch: object): Promise<Approval> {
    const [row] = await this.server.update<ApprovalRow>("approvals",
      { id: `eq.${id}`, user_id: `eq.${this.base.userId}`, status: "in.(approved,unknown)" }, { error: null, ...patch });
    if (row) return visible(row);
    const [settled] = await this.server.select<ApprovalRow>("approvals", { id: `eq.${id}`, user_id: `eq.${this.base.userId}` });
    return visible(settled!);
  }

  private async read(tool: Tool, args: unknown, ctx: ToolContext, link: object): Promise<ToolResult> {
    // 예약된 일은 이어서 볼 대화가 없으니 내용을 남길 까닭도 없다.
    const quiet = isPrivate(tool, ctx) || ("chat_id" in link && link.chat_id === null);
    const started_at = new Date().toISOString();
    const log = (outcome: object) => this.server.insert("runs", {
      user_id: this.base.userId, tool: tool.name, input: quiet ? {} : args, ...link, started_at, finished_at: new Date().toISOString(), ...outcome,
    }).catch((error) => console.error("run log", tool.name, error));
    try {
      const result = await tool.run(args, ctx);
      await log({ status: "succeeded", output: logged(result, quiet) });
      return result;
    } catch (error) {
      await log({ status: "failed", error: publicMessage(error) });
      throw error;
    }
  }

  private async execute(tool: Tool, args: unknown, ctx: ToolContext, link: object): Promise<ToolResult> {
    // 바로 하는 읽기는 끝난 뒤 한 번만 적는다. 중간에 끊겨도 잃을 것이 없고, 외부 호출을 한 번 아낀다.
    if (tool.level === "read" && !("approval_id" in link)) return this.read(tool, args, ctx, link);
    // 승인받은 일의 인자는 승인 기록에 이미 있다. 여기에 또 베껴 두지 않는다.
    const quiet = "approval_id" in link;
    const mine = { user_id: `eq.${this.base.userId}` };
    const run = await this.server.insert<{ id: string }>("runs", {
      user_id: this.base.userId, tool: tool.name, input: quiet ? {} : args, ...link,
    });
    const finish = (patch: object) =>
      this.server.update("runs", { id: `eq.${run.id}`, ...mine }, { ...patch, finished_at: new Date().toISOString() });
    let result: ToolResult;
    try {
      result = await tool.run(args, ctx);
    } catch (error) {
      const late = error instanceof Unsure ? await verified(tool, args, ctx) : null;
      if (!late) {
        await finish({ status: error instanceof Unsure ? "unknown" : "failed", error: error instanceof Unsure ? UNSURE : publicMessage(error) })
          .catch((e) => console.error("run log", run.id, e));
        throw error;
      }
      result = late;
    }
    // 이미 실행됐으므로 기록에 실패해도 실패로 알리지 않는다. 그러면 사용자가 한 번 더 시킬 수 있다.
    await finish({ status: "succeeded", output: logged(result, quiet) }).catch((error) => console.error("run log", run.id, error));
    return result;
  }
}

async function verified(tool: Tool, args: unknown, ctx: ToolContext): Promise<ToolResult | null> {
  if (tool.level !== "external" || !tool.verify) return null;
  return tool.verify(args, ctx).catch((error) => {
    console.error("verify", tool.name, error);
    return null;
  });
}

/** 화면에 보낼 부분만 고른다. args에는 메일 본문 같은 것이 들어갈 수 있다. */
function visible({ id, chat_id, tool, preview, status, error, expires_at }: ApprovalRow): Approval {
  return { id, chat_id, tool, preview, status, error, expires_at };
}

/** 인자와 결과에 사적인 내용이 있을 수 있는 읽기인지. 그런 실행은 무엇을 언제 했는지만 적는다. */
function isPrivate(tool: Tool, ctx: ToolContext): boolean {
  return tool.level === "read" && (!!tool.needs || ctx.sawPersonal);
}

function logged(result: ToolResult, quiet: boolean): { summary: string; data?: unknown; sources?: Source[] } {
  if (quiet || result.personal) return { summary: result.summary };
  const small = JSON.stringify(result.data ?? null).length <= MAX_LOGGED;
  return { summary: result.summary, sources: result.sources, ...(small ? { data: result.data } : {}) };
}
