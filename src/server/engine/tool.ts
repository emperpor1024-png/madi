import { z } from "zod";
import type { Preview, ProviderId, Source } from "../../shared/types";
import type { Db } from "../lib/db";

export interface ToolContext {
  userId: string;
  /** 사용자 권한 DB. 도구는 서버 권한 DB를 받지 않는다. */
  db: Db;
  secret(id: ProviderId): Promise<string | null>;
}

export interface ToolResult {
  /** 모델에게 돌려줄 내용 */
  data: unknown;
  /** 승인 실행 뒤 대화에 남길 한 문장 */
  summary: string;
  sources?: Source[];
}

interface Base<S extends z.ZodType> {
  name: string;
  description: string;
  /** 실행 중에 화면에 보이는 말 */
  label: string;
  input: S;
  run(args: z.output<S>, ctx: ToolContext): Promise<ToolResult>;
  /** 결과에 남이 쓴 글(웹, 메일)이 섞이는 도구 */
  returnsOutsideText?: boolean;
  /** 남이 쓴 글을 읽은 뒤에는 막는다. 글 속의 지시가 비서의 기억을 바꾸는 것을 방지한다. */
  blockedAfterOutsideText?: boolean;
}

/**
 * read: 읽기만 한다. own: 내 데이터만 더한다. 둘은 바로 실행한다.
 * external: 밖으로 나가거나 되돌릴 수 없다. 미리보기가 필수이고 승인해야만 실행한다.
 */
export type Tool<S extends z.ZodType = z.ZodType> = Base<S> &
  (
    | { level: "read" | "own" }
    | { level: "external"; preview(args: z.output<S>, ctx: ToolContext): Promise<Preview> }
  );

export function defineTool<S extends z.ZodType>(tool: Tool<S>): Tool {
  return tool as unknown as Tool;
}
