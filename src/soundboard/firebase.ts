import fs from 'node:fs';
import { cert, initializeApp } from 'firebase-admin/app';
import { getDatabase } from 'firebase-admin/database';
import type { Database } from 'firebase-admin/database';
import { config } from '../config';

// Firebase is the only link between the bot and the soundboard Activity: the
// Activity writes clips and play requests, the bot listens. See
// docs/GUIDE.md §13 for the layout.

let database: Database | null | undefined;

/** The soundboard's database, or null if it hasn't been configured. */
export function getSoundboardDatabase(): Database | null {
  if (database !== undefined) return database;
  database = null;

  const { firebaseDatabaseUrl: databaseURL, firebaseServiceAccountPath: keyPath } = config;
  const usingEmulator = Boolean(process.env.FIREBASE_DATABASE_EMULATOR_HOST);
  if (!databaseURL || (!keyPath && !usingEmulator)) return database;

  try {
    const credential = keyPath ? cert(JSON.parse(fs.readFileSync(keyPath, 'utf8'))) : undefined;
    database = getDatabase(initializeApp({ databaseURL, ...(credential && { credential }) }));
  } catch (err) {
    console.error(`Soundboard is off: could not set up Firebase with the key at ${keyPath}:`, err);
  }
  return database;
}
