# TRSPEED_1203 인계

- 가지는 `wt/1203-transspeed`, 마지막으로 확인한 커밋은 `f4ce5db4f069fb61e204084d66f300b7f1966422`이고 로컬 `origin/main` 기준은 `4b7322517fce1421a38b95092b790a27f9890510`이다.
- `git fetch -q origin`은 작업 트리의 `FETCH_HEAD`가 읽기 전용이라 실패했다. 로컬 원격 참조와 작업 시작 시 인계 파일 유무를 확인했다.
- 작업 경로는 `/tmp/claude-0/-home-user/411f0f9e-d0d0-58c3-ac27-e6006022249f/scratchpad/wt_trans`다. 검토 3회차 변경은 이 경로의 `worker/index.js`, `tools/translate-speed.test.mjs`, `HANDOFF.md`에 로컬로만 있다. 커밋, push, DEVLOG 작성은 총괄 몫이다.

## 한 일

- `worker/index.js`에서 첫 글자 마감을 Gemini 연결 시작부터 센다. 글 8초, 사진 번역과 받아 적기 15초다. 각각 `GEMINI_FIRST_TEXT_MS`, `GEMINI_FIRST_IMAGE_MS`로 바꿀 수 있다. 생각 조각과 JSON 형식·언어 정보만 들어오면 첫 마감이 유지된다. 번역문, 원문 받아 적기, 메모 중 한 칸에 실제 글이 들어오면 조각 사이 마감으로 바꾼다. 출력 시작 뒤 멈춤은 12초이며 `GEMINI_IDLE_MS`로 바꿀 수 있다. 예비 전환 이유는 `first timeout`, `idle timeout`이다. 일부 번역을 이미 보낸 경우 기존처럼 지우고 Claude에서 처음부터 보낸다.
- `translate_log`는 번역과 받아 적기 작업마다 한 줄을 기록한다. 최종 모델과 해당 모델의 토큰 수, 예비 전환 이유, 최종 실패 이유(`error_reason`), 첫 글자와 완료 시간을 저장한다. 첫 글자 시간은 번역 작업에서 번역문 기준, 받아 적기 작업에서 원문 기준으로 재고, 사진 번역 완료 시간은 따로 기록하는 받아 적기 시간을 빼고 센다. 번역 내용과 모델 오류 본문은 기록에서 제외했다. 약 100줄에 한 번씩 30일 지난 기록을 정리한다.
- `GET /api/admin/speed?days=7`는 관리자에게 글, 사진, 받아 적기별 건수, 첫 글자와 완료 시간의 가운데값·90%·최대, 예비 전환 건수·이유별 건수, 완료까지 10초 넘은 건수를 돌려준다. 조회 기간은 1~30일이다. 첫 글자가 없는 건은 완료 시간과 건수에 잡힌다.
- `js/app.js`, `js/api.js`, `index.html`에 관리자용 최근 7일 글 번역 요약을 추가했다. `sw.js`의 정적 파일 캐시 이름과 활성화 시 정리 조건을 `origin/main`과 같게 되돌렸다.
- `tools/translate-speed.test.mjs`는 가짜 Gemini·Claude와 Node 22 내장 SQLite로 Worker의 API 경로를 시험한다.

- Claude 번역과 받아 적기에 공통으로 쓰는 흘려받기에서 `message_stop`과 `stop_reason`이 모두 없으면 `stream: incomplete` 오류로 한 번 더 요청한다. 번역은 기존 방식대로 이전에 흘려보낸 글을 비우고 다시 시작한다. 받아 적기가 두 번 다 끊기면 원문을 비우고 속도 기록에 `network_error`를 남긴다.

## 시험

- 검토 3회차에서 사진 single 모드의 원문을 30ms 간격으로 보내 첫 마감 80ms를 넘겼다. 수정 전에는 Claude로 전환했고, 수정 후에는 Gemini가 번역을 끝냈다. 속도 기록의 `first_ms`도 번역문이 처음 도착한 시점을 가리켰다.
- 검토 3회차 시험은 `node tools/translate-speed.test.mjs` 12개 항목 통과, `node tools/humanize/humanize.test.mjs` 40/40 통과, `node --check worker/index.js` 및 `git diff --check` 통과.

- 검토 2회차에서 Claude와 Gemini가 공통으로 쓰는 `sseEvents`를 고쳤다. 새 조각을 버퍼에 붙인 뒤 `\r\n`을 `\n`으로 바꾼다. Claude의 `message_stop` 직전 `\r\n\r\n`을 두 조각으로 나눈 시험에서 수정 전 실패를 재현했고, 수정 후 사진 번역과 원문 받아 적기가 재시도 없이 끝났다.
- 검토 2회차 시험은 `node tools/translate-speed.test.mjs` 11개 항목 통과, `node tools/humanize/humanize.test.mjs` 40/40 통과, `node --check worker/index.js` 및 `git diff --check` 통과.

- `node tools/translate-speed.test.mjs` — 검토 1회차 수정 후 10개 항목 통과. Claude 받아 적기가 두 번 다 끊기면 번역은 제공하고 원문은 비우며 실패 기록을 남기는지 확인했다. 연결·첫 글자 50ms, 받아 적기 80ms, 조각 사이 60ms로 줄여 시험했다. 기록·정리·쓰기 실패·관리자 403·요약 계산도 확인했다.
- `node tools/humanize/humanize.test.mjs` — 40/40 통과.
- `node --check worker/index.js`, `js/*.js`, `sw.js`, `tools/translate-speed.test.mjs` 문법 검사 및 `git diff --check` 통과.

- 검토 1회차 수정 후 `node --check worker/index.js`와 `git diff --check`를 다시 실행해 통과했다.

## 남은 일

- 배포 환경에서 Worker를 먼저 `npx wrangler deploy`로 배포한다. 새 D1 표는 Worker가 첫 요청에서 만든다. 이 클라우드에서 Worker 배포는 할 수 없다.
- 승인 뒤 앱 변경을 `main`에 합쳐 GitHub Pages에 반영한다. 실서비스 번역 속도와 관리자 화면은 배포 후 확인할 수 있다. 새 기록이 쌓이면 글·사진·받아 적기별 예비 전환 빈도와 10초 초과 건수를 본다.

- 12-02 23:44 한국 시각에 Codex가 변경과 모의 시험을 마치고 총괄에 인계했다.
- 12-02 23:55 한국 시각에 Codex가 검토 1회차 두 항목을 반영하고 지정 시험을 마쳤다.
- 12-02 23:59 한국 시각에 Codex가 검토 2회차 P2를 반영하고 지정 시험을 마쳤다.
- 12-03 00:01 한국 시각에 Codex가 검토 3회차 P2를 반영하고 지정 시험을 마쳤다.
