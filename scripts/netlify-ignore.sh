#!/usr/bin/env bash
# Netlify ignore 명령: 종료 코드 0이면 빌드를 건너뛰고, 1이면 빌드한다.
#
# 무료 플랜은 성공한 프로덕션 배포 1번에 15크레딧(월 300크레딧)을 쓴다.
# 그래서 main 푸시가 곧바로 배포되지 않게 하고, 마지막 커밋 메시지에
# [deploy]가 있을 때만 프로덕션 빌드를 돌린다.
# Deploy Preview(PR 미리보기)와 브랜치 배포는 크레딧이 들지 않으므로 항상 빌드한다.

# PR 미리보기는 항상 빌드
if [ "${PULL_REQUEST:-false}" = "true" ]; then
  echo "Deploy Preview: 빌드합니다."
  exit 1
fi

# 프로덕션이 아닌 컨텍스트(branch-deploy, deploy-preview)는 항상 빌드
if [ -n "${CONTEXT:-}" ] && [ "$CONTEXT" != "production" ]; then
  echo "${CONTEXT}: 빌드합니다."
  exit 1
fi

msg="$(git log -1 --pretty=%B "${COMMIT_REF:-HEAD}" 2>/dev/null)"
case "$msg" in
  *"[deploy]"*)
    echo "커밋 메시지에 [deploy]가 있어 프로덕션 빌드를 진행합니다."
    exit 1
    ;;
esac

echo "커밋 메시지에 [deploy]가 없어 프로덕션 빌드를 건너뜁니다 (크레딧 절약)."
exit 0
