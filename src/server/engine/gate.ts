import type { Approval, Source } from "../../shared/types";
import type { Db } from "../lib/db";
import { publicMessage, UserError } from "../lib/errors";
import type { Tool, ToolContext, ToolResult } from "./tool";

const MAX_LOGGED = 4000;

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
    private readonly ctx: ToolContext,
  ) {}

  async request(name: string, rawArgs: string, chatId: string): Promise<Outcome> {
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) return { kind: "error", message: `없는 도구입니다: ${name}` };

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
        return { kind: "result", result: await this.execute(tool, args.data, { chat_id: chatId }) };
      }
      const preview = await tool.preview(args.data, this.ctx);
      const { args: _, ...approval } = await this.server.insert<ApprovalRow>("approvals", {
        user_id: this.ctx.userId, chat_id: chatId, tool: tool.name, args: args.data, preview,
      });
      return { kind: "approval", approval };
    } catch (error) {
      return { kind: "error", message: publicMessage(error) };
    }
  }

  /** 저장해 둔 인자 그대로 한 번만 실행한다. 두 번 눌러도 첫 번째만 통과한다. */
  async approve(id: string): Promise<{ approval: Approval; summary: string }> {
    const [row] = await this.server.update<ApprovalRow>("approvals", {
      id: `eq.${id}`, user_id: `eq.${this.ctx.userId}`,
      status: "eq.pending", expires_at: `gt.${new Date().toISOString()}`,
    }, { status: "approved", decided_at: new Date().toISOString() });
    if (!row) throw new UserError("이미 처리했거나 시간이 지난 요청입니다.", 409);

    const tool = this.tools.find((t) => t.name === row.tool);
    try {
      if (!tool) throw new UserError("이 작업은 더 이상 지원하지 않습니다.");
      const result = await this.execute(tool, tool.input.parse(row.args), {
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
    const [row] = await this.server.update<Approval>("approvals", {
      id: `eq.${id}`, user_id: `eq.${this.ctx.userId}`, status: "eq.pending",
    }, { status: "cancelled", decided_at: new Date().toISOString() });
    if (!row) throw new UserError("이미 처리한 요청입니다.", 409);
    return row;
  }

  private async settle(id: string, patch: object): Promise<Approval> {
    const [row] = await this.server.update<Approval>("approvals",
      { id: `eq.${id}`, user_id: `eq.${this.ctx.userId}` }, patch);
    return row!;
  }

  private async execute(tool: Tool, args: unknown, link: object): Promise<ToolResult> {
    const mine = { user_id: `eq.${this.ctx.userId}` };
    const run = await this.server.insert<{ id: string }>("runs", {
      user_id: this.ctx.userId, tool: tool.name, input: args, ...link,
    });
    const finish = (patch: object) =>
      this.server.update("runs", { id: `eq.${run.id}`, ...mine }, { ...patch, finished_at: new Date().toISOString() });
    let result: ToolResult;
    try {
      result = await tool.run(args, this.ctx);
    } catch (error) {
      await finish({ status: "failed", error: publicMessage(error) });
      throw error;
    }
    await finish({ status: "succeeded", output: logged(result) });
    return result;
  }
}

function logged(result: ToolResult): { summary: string; data?: unknown; sources?: Source[] } {
  const small = JSON.stringify(result.data ?? null).length <= MAX_LOGGED;
  return { summary: result.summary, sources: result.sources, ...(small ? { data: result.data } : {}) };
}
