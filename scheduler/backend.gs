/**
 * devinstein.me/schedule — Apps Script backend
 *
 * Booking is approval-gated: a POST creates a PENDING hold on the calendar
 * (no attendee, no Meet link yet) and emails Devin an Approve/Decline link.
 * Nothing is confirmed to the visitor until Devin approves.
 *
 * Endpoints exposed by the deployed Web App URL:
 *   GET  ?action=availability&date=YYYY-MM-DD&days=N&tz=...     → JSON
 *   GET  ?action=cancel&id=...&t=...                            → HTML confirm page (visitor self-cancel; POST cancel_confirm does it)
 *   GET  ?action=approve&id=...&t=...                           → HTML page (Devin approves a request)
 *   GET  ?action=decline&id=...&t=...                           → HTML page (Devin declines a request)
 *   POST  body: action=book&name=...&email=...&purpose=...&start=...&end=...
 *               &visitor_tz=...&turnstile_token=...             → JSON {ok, status:'pending'}
 *
 * See brain/reference/schedule_spec.md for full contract.
 *
 * SETUP (one-time, in script.google.com):
 *   1. Paste this file as "backend.gs" in a new project.
 *   2. Resources → Advanced Google Services → enable "Calendar API".
 *   3. Project Settings → Script Properties → add:
 *        TURNSTILE_SECRET = <your Cloudflare Turnstile secret key>
 *        (CANCEL_SECRET is auto-provisioned on first use — signs cancel/approve/decline links.)
 *   4. File → Project Properties → set timezone to America/Denver.
 *   5. Deploy → New deployment → Web App
 *        Execute as: Me   |   Who has access: Anyone
 *      Copy the /exec URL into schedule.html SCHEDULER_ENDPOINT and CONFIG.WEB_APP_URL below.
 *   6. Run installPendingSweepTrigger() ONCE from the editor to schedule the hourly
 *      cleanup that expires unanswered pending holds (authorize when prompted).
 */

// ─── CONFIG ─────────────────────────────────────────────────────────
const CONFIG = {
  CALENDAR_ID: 'primary',                 // WRITE target: pending holds + confirmed events land here.
  // READ set for conflict checks. A busy block on ANY of these makes a slot
  // unbookable. FreeBusy is per-calendar-ID and never folds subscribed/secondary
  // calendars into 'primary', so every calendar that should block must be listed
  // explicitly — including the write target itself. Find each ID in Google Calendar
  // → (hover calendar) Settings → Integrate calendar → Calendar ID.
  // A bad/inaccessible ID fails OPEN (slot stays bookable); run smokeTest() after
  // editing — it flags any calendar it can't reach.
  BUSY_CALENDAR_IDS: [
    'primary',                                                     // Personal (== devintstein@gmail.com; the write target)
    'lfeoe65m554jdghvmoic7uc5bl62dgev@import.calendar.google.com', // CSU Work (subscribed Exchange ICS)
    'n1331p93dnr5vopbei99gdub54@group.calendar.google.com',        // School (work / teaching)
    'family03095491314846671795@group.calendar.google.com',        // Family
  ],
  NOTIFICATION_EMAIL: 'devin.stein@colostate.edu',  // CSU
  WORK_DAYS: [1, 2, 3, 4, 5],            // Mon..Fri (0=Sun, 6=Sat)
  WORK_TZ: 'America/Denver',
  SLOT_MIN: 30,                          // meeting length (minutes)
  SLOT_STEP_MIN: 30,                     // grid cadence — slots land on the :00 / :30
  BUFFER_MIN: 15,                        // cushion AFTER each booking (NOT part of the grid).
                                         //   A booked 10:00 slot reserves through 10:45 → pushes next-bookable to 11:00,
                                         //   but the 9:30 slot before it stays open (back-to-back allowed). See slotFreeAgainst.
  FIRST_SLOT_MIN: 9 * 60,                // first slot STARTS 9:00 AM MT
  LAST_START_MIN: 16 * 60,               // last slot STARTS 4:00 PM MT (meeting ends 4:30)
  HORIZON_DAYS: 56,                      // ~2 months of bookable window
  MIN_LEAD_HOURS: 4,
  PENDING_TTL_HOURS: 48,                 // unanswered requests auto-expire after this
  // Abuse caps: each booking emails the address it was given from Devin's Gmail
  // and holds a slot, so a Turnstile-solving bot could otherwise fill the calendar
  // and burn the daily Gmail quota (which also silences Devin's own notifications).
  MAX_PENDING_TOTAL: 20,
  MAX_PENDING_PER_EMAIL: 2,
  // Active Web App /exec URL — used to build cancel/approve/decline links in emails.
  // Stays constant across "New version" redeploys of the same deployment.
  WEB_APP_URL: 'https://script.google.com/macros/s/AKfycbwb3Sq3wgiCI_u5Of6lHH_zAtyJszipDh0iA3YU_-Cpi93uQLXEP-ospVvKBoKmzAVxBA/exec',
  MEETING_TITLE: name => `Office Hours: ${name} ↔ Devin Stein`,
  PENDING_TITLE: name => `⏳ PENDING — Office Hours: ${name}`,
  // V3 — meeting location. The visitor picks one on the booking form. 'virtual'
  // gets an auto-created Google Meet link on approval; 'campus' gets the office
  // address instead and NO conference link. Anything unrecognized → 'virtual',
  // which is exactly what every booking did before V3.
  OFFICE_LOCATION: 'Rockwell Hall 237, Colorado State University, Fort Collins, CO',
  VIRTUAL_LOCATION: 'Google Meet (link in the calendar invite)',
};

// ─── ENTRY POINTS ───────────────────────────────────────────────────
function doGet(e) {
  try {
    const action = (e && e.parameter && e.parameter.action) || '';
    if (action === 'availability') return jsonResponse(handleAvailability(e.parameter));
    if (action === 'month') return jsonResponse(handleMonthAvailability(e.parameter));
    if (action === 'cancel') return confirmActionPage('cancel', e.parameter);    // read-only confirm screen
    if (action === 'approve') return confirmActionPage('approve', e.parameter);  // read-only confirm screen
    if (action === 'decline') return confirmActionPage('decline', e.parameter);  // read-only confirm screen
    return jsonResponse({ok: false, error: 'unknown_action'});
  } catch (err) {
    console.error('doGet error:', err);
    return jsonResponse({ok: false, error: 'internal'});
  }
}

function doPost(e) {
  try {
    const params = e && e.parameter ? e.parameter : {};
    const action = params.action || '';
    if (action === 'book') return jsonResponse(handleBook(params));
    // Mutating actions arrive via POST from the confirm screen (scanners don't POST).
    if (action === 'approve_confirm') return handleApprove(params);  // performs the action, returns HTML
    if (action === 'decline_confirm') return handleDecline(params);  // performs the action, returns HTML
    if (action === 'cancel_confirm') return handleCancel(params);    // performs the action, returns HTML
    return jsonResponse({ok: false, error: 'unknown_action'});
  } catch (err) {
    console.error('doPost error:', err);
    return jsonResponse({ok: false, error: 'internal'});
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ─── AVAILABILITY ───────────────────────────────────────────────────
// Per-day slot list for the booking rail. One FreeBusy call covers the whole
// range (all BUSY_CALENDAR_IDS at once); slots are then checked locally.
function handleAvailability(params) {
  const date = params.date;
  const days = Math.max(1, Math.min(7, parseInt(params.days || '1', 10)));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return {ok: false, error: 'validation_error'};

  const now = new Date();
  const intervals = fetchBusyIntervals(rangeStartIso(date), rangeEndIso(addDaysMt(date, days - 1)));
  const allSlots = [];
  for (let i = 0; i < days; i++) {
    const d = addDaysMt(date, i);
    if (!isWorkday(d)) continue;
    generateCanonicalSlots(d).forEach(s => {
      if (slotWithinBookingWindow(s, now) && slotFreeAgainst(s, intervals)) {
        allSlots.push({start: s.start.toISOString(), end: s.end.toISOString()});
      }
    });
  }
  return {ok: true, slots: allSlots, generated_at: now.toISOString()};
}

// Per-day availability COUNTS across a wide range (the month map). One FreeBusy
// call for the whole range; days with ≥1 bookable slot are returned as {ymd: count}.
// Days that are weekends or fully unavailable are simply omitted.
function handleMonthAvailability(params) {
  const date = params.date;
  const days = Math.max(1, Math.min(70, parseInt(params.days || '31', 10)));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return {ok: false, error: 'validation_error'};

  const now = new Date();
  const intervals = fetchBusyIntervals(rangeStartIso(date), rangeEndIso(addDaysMt(date, days - 1)));
  const out = {};
  for (let i = 0; i < days; i++) {
    const d = addDaysMt(date, i);
    if (!isWorkday(d)) continue;
    let count = 0;
    generateCanonicalSlots(d).forEach(s => {
      if (slotWithinBookingWindow(s, now) && slotFreeAgainst(s, intervals)) count++;
    });
    if (count > 0) out[d] = count;
  }
  return {ok: true, days: out, generated_at: now.toISOString()};
}

// ─── BUSY-INTERVAL HELPERS ──────────────────────────────────────────
// Start/end of an MT calendar day as ISO, used to bound FreeBusy range queries.
function rangeStartIso(ymdMt) { const [Y,M,D] = ymdMt.split('-').map(Number); return dateInMt(Y,M,D,0,0).toISOString(); }
function rangeEndIso(ymdMt)   { const [Y,M,D] = ymdMt.split('-').map(Number); return dateInMt(Y,M,D,23,59).toISOString(); }

// One FreeBusy call over [startIso, endIso] across ALL BUSY_CALENDAR_IDS,
// returning a flat list of {start:Date, end:Date} busy intervals (transparency
// respected — "Free"/all-day events don't appear; only "Busy" ones do).
function fetchBusyIntervals(startIso, endIso) {
  const calIds = CONFIG.BUSY_CALENDAR_IDS;
  const result = Calendar.Freebusy.query({
    timeMin: startIso,
    timeMax: endIso,
    items: calIds.map(id => ({id: id})),
  });
  const cals = result.calendars || {};
  const intervals = [];
  calIds.forEach(id => {
    (((cals[id] || {}).busy) || []).forEach(b => {
      intervals.push({start: new Date(b.start), end: new Date(b.end)});
    });
  });
  return intervals;
}

// A slot is free iff it overlaps no busy interval, where each busy interval is
// extended by BUFFER_MIN at its END only (buffer AFTER a meeting, not before).
// So a booked 10:00–10:30 reserves through 10:45 → blocks the 10:30 slot and pushes
// the next opening to 11:00, but the 9:30 slot stays open (back-to-back before a
// booking is allowed by design — Devin will absorb those manually).
function slotFreeAgainst(slot, intervals) {
  const bufMs = CONFIG.BUFFER_MIN * 60 * 1000;
  const cs = slot.start.getTime();
  const ce = slot.end.getTime();
  return !intervals.some(iv => iv.start.getTime() < ce && (iv.end.getTime() + bufMs) > cs);
}

// Time gates independent of calendar conflicts: far enough out (lead time),
// not past the booking horizon.
function slotWithinBookingWindow(slot, now) {
  const t = slot.start.getTime();
  if (t < now.getTime() + CONFIG.MIN_LEAD_HOURS * 3600 * 1000) return false;
  if (t > now.getTime() + CONFIG.HORIZON_DAYS * 86400 * 1000) return false;
  return true;
}

// ─── BOOKING (creates a PENDING hold, not a confirmed event) ────────
function handleBook(params) {
  // 1. Verify Turnstile token first — cheapest gate.
  const turnstileOk = verifyTurnstile(params.turnstile_token, params);
  if (!turnstileOk) return {ok: false, error: 'spam_check_failed'};

  // 2. Validate inputs. Purpose is required — it's the context Devin uses to approve/decline.
  // Every one of these lands in an email or calendar entry, so strip control
  // characters (no header/line injection) and cap lengths.
  const name = cleanText(params.name, 100);
  const email = cleanText(params.email, 254);
  const purpose = cleanText(params.purpose, 2000, true);
  const {start, end} = params;
  const visitor_tz = /^[A-Za-z0-9_+\-\/]{1,64}$/.test(params.visitor_tz || '') ? params.visitor_tz : '';
  if (!name || !email || !purpose || !start || !end) return {ok: false, error: 'validation_error'};
  const locChoice = normalizeLocationChoice(params.location);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return {ok: false, error: 'validation_error'};

  const startDate = new Date(start);
  const endDate = new Date(end);
  if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) return {ok: false, error: 'validation_error'};

  // 3. Check the slot is canonical (not arbitrary times) and within bounds.
  if (!isCanonicalSlot(startDate, endDate)) return {ok: false, error: 'validation_error'};

  // 4. Serialize the bookability re-check + hold insert so two simultaneous
  //    requests can't both pass the Freebusy check and grab the same slot.
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (e) {
    return {ok: false, error: 'busy'};
  }
  let event;
  try {
    const capErr = pendingCapError(email);
    if (capErr) return {ok: false, error: capErr};
    if (!isSlotBookable({start: startDate, end: endDate})) return {ok: false, error: 'slot_taken'};
    event = createPendingHold({name, email, purpose, startDate, endDate, visitor_tz, locChoice});
  } catch (err) {
    console.error('createPendingHold failed:', err);
    return {ok: false, error: 'internal'};
  } finally {
    lock.releaseLock();
  }

  // 5. Notify the visitor (request received) and Devin (approve/decline).
  try {
    sendVisitorPending({name, email, startDate, endDate, visitor_tz, locChoice});
    sendDevinApprovalRequest({name, email, purpose, startDate, endDate, visitor_tz, locChoice, eventId: event.id});
  } catch (err) {
    console.error('email send failed (hold still created):', err);
    // Don't fail the request — the hold exists and shows on Devin's calendar.
  }

  return {ok: true, status: 'pending', event_id: event.id, location: locChoice};
}

// Drops control characters (keeping newlines only where allowed), trims, caps length.
function cleanText(v, maxLen, allowNewlines) {
  const re = allowNewlines ? /[\u0000-\u0009\u000B-\u001F\u007F\u2028\u2029]/g : /[\u0000-\u001F\u007F\u2028\u2029]/g;
  return String(v || '').replace(re, ' ').trim().substring(0, maxLen);
}

// Greeting-safe first name for emails sent to a visitor-supplied address: letters,
// apostrophes and hyphens only, so the name field can't smuggle a URL or a sentence
// into a message that goes out from Devin's Gmail.
function greetName(name) {
  const first = String(name || '').trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}'’\-]/gu, '').substring(0, 30);
  return first || 'there';
}

// Returns an error code if accepting another pending hold would exceed the abuse
// caps, else ''. Call inside the script lock.
function pendingCapError(email) {
  const now = new Date();
  const resp = Calendar.Events.list(CONFIG.CALENDAR_ID, {
    privateExtendedProperty: 'bookingState=pending',
    showDeleted: false,
    maxResults: 250,
    timeMin: now.toISOString(),
    timeMax: new Date(now.getTime() + (CONFIG.HORIZON_DAYS + 1) * 86400 * 1000).toISOString(),
  });
  const items = resp.items || [];
  if (items.length >= CONFIG.MAX_PENDING_TOTAL) return 'too_many_pending';
  const mine = items.filter(ev => {
    const p = (ev.extendedProperties && ev.extendedProperties.private) || {};
    return String(p.vEmail || '').toLowerCase() === email.toLowerCase();
  });
  return mine.length >= CONFIG.MAX_PENDING_PER_EMAIL ? 'too_many_pending' : '';
}

// ─── SLOT LOGIC ─────────────────────────────────────────────────────
function generateCanonicalSlots(ymdMt) {
  // 30-minute meeting slots on a :00/:30 grid in WORK_TZ, for the MT-local date ymdMt.
  // First slot starts FIRST_SLOT_MIN (9:00 MT); last slot STARTS LAST_START_MIN
  // (4:00 MT, ending 4:30). BUFFER_MIN is NOT baked into the grid — slots read every
  // :30, but the bookability check reserves the buffer so a booked 10:00 blocks 10:30.
  const [Y, M, D] = ymdMt.split('-').map(Number);
  const slots = [];
  for (let startMin = CONFIG.FIRST_SLOT_MIN; startMin <= CONFIG.LAST_START_MIN; startMin += CONFIG.SLOT_STEP_MIN) {
    const endMin = startMin + CONFIG.SLOT_MIN;
    const startH = Math.floor(startMin / 60), startM = startMin % 60;
    const endH = Math.floor(endMin / 60), endM = endMin % 60;
    slots.push({
      start: dateInMt(Y, M, D, startH, startM),
      end: dateInMt(Y, M, D, endH, endM),
    });
  }
  return slots;
}

function dateInMt(Y, M, D, h, m) {
  // Build a Date that equals h:m on Y-M-D in WORK_TZ (handles DST).
  // Strategy: format an ISO-like string interpreted in WORK_TZ via Utilities.parseDate.
  const isoLocal = Utilities.formatString('%04d-%02d-%02dT%02d:%02d:00', Y, M, D, h, m);
  return Utilities.parseDate(isoLocal, CONFIG.WORK_TZ, "yyyy-MM-dd'T'HH:mm:ss");
}

function isWorkday(ymdMt) {
  const [Y, M, D] = ymdMt.split('-').map(Number);
  // Use a noon-MT anchor to dodge DST edge cases.
  const anchor = dateInMt(Y, M, D, 12, 0);
  const dayName = Utilities.formatDate(anchor, CONFIG.WORK_TZ, 'EEE');
  const dow = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(dayName);
  return CONFIG.WORK_DAYS.includes(dow);
}

function addDaysMt(ymdMt, n) {
  const [Y, M, D] = ymdMt.split('-').map(Number);
  const anchor = dateInMt(Y, M, D, 12, 0);
  anchor.setDate(anchor.getDate() + n);
  return Utilities.formatDate(anchor, CONFIG.WORK_TZ, 'yyyy-MM-dd');
}

function isSlotBookable(slot) {
  // Authoritative single-slot check (used for the booking-time race re-check).
  // Gates: far enough out, within horizon, and no Busy conflict in the buffered
  // window across ALL BUSY_CALENDAR_IDS. FreeBusy respects each event's Busy/Free
  // transparency (all-day "Free" events don't block); pending holds are opaque so
  // they reserve the slot. A calendar we can't read returns no busy → fails open
  // (see smokeTest() for a reachability probe).
  const now = new Date();
  if (!slotWithinBookingWindow(slot, now)) return false;
  const bufMs = CONFIG.BUFFER_MIN * 60 * 1000;
  const intervals = fetchBusyIntervals(
    new Date(slot.start.getTime() - bufMs).toISOString(),
    new Date(slot.end.getTime() + bufMs).toISOString()
  );
  return slotFreeAgainst(slot, intervals);
}

function isCanonicalSlot(startDate, endDate) {
  // Verify start matches one of the canonical grid slots for that day's MT date.
  const ymd = Utilities.formatDate(startDate, CONFIG.WORK_TZ, 'yyyy-MM-dd');
  if (!isWorkday(ymd)) return false;
  const canonical = generateCanonicalSlots(ymd);
  const match = canonical.find(s =>
    Math.abs(s.start.getTime() - startDate.getTime()) < 1000 &&
    Math.abs(s.end.getTime() - endDate.getTime()) < 1000
  );
  return !!match;
}

// ─── CALENDAR EVENT (Advanced Calendar Service) ────────────────────
function createPendingHold({name, email, purpose, startDate, endDate, visitor_tz, locChoice}) {
  // A pending hold: blocks the slot (opaque → counts as busy) but has NO attendee
  // and NO Meet link yet. Those are added on approval, so the visitor is never
  // invited to a meeting Devin hasn't confirmed. Visitor details live in
  // extendedProperties so approve/decline can act on them statelessly.
  const event = {
    summary: CONFIG.PENDING_TITLE(name),
    description: [
      'Office-hours REQUEST via devinstein.me/schedule — awaiting your approval.',
      '',
      `Visitor: ${name} <${email}>`,
      `Visitor TZ: ${visitor_tz || 'unknown'}`,
      `Wants: ${locationLabel(locChoice)}`,
      '',
      'Purpose:',
      purpose ? purpose : '(none provided)',
      '',
      'Approve or decline using the buttons in the notification email.',
    ].join('\n'),
    start: {dateTime: startDate.toISOString(), timeZone: 'UTC'},
    end: {dateTime: endDate.toISOString(), timeZone: 'UTC'},
    location: locationLabel(locChoice),  // visible on the calendar entry while pending
    transparency: 'opaque',  // reserve the slot while pending
    colorId: '5',            // Banana — visually flags pending holds on the calendar
    extendedProperties: {
      private: {
        bookingState: 'pending',
        vName: name,
        vEmail: email,
        vTz: visitor_tz || '',
        vLocation: normalizeLocationChoice(locChoice),
        vPurpose: (purpose || '').substring(0, 900),
      },
    },
  };
  return Calendar.Events.insert(event, CONFIG.CALENDAR_ID);
}

function extractMeetUrl(event) {
  if (!event || !event.conferenceData || !event.conferenceData.entryPoints) return '';
  const video = event.conferenceData.entryPoints.find(ep => ep.entryPointType === 'video');
  return video ? video.uri : '';
}

// ─── MEETING LOCATION (V3) ─────────────────────────────────────
// Whitelist, not a passthrough: a stale cached form (or a hand-rolled POST)
// that omits the field books a virtual meeting rather than failing validation.
function normalizeLocationChoice(v) {
  return String(v || '').toLowerCase() === 'campus' ? 'campus' : 'virtual';
}

function isCampus(v) {
  return normalizeLocationChoice(v) === 'campus';
}

function locationLabel(v) {
  return isCampus(v) ? 'In person — ' + CONFIG.OFFICE_LOCATION : 'Virtual — Google Meet';
}

// ─── EMAIL ──────────────────────────────────────────────────────────
function sendVisitorPending({name, email, startDate, endDate, visitor_tz, locChoice}) {
  const visitorTime = Utilities.formatDate(startDate, visitor_tz || 'UTC', "EEEE, MMMM d 'at' h:mm a z");
  const mtTime = Utilities.formatDate(startDate, CONFIG.WORK_TZ, "h:mm a z");
  const subject = `Office-hours request received — ${Utilities.formatDate(startDate, visitor_tz || 'UTC', "MMM d, h:mm a")}`;
  const body = [
    `Hi ${greetName(name)},`,
    '',
    `Thanks for the request. I've held ${visitorTime} (${mtTime}, Mountain Time) for office hours.`,
    '',
    isCampus(locChoice)
      ? `You asked to meet in person, so we'll be in my office — ${CONFIG.OFFICE_LOCATION}.`
      : "You asked to meet virtually, so I'll send a Google Meet link.",
    '',
    "I review each request personally — you'll get a confirmation once I approve it, usually within a day. If that time stops working, just reply to this email.",
    '',
    '— Devin',
    'devinstein.me/schedule',
  ].join('\n');
  GmailApp.sendEmail(email, subject, body, {
    name: 'Devin Stein',
    replyTo: CONFIG.NOTIFICATION_EMAIL,
  });
}

function sendDevinApprovalRequest({name, email, purpose, startDate, endDate, visitor_tz, locChoice, eventId}) {
  const mtTime = Utilities.formatDate(startDate, CONFIG.WORK_TZ, "EEE MMM d 'at' h:mm a z");
  const aUrl = approveUrl(eventId);
  const dUrl = declineUrl(eventId);
  const campus = isCampus(locChoice);
  const subject = `Approve? ${name} — ${Utilities.formatDate(startDate, CONFIG.WORK_TZ, "MMM d, h:mm a")}` +
    (campus ? ' (in person)' : '');
  const text = [
    `${name} <${email}> requested office hours.`,
    `${mtTime}  (30 min)`,
    `Where: ${locationLabel(locChoice)}`,
    `Visitor TZ: ${visitor_tz || 'unknown'}`,
    '',
    'Purpose:',
    purpose ? purpose : '(none provided)',
    '',
    `Approve:  ${aUrl}`,
    `Decline:  ${dUrl}`,
    '',
    'Each link opens a quick confirm screen — nothing changes until you press the button there.',
    `Held on your calendar as "PENDING" until you decide; unanswered requests auto-expire after ${CONFIG.PENDING_TTL_HOURS}h.`,
    `Event ID: ${eventId}`,
  ].join('\n');
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = [
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;max-width:520px;color:#2c2a26">',
    `<p style="margin:0 0 .3rem"><strong>${esc(name)}</strong> &lt;${esc(email)}&gt; requested office hours.</p>`,
    `<p style="margin:0 0 .2rem;font-size:1.05rem"><strong>${esc(mtTime)}</strong> &nbsp;(30 min)</p>`,
    `<p style="margin:0 0 .5rem"><span style="display:inline-block;background:${campus ? '#f0e6d8' : '#dff0eb'};color:${campus ? '#8a5a2b' : '#1a6b5a'};border-radius:999px;padding:.16rem .7rem;font-size:.82rem;font-weight:600">${campus ? '&#127970; ' : '&#128249; '}${esc(locationLabel(locChoice))}</span></p>`,
    `<p style="margin:0 0 1rem;color:#8a857c;font-size:.9rem">Visitor TZ: ${esc(visitor_tz || 'unknown')}</p>`,
    '<p style="margin:0 0 .2rem;color:#8a857c;font-size:.78rem;text-transform:uppercase;letter-spacing:.06em">Purpose</p>',
    `<p style="margin:0 0 1.4rem;line-height:1.55;white-space:pre-wrap">${esc(purpose || '(none provided)')}</p>`,
    `<a href="${aUrl}" style="display:inline-block;background:#1a6b5a;color:#fff;text-decoration:none;padding:.6rem 1.5rem;border-radius:8px;font-weight:600;margin-right:.6rem">Approve</a>`,
    `<a href="${dUrl}" style="display:inline-block;background:#b5704f;color:#fff;text-decoration:none;padding:.6rem 1.5rem;border-radius:8px;font-weight:600">Decline</a>`,
    `<p style="margin:1.4rem 0 0;color:#8a857c;font-size:.82rem">Each button opens a quick confirm screen — nothing changes until you press the button there. Held on your calendar as "&#9203; PENDING" until you decide; unanswered requests auto-expire after ${CONFIG.PENDING_TTL_HOURS}h.</p>`,
    '</div>',
  ].join('');
  GmailApp.sendEmail(CONFIG.NOTIFICATION_EMAIL, subject, text, {htmlBody: html});
}

function sendVisitorConfirmation({name, email, startDate, endDate, visitor_tz, meetUrl, locChoice, eventId}) {
  const visitorTime = Utilities.formatDate(startDate, visitor_tz || 'UTC', "EEEE, MMMM d 'at' h:mm a z");
  const mtTime = Utilities.formatDate(startDate, CONFIG.WORK_TZ, "h:mm a z");
  const subject = `Office hours confirmed — ${Utilities.formatDate(startDate, visitor_tz || 'UTC', "MMM d, h:mm a")}`;
  const body = [
    `Hi ${greetName(name)},`,
    '',
    `You're confirmed for office hours with Devin Stein on ${visitorTime} (${mtTime}, Mountain Time).`,
    '',
    isCampus(locChoice)
      ? `Where: my office — ${CONFIG.OFFICE_LOCATION}.`
      : (meetUrl ? `Google Meet: ${meetUrl}` : 'Meeting details are in the calendar invite.'),
    '',
    'A calendar invite is in your inbox.',
    '',
    `Need to cancel? ${cancelUrl(eventId)}`,
    'To reschedule, cancel and book a new time — or just reply to this email.',
    '',
    '— devinstein.me/schedule',
  ].join('\n');
  GmailApp.sendEmail(email, subject, body, {
    name: 'Devin Stein',
    replyTo: CONFIG.NOTIFICATION_EMAIL,
  });
}

function sendVisitorDecline({name, email, startDate, visitor_tz}) {
  const visitorTime = Utilities.formatDate(startDate, visitor_tz || 'UTC', "EEEE, MMMM d 'at' h:mm a");
  const subject = `Office hours — couldn't confirm ${Utilities.formatDate(startDate, visitor_tz || 'UTC', "MMM d")}`;
  const body = [
    `Hi ${greetName(name)},`,
    '',
    `Thanks for reaching out. I'm not able to confirm office hours for ${visitorTime}, so I've released that hold.`,
    '',
    "If you'd like to find another time, you're welcome to pick a new slot at devinstein.me/schedule — or just reply here and we'll sort something out.",
    '',
    '— Devin',
  ].join('\n');
  GmailApp.sendEmail(email, subject, body, {
    name: 'Devin Stein',
    replyTo: CONFIG.NOTIFICATION_EMAIL,
  });
}

function sendVisitorExpired(priv, startDate) {
  const email = priv.vEmail;
  if (!email) return;
  const first = greetName(priv.vName);
  const visitorTime = Utilities.formatDate(startDate, priv.vTz || 'UTC', "EEEE, MMMM d 'at' h:mm a");
  const subject = 'Office hours — your requested time has been released';
  const body = [
    `Hi ${first},`,
    '',
    `I wasn't able to confirm your office-hours request for ${visitorTime} in time, so I've released that hold.`,
    '',
    'Please feel free to grab another time at devinstein.me/schedule.',
    '',
    '— Devin',
  ].join('\n');
  GmailApp.sendEmail(email, subject, body, {
    name: 'Devin Stein',
    replyTo: CONFIG.NOTIFICATION_EMAIL,
  });
}

// ─── TURNSTILE ──────────────────────────────────────────────────────
function verifyTurnstile(token, params) {
  if (!token) {
    console.warn('Turnstile: empty token submitted');
    return false;
  }
  const secret = PropertiesService.getScriptProperties().getProperty('TURNSTILE_SECRET');
  if (!secret) {
    console.warn('TURNSTILE_SECRET not set in Script Properties — refusing booking.');
    return false;
  }
  try {
    const response = UrlFetchApp.fetch(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      {
        method: 'post',
        payload: {secret: secret, response: token},
        muteHttpExceptions: true,
      }
    );
    const result = JSON.parse(response.getContentText());
    if (!result.success) {
      // Cloudflare returns an `error-codes` array on failure. Common values:
      //   invalid-input-secret      — TURNSTILE_SECRET wrong
      //   invalid-input-response    — token expired / replayed / from mismatched widget
      //   timeout-or-duplicate      — token already used (single-use) or expired
      //   bad-request               — malformed siteverify request
      // Also useful: result.hostname (where the token was issued).
      console.warn('Turnstile rejected. Full response:', JSON.stringify(result));
    }
    return !!result.success;
  } catch (err) {
    console.error('Turnstile verify error:', err);
    return false;
  }
}

// ─── SIGNED CAPABILITY TOKENS (cancel / approve / decline) ──────────
function getCancelSecret() {
  // Lazily provision a signing secret on first use — no manual setup needed.
  // Signs all stateless action tokens (cancel, approve, decline).
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty('CANCEL_SECRET');
  if (!secret) {
    secret = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('CANCEL_SECRET', secret);
  }
  return secret;
}

function cancelToken(eventId) {
  // HMAC-SHA256(eventId) → web-safe base64, unpadded. Stateless capability token.
  const sig = Utilities.computeHmacSha256Signature(eventId, getCancelSecret());
  return Utilities.base64EncodeWebSafe(sig).replace(/=+$/, '');
}

function cancelUrl(eventId) {
  return CONFIG.WEB_APP_URL +
    '?action=cancel&id=' + encodeURIComponent(eventId) +
    '&t=' + encodeURIComponent(cancelToken(eventId));
}

function actionToken(action, eventId) {
  // Action-scoped token so an approve link can't decline (and vice versa),
  // and neither matches the visitor's cancel token.
  const sig = Utilities.computeHmacSha256Signature(action + ':' + eventId, getCancelSecret());
  return Utilities.base64EncodeWebSafe(sig).replace(/=+$/, '');
}

function approveUrl(eventId) {
  return CONFIG.WEB_APP_URL +
    '?action=approve&id=' + encodeURIComponent(eventId) +
    '&t=' + encodeURIComponent(actionToken('approve', eventId));
}

function declineUrl(eventId) {
  return CONFIG.WEB_APP_URL +
    '?action=decline&id=' + encodeURIComponent(eventId) +
    '&t=' + encodeURIComponent(actionToken('decline', eventId));
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ─── CANCELLATION (visitor self-service magic link) ─────────────────
function handleCancel(params) {
  const eventId = params.id || '';
  const token = params.t || '';
  if (!eventId || !token) {
    return resultPage('Invalid link',
      'This cancellation link is incomplete. To cancel, email ' + CONFIG.NOTIFICATION_EMAIL + '.', false);
  }
  // Verify the signed token before touching the calendar.
  if (!constantTimeEquals(token, cancelToken(eventId))) {
    return resultPage('Invalid link',
      "This cancellation link isn't valid. To cancel, email " + CONFIG.NOTIFICATION_EMAIL + '.', false);
  }
  // Serialize so a double-submit removes once and the second press sees "Already cancelled".
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); }
  catch (e) { return resultPage('One moment', 'The scheduler is briefly busy — go back and press Cancel once more.', false); }
  try {
  // Look up the event; if it's gone or already cancelled, say so gracefully.
  let event;
  try {
    event = Calendar.Events.get(CONFIG.CALENDAR_ID, eventId);
  } catch (err) {
    return resultPage('Already cancelled',
      'This meeting is no longer on the calendar — it looks like it was already cancelled.', true);
  }
  if (!event || event.status === 'cancelled') {
    return resultPage('Already cancelled', 'This meeting has already been cancelled.', true);
  }
  const whenMt = (event.start && event.start.dateTime)
    ? Utilities.formatDate(new Date(event.start.dateTime), CONFIG.WORK_TZ, "EEEE, MMMM d 'at' h:mm a z")
    : 'your scheduled time';
  // Remove it; sendUpdates:'all' emails the attendee AND notifies the organizer.
  try {
    Calendar.Events.remove(CONFIG.CALENDAR_ID, eventId, {sendUpdates: 'all'});
  } catch (err) {
    console.error('cancel remove failed:', err);
    return resultPage('Something went wrong',
      'We could not cancel automatically. Please email ' + CONFIG.NOTIFICATION_EMAIL + ' and we will take care of it.', false);
  }
  try { sendCancellationNotice(event, whenMt); } catch (err) { console.error('cancel notice failed:', err); }
  return resultPage('Meeting cancelled',
    'Your office-hours meeting on ' + whenMt + ' has been cancelled, and the time is open again. ' +
    'Need a different time? Book at devinstein.me/schedule.', true);
  } finally {
    lock.releaseLock();
  }
}

function sendCancellationNotice(event, whenMt) {
  const attendee = (event.attendees && event.attendees[0]) ? event.attendees[0].email : '(unknown)';
  const who = (event.summary || '').replace(/^Office Hours:\s*/, '').replace(/\s*↔.*$/, '') || attendee;
  const subject = `Cancelled — ${who} on ${whenMt}`;
  const body = [
    `${who} <${attendee}> cancelled their office-hours meeting.`,
    '',
    `Was: ${whenMt}`,
    '',
    'The slot is open again. (Cancelled via the link in their confirmation email.)',
  ].join('\n');
  GmailApp.sendEmail(CONFIG.NOTIFICATION_EMAIL, subject, body);
}

// ─── APPROVE / DECLINE (Devin's magic links) ────────────────────────
// Email link scanners and inbox prefetchers issue GET requests to every URL in
// a message — which would auto-fire approve/decline if those GETs mutated state
// (and could fire BOTH at once). So GET only renders a read-only CONFIRM screen;
// the action happens on the POST that the confirm button submits. Scanners issue
// GETs but never submit forms, so nothing changes until a human clicks.
// The visitor's cancel link (action=cancel) uses the same screen and POSTs cancel_confirm.

function confirmActionPage(action, params) {
  const eventId = params.id || '';
  const token = params.t || '';
  const isCancel = action === 'cancel';
  if (!eventId || !token) return resultPage('Invalid link', 'This link is incomplete.', false);
  if (!constantTimeEquals(token, isCancel ? cancelToken(eventId) : actionToken(action, eventId))) {
    return resultPage('Invalid link', "This link isn't valid.", false);
  }
  let event;
  try {
    event = Calendar.Events.get(CONFIG.CALENDAR_ID, eventId);
  } catch (err) {
    event = null;
  }
  if (!event || event.status === 'cancelled') {
    return isCancel
      ? resultPage('Already cancelled', 'This meeting is no longer on the calendar — it looks like it was already cancelled.', true)
      : resultPage('Request not found',
        'This request is no longer on the calendar — it may have been handled already or it expired.', false);
  }
  const priv = (event.extendedProperties && event.extendedProperties.private) || {};
  const whenMt = (event.start && event.start.dateTime)
    ? Utilities.formatDate(new Date(event.start.dateTime), CONFIG.WORK_TZ, "EEEE, MMMM d 'at' h:mm a z")
    : 'the scheduled time';
  if (!isCancel && priv.bookingState === 'confirmed') {
    return action === 'approve'
      ? resultPage('Already confirmed', 'You already approved this meeting (' + whenMt + '). It is on your calendar.', true)
      : resultPage('Already confirmed', "You already approved this meeting, so it can't be declined here. To call it off, cancel it from your calendar (the visitor will be notified).", false);
  }
  const isApprove = action === 'approve';
  const name = priv.vName || 'the visitor';
  const first = String(name).split(/\s+/)[0];
  const purpose = priv.vPurpose || '';
  const campus = isCampus(priv.vLocation);
  const accent = isApprove ? '#1a6b5a' : '#b5704f';
  const verb = isCancel ? 'Cancel meeting' : isApprove ? 'Approve & send invite' : 'Decline request';
  const heading = isCancel ? 'Cancel this meeting?' : isApprove ? 'Approve this request?' : 'Decline this request?';
  const lead = isCancel
    ? 'This cancels your office-hours meeting with Devin Stein. You and Devin will both be notified, and the time opens up again.'
    : isApprove
    ? 'Confirm office hours with <strong>' + escapeHtml(name) + '</strong> and send ' + escapeHtml(first) +
      (campus
        ? ' the calendar invite, with your office address as the location. No Meet link is created.'
        : ' the calendar invite and a Google Meet link.')
    : 'Turn down this request from <strong>' + escapeHtml(name) + '</strong>. ' + escapeHtml(first) + ' will get a brief note that you could not fit it in, and the slot reopens.';
  const postAction = isCancel ? 'cancel_confirm' : isApprove ? 'approve_confirm' : 'decline_confirm';
  const detail =
    '<p style="margin:.2rem 0 .2rem;font-size:1.05rem;color:#1f1d1a"><strong>' + escapeHtml(whenMt) + '</strong></p>' +
    '<p style="margin:.2rem 0 .6rem"><span style="display:inline-block;background:' + (campus ? '#f0e6d8' : '#dff0eb') +
      ';color:' + (campus ? '#8a5a2b' : '#1a6b5a') + ';border-radius:999px;padding:.16rem .7rem;font-size:.82rem;font-weight:600">' +
      escapeHtml(locationLabel(priv.vLocation)) + '</span></p>' +
    (purpose
      ? '<p style="margin:.2rem 0 1.2rem;color:#6a665e;line-height:1.5;white-space:pre-wrap">&ldquo;' + escapeHtml(purpose) + '&rdquo;</p>'
      : '<div style="height:.6rem"></div>');
  const html = '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + heading + ' — devinstein.me</title>' +
    '<style>' +
    'body{margin:0;background:#f4f2ec;color:#2c2a26;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
    'display:flex;align-items:center;justify-content:center;min-height:100vh;padding:1.5rem;box-sizing:border-box}' +
    '.card{background:#fff;max-width:460px;width:100%;padding:2.2rem 2rem;border-radius:14px;' +
    'box-shadow:0 10px 40px rgba(0,0,0,.08);border-left:3px solid ' + accent + '}' +
    'h1{font-family:Georgia,"Times New Roman",serif;font-size:1.5rem;font-weight:500;margin:0 0 .8rem;color:#1f1d1a}' +
    'p{font-size:.97rem;line-height:1.6;margin:0 0 1rem;color:#4a4742}' +
    'button{background:' + accent + ';color:#fff;border:0;padding:.7rem 1.6rem;border-radius:8px;font-size:1rem;font-weight:600;cursor:pointer}' +
    '.foot{font-size:.8rem;color:#8a857c;margin-top:1.4rem;margin-bottom:0}' +
    '</style></head><body><div class="card">' +
    '<h1>' + heading + '</h1>' +
    '<p>' + lead + '</p>' +
    detail +
    '<form method="post" action="' + CONFIG.WEB_APP_URL + '" target="_top" style="margin:0">' +
    '<input type="hidden" name="action" value="' + postAction + '">' +
    '<input type="hidden" name="id" value="' + escapeAttr(eventId) + '">' +
    '<input type="hidden" name="t" value="' + escapeAttr(token) + '">' +
    '<button type="submit">' + verb + '</button>' +
    '</form>' +
    '<p class="foot">Opened this by mistake? Just close the tab — nothing changes until you press the button.</p>' +
    '</div></body></html>';
  return HtmlService.createHtmlOutput(html)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setTitle(heading + ' — devinstein.me');
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function handleApprove(params) {
  const eventId = params.id || '';
  const token = params.t || '';
  if (!eventId || !token) return resultPage('Invalid link', 'This approval link is incomplete.', false);
  if (!constantTimeEquals(token, actionToken('approve', eventId))) {
    return resultPage('Invalid link', "This approval link isn't valid.", false);
  }
  // Serialize the read-check-mutate so a double-submit can't approve twice.
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); }
  catch (e) { return resultPage('One moment', 'The scheduler is briefly busy — go back and press Approve once more.', false); }
  try {
    let event;
    try {
      event = Calendar.Events.get(CONFIG.CALENDAR_ID, eventId);
    } catch (err) {
      return resultPage('Request not found',
        'This request is no longer on the calendar — it may have been declined or it expired.', false);
    }
    if (!event || event.status === 'cancelled') {
      return resultPage('Request not found',
        'This request is no longer on the calendar — it may have been declined or it expired.', false);
    }
    const priv = (event.extendedProperties && event.extendedProperties.private) || {};
    const whenMt = (event.start && event.start.dateTime)
      ? Utilities.formatDate(new Date(event.start.dateTime), CONFIG.WORK_TZ, "EEEE, MMMM d 'at' h:mm a z")
      : 'the scheduled time';
    if (priv.bookingState === 'confirmed') {
      return resultPage('Already confirmed',
        'You already approved this meeting (' + whenMt + '). It is on your calendar.', true);
    }
    const name = priv.vName || 'Visitor';
    const email = priv.vEmail || '';
    const visitor_tz = priv.vTz || 'UTC';
    if (!email) {
      return resultPage('Missing details',
        "This request is missing the visitor's email, so it can't be auto-approved. Please handle it on your calendar manually.", false);
    }
    const startDate = new Date(event.start.dateTime);
    const endDate = new Date(event.end.dateTime);
    const locChoice = normalizeLocationChoice(priv.vLocation);
    const campus = isCampus(locChoice);
    // Promote the hold: add the attendee, set the real location, flip state,
    // retitle, and notify the attendee (sendUpdates:'all' → invite goes out now).
    let updated;
    try {
      const patch = {
        summary: CONFIG.MEETING_TITLE(name),
        attendees: [{email: email}],
        colorId: '10',  // Basil (green) — confirmed
        location: campus ? CONFIG.OFFICE_LOCATION : CONFIG.VIRTUAL_LOCATION,
        extendedProperties: {private: {bookingState: 'confirmed'}},
      };
      // Only a virtual booking gets a Meet link — an in-person visitor shouldn't
      // be handed a video link they aren't meant to use.
      if (!campus) {
        patch.conferenceData = {
          createRequest: {
            requestId: Utilities.getUuid(),
            conferenceSolutionKey: {type: 'hangoutsMeet'},
          },
        };
      }
      updated = Calendar.Events.patch(patch, CONFIG.CALENDAR_ID, eventId,
        {conferenceDataVersion: 1, sendUpdates: 'all'});
    } catch (err) {
      console.error('approve patch failed:', err);
      return resultPage('Something went wrong',
        'Could not confirm automatically. Open the event on your calendar to approve it manually.', false);
    }
    let meetUrl = campus ? '' : extractMeetUrl(updated);
    if (!campus && !meetUrl) {
      try { meetUrl = extractMeetUrl(Calendar.Events.get(CONFIG.CALENDAR_ID, eventId)); } catch (e) {}
    }
    try {
      sendVisitorConfirmation({name, email, startDate, endDate, visitor_tz, meetUrl, locChoice, eventId});
    } catch (err) {
      console.error('approve confirmation email failed:', err);
    }
    return resultPage('Meeting confirmed',
      name + ' is booked for ' + whenMt + ', and a confirmation is on its way to them — ' +
      (campus ? 'with your office address (' + CONFIG.OFFICE_LOCATION + ').' : 'with the Google Meet link.'), true);
  } finally {
    lock.releaseLock();
  }
}

function handleDecline(params) {
  const eventId = params.id || '';
  const token = params.t || '';
  if (!eventId || !token) return resultPage('Invalid link', 'This decline link is incomplete.', false);
  if (!constantTimeEquals(token, actionToken('decline', eventId))) {
    return resultPage('Invalid link', "This decline link isn't valid.", false);
  }
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); }
  catch (e) { return resultPage('One moment', 'The scheduler is briefly busy — go back and press Decline once more.', false); }
  try {
    let event;
    try {
      event = Calendar.Events.get(CONFIG.CALENDAR_ID, eventId);
    } catch (err) {
      return resultPage('Already handled', 'This request is no longer on the calendar.', true);
    }
    if (!event || event.status === 'cancelled') {
      return resultPage('Already handled', 'This request is no longer on the calendar.', true);
    }
    const priv = (event.extendedProperties && event.extendedProperties.private) || {};
    if (priv.bookingState === 'confirmed') {
      return resultPage('Already confirmed',
        'You already approved this meeting, so it was not declined. To call it off, cancel it from your calendar (the visitor will be notified).', false);
    }
    const name = priv.vName || 'the visitor';
    const email = priv.vEmail || '';
    const startDate = (event.start && event.start.dateTime) ? new Date(event.start.dateTime) : null;
    // No attendee on a pending hold, so sendUpdates:'none' — we send our own note.
    try {
      Calendar.Events.remove(CONFIG.CALENDAR_ID, eventId, {sendUpdates: 'none'});
    } catch (err) {
      console.error('decline remove failed:', err);
      return resultPage('Something went wrong',
        'Could not remove the request automatically. Please delete it from your calendar.', false);
    }
    if (email && startDate) {
      try { sendVisitorDecline({name, email, startDate, visitor_tz: priv.vTz || 'UTC'}); }
      catch (err) { console.error('decline email failed:', err); }
    }
    return resultPage('Request declined',
      'The request has been removed and the time is open again' +
      (email ? ', and ' + name + ' has been sent a brief note' : '') + '.', true);
  } finally {
    lock.releaseLock();
  }
}

// ─── RESULT PAGE (shared by cancel / approve / decline) ─────────────
function resultPage(heading, message, ok) {
  // Plain text in, escaped here: messages carry visitor-supplied names.
  heading = escapeHtml(heading);
  message = escapeHtml(message);
  const accent = ok ? '#1a6b5a' : '#b5704f';
  const html = '<!doctype html><html><head><meta charset="utf-8">' +
    '<title>' + heading + ' — devinstein.me</title>' +
    '<style>' +
    'body{margin:0;background:#f4f2ec;color:#2c2a26;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
    'display:flex;align-items:center;justify-content:center;min-height:100vh;padding:1.5rem;box-sizing:border-box}' +
    '.card{background:#fff;max-width:440px;width:100%;padding:2.2rem 2rem;border-radius:14px;' +
    'box-shadow:0 10px 40px rgba(0,0,0,.08);border-left:3px solid ' + accent + '}' +
    'h1{font-family:Georgia,"Times New Roman",serif;font-size:1.5rem;font-weight:500;margin:0 0 .8rem;color:#1f1d1a}' +
    'p{font-size:.97rem;line-height:1.6;margin:0 0 1rem;color:#4a4742}' +
    'a{color:' + accent + ';text-decoration:none;border-bottom:1px solid rgba(26,107,90,.35)}' +
    '.foot{font-size:.8rem;color:#8a857c;margin-top:1.4rem;margin-bottom:0}' +
    '</style></head><body><div class="card">' +
    '<h1>' + heading + '</h1>' +
    '<p>' + message + '</p>' +
    '<p class="foot"><a href="https://devinstein.me/schedule.html">&larr; Back to scheduling</a></p>' +
    '</div></body></html>';
  return HtmlService.createHtmlOutput(html)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setTitle(heading + ' — devinstein.me');
}

// ─── PENDING-HOLD CLEANUP (hourly time-driven trigger) ──────────────
function sweepStalePending() {
  // Deletes pending holds that have gone unanswered past PENDING_TTL_HOURS,
  // or whose slot time has already passed — freeing the slot. Notifies the
  // visitor that their requested time was released.
  const calId = CONFIG.CALENDAR_ID;
  const now = new Date();
  const ttlMs = CONFIG.PENDING_TTL_HOURS * 3600 * 1000;
  let pageToken;
  let swept = 0;
  do {
    const resp = Calendar.Events.list(calId, {
      privateExtendedProperty: 'bookingState=pending',
      showDeleted: false,
      maxResults: 100,
      pageToken: pageToken,
      timeMin: new Date(now.getTime() - 7 * 86400 * 1000).toISOString(),
      timeMax: new Date(now.getTime() + (CONFIG.HORIZON_DAYS + 1) * 86400 * 1000).toISOString(),
    });
    (resp.items || []).forEach(ev => {
      const created = ev.created ? new Date(ev.created) : null;
      const start = (ev.start && ev.start.dateTime) ? new Date(ev.start.dateTime) : null;
      const tooOld = created ? (now.getTime() - created.getTime() > ttlMs) : false;
      const slotPassed = start ? (start < now) : false;
      if (!tooOld && !slotPassed) return;
      try {
        Calendar.Events.remove(calId, ev.id, {sendUpdates: 'none'});
        swept++;
      } catch (err) {
        console.error('sweep remove failed for', ev.id, err);
        return;
      }
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      if (priv.vEmail && start) {
        try { sendVisitorExpired(priv, start); } catch (err) { console.error('sweep notify failed:', err); }
      }
    });
    pageToken = resp.nextPageToken;
  } while (pageToken);
  console.log('sweepStalePending: removed', swept, 'stale pending hold(s).');
}

function installPendingSweepTrigger() {
  // Run ONCE from the editor. Idempotent — clears any prior copies first.
  const existing = ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'sweepStalePending');
  existing.forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('sweepStalePending').timeBased().everyHours(1).create();
  console.log('Installed hourly sweepStalePending trigger. Removed', existing.length, 'duplicate(s).');
}

// ─── CONFIG CHECK (run from editor to debug deployment state) ───────
function checkConfig() {
  console.log('=== SCRIPT PROPERTIES ===');
  const props = PropertiesService.getScriptProperties().getProperties();
  console.log('Keys present:', Object.keys(props));
  const secret = props.TURNSTILE_SECRET || '';
  console.log('TURNSTILE_SECRET present:', !!secret);
  console.log('TURNSTILE_SECRET length:', secret.length);
  if (secret) {
    console.log('TURNSTILE_SECRET fingerprint:',
      secret.substring(0, 4) + '...' + secret.substring(secret.length - 4));
  }

  console.log('=== CONFIG CONSTANTS ===');
  console.log('CALENDAR_ID:', CONFIG.CALENDAR_ID);
  console.log('NOTIFICATION_EMAIL:', CONFIG.NOTIFICATION_EMAIL);
  console.log('MIN_LEAD_HOURS:', CONFIG.MIN_LEAD_HOURS);
  console.log('PENDING_TTL_HOURS:', CONFIG.PENDING_TTL_HOURS);
  console.log('Effective user:', Session.getEffectiveUser().getEmail());

  console.log('=== TRIGGERS ===');
  const sweepTriggers = ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'sweepStalePending');
  console.log('sweepStalePending triggers installed:', sweepTriggers.length,
    '(expected 1 — run installPendingSweepTrigger() if 0)');

  console.log('=== TURNSTILE TEST (deliberately-invalid token) ===');
  console.log('Expecting: "Turnstile rejected. Full response: {...error-codes...}"');
  const result = verifyTurnstile('test_invalid_token_to_force_a_clear_cloudflare_response');
  console.log('verifyTurnstile returned:', result, '(expected: false)');
}

// ─── SMOKE TEST (run from editor to sanity-check setup) ─────────────
function smokeTest() {
  // Test 2 days out so MIN_LEAD_HOURS doesn't filter every slot,
  // and so we hit a likely workday (skip today even if it's a weekend).
  let test = new Date();
  test.setDate(test.getDate() + 2);
  let ymd = Utilities.formatDate(test, CONFIG.WORK_TZ, 'yyyy-MM-dd');
  while (!isWorkday(ymd)) {
    test.setDate(test.getDate() + 1);
    ymd = Utilities.formatDate(test, CONFIG.WORK_TZ, 'yyyy-MM-dd');
  }
  console.log('Test date (MT):', ymd);
  console.log('Is workday:', isWorkday(ymd));

  // Reachability probe: confirm every BUSY_CALENDAR_IDS entry actually resolves.
  // A calendar that returns an error here is silently NOT blocking availability —
  // usually a mistyped ID or one this account can't read.
  console.log('=== BUSY CALENDARS ===');
  const probe = Calendar.Freebusy.query({
    timeMin: new Date().toISOString(),
    timeMax: new Date(Date.now() + 86400 * 1000).toISOString(),
    items: CONFIG.BUSY_CALENDAR_IDS.map(id => ({id: id})),
  });
  CONFIG.BUSY_CALENDAR_IDS.forEach(id => {
    const entry = (probe.calendars || {})[id] || {};
    if (entry.errors && entry.errors.length) {
      console.log('  ✗ UNREACHABLE:', id, '→', JSON.stringify(entry.errors));
    } else {
      console.log('  ✓ ok:', id, '(' + ((entry.busy || []).length) + ' busy block(s) next 24h)');
    }
  });
  const slots = generateCanonicalSlots(ymd);
  console.log('Generated', slots.length, 'canonical slots:');
  slots.forEach(s => console.log('  ',
    Utilities.formatDate(s.start, CONFIG.WORK_TZ, 'HH:mm'), '–',
    Utilities.formatDate(s.end, CONFIG.WORK_TZ, 'HH:mm'), 'MT'
  ));
  const free = slots.filter(s => isSlotBookable(s));
  console.log(free.length, 'slots are currently free on', ymd + '.');
}
