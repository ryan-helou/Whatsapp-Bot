// Core WhatsApp connection module (Baileys).
// Handles: persisted auth (scan QR once), auto-reconnect with backoff, a "ready"
// callback, and a watchdog that exits the process if we stay offline — so the
// host (Railway/pm2/Docker) restarts us instead of leaving a live process with a
// dead socket.

const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const { alert, markOutage, outageInfo, clearOutage } = require('./alert');

// Auth location is configurable so a cloud host can point it at a persistent
// volume (e.g. AUTH_DIR=/data/auth) — otherwise the session is wiped on every
// redeploy and you'd have to re-link each time.
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, '..', 'auth');

// If set (full number incl. country code, digits only, e.g. 15145551234), link
// via an 8-character pairing code printed to the logs instead of a QR code.
// This is the reliable way to link on a headless/cloud host where you can't
// scan a QR out of the log viewer.
const PAIRING_NUMBER = (process.env.PAIRING_NUMBER || '').replace(/[^0-9]/g, '');

// Baileys reports a raw number; spell it out so the log is readable at a glance.
const DISCONNECT_NAMES = {
  401: 'loggedOut',
  403: 'forbidden',
  405: 'notAuthorized/blocked',
  408: 'timedOut',
  411: 'multideviceMismatch',
  428: 'connectionClosed',
  440: 'connectionReplaced',
  500: 'badSession',
  503: 'unavailableService',
  515: 'restartRequired',
};

const numEnv = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

// Reconnect backoff. A fixed short retry hammers WhatsApp for hours during an
// outage (and looks like abuse); back off instead, capped so we still recover
// promptly once the far end is healthy again.
const RECONNECT_BASE_MS = 3000;
const RECONNECT_MAX_MS = numEnv('RECONNECT_MAX_SECONDS', 300) * 1000;

// If we can't hold an open connection for this long, exit non-zero so the host
// restarts the whole process with a clean socket + fresh auth bootstrap. This is
// the backstop for the failure mode where the reconnect chain dies silently and
// the process lingers forever with a socket that can never send.
const OFFLINE_EXIT_MS = numEnv('OFFLINE_EXIT_MINUTES', 15) * 60 * 1000;

// Tell Ryan the connection is down BEFORE the watchdog restarts us, so a real
// problem surfaces in minutes rather than whenever he notices missing messages.
const ALERT_OFFLINE_MS = numEnv('ALERT_OFFLINE_MINUTES', 5) * 60 * 1000;

// How long a recorded backoff level stays relevant across restarts.
const BACKOFF_MEMORY_MS = numEnv('RECONNECT_MEMORY_MINUTES', 60) * 60 * 1000;

// The backoff has to OUTLIVE the process. The watchdog deliberately exits on a
// long outage, and an in-memory counter means every restart begins hammering at
// 3s again — which is how a 15-minute watchdog cycle turns into a sustained
// reconnect storm (seen 2026-12-01: 117 attempts across 10 restarts). Keep it on
// the volume so a restarted process resumes where the last one left off.
const BACKOFF_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const BACKOFF_FILE = path.join(BACKOFF_DIR, 'reconnect-state.json');

function readBackoff(memoryMs) {
  try {
    const s = JSON.parse(fs.readFileSync(BACKOFF_FILE, 'utf8'));
    if (!s || typeof s.attempts !== 'number' || s.attempts < 0) return 0;
    // A failure long in the past says nothing about now — start fresh.
    if (Date.now() - (s.updatedAt || 0) > memoryMs) return 0;
    return s.attempts;
  } catch (_) {
    return 0;
  }
}

function writeBackoff(attempts) {
  try {
    fs.mkdirSync(BACKOFF_DIR, { recursive: true });
    fs.writeFileSync(BACKOFF_FILE, JSON.stringify({ attempts, updatedAt: Date.now() }));
  } catch (_) {
    /* best effort — never let bookkeeping break the connection */
  }
}

function clearBackoff() {
  try {
    fs.rmSync(BACKOFF_FILE, { force: true });
  } catch (_) {
    /* best effort */
  }
}

// Silence Baileys' internal logging; we do our own concise logging.
const logger = pino({ level: 'silent' });

/**
 * Connect to WhatsApp. Resolves with the live socket once the connection opens.
 * Automatically reconnects on transient drops. If the session is logged out
 * (e.g. you removed the linked device), it stops and tells you to re-link.
 *
 * @param {(sock) => void} [onReady] called every time the connection (re)opens.
 * @param {() => void} [onLost] called whenever the connection drops, so callers
 *        can stop using the (now dead) socket until onReady fires again.
 * @returns {Promise<object>} the Baileys socket
 */
async function connect(onReady, onLost) {
  // Cloud bootstrap: if a base64-encoded creds blob is provided and no session
  // exists yet on disk, materialize creds.json so we come up as an ALREADY
  // linked device — no QR scan or pairing code needed on a headless host. The
  // rest of the session state (app-state keys, pre-keys) re-syncs on connect.
  const credsB64 = (process.env.WA_CREDS_B64 || '').trim();
  if (credsB64) {
    const credsPath = path.join(AUTH_DIR, 'creds.json');
    if (!fs.existsSync(credsPath)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
      fs.writeFileSync(credsPath, Buffer.from(credsB64, 'base64').toString('utf8'));
      console.log('✓ Restored WhatsApp session from WA_CREDS_B64.');
    }
  }

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  return new Promise((resolve, reject) => {
    let resolved = false;
    let pairingRequested = false;

    // Reconnect bookkeeping.
    let attempts = readBackoff(BACKOFF_MEMORY_MS); // survives restarts; see readBackoff
    let restartPending = false; // guards against two reconnect chains running
    let generation = 0; // only the newest socket may drive the chain
    let offlineSince = Date.now(); // null while the connection is open
    let lastCloseReason = null; // why the socket last dropped, for the logs/alerts

    // Watchdog: the whole point is that a stuck/dead connection must not be
    // survivable. If we're offline past the threshold, take the process down.
    // Deliberately NOT an async callback — an await here would let the next
    // interval fire before the exit branch ran, and we'd exit several times.
    let exiting = false;
    const watchdog = setInterval(() => {
      if (offlineSince === null) return;
      const downMs = Date.now() - offlineSince;
      const downMin = Math.round(downMs / 60000);

      if (downMs >= OFFLINE_EXIT_MS) {
        if (exiting) return;
        exiting = true;
        clearInterval(watchdog);
        console.error(
          `✗ WhatsApp offline for ${downMin} min — exiting so the ` +
            'host restarts with a clean session.' +
            (lastCloseReason ? ` Last close: ${lastCloseReason}.` : '')
        );
        markOutage('watchdog restart');
        // Exit whether or not the alert lands, but give it a chance to.
        alert(
          'wa-watchdog-exit',
          `🔁 WhatsApp bot: offline ${downMin} min, restarting to recover.` +
            (lastCloseReason ? `\nLast close: ${lastCloseReason}` : ''),
          { force: true }
        ).finally(() => process.exit(1));
        return;
      }

      if (downMs >= ALERT_OFFLINE_MS) {
        markOutage('connection down');
        // Throttled internally, so a flapping connection can't spam.
        alert(
          'wa-offline',
          `⚠️ WhatsApp bot: connection down for ${downMin} min. Scheduled messages are not sending.` +
            (lastCloseReason ? `\nLast close: ${lastCloseReason}` : '')
        );
      }
    }, 30000);
    if (watchdog.unref) watchdog.unref();

    const markOffline = () => {
      if (offlineSince === null) offlineSince = Date.now();
      if (onLost) {
        try {
          onLost();
        } catch (_) {
          /* never let a callback kill the reconnect chain */
        }
      }
    };

    const scheduleRestart = (why) => {
      if (restartPending) return;
      restartPending = true;
      attempts += 1;
      writeBackoff(attempts);
      if (why) lastCloseReason = why;
      const backoff = Math.min(RECONNECT_BASE_MS * 2 ** (attempts - 1), RECONNECT_MAX_MS);
      const delay = backoff + Math.floor(Math.random() * 1000);
      // ALWAYS say why. Without the status code a reconnect loop is undiagnosable
      // from the logs, which is exactly where the Dec-2026 outage left us.
      console.log(
        `Connection closed, reconnecting in ${Math.round(delay / 1000)}s (attempt ${attempts})…` +
          (why ? ` [${why}]` : '')
      );
      setTimeout(() => {
        restartPending = false;
        start();
      }, delay);
    };

    const start = () => {
      generation += 1;
      const myGeneration = generation;
      let sock;

      // If socket construction itself throws, the chain must still continue —
      // otherwise we'd be left alive with no connection and no retry.
      try {
        sock = makeWASocket({
          version,
          auth: state,
          logger,
          browser: ['WhatsApp Scheduler', 'Chrome', '1.0.0'],
          syncFullHistory: false,
          markOnlineOnConnect: false, // don't flip your phone to "offline"
        });
      } catch (err) {
        console.error('Could not open WhatsApp socket:', err.message);
        markOffline();
        scheduleRestart(`socket construction failed: ${err.message}`);
        return;
      }

      sock.ev.on('creds.update', saveCreds);

      // Headless pairing-code login: if a number is configured and we're not yet
      // linked, request a code once and print it. (Ignored once already linked.)
      if (PAIRING_NUMBER && !sock.authState.creds.registered && !pairingRequested) {
        pairingRequested = true;
        setTimeout(async () => {
          try {
            const code = await sock.requestPairingCode(PAIRING_NUMBER);
            console.log(
              `\n🔑 Pairing code: ${code}\n` +
                '   On your phone: WhatsApp > Settings > Linked Devices > Link a Device >\n' +
                '   "Link with phone number instead" > enter this code.\n'
            );
          } catch (e) {
            console.error('Could not request pairing code:', e.message);
          }
        }, 3000);
      }

      sock.ev.on('connection.update', (update) => {
        // Ignore stragglers from a superseded socket: they must not schedule a
        // reconnect (two chains = two sockets fighting over the same session).
        if (myGeneration !== generation) return;

        const { connection, lastDisconnect, qr } = update;

        // Only draw a QR when we're NOT using pairing-code login.
        if (qr && !PAIRING_NUMBER) {
          console.log('\nScan this QR code in WhatsApp > Settings > Linked Devices:\n');
          qrcode.generate(qr, { small: true });
        }

        if (connection === 'open') {
          console.log('✓ Connected to WhatsApp.');
          attempts = 0;
          clearBackoff();
          offlineSince = null;

          // The flag is on disk, so this still fires when the recovery was a
          // watchdog exit + host restart — a fresh process has no memory of it.
          const prior = outageInfo();
          if (prior) {
            clearOutage();
            alert('wa-recovered', `✅ WhatsApp bot: back online (was down since ${prior.at}).`, {
              force: true,
            });
          }

          if (onReady) onReady(sock);
          if (!resolved) {
            resolved = true;
            resolve(sock);
          }
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;
          const registered = !!sock.authState?.creds?.registered;

          markOffline();

          // Drop this socket's listeners so it can't drive the chain any more.
          try {
            sock.ev.removeAllListeners('connection.update');
          } catch (_) {
            /* best effort */
          }

          // A "logged out" (401) is only truly fatal AFTER the device was linked.
          // While still pairing (not yet registered), WhatsApp routinely closes
          // the socket with a 401 between handshake steps — that is NOT a real
          // logout. If we exited here, the host (Railway) would restart us and
          // mint a brand-new pairing code every few seconds, so you'd never be
          // able to enter one. Instead we stay alive, reconnect with the same
          // persisted auth, and keep the SAME pairing code valid.
          if (loggedOut && registered) {
            console.error(
              '✗ Logged out (device was unlinked). RE-LINK REQUIRED: run `npm run link`, ' +
                'then update WA_CREDS_B64.'
            );
            // The one failure a restart CANNOT fix — it needs a human with a
            // phone, so it must reach Ryan directly.
            markOutage('logged out');
            alert(
              'wa-logged-out',
              '🚨 WhatsApp bot: LOGGED OUT — the linked device was removed. Restarting will ' +
                'not fix this; it needs a re-link (npm run link, then update WA_CREDS_B64). ' +
                'No scheduled messages will send until then.',
              { force: true }
            );
            if (!resolved) {
              resolved = true;
              reject(new Error('logged out'));
              return;
            }
            // Already running: don't sit here as a live process that can never
            // send. Exit (after a pause, so we don't hammer WhatsApp in a tight
            // crash-loop) and let the host restart us.
            setTimeout(() => process.exit(1), 60000);
            return;
          }

          const why = [
            statusCode != null ? `code ${statusCode}` : null,
            DISCONNECT_NAMES[statusCode],
            lastDisconnect?.error?.message,
          ]
            .filter(Boolean)
            .join(' ');
          scheduleRestart(why || 'no reason given');
        }
      });
    };

    if (attempts > 0) {
      const resume = Math.min(RECONNECT_BASE_MS * 2 ** (attempts - 1), RECONNECT_MAX_MS);
      console.log(
        `Picking up where the last run left off (attempt ${attempts}) — first try in ` +
          `${Math.round(resume / 1000)}s, so a restart loop can't hammer WhatsApp.`
      );
      setTimeout(start, resume);
    } else {
      start();
    }
  });
}

module.exports = { connect, AUTH_DIR };
