// Sounds from myinstants.com, which the Activity's Trending tab lists. A request
// names only the file. The address is always made here, so it can't point the bot
// anywhere else.

const SOUNDS_URL = 'https://www.myinstants.com/media/sounds/';
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

/** The same check as database.rules.json. */
export const isInstantFile = (file: unknown): file is string =>
  typeof file === 'string' && /^[A-Za-z0-9._-]{1,200}\.mp3$/.test(file);

export async function downloadInstant(file: string): Promise<Buffer> {
  if (!isInstantFile(file)) throw new Error('Invalid MyInstants file name.');
  const response = await fetch(SOUNDS_URL + file, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok || !response.body) throw new Error(`MyInstants answered ${response.status} for ${file}.`);

  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    // Leaving the loop also ends the download.
    if (size > MAX_BYTES) throw new Error(`${file} from MyInstants is over 2 MB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
