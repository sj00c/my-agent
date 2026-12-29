import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { FeatureError } from './feature-context.js';
import { laneKey } from './docker-identity.js';
import type { Store } from './store.js';

const exec = promisify(execFile);
export type DockerRun = (args: string[], timeout: number) => Promise<string>;
const runDocker: DockerRun = async (args, timeout) => (await exec('docker', args, { timeout, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
const failed = () => new FeatureError(503, 'Docker 작업을 완료하지 못했습니다. Docker Desktop 상태를 확인한 뒤 다시 시도하세요.');
const suffix = /^([a-f0-9]{20})-(profile|workspace)$/;

export function computerDocker(store: Pick<Store, 'instanceKey' | 'list'>, run: DockerRun = runDocker) {
  const namespace = laneKey(store.instanceKey);
  const prefix = `mybot-computer-${namespace}-`;
  const name = (id: string) => prefix + createHash('sha256').update(id).digest('hex').slice(0, 20);
  const docker = async (args: string[], timeout = 30000) => {
    try { return await run(args, timeout); } catch { throw failed(); }
  };
  // Only the daemon's exact, named not-found response proves absence. A failed
  // lookup must not let the caller delete the DB row needed for a later retry.
  async function inspect(kind: 'volume' | 'container', resource: string, format: string) {
    try {
      const result = JSON.parse(await run([kind, 'inspect', '--format', format, resource], 5000));
      if (!result || result.name !== (kind === 'container' ? `/${resource}` : resource)) throw failed();
      return result;
    } catch (error) {
      const { code, stderr, killed } = error as { code?: number; stderr?: string; killed?: boolean };
      const message = stderr?.trim().toLowerCase();
      if (!killed && code === 1 && (message === `error response from daemon: no such ${kind}: ${resource}` ||
        (kind === 'volume' && message === `error response from daemon: get ${resource}: no such volume`))) return null;
      throw failed();
    }
  }
  async function container(resource: string) {
    const info = await inspect('container', resource, '{"name":{{json .Name}},"id":{{json .Id}},"label":{{json (index .Config.Labels "mybot.computer")}},"running":{{json .State.Running}},"ports":{{json .NetworkSettings.Ports}}}');
    if (!info) return null;
    if (info.label !== namespace) throw new FeatureError(409, '다른 런타임 소유의 컨테이너입니다.');
    if (!/^[a-f0-9]{64}$/.test(info.id) || typeof info.running !== 'boolean') throw failed();
    const binding = info.ports?.['9223/tcp']?.[0];
    if (binding && binding.HostIp !== '127.0.0.1') throw new FeatureError(409, '컴퓨터 포트는 루프백에만 연결되어야 합니다.');
    return { id: String(info.id), running: Boolean(info.running), port: binding ? Number(binding.HostPort) : undefined };
  }
  async function volume(resource: string): Promise<string | false | null> {
    const info = await inspect('volume', resource, '{"name":{{json .Name}},"created":{{json .CreatedAt}},"driver":{{json .Driver}},"labels":{{json .Labels}},"options":{{json .Options}}}');
    if (!info) return null;
    // My-bot creates plain named local volumes, never Compose or bind-backed volumes.
    if (typeof info.created !== 'string' || !Number.isFinite(Date.parse(info.created))) throw failed();
    for (const field of [info.labels, info.options]) {
      if (field === null) continue;
      if (typeof field !== 'object' || Array.isArray(field)) throw failed();
      if (Object.keys(field).length) return false;
    }
    if (info.driver !== 'local') return false;
    return info.created;
  }
  async function removeVolume(resource: string) {
    const owned = await volume(resource);
    if (owned === false) throw new FeatureError(409, '브라우저 볼륨의 소유권을 확인하지 못해 삭제를 중단했습니다.');
    if (owned) await docker(['volume', 'rm', resource]);
  }
  const names = async () => new Set((await docker(['ps', '-a', '--filter', `name=^/${prefix}`, '--format', '{{.Names}}'], 5000)).split(/\r?\n/).filter(Boolean));
  // A confirmation is for the inspected volume, not a reusable Docker name.
  const selectionId = (resource: string, created: string, size: string) =>
    resource.slice(prefix.length) + ':' + createHash('sha256').update(JSON.stringify([resource, created, size])).digest('hex');
  async function inventory() {
    let rows: { Name: string; Links: string; Size: string; Driver: string; Scope: string }[];
    try {
      rows = JSON.parse(await docker(['system', 'df', '-v', '--format', '{{json .Volumes}}'], 60000)) ?? [];
      if (!Array.isArray(rows)) throw failed();
    } catch { throw failed(); }
    const protectedNames = await names();
    for (const session of store.list()) protectedNames.add(name(session.id));
    const result = [];
    for (const row of rows) {
      if (row.Links !== '0' || row.Scope !== 'local' || row.Driver !== 'local' || !row.Name.startsWith(prefix)) continue;
      const id = row.Name.slice(prefix.length);
      const match = suffix.exec(id);
      if (!match || protectedNames.has(prefix + match[1])) continue;
      const created = await volume(row.Name);
      if (!created) continue;
      result.push({ resource: row.Name, base: prefix + match[1], id: selectionId(row.Name, created, row.Size), kind: match[2], size: row.Size });
    }
    return result;
  }
  const candidates = async () => (await inventory()).map(({ id, kind, size }) => ({ id, kind, size }));
  async function removeSelected(ids: string[]) {
    const available = new Map((await inventory()).map(item => [item.id, item]));
    const changed = () => new FeatureError(409, '정리 대상이 변경되었습니다. 목록을 다시 확인하세요.');
    if (ids.some(id => !available.has(id))) throw changed();
    for (const id of ids) {
      const { base, resource, size } = available.get(id)!;
      if (await container(base)) throw changed();
      const created = await volume(resource);
      if (!created || selectionId(resource, created, size) !== id || store.list().some(session => name(session.id) === base)) throw changed();
      // Non-forced rm is also guarded by Docker against references acquired after the scan.
      await docker(['volume', 'rm', resource]);
    }
  }
  return { namespace, name, docker, container, removeVolume, names, candidates, removeSelected };
}
