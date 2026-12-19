# stock

KRX 주식 거래량/종가 데이터를 수집해 Redis에 저장하고, Pug 웹 화면 + Socket.IO로 조회하는 Node.js/Express 앱입니다.
모바일 클라이언트용 JSON REST API(`/api/...`)를 함께 제공합니다.

- API 문서: [API.md](./API.md)
- 테스트: `npm test` (외부 Redis 없이 인메모리 스텁으로 REST API + 분리 서버 + Socket.IO 인증 + 로깅/start-stop 테스트 67개 검증)
- 요구 사항: Node.js 18+, Redis (`127.0.0.1:6379` 또는 `REDIS_URL`)
- 로깅: `log4js`(^6.9.1) 일자별 파일 로그 + 콘솔 (`logs/app-YYYY-MM-DD.log`, `logs/error-YYYY-MM-DD.log`)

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

### 백그라운드 실행: `api:start` / `api:stop` / `api:status` / `api:restart` (Windows PowerShell)

`npm run start:api`는 터미널을 계속 켜 두어야 하는 **포그라운드** 실행입니다.
터미널을 닫아도 계속 돌아가는 백그라운드 실행은 `api:*` 스크립트를 사용합니다
(`scripts/server_ctl.js`가 `server_api.js`를 detached + hidden 프로세스로 띄웁니다).

```powershell
# stock 폴더에서 (PowerShell)
cd stock

# 필요하면 환경 변수 설정 (선택)
$env:API_PORT = "3001"
$env:CORS_ORIGIN = "http://localhost:3000"

npm run api:start      # 백그라운드 시작 -> PID는 logs/server_api.pid 에 기록, 터미널은 바로 돌아옴
npm run api:status     # 실행 중이면: [api] running (pid 12345) - daemon log: ...\logs\server_api.daemon.log
npm run api:restart    # 중지 후 다시 시작
npm run api:stop       # 중지 (PID 파일 삭제)
```

- `api:start`는 PID 파일(`logs/server_api.pid`)을 쓰고, 시작 직후 잠깐(약 0.8초) 살아 있는지 확인한 뒤 터미널을 반환합니다. 바로 죽으면 `logs/server_api.daemon.log`의 마지막 내용을 보여 주고 종료 코드 1로 실패합니다.
- 이미 실행 중이면 새로 띄우지 않고 `[api] already running (pid ...)`만 출력합니다.
- `api:stop`은 실행 중인 PID에 종료 신호를 보내고, Windows에서는 종료되지 않으면 `taskkill /PID <pid> /T /F`로 확실히 정리합니다.
- 프로세스의 stdout/stderr는 `logs/server_api.daemon.log`에 추가됩니다 (`[api]` 시작/오류 스택 등). 실제 애플리케이션 로그는 아래의 일자별 `log4js` 파일에 남습니다.
- Linux/macOS에서도 같은 명령이 동작합니다 (`npm run api:start` 등). 포그라운드 실행(`npm run start:api`)은 그대로 유지됩니다.

### 로그 (log4js 일자별 파일, `logs/`)

`include/logger.js`가 `log4js`를 설정하며 `server_api.js`(API + Socket.IO 서버)와 `include/socket_handlers.js`가 이 로거를 사용합니다.

| 파일 | 내용 |
|---|---|
| `logs/app-YYYY-MM-DD.log` | 일반 로그 (`info` 이상: info/warn/error). 날짜별 1개 파일 |
| `logs/error-YYYY-MM-DD.log` | 오류 로그 (`error` 이상만). 날짜별 1개 파일 |
| `logs/server_api.daemon.log` | 백그라운드 프로세스의 stdout/stderr (시작 실패 스택 등) |
| `logs/server_api.pid` | 백그라운드 프로세스 PID |

- 파일명 패턴은 `yyyy-MM-dd`이며 항상 날짜가 붙습니다 (`alwaysIncludePattern: true`, `keepFileExt: true`, `fileNameSep: '-'`).
- 콘솔 appender도 함께 설정되어 `npm run start:api` 같은 포그라운드 실행에서는 터미널에도 그대로 출력됩니다.
- 남기는 이벤트: 서버 시작/리스닝/종료/오류, Socket.IO `connection`(`socket.id`), `disconnect`(`reason`), `auth:me`(인증된 사용자 id 또는 unauthorized), `auth:login`(시도한 사용자 id, 성공/실패 사유), `auth:logout`(사용자 id), 그 밖의 소켓 핸들러 오류.
- **비밀번호는 절대 로그에 기록하지 않습니다.** (`auth:login`은 사용자 id와 실패 사유만 남깁니다.)
- 로그 폴더를 바꾸려면 `LOG_DIR`, 레벨을 바꾸려면 `LOG_LEVEL` 환경 변수를 사용하세요. 기본값은 `<stock>/logs`입니다.
- `logs/`와 `*.pid`, `*.log`는 `.gitignore`에 포함되어 커밋되지 않습니다.
- 로그 파일은 30일(app)·90일(error)까지 보관(`numBackups`)합니다.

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
- `test/logger.test.js` — 일자별 `logs/app-YYYY-MM-DD.log` / `logs/error-YYYY-MM-DD.log` 분리, 로그 폴더 자동 생성, Socket.IO 이벤트 로깅 및 비밀번호 미기록 검증
- `test/server_ctl.test.js` — `scripts/server_ctl.js`의 `start` → `status` → `stop` → `restart` 수명주기, 중복 start, stale PID 정리, 시작 실패 보고 검증
