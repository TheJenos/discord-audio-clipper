// Filled in by build.mjs from the environment.
declare const BUILD: {
  clientId: string;
  apiKey: string;
  projectId: string;
  appId: string;
  databaseUrl: string;
  /** Local testing only: use the Firebase emulators and take the server and channel from the page's URL. */
  emulators: boolean;
};
