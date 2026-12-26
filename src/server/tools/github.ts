import { z } from "zod";
import { githubGet } from "../connections/github";
import { defineTool } from "../engine/tool";

const repo = z.string().regex(/^([\w.-]{1,100}\/)?[\w.-]{1,100}$/).refine((r) => !r.split("/").some((s) => /^\.+$/.test(s)))
  .describe("주인/이름. 사용자 자신의 저장소면 이름만 써도 된다. 예: octocat/hello, hello");

const fullName = (name: string, account: string) => (name.includes("/") ? name : `${account}/${name}`);

interface Repo { full_name: string; description: string | null; private: boolean; pushed_at: string; open_issues_count: number; html_url: string }
interface Issue {
  number: number; title: string; state: string; body: string | null; html_url: string; updated_at: string; comments: number;
  user: { login: string } | null; labels: { name: string }[]; pull_request?: { merged_at: string | null };
}
interface Comment { user: { login: string } | null; created_at: string; body: string | null }
interface Commit { sha: string; html_url: string; commit: { message: string; author: { name: string; date: string } | null } }

const firstLine = (text: string) => text.split("\n")[0]!.slice(0, 200);

export const githubRepos = defineTool({
  name: "github_repos",
  description: "연결한 GitHub의 저장소를 최근에 바뀐 순서로 본다. 저장소 이름을 모를 때만 쓴다.",
  label: "GitHub 저장소 보기",
  level: "read",
  needs: "github",
  input: z.object({}),
  async run(_, ctx) {
    const { token } = await ctx.access("github");
    const { data } = await githubGet<Repo[]>(token, "/user/repos?sort=pushed&per_page=30");
    return {
      outsideText: data.length > 0,
      personal: true,
      data: { repos: data.map((r) => ({ repo: r.full_name, about: r.description?.slice(0, 150), private: r.private, pushed_at: r.pushed_at, open_issues: r.open_issues_count })) },
      summary: `저장소 ${data.length}개를 찾았습니다.`,
      sources: data.slice(0, 10).map((r) => ({ title: r.full_name, url: r.html_url })),
    };
  },
});

export const githubList = defineTool({
  name: "github_list",
  description: "저장소의 이슈와 PR 20개, 또는 커밋 10개를 최근 순서로 본다.",
  label: "GitHub 목록 보기",
  level: "read",
  needs: "github",
  input: z.object({
    repo,
    kind: z.enum(["issues", "commits"]).describe("issues에는 PR도 함께 나온다"),
    state: z.enum(["open", "closed", "all"]).default("open").describe("issues에만 쓴다"),
  }),
  async run({ repo: name, kind, state }, ctx) {
    const { token, account } = await ctx.access("github");
    const repo = fullName(name, account);
    if (kind === "commits") {
      const { data } = await githubGet<Commit[]>(token, `/repos/${repo}/commits?per_page=10`);
      return {
        outsideText: data.length > 0,
        personal: true,
        data: { commits: data.map((c) => ({ sha: c.sha.slice(0, 7), message: firstLine(c.commit.message), by: c.commit.author?.name, at: c.commit.author?.date })) },
        summary: `커밋 ${data.length}개를 찾았습니다.`,
        sources: data.slice(0, 10).map((c) => ({ title: firstLine(c.commit.message), url: c.html_url })),
      };
    }
    const { data } = await githubGet<Issue[]>(token, `/repos/${repo}/issues?state=${state}&sort=updated&per_page=20`);
    return {
      outsideText: data.length > 0,
      personal: true,
      data: { items: data.map((i) => ({ number: i.number, type: i.pull_request ? "PR" : "이슈", title: i.title, state: i.pull_request?.merged_at ? "merged" : i.state, by: i.user?.login, labels: i.labels.map((l) => l.name), comments: i.comments, updated_at: i.updated_at })) },
      summary: `이슈와 PR ${data.length}개를 찾았습니다.`,
      sources: data.slice(0, 10).map((i) => ({ title: `#${i.number} ${i.title}`, url: i.html_url })),
    };
  },
});

export const githubRead = defineTool({
  name: "github_read",
  description: "이슈나 PR 하나의 본문과 최근 댓글을 읽는다. 코드 변경 내용과 줄마다 단 리뷰는 나오지 않는다.",
  label: "GitHub 글 읽기",
  level: "read",
  needs: "github",
  input: z.object({ repo, number: z.number().int().positive() }),
  async run({ repo, number }, ctx) {
    const { token, account } = await ctx.access("github");
    const path = `/repos/${fullName(repo, account)}/issues/${number}`;
    const { data: issue } = await githubGet<Issue>(token, path);
    // 댓글은 오래된 순서로 온다. 마지막 쪽을 봐야 최근 것이 나온다.
    const page = Math.max(1, Math.ceil(issue.comments / 10));
    const comments = issue.comments ? (await githubGet<Comment[]>(token, `${path}/comments?per_page=10&page=${page}`)).data : [];
    return {
      outsideText: true,
      personal: true,
      data: {
        title: issue.title, type: issue.pull_request ? "PR" : "이슈", state: issue.pull_request?.merged_at ? "merged" : issue.state,
        by: issue.user?.login, body: (issue.body ?? "").slice(0, 4000), comment_count: issue.comments,
        recent_comments: comments.map((c) => ({ by: c.user?.login, at: c.created_at, body: (c.body ?? "").slice(0, 700) })),
      },
      summary: `#${number}을 읽었습니다.`,
      sources: [{ title: `#${number} ${issue.title}`, url: issue.html_url }],
    };
  },
});
