import { z } from "zod";
import type { Preview, ProviderId, Source } from "../../shared/types";
import type { Db } from "../lib/db";

export interface ToolContext {
  userId: string;
  /** 사용자 권한 DB. 도구는 서버 권한 DB를 받지 않는다. */
  db: Db;
  secret(id: ProviderId): Promise<string | null>;
  /** 이번 차례에 남이 쓴 글(웹, 메일)을 이미 읽었는지 */
  sawOutsideText: boolean;
}

export interface ToolResult {
  /** 모델에게 돌려줄 내용 */
  data: unknown;
  /** data에 남이 쓴 글이 섞였는지. 빠뜨리면 타입 검사에서 걸리도록 필수로 둔다. */
  outsideText: boolean;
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
}

type PreviewOf<S extends z.ZodType> = (args: z.output<S>, ctx: ToolContext) => Promise<Preview>;

/**
 * read: 읽기만 한다. own: 내 데이터만 더한다. 둘은 바로 실행한다.
 * own은 남이 쓴 글을 읽은 뒤에도 실행할지 정해야 한다. 글 속의 지시가 앞으로의 행동을 바꿀 수 있으면 approve로 두고 승인을 받는다.
 * external: 밖으로 나가거나 되돌릴 수 없다. 미리보기가 필수이고 승인해야만 실행한다.
 */
export type Tool<S extends z.ZodType = z.ZodType> = Base<S> &
  (
    | { level: "read" }
    | { level: "own"; afterOutsideText: "allow" }
    | { level: "own"; afterOutsideText: "approve"; preview: PreviewOf<S> }
    | { level: "external"; preview: PreviewOf<S> }
  );

export function defineTool<S extends z.ZodType>(tool: Tool<S>): Tool {
  return tool as unknown as Tool;
}
