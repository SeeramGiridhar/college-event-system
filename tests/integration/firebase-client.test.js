// @vitest-environment node
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import firebase from 'firebase/compat/app';
import 'firebase/compat/auth';
import 'firebase/compat/firestore';

const makeStorage = () => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear()
  };
};

const PROJECT_ID = 'college-f683e';
const AUTH_EMULATOR = 'http://127.0.0.1:9099';
const FS_HOST = '127.0.0.1';
const FS_PORT = 8080;

async function clearEmulators() {
  await fetch(`${AUTH_EMULATOR}/emulator/v1/projects/${PROJECT_ID}/accounts`, { method: 'DELETE' });
  await fetch(`http://${FS_HOST}:${FS_PORT}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: 'DELETE' });
}

function loadClientWithEmulators() {
  const raw = fs.readFileSync(path.resolve('firebase-client.js'), 'utf8');
  const patched = raw
    .replace(
      'const _db     = firebase.firestore();',
      `const _db     = firebase.firestore();\n_auth.useEmulator('${AUTH_EMULATOR}', { disableWarnings: true });\n_db.useEmulator('${FS_HOST}', ${FS_PORT});`
    )
    .replace('_db.enablePersistence({ synchronizeTabs: true }).catch(() => {});', '// persistence skipped in node integration');

  const wrapper = `(function(window, document, localStorage, sessionStorage, firebase) {
${patched}
return {
  authSignUp, authSignIn, authSignOut, authGetUser, getMyProfile, updateMyProfile,
  apiFetchEventsWithCounts, apiFetchEventsAdmin, apiFetchEventById,
  apiCreateEvent, apiUpdateEvent, apiDeleteEvent,
  apiRegisterForEvent, apiGetMyRegistrations, apiVerifyEntry, apiMarkEntered,
  apiGetAllRegistrationsAdmin, apiGetAllProfilesAdmin, apiAdminUpdateUser, apiAdminDeleteUser, apiSyncRollNumbersAdmin,
  setupRealtime, teardownRealtime
};
})`;
  const factory = vm.runInThisContext(wrapper, { filename: 'firebase-client.js' });
  return factory(
    globalThis,
    { createElement: () => ({}), body: { appendChild: () => {}, removeChild: () => {} } },
    makeStorage(),
    makeStorage(),
    firebase
  );
}

describe('Layer C — Integration Tests (firebase-client.js <-> Firebase Emulators)', () => {
  let api;

  beforeAll(async () => {
    api = loadClientWithEmulators();
  });

  beforeEach(async () => {
    await api.authSignOut().catch(() => {});
    await clearEmulators();
  });

  afterAll(async () => {
    await api.authSignOut().catch(() => {});
    await clearEmulators();
  });

  it('TC-INT-10: authSignUp creates Firebase Auth user + Firestore users/{uid} with role=student and authSignOut cleans state', async () => {
    const res = await api.authSignUp({
      email: 'test_int1@college.edu',
      password: 'Password#123',
      fullName: 'TEST_Int Student',
      rollNumber: '21a91a0501'
    });
    expect(res.session.user.uid).toBeTruthy();

    const profile = await api.getMyProfile();
    expect(profile).toMatchObject({
      full_name: 'TEST_Int Student',
      roll_number: '21A91A0501',
      role: 'student',
      email: 'test_int1@college.edu'
    });

    // Same student keeps rollNumber and updates Name + DOB
    await api.updateMyProfile({ fullName: 'TEST_Updated Name', rollNumber: '21A91A0501', dob: '2003-08-15' });
    const updated = await api.getMyProfile();
    expect(updated.full_name).toBe('TEST_Updated Name');
    expect(updated.roll_number).toBe('21A91A0501');
    expect(updated.dob).toBe('2003-08-15');
    // Student CANNOT change already-set rollNumber or set future DOB
    await expect(api.updateMyProfile({ fullName: 'TEST_Updated Name', rollNumber: '21a91a0599', dob: '2003-08-15' })).rejects.toThrow();
    await expect(api.updateMyProfile({ fullName: 'TEST_Updated Name', rollNumber: '21A91A0501', dob: '2099-01-01' })).rejects.toThrow('future');

    await api.authSignOut();
    expect(await api.authGetUser()).toBeNull();

    // Another user CANNOT register with already-taken roll number '21A91A0501' (and rolled-back Auth account stays clean)
    await expect(api.authSignUp({
      email: 'test_dup_roll@college.edu',
      password: 'Password#123',
      fullName: 'TEST_Dup Roll',
      rollNumber: '21a91a0501'
    })).rejects.toThrow('roll_number_exists');
    expect(await api.authGetUser()).toBeNull();

    // Admin signs up -> syncs roll_numbers + updates student's Name, Roll Number & DOB cleanly
    await api.authSignUp({
      email: 'seeramgiridhar22@gmail.com',
      password: 'MasterPassword#123',
      fullName: 'TEST_Master Admin',
      rollNumber: 'ADMINM'
    });
    const syncRes = await api.apiSyncRollNumbersAdmin();
    expect(syncRes.alreadyLocked).toBeGreaterThanOrEqual(2);
    await api.apiAdminUpdateUser({ uid: res.session.user.uid, fullName: 'TEST_Admin Edited Name', rollNumber: '21A91A0577', dob: '2002-11-20' });
    const allProfiles = await api.apiGetAllProfilesAdmin();
    expect(allProfiles.find(p => p.id === res.session.user.uid)).toMatchObject({
      full_name: 'TEST_Admin Edited Name',
      roll_number: '21A91A0577',
      dob: '2002-11-20'
    });
  });

  it('TC-INT-01..09: Full Admin Event CRUD -> Student Fetch/Register/Duplicate/Capacity/Expiry -> Gate Verify/MarkEntered -> Cascade Delete', async () => {
    // 1. Bootstrap Master Admin in Auth emulator
    await api.authSignUp({
      email: 'seeramgiridhar22@gmail.com',
      password: 'MasterPassword#123',
      fullName: 'TEST_Master Admin',
      rollNumber: 'ADMIN'
    });
    const adminProfile = await api.getMyProfile();
    expect(adminProfile.role).toBe('admin');

    // 2. Admin creates future event (cap=1) & expired event
    const ev1 = await api.apiCreateEvent({
      title: 'TEST_Hackathon',
      date: '2099-08-15',
      time: '10:00',
      venue: 'Auditorium',
      description: '24h coding',
      capacity: 1
    });
    const evExpired = await api.apiCreateEvent({
      title: 'TEST_Past Event',
      date: '2020-01-01',
      time: '09:00',
      venue: 'Old Hall',
      description: 'Expired',
      capacity: 10
    });
    expect(ev1.id).toBeTruthy();

    // Update ev1 description
    await api.apiUpdateEvent(ev1.id, {
      title: 'TEST_Hackathon Updated',
      date: '2099-08-15',
      time: '10:30',
      venue: 'Main Auditorium',
      description: 'Updated guidelines',
      capacity: 1
    });

    const adminEvents = await api.apiFetchEventsAdmin('hack');
    expect(adminEvents).toHaveLength(1);
    expect(adminEvents[0].title).toBe('TEST_Hackathon Updated');

    await api.authSignOut();

    // 3. Student 1 signs up, fetches published events, registers for ev1
    await api.authSignUp({
      email: 'test_s1@college.edu',
      password: 'Student#123',
      fullName: 'TEST_Student One',
      rollNumber: '21A91A0501'
    });

    const studentEvents = await api.apiFetchEventsWithCounts();
    expect(studentEvents.map(e => e.id)).toContain(ev1.id);

    const code = await api.apiRegisterForEvent(ev1.id);
    expect(code).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);

    // Duplicate registration blocked
    await expect(api.apiRegisterForEvent(ev1.id)).rejects.toThrow('ALREADY_REGISTERED');

    // Expired event blocked
    await expect(api.apiRegisterForEvent(evExpired.id)).rejects.toThrow('EVENT_EXPIRED');

    // My registrations returns pass
    const myRegs = await api.apiGetMyRegistrations();
    expect(myRegs).toHaveLength(1);
    expect(myRegs[0].entry_code).toBe(code);
    expect(myRegs[0].entered).toBe(false);

    await api.authSignOut();

    // 4. Student 2 tries registering for full ev1 -> EVENT_FULL
    await api.authSignUp({
      email: 'test_s2@college.edu',
      password: 'Student#123',
      fullName: 'TEST_Student Two',
      rollNumber: '21A91A0502'
    });
    await expect(api.apiRegisterForEvent(ev1.id)).rejects.toThrow('EVENT_FULL');
    await api.authSignOut();

    // 5. Admin verifies entry code and marks entered (twice -> ALREADY_ENTERED)
    await api.authSignIn({ email: 'seeramgiridhar22@gmail.com', password: 'MasterPassword#123' });
    const verified = await api.apiVerifyEntry(code.toLowerCase());
    expect(verified).toMatchObject({
      entry_code: code,
      full_name: 'TEST_Student One',
      roll_number: '21A91A0501',
      entered: false,
      event_title: 'TEST_Hackathon Updated'
    });

    const mark1 = await api.apiMarkEntered(code);
    expect(mark1).toEqual({ ok: true });
    const mark2 = await api.apiMarkEntered(code);
    expect(mark2).toEqual({ ok: false, error: 'ALREADY_ENTERED' });

    const allRegs = await api.apiGetAllRegistrationsAdmin();
    expect(allRegs).toHaveLength(1);
    expect(allRegs[0].entered).toBe(true);

    // 6. Admin deletes event -> cascades to registration and entry_codes
    await api.apiDeleteEvent(ev1.id);
    expect(await api.apiFetchEventById(ev1.id, true)).toBeNull();
    expect(await api.apiVerifyEntry(code)).toBeNull();
    expect(await api.apiGetAllRegistrationsAdmin()).toHaveLength(0);
  });
});
