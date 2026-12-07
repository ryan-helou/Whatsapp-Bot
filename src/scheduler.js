// The heartbeat: every minute, find entries that are due and send them,
// spacing sends out with light randomized timing (anti-ban) and deduping so
// nothing sends twice on the same day.

const cron = require('node-cron');
const { DateTime } = require('luxon');
const { isDue, dedupeKey } = require('./schedule');
const { sendEntry, sleep } = require('./sender');
const { renderEntry } = require('./template');
const { alert } = require('./alert');

// Confirming each successful send is what makes an outage *visible*: the whole
// reason the Jul-28 failure ran for three days is that a silent bot and a
// working bot look identical. Volume is ~4/week. Set ALERT_ON_SEND=0 to mute.
const ALERT_ON_SEND = process.env.ALERT_ON_SEND !== '0';

const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

class Scheduler {
  /**
   * @param {object} deps
   * @param {() => object|null} deps.getSock returns the CURRENT Baileys socket
   *        (looked up each tick so reconnects don't leave us on a stale socket)
   * @param {Store}  deps.store    dedupe + log
   * @param {object} deps.config
   * @param {() => Array} deps.getEntries returns the current valid entries
   */
  constructor({ getSock, store, config, getEntries }) {
    this.getSock = getSock;
    this.store = store;
    this.config = config;
    this.getEntries = getEntries;
    this.task = null;
    this.running = false;
  }

  start() {
    // Clear any reservations left "sending" by a previous crash so they can
    // be re-evaluated (may retry within the grace window).
    this.store.clearStaleSending();
    // Fire every minute, on the minute.
    this.task = cron.schedule('* * * * *', () => this.tick());
    console.log('✓ Scheduler running (checks every minute).');
  }

  stop() {
    if (this.task) this.task.stop();
  }

  async tick() {
    // Never overlap ticks (a long jittered batch could exceed 60s).
    if (this.running) return;
    this.running = true;
    try {
      const sock = this.getSock();
      if (!sock) return; // not connected right now; try again next minute

      const now = DateTime.now();
      const grace = this.config.catchupGraceMinutes;

      // Collect due entries and reserve them synchronously so a later tick
      // can't double-fire the same row.
      const batch = [];
      for (const entry of this.getEntries()) {
        const { due } = isDue(entry, now, grace);
        if (!due) continue;
        const key = dedupeKey(entry, now);
        if (this.store.reserve(key)) batch.push({ entry, key });
      }
      if (batch.length === 0) return;

      console.log(`\n[${now.toISO()}] ${batch.length} message(s) due.`);

      for (let i = 0; i < batch.length; i++) {
        const { entry, key } = batch[i];

        // Per-send jitter so timing isn't robotic.
        const jitterMs = randInt(0, this.config.jitterMaxSeconds) * 1000;
        if (jitterMs) await sleep(jitterMs);

        // Render any dynamic placeholders ({rotation:x}, {next_saturday}, …).
        const toSend = renderEntry(entry, now);

        // A placeholder that didn't resolve means the message would go out with
        // literal "{rotation:sound}" in it. That reached a real group in Dec 2026
        // and someone replied asking who "rotation sound" was. Sending nothing is
        // strictly better than sending nonsense: hold it, say so loudly, and let
        // the catch-up window retry once the config is fixed.
        if (toSend.renderErrors && toSend.renderErrors.length) {
          const why = toSend.renderErrors.join('; ');
          console.error(`  ✗ NOT sending to ${entry.groupName} (row ${entry.rowNumber}): ${why}`);
          this.store.markFailed(key, {
            row: entry.rowNumber,
            group: entry.groupName,
            jid: entry.jid,
            error: why,
          });
          alert(
            `render-failed:${entry.rowNumber}`,
            `🚨 WhatsApp bot: held a message for ${entry.groupName} (row ${entry.rowNumber}) — ` +
              `${why}. It would have sent the raw placeholder. Nothing was sent; fix the ` +
              `rotation config and it will go out within the catch-up window.`
          );
          continue;
        }

        const result = await sendEntry(sock, toSend, this.config);
        if (result.ok) {
          console.log(`  ✓ sent to ${entry.groupName} (row ${entry.rowNumber})`);
          this.store.markSent(key, {
            row: entry.rowNumber,
            group: entry.groupName,
            jid: entry.jid,
            dryRun: !!result.dryRun,
          });
          if (ALERT_ON_SEND && !result.dryRun) {
            alert(`sent:${key}`, `✅ Sent to ${entry.groupName}:\n\n${toSend.message}`);
          }
        } else {
          console.error(`  ✗ giving up on ${entry.groupName} (row ${entry.rowNumber})`);
          this.store.markFailed(key, {
            row: entry.rowNumber,
            group: entry.groupName,
            jid: entry.jid,
            error: result.error,
          });
          alert(
            `send-failed:${key}`,
            `❌ WhatsApp bot: FAILED to send to ${entry.groupName} (row ${entry.rowNumber}) ` +
              `after ${result.attempts} attempts.\nError: ${result.error}`,
            { force: true }
          );
        }

        // Gap before the next send in this batch.
        if (i < batch.length - 1) {
          const gap = randInt(this.config.sendGapMinSeconds, this.config.sendGapMaxSeconds);
          await sleep(gap * 1000);
        }
      }
    } catch (err) {
      console.error('Scheduler tick error:', err.message);
    } finally {
      this.running = false;
    }
  }
}

module.exports = { Scheduler };
