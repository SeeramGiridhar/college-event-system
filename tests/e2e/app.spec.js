import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { seedEmulatorAccountsAndEvents, loadEnvTest } from './seed-emulator.mjs';

const ENV = loadEnvTest();

test.describe('Layer D/E/I/J/K/L — E2E, Access Control, A11y, Responsive & Timezone', () => {
  test.beforeEach(async () => {
    await seedEmulatorAccountsAndEvents();
  });

  test('TC-E2E-S01..S06 + TC-A11Y: Register/Login tabs, Portal toggle, Keyboard nav, Student rejected in Admin Portal', async ({ page }) => {
    const consoleErrors = [];
    const failedRequests = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('requestfailed', (req) => failedRequests.push(`${req.method()} ${req.url()}`));

    await page.goto('/');
    await expect(page.locator('#liveClock')).not.toContainText('--:--');

    // ARIA checks (tablist, tab, aria-selected, aria-live, modal aria-labelledby)
    await expect(page.locator('[role="tablist"]')).toHaveCount(2);
    await expect(page.locator('#tabStudentBtn')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#tabAdminBtn')).toHaveAttribute('aria-selected', 'false');
    await expect(page.locator('#regMsg')).toHaveAttribute('aria-live', 'polite');
    const missingModalLabels = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="dialog"]'))
        .filter((m) => !m.getAttribute('aria-labelledby') && !m.getAttribute('aria-label'))
        .map((m) => m.id)
    );
    expect(missingModalLabels).toEqual([]);

    // Fill Login email, toggle to Register and back -> verify entered data behavior
    await page.fill('#loginEmail', 'keepme@college.edu');
    await page.click('#subBtnRegister');
    await expect(page.locator('#subWindowRegister')).toBeVisible();

    // Validation: empty / weak password
    await page.fill('#regName', 'TEST_New Student');
    await page.fill('#regRoll', '21A91A05T9');
    await page.fill('#regEmail', 'test_new_stu@college.edu');
    await page.fill('#regPass', '123');
    await page.click('button[onclick="handleStudentRegister()"]');
    await expect(page.locator('#regMsg')).toContainText('at least 6 characters');

    // Password visibility toggle
    await page.click('#subWindowRegister button[aria-label="Toggle password visibility"]');
    await expect(page.locator('#regPass')).toHaveAttribute('type', 'text');
    await page.click('#subWindowRegister button[aria-label="Hide password"]');
    await expect(page.locator('#regPass')).toHaveAttribute('type', 'password');

    // Switch back to Login tab -> input retained in DOM
    await page.click('#subBtnLogin');
    await expect(page.locator('#loginEmail')).toHaveValue('keepme@college.edu');

    // Keyboard navigation on Portal Toggle
    await page.locator('#tabAdminBtn').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#adminWindow')).toBeVisible();
    await expect(page.locator('#studentWindow')).toBeHidden();

    // Student credentials MUST fail in Admin Portal
    await page.fill('#adminEmail', ENV.TEST_STUDENT_EMAIL);
    await page.fill('#adminPass', ENV.TEST_STUDENT_PASSWORD);
    await page.click('button[onclick="handleAdminLogin()"]');
    await expect(page.locator('#adminLoginMsg')).toContainText('Access denied');
    await expect(page.locator('#adminDashboardContent')).toBeHidden();

    // Switch back to Student Portal -> duplicate roll number rejected before valid signup
    await page.click('#tabStudentBtn');
    await page.click('#subBtnRegister');
    await page.fill('#regRoll', ENV.TEST_STUDENT_ROLL);
    await page.fill('#regPass', 'ValidPass#123');
    await page.locator('#regPass').press('Enter');
    await expect(page.locator('#regMsg')).toContainText('roll number is already registered', { timeout: 10000 });

    // Fix to unused roll number and register fresh valid account via Enter key
    await page.fill('#regRoll', '21A91A05T9');
    await page.locator('#regPass').press('Enter');
    await expect(page.locator('#subWindowDashboard')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#studentWelcomeBanner')).toContainText('TEST_New Student');

    // Duplicate registration check (logout -> register same email)
    await page.click('button[onclick="handleStudentLogout()"]');
    await expect(page.locator('#subWindowLogin')).toBeVisible();
    await page.click('#subBtnRegister');
    await page.fill('#regName', 'Dup');
    await page.fill('#regRoll', '21A91A05T9');
    await page.fill('#regEmail', 'test_new_stu@college.edu');
    await page.fill('#regPass', 'ValidPass#123');
    await page.click('button[onclick="handleStudentRegister()"]');
    await expect(page.locator('#regMsg')).toContainText('already exists');

    expect(consoleErrors.filter(e => !e.includes('auth/email-already-in-use') && !e.includes('user_already_exists') && !e.includes('Sign up error') && !e.includes('400') && !e.includes('rewinding of the data stream failed'))).toEqual([]);
    expect(failedRequests.filter(r => !r.includes('Firestore/Listen/channel') && !r.includes('Firestore/Write/channel'))).toEqual([]);
  });

  test('TC-E2E-S07..S22 + TC-SEC-03..11: Student Dashboard, Search, Register, Race Condition (2 Tabs), Privilege Tampering & Logout Cleanup', async ({ page, context }) => {
    await page.goto('/');
    await page.fill('#loginEmail', ENV.TEST_STUDENT_EMAIL);
    await page.fill('#loginPass', ENV.TEST_STUDENT_PASSWORD);
    await page.locator('#loginPass').press('Enter');
    await expect(page.locator('#subWindowDashboard')).toBeVisible({ timeout: 10000 });

    // Profile view & edit (Name + Date of Birth) + reload persistence
    await expect(page.locator('#studentProfileMeta')).toContainText('DOB: Not set');
    await page.click('#btnEditProfile');
    await expect(page.locator('#editProfileModal')).toBeVisible();
    await expect(page.locator('#profEmail')).toHaveText(ENV.TEST_STUDENT_EMAIL);
    await expect(page.locator('#profRollNumber')).toBeDisabled();
    await page.fill('#profFullName', 'TEST_Rahul Updated');
    await page.fill('#profDob', '2004-05-12');
    await page.click('#btnSaveProfile');
    await expect(page.locator('#editProfileModal')).toBeHidden({ timeout: 5000 });
    await expect(page.locator('#studentWelcomeBanner')).toContainText('TEST_Rahul Updated');
    await expect(page.locator('#studentProfileMeta')).toContainText('DOB: 2004-05-12');

    // Events loaded & expired event shows Closed
    await expect(page.locator('#studentEventsList')).toContainText('TEST_Tech Symposium 2099');
    await expect(page.locator('#studentEventsList')).toContainText('TEST_Expired Orientation');

    // Debounced search (300ms)
    await page.fill('#studentEventSearch', 'Symposium');
    await expect(page.locator('#eventCountBadge')).toHaveText('1 Events', { timeout: 3000 });
    await page.fill('#studentEventSearch', '');
    await expect(page.locator('#eventCountBadge')).toHaveText('3 Events', { timeout: 3000 });

    // Privilege escalation tamper check: forge sessionStorage + reload -> must NOT access Admin Dashboard
    await page.evaluate(() => {
      sessionStorage.setItem('cem_active_portal', 'admin');
      localStorage.setItem('cem_currentAdmin', JSON.stringify({ role: 'admin' }));
    });
    await page.reload();
    await expect(page.locator('#adminDashboardContent')).toBeHidden();
    await expect(page.locator('#studentWindow')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#subWindowDashboard')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#studentWelcomeBanner')).toContainText('TEST_Rahul Updated');
    await expect(page.locator('#studentProfileMeta')).toContainText('DOB: 2004-05-12');

    // Register for open event & verify QR Pass appears
    const openCard = page.locator('#studentEventsList > div', { hasText: 'TEST_Tech Symposium 2099' });
    await openCard.locator('button:has-text("Register")').click();
    await expect(page.locator('#customModal')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#modalTitle')).toContainText('Registration Confirmed');
    await page.click('#customModal button');
    await expect(page.locator('#studentMyRegsList')).toContainText('TEST_Tech Symposium 2099');
    await expect(page.locator('#studentMyRegsList img').first()).toBeVisible({ timeout: 10000 });

    // Two-tab concurrent registration for 1-seat event (Student 1 in page1, Student 2 in page2)
    const context2 = await context.browser().newContext();
    const page2 = await context2.newPage();
    await page2.goto('http://127.0.0.1:4173/');
    await page2.fill('#loginEmail', ENV.TEST_STUDENT2_EMAIL);
    await page2.fill('#loginPass', ENV.TEST_STUDENT2_PASSWORD);
    await page2.click('button[onclick="handleStudentLogin()"]');
    await expect(page2.locator('#subWindowDashboard')).toBeVisible({ timeout: 10000 });

    const btn1 = page.locator('#studentEventsList > div', { hasText: 'TEST_Last Seat Workshop' }).locator('button:has-text("Register")');
    const btn2 = page2.locator('#studentEventsList > div', { hasText: 'TEST_Last Seat Workshop' }).locator('button:has-text("Register")');

    await Promise.all([btn1.click(), btn2.click()]);
    await page.waitForSelector('#customModal:not(.hidden)', { timeout: 10000 });
    await page2.waitForSelector('#customModal:not(.hidden)', { timeout: 10000 });

    const title1 = await page.locator('#modalTitle').textContent();
    const title2 = await page2.locator('#modalTitle').textContent();
    const titles = [title1, title2].sort();
    expect(titles).toEqual(['Registration Confirmed! 🎉', 'Registration Notice']);
    await context2.close();

    // Logout & verify IndexedDB firebase auth state cleared
    await page.click('#customModal button');
    await page.click('button[onclick="handleStudentLogout()"]');
    await expect(page.locator('#subWindowLogin')).toBeVisible();
    const sessionCleared = await page.evaluate(async () => {
      return await new Promise((resolve) => {
        const unsub = firebase.auth().onAuthStateChanged((u) => { unsub(); resolve(u === null); });
      });
    });
    expect(sessionCleared).toBe(true);
  });

  test('TC-E2E-A01..A26 + TC-SEC-01: Admin CRUD, Persistence, Gate Verify/Double-Scan, CSV Export, XSS Neutralization & Cascade Delete', async ({ page, browserName }) => {
    await page.goto('/');
    await page.click('#tabAdminBtn');
    await page.fill('#adminEmail', ENV.TEST_ADMIN_EMAIL);
    await page.fill('#adminPass', ENV.TEST_ADMIN_PASSWORD);
    await page.click('button[onclick="handleAdminLogin()"]');
    await expect(page.locator('#adminDashboardContent')).toBeVisible({ timeout: 10000 });

    // Validation: Past IST date & decimal capacity rejected
    await page.fill('#evTitle', 'TEST_Invalid');
    await page.fill('#evDate', '2020-01-01');
    await page.fill('#evVenue', 'Hall');
    await page.fill('#evCapacity', '10.5');
    await page.click('button[onclick="handleCreateEvent()"]');
    await expect(page.locator('#eventMsg')).toContainText('whole number');

    await page.fill('#evCapacity', '25');
    await page.click('button[onclick="handleCreateEvent()"]');
    await expect(page.locator('#eventMsg')).toContainText('past (IST)');

    // Create valid event with XSS payload in title -> must render escaped without alert/script execution
    await page.evaluate(() => { window.__xssTriggered = false; });
    await page.fill('#evTitle', 'TEST_XSS <img src=x onerror="window.__xssTriggered=true">');
    await page.fill('#evDate', '2099-11-11');
    await page.fill('#evTime', '15:00');
    await page.fill('#evVenue', 'Auditorium');
    await page.fill('#evDesc', 'Guidelines');
    await page.fill('#evCapacity', '30');
    await page.click('button[onclick="handleCreateEvent()"]');
    await expect(page.locator('#eventMsg')).toContainText('published successfully', { timeout: 10000 });
    await expect(page.locator('#adminEventsList')).toContainText('TEST_XSS <img', { timeout: 10000 });
    expect(await page.evaluate(() => window.__xssTriggered)).toBe(false);

    // Edit event & reload persistence check
    const targetCard = page.locator('#adminEventsList > div', { hasText: 'TEST_XSS' });
    await targetCard.locator('button:has-text("Edit")').click();
    await expect(page.locator('#editEventModal')).toBeVisible();
    await page.fill('#editEvVenue', 'Updated Hall B');
    await page.click('button[onclick="handleSaveEditEvent()"]');
    await expect(page.locator('#editEventModal')).toBeHidden({ timeout: 10000 });

    await page.reload();
    await expect(page.locator('#adminDashboardContent')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#adminEventsList')).toContainText('Updated Hall B');

    // Invalid entry code test
    await page.fill('#entryCodeInput', 'BADCODE1');
    await page.click('button[onclick="handleVerifyEntryCode()"]');
    await expect(page.locator('#entryMsg')).toContainText('INVALID_CODE');

    // CSV Export download test (on Chromium)
    if (browserName === 'chromium') {
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#adminEventsList > div', { hasText: 'TEST_Tech Symposium 2099' }).locator('.btn-export-csv').click()
      ]);
      const dlPath = await download.path();
      const csv = fs.readFileSync(dlPath, 'utf8');
      expect(csv).toContain('"Name","Roll Number","Email","Registered At","Entered","Entered At","Entry Code"');
    }

    // Delete event with confirm dialog (first dismiss, then accept)
    page.once('dialog', d => d.dismiss());
    await page.locator('#adminEventsList > div', { hasText: 'TEST_XSS' }).locator('button:has-text("Delete")').click();
    await expect(page.locator('#adminEventsList')).toContainText('TEST_XSS');

    page.once('dialog', d => d.accept());
    await page.locator('#adminEventsList > div', { hasText: 'TEST_XSS' }).locator('button:has-text("Delete")').click();
    await expect(page.locator('#adminEventsList')).not.toContainText('TEST_XSS', { timeout: 10000 });
  });

  test('TC-E2E-A14..24 + TC-RES-01..06: Student registers -> Admin verifies gate pass, marks entered, blocks 2nd scan, dashboard stats match + Admin in Student Portal + Resilience', async ({ page }) => {
    // 1. Student logs in & registers for open event
    await page.goto('/');
    await page.fill('#loginEmail', ENV.TEST_STUDENT_EMAIL);
    await page.fill('#loginPass', ENV.TEST_STUDENT_PASSWORD);
    await page.click('button[onclick="handleStudentLogin()"]');
    await expect(page.locator('#subWindowDashboard')).toBeVisible({ timeout: 10000 });
    await page.locator('#studentEventsList > div', { hasText: 'TEST_Tech Symposium 2099' }).locator('button:has-text("Register")').click();
    await expect(page.locator('#customModal')).toBeVisible({ timeout: 10000 });
    const modalText = await page.locator('#modalMessage').textContent();
    const codeMatch = modalText.match(/([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8})/);
    expect(codeMatch).not.toBeNull();
    const entryCode = codeMatch[1];
    await page.click('#customModal button');
    await page.click('button[onclick="handleStudentLogout()"]');

    // 2. Check Admin credentials in Student Portal (verify intended behavior: allowed to browse student portal!)
    await page.fill('#loginEmail', ENV.TEST_ADMIN_EMAIL);
    await page.fill('#loginPass', ENV.TEST_ADMIN_PASSWORD);
    await page.click('button[onclick="handleStudentLogin()"]');
    await expect(page.locator('#subWindowDashboard')).toBeVisible({ timeout: 10000 });
    await page.click('button[onclick="handleStudentLogout()"]');

    // 3. Admin logs into Admin Portal -> Verify Entry Code -> Mark Entered -> Double-scan block -> Stats match
    await page.click('#tabAdminBtn');
    await page.fill('#adminEmail', ENV.TEST_ADMIN_EMAIL);
    await page.fill('#adminPass', ENV.TEST_ADMIN_PASSWORD);
    await page.click('button[onclick="handleAdminLogin()"]');
    await expect(page.locator('#adminDashboardContent')).toBeVisible({ timeout: 10000 });

    await expect(page.locator('#adminStatsPills')).toContainText(/Total Regs\s*1/);
    await expect(page.locator('#adminStatsPills')).toContainText(/Entered\s*0/);
    await expect(page.locator('#adminStatsPills')).toContainText(/Pending\s*1/);

    // Verify Admin event card and Per-Event Summary table show Registered count & Seats Left
    const adminSympCard = page.locator('#adminEventsList > div', { hasText: 'TEST_Tech Symposium 2099' });
    await expect(adminSympCard).toContainText('1 / 50 Reg');
    await expect(adminSympCard).toContainText('49 seats left');
    const summaryRow = page.locator('#adminEventSummaryTableBody tr', { hasText: 'TEST_Tech Symposium 2099' });
    await expect(summaryRow).toContainText('1 / 50');
    await expect(summaryRow).toContainText('49');

    await page.fill('#entryCodeInput', entryCode);
    await page.click('button[onclick="handleVerifyEntryCode()"]');
    await expect(page.locator('#entryVerificationResult')).toContainText('VERIFIED PASS', { timeout: 10000 });

    await page.click('#btnAdmitAttendeeSubmit');
    await expect(page.locator('#customModal')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#modalTitle')).toContainText('Access Granted');
    await page.click('#customModal button');

    await expect(page.locator('#entryVerificationResult')).toContainText('ALREADY ENTERED', { timeout: 10000 });
    await expect(page.locator('#adminStatsPills')).toContainText(/Entered\s*1/);
    await expect(page.locator('#adminStatsPills')).toContainText(/Pending\s*0/);

    // 3b. Admin Users & Roll Numbers Tab: view all users, sync legacy locks, edit student Name/Roll/DOB
    await page.click('#adminTabUsersBtn');
    await expect(page.locator('#adminUsersPanel')).toBeVisible();
    await expect(page.locator('#adminUsersList')).toContainText(ENV.TEST_STUDENT_NAME);
    await expect(page.locator('#adminUsersList')).toContainText(ENV.TEST_STUDENT2_NAME);
    await page.click('#btnSyncRollNumbers');
    await expect(page.locator('#adminSyncStatus')).toContainText('Roll number sync complete', { timeout: 10000 });

    const studentRow = page.locator('#adminUsersList > div', { hasText: ENV.TEST_STUDENT_EMAIL });
    await studentRow.locator('.btn-edit-user').click();
    await expect(page.locator('#adminEditUserModal')).toBeVisible();
    await page.fill('#adminEditUserName', 'TEST_Rahul AdminEdited');
    await page.fill('#adminEditUserRoll', '21A91A05T7');
    await page.fill('#adminEditUserDob', '2003-04-10');
    await page.click('#btnAdminSaveUser');
    await expect(page.locator('#adminEditUserModal')).toBeHidden({ timeout: 5000 });
    await expect(page.locator('#adminUsersList')).toContainText('TEST_Rahul AdminEdited');
    await expect(page.locator('#adminUsersList')).toContainText('21A91A05T7');
    await expect(page.locator('#adminUsersList')).toContainText('2003-04-10');
    await page.click('#adminTabOpsBtn');
    await expect(page.locator('#adminOpsPanel')).toBeVisible();

    // 4. Resilience: camera QR toggle without camera device (Chromium) + offline mode friendly error
    if (page.context().browser().browserType().name() === 'chromium') {
      await page.click('#btnToggleScanner');
      await expect(page.locator('#customModal')).toBeVisible({ timeout: 10000 });
      await expect(page.locator('#modalTitle')).toContainText('Camera');
      await page.click('#customModal button');
    }

    // 5. Offline resilience check (TC-RES-01)
    await page.context().setOffline(true);
    await page.fill('#entryCodeInput', 'OFFLINE1');
    await page.click('button[onclick="handleVerifyEntryCode()"]');
    await expect(page.locator('#entryMsg')).not.toBeEmpty({ timeout: 10000 });
    await page.context().setOffline(false);
  });

  test('TC-RESP-01..03 + TC-TIME-01: Responsive check (375/768/1440px) & UTC vs IST clock/expiry behavior', async ({ page, browser }) => {
    for (const vp of [{ width: 375, height: 812 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(vp);
      await page.goto('/');
      const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(hasOverflow, `Overflow detected at ${vp.width}px`).toBe(false);
    }

    // Force browser timezone to UTC and verify isEventExpired still uses Asia/Kolkata
    const utcCtx = await browser.newContext({ timezoneId: 'UTC' });
    const utcPage = await utcCtx.newPage();
    await utcPage.goto('http://127.0.0.1:4173/');
    const tzCheck = await utcPage.evaluate(() => ({
      expiredPast: isEventExpired('2020-01-01', '10:00'),
      expiredFuture: isEventExpired('2099-01-01', '10:00'),
      clockText: document.getElementById('liveClock')?.textContent || ''
    }));
    expect(tzCheck.expiredPast).toBe(true);
    expect(tzCheck.expiredFuture).toBe(false);
    expect(tzCheck.clockText.length).toBeGreaterThan(5);
    await utcCtx.close();
  });
});
