// Builds the static page into dist/. Settings come from the environment
// (Netlify's site settings), or from activity/.env when building locally.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const here = import.meta.dirname;
if (existsSync(path.join(here, '.env'))) process.loadEnvFile(path.join(here, '.env'));

const names = {
  clientId: 'DISCORD_CLIENT_ID',
  apiKey: 'FIREBASE_API_KEY',
  projectId: 'FIREBASE_PROJECT_ID',
  appId: 'FIREBASE_APP_ID',
  databaseUrl: 'FIREBASE_DATABASE_URL',
};
const missing = Object.values(names).filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing settings: ${missing.join(', ')}. See activity/.env.example.`);
  process.exit(1);
}
const settings = Object.fromEntries(Object.entries(names).map(([key, name]) => [key, process.env[name]]));
settings.emulators = process.env.FIREBASE_EMULATORS === 'true';

const out = path.join(here, 'dist');
await rm(out, { recursive: true, force: true });
await mkdir(out);
await build({
  entryPoints: [path.join(here, 'app.ts')],
  outfile: path.join(out, 'app.js'),
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  define: { BUILD: JSON.stringify(settings) },
});

// Discord's proxy has browsers keep everything but the HTML for 4 hours, whatever
// Netlify says. So each file's address includes a hash of what's in it, and a new
// version is a new address.
const versions = new Map();
const addVersion = (file, content) =>
  versions.set(`/${file}`, `/${file}?v=${createHash('sha256').update(content).digest('hex').slice(0, 12)}`);
const useVersions = (text) => text.replace(/(["'])(\/[\w.-]+)\1/g, (all, quote, url) => quote + (versions.get(url) ?? url) + quote);
addVersion('app.js', await readFile(path.join(out, 'app.js')));
// In this order, because the styles use the logo and the pages use everything.
for (const file of ['logo.svg', 'style.css', 'index.html', 'privacy.html', 'terms.html']) {
  const content = useVersions(await readFile(path.join(here, file), 'utf8'));
  await writeFile(path.join(out, file), content);
  addVersion(file, content);
}

// The emoji picker's list, by group: [emoji, name, other words to search for].
// Later emoji versions don't show on every device yet.
const NEWEST_EMOJI = 15;
const readData = async (name) =>
  JSON.parse(await readFile(path.join(here, `node_modules/emojibase-data/en/${name}.json`), 'utf8'));
const [emojis, { groups }] = await Promise.all([readData('data'), readData('messages')]);
const list = groups
  .filter(({ key }) => key !== 'component')
  .map(({ message, order }) => [
    message,
    emojis
      .filter(({ group, version }) => group === order && version <= NEWEST_EMOJI)
      .sort((a, b) => a.order - b.order)
      .map(({ emoji, label, tags = [] }) => [emoji, label.toLowerCase(), tags.join(' ').toLowerCase()]),
  ]);
await writeFile(path.join(out, 'emoji.json'), JSON.stringify(list));

console.log(`Built the Activity${settings.emulators ? ' for the local emulators' : ''}.`);
