import { z } from "zod";
import { githubGet, githubPost } from "../connections/github";
import { defineTool, sameAccount, type ToolContext, type ToolResult } from "../engine/tool";

const repo = z.string().regex(/^([\w.-]{1,100}\/)?[\w.-]{1,100}$/).refine((r) => !r.split("/").some((s) => /^\.+$/.test(s)))
  .describe("주인/이름. 사용자 자신의 저장소면 이름만 써도 된다. 예: octocat/hello, hello");

export const fullName = (name: string, account: string) => (name.includes("/") ? name : `${account}/${name}`);

interface Repo { full_name: string; description: string | null; private: boolean; pushed_at: string; open_issues_count: number; html_url: string }
interface Issue {
  number: number; title: string; state: string; body: string | null; html_url: string; updated_at: string; comments: number;
  user: { login: string } | null; labels: { name: string }[]; pull_request?: { merged_at: string | null };
}
interface Comment { html_url: string; user: { login: string } | null; created_at: string; body: string | null }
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

const DAY_MS = 86_400_000;
const post = z.string().trim().min(1).max(20_000);

/** 화면에 보이지 않는 표시. 결과를 모를 때 이 글이 올라갔는지 정확히 가려낸다. */
const mark = (ctx: ToolContext) => `<!-- madi:${ctx.approvalId} -->`;
const signed = (body: string, ctx: ToolContext) => `${body}\n\n${mark(ctx)}`;

const posted = (what: string, title: string, url: string): ToolResult => ({
  outsideText: false, personal: true, data: { done: true }, summary: what, report: `${what}\n\n${title}`, sources: [{ title, url }],
});
const issuePosted = (issue: Issue) => posted("GitHub에 이슈를 올렸습니다.", `#${issue.number} ${issue.title}`, issue.html_url);
const commentPosted = (number: number, url: string) => posted("GitHub에 댓글을 달았습니다.", `#${number}에 단 댓글`, url);

export const githubIssue = defineTool({
  name: "github_create_issue",
  description: "저장소에 새 이슈를 올린다.",
  label: "GitHub 이슈 올리기",
  level: "external",
  needs: "github",
  input: z.object({ repo, title: z.string().trim().min(1).max(250), body: post }),
  async preview({ repo: name, title, body }, ctx) {
    const { token, account } = await ctx.access("github");
    const { data } = await githubGet<Repo>(token, `/repos/${fullName(name, account)}`);
    return {
      title: "이 이슈를 올릴까요?",
      fields: [
        { label: "올리는 계정", value: account },
        { label: "저장소", value: `${data.full_name} (${data.private ? "비공개" : "공개. 누구나 볼 수 있습니다"})` },
        { label: "제목", value: title }, { label: "내용", value: body },
      ],
      confirm: "올리기",
      pinned: account,
    };
  },
  async run({ repo: name, title, body }, ctx) {
    const { token, account } = await ctx.access("github");
    sameAccount(account, ctx);
    return issuePosted(await githubPost<Issue>(token, `/repos/${fullName(name, account)}/issues`, { title, body: signed(body, ctx) }));
  },
  async verify({ repo: name }, ctx) {
    const { token, account } = await ctx.access("github");
    const { data } = await githubGet<Issue[]>(token, `/repos/${fullName(name, account)}/issues?state=all&sort=created&per_page=20`);
    const found = data.find((i) => i.body?.includes(mark(ctx)));
    return found ? issuePosted(found) : null;
  },
});

export const githubComment = defineTool({
  name: "github_comment",
  description: "이슈나 PR에 댓글을 단다.",
  label: "GitHub 댓글 달기",
  level: "external",
  needs: "github",
  input: z.object({ repo, number: z.number().int().positive(), body: post }),
  async preview({ repo: name, number, body }, ctx) {
    const { token, account } = await ctx.access("github");
    const full = fullName(name, account);
    const { data } = await githubGet<Issue>(token, `/repos/${full}/issues/${number}`);
    return {
      title: "이 댓글을 달까요?",
      fields: [{ label: "올리는 계정", value: account }, { label: "어디에", value: `${full} #${number}\n${data.title}` }, { label: "내용", value: body }],
      confirm: "댓글 달기",
      pinned: account,
    };
  },
  async run({ repo: name, number, body }, ctx) {
    const { token, account } = await ctx.access("github");
    sameAccount(account, ctx);
    const comment = await githubPost<Comment>(token, `/repos/${fullName(name, account)}/issues/${number}/comments`, { body: signed(body, ctx) });
    return commentPosted(number, comment.html_url);
  },
  async verify({ repo: name, number }, ctx) {
    const { token, account } = await ctx.access("github");
    const since = new Date(Date.now() - DAY_MS).toISOString();
    const { data } = await githubGet<Comment[]>(token, `/repos/${fullName(name, account)}/issues/${number}/comments?per_page=100&since=${since}`);
    const found = data.find((c) => c.body?.includes(mark(ctx)));
    return found ? commentPosted(number, found.html_url) : null;
  },
});
