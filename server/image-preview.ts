import { spawn } from 'node:child_process';
import { PY_LAUNCHER, DEFAULT_PYTHONS, pythonEnv, pythonResolver, type PythonResolver } from './hwp-report.js';

const TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 30_000;
const MAX_STDERR = 16_384;
/** Long edges tried in turn until the JPEG fits. */
const EDGES = [2048, 1536, 1024];

// stdin: image bytes; stdout: JPEG bytes; stderr: warnings, then one last JSON line {width,height,originalWidth,originalHeight}.
const SCRIPT = String.raw`
import sys, io, json
from PIL import Image, ImageOps
limit = int(sys.argv[1])
edges = [int(edge) for edge in sys.argv[2:]]
image = Image.open(io.BytesIO(sys.stdin.buffer.read()))
original = image.size
image = ImageOps.exif_transpose(image).convert('RGB')
out = None
for edge in edges:
    copy = image.copy()
    copy.thumbnail((edge, edge))
    buffer = io.BytesIO()
    copy.save(buffer, 'JPEG', quality=85)
    out = (buffer.getvalue(), copy.size)
    if len(out[0]) <= limit:
        break
if len(out[0]) > limit:
    sys.stderr.write('still over the limit at the smallest size\n')
    sys.exit(3)
sys.stdout.buffer.write(out[0])
sys.stdout.buffer.flush()
sys.stderr.write('\n' + json.dumps({'width': out[1][0], 'height': out[1][1], 'originalWidth': original[0], 'originalHeight': original[1]}) + '\n')
`;

export interface Downscaled { data: Buffer; width: number; height: number; originalWidth: number; originalHeight: number }

/** The first interpreter that can import Pillow (the `py` launcher resolves to its python.exe). */
function probePillow(python: string): Promise<string | undefined> {
  const { promise, resolve } = Promise.withResolvers<string | undefined>();
  const launcher = python === PY_LAUNCHER;
  const child = spawn(python, [...(launcher ? ['-3'] : []), '-c', 'import PIL.Image, sys; print(sys.executable)'], { stdio: ['ignore', 'pipe', 'ignore'], env: pythonEnv(), timeout: PROBE_TIMEOUT_MS, windowsHide: true });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
  child.on('error', () => resolve(undefined));
  child.on('close', code => resolve(code !== 0 ? undefined : launcher ? out.trim() || undefined : python));
  return promise;
}
export async function findPillowPython(candidates: readonly string[]): Promise<string | undefined> {
  for (const python of candidates) {
    const found = await probePillow(python);
    if (found) return found;
  }
  return undefined;
}

let resolver: PythonResolver | undefined;
/** The app's Python with Pillow, probed on first use. */
export const pillowPython = (): PythonResolver => resolver ??= pythonResolver(DEFAULT_PYTHONS, findPillowPython);

/** A JPEG of `image` no larger than `limit` bytes (long edge 2048, 1536, then 1024 px). Throws when Pillow is missing, the picture cannot be decoded, or it does not fit. */
export async function downscaleImage(image: Buffer, limit: number, signal: AbortSignal, python?: string): Promise<Downscaled> {
  signal.throwIfAborted();
  const interpreter = python ?? await pillowPython().resolve();
  if (!interpreter) throw new Error('no Python with Pillow');
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<Downscaled>();
  const child = spawn(interpreter, ['-c', SCRIPT, String(limit), ...EDGES.map(String)], { stdio: ['pipe', 'pipe', 'pipe'], env: pythonEnv(), timeout: TIMEOUT_MS, signal, windowsHide: true });
  const chunks: Buffer[] = [];
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < MAX_STDERR) stderr += chunk; });
  child.stdin.on('error', () => {}); // a script that exits early closes the pipe; the close handler reports why
  child.on('error', reject);
  child.on('close', (code, killed) => {
    if (signal.aborted) return reject(signal.reason);
    const lines = stderr.trim().split('\n').filter(Boolean);
    if (code !== 0) return reject(new Error(lines.slice(-2).join(' ') || (killed ? `stopped (${killed})` : `exit code ${code}`)));
    try {
      const size = JSON.parse(lines.at(-1)!) as Omit<Downscaled, 'data'>;
      resolve({ data: Buffer.concat(chunks), width: size.width, height: size.height, originalWidth: size.originalWidth, originalHeight: size.originalHeight });
    } catch { reject(new Error('unreadable result from Pillow')); }
  });
  child.stdin.end(image);
  return promise;
}
