import { spawn } from 'node:child_process';
import { DEFAULT_PYTHONS, findPython, pythonEnv, pythonResolver, type PythonResolver } from './hwp-report.js';

const TIMEOUT_MS = 30_000;
const MAX_STDERR = 16_384;
/** Long edges tried in turn until the JPEG fits. */
const EDGES = [2048, 1536, 1024];

// stdin: image bytes (HEIC converted with macOS sips first); stdout: JPEG bytes; stderr: warnings, then one last JSON line {width,height,originalWidth,originalHeight}.
const SCRIPT = String.raw`
import sys, io, json
from PIL import Image, ImageOps
HEIC_BRANDS = (b'heic', b'heix', b'heim', b'heis', b'hevc', b'mif1', b'msf1')
limit = int(sys.argv[1])
edges = [int(edge) for edge in sys.argv[2:]]
data = sys.stdin.buffer.read()
if data[4:8] == b'ftyp' and data[8:12] in HEIC_BRANDS:
    # iPhone photos: Pillow has no HEIC decoder, macOS sips does.
    if sys.platform != 'darwin':
        sys.stderr.write('HEIC photos can only be viewed on a Mac; convert it to JPEG first\n')
        sys.exit(4)
    import os, subprocess, tempfile
    with tempfile.TemporaryDirectory() as tmp:
        src, dst = os.path.join(tmp, 'in.heic'), os.path.join(tmp, 'out.jpg')
        with open(src, 'wb') as f:
            f.write(data)
        subprocess.run(['sips', '-s', 'format', 'jpeg', src, '--out', dst], capture_output=True, timeout=20, check=True)
        with open(dst, 'rb') as f:
            data = f.read()
image = Image.open(io.BytesIO(data))
# Report the original size the way the picture is shown: EXIF orientations 5-8 swap width and height.
original = image.size[::-1] if image.getexif().get(274) in (5, 6, 7, 8) else image.size
image.draft('RGB', (edges[0], edges[0]))  # JPEG: decode at a reduced scale instead of the full 24 MP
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

/** An iPhone HEIC/HEIF photo (ISO BMFF `ftyp` box with a HEIF brand); `head` holds at least the first 12 bytes. */
export function isHeic(head: Buffer): boolean {
  return head.toString('ascii', 4, 8) === 'ftyp' && ['heic', 'heix', 'heim', 'heis', 'hevc', 'mif1', 'msf1'].includes(head.toString('ascii', 8, 12));
}

/** The error message when no Python with Pillow is installed. */
export const NO_PILLOW = 'no Python with Pillow';

export interface Downscaled { data: Buffer; width: number; height: number; originalWidth: number; originalHeight: number }

/** The first interpreter that can import Pillow. */
export const findPillowPython = (candidates: readonly string[]) => findPython(candidates, 'PIL.Image');

let resolver: PythonResolver | undefined;
/** The app's Python with Pillow, probed on first use. */
export const pillowPython = (): PythonResolver => resolver ??= pythonResolver(DEFAULT_PYTHONS, findPillowPython);

/** A JPEG of `image` no larger than `limit` bytes (long edge 2048, 1536, then 1024 px). Throws when Pillow is missing, the picture cannot be decoded, or it does not fit. */
export async function downscaleImage(image: Buffer, limit: number, signal: AbortSignal, python?: string): Promise<Downscaled> {
  signal.throwIfAborted();
  const interpreter = python ?? await pillowPython().resolve();
  if (!interpreter) throw new Error(NO_PILLOW);
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<Downscaled>();
  const child = spawn(interpreter, ['-c', SCRIPT, String(limit), ...EDGES.map(String)], { stdio: ['pipe', 'pipe', 'pipe'], env: pythonEnv(), timeout: TIMEOUT_MS, signal, windowsHide: true });
  const chunks: Buffer[] = [];
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  // Keep the tail: the size line is the last one, after any warnings.
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-MAX_STDERR); });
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
