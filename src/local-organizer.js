import { runConsolidation } from './consolidation.js';
import { day } from './organizer-inbox.js';

// Run inside the existing local process, including one catch-up after a
// restart. Store the day only after a successful pass for this profile.
export async function localSweep(store, now = Date.now()) {
  const start = Math.floor((now - 7 * 3600000) / day) * day + 7 * 3600000;
  const profiles = store.db.prepare(`SELECT l.profile_id AS id FROM library l
    JOIN profiles p ON p.id=l.profile_id WHERE l.key='organizer' AND p.archived_at IS NULL
    AND json_extract(l.record, '$.enabled')=1 AND coalesce(json_extract(l.record, '$.nightly'),0) < ?`).all(start);
  let failed = 0;
  for (const { id } of profiles) {
    try {
      for (let i = 0; i < 10; i++) {
        const result = await runConsolidation(store, id, { scheduled: true, finalBatch: i === 9 });
        if (!result.pending) break;
      }
      store.db.prepare(`UPDATE library SET record=json_set(record,'$.nightly',?)
        WHERE profile_id=? AND key='organizer'`).run(start, id);
    } catch { failed++; }
  }
  return { profiles: profiles.length, failed };
}

export function scheduleOrganizer(store) {
  store.nightlyOrganizer = true;
  let running;
  function check() {
    if (!running) running = localSweep(store).then(({ failed }) => {
      if (failed) console.warn('Memory organizer could not process %d profiles. Will retry.', failed);
    }).catch(() => console.warn('Memory organizer unavailable. Will retry.')).finally(() => { running = null; });
  }
  const timer = setInterval(check, 15 * 60000);
  timer.unref();
  check();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
