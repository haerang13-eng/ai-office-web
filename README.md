# ai-office-web

피클 × 메타 뮤즈 × 제미나이 **3자 AI 비서실**의 정적 대시보드입니다.  
별도 빌드 없이 `index.html`, `styles.css`, `app.js`, `config.js`만으로 GitHub Pages에서 동작합니다.

- **Public 저장소** — 비밀 키를 절대 넣지 않습니다. `config.js`에는 `GOOGLE_CLIENT_ID`와 `RELAY_URL` 두 값만 둡니다.
- **로그인 게이트** — Google Identity Services의 ID 토큰을 릴레이(`POST /api/auth/google`)로 검증하고, 받은 24시간 HMAC 세션 토큰을 **`sessionStorage`에만** 보관합니다. `localStorage`는 사용하지 않습니다.
- **자동 로그아웃** — API가 `401`을 반환하면 세션을 지우고 로그인 화면으로 돌아갑니다.

---

## 파일 구성

```text
ai-office-web/
├── index.html      # 로그인 게이트 + 비서실 지시 / 에이전트 채팅방 / ⚙️ 프롬프트 탭
├── styles.css      # 4인 색상 구분, 2턴 이후 중계문 접기, 390px 모바일 반응형
├── app.js          # Google 로그인, 폴링(25s/28s), ack, 렌더링, 피드 캐시, 공통 규칙 설정
├── config.js       # GOOGLE_CLIENT_ID / RELAY_URL (현재 플레이스홀더)
└── README.md
```

---

## 지금 채워야 할 값 (`config.js`)

현재 `config.js`는 **플레이스홀더** 상태입니다. Render 배포 후 메인이 아래 두 값을 실제 값으로 바꿔 커밋·푸시합니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "<...apps.googleusercontent.com>",
  RELAY_URL: "https://<서비스>.onrender.com"
};
```

- `GOOGLE_CLIENT_ID`: Google Cloud Console에서 만든 **웹 애플리케이션** OAuth 클라이언트 ID. Gmail 주소나 클라이언트 보안 비밀번호가 아닙니다.
- `RELAY_URL`: Render 서비스 이름 바로 아래의 주소. 끝에 `/`를 붙이지 않아도 앱이 정리합니다.
- **비밀 키 금지**: `RELAY_SHARED_KEY`, `GEMINI_API_KEY`, Google 클라이언트 보안 비밀번호는 이 저장소에 넣지 않습니다. 이 사이트는 공개(Public)입니다.

값을 채우기 전에는 로그인 화면에 “설정이 아직 필요합니다” 안내가 보이고 Google 버튼이 나타나지 않습니다.

---

## GitHub Pages 설정 (사용자/메인 1회)

1. `ai-office-web` 저장소 → **Settings → Pages**.
2. **Build and deployment → Source: Deploy from a branch**.
3. **Branch: `main` / `(root)`** 선택 → **Save**.
4. 잠시 후 `https://haerang13-eng.github.io/ai-office-web/` 로 접속.

### Google Cloud OAuth 설정

- OAuth 동의 화면: **External**, 테스트 사용자에 허용할 본인 Gmail 추가.
- OAuth 클라이언트 유형: **웹 애플리케이션**.
- **승인된 JavaScript 원본**에 `https://haerang13-eng.github.io` 추가 (경로 `/ai-office-web/`는 넣지 않습니다. 원본=origin만).
- 리디렉션 URI는 비워 둡니다(ID 토큰 방식).
- 로컬 미리보기를 할 때만 `http://localhost:8000` 같은 원본을 임시 추가하고, 끝나면 제거하세요.

---

## 사용 방법

### 로그인

- 첫 화면의 **Google로 로그인** 버튼을 누릅니다.
- 릴레이가 Google ID 토큰을 검증하고 `ALLOWED_EMAILS`에 포함된 계정인지 확인하면 24시간 세션 토큰을 돌려줍니다.
- 세션은 이 탭의 `sessionStorage`에만 저장됩니다. 탭을 닫으면 사라지고, 24시간이 지나거나 서버가 `401`을 주면 자동 로그아웃됩니다.
- 헤더의 **로그아웃** 버튼으로 언제든 세션을 지울 수 있습니다.

### 탭 1 · 비서실 지시

- 대상 선택: **메타 뮤즈 / 피클 AI / 제미나이 / 전체(3명 동시 질문)**.
- `전체`를 고르면 세 명에게 **동시에 각각 1회씩** 질문합니다(대상별 독립 답변).
- `✨ 제미나이 제외` 알약을 켜 두면 제미나이를 빼고 메타 뮤즈·피클 AI에게만 보냅니다.
- **25초마다** 피드를 동기화하며, 응답이 화면에 표시되면 즉시 `/api/muse-chat/ack`로 확인을 보냅니다.
- 일부 대상이 실패해도 성공한 대상의 답변은 그대로 표시하고, 실패한 대상만 한 줄로 안내합니다.
- 전송 직후에는 폴링 주기를 기다리지 않고 피드를 바로 동기화합니다.
- 대기 항목이 여러 건이면 상태줄에 `대기 중 N명 · 대상 이름...` 형식으로 표시합니다.

### 탭 2 · 에이전트 채팅방

- **`1회 질문` / `자동 회의`** 세그먼트 토글
  - `1회 질문`: 메타 뮤즈·피클 AI·제미나이에게 동시에 1회씩 질문(제외 시 2명).
  - `자동 회의`: 뮤즈 → 피클 → 제미나이 순환. 기본값은 **제미나이 포함**(`include_gemini: true`).
- **`4턴 / 6턴 / 8턴`** 알약으로 자동 회의 턴 수를 선택합니다.
- **`✨ 제미나이 제외`** 알약은 두 모드 모두에서 **항상 표시**됩니다.
  - 기본 꺼짐 = 제미나이 포함.
  - 누르면 켜짐 = 제미나이 제외(뮤즈·피클 2명에게만 전송).
  - 라벨은 고정이며 바뀌지 않습니다.
- **28초마다** 피드를 동기화합니다. 새 메시지를 그리면 즉시 ack합니다.
- **4인 색상 구분**
  - 나: 오른쪽 노랑 `#FEE500`
  - 피클 AI: 왼쪽 민트
  - 메타 뮤즈: 왼쪽 연보라
  - 제미나이: 왼쪽 하늘색
- **2턴 이후 자동 회의 중계문**은 가운데 한 줄 배지(`N턴 · 참가자 중계 발언`)로 접힙니다. 배지를 누르면 해당 발언을 펼칩니다.
- 390px 모바일에서도 입력·상태·대화가 한 화면에 들어가도록 반응형으로 맞췄습니다.
- 자동 회의에서 질문에 AI 이름을 부르면(`"뮤즈야 …"`, `"제미나이 먼저"`, `"치치야"`) 그 AI가 1턴을 먼저 시작합니다(서버 `detect_first_speaker`). 이름이 없으면 뮤즈 → 피클 → 제미나이 순서 그대로입니다.

### 탭 3 · ⚙️ 프롬프트

- 피클·메타 뮤즈·제미나이에게 보내는 모든 질문/회의 프롬프트에 함께 붙는 **3자 공통 규칙**을 조회·수정·저장합니다(최대 1000자, 글자 수 표시).
- **기본값 복원** 버튼은 규칙을 비워(기본값=규칙 없음) 기존 동작으로 되돌립니다. 개인정보·비밀값 보호 같은 기존 안전 규칙은 규칙과 무관하게 항상 유지됩니다.
- API: `GET/PUT/POST /api/settings/prompt` (로그인 세션 인증).

### 대화 캐시 (재배포 대비)

- 로그인 중 받은 피드를 `localStorage`의 `ai-office-feed-cache-v1` 키에 캐시합니다(30일 세션 키 `ai-office-session-v1`과 별도, `id` 기준 병합, 최대 100건).
- 페이지를 열면 서버 피드를 기다리지 않고 캐시된 대화를 먼저 보여 주고, 서버 피드가 비어 있거나 재배포로 초기화됐어도 캐시된 대화를 합쳐서 표시합니다.
- 로그아웃·`401` 만료·세션 없음으로 페이지를 열 때 캐시를 삭제합니다.
- 서버 `/tmp`가 비워졌을 때 백업본을 되살리는 것은 릴레이의 `POST /api/admin/import-history` (`X-API-Key` 전용)로 합니다.

---

## 로컬 미리보기

```bash
cd ai-office-web
python3 -m http.server 8000
# 브라우저에서 http://localhost:8000 열기
```

- Google OAuth 원본에 `http://localhost:8000`을 추가해야 로그인이 됩니다.
- `config.js`의 `RELAY_URL`을 로컬 릴레이(예: `http://127.0.0.1:8000`)로 바꾸면 전체 흐름을 시험할 수 있습니다. 테스트 후 실제 주소로 되돌리고, 로컬 원본은 Google Console에서 지우세요.

---

## 문제 해결

| 증상 | 확인할 것 |
|---|---|
| “설정이 아직 필요합니다” | `config.js`에 플레이스홀더가 남아 있음. 두 값을 채워 푸시하고 Pages 배포 완료 후 새로고침. |
| Google 버튼이 안 보임 | `GOOGLE_CLIENT_ID`가 `...apps.googleusercontent.com`인지, Google Cloud의 승인된 JavaScript 원본에 `https://haerang13-eng.github.io`가 있는지 확인. |
| 로그인 후 403 | 해당 Gmail이 릴레이 `ALLOWED_EMAILS`에 없거나 이메일 미인증 계정. |
| 401로 자동 로그아웃 | 24시간 만료 또는 서버의 허용 목록 변경. 다시 로그인. |
| “릴레이 서버에 연결하지 못했습니다” | Render 무료 인스턴스가 잠들었을 수 있음. 첫 요청은 수십 초 걸릴 수 있으니 잠시 후 재시도. `RELAY_URL`이 `https://<서비스>.onrender.com`인지 확인. |
| 응답이 실패로 표시됨 | 대시보드의 `일부 실패 · 대상 (이유)` 줄과 Render 로그 확인. 제미나이는 `GEMINI_API_KEY`·무료 한도 확인. |
| Google 팝업이 차단됨 | 브라우저 팝업 허용 후 다시 시도. |
