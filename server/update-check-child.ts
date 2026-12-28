import { devChannel } from './dev-updates.js';
import { ensureReleaseCheckout } from './release-checkout.js';

// One check per process. Never run the HTTP server or start a second update timer here.
delete process.env.ELECTRON_RUN_AS_NODE;
process.once('disconnect', () => process.exit(1));
async function inspect() {
  const root = process.argv[2]!;
  const base = process.argv[4];
  const cloned = base && await ensureReleaseCheckout(root, base);
  const git = await devChannel(root, { fetch: !cloned && process.argv[3] === 'fetch' });
  if (base && (!git?.following || git.head !== base || !git.remote || git.ahead || git.dirty)) {
    throw new Error('업데이트 저장소가 설치된 main 릴리즈와 일치하지 않습니다.');
  }
  return git;
}
inspect().then(
  git => ({ git }),
  error => ({ error: error instanceof Error ? error.message : String(error) }),
).then(result => process.send!(result, (error: Error | null) => process.exit(error ? 1 : 0)));
