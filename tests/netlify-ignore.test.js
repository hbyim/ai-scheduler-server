const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'netlify-ignore.sh');

// 커밋 하나짜리 임시 저장소를 만들고 스크립트를 실행해 종료 코드를 돌려준다.
function run(message, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netlify-ignore-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com',
    'commit', '-q', '--allow-empty', '-m', message);
  const result = spawnSync('bash', [SCRIPT], {
    cwd: dir,
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return result.status;
}

test('프로덕션 + [deploy] 없음이면 빌드를 건너뛴다 (0)', () => {
  assert.equal(run('Phase 7 작업', { CONTEXT: 'production', PULL_REQUEST: 'false' }), 0);
});

test('프로덕션 + [deploy] 있으면 빌드한다 (1)', () => {
  assert.equal(run('Phase 7 묶음 배포 [deploy]', { CONTEXT: 'production', PULL_REQUEST: 'false' }), 1);
});

test('Deploy Preview는 항상 빌드한다 (1)', () => {
  assert.equal(run('미리보기', { CONTEXT: 'deploy-preview', PULL_REQUEST: 'true' }), 1);
});

test('브랜치 배포는 항상 빌드한다 (1)', () => {
  assert.equal(run('브랜치', { CONTEXT: 'branch-deploy', PULL_REQUEST: 'false' }), 1);
});
