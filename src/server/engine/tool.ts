import { z } from "zod";
import type { Preview, ConnectionId, ProviderId, Source } from "../../shared/types";
import type { Access } from "../connections/store";
import type { Db } from "../lib/db";
import { UserError } from "../lib/errors";

export interface ToolContext {
  userId: string;
  /** 사용자 권한 DB. 도구는 서버 권한 DB를 받지 않는다. */
  db: Db;
  secret(id: ProviderId): Promise<string | null>;
  /** 연결한 서비스의 접근 토큰. 연결이 없거나 끝났으면 이유를 담아 던진다. */
  access(id: ConnectionId): Promise<Access>;
  /** 이번 차례에 남이 쓴 글(웹, 메일)을 이미 읽었는지 */
  sawOutsideText: boolean;
  /** 이번 차례에 웹에서 찾은 곳 */
  found: Source[];
  /** 말로 물어 짧게 답할 차례인지. 많이 읽을수록 무료 한도에 걸려 답이 늦어진다. */
  brief?: boolean;
  /** 이 대화에 메일, 일정, GitHub 내용이 나왔는지 */
  sawPersonal: boolean;
  /** 승인받아 실행할 때만 있다. 밖에 남기는 고유 표시로 써서, 결과를 모를 때 정말 처리됐는지 찾는다. */
  approvalId?: string;
  /** 미리보기를 만들 때 본 대상의 판 */
  pinned?: string;
}

export interface ToolResult {
  /** 모델에게 돌려줄 내용 */
  data: unknown;
  /** data에 남이 쓴 글이 섞였는지. 빠뜨리면 타입 검사에서 걸리도록 필수로 둔다. */
  outsideText: boolean;
  /** 메일처럼 사적인 내용. 실행 기록에는 요약만 남긴다. */
  personal?: boolean;
  /** 승인 실행 뒤 대화에 남길 한 문장 */
  summary: string;
  sources?: Source[];
  /** 승인 실행 뒤 summary 대신 보여 줄 내용 */
  report?: string;
}

interface Base<S extends z.ZodType> {
  name: string;
  description: string;
  /** 실행 중에 화면에 보이는 말 */
  label: string;
  input: S;
  /** 이 서비스를 연결했을 때만 AI에게 알려 준다. */
  needs?: ConnectionId;
  run(args: z.output<S>, ctx: ToolContext): Promise<ToolResult>;
}

type PreviewOf<S extends z.ZodType> = (args: z.output<S>, ctx: ToolContext) => Promise<Preview & { pinned?: string }>;

/**
 * read: 읽기만 한다. own: 내 데이터만 더한다. 둘은 바로 실행한다.
 * own은 남이 쓴 글을 읽은 뒤에도 실행할지 정해야 한다. 글 속의 지시가 앞으로의 행동을 바꿀 수 있으면 approve로 두고 승인을 받는다.
 * external: 밖으로 나가거나 되돌릴 수 없다. 미리보기가 필수이고 승인해야만 실행한다.
 */
export type Tool<S extends z.ZodType = z.ZodType> = Base<S> &
  (
    | { level: "read" }
    /** 사적인 내용이 나온 대화에서는 승인을 받는 읽기. 인자가 다른 회사로 나가는 도구에 쓴다. */
    | { level: "read"; afterPersonal: "approve"; preview: PreviewOf<S> }
    | { level: "own"; afterOutsideText: "allow" }
    | { level: "own"; afterOutsideText: "approve"; preview: PreviewOf<S> }
    | {
      level: "external"; preview: PreviewOf<S>;
      /** 실행했는지 모를 때 approvalId로 남긴 표시를 찾는다. 정확히 맞는 것이 있을 때만 결과를 돌려준다. */
      verify?(args: z.output<S>, ctx: ToolContext): Promise<ToolResult | null>;
    }
  );

/** 카드를 만든 뒤 다른 계정으로 다시 연결했으면 카드에 적힌 계정과 달라지므로 멈춘다. */
export function sameAccount(account: string, ctx: ToolContext): void {
  if (account !== ctx.pinned) throw new UserError("카드를 만든 뒤에 연결한 계정이 바뀌어 실행하지 않았습니다. 다시 부탁해 주세요.");
}

export function defineTool<S extends z.ZodType>(tool: Tool<S>): Tool {
  return tool as unknown as Tool;
}
