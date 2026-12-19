# stock

KRX 주식 거래량/종가 데이터를 수집해 Redis에 저장하고, Pug 웹 화면 + Socket.IO로 조회하는 Node.js/Express 앱입니다.
모바일 클라이언트용 JSON REST API(`/api/...`)를 함께 제공합니다.

- API 문서: [API.md](./API.md)
- 테스트: `npm test` (외부 Redis 없이 인메모리 스텁으로 REST API + 분리 서버 + Socket.IO 인증 테스트 60개 검증)
- 요구 사항: Node.js 18+, Redis (`127.0.0.1:6379` 또는 `REDIS_URL`)

## 서버 구성 (2개 Node 프로세스 분리)

| 프로세스 | 진입점 | 기본 포트 | 역할 |
|---|---|---|---|
| API + Socket.IO 서버 | `server_api.js` (`npm run start:api`) | `3001` (`API_PORT`) | `/api/*` REST API, Socket.IO 실시간 이벤트, KRX 백그라운드 동기화, Redis 세션/어댑터 |
| Web UI 서버 | `server_web.js` (`npm run start:web`) | `3000` (`WEB_PORT`) | Pug 페이지(`/`, `/check`, `/stock`, `/lotto`, `/manage-config`), 정적 파일(`/static`), 로그인/로그아웃 |
| (레거시 통합 모드) | `app.js` (`npm start` / `npm run start:combined`) | Redis `websocket_port` (기본 3000) | 위 두 역할을 한 프로세스/포트에서 함께 제공 (기존 `node app.js` 호환) |

### 실행 예시

```bash
# 터미널 1: API + Socket.IO 서버
API_PORT=3001 CORS_ORIGIN=http://localhost:3000 npm run start:api

# 터미널 2: Web UI 서버 (브라우저가 접속할 Socket.IO 서버 주소 지정)
WEB_PORT=3000 SOCKET_URL=http://localhost:3001 API_URL=http://localhost:3001 npm run start:web
```

브라우저에서 `http://localhost:3000` 접속 → 로그인 → 페이지가 `SOCKET_URL`(예: `http://localhost:3001`)로 Socket.IO에 연결합니다.

`SOCKET_URL`을 생략하면 Web UI 서버는 **요청한 호스트명 + `API_PORT`** 로 자동 계산합니다
(예: `http://192.168.0.10:3000/check` 요청 → `socket_url = http://192.168.0.10:3001`).
`API_URL`을 생략하면 `SOCKET_URL`과 동일하게 사용합니다.

레거시 통합 모드는 그대로 동작합니다:

```bash
node app.js     # 또는 npm start / npm run start:combined
```

### 환경 변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `API_HOST` | `0.0.0.0` | API + Socket.IO 서버 바인드 호스트 |
| `API_PORT` | `3001` (`PORT` 있으면 그 값) | API + Socket.IO 서버 포트 |
| `WEB_HOST` | `0.0.0.0` | Web UI 서버 바인드 호스트 |
| `WEB_PORT` | `3000` | Web UI 서버 포트 |
| `SOCKET_URL` | (자동 계산) | 브라우저가 연결할 Socket.IO 서버 URL. 예: `http://192.168.0.10:3001` |
| `API_URL` | `SOCKET_URL`과 동일 | 브라우저/클라이언트에 주입되는 API 서버 URL |
| `CORS_ORIGIN` | (모든 Origin 허용, `origin: true`) | 허용 Origin 목록(쉼표 구분) 예: `http://localhost:3000,https://stock.example.com`. 미설정/`*`이면 요청 Origin을 그대로 반영(`credentials: true`). Express와 Socket.IO 양쪽에 적용 |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis URL (설정 시 `REDIS_HOST`/`REDIS_PORT`보다 우선) |
| `REDIS_HOST` | `127.0.0.1` | Redis 호스트 |
| `REDIS_PORT` | `6379` | Redis 포트 |
| `SESSION_SECRET` | `my key` | 세션 쿠키 서명 비밀키. **두 프로세스에서 반드시 동일하게** 설정 |
| `SESSION_COOKIE_DOMAIN` | (없음) | 세션 쿠키 도메인 (예: `.example.com`) |
| `SESSION_COOKIE_SECURE` | `false` | HTTPS 전용 쿠키(`true`) |
| `SESSION_COOKIE_SAMESITE` | `lax` | 세션 쿠키 SameSite 값 |

### Socket.IO IP/포트 분리 동작 방식

1. Web UI 서버는 각 Pug 페이지를 렌더링할 때 `socket_url`, `api_url`, `websocket_host`, `socket_script_url`을 주입합니다.
   - `views/*.pug`의 인라인 스크립트: `var socket_url = "..."`, `var api_url = "..."`, `var websocket_host = "..."`.
   - Socket.IO 클라이언트 스크립트 태그: `script(src=socket_script_url)` → 분리 모드에서는 `SOCKET_URL/socket.io/socket.io.js` (API 서버에서 제공), 통합 모드에서는 `/socket.io/socket.io.js`.
2. `static/js/connect.js`는 `io(socket_url, { withCredentials: true, transports: ['websocket'], reconnection: false })`로 연결합니다. (분리 모드에서 `socket_url`이 비어 있으면 같은 Origin/`websocket_host`로 폴백)
3. API 서버의 Socket.IO는 동일한 CORS 설정(`origin/credentials`)으로 Express와 함께 동작하고, `io.engine.use(sessionMiddleware)`로 세션 쿠키를 읽습니다.
4. 로그인/세션 공유:
   - Web UI 서버의 `POST /check` 로그인과 API 서버의 `POST /api/auth/login`은 모두 같은 Redis 세션 저장소(`connect-redis`, prefix `myapp:`)와 같은 `SESSION_SECRET`을 사용합니다.
   - 따라서 Web에서 로그인해 받은 `connect.sid` 쿠키를 API 서버(`/api/*`)와 Socket.IO 핸드셰이크가 그대로 읽습니다. (같은 호스트에서 포트만 다르면 쿠키가 공유됩니다.)
   - Web과 API를 서로 다른 호스트명/IP에 두면 브라우저 쿠키가 그대로 전달되지 않으므로, 같은 호스트(IP/도메인)에서 포트만 분리하거나 `SESSION_COOKIE_DOMAIN`/리버스 프록시를 사용하세요. 모바일 앱은 API 서버의 `/api/auth/login`으로 직접 로그인하면 됩니다.
5. KRX 백그라운드 동기화(누락 거래일 수집, Redis lock `stock_fill_lock_v1`)는 API + Socket.IO 서버가 Socket.IO 연결 시 수행합니다.

### Socket.IO 인증 이벤트 (`auth:me`, `auth:login`, `auth:logout`)

웹/모바일 클라이언트는 REST API 없이 **Socket.IO만으로 로그인·세션 확인·로그아웃**을 처리할 수 있습니다.
REST `/api/auth/*`와 같은 `connect.sid` 쿠키 세션을 공유합니다. (자세한 내용과 응답 형식은 [API.md](./API.md#socketio-인증-100-websocket) 참고)

| 이벤트 | 요청 | 성공 응답 | 실패 응답 |
|---|---|---|---|
| `auth:me` | (없음, ack) | `{ ok: true, user }` | `{ ok: false, error: 'Unauthorized' }` |
| `auth:login` | `{ id, password }` + ack | `{ ok: true, user }` | `{ ok: false, error: 'Invalid credentials' }` 등 |
| `auth:logout` | (없음, ack) | `{ ok: true }` | — |

- `auth:login` 성공 시 `socket.request.session`에 사용자를 저장하고 `session.save()`로 Redis에 기록합니다.
- 브라우저(`withCredentials: true`)가 아직 `connect.sid` 쿠키를 갖고 있지 않으면, Socket.IO 핸드셰이크 응답에 `Set-Cookie: connect.sid=...`를 함께 내려줍니다(로그인 전 빈 세션 1개 발급). 그래서 `auth:login` 후 새로고침/재연결해도 `auth:me`로 로그인 상태가 유지됩니다.
- `auth:logout`은 세션의 `login`/`userInfo`를 비우고 저장하여 같은 쿠키로 REST/Socket.IO 모두 인증되지 않게 합니다.
- 예시 (브라우저, `socket.io-client`):

```js
const socket = io('http://localhost:3001', { withCredentials: true, transports: ['websocket'] });
socket.emit('auth:me', (me) => console.log(me));
socket.emit('auth:login', { id: 'admin', password: 'admin' }, (res) => console.log(res));
socket.emit('auth:logout', (res) => console.log(res));
```

### 테스트

```bash
npm test
```

- `test/api.test.js` — 기존 `/api` REST API 통합 테스트 (인메모리 Redis 스텁)
- `test/split_servers.test.js` — 설정/CORS/Socket URL 주입, API·Web 서버 분리 기동, 세션 공유, Socket.IO 핸드셰이크, 레거시 통합 모드 검증
- `test/socket_auth.test.js` — Socket.IO 인증 이벤트(`auth:me`/`auth:login`/`auth:logout`), 핸드셰이크 쿠키 발급·재연결 세션 유지·REST 세션 공유 검증 (`socket.io-client` devDependency 사용)
