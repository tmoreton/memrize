import { once } from 'node:events';
import { createApp } from './http.js';
import { LOCAL_HOST, databasePath, localPort } from './local-config.js';
import { LocalSkills } from './skills.js';
import { StashNotes } from './stash-notes.js';
import { Store } from './store.js';
import { scheduleOrganizer } from './local-organizer.js';

process.umask(0o077);
const port = localPort();
if (port === null) throw new Error('Use an integer PORT from 1024 to 65535.');

const store = new Store(databasePath(), new StashNotes(databasePath() + '.stash'));
store.skills = new LocalSkills(databasePath() + '.skills');
const server = createApp(store);
// Only the container needs a bridge listener. Compose publishes it to
// loopback and validatedHost still enforces a localhost Host and Origin.
server.listen(port, process.env.MEMRIZE_CONTAINER === '1' ? '0.0.0.0' : LOCAL_HOST);
try {
  await once(server, 'listening');
} catch (error) {
  store.close();
  console.error(`Could not listen on ${LOCAL_HOST}:${port} (${error.code ?? error.name}).`);
  process.exit(1);
}
console.log(`memrize.ai is running at http://${LOCAL_HOST}:${port}/`);
const stopOrganizer = scheduleOrganizer(store);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(async () => {
    await stopOrganizer();
    store.close();
  }));
}
