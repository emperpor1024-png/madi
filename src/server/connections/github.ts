import { Unsure, UserError } from "../lib/errors";

const headersFor = (token: string) => ({
  authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28", "user-agent": "madi",
});

export async function githubGet<T>(token: string, path: string): Promise<{ data: T; headers: Headers }> {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: headersFor(token),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.ok) return { data: await response.json(), headers: response.headers };
  console.error("github", response.status, path.split("?")[0]);
  if (response.status === 401) throw new UserError("GitHub이 토큰을 거절했습니다. 만료됐거나 지워진 토큰입니다. 설정에서 새 토큰을 넣어 주세요.");
  if (response.status === 404) throw new UserError("GitHub에서 찾을 수 없습니다. 이름이 다르거나 토큰에 그 저장소가 빠져 있습니다.", 404);
  if (response.status === 403 || response.status === 429) throw new UserError("GitHub이 요청을 거절했습니다. 토큰에 권한이 없거나 요청이 너무 잦습니다.");
  throw new UserError("GitHub이 응답하지 않습니다. 잠시 후 다시 해 주세요.", 502);
}

/** 글을 쓴다. 거절된 것이 분명하면 UserError, 처리됐을 수도 있으면 Unsure를 던진다. 다시 보내지 않는다. */
export async function githubPost<T>(token: string, path: string, body: object): Promise<T> {
  try {
    const response = await fetch(`https://api.github.com${path}`, {
      method: "POST", headers: { ...headersFor(token), "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(25_000),
    });
    if (response.ok) return (await response.json()) as T;
    console.error("github", response.status, path);
    if (response.status >= 500) throw new Unsure(`github ${response.status}`);
    if (response.status === 403) throw new UserError("GitHub이 거절했습니다. 토큰에 Issues 쓰기 권한이 있는지 확인해 주세요. 설정에서 새 토큰을 넣을 수 있습니다.");
    if (response.status === 404) throw new UserError("GitHub에서 찾을 수 없습니다. 이름이 다르거나 토큰에 그 저장소가 빠져 있습니다.", 404);
    if (response.status === 410) throw new UserError("이 저장소는 이슈를 쓰지 않습니다.");
    throw new UserError(`GitHub이 글을 받지 않았습니다. (${response.status})`);
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new Unsure("github", { cause: error });
  }
}

/** 토큰의 주인과 만료일을 확인한다. */
export async function inspectToken(token: string): Promise<{ account: string; expiresAt: string | null }> {
  if (!token.startsWith("github_pat_")) {
    throw new UserError("세분화된 토큰(github_pat_로 시작)만 받습니다. 예전 방식의 토큰은 읽기만 허용할 수 없습니다.");
  }
  const { data, headers } = await githubGet<{ login: string }>(token, "/user");
  // 예: 2027-12-26 08:00:00 UTC
  const expires = Date.parse((headers.get("github-authentication-token-expiration") ?? "").replace(" UTC", "Z").replace(" ", "T"));
  return { account: data.login, expiresAt: Number.isNaN(expires) ? null : new Date(expires).toISOString() };
}
