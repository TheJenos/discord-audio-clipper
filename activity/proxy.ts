import { patchUrlMappings } from '@discord/embedded-app-sdk';

// Discord only lets an Activity reach the hosts in its URL mappings, through
// Discord's own domain. This must be imported before Firebase, which keeps the
// WebSocket it finds when it loads.
if (location.hostname.endsWith('.discordsays.com')) {
  const [, ...region] = new URL(BUILD.databaseUrl).host.split('.');
  patchUrlMappings([
    { prefix: '/googleapis/{sub}', target: '{sub}.googleapis.com' },
    // Firebase moves connections between hosts, so this isn't just the one database.
    { prefix: '/firebase/{sub}', target: `{sub}.${region.join('.')}` },
  ]);
}
