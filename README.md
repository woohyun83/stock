# stock

KRX 주식 거래량/종가 데이터를 수집해 Redis에 저장하고, Pug 웹 화면 + Socket.IO로 조회하는 Node.js/Express 앱입니다.
모바일 클라이언트용 JSON REST API(`/api/...`)를 함께 제공합니다.

- API 문서: [API.md](./API.md)
- 테스트: `npm test` (외부 Redis 없이 인메모리 스텁으로 `/api` 라우트 검증)
- 실행: `node app.js` (Redis `127.0.0.1:6379` 필요)
