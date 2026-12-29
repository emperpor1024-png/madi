import { afterEach, expect, test, vi } from "vitest";
import { exchangeCode, refreshAccess } from "../src/server/connections/google";

const env = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" } as never;
const down = () => Promise.reject(new DOMException("timeout", "TimeoutError"));
const ok = () => Promise.resolve(Response.json({ access_token: "new", expires_in: 3600 }));
afterEach(() => vi.unstubAllGlobals());

function google(...answers: (() => Promise<Response>)[]) {
  const asked = vi.fn(() => answers.shift()!());
  vi.stubGlobal("fetch", asked);
  return asked;
}

test("구글이 접근 토큰을 바로 주지 않으면 한 번만 다시 묻는다", async () => {
  let asked = google(down, ok);
  expect((await refreshAccess(env, "r")).access).toBe("new");
  expect(asked).toHaveBeenCalledTimes(2);

  asked = google(down, down);
  await expect(refreshAccess(env, "r")).rejects.toThrow("구글이 응답하지 않습니다");
  expect(asked).toHaveBeenCalledTimes(2);

  // 거절은 다시 물어도 같다.
  asked = google(() => Promise.resolve(Response.json({ error: "invalid_grant" }, { status: 400 })));
  await expect(refreshAccess(env, "r")).rejects.toThrow();
  expect(asked).toHaveBeenCalledTimes(1);
});

test("한 번만 쓸 수 있는 연결 코드는 다시 보내지 않는다", async () => {
  const asked = google(down, ok);
  await expect(exchangeCode(env, { code: "c", verifier: "v", redirectUri: "https://madi.test/" })).rejects.toThrow("구글이 응답하지 않습니다");
  expect(asked).toHaveBeenCalledTimes(1);
});
