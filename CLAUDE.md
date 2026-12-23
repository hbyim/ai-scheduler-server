# AI Scheduler 작업 규칙

## Netlify 배포 (크레딧 절약)

- Netlify 무료 플랜은 성공한 프로덕션 배포 1번에 15크레딧을 쓴다. 한 주기(매월 21일~다음 달 20일)에 300크레딧이라 프로덕션 배포는 약 20번이 한도다.
- `main` 푸시는 **마지막 커밋 메시지에 `[deploy]`가 있을 때만** 프로덕션 빌드가 돈다 (`netlify.toml`의 `ignore` → `scripts/netlify-ignore.sh`). 없으면 빌드를 건너뛰어 크레딧이 들지 않는다.
- 커밋 메시지에 `[deploy]`를 기본으로 붙이지 않는다. 사용자가 사이트에 올리라고 할 때만 붙인다.
- 여러 커밋을 한 번에 푸시할 때는 마지막 커밋에만 `[deploy]`를 붙인다. 앞 커밋에 붙여도 배포되지 않는다.
- 파일 변경 없이 배포만 하려면: `git commit --allow-empty -m "배포 [deploy]"` 후 푸시.
- PR 제목이나 커밋 메시지에 `[deploy]` 문자열이 들어가면 squash 병합이나 기본 병합 메시지에도 들어가 배포가 돌 수 있다. 배포할 생각이 없으면 PR 제목과 병합 메시지에 이 문자열을 쓰지 않는다.
- 배포 전 확인은 PR의 Deploy Preview로 한다. 미리보기는 크레딧이 들지 않는다.
- `main` 푸시는 GitHub Pages에도 배포되지만 Netlify 크레딧과는 관계없다.

## 개발

- 테스트: `node --test tests/*.test.js`
- `static/` 파일을 바꾸면 `static/sw.js`의 `CACHE_NAME` 버전 숫자를 1 올린다 (PWA 캐시 갱신).
