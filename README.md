# 마디

한마디로 일을 시키는 개인 비서. iPhone 홈 화면에 추가해 쓰는 웹앱이다.

- 화면: Preact, Vite (정적 파일)
- 서버: Cloudflare Workers, Hono (`/api/*`)
- 데이터와 로그인: Supabase

## 구조

- `src/server/engine`: 도구 루프(`loop.ts`)와 승인 게이트(`gate.ts`). 모든 도구 실행은 게이트를 지난다.
- `src/server/tools`: 도구. 파일을 만들고 `index.ts`에 한 줄을 더하면 추가된다.
- `src/server/llm`: 제공자 목록과 키 보관. 세 제공자 모두 OpenAI 호환 주소를 쓴다.
- `src/server/connections`: 구글과 GitHub 연결. 토큰을 암호화해 보관하고 도구에만 건넨다.
- `src/server/memory`: 이번 말과 관련 있는 기억만 꺼내 프롬프트에 넣는다.
- `src/server/jobs`: 자동 작업(`run.ts`), 시각 계산(`schedule.ts`), 푸시(`push.ts`)
- `src/web`: 화면
- `supabase/migrations`: DB 스키마와 RLS

## 도구의 등급

| 등급 | 뜻 | 실행 |
|---|---|---|
| `read` | 읽기만 한다 | 바로 |
| `own` | 내 데이터를 더한다 | 바로 |
| `external` | 밖으로 나가거나 되돌릴 수 없다 | 승인 카드를 누른 뒤 한 번만 |

`external` 도구가 보낸 뒤 답을 받지 못하면 다시 보내지 않는다. 승인 번호로 남긴 표시를 찾아 정확히 맞으면 완료로, 아니면 "확인 필요"로 둔다.

| 도구 | 표시 |
|---|---|
| 메일 | `X-Madi-Id` 머리글 |
| 일정 추가 | 일정 번호가 승인 번호 |
| 일정 수정 | 일정의 비공개 속성 `madi`. 카드를 만든 뒤 일정이 바뀌었으면(etag) 고치지 않는다 |
| GitHub | 글 끝의 보이지 않는 주석 `<!-- madi:번호 -->` |

## 음성

대화 화면이 열려 있는 동안 늘 듣는다. 설정에서 끌 수 있다(`hands-free.tsx`). 말소리가 난 토막만 저장한 Groq 키(없으면 OpenAI 키)로 글로 바꿔 보고, 문장 앞이나 말끝에 "자비스"가 있을 때만 부른 것으로 본다. 홈 화면 웹앱에서는 브라우저의 음성 인식이 되지 않아 이렇게 한다. 부르지 않은 말도 가리려면 Groq(없으면 OpenAI)으로 보내야 한다. 마디 서버는 그 말을 버리고, 녹음은 저장하지 않는다. Groq은 기본으로 보관하지 않지만 오류나 남용을 살필 때 최대 30일 남길 수 있고, [Data Controls](https://console.groq.com/settings/data-controls)에서 끌 수 있다. 1분에 20번 넘게 보내면 서버가 막는다. 시킨 말이면 글로 바꾼 요청 안에서 바로 답하기 시작한다. 부르면 말하는 화면으로 바뀌고, 말이 끝나면 알아서 멈춰 시킨다. 답은 기기에 있는 한국어 목소리로 읽고(설정에서 고른다), 그 뒤 8초는 다시 부르지 않아도 듣는다. 읽는 중에 "자비스"라고 하면 멈추고 "말씀하십시오."라고 한 뒤 듣는다. 이때 들은 말은 불렀는지만 보고 일을 시키지 않는다. 대답에 "자비스"가 들어 있으면 제 소리에 멈추지 않게 듣지 않는다. 화면이 가려지면 마이크를 놓는다.

`/#/listen`은 그 화면에서만 듣기를 켠다. 주소에는 할 말을 싣지 못한다. 남이 만든 링크가 일을 시키지 못하게 하려는 것이다.

## 다시 하기

실행 기록에서 실패로 확정된 것만 한 번씩 다시 한다. 자동 작업은 다음 1분에 돌고, 승인했던 일은 지금 상태로 새 카드를 만들어 다시 승인받는다. 그러려고 실패한 승인의 인자만 7일 동안 둔다. "확인 필요"는 이미 나갔을 수 있어 다시 하지 않는다.

## 자동 작업

크론이 1분마다 `tick()`을 부르고, 때가 된 일을 한 번에 하나씩 한다.

| 종류 | 하는 일 | AI |
|---|---|---|
| `remind` | 정한 말을 알린다 | 쓰지 않음 |
| `mail`, `github` | 새 메일, 이슈와 PR 변동을 알린다 | 쓰지 않음 |
| `brief` | 때마다 조사하고 정리한다 | 씀 |
| `watch` | 지난번 결과와 달라졌을 때만 알린다 | 씀 |

- 혼자 돌 때 AI에게는 읽기 도구(`UNATTENDED`)만 준다. 승인 카드도 만들지 않는다.
- AI를 쓰는 일은 모두 합쳐 하루 16번까지다. 돌 때마다 `use_ai_run()`이 센다. Groq 무료의 하루 요청 수를 대화와 나눠 쓴다.
- 결과, 알림, 기록, 어디까지 봤는지(`checked_until`)는 `finish_job()`이 한 번에 저장한다. 실패하면 모두 그대로라 다음에 같은 곳부터 다시 본다.
- 푸시에는 내용을 싣지 않는다. 신호를 받은 기기가 로그인된 채로 `/api/alerts/waiting`에서 가져가고, 화면에 띄운 뒤 `/api/alerts/shown`으로 알린다.
- 푸시 서명 키는 처음 켤 때 서버가 만들어 `MASTER_KEY`로 잠가 둔다.
- 서울 새벽 3시가 지나면 하루에 한 번 90일 지난 실행 기록과 승인 내용, 30일 지난 알림을 지운다.

## 비밀 값

Cloudflare의 Workers & Pages > madi > Settings > Variables and Secrets에만 둔다.

- `SUPABASE_SECRET_KEY`: Supabase의 Project Settings > API Keys > Secret keys
- `MASTER_KEY`: 저장한 키를 암호화하는 32바이트 난수(base64). 바꾸면 AI 키를 모두 다시 넣어야 한다.

- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: Google Cloud의 Google Auth Platform에서 만든 웹 애플리케이션 클라이언트. 리디렉션 URI는 `https://<앱 주소>/api/oauth/google/callback`

AI와 검색 키, GitHub 토큰은 앱의 설정 화면에서 넣는다.

## 암호화 키 바꾸기

암호문마다 몇 번째 키로 잠갔는지(`key_version`) 적혀 있다.

1. `openssl rand -base64 32`로 만든 값을 `MASTER_KEY_2`로 넣는다. 이때부터 새로 저장하는 것은 2번 키로 잠기고, 예전 것은 1번 키로 읽는다.
2. 앱의 설정에서 AI 키와 검색 키를 다시 넣고 구글과 GitHub을 다시 연결한다. `push_keys`를 비우고 기기마다 알림을 다시 켠다.
3. `secrets`, `connections`, `push_keys`에 `key_version = 1`인 줄이 없는지 확인하고, 없으면 `MASTER_KEY`의 값도 새 난수로 바꾼다.

2번을 마치기 전이라도 `MASTER_KEY_2`를 지우지 않는다. 지우면 그사이 새로 저장한 것을 열 수 없다.

## 개발

```
npm install
npm test        # 로컬 Postgres 16이 필요하다 (PG_BIN으로 경로 지정)
npm run build
```

`main`에 올리면 Cloudflare가 빌드하고 배포한다.

## 기기로 로그인 (패스키)

- Supabase의 Authentication > Passkeys에서 켠다. RP ID는 앱 주소의 호스트 전체, Origin은 앱 주소다. RP ID를 바꾸면 등록한 기기를 모두 다시 등록해야 한다.
- 등록한 기기로 한 번 로그인하면 비밀번호 로그인이 막힌다. 이미 로그인한 기기는 그대로 쓴다.
- 비밀번호를 잊었으면 Supabase의 Authentication > Users에서 메일 링크를 보낸다. 링크를 누르면 설정이 열리고, 거기서 기기를 등록한다. Site URL이 앱 주소여야 한다. 기기 로그인을 확인한 뒤에는 링크로도 들어올 수 없다.
- 비밀번호는 마디 서버가 막는다. 비밀번호와 Supabase 공개 키를 둘 다 아는 사람은 Supabase에 직접 로그인해 데이터를 읽을 수 있다. 공개 키는 `wrangler.jsonc`에 있으므로, 저장소를 볼 수 있는 사람에게는 비밀번호가 마지막 방어선이다. 다른 곳에 쓰지 않는 긴 비밀번호를 쓴다.
- 이미 로그인한 다른 기기를 끊으려면 설정에서 "다른 기기 모두 로그아웃"을 누른다.
- 기기를 모두 잃어버리면 같은 화면에서 기능을 끄고 비밀번호로 들어온다. 다시 켠 뒤 앱의 설정에서 잃어버린 기기를 지운다.
- 패스키는 iCloud 키체인을 따라 같은 Apple 계정의 다른 기기에서도 쓸 수 있다.

## 집사 목소리

설정 > 음성에서 켜면 [Supertonic 3](https://huggingface.co/Supertone/supertonic-3)의 기본 목소리 M1을 이 기기에 받아(약 400MB) 답을 기기 안에서 소리로 만든다. 대답의 글과 소리는 이 과정에서 밖으로 나가지 않는다. 모델 파일을 받을 때만 Hugging Face에 접속한다. 늦거나 실패하면 기기 목소리로 읽는다.

- 모델은 저장소에 넣지 않고 Hugging Face의 정해 둔 판에서 바로 받는다. 받으면서 SHA-256을 `src/shared/butler-files.ts`의 값과 비교하고, 다르면 저장하지 않는다. 모델은 OpenRAIL-M, 돌리는 도구(onnxruntime-web)는 MIT 라이선스다.
- 켜다가 앱이 꺼졌거나 한마디에 2.5초가 넘게 걸리면 스스로 꺼 둔다.
