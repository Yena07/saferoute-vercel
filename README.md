# SafeRoute (TAAS2) — Vercel 배포판

초보 운전자 경로 비교 서비스 SafeRoute를 Vercel에 올릴 수 있게 바꾼 버전입니다.
도로 위험도는 실제 사고 기록(TAAS 2020~2024, 전국)으로 학습한 TAAS2 모델의 전국 도로 위험 순위입니다.

## 구조

| 경로 | 내용 |
|---|---|
| `public/` | 화면 (index.html, app.js, style.css) — 정적 파일 |
| `api/router.js` | 서버리스 함수 하나가 `/api/status`, `/api/places`, `/api/routes` 처리 |
| `lib/matcher.js`, `lib/kakao.js` | 도로 매칭·P01 점수, 카카오 장소·경로 호출 (로컬 배포판과 같은 코드) |
| `lib/data/` | 전국 도로 타일 1,172개(TAAS2 점수), 정책·매니페스트 |
| `model/` | TAAS2 LightGBM 모델 파일과 빌드 요약(배포에는 안 쓰임, 기록용) |
| `vercel.json` | 함수에 `lib/data` 포함, 최대 실행 60초, `/api/*` → `api/router.js` 연결 |
| `dev-server.js` | 이 PC에서 같은 구조로 시험하는 로컬 서버 (`node dev-server.js`) |

## 카카오 키

키는 **Vercel 환경변수**에 넣으면 자동으로 쓰입니다 (코드·저장소에는 키가 없습니다).

| 환경변수 | 쓰임 | 비고 |
|---|---|---|
| `KAKAO_REST_API_KEY` | 장소 검색·경로 조회 | 서버에서만 사용, 화면으로 보내지 않음 |
| `KAKAO_JS_KEY` | 지도 표시 | 원래 브라우저에 공개되는 키. 카카오에 등록한 도메인에서만 동작 |

- 설정: Vercel → 프로젝트 → Settings → Environment Variables에 위 두 개를 추가하고 **Redeploy** 합니다.
- 화면에는 키 입력 칸이 없습니다. 두 값이 없으면 지도와 검색이 동작하지 않으니 꼭 넣어 주세요.
- 이 사이트 화면에서 온 요청만 받고(Origin 확인), IP당 10분에 60번까지만 처리합니다.
- **지도**: 카카오 개발자센터 → 앱 → 플랫폼 → Web의 사이트 도메인에 배포 주소(예: `https://saferoute-xxxx.vercel.app`)를 등록해야 지도가 보입니다.
- 경로 검색에는 카카오모빌리티 길찾기 API 사용 권한이 필요합니다.

## 배포 방법

1. 이 폴더를 GitHub 저장소로 올립니다.
2. Vercel → Add New → Project → 저장소 Import.
3. Framework Preset: **Other**, Build Command: 비움, Output Directory: 비움(`public/`이 자동으로 정적 파일이 됨).
4. Deploy 후 나온 주소를 카카오 JavaScript SDK 도메인에 등록합니다.

## 로컬 시험

```
node dev-server.js
```
`http://127.0.0.1:3000` — 카카오 지도를 보려면 이 주소도 JavaScript SDK 도메인에 등록해야 합니다.

## 주의

- 긴 경로(예: 서울→부산)는 카카오 호출 여러 번과 타일 매칭을 한 요청에서 합니다. Vercel 요금제의 함수 실행 시간 제한을 넘으면 `maxDuration`을 조정하세요.
- 점수는 사고 확률이 아니라 위험 순위입니다. 교통량을 반영하지 못해 차가 많은 큰길을 위험하게 볼 수 있습니다.
- 출처: TAAS 교통사고분석시스템(한국도로교통공단), 국가표준노드링크, Kakao Local·Mobility API.

## SafeRoute 자체 경로

카카오 경로 후보와 함께, 전국 표준 도로망 위에서 직접 찾은 경로 후보를 같은 P01 점수로 비교합니다.

- 그래프: `lib/data/route_graph.bin` (표준노드링크 방향 링크 156만 개, `taas_accident_collect/build_route_graph.py`로 생성)
- 비용: 예상 시간 × (1 + 가중치 × P01 부담). P01 부담 = 0.8×TAAS2 위험 + 0.1×좁은 길(차로 2개 미만) + 0.1×교차로 부담 — 경로 점수와 같은 식. 가중치 0(빠른 길)·3(균형)·6(안전 우선), 90% 이상 겹치면 하나만 남김
- 예상 시간은 제한속도 × 도로 등급별 계수로 계산한 대략값입니다 (실시간 교통 미반영)
- 회전 제한: 표준노드링크 회전정보(TURNINFO, 2025-12-23판)의 좌회전·직진·우회전·회전 금지와 버스만 회전 13,570건을 막습니다.
  U턴은 표시된 곳(TURNINFO 011·012)에서만 허용하고, 그 밖에서 들어온 길의 반대 방향 짝 링크로 나가는 U턴 147,982개를 막습니다.
  길찾기는 '지나온 링크 + 금지 순서 자동자 상태'를 단위로 찾습니다 (`taas_accident_collect/turn_rules.py`)
- 한계: 회전정보 판이 도로망 판과 달라 TURNINFO의 약 17%(링크 없음 2,348건·이어지는 경로 없음 5,319건)는 반영하지 못했고,
  짝 링크를 못 찾은 U턴은 막지 못할 수 있습니다. 표준 도로망에 없는 골목길은 쓰지 않습니다
