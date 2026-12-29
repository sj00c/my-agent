import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REQUIRED_RELEASE_JOBS, run } from '../server/dev-updates.js';
import { verifyCommitSignature } from '../server/commit-signature.js';

const repo = 'sj00c/my-agent';
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const gh = (...args: string[]) => execFileSync('gh', [...args, '--repo', repo], { encoding: 'utf8' }).trim();
function requireState(ok: unknown, reason: string): asserts ok { if (!ok) throw new Error(reason); }

export function releaseVersion(current: string, bump: string) {
  requireState(/^\d+\.\d+\.\d+$/.test(current), '정식 버전 번호가 필요합니다.');
  const [major, minor, patch] = current.split('.').map(Number);
  if (bump === 'minor') return `${major}.${minor! + 1}.0`;
  if (bump === 'patch') return `${major}.${minor}.${patch! + 1}`;
  throw new Error('patch 또는 minor를 지정하세요.');
}

export function assertRepository(branch: string, urls: string[]) {
  requireState(branch === 'dev' && urls.length === 2 && urls.every(url => /^(?:https:\/\/github\.com\/|git@github\.com:)sj00c\/my-agent(?:\.git)?$/.test(url)), 'agent-desk(sj00c/my-agent)의 dev에서만 실행할 수 있습니다.');
}

async function checkCI(branch: string, sha: string, event: 'push' | 'pull_request') {
  for (let attempt = 0; attempt < 24; attempt++) {
    const runs = JSON.parse(gh('run', 'list', '--workflow', 'ci.yml', '--branch', branch, '--event', event, '--commit', sha, '--json', 'databaseId,headSha'));
    const latest = runs[0];
    if (!latest) { await wait(5000); continue; }
    requireState(latest.headSha === sha, 'CI 대상 커밋 불일치');
    const id = String(latest.databaseId);
    execFileSync('gh', ['run', 'watch', id, '--repo', repo, '--interval', '15', '--exit-status'], { stdio: 'inherit' });
    const checks = JSON.parse(gh('run', 'view', id, '--json', 'jobs')).jobs;
    for (const name of REQUIRED_RELEASE_JOBS) {
      requireState(checks.some((job: {name: string; conclusion: string}) => job.name === name && job.conclusion === 'success'), `${name} 미통과`);
    }
    return;
  }
  throw new Error(`${branch} CI를 찾지 못했습니다.`);
}

async function release(args: string[]) {
  const [bump = 'patch', flag] = args;
  requireState(args.length <= 2 && (!flag || flag === '--publish'), 'npm run release -- [patch|minor] [--publish]');
  assertRepository(git('branch', '--show-current'), [git('remote', 'get-url', '--all', 'origin'), git('remote', 'get-url', '--push', '--all', 'origin')]);
  git('fetch', 'origin', 'main', 'dev', '--tags');
  const base = git('rev-parse', 'origin/main');
  const dev = git('rev-parse', 'HEAD');
  const current = JSON.parse(git('show', `${base}:package.json`)).version;
  const version = releaseVersion(current, bump);
  const tag = `v${version}`, branch = `release/${version}`, title = `My-bot ${version}`;
  const baseTree = git('rev-parse', `${base}^{tree}`);
  const previous = git('log', '--format=%H %T', dev).split('\n').find(line => line.endsWith(` ${baseTree}`))?.split(' ')[0];
  requireState(previous, '현재 main과 같은 파일 구성이 dev 이력에 없습니다. 변경을 통합한 뒤 진행하세요.');
  console.log(`${repo}: ${current} → ${version}`, git('status', '--short'));
  if (flag !== '--publish') return;
  requireState(!git('status', '--porcelain') && dev === git('rev-parse', 'origin/dev'), '커밋과 동기화가 끝난 깨끗한 dev가 필요합니다.');
  requireState(previous !== dev && git('diff', '--name-only', base, dev), '배포할 변경이 없습니다.');
  requireState(gh('release', 'view', '--json', 'tagName', '--jq', '.tagName') === `v${current}`, 'main과 이전 릴리즈가 일치하지 않습니다.');
  requireState(!git('tag', '-l', tag) && !git('ls-remote', 'origin', `refs/tags/${tag}`, `refs/heads/${branch}`), '기존 태그 또는 릴리즈 브랜치를 확인하세요.');
  requireState(JSON.parse(git('show', 'HEAD:package.json')).version === current, 'dev 버전이 이미 변경되었습니다.');
  const notes = git('log', '--no-merges', '--format=- %s (%h)', `${previous}..${dev}`);
  const message = `${title} 릴리즈\n\n## 배경\n${current} 이후 변경을 배포합니다.\n\n## 변경\n${notes}\n\n## 검증\n배포 절차에서 dev와 PR, main의 Linux·Windows CI를 각각 확인합니다.`;
  execFileSync(process.execPath, [process.env.npm_execpath!, 'version', version, '--no-git-tag-version', '--ignore-scripts']);
  git('commit', '-S', '-m', message, '--', 'package.json', 'package-lock.json');
  const source = git('rev-parse', 'HEAD');
  git('push', 'origin', `${source}:refs/heads/dev`);
  await checkCI('dev', source, 'push');
  const sha = git('commit-tree', '-S', `${source}^{tree}`, '-p', base, '-m', message);
  git('diff', '--exit-code', source, sha);
  git('diff', '--exit-code', base, sha, '--', '.github/allowed_signers');
  const signature = await verifyCommitSignature(process.cwd(), sha, run);
  requireState(signature.ok && !signature.skipped, '설치본 서명 검증 실패');
  git('push', 'origin', `${sha}:refs/heads/${branch}`);
  const pr = gh('pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body', message);
  console.log(pr);
  await checkCI(branch, sha, 'pull_request');
  const review = JSON.parse(gh('pr', 'view', pr, '--json', 'headRefOid,baseRefName,mergeStateStatus'));
  requireState(review.headRefOid === sha && review.baseRefName === 'main' && review.mergeStateStatus === 'CLEAN', 'PR 보호 조건을 확인하세요.');
  git('fetch', 'origin', 'main', 'dev');
  requireState(git('rev-parse', 'origin/main') === base && git('rev-parse', 'origin/dev') === source, '검사 도중 원격 브랜치가 변경됐습니다.');
  git('push', 'origin', `${sha}:refs/heads/main`);
  await checkCI('main', sha, 'push');
  requireState(git('ls-remote', 'origin', 'refs/heads/main').startsWith(`${sha}\t`), 'main 커밋 불일치');
  git('tag', '-s', tag, sha, '-m', title);
  git('push', 'origin', `refs/tags/${tag}`);
  console.log(gh('release', 'create', tag, '--verify-tag', '--latest', '--title', title, '--notes', `${notes}\n\n${pr}`));
  requireState(gh('release', 'view', '--json', 'tagName', '--jq', '.tagName') === tag, '최신 공개 릴리즈 확인 실패');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await release(process.argv.slice(2));
