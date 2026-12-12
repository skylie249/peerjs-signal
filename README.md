# peerjs-signal

PeerJS 호환 시그널 서버 (Cloudflare Workers + Durable Objects). `0.peerjs.com` 대신 사용.

## 배포

```bash
npm i -D wrangler
npx wrangler login
npx wrangler deploy        # → https://peer.nexalab.app
```

동작 확인: 브라우저에서 https://peer.nexalab.app 열면 `PeerJS signal server OK`

## 클라이언트 설정 (게임 코드)

```js
const peer = new Peer(myId, {
  host: "peer.nexalab.app",
  port: 443,
  path: "/",
  secure: true,
  // key: "...",   // wrangler.toml의 PEER_KEY를 설정했다면 같은 값
});
```

## 설정 (wrangler.toml → [vars])

- `ALLOWED_ORIGINS`: 접속을 허용할 사이트 주소. 기본은 `*.nexalab.app`과 localhost
- `PEER_KEY`: 비워두면 key 검사 안 함

## 원본 PeerJS 서버와 다른 점

- 상대 피어가 접속해 있지 않으면 메시지를 쌓아두지 않고 바로 `peer-unavailable` 에러를 돌려줌
  → 접속 실패 시 1~2초 뒤 다시 연결하는 재시도 로직을 두면 안전
- 피어 목록 조회(`/peers`)는 막아둠
- HEARTBEAT는 런타임이 자동 응답 (DO를 깨우지 않아 비용 절감)

## 참고: TURN 서버

이 서버는 연결을 "중개"만 함. 게임 데이터는 P2P로 오가며,
모바일 데이터망 등 일부 환경에서 P2P가 막히면 TURN 서버가 필요함
(PeerJS 기본 설정에 공개 TURN이 들어있지만 안정성은 보장 안 됨. Cloudflare Calls TURN 등을 `config.iceServers`에 추가 가능).
