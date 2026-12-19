# stock JSON REST API

모바일(Android/iOS)·웹 클라이언트가 백엔드 데이터를 사용할 수 있도록 `/api/...` 아래에 JSON REST API를 제공합니다.
기존 Pug 화면과 Socket.IO 이벤트(`req_stock_data`, `req_stock_history`, `req_locate_stock`, `req_watchlist_*` 등, 그리고 `auth:me`/`auth:login`/`auth:logout`)는 그대로 동작하며,
두 경로 모두 `include/stock_service.js`의 동일한 데이터 로직을 사용합니다.

## 공통 규칙

- 모든 응답은 JSON (`Content-Type: application/json`)입니다.
- 오류 응답은 `{ "error": "메시지" }` 형식이며 HTTP 상태 코드로 구분합니다.
  - `400` 잘못된 파라미터 (예: `date`는 `YYYYMMDD` 형식이어야 함)
  - `401` 로그인 필요 / 인증 실패
  - `403` 권한 없음 (관리자 전용)
  - `404` 리소스 없음 / 없는 `/api` 경로
  - `500` 서버 내부 오류
- CORS: Express와 Socket.IO 모두 `origin: true, credentials: true`가 기본값이며, `CORS_ORIGIN` 환경변수(쉼표 구분 Origin 목록)로 허용 Origin을 제한할 수 있습니다.
  브라우저 클라이언트는 `credentials: 'include'`(Socket.IO는 `withCredentials: true`)로 요청하면 됩니다.
- 인증: 기존 웹 앱과 같은 쿠키 세션(`connect.sid`)을 사용합니다.
  `POST /api/auth/login` 성공 시 `Set-Cookie`로 세션이 설정되며, 이후 요청에 해당 쿠키를 보내면 됩니다.
  실패한 로그인은 `401`을 반환하며 사용자 존재 여부를 노출하지 않습니다.
  서버 분리 모드에서도 두 프로세스가 같은 Redis 세션 저장소와 `SESSION_SECRET`을 사용하므로, Web UI 서버(`/check`)에서 로그인한 쿠키를 API 서버와 Socket.IO가 그대로 인식합니다.
- 서버 분리 실행(API + Socket.IO 프로세스 / Web UI 프로세스), 환경 변수(`API_HOST`, `API_PORT`, `WEB_HOST`, `WEB_PORT`, `SOCKET_URL`, `API_URL`, `CORS_ORIGIN`, `REDIS_URL` 등)는 [README.md](./README.md)를 참고하세요.
- 날짜 형식은 모두 `YYYYMMDD` (예: `20251218`)입니다.

---

## Health

### `GET /api/health`

```json
{
  "status": "ok",
  "time": "2026-12-18T08:50:00.000Z",
  "uptime": 1234.56,
  "redis": "ok" | "unavailable"
}
```

---

## Auth

### `POST /api/auth/login`

요청 본문 (별칭 허용):
- `mb_id` (또는 `id`, `userId`, `user_id`) — 사용자 ID
- `mb_password` (또는 `password`) — 비밀번호

성공 `200`:

```json
{
  "result": true,
  "user": { "id": "admin", "name": "관리자", "email": "", "profile": "관리자", "admin_yn": "Y" }
}
```

`password` 필드는 응답에 포함되지 않습니다. 실패 시 `401 { "error": "invalid credentials" }`.

### `POST /api/auth/logout`

세션을 파기합니다. 응답: `{ "result": true }`

### `GET /api/auth/me`

로그인한 사용자 정보를 반환합니다. (로그인 필요 — 아니면 `401`)

```json
{ "result": true, "user": { "id": "admin", "name": "관리자", "email": "", "profile": "관리자", "admin_yn": "Y" } }
```

---

## Socket.IO 인증 (100% WebSocket)

REST `/api/auth/*`와 같은 `connect.sid` 쿠키 세션을 Socket.IO 이벤트로도 사용할 수 있습니다.
웹/모바일 클라이언트는 별도 HTTP 요청 없이 아래 이벤트만으로 세션 확인·로그인·로그아웃을 처리할 수 있습니다.
모든 이벤트는 **ack 콜백**으로 결과를 돌려줍니다.

| 이벤트 | 요청(payload) | 성공 응답 | 실패 응답 |
|---|---|---|---|
| `auth:me` | (없음) | `{ "ok": true, "user": { ... } }` | `{ "ok": false, "error": "Unauthorized" }` |
| `auth:login` | `{ "id": "...", "password": "..." }` (`mb_id`/`mb_password` 별칭 허용) | `{ "ok": true, "user": { ... } }` | `{ "ok": false, "error": "Invalid credentials" }` 등 |
| `auth:logout` | (없음) | `{ "ok": true }` | — |

### `auth:me`

```js
socket.emit('auth:me', (res) => {
  // 로그인: { ok: true, user: { id, name, email, profile, admin_yn } }
  // 비로그인: { ok: false, error: 'Unauthorized' }
});
```

### `auth:login`

```js
socket.emit('auth:login', { id: 'admin', password: 'admin' }, (res) => {
  // 성공: { ok: true, user: { id, name, email, profile, admin_yn } }
  // 실패: { ok: false, error: 'Invalid credentials' | 'id and password are required' | 'Internal server error' }
});
```

성공 시 `socket.request.session`에 `login: true`, `userInfo`가 저장되고 `session.save()`로 세션 저장소(Redis)에 기록됩니다.
REST `POST /api/auth/login`과 같은 사용자 검증(`db.login`)과 같은 세션을 사용하므로, REST에서 로그인한 세션으로 `auth:me`가 동작하고 반대도 마찬가지입니다.
응답의 `user`에는 `password`가 포함되지 않습니다.

### `auth:logout`

```js
socket.emit('auth:logout', (res) => {
  // { ok: true }
});
```

세션의 `login`/`userInfo`를 비우고 저장하므로, 같은 `connect.sid` 쿠키로 REST `/api/auth/me`와 Socket.IO `auth:me` 모두 더 이상 인증되지 않습니다. 같은 소켓 연결에서 다시 `auth:login`할 수 있습니다.

### 세션 쿠키 발급 (WebSocket-only 클라이언트)

브라우저가 페이지를 처음 열면 `connect.sid` 쿠키가 없습니다. express-session은 세션을 변경한 HTTP 응답에만 쿠키를 내려주므로, Socket.IO 핸드셰이크(폴링 응답 또는 WebSocket 업그레이드 응답)에서 아직 로그인되지 않은 세션을 저장하고 `Set-Cookie: connect.sid=...`를 함께 내려줍니다.
따라서 브라우저는 `withCredentials: true`로 한 번 연결하기만 하면 쿠키를 받고, 이후 `auth:login` → 페이지 새로고침/재연결 시에도 `auth:me`가 로그인 상태를 유지합니다.

---

## Stocks

### `GET /api/stocks/dates`

```json
{ "dates": ["20250102", "20250103"], "latest": "20250103" }
```

- `dates`: 오름차순 정렬된 거래일 목록
- `latest`: 가장 최근 거래일 (데이터가 없으면 `null`)

### `GET /api/stocks`

요청 파라미터 (쿼리스트링):

| 파라미터 | 설명 |
|---|---|
| `date` | 조회 날짜 (`YYYYMMDD`). 생략 시 가장 최근 거래일 사용 |
| `market` | `all`(기본) \| `KOSPI` \| `KOSDAQ` |
| `name` | 종목명 부분 일치 (대소문자 무시) |
| `members` | 종목 코드 목록 (쉼표 구분: `005930,000660`) |
| `page` | 페이지 번호 (기본 `1`) |
| `pageSize` | 페이지당 개수 (기본 `10`, 최대 `500`) |
| `topN` | 기존 웹 클라이언트 호환용. 숫자면 `pageSize`를 덮어씀 (`all`이면 `pageSize` 유지) |
| `sortKey` | 정렬 기준 필드 (`pctChange`, `tradeVolume`, `closePrice`, `prevTradeVolume`, `name`, `code`, `market` 등) |
| `sortDir` | `asc` \| `desc` (기본 `desc`) |
| `sortBy5dSum` | `1`/`true`이면 최근 최대 5거래일 거래량 증감률 합(`avg5d`) 기준 정렬 |

- `sortKey`와 `sortBy5dSum`이 모두 없으면 `pctChange` 내림차순으로 정렬합니다.
- `sortBy5dSum`이 있으면 `sortDir` 방향(기본 내림차순)으로 정렬합니다.

응답 `200`:

```json
{
  "date": "20251218",
  "stocks": [
    {
      "code": "005930",
      "name": "삼성전자",
      "industry": "반도체",
      "market": "KOSPI",
      "tradeVolume": 12345678,
      "closePrice": "73000",
      "prevTradeVolume": 2345678,
      "pctChange": 12.34,
      "pctIncreases5": [1, 2, -3, 4, 5],
      "avg5d": 9
    }
  ],
  "page": 1,
  "pageSize": 10,
  "totalPages": 3,
  "totalItems": 25,
  "sortedBy": null,
  "sortedDir": null,
  "industryList": [
    {
      "induty_code": "",
      "induty_name": "반도체",
      "prevTradeVolume": 5234000,
      "tradeVolume": 7812000,
      "pctChange": 49.25,
      "members": ["005930", "000660"]
    }
  ],
  "themeList": [
    {
      "induty_code": "",
      "induty_name": "AI",
      "prevTradeVolume": 1000,
      "tradeVolume": 1200,
      "pctChange": 20,
      "members": ["005930"]
    }
  ]
}
```

- `pctChange`: 전 거래일 대비 거래량 증감률(%). 계산 불가 시 `null`.
- `pctIncreases5`: 최근 최대 5거래일의 일간 거래량 증감률(정수 반올림) 배열. 계산 불가 시 `null`.
- `avg5d`: `sortBy5dSum` 정렬 시에만 포함 (`pctIncreases5` 합).
- `sortedBy`: `sortBy5dSum` 사용 시 `"avg5d"`, `sortKey` 사용 시 해당 키, 기본 정렬 시 `null`.
- `industryList` / `themeList`: 해당 날짜의 업종/테마별 거래량 집계 (증감률 내림차순). `members`는 `industry_map`/`theme_map`이 있을 때 포함됩니다.

### `GET /api/stocks/locate`

특정 종목이 현재 필터/정렬 기준에서 몇 번째(index)이며 몇 페이지에 있는지 찾습니다.

| 파라미터 | 설명 |
|---|---|
| `date` | 필수 (`YYYYMMDD`) |
| `code` | 필수 — 찾을 종목 코드 |
| `pageSize` | 페이지당 개수 (기본 `10`) |
| `market`, `name`, `members`, `sortKey`, `sortDir`, `sortBy5dSum` | `GET /api/stocks`와 동일 |

```json
{ "found": true, "index": 3, "page": 2, "pageSize": 2, "totalItems": 4 }
```

찾지 못하면 `{ "found": false }`.

### `GET /api/stocks/:code`

`date` 쿼리(생략 시 최근 거래일)의 종목 단건 정보.

```json
{ "date": "20251218", "stock": { "code": "005930", "name": "삼성전자", "pctChange": 12.34, "...": "..." } }
```

없는 날짜/종목이면 `404`.

### `GET /api/stocks/:code/history`

| 파라미터 | 설명 |
|---|---|
| `start` | 선택 — 시작 날짜 (`YYYYMMDD`) |
| `end` | 선택 — 종료 날짜 (`YYYYMMDD`) |

```json
{
  "code": "005930",
  "history": [
    { "date": "20250102", "tradeVolume": 100, "closePrice": 70000 },
    { "date": "20250103", "tradeVolume": 120, "closePrice": 71000 }
  ]
}
```

`history`는 날짜 오름차순입니다.

### `DELETE /api/stocks/dates/:date`

해당 날짜의 주식 데이터를 삭제합니다. (로그인 필요, `req_delete_stock_date`와 동일 동작)

응답: `{ "result": true, "msg": "Deleted stock data for date 20250107" }`

---

## Industries / Themes

### `GET /api/industries?date=YYYYMMDD`

`date` 생략 시 최근 거래일. 응답: `{ "date": "20251218", "industries": [ ...industryList와 동일 형식... ] }`

### `GET /api/themes?date=YYYYMMDD`

`date` 생략 시 최근 거래일. 응답: `{ "date": "20251218", "themes": [ ...themeList와 동일 형식... ] }`

---

## Watchlist (로그인 필요)

사용자별로 Redis 해시 `watchlist:<userId>`에 저장됩니다.

### `GET /api/watchlist`

```json
{ "watchlist": [ { "code": "005930", "name": "삼성전자" } ] }
```

### `POST /api/watchlist`

요청 본문: `{ "code": "005930", "name": "삼성전자" }` (`name` 생략 가능)

```json
{ "result": true, "watchlist": [ { "code": "005930", "name": "삼성전자" } ] }
```

### `DELETE /api/watchlist/:code`

```json
{ "result": true, "watchlist": [] }
```

---

## Lotto (로그인 필요)

### `GET /api/lotto/week`

```json
{ "year": "2026", "week": "51", "dup": false, "weeks": ["50", "51"] }
```

- `dup`: 이번 주 번호 생성 여부
- `weeks`: 해당 연도에 생성된 주차 목록

### `GET /api/lotto?year=2026&week=51`

`year`/`week` 생략 시 현재 연도·주차를 사용합니다.

```json
{
  "year": "2026",
  "week": "51",
  "lotto_list": [["1","2","3","4","5","6"], ["..."], ["..."], ["..."], ["..."], ["..."], ["..."], ["..."]],
  "result": true,
  "msg": "success"
}
```

### `POST /api/lotto/make`

이번 주 번호를 생성하고 결과를 반환합니다 (`req_make_lotto`와 동일한 동작, `GET /api/lotto`와 같은 형식).

---

## Config

### `GET /api/config` (로그인 필요)

```json
{ "websocket_ip": "127.0.0.1", "websocket_port": "3000", "filter_url": "...", "vr_version": "..." }
```

### `POST /api/config` (관리자 전용)

요청 본문(일부 필드만 보내도 됨): `{ "websocketIp": "...", "websocketPort": "...", "filterUrl": "..." }`

응답: `{ "result": true }`. 관리자가 아니면 `403`.

---

## 변경 파일

- `include/stock_service.js` — 주식 조회/정렬/이력/업종·테마 집계/관찰목록 공용 서비스 (Socket.IO와 REST가 공유)
- `include/api_router.js` — `/api/...` Express 라우터
- `app.js` — 통합 모드(Web + `/api` + Socket.IO) 레거시 진입점
- `server_api.js`, `include/api_app.js`, `include/socket_handlers.js` — API + Socket.IO 전용 프로세스 진입점과 앱/Socket 핸들러
- `server_web.js`, `include/web_app.js` — Web UI 전용 프로세스 진입점과 Pug 라우트(Socket.IO/API URL 주입)
- `include/config.js`, `include/session.js`, `include/redis.js` — 환경변수 설정, 공유 세션 스토어, Redis 연결/어댑터
- `include/db.js` — 없는 사용자로 로그인 시 예외 대신 실패 결과 반환하도록 방어
- `include/socket_handlers.js` — Socket.IO 핸들러 (기존 `req_*` 이벤트 + 쿠키 세션 기반 `auth:me`, `auth:login`, `auth:logout`, 핸드셰이크 쿠키 발급)
- `test/socket_auth.test.js` — Socket.IO 인증 이벤트/세션 유지/로그아웃 통합 테스트 (`npm test`)
- `test/api.test.js`, `test/fake_redis.js` — 인메모리 Redis 스텁 기반 REST API 통합 테스트 (`npm test`)
- `test/split_servers.test.js` — 서버 분리/CORS/세션 공유/Socket URL 주입/통합 모드 테스트 (`npm test`)
