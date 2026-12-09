import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from '@firebase/rules-unit-testing';
import { doc, collection, getDoc, getDocs, setDoc, updateDoc, deleteDoc, writeBatch, Timestamp } from 'firebase/firestore';
import fs from 'node:fs';
import path from 'node:path';

let testEnv;

const STUDENT_A = 'student-a-uid';
const STUDENT_B = 'student-b-uid';
const ADMIN_UID = 'admin-uid';
const MASTER_UID = 'master-admin-uid';

describe('Layer B — Firestore Security Rules Tests (Emulator)', () => {
  beforeAll(async () => {
    const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
    testEnv = await initializeTestEnvironment({
      projectId: 'college-f683e',
      firestore: {
        host: '127.0.0.1',
        port: 8080,
        rules
      }
    });
  });

  afterAll(async () => {
    await testEnv?.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, 'users', STUDENT_A), {
        name: 'TEST_Student A',
        rollNumber: '21A91A05T1',
        email: 'a@college.edu',
        role: 'student',
        createdAt: Timestamp.now()
      });
      await setDoc(doc(db, 'users', STUDENT_B), {
        name: 'TEST_Student B',
        rollNumber: '21A91A05T2',
        email: 'b@college.edu',
        role: 'student',
        createdAt: Timestamp.now()
      });
      await setDoc(doc(db, 'users', ADMIN_UID), {
        name: 'TEST_Admin',
        rollNumber: 'ADMIN01',
        email: 'admin@college.edu',
        role: 'admin',
        createdAt: Timestamp.now()
      });
      await setDoc(doc(db, 'roll_numbers', '21A91A05T1'), {
        uid: STUDENT_A,
        rollNumber: '21A91A05T1',
        createdAt: Timestamp.now()
      });
      await setDoc(doc(db, 'roll_numbers', '21A91A05T2'), {
        uid: STUDENT_B,
        rollNumber: '21A91A05T2',
        createdAt: Timestamp.now()
      });
      await setDoc(doc(db, 'users', 'oauth-stu'), {
        name: 'TEST_OAuth Stu',
        rollNumber: '',
        email: 'oauth@college.edu',
        role: 'student',
        createdAt: Timestamp.now()
      });
      await setDoc(doc(db, 'events', 'ev_pub'), {
        title: 'TEST_Published Event',
        date: '2099-05-01',
        time: '10:00',
        venue: 'Hall A',
        description: 'Desc',
        capacity: 2,
        registeredCount: 0,
        status: 'published',
        category: 'Tech',
        createdAt: Timestamp.now(),
        createdBy: ADMIN_UID
      });
      await setDoc(doc(db, 'events', 'ev_unpub'), {
        title: 'TEST_Unpublished Event',
        date: '2099-05-02',
        time: '10:00',
        venue: 'Hall B',
        description: 'Secret draft',
        capacity: 10,
        registeredCount: 0,
        status: 'unpublished',
        category: '',
        createdAt: Timestamp.now(),
        createdBy: ADMIN_UID
      });
      await setDoc(doc(db, 'registrations', `ev_pub_${STUDENT_B}`), {
        eventId: 'ev_pub',
        uid: STUDENT_B,
        studentName: 'TEST_Student B',
        studentEmail: 'b@college.edu',
        rollNumber: '21A91A05T2',
        entryCode: 'CODEBBBB',
        entered: false,
        enteredAt: null,
        registeredAt: Timestamp.now()
      });
      await setDoc(doc(db, 'entry_codes', 'CODEBBBB'), {
        regId: `ev_pub_${STUDENT_B}`,
        eventId: 'ev_pub',
        uid: STUDENT_B,
        code: 'CODEBBBB',
        createdAt: Timestamp.now()
      });
    });
  });

  // ── Root / Default Deny ──
  it('TC-RULES-19: Denies read/write on arbitrary unmodeled collections for all roles', async () => {
    const guestDb = testEnv.unauthenticatedContext().firestore();
    const stuDb = testEnv.authenticatedContext(STUDENT_A, { email: 'a@college.edu' }).firestore();
    const adminDb = testEnv.authenticatedContext(ADMIN_UID, { email: 'admin@college.edu' }).firestore();

    await assertFails(getDoc(doc(guestDb, 'other', 'doc1')));
    await assertFails(setDoc(doc(stuDb, 'other', 'doc1'), { x: 1 }));
    await assertFails(setDoc(doc(adminDb, 'other', 'doc1'), { x: 1 }));
  });

  // ── Collection: users ──
  it('TC-RULES-01..04: Enforces users/{uid} ownership, immutable role/email, and admin overrides', async () => {
    const guestDb = testEnv.unauthenticatedContext().firestore();
    const stuADb = testEnv.authenticatedContext(STUDENT_A, { email: 'a@college.edu' }).firestore();
    const adminDb = testEnv.authenticatedContext(ADMIN_UID, { email: 'admin@college.edu' }).firestore();
    const newStuDb = testEnv.authenticatedContext('new-stu', { email: 'new@college.edu' }).firestore();

    // Guest denied
    await assertFails(getDoc(doc(guestDb, 'users', STUDENT_A)));
    await assertFails(setDoc(doc(guestDb, 'users', 'g1'), { name: 'G', email: 'g@c.edu', role: 'student' }));

    // Student A reads own, denied Student B
    await assertSucceeds(getDoc(doc(stuADb, 'users', STUDENT_A)));
    await assertFails(getDoc(doc(stuADb, 'users', STUDENT_B)));

    // Student A updates own name/dob without changing rollNumber allowed; oversized dob & role/email escalation denied
    await assertSucceeds(updateDoc(doc(stuADb, 'users', STUDENT_A), { name: 'TEST_Updated', dob: '2003-08-15' }));
    await assertFails(updateDoc(doc(stuADb, 'users', STUDENT_A), { dob: 'x'.repeat(31) }));
    await assertFails(updateDoc(doc(stuADb, 'users', STUDENT_A), { role: 'admin' }));
    await assertFails(updateDoc(doc(stuADb, 'users', STUDENT_A), { email: 'hacked@college.edu' }));
    await assertFails(deleteDoc(doc(stuADb, 'users', STUDENT_A)));

    // Roll number locked after set: Student A CANNOT change already-set rollNumber (even with batch),
    // and CANNOT claim Student B's roll number, list roll_numbers, or delete Student B's roll lock
    await assertFails(updateDoc(doc(stuADb, 'users', STUDENT_A), { rollNumber: '21A91A0599' }));
    await assertFails(setDoc(doc(stuADb, 'roll_numbers', '21A91A05T2'), { uid: STUDENT_A, rollNumber: '21A91A05T2' }));
    await assertFails(getDocs(collection(stuADb, 'roll_numbers')));
    await assertFails(updateDoc(doc(stuADb, 'roll_numbers', '21A91A05T1'), { uid: STUDENT_B }));
    await assertFails(deleteDoc(doc(stuADb, 'roll_numbers', '21A91A05T2')));

    const stuSwapBatch = writeBatch(stuADb);
    stuSwapBatch.delete(doc(stuADb, 'roll_numbers', '21A91A05T1'));
    stuSwapBatch.set(doc(stuADb, 'roll_numbers', '21A91A0599'), { uid: STUDENT_A, rollNumber: '21A91A0599' });
    stuSwapBatch.update(doc(stuADb, 'users', STUDENT_A), { rollNumber: '21A91A0599' });
    await assertFails(stuSwapBatch.commit());

    // OAuth student with initial blank rollNumber ('') CAN claim an unclaimed rollNumber once atomically
    const oauthDb = testEnv.authenticatedContext('oauth-stu', { email: 'oauth@college.edu' }).firestore();
    const oauthBatch = writeBatch(oauthDb);
    oauthBatch.set(doc(oauthDb, 'roll_numbers', '21A91A0588'), { uid: 'oauth-stu', rollNumber: '21A91A0588' });
    oauthBatch.update(doc(oauthDb, 'users', 'oauth-stu'), { name: 'TEST_OAuth Ready', rollNumber: '21A91A0588' });
    await assertSucceeds(oauthBatch.commit());

    // Admin CAN atomically update any student's rollNumber and roll_numbers lock
    const adminSwapBatch = writeBatch(adminDb);
    adminSwapBatch.delete(doc(adminDb, 'roll_numbers', '21A91A05T1'));
    adminSwapBatch.set(doc(adminDb, 'roll_numbers', '21A91A0599'), { uid: STUDENT_A, rollNumber: '21A91A0599' });
    adminSwapBatch.update(doc(adminDb, 'users', STUDENT_A), { name: 'TEST_Admin Fixed Roll', rollNumber: '21A91A0599', dob: '2003-08-15' });
    await assertSucceeds(adminSwapBatch.commit());

    // New student cannot self-assign role:'admin', can self-create role:'student'
    await assertFails(setDoc(doc(newStuDb, 'users', 'new-stu'), { name: 'Hacker', email: 'new@college.edu', role: 'admin' }));
    await assertSucceeds(setDoc(doc(newStuDb, 'users', 'new-stu'), { name: 'New Stu', email: 'new@college.edu', role: 'student' }));

    // Admin can read, update, delete any user
    await assertSucceeds(getDoc(doc(adminDb, 'users', STUDENT_B)));
    await assertSucceeds(updateDoc(doc(adminDb, 'users', STUDENT_B), { name: 'Admin Edited' }));
    await assertSucceeds(deleteDoc(doc(adminDb, 'users', 'new-stu')));
  });

  // ── Collection: events ──
  it('TC-RULES-05..07: Enforces events CRUD permissions and schema validation', async () => {
    const guestDb = testEnv.unauthenticatedContext().firestore();
    const stuADb = testEnv.authenticatedContext(STUDENT_A, { email: 'a@college.edu' }).firestore();
    const adminDb = testEnv.authenticatedContext(ADMIN_UID, { email: 'admin@college.edu' }).firestore();
    const masterDb = testEnv.authenticatedContext(MASTER_UID, { email: 'seeramgiridhar22@gmail.com' }).firestore();

    await assertFails(getDoc(doc(guestDb, 'events', 'ev_pub')));
    await assertSucceeds(getDoc(doc(stuADb, 'events', 'ev_pub')));
    await assertFails(setDoc(doc(stuADb, 'events', 'ev_hack'), {
      title: 'Hack', date: '2099-01-01', capacity: 10, registeredCount: 0, status: 'published'
    }));
    await assertFails(deleteDoc(doc(stuADb, 'events', 'ev_pub')));
    await assertFails(updateDoc(doc(stuADb, 'events', 'ev_pub'), { title: 'Hacked' }));

    // Admin & Master Admin can create/update/delete valid events
    await assertSucceeds(setDoc(doc(adminDb, 'events', 'ev_new'), {
      title: 'TEST_Valid', date: '2099-06-01', capacity: 50, registeredCount: 0, status: 'published'
    }));
    await assertSucceeds(updateDoc(doc(masterDb, 'events', 'ev_new'), { venue: 'Main Hall' }));
    await assertSucceeds(deleteDoc(doc(adminDb, 'events', 'ev_new')));

    // Invalid schema rejected even for admin
    await assertFails(setDoc(doc(adminDb, 'events', 'ev_bad'), {
      title: 'Bad', date: '2099-06-01', capacity: 0, registeredCount: 0, status: 'published'
    }));
  });

  it('TC-RULES-08 [SECURITY AUDIT]: Student must NOT read unpublished/cancelled events directly', async () => {
    const stuADb = testEnv.authenticatedContext(STUDENT_A, { email: 'a@college.edu' }).firestore();
    await assertFails(getDoc(doc(stuADb, 'events', 'ev_unpub')));
  });

  it('TC-RULES-09 [SECURITY AUDIT]: Student must NOT arbitrarily increment registeredCount on unpublished event or without registering', async () => {
    const stuADb = testEnv.authenticatedContext(STUDENT_A, { email: 'a@college.edu' }).firestore();
    await assertFails(updateDoc(doc(stuADb, 'events', 'ev_unpub'), { registeredCount: 1 }));
  });

  // ── Collection: registrations ──
  it('TC-RULES-10..14: Enforces registrations ownership, immutability, and admin check-in', async () => {
    const guestDb = testEnv.unauthenticatedContext().firestore();
    const stuADb = testEnv.authenticatedContext(STUDENT_A, { email: 'a@college.edu' }).firestore();
    const adminDb = testEnv.authenticatedContext(ADMIN_UID, { email: 'admin@college.edu' }).firestore();

    await assertFails(getDoc(doc(guestDb, 'registrations', `ev_pub_${STUDENT_B}`)));
    await assertFails(getDoc(doc(stuADb, 'registrations', `ev_pub_${STUDENT_B}`)));

    // Student A creates own valid reg
    await assertSucceeds(setDoc(doc(stuADb, 'registrations', `ev_pub_${STUDENT_A}`), {
      eventId: 'ev_pub',
      uid: STUDENT_A,
      studentName: 'TEST_Student A',
      studentEmail: 'a@college.edu',
      rollNumber: '21A91A05T1',
      entryCode: 'CODEAAAA',
      entered: false,
      enteredAt: null
    }));

    // Student A cannot forge entered:true, wrong regId, or spoof Student B
    await assertFails(setDoc(doc(stuADb, 'registrations', `ev_pub_${STUDENT_A}_2`), {
      eventId: 'ev_pub', uid: STUDENT_A, entryCode: 'CODEAAA2', entered: false
    }));
    await assertFails(setDoc(doc(stuADb, 'registrations', `ev_unpub_${STUDENT_A}`), {
      eventId: 'ev_unpub', uid: STUDENT_A, entryCode: 'CODEAAA3', entered: true
    }));
    await assertFails(updateDoc(doc(stuADb, 'registrations', `ev_pub_${STUDENT_A}`), { entered: true }));
    await assertFails(deleteDoc(doc(stuADb, 'registrations', `ev_pub_${STUDENT_A}`)));

    // Admin can mark entered:true, cannot mutate immutable eventId/uid/entryCode
    await assertSucceeds(updateDoc(doc(adminDb, 'registrations', `ev_pub_${STUDENT_A}`), { entered: true }));
    await assertFails(updateDoc(doc(adminDb, 'registrations', `ev_pub_${STUDENT_A}`), { entryCode: 'HACKED99' }));
    await assertSucceeds(deleteDoc(doc(adminDb, 'registrations', `ev_pub_${STUDENT_A}`)));
  });

  // ── Collection: entry_codes ──
  it('TC-RULES-15..17: Enforces entry_codes create-once, immutability, and admin delete', async () => {
    const guestDb = testEnv.unauthenticatedContext().firestore();
    const stuADb = testEnv.authenticatedContext(STUDENT_A, { email: 'a@college.edu' }).firestore();
    const adminDb = testEnv.authenticatedContext(ADMIN_UID, { email: 'admin@college.edu' }).firestore();

    await assertFails(getDoc(doc(guestDb, 'entry_codes', 'CODEBBBB')));
    // Create valid unique entry code
    await assertSucceeds(setDoc(doc(stuADb, 'entry_codes', 'CODEAAAA'), {
      regId: `ev_pub_${STUDENT_A}`,
      eventId: 'ev_pub',
      uid: STUDENT_A,
      code: 'CODEAAAA'
    }));
    // Overwrite existing code denied
    await assertFails(setDoc(doc(stuADb, 'entry_codes', 'CODEBBBB'), {
      regId: `ev_pub_${STUDENT_A}`,
      eventId: 'ev_pub',
      uid: STUDENT_A
    }));
    // Update denied even for admin
    await assertFails(updateDoc(doc(adminDb, 'entry_codes', 'CODEAAAA'), { uid: STUDENT_B }));
    // Delete denied for student, allowed for admin
    await assertFails(deleteDoc(doc(stuADb, 'entry_codes', 'CODEAAAA')));
    await assertSucceeds(deleteDoc(doc(adminDb, 'entry_codes', 'CODEAAAA')));
  });

  it('TC-RULES-18 [SECURITY AUDIT]: Student A must NOT read Student B entry_code document', async () => {
    const stuADb = testEnv.authenticatedContext(STUDENT_A, { email: 'a@college.edu' }).firestore();
    await assertFails(getDoc(doc(stuADb, 'entry_codes', 'CODEBBBB')));
  });
});
