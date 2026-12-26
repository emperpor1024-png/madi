/** 사용자에게 그대로 보여 줘도 되는 오류. 이 밖의 오류는 내용을 숨긴다. */
export class UserError extends Error {
  constructor(message: string, readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503 = 400) {
    super(message);
  }
}

export function publicMessage(error: unknown): string {
  if (error instanceof UserError) return error.message;
  console.error(error);
  return "처리하지 못했습니다. 잠시 후 다시 시도해 주세요.";
}

/** 밖으로 보낸 요청이 처리됐는지 모른다. 실패로 다루면 사용자가 두 번 보낼 수 있다. */
export class Unsure extends Error {}
