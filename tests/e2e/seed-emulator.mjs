import fs from 'node:fs';
import path from 'node:path';

const PROJECT_ID = 'college-f683e';
const AUTH_URL = 'http://127.0.0.1:9099';
const FS_URL = 'http://127.0.0.1:8080';

export function loadEnvTest() {
  const envPath = path.resolve('.env.test');
  const out = {};
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

export async function clearEmulators() {
  await fetch(`${AUTH_URL}/emulator/v1/projects/${PROJECT_ID}/accounts`, { method: 'DELETE' });
  await fetch(`${FS_URL}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: 'DELETE' });
}

async function createAuthUser(email, password, displayName) {
  const res = await fetch(`${AUTH_URL}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, displayName, returnSecureToken: true })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Auth seed failed for ${email}: ${JSON.stringify(data)}`);
  return data.localId;
}

async function setFirestoreDoc(collection, docId, fields) {
  const res = await fetch(
    `${FS_URL}/v1/projects/${PROJECT_ID}/databases/(default)/documents/${collection}?documentId=${encodeURIComponent(docId)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer owner'
      },
      body: JSON.stringify({ fields })
    }
  );
  if (!res.ok) {
    throw new Error(`Firestore seed failed for ${collection}/${docId}: ${await res.text()}`);
  }
}

export async function seedEmulatorAccountsAndEvents() {
  const env = loadEnvTest();
  await clearEmulators();

  const stu1Uid = await createAuthUser(env.TEST_STUDENT_EMAIL, env.TEST_STUDENT_PASSWORD, env.TEST_STUDENT_NAME);
  await setFirestoreDoc('users', stu1Uid, {
    name: { stringValue: env.TEST_STUDENT_NAME },
    rollNumber: { stringValue: env.TEST_STUDENT_ROLL },
    email: { stringValue: env.TEST_STUDENT_EMAIL },
    role: { stringValue: 'student' }
  });
  await setFirestoreDoc('roll_numbers', env.TEST_STUDENT_ROLL, {
    uid: { stringValue: stu1Uid },
    rollNumber: { stringValue: env.TEST_STUDENT_ROLL }
  });

  const stu2Uid = await createAuthUser(env.TEST_STUDENT2_EMAIL, env.TEST_STUDENT2_PASSWORD, env.TEST_STUDENT2_NAME);
  await setFirestoreDoc('users', stu2Uid, {
    name: { stringValue: env.TEST_STUDENT2_NAME },
    rollNumber: { stringValue: env.TEST_STUDENT2_ROLL },
    email: { stringValue: env.TEST_STUDENT2_EMAIL },
    role: { stringValue: 'student' }
  });
  await setFirestoreDoc('roll_numbers', env.TEST_STUDENT2_ROLL, {
    uid: { stringValue: stu2Uid },
    rollNumber: { stringValue: env.TEST_STUDENT2_ROLL }
  });

  const adminUid = await createAuthUser(env.TEST_ADMIN_EMAIL, env.TEST_ADMIN_PASSWORD, env.TEST_ADMIN_NAME);
  await setFirestoreDoc('users', adminUid, {
    name: { stringValue: env.TEST_ADMIN_NAME },
    rollNumber: { stringValue: 'ADMIN01' },
    email: { stringValue: env.TEST_ADMIN_EMAIL },
    role: { stringValue: 'admin' }
  });

  // Seed 3 initial events: 1 open, 1 single-seat (for race condition), 1 past/expired
  await setFirestoreDoc('events', 'test_ev_open', {
    title: { stringValue: 'TEST_Tech Symposium 2099' },
    date: { stringValue: '2099-09-15' },
    time: { stringValue: '10:00' },
    venue: { stringValue: 'Main Auditorium' },
    description: { stringValue: 'Annual coding & robotics showcase' },
    capacity: { integerValue: '50' },
    registeredCount: { integerValue: '0' },
    status: { stringValue: 'published' },
    category: { stringValue: 'Tech' },
    createdBy: { stringValue: adminUid }
  });

  await setFirestoreDoc('events', 'test_ev_last_seat', {
    title: { stringValue: 'TEST_Last Seat Workshop' },
    date: { stringValue: '2099-10-01' },
    time: { stringValue: '14:00' },
    venue: { stringValue: 'Lab 3' },
    description: { stringValue: 'Only 1 seat left' },
    capacity: { integerValue: '1' },
    registeredCount: { integerValue: '0' },
    status: { stringValue: 'published' },
    category: { stringValue: 'Workshop' },
    createdBy: { stringValue: adminUid }
  });

  await setFirestoreDoc('events', 'test_ev_expired', {
    title: { stringValue: 'TEST_Expired Orientation' },
    date: { stringValue: '2020-01-10' },
    time: { stringValue: '09:00' },
    venue: { stringValue: 'Seminar Hall' },
    description: { stringValue: 'Past event' },
    capacity: { integerValue: '100' },
    registeredCount: { integerValue: '0' },
    status: { stringValue: 'published' },
    category: { stringValue: 'General' },
    createdBy: { stringValue: adminUid }
  });

  return { env, stu1Uid, stu2Uid, adminUid };
}
