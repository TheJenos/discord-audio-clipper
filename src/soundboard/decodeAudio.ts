import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { CHANNELS, SAMPLE_RATE } from '../voice/ringBuffer';

const TIMEOUT_MS = 30_000;

// Containers uploads may use. Without this ffmpeg would happily treat a
// renamed playlist (.m3u8, concat script, ...) as input and go read whatever
// files or URLs it points at.
const ALLOWED_DEMUXERS = 'mp3,ogg,wav,matroska,webm,flac,mov,mp4,m4a,aac';

/** Decodes an uploaded audio file to raw 48kHz/stereo/16-bit PCM, cut off at maxSeconds. */
export async function decodeAudio(inputPath: string, outputPath: string, maxSeconds: number): Promise<void> {
  if (!ffmpegPath) throw new Error('ffmpeg-static did not resolve an ffmpeg binary for this platform.');

  const args = [
    '-hide_banner', '-nostdin', '-v', 'error', '-y',
    '-protocol_whitelist', 'file',
    '-format_whitelist', ALLOWED_DEMUXERS,
    '-i', inputPath,
    '-map', '0:a:0',
    '-t', String(maxSeconds),
    '-ar', String(SAMPLE_RATE), '-ac', String(CHANNELS),
    '-f', 's16le', outputPath,
  ];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegPath as string, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: TIMEOUT_MS,
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg could not decode the clip (exit ${code}): ${stderr.trim()}`));
    });
  });
}
