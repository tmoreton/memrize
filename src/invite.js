import { email } from './contracts.js';
import { DEFAULT_PORT, LOCAL_HOST, databasePath, localPort } from './local-config.js';
import { digest, token, INVITE_MS } from './security.js';
import { Store } from './store.js';

process.umask(0o077);
const address = email.safeParse(process.argv[2] ?? '');
const port = localPort();
if (!address.success || port === null) {
  console.error(`Usage: npm run invite -- owner@example.test (PORT defaults to ${DEFAULT_PORT})`);
  process.exitCode = 1;
} else {
  const store = new Store(databasePath());
  try {
    const value = token();
    const now = Date.now();
    if (!store.initialInvite(address.data, digest(value), now, now + INVITE_MS)) {
      console.error('The initial account already exists. Invite additional users from the dashboard.');
      process.exitCode = 1;
    } else {
      console.log(`Open this one-time link to create the first account:\nhttp://${LOCAL_HOST}:${port}/#invite=${value}`);
    }
  } finally {
    store.close();
  }
}
