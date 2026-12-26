import type { Approval, Source } from "../../shared/types";
import type { Db } from "../lib/db";
import { publicMessage, UserError } from "../lib/errors";
import type { Tool, ToolContext, ToolResult } from "./tool";

const MAX_LOGGED = 4000;
const STUCK_MS = 120_000;

type Outcome =
  | { kind: "result"; result: ToolResult }
  | { kind: "approval"; approval: Approval }
  | { kind: "error"; message: string };

interface ApprovalRow extends Approval {
  args: unknown;
}

/** 모든 도구 실행이 지나가는 문. external 도구는 approve()를 거치지 않고는 실행되지 않는다. */
export class Gate {
  constructor(
    private readonly tools: Tool[],
    private readonly server: Db,
    private readonly base: Omit<ToolContext, "sawOutsideText">,
  ) {}

  async request(name: string, rawArgs: string, turn: { chatId: string; sawOutsideText: boolean }): Promise<Outcome> {
    const ctx = { ...this.base, sawOutsideText: turn.sawOutsideText };
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) return { kind: "error", message: `없는 도구입니다: ${name}` };

    if (tool.level === "own" && tool.afterOutsideText === "block" && turn.sawOutsideText) {
      return { kind: "error", message: "밖에서 읽은 글이 섞인 요청에서는 이 도구를 쓸 수 없습니다. 사용자에게 따로 말해 달라고 하세요." };
    }

    let json: unknown;
    try {
      json = JSON.parse(rawArgs || "{}");
    } catch {
      return { kind: "error", message: "인자가 올바른 JSON이 아닙니다." };
    }
    const args = tool.input.safeParse(json);
    if (!args.success) return { kind: "error", message: `인자가 맞지 않습니다: ${args.error.message}` };

    try {
      if (tool.level !== "external") {
        return { kind: "result", result: await this.execute(tool, args.data, ctx, { chat_id: turn.chatId }) };
      }
      const preview = await tool.preview(args.data, ctx);
      const row = await this.server.insert<ApprovalRow>("approvals", {
        user_id: ctx.userId, chat_id: turn.chatId, tool: tool.name, args: args.data, preview,
      });
      return { kind: "approval", approval: visible(row) };
    } catch (error) {
      return { kind: "error", message: publicMessage(error) };
    }
  }

  /** 저장해 둔 인자 그대로 한 번만 실행한다. 두 번 눌러도 첫 번째만 통과한다. */
  async approve(id: string): Promise<{ approval: Approval; summary: string }> {
    const [row] = await this.server.update<ApprovalRow>("approvals", {
      id: `eq.${id}`, user_id: `eq.${this.base.userId}`,
      status: "eq.pending", expires_at: `gt.${new Date().toISOString()}`,
    }, { status: "approved", decided_at: new Date().toISOString() });
    if (!row) throw new UserError("이미 처리했거나 시간이 지난 요청입니다.", 409);

    const tool = this.tools.find((t) => t.name === row.tool);
    try {
      if (!tool) throw new UserError("이 작업은 더 이상 지원하지 않습니다.");
      const result = await this.execute(tool, tool.input.parse(row.args), { ...this.base, sawOutsideText: false }, {
        chat_id: row.chat_id, approval_id: row.id,
      });
      return { approval: await this.settle(id, { status: "done" }), summary: result.summary };
    } catch (error) {
      const message = publicMessage(error);
      return {
        approval: await this.settle(id, { status: "failed", error: message }),
        summary: `실행하지 못했습니다. ${message}`,
      };
    }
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
      const [run] = await this.server.select<{ id: string; status: string; error: string | null }>("runs", {
        select: "id,status,error", approval_id: `eq.${approval.id}`, ...mine,
      });
      const patch = run?.status === "succeeded" ? { status: "done" }
        : { status: "failed", error: run?.error ?? "실행 중에 끊겨 결과를 알 수 없습니다. 실제로 처리됐는지 확인해 주세요." };
      const [closed] = await this.server.update<ApprovalRow>("approvals",
        { id: `eq.${approval.id}`, ...mine, status: "eq.approved", decided_at: `lt.${before}` }, patch);
      if (!closed) return approval;
      if (run?.status === "running") {
        await this.server.update("runs", { id: `eq.${run.id}`, ...mine },
          { status: "failed", error: "실행 중에 끊겼습니다.", finished_at: new Date().toISOString() });
      }
      return visible(closed);
    }));
  }

  private async settle(id: string, patch: object): Promise<Approval> {
    const [row] = await this.server.update<ApprovalRow>("approvals",
      { id: `eq.${id}`, user_id: `eq.${this.base.userId}` }, patch);
    return visible(row!);
  }

  private async execute(tool: Tool, args: unknown, ctx: ToolContext, link: object): Promise<ToolResult> {
    const mine = { user_id: `eq.${this.base.userId}` };
    const run = await this.server.insert<{ id: string }>("runs", {
      user_id: this.base.userId, tool: tool.name, input: args, ...link,
    });
    const finish = (patch: object) =>
      this.server.update("runs", { id: `eq.${run.id}`, ...mine }, { ...patch, finished_at: new Date().toISOString() });
    let result: ToolResult;
    try {
      result = await tool.run(args, ctx);
    } catch (error) {
      await finish({ status: "failed", error: publicMessage(error) });
      throw error;
    }
    await finish({ status: "succeeded", output: logged(result) });
    return result;
  }
}

/** 화면에 보낼 부분만 고른다. args에는 메일 본문 같은 것이 들어갈 수 있다. */
function visible({ id, chat_id, tool, preview, status, error, expires_at }: ApprovalRow): Approval {
  return { id, chat_id, tool, preview, status, error, expires_at };
}

function logged(result: ToolResult): { summary: string; data?: unknown; sources?: Source[] } {
  const small = JSON.stringify(result.data ?? null).length <= MAX_LOGGED;
  return { summary: result.summary, sources: result.sources, ...(small ? { data: result.data } : {}) };
}
