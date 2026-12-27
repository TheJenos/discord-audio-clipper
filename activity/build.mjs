// Builds the static page into dist/. Settings come from the environment
// (Netlify's site settings), or from activity/.env when building locally.
import { cp, mkdir, rm } from 'node:fs/promises';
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
for (const file of ['index.html', 'privacy.html', 'terms.html', 'style.css']) await cp(path.join(here, file), path.join(out, file));
console.log(`Built the Activity${settings.emulators ? ' for the local emulators' : ''}.`);
