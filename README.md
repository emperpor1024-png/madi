# 마디

한마디로 일을 시키는 개인 비서. iPhone 홈 화면에 추가해 쓰는 웹앱이다.

- 화면: Preact, Vite (정적 파일)
- 서버: Cloudflare Workers, Hono (`/api/*`)
- 데이터와 로그인: Supabase

## 구조

- `src/server/engine`: 도구 루프(`loop.ts`)와 승인 게이트(`gate.ts`). 모든 도구 실행은 게이트를 지난다.
- `src/server/tools`: 도구. 파일을 만들고 `index.ts`에 한 줄을 더하면 추가된다.
- `src/server/llm`: 제공자 목록과 키 보관. 세 제공자 모두 OpenAI 호환 주소를 쓴다.
- `src/server/memory`: 이번 말과 관련 있는 기억만 꺼내 프롬프트에 넣는다.
- `src/web`: 화면
- `supabase/migrations`: DB 스키마와 RLS

## 도구의 등급

| 등급 | 뜻 | 실행 |
|---|---|---|
| `read` | 읽기만 한다 | 바로 |
| `own` | 내 데이터를 더한다 | 바로 |
| `external` | 밖으로 나가거나 되돌릴 수 없다 | 승인 카드를 누른 뒤 한 번만 |

## 비밀 값

Cloudflare의 Workers & Pages > madi > Settings > Variables and Secrets에만 둔다.

- `SUPABASE_SECRET_KEY`: Supabase의 Project Settings > API Keys > Secret keys
- `MASTER_KEY`: 저장한 키를 암호화하는 32바이트 난수(base64). 바꾸면 AI 키를 모두 다시 넣어야 한다.

AI와 검색 키는 앱의 설정 화면에서 넣는다.

## 개발

```
npm install
npm test        # 로컬 Postgres 16이 필요하다 (PG_BIN으로 경로 지정)
npm run build
```

`main`에 올리면 Cloudflare가 빌드하고 배포한다.
