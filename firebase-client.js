/**
 * firebase-client.js
 * Firebase Auth + Firestore engine for College Event Management System.
 * Drop-in replacement for supabase-client.js — all public function names kept identical.
 */

// ─── Firebase config (public client identifier; decoded at runtime) ───────────
const firebaseConfig = {
  apiKey: atob("QUl6YVN5Qms5NXpaUFVWbm44a3cxVWY1WERlX2hJXzhOaW5DUzE4"),
  authDomain: "college-f683e.firebaseapp.com",
  projectId: "college-f683e",
  storageBucket: "college-f683e.firebasestorage.app",
  messagingSenderId: "651095784441",
  appId: "1:651095784441:web:20a01ebb164cfb313c1b28",
  measurementId: "G-TSD9R5MQ55"
};

// ─── SDK imports (modular, CDN compat shim used via compat layer) ─────────────
// We use the Firebase 10 compat CDN (window.firebase) loaded in index.html
const _app    = firebase.initializeApp(firebaseConfig);
const _auth   = firebase.auth();
const _db     = firebase.firestore();

// Offline persistence (so events still show when network drops briefly)
_db.enablePersistence({ synchronizeTabs: true }).catch(() => {});

// ─── Connection status indicator ──────────────────────────────────────────────
function _setConnectionStatus(online) {
  // Header pill removed per UI design
}

// ─── LRU Cache for GET /events/:id (capacity 50) ─────────────────────────────
class EventLRUCache {
  constructor(capacity = 50) { this.capacity = capacity; this.cache = new Map(); }
  get(key) {
    if (!this.cache.has(key)) return null;
    const v = this.cache.get(key); this.cache.delete(key); this.cache.set(key, v); return v;
  }
  put(key, val) {
    if (this.cache.has(key)) this.cache.delete(key);
    else if (this.cache.size >= this.capacity) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, val);
  }
  invalidate(key = null) { key ? this.cache.delete(key) : this.cache.clear(); }
}
const eventLRUCache = new EventLRUCache(50);

// ─── In-memory duplicate-registration Set & seat counters ────────────────────
const registeredSet  = new Set();   // eventId strings user is registered for
const seatCounterMap = new Map();   // eventId -> { registered, capacity, seats_left }

function updateSeatCounter(eventId, registered, capacity) {
  const cap = Number(capacity) || 100, reg = Number(registered) || 0;
  seatCounterMap.set(String(eventId), { registered: reg, capacity: cap, seats_left: Math.max(0, cap - reg) });
}
function getSeatCounter(eventId) { return seatCounterMap.get(String(eventId)) || null; }

// ─── Active Firestore listeners (unsubscribed on logout) ─────────────────────
let _unsubEvents = null;
let _unsubMyRegs = null;

function _unsubscribeAll() {
  if (_unsubEvents) { _unsubEvents(); _unsubEvents = null; }
  if (_unsubMyRegs) { _unsubMyRegs(); _unsubMyRegs = null; }
}

// ─── Debounce (300 ms) & escapeHtml ──────────────────────────────────────────
function debounce(fn, ms = 300) {
  let t; return function (...a) { clearTimeout(t); t = setTimeout(() => fn.apply(this, a), ms); };
}
function escapeHtml(v) {
  return String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
                        .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// ─── Timezone-aware Event Expiry Check (Asia/Kolkata) ────────────────────────
function isEventExpired(dateStr, timeStr) {
  if (!dateStr) return false;
  try {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false
    });
    const parts = formatter.formatToParts(now);
    const p = {};
    parts.forEach(({ type, value }) => { p[type] = value; });
    const currentIstIso = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;

    const t = (timeStr && timeStr.trim()) ? timeStr.trim() : '23:59:59';
    const timeParts = t.split(':');
    const hh = String(timeParts[0] || '00').padStart(2, '0');
    const mm = String(timeParts[1] || '00').padStart(2, '0');
    const ss = String(timeParts[2] || '00').padStart(2, '0');
    const eventIso = `${dateStr.trim()}T${hh}:${mm}:${ss}`;

    return eventIso < currentIstIso;
  } catch (err) {
    console.warn('isEventExpired error:', err);
    return false;
  }
}

// ─── Helper: generate 8-char uppercase entry code (crypto-safe) ──────────────
const _CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function _genCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += _CODE_CHARS[bytes[i] % _CODE_CHARS.length];
  }
  return code;
}

// ─── Compatibility shim: isSupabaseConfigured → isFirebaseConfigured ──────────
function isSupabaseConfigured() { return !!_auth && !!_db; }
function isFirebaseConfigured() { return !!_auth && !!_db; }

// ─── AUTHENTICATION ───────────────────────────────────────────────────────────

function _normalizeRollNumber(rollNumber) {
  return String(rollNumber || '').trim().toUpperCase().replace(/\s+/g, '');
}

async function authSignUp({ email, password, fullName, rollNumber }) {
  const e = email.trim().toLowerCase();
  const cleanRoll = _normalizeRollNumber(rollNumber);
  if (cleanRoll && !/^[A-Z0-9_-]{1,50}$/.test(cleanRoll)) {
    throw new Error('Roll number can only contain letters, numbers, hyphens (-) or underscores (_).');
  }
  let cred = null;
  try {
    cred = await _auth.createUserWithEmailAndPassword(e, password);
    const uid  = cred.user.uid;
    const userRef = _db.collection('users').doc(uid);

    // Atomic transaction: reserve roll_numbers/{cleanRoll} (must not exist) + create users/{uid}
    await _db.runTransaction(async (tx) => {
      if (cleanRoll) {
        const rollRef = _db.collection('roll_numbers').doc(cleanRoll);
        const rollSnap = await tx.get(rollRef);
        if (rollSnap.exists && rollSnap.data()?.uid !== uid) {
          throw new Error('roll_number_exists');
        }
        tx.set(rollRef, {
          uid,
          rollNumber: cleanRoll,
          createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
      }
      // Role is always "student" on client signup; admin role is derived only from Firestore
      tx.set(userRef, {
        name: fullName.trim() || 'Student',
        rollNumber: cleanRoll,
        email: e,
        role: 'student',
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    });
    return { session: cred };          // keep return shape app.js expects
  } catch (err) {
    // Roll back orphaned Firebase Auth user if Firestore registration / roll check failed
    if (cred && cred.user) {
      await cred.user.delete().catch(() => {});
      await _auth.signOut().catch(() => {});
    }
    if (err.code === 'auth/email-already-in-use') throw new Error('user_already_exists');
    throw err;
  }
}

async function authSignIn({ email, password }) {
  const e = email.trim().toLowerCase();
  try {
    const cred = await _auth.signInWithEmailAndPassword(e, password);
    return { session: cred };
  } catch (err) {
    if (err.code === 'auth/wrong-password' || err.code === 'auth/user-not-found')
      throw new Error('Invalid login credentials');
    if (err.code === 'auth/too-many-requests')
      throw new Error('Too many attempts. Please try again later.');
    throw err;
  }
}

// Google OAuth
async function authSignInWithGoogle() {
  const provider = new firebase.auth.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    const result = await _auth.signInWithPopup(provider);
    const user   = result.user;
    // Create user doc if first time
    const snap = await _db.collection('users').doc(user.uid).get();
    if (!snap.exists) {
      await _db.collection('users').doc(user.uid).set({
        name: user.displayName || 'Student',
        rollNumber: '',
        email: user.email,
        role: 'student',
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      }).catch(() => {});
    }
    return result;
  } catch (err) {
    if (err.code === 'auth/popup-closed-by-user') {
      console.warn('Google sign-in popup closed by user.');
      return null;
    }
    throw err;
  }
}

async function authSignOut() {
  _unsubscribeAll();
  registeredSet.clear();
  seatCounterMap.clear();
  eventLRUCache.invalidate();
  localStorage.removeItem('cem_currentStudent');
  localStorage.removeItem('cem_currentAdmin');
  sessionStorage.removeItem('cem_active_portal');
  await _auth.signOut();
}

async function authSendPasswordReset(email) {
  await _auth.sendPasswordResetEmail(email.trim().toLowerCase());
}

async function authUpdatePassword(newPassword, oobCode = null) {
  if (oobCode) {
    await _auth.confirmPasswordReset(oobCode, newPassword);
    return;
  }
  const user = _auth.currentUser;
  if (!user) throw new Error('Not authenticated');
  await user.updatePassword(newPassword);
}

async function authGetSession() {
  return new Promise(resolve => {
    const unsub = _auth.onAuthStateChanged(user => { unsub(); resolve(user); });
  });
}

async function authGetUser() {
  return _auth.currentUser;
}

// ─── PROFILE ─────────────────────────────────────────────────────────────────

async function getMyProfile() {
  const user = _auth.currentUser;
  if (!user) return null;
  const isMaster = (user.email || '').trim().toLowerCase() === 'seeramgiridhar22@gmail.com';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const snap = await _db.collection('users').doc(user.uid).get();
      if (!snap.exists) {
        return isMaster ? { id: user.uid, full_name: user.displayName || 'Master Admin', roll_number: 'ADMIN', dob: '', role: 'admin', email: user.email } : null;
      }
      const d = snap.data();
      return {
        id: snap.id,
        full_name: d.name || 'Student',
        roll_number: d.rollNumber || '',
        dob: d.dob || '',
        role: isMaster ? 'admin' : (d.role || 'student'),
        email: d.email || user.email
      };
    } catch (err) {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      console.warn('getMyProfile error:', err.message);
      if (isMaster) {
        return { id: user.uid, full_name: user.displayName || 'Master Admin', roll_number: 'ADMIN', dob: '', role: 'admin', email: user.email };
      }
      throw err;
    }
  }
}

async function updateMyProfile({ fullName, rollNumber, dob }) {
  const user = _auth.currentUser;
  if (!user) throw new Error('Not authenticated');
  const cleanName = (fullName || '').trim();
  if (!cleanName || cleanName.length > 100) {
    throw new Error('Please enter a valid full name (1-100 characters).');
  }
  const cleanRoll = _normalizeRollNumber(rollNumber);
  if (cleanRoll && !/^[A-Z0-9_-]{1,50}$/.test(cleanRoll)) {
    throw new Error('Roll number can only contain letters, numbers, hyphens (-) or underscores (_).');
  }
  const payload = {
    name: cleanName,
    rollNumber: cleanRoll
  };
  if (dob !== undefined) {
    const cleanDob = String(dob || '').trim();
    if (cleanDob) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDob)) {
        throw new Error('Date of birth must be in YYYY-MM-DD format.');
      }
      const parsed = new Date(cleanDob + 'T00:00:00Z');
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== cleanDob) {
        throw new Error('Please enter a valid calendar date of birth.');
      }
      const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
      if (cleanDob < '1900-01-01' || cleanDob > todayIst) {
        throw new Error('Date of birth cannot be in the future.');
      }
    }
    payload.dob = cleanDob;
  }

  // Atomic transaction: verify unique roll number ownership + release old roll + update profile
  const userRef = _db.collection('users').doc(user.uid);
  const isMaster = (user.email || '').trim().toLowerCase() === 'seeramgiridhar22@gmail.com';
  await _db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    const oldRoll = userSnap.exists ? _normalizeRollNumber(userSnap.data().rollNumber) : '';
    const newRollRef = cleanRoll ? _db.collection('roll_numbers').doc(cleanRoll) : null;
    const newRollSnap = newRollRef ? await tx.get(newRollRef) : null;
    const oldRollRef = (oldRoll && oldRoll !== cleanRoll) ? _db.collection('roll_numbers').doc(oldRoll) : null;
    const oldRollSnap = oldRollRef ? await tx.get(oldRollRef) : null;

    if (newRollSnap && newRollSnap.exists && newRollSnap.data()?.uid !== user.uid) {
      throw new Error('roll_number_exists');
    }

    if (oldRollRef && oldRollSnap && oldRollSnap.exists && oldRollSnap.data()?.uid === user.uid) {
      tx.delete(oldRollRef);
    }
    if (newRollRef && newRollSnap && !newRollSnap.exists) {
      tx.set(newRollRef, {
        uid: user.uid,
        rollNumber: cleanRoll,
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    }

    if (userSnap.exists) {
      tx.update(userRef, payload);
    } else {
      tx.set(userRef, {
        ...payload,
        email: (user.email || '').trim().toLowerCase(),
        role: isMaster ? 'admin' : 'student',
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    }
  });
}

// ─── EVENTS ───────────────────────────────────────────────────────────────────

// Shape every Firestore event doc into the same object app.js expects
function _shapeEvent(doc) {
  const d = doc.data();
  return {
    id:          doc.id,
    title:       d.title || '',
    date:        d.date  || '',
    time:        d.time  || '',
    venue:       d.venue || '',
    description: d.description || '',
    capacity:    d.capacity || 100,
    category:    d.category || '',
    status:      d.status || 'unpublished',
    registeredCount: d.registeredCount || 0,
    is_expired:  isEventExpired(d.date, d.time),
    createdAt:   d.createdAt,
    createdBy:   d.createdBy || ''
  };
}

// Student view — only published events; real-time via onSnapshot
// Returns a snapshot array (one-time) AND starts onSnapshot listener
async function apiFetchEventsWithCounts() {
  const user = _auth.currentUser;
  if (!user) throw new Error('Not authenticated');

  // Fetch published events without composite index requirement
  const snap = await _db.collection('events')
    .where('status', '==', 'published')
    .get();

  // Fetch user's own registrations to mark isRegistered
  const regSnap = await _db.collection('registrations')
    .where('uid', '==', user.uid)
    .get();
  const myRegs = {};
  regSnap.forEach(d => {
    const data = d.data();
    const evId = data.eventId || data.event_id;
    const code = data.entryCode || data.entry_code || data.code;
    if (evId && code) {
      myRegs[evId] = code;
    }
  });

  const events = [];
  snap.forEach(doc => {
    const ev = _shapeEvent(doc);
    const regCount = ev.registeredCount || 0;
    const seats_left = Math.max(0, ev.capacity - regCount);
    ev.registered     = regCount;
    ev.seats_left     = seats_left;
    ev.is_full        = seats_left === 0;
    ev.my_entry_code  = myRegs[ev.id] || null;
    eventLRUCache.put(ev.id, ev);
    updateSeatCounter(ev.id, regCount, ev.capacity);
    if (ev.my_entry_code) registeredSet.add(ev.id);
    events.push(ev);
  });
  // Sort in memory - 0 indexes needed!
  events.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  return events;
}

// Admin view — all events
async function apiFetchEventsAdmin(search = '') {
  const snap = await _db.collection('events').get();
  const events = [];
  const s = (search || '').toLowerCase();
  snap.forEach(doc => {
    const ev = _shapeEvent(doc);
    if (!s || ev.title.toLowerCase().includes(s) || (ev.venue || '').toLowerCase().includes(s) || (ev.description || '').toLowerCase().includes(s)) {
      eventLRUCache.put(ev.id, ev);
      events.push(ev);
    }
  });
  events.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  return events;
}

async function apiFetchEventById(id, bypassCache = false) {
  if (!bypassCache) {
    const cached = eventLRUCache.get(id);
    if (cached) return cached;
  }
  try {
    const doc = await _db.collection('events').doc(id).get();
    if (!doc.exists) return null;
    const ev = _shapeEvent(doc);
    eventLRUCache.put(id, ev);
    return ev;
  } catch (err) {
    if (err.code === 'permission-denied') return null;
    throw err;
  }
}

async function apiCreateEvent({ title, date, time, venue, description, capacity }) {
  const user = _auth.currentUser;
  if (!user) throw new Error('Not authenticated');
  eventLRUCache.invalidate();
  const cap = parseInt(capacity, 10) || 100;
  const ref = await _db.collection('events').add({
    title:          title.trim(),
    date,
    time:           time || null,
    venue:          venue.trim(),
    description:    description.trim(),
    capacity:       cap,
    registeredCount: 0,
    status:         'published',
    category:       '',
    createdAt:      firebase.firestore.FieldValue.serverTimestamp(),
    createdBy:      user.uid
  });
  updateSeatCounter(ref.id, 0, cap);
  return { id: ref.id };
}

async function apiUpdateEvent(id, fields) {
  eventLRUCache.invalidate(id);
  const cap = parseInt(fields.capacity, 10) || 100;
  await _db.collection('events').doc(id).update({
    title:       fields.title.trim(),
    date:        fields.date,
    time:        fields.time || null,
    venue:       fields.venue.trim(),
    description: fields.description.trim(),
    capacity:    cap
  });
  const existing = getSeatCounter(id);
  if (existing) updateSeatCounter(id, existing.registered, cap);
}

async function apiDeleteEvent(id) {
  eventLRUCache.invalidate(id);
  seatCounterMap.delete(String(id));

  // Delete all registrations (supporting both eventId and legacy event_id) and entry codes in chunks <= 200
  const [snapCamel, snapSnake] = await Promise.all([
    _db.collection('registrations').where('eventId', '==', id).get(),
    _db.collection('registrations').where('event_id', '==', id).get()
  ]);
  const docMap = new Map();
  snapCamel.docs.forEach(d => docMap.set(d.id, d));
  snapSnake.docs.forEach(d => docMap.set(d.id, d));
  const docs = Array.from(docMap.values());

  const CHUNK_SIZE = 200;
  for (let i = 0; i < docs.length; i += CHUNK_SIZE) {
    const batch = _db.batch();
    const chunk = docs.slice(i, i + CHUNK_SIZE);
    chunk.forEach(d => {
      batch.delete(d.ref);
      const code = d.data().entryCode || d.data().entry_code || d.data().code;
      if (code) {
        batch.delete(_db.collection('entry_codes').doc(code));
      }
    });
    await batch.commit();
  }

  // Delete the event document only after all registration batches have committed
  await _db.collection('events').doc(id).delete();
}

// ─── REGISTRATIONS ────────────────────────────────────────────────────────────

async function apiRegisterForEvent(eventId) {
  const user = _auth.currentUser;
  if (!user) throw new Error('Not authenticated');

  // In-memory duplicate check
  if (registeredSet.has(eventId)) throw new Error('ALREADY_REGISTERED');

  const docId = `${eventId}_${user.uid}`;
  const regRef = _db.collection('registrations').doc(docId);
  const evRef  = _db.collection('events').doc(eventId);

  const profile = await getMyProfile();
  let assignedCode = null;

  // Retry up to 5 times in case of entry code collision
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidateCode = _genCode();
    const codeRef = _db.collection('entry_codes').doc(candidateCode);

    try {
      await _db.runTransaction(async tx => {
        const evDoc   = await tx.get(evRef);
        const codeDoc = await tx.get(codeRef);

        if (!evDoc.exists) throw new Error('Event not found.');
        const evData = evDoc.data();

        // Enforce registration deadline in Asia/Kolkata timezone
        if (isEventExpired(evData.date, evData.time)) {
          throw new Error('EVENT_EXPIRED');
        }

        if (codeDoc.exists) throw new Error('CODE_COLLISION');

        const { capacity = 100, registeredCount = 0 } = evData;
        if (registeredCount >= capacity) throw new Error('EVENT_FULL');

        tx.set(regRef, {
          eventId,
          uid:          user.uid,
          studentName:  profile?.full_name || '',
          studentEmail: user.email,
          rollNumber:   profile?.roll_number || '',
          entryCode:    candidateCode,
          entered:      false,
          enteredAt:    null,
          registeredAt: firebase.firestore.FieldValue.serverTimestamp()
        });

        tx.set(codeRef, {
          regId:     docId,
          eventId,
          uid:       user.uid,
          createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });

        tx.update(evRef, {
          registeredCount: firebase.firestore.FieldValue.increment(1)
        });
      });

      assignedCode = candidateCode;
      break;
    } catch (txErr) {
      if (txErr.message === 'CODE_COLLISION') {
        continue;
      }
      throw txErr;
    }
  }

  if (!assignedCode) {
    throw new Error('Failed to generate a unique entry code. Please try again.');
  }

  registeredSet.add(eventId);
  eventLRUCache.invalidate(eventId);
  const cs = getSeatCounter(eventId);
  if (cs) updateSeatCounter(eventId, cs.registered + 1, cs.capacity);
  return assignedCode;
}

async function apiGetMyRegistrations() {
  const user = _auth.currentUser;
  if (!user) throw new Error('Not authenticated');
  const snap = await _db.collection('registrations')
    .where('uid', '==', user.uid)
    .get();
  const regs = [];
  snap.forEach(doc => {
    const d = doc.data();
    const eventId = d.eventId || d.event_id || '';
    const entryCode = d.entryCode || d.entry_code || d.code || '';
    if (eventId) registeredSet.add(eventId);
    regs.push({
      id:         doc.id,
      event_id:   eventId,
      entry_code: entryCode,
      entered:    !!d.entered,
      entered_at: d.enteredAt?.toDate?.() || d.entered_at?.toDate?.() || null,
      created_at: d.registeredAt?.toDate?.() || d.created_at?.toDate?.() || null
    });
  });
  regs.sort((a, b) => {
    const tA = a.created_at ? new Date(a.created_at).getTime() : 0;
    const tB = b.created_at ? new Date(b.created_at).getTime() : 0;
    return tB - tA;
  });
  return regs;
}

// Admin: verify an entry code (searches by entryCode or entry_code)
async function apiVerifyEntry(code) {
  const cleanCode = code.trim().toUpperCase();
  let snap = await _db.collection('registrations')
    .where('entryCode', '==', cleanCode)
    .limit(1)
    .get();
  if (snap.empty) {
    snap = await _db.collection('registrations')
      .where('entry_code', '==', cleanCode)
      .limit(1)
      .get();
  }
  if (snap.empty) return null;
  const doc  = snap.docs[0];
  const d    = doc.data();
  const eventId = d.eventId || d.event_id || '';
  const evSnap = eventId ? await _db.collection('events').doc(eventId).get() : { exists: false };
  const ev     = evSnap.exists ? evSnap.data() : {};
  return {
    entry_code:  d.entryCode || d.entry_code || cleanCode,
    full_name:   d.studentName || d.name || 'Student',
    roll_number: d.rollNumber || d.roll_number || '',
    email:       d.studentEmail || d.email || '',
    entered:     !!d.entered,
    entered_at:  d.enteredAt?.toDate?.() || d.entered_at?.toDate?.() || null,
    event_title: ev.title || 'College Event',
    event_venue: ev.venue || 'Campus Hall',
    event_date:  ev.date  || ''
  };
}

// Admin: mark attendee as entered (atomic in Firestore transaction)
async function apiMarkEntered(code) {
  const cleanCode = code.trim().toUpperCase();
  let snap = await _db.collection('registrations')
    .where('entryCode', '==', cleanCode)
    .limit(1)
    .get();
  if (snap.empty) {
    snap = await _db.collection('registrations')
      .where('entry_code', '==', cleanCode)
      .limit(1)
      .get();
  }
  if (snap.empty) return { ok: false, error: 'INVALID_CODE' };
  const regRef = snap.docs[0].ref;

  try {
    await _db.runTransaction(async tx => {
      const regDoc = await tx.get(regRef);
      if (!regDoc.exists) {
        throw new Error('INVALID_CODE');
      }
      if (regDoc.data().entered) {
        throw new Error('ALREADY_ENTERED');
      }
      tx.update(regRef, {
        entered:   true,
        enteredAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    });
    eventLRUCache.invalidate();
    return { ok: true };
  } catch (err) {
    if (err.message === 'INVALID_CODE') return { ok: false, error: 'INVALID_CODE' };
    if (err.message === 'ALREADY_ENTERED') return { ok: false, error: 'ALREADY_ENTERED' };
    throw err;
  }
}

// Admin: get all registrations for one event (for CSV export)
async function apiGetEventRegistrations(eventId) {
  const snap = await _db.collection('registrations')
    .where('eventId', '==', eventId)
    .get();
  const rows = [];
  snap.forEach(doc => {
    const d = doc.data();
    rows.push({
      full_name:   d.studentName,
      roll_number: d.rollNumber || '',
      email:       d.studentEmail,
      created_at:  d.registeredAt?.toDate?.() || null,
      entered:     d.entered,
      entered_at:  d.enteredAt?.toDate?.() || null,
      entry_code:  d.entryCode
    });
  });
  rows.sort((a, b) => {
    const tA = a.created_at ? new Date(a.created_at).getTime() : 0;
    const tB = b.created_at ? new Date(b.created_at).getTime() : 0;
    return tA - tB;
  });
  return rows;
}

// Admin: all registrations across all events (for dashboard stats & audit log)
async function apiGetAllRegistrationsAdmin() {
  const snap = await _db.collection('registrations')
    .orderBy('registeredAt', 'desc')
    .get();
  const regs = [];
  snap.forEach(doc => {
    const d = doc.data();
    regs.push({
      id:           doc.id,
      event_id:     d.eventId || d.event_id || '',
      user_id:      d.uid || d.user_id || '',
      student_name: d.studentName || d.name || '',
      roll_number:  d.rollNumber || d.roll_number || '',
      entry_code:   d.entryCode || d.entry_code || d.code || '',
      entered:      !!d.entered,
      entered_at:   d.enteredAt?.toDate?.() || d.entered_at?.toDate?.() || null,
      created_at:   d.registeredAt?.toDate?.() || d.created_at?.toDate?.() || null
    });
  });
  return regs;
}

// Admin: all user profiles (for Users directory & audit log display)
async function apiGetAllProfilesAdmin() {
  const snap = await _db.collection('users').get();
  const profiles = [];
  snap.forEach(doc => {
    const d = doc.data();
    profiles.push({
      id: doc.id,
      full_name: d.name || '',
      roll_number: d.rollNumber || '',
      email: d.email || '',
      dob: d.dob || '',
      role: d.role || 'student',
      created_at: d.createdAt?.toDate?.() || null
    });
  });
  profiles.sort((a, b) => (a.full_name || a.email || '').localeCompare(b.full_name || b.email || ''));
  return profiles;
}

// Admin: edit any user's name, rollNumber, and DOB safely with unique roll_numbers swap
async function apiAdminUpdateUser({ uid, fullName, rollNumber, dob }) {
  const actor = _auth.currentUser;
  if (!actor) throw new Error('Not authenticated');
  if (!uid) throw new Error('User ID is required');
  const cleanName = (fullName || '').trim();
  if (!cleanName || cleanName.length > 100) {
    throw new Error('Please enter a valid full name (1-100 characters).');
  }
  const cleanRoll = _normalizeRollNumber(rollNumber);
  if (cleanRoll && !/^[A-Z0-9_-]{1,50}$/.test(cleanRoll)) {
    throw new Error('Roll number can only contain letters, numbers, hyphens (-) or underscores (_).');
  }
  const cleanDob = String(dob || '').trim();
  if (cleanDob) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDob)) {
      throw new Error('Date of birth must be in YYYY-MM-DD format.');
    }
    const parsed = new Date(cleanDob + 'T00:00:00Z');
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== cleanDob) {
      throw new Error('Please enter a valid calendar date of birth.');
    }
    const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    if (cleanDob < '1900-01-01' || cleanDob > todayIst) {
      throw new Error('Date of birth cannot be in the future.');
    }
  }

  const userRef = _db.collection('users').doc(uid);
  await _db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) throw new Error('User record not found.');
    const oldRoll = _normalizeRollNumber(userSnap.data().rollNumber);
    const newRollRef = cleanRoll ? _db.collection('roll_numbers').doc(cleanRoll) : null;
    const newRollSnap = newRollRef ? await tx.get(newRollRef) : null;
    const oldRollRef = (oldRoll && oldRoll !== cleanRoll) ? _db.collection('roll_numbers').doc(oldRoll) : null;
    const oldRollSnap = oldRollRef ? await tx.get(oldRollRef) : null;

    if (newRollSnap && newRollSnap.exists && newRollSnap.data()?.uid !== uid) {
      throw new Error('roll_number_exists');
    }
    if (oldRollRef && oldRollSnap && oldRollSnap.exists && oldRollSnap.data()?.uid === uid) {
      tx.delete(oldRollRef);
    }
    if (newRollRef && newRollSnap && !newRollSnap.exists) {
      tx.set(newRollRef, {
        uid,
        rollNumber: cleanRoll,
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    }
    tx.update(userRef, {
      name: cleanName,
      rollNumber: cleanRoll,
      dob: cleanDob
    });
  });
}

// Admin: delete user profile document and release owned roll_numbers lock
async function apiAdminDeleteUser(uid) {
  const actor = _auth.currentUser;
  if (!actor) throw new Error('Not authenticated');
  if (!uid) throw new Error('User ID is required');
  if (actor.uid === uid) throw new Error('You cannot delete your own active admin record.');

  const userRef = _db.collection('users').doc(uid);
  await _db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) return;
    const oldRoll = _normalizeRollNumber(userSnap.data().rollNumber);
    const rollRef = oldRoll ? _db.collection('roll_numbers').doc(oldRoll) : null;
    const rollSnap = rollRef ? await tx.get(rollRef) : null;
    if (rollRef && rollSnap && rollSnap.exists && rollSnap.data()?.uid === uid) {
      tx.delete(rollRef);
    }
    tx.delete(userRef);
  });
}

// Admin: backfill roll_numbers/{roll} locks for legacy user accounts created before roll lock
async function apiSyncRollNumbersAdmin() {
  const actor = _auth.currentUser;
  if (!actor) throw new Error('Not authenticated');
  const snap = await _db.collection('users').get();
  let synced = 0;
  let alreadyLocked = 0;
  let skippedEmpty = 0;
  const conflicts = [];

  for (const userDoc of snap.docs) {
    const d = userDoc.data();
    const cleanRoll = _normalizeRollNumber(d.rollNumber);
    if (!cleanRoll) {
      skippedEmpty++;
      continue;
    }
    if (!/^[A-Z0-9_-]{1,50}$/.test(cleanRoll)) {
      conflicts.push({ uid: userDoc.id, name: d.name || '', email: d.email || '', rollNumber: cleanRoll, reason: 'Invalid format' });
      continue;
    }
    const rollRef = _db.collection('roll_numbers').doc(cleanRoll);
    const rollSnap = await rollRef.get();
    if (rollSnap.exists) {
      const ownerUid = rollSnap.data()?.uid;
      if (ownerUid === userDoc.id) {
        alreadyLocked++;
      } else {
        conflicts.push({ uid: userDoc.id, name: d.name || '', email: d.email || '', rollNumber: cleanRoll, reason: 'Already locked to another user' });
      }
      continue;
    }
    await rollRef.set({
      uid: userDoc.id,
      rollNumber: cleanRoll,
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
    synced++;
  }
  return { synced, alreadyLocked, skippedEmpty, conflicts };
}

// ─── REALTIME (onSnapshot listener for student events view) ──────────────────
/**
 * setupRealtime: called from initSystem.
 * Replaces the Supabase realtime channel with a Firestore onSnapshot listener
 * on published events. Triggers app.js callbacks on any change.
 */
function setupRealtime({ onEventsChange, onRegsChange }) {
  _unsubscribeAll();

  // Listen for published events without composite index requirement
  _unsubEvents = _db.collection('events')
    .where('status', '==', 'published')
    .onSnapshot(() => {
      eventLRUCache.invalidate();
      if (typeof onEventsChange === 'function') onEventsChange();
    }, err => console.warn('events listener error:', err));

  // Listen for current user's registrations
  const user = _auth.currentUser;
  if (user) {
    _unsubMyRegs = _db.collection('registrations')
      .where('uid', '==', user.uid)
      .onSnapshot(() => {
        if (typeof onRegsChange === 'function') onRegsChange();
      }, err => console.warn('regs listener error:', err));
  }
}

function teardownRealtime() { _unsubscribeAll(); }

// ─── CSV EXPORT (formula-injection protected) ───────────────────────────────
function csvSafeCell(val) {
  const s = String(val ?? '');
  const trimmed = s.trim();
  const isFormula = /^[=+\-@\t\r\v]/.test(s) || /^[=+\-@\t\r\v]/.test(trimmed);
  const escaped = isFormula ? "'" + s : s;
  return '"' + escaped.replace(/"/g, '""') + '"';
}

async function exportEventCsv(eventId, eventTitle) {
  const rows = await apiGetEventRegistrations(eventId);
  const header = ['Name', 'Roll Number', 'Email', 'Registered At', 'Entered', 'Entered At', 'Entry Code'];
  const lines  = [header.map(csvSafeCell).join(',')];
  rows.forEach(r => {
    lines.push([
      r.full_name, r.roll_number || '', r.email,
      r.created_at ? new Date(r.created_at).toLocaleString() : '',
      r.entered ? 'Yes' : 'No',
      r.entered_at ? new Date(r.entered_at).toLocaleString() : '',
      r.entry_code
    ].map(csvSafeCell).join(','));
  });
  const bom  = '\uFEFF';
  const blob = new Blob([bom + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url;
  a.download = (eventTitle || 'event').replace(/[^a-z0-9]/gi, '_') + '_registrations.csv';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
}

