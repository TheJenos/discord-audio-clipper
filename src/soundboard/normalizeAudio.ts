import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

const BITRATE_KBPS = 128;
const TIMEOUT_MS = 60_000;

// Containers uploads may use. Without this ffmpeg would happily treat a
// renamed playlist (.m3u8, concat script, ...) as input and go read whatever
// files or URLs it points at.
const ALLOWED_DEMUXERS = 'mp3,ogg,wav,matroska,webm,flac,mov,mp4,m4a,aac';

/**
 * Re-encodes an uploaded audio file to a plain constant-bitrate mp3. This
 * proves the upload really is decodable audio, and gives every client and the
 * voice player one format to deal with (an m4a, for instance, often can't be
 * played from a stream because its index sits at the end of the file).
 *
 * Output stops just past maxSeconds; compare the returned duration to detect
 * uploads that are too long.
 */
export async function normalizeAudio(
  inputPath: string,
  outputPath: string,
  maxSeconds: number
): Promise<{ seconds: number }> {
  if (!ffmpegPath) throw new Error('ffmpeg-static did not resolve an ffmpeg binary for this platform.');

  const args = [
    '-hide_banner', '-nostdin', '-v', 'error', '-y',
    '-protocol_whitelist', 'file',
    '-format_whitelist', ALLOWED_DEMUXERS,
    '-i', inputPath,
    '-map', '0:a:0', '-map_metadata', '-1',
    '-t', String(maxSeconds + 1),
    '-ar', '48000', '-ac', '2',
    '-c:a', 'libmp3lame', '-b:a', `${BITRATE_KBPS}k`,
    '-progress', 'pipe:1',
    '-f', 'mp3', outputPath,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath as string, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TIMEOUT_MS,
      windowsHide: true,
    });
    let progress = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { progress += chunk; });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => {
      const times = [...progress.matchAll(/^out_time_us=(\d+)/gm)];
      const seconds = times.length ? Number(times[times.length - 1][1]) / 1_000_000 : 0;
      if (code !== 0 || seconds <= 0) {
        reject(new Error(`ffmpeg could not decode the upload (exit ${code}): ${stderr.trim()}`));
      } else {
        resolve({ seconds });
      }
    });
  });
}
