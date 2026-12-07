// The Dec-2026 bug: config/rotations.json was gitignored, `railway up` falls back
// to .gitignore, so the deploy stopped shipping it. Production rendered
// "{rotation:sound}" literally and sent that to a real group, where someone
// replied asking who "rotation sound" was. Rendering is allowed to fail; SENDING
// the failure is not.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sched-'));
delete process.env.ALERT_TELEGRAM_BOT_TOKEN;
delete process.env.ROTATIONS_JSON;

const { test } = require('node:test');
const assert = require('node:assert');
const { DateTime } = require('luxon');

const { Scheduler } = require('../src/scheduler');
const rotations = require('../src/rotations');

const TZ = 'America/Toronto';

function fakeStore() {
  const calls = { sent: [], failed: [], reserved: [] };
  return {
    calls,
    clearStaleSending() {},
    reserve(k) { calls.reserved.push(k); return true; },
    markSent(k, i) { calls.sent.push(i); },
    markFailed(k, i) { calls.failed.push(i); },
  };
}

// An entry that is due right now, in the shape src/schedule.js produces.
function dueEntry(message) {
  const now = DateTime.now().setZone(TZ);
  return {
    valid: true,
    active: true,
    rowNumber: 4,
    groupName: 'Shabibeh Sound',
    jid: '123@g.us',
    message,
    timezone: TZ,
    days: new Set([now.weekday]),
    time: { hour: now.hour, minute: now.minute },
  };
}

const config = {
  catchupGraceMinutes: 120, jitterMaxSeconds: 0, sendGapMinSeconds: 0,
  sendGapMaxSeconds: 0, maxRetries: 0, dryRun: false,
};

async function runTick(entry) {
  const store = fakeStore();
  const sends = [];
  const sock = {
    sendPresenceUpdate: async () => {},
    sendMessage: async (jid, content) => { sends.push(content); },
  };
  const realLog = console.log, realErr = console.error;
  const logs = [];
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const s = new Scheduler({ getSock: () => sock, store, config, getEntries: () => [entry] });
    await s.tick();
  } finally {
    console.log = realLog; console.error = realErr;
  }
  return { store, sends, logs };
}

test('refuses to send a message whose rotation did not resolve', async () => {
  rotations.load(path.join(__dirname, 'no-such-rotations.json')); // nothing loaded
  const { store, sends, logs } = await runTick(
    dueEntry('{rotation:sound} will be on sound this Saturday. Please confirm!')
  );

  assert.strictEqual(sends.length, 0, 'NOTHING may be sent');
  assert.strictEqual(store.calls.sent.length, 0, 'and it must not be recorded as sent');
  assert.strictEqual(store.calls.failed.length, 1, 'it is recorded as failed so it can retry');
  assert.match(store.calls.failed[0].error, /unknown rotation "sound"/);
  assert.ok(
    logs.some((l) => /NOT sending to Shabibeh Sound/.test(l)),
    `expected a loud refusal, got: ${JSON.stringify(logs)}`
  );
});

test('the literal placeholder never reaches the group', async () => {
  rotations.load(path.join(__dirname, 'no-such-rotations.json'));
  const { sends } = await runTick(dueEntry('Reminder: {rotation:sound} is on sound duty today'));
  assert.deepStrictEqual(sends, [], 'this is the exact text that reached a real group');
});

test('a message that renders fully still sends normally', async () => {
  process.env.ROTATIONS_JSON = JSON.stringify([
    { name: 'sound', anchor: '2026-01-05', timezone: TZ, members: ['Xan'] },
  ]);
  try {
    rotations.load('ignored-when-env-is-set');
    const { store, sends } = await runTick(dueEntry('{rotation:sound} is on sound today'));
    assert.strictEqual(sends.length, 1, 'a good message still goes out');
    assert.strictEqual(sends[0].text, 'Xan is on sound today');
    assert.strictEqual(store.calls.sent.length, 1);
  } finally {
    delete process.env.ROTATIONS_JSON;
  }
});
