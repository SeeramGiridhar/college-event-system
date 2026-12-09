/**
 * app.js
 * College Event Management System - UI Controller & Event Handlers
 * Uses Supabase Auth & PostgreSQL Backend via supabase-client.js
 */

// Global State
let attendanceChartInstance = null;
let currentVerifiedAttendee = null;
let html5QrScanner = null;
let isScannerActive = false;
let _cameraStarting = false;
let _cameraCancelled = false;
let studentSearchQuery = '';
let adminSearchQuery = '';
let adminUserSearchQuery = '';
let _cachedStudentEvents = null;
let _cachedAdminEvents = null;
let _cachedAdminUsers = null;
let _regsRenderSeq = 0;
let _studentEventsRenderSeq = 0;
let _adminEventsRenderSeq = 0;
let _adminAuthInProgress = false;
let _studentAuthInProgress = false;
let _signUpInProgress = false;
let _pendingResetOobCode = null;
let _lastActiveElement = null;
let _turnstileEnabled = false;
let _turnstileSitekey = null;
const _turnstileWidgets = {};

const _TURNSTILE_SURFACES = {
  register: { el: 'regTurnstile', action: 'signup' },
  login: { el: 'loginTurnstile', action: 'login' },
  forgot_password: { el: 'fpTurnstile', action: 'forgot_password' },
  admin_login: { el: 'adminTurnstile', action: 'admin_login' }
};

function _renderVisibleTurnstileSurface(surfaceKey) {
  if (!_turnstileEnabled || !_turnstileSitekey || !window.turnstile) return;
  const cfg = _TURNSTILE_SURFACES[surfaceKey];
  if (!cfg) return;
  const container = document.getElementById(cfg.el);
  if (!container || container.offsetParent === null) return;
  if (_turnstileWidgets[surfaceKey] !== undefined) return;
  _turnstileWidgets[surfaceKey] = window.turnstile.render('#' + cfg.el, {
    sitekey: _turnstileSitekey,
    action: cfg.action,
    theme: 'light'
  });
}

async function initTurnstile() {
  try {
    const res = await fetch('/api/turnstile-config', { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return;
    const cfg = await res.json();
    if (!cfg || !cfg.enabled || !cfg.sitekey) return;
    _turnstileEnabled = true;
    _turnstileSitekey = cfg.sitekey;
    await loadScript('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
    Object.keys(_TURNSTILE_SURFACES).forEach(_renderVisibleTurnstileSurface);
  } catch (e) {
    // Graceful no-op when served outside Cloudflare Worker
  }
}

async function verifyTurnstileSurface(surfaceKey, msgEl) {
  if (!_turnstileEnabled) return true;
  const cfg = _TURNSTILE_SURFACES[surfaceKey];
  if (!cfg) return true;
  if (_turnstileWidgets[surfaceKey] === undefined) {
    _renderVisibleTurnstileSurface(surfaceKey);
  }
  const wid = _turnstileWidgets[surfaceKey];
  const token = (wid !== undefined && window.turnstile) ? window.turnstile.getResponse(wid) : '';
  if (!token) {
    if (msgEl) {
      msgEl.textContent = 'Please complete the human verification check.';
      msgEl.className = 'mt-2 text-xs font-medium text-rose-600';
    }
    return false;
  }

  try {
    const r = await fetch('/api/verify-turnstile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, action: cfg.action }),
      signal: AbortSignal.timeout(10000)
    });
    const out = await r.json().catch(() => ({ ok: false }));
    if (!r.ok || !out.ok) {
      if (msgEl) {
        msgEl.textContent = 'Human verification failed. Please complete the check again.';
        msgEl.className = 'mt-2 text-xs font-medium text-rose-600';
      }
      return false;
    }
    return true;
  } catch (err) {
    if (msgEl) {
      msgEl.textContent = 'Verification service unreachable. Please retry.';
      msgEl.className = 'mt-2 text-xs font-medium text-rose-600';
    }
    return false;
  } finally {
    if (wid !== undefined && window.turnstile) {
      try { window.turnstile.reset(wid); } catch (e) {}
    }
  }
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load script: ' + src));
    document.head.appendChild(script);
  });
}

// Render QR code reliably with on-demand lazy loading of qrcodejs
async function renderQrCodeSafely(elementId, text) {
  if (!text) return;
  const el = document.getElementById(elementId);
  if (!el) return;

  if (!window.QRCode) {
    try {
      await loadScript('https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js');
    } catch (err) {
      console.warn('QR library load error:', err);
      el.innerHTML = '<span class="text-[9px] text-slate-400">QR unavailable</span>';
      return;
    }
  }

  el.innerHTML = '';
  try {
    new QRCode(el, {
      text: String(text).trim(),
      width: 76,
      height: 76,
      correctLevel: QRCode.CorrectLevel.M
    });
  } catch (err) {
    console.warn('QR code generation error:', err);
  }
}

// ============================================================================
// CLOCK & BASIC UI UTILITIES
// ============================================================================

function togglePasswordVisibility(inputId, btn) {
  const input = document.getElementById(inputId);
  if (!input) return;
  if (input.type === 'password') {
    input.type = 'text';
    if (btn) {
      btn.textContent = '🙈';
      btn.setAttribute('aria-label', 'Hide password');
    }
  } else {
    input.type = 'password';
    if (btn) {
      btn.textContent = '👁️';
      btn.setAttribute('aria-label', 'Show password');
    }
  }
}

function updateClock() {
  const el = document.getElementById('liveClock');
  if (!el) return;
  const now = new Date();
  const datePart = now.toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: '2-digit' });
  const timePart = now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  el.textContent = `${timePart} · ${datePart}`;
}
setInterval(updateClock, 1000);
updateClock();

function showModal(title, message, type = 'info') {
  const modal = document.getElementById('customModal');
  if (!modal) return;
  _lastActiveElement = document.activeElement;
  document.getElementById('modalTitle').textContent = title;
  document.getElementById('modalMessage').textContent = message;
  const icon = document.getElementById('modalIcon');
  if (type === 'success') {
    icon.textContent = '✅';
    icon.className = 'w-10 h-10 rounded-xl bg-emerald-100 text-emerald-600 flex items-center justify-center font-bold text-lg';
  } else if (type === 'error') {
    icon.textContent = '⚠️';
    icon.className = 'w-10 h-10 rounded-xl bg-rose-100 text-rose-600 flex items-center justify-center font-bold text-lg';
  } else {
    icon.textContent = 'ℹ️';
    icon.className = 'w-10 h-10 rounded-xl bg-blue-100 text-blue-600 flex items-center justify-center font-bold text-lg';
  }
  modal.classList.remove('hidden');
  setTimeout(() => modal.querySelector('button')?.focus(), 50);
}

function closeCustomModal() {
  const modal = document.getElementById('customModal');
  if (modal) modal.classList.add('hidden');
  if (_lastActiveElement && typeof _lastActiveElement.focus === 'function') {
    _lastActiveElement.focus();
    _lastActiveElement = null;
  }
}

function clearPortalUIState() {
  _cachedStudentEvents = null;
  _cachedAdminEvents = null;
  _cachedAdminUsers = null;
  adminUserSearchQuery = '';
  _regsRenderSeq++;
  _studentEventsRenderSeq++;
  _adminEventsRenderSeq++;
  const setText = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
  const setHtml = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
  setText('studentWelcomeBanner', 'Welcome, Student');
  setText('studentEmailBanner', '');
  setText('studentProfileMeta', '');
  setText('eventCountBadge', '0 Events');
  setText('regCountBadge', '0 Passes');
  setText('adminTotalRegsBadge', '0 Records');
  setText('adminUsersCountBadge', '0 Users');
  setHtml('studentEventsList', '');
  setHtml('studentMyRegsList', '');
  setHtml('adminEventsList', '');
  setHtml('adminAllRegsList', '');
  setHtml('adminEventSummaryTableBody', '');
  setHtml('adminStatsPills', '');
  setHtml('adminUsersList', '');
  const syncEl = document.getElementById('adminSyncStatus');
  if (syncEl) { syncEl.classList.add('hidden'); syncEl.textContent = ''; }
  setText('loginMsg', '');
  setText('regMsg', '');
}

function renderSkeletonCards(container, count = 2) {
  if (!container) return;
  let html = '';
  for (let i = 0; i < count; i++) {
    html += `
      <div class="p-4 rounded-xl border border-slate-200/80 bg-white space-y-3">
        <div class="flex items-center justify-between">
          <div class="h-4 w-44 rounded-md skeleton-box"></div>
          <div class="h-6 w-20 rounded-full skeleton-box"></div>
        </div>
        <div class="h-3 w-32 rounded-md skeleton-box"></div>
        <div class="h-3 w-full rounded-md skeleton-box"></div>
      </div>
    `;
  }
  container.innerHTML = html;
}

// ============================================================================
// PORTAL & SUB-WINDOW SWITCHING
// ============================================================================
function switchWindow(windowName) {
  stopCameraScanner();
  const studentWin = document.getElementById('studentWindow');
  const adminWin = document.getElementById('adminWindow');
  const studentBtn = document.getElementById('tabStudentBtn');
  const adminBtn = document.getElementById('tabAdminBtn');
  const headerSub = document.getElementById('headerSub');
  const currentUser = (typeof firebase !== 'undefined' && firebase.auth) ? firebase.auth().currentUser : null;
  const activePortal = sessionStorage.getItem('cem_active_portal');

  if (windowName === 'student') {
    studentWin.classList.remove('hidden');
    adminWin.classList.add('hidden');
    studentBtn.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all duration-200 bg-blue-600 text-white shadow-md';
    adminBtn.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all duration-200 text-slate-300 hover:text-white';
    studentBtn.setAttribute('aria-selected', 'true');
    adminBtn.setAttribute('aria-selected', 'false');
    headerSub.textContent = 'Student portal & event registrations';
    const adminMsg = document.getElementById('adminLoginMsg');
    if (adminMsg) adminMsg.textContent = '';

    if (currentUser && activePortal === 'student') {
      switchStudentSub('dashboard');
    } else {
      switchStudentSub('login');
    }
  } else {
    studentWin.classList.add('hidden');
    adminWin.classList.remove('hidden');
    adminBtn.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all duration-200 bg-amber-500 text-white shadow-md';
    studentBtn.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all duration-200 text-slate-300 hover:text-white';
    adminBtn.setAttribute('aria-selected', 'true');
    studentBtn.setAttribute('aria-selected', 'false');
    headerSub.textContent = 'Admin management & ticket verification gateway';
    const loginMsg = document.getElementById('loginMsg');
    if (loginMsg) loginMsg.textContent = '';

    if (currentUser && activePortal === 'admin') {
      toggleAdminDashboardView(true);
    } else {
      toggleAdminDashboardView(false, true);
    }
  }
}

function switchStudentSub(subName) {
  const regSub = document.getElementById('subWindowRegister');
  const loginSub = document.getElementById('subWindowLogin');
  const dashSub = document.getElementById('subWindowDashboard');
  const btnReg = document.getElementById('subBtnRegister');
  const btnLogin = document.getElementById('subBtnLogin');
  const btnDash = document.getElementById('subBtnDashboard');
  const statusText = document.getElementById('studentStatusText');

  const currentUser = (typeof firebase !== 'undefined' && firebase.auth) ? firebase.auth().currentUser : null;
  const activePortal = sessionStorage.getItem('cem_active_portal');
  const isStudentActive = currentUser && activePortal === 'student';

  // Strict isolation: student dashboard is only accessible if active in student portal
  if (!isStudentActive && subName === 'dashboard') {
    subName = 'login';
  }

  regSub.classList.add('hidden');
  loginSub.classList.add('hidden');
  dashSub.classList.add('hidden');

  btnReg.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all text-slate-600 hover:text-slate-900';
  btnLogin.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all text-slate-600 hover:text-slate-900';
  btnDash.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all text-slate-600 hover:text-slate-900';
  btnReg.setAttribute('aria-selected', 'false');
  btnLogin.setAttribute('aria-selected', 'false');
  btnDash.setAttribute('aria-selected', 'false');

  if (!isStudentActive) {
    // Logged out or in Admin mode: show Register & Login tabs, keep Dashboard hidden
    btnDash.classList.add('hidden');
    btnReg.classList.remove('hidden');
    btnLogin.classList.remove('hidden');
    if (statusText) statusText.innerHTML = 'Register or login with your email address.';
  } else {
    // Student session active: show Dashboard tab only
    btnDash.classList.remove('hidden');
    btnReg.classList.add('hidden');
    btnLogin.classList.add('hidden');
    if (statusText) statusText.innerHTML = 'Active session. View available events and your passes.';
  }

  if (subName === 'register') {
    regSub.classList.remove('hidden');
    btnReg.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all bg-white text-slate-900 shadow-sm';
    btnReg.setAttribute('aria-selected', 'true');
    setTimeout(() => _renderVisibleTurnstileSurface('register'), 50);
  } else if (subName === 'login') {
    loginSub.classList.remove('hidden');
    btnLogin.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all bg-white text-slate-900 shadow-sm';
    btnLogin.setAttribute('aria-selected', 'true');
    setTimeout(() => _renderVisibleTurnstileSurface('login'), 50);
  } else if (subName === 'dashboard') {
    dashSub.classList.remove('hidden');
    btnDash.className = 'px-4 py-1.5 rounded-full text-xs font-semibold transition-all bg-white text-slate-900 shadow-sm';
    btnDash.setAttribute('aria-selected', 'true');
    renderStudentDashboard();
  }
}

function toggleAdminDashboardView(isLoggedIn, preserveMsg = false) {
  const loginCard = document.getElementById('adminLoginCard');
  const dashboardContent = document.getElementById('adminDashboardContent');
  const currentUser = (typeof firebase !== 'undefined' && firebase.auth) ? firebase.auth().currentUser : null;
  const activePortal = sessionStorage.getItem('cem_active_portal');
  const isAdminActive = isLoggedIn && currentUser && activePortal === 'admin';

  if (isAdminActive) {
    loginCard.classList.add('hidden');
    dashboardContent.classList.remove('hidden');
    renderAdminDashboard();
  } else {
    loginCard.classList.remove('hidden');
    dashboardContent.classList.add('hidden');
    switchAdminTab('ops');
    clearAdminLogin(preserveMsg);
    setTimeout(() => _renderVisibleTurnstileSurface('admin_login'), 50);
  }
}

// ============================================================================
// STUDENT AUTHENTICATION FLOWS
// ============================================================================
async function handleStudentRegister() {
  const name = document.getElementById('regName').value.trim();
  const roll = document.getElementById('regRoll').value.trim().toUpperCase();
  const email = document.getElementById('regEmail').value.trim().toLowerCase();
  const pass = document.getElementById('regPass').value;
  const regMsg = document.getElementById('regMsg');

  regMsg.textContent = '';

  if (!name || !roll || !email || pass.length < 6) {
    regMsg.textContent = 'Please fill all fields. Password must be at least 6 characters.';
    regMsg.className = 'mt-3 text-xs font-medium text-rose-600';
    return;
  }

  if (!(await verifyTurnstileSurface('register', regMsg))) return;

  regMsg.textContent = 'Creating account...';
  regMsg.className = 'mt-3 text-xs font-medium text-blue-600';

  _signUpInProgress = true;
  sessionStorage.setItem('cem_active_portal', 'student');
  try {
    const data = await authSignUp({ email, password: pass, fullName: name, rollNumber: roll });
    if (data.session) {
      regMsg.textContent = 'Account created successfully! Logging you in...';
      regMsg.className = 'mt-3 text-xs font-medium text-emerald-600';
      clearPortalUIState();
      setTimeout(() => {
        switchStudentSub('dashboard');
        setupRealtime({
          onEventsChange: () => {
            _cachedStudentEvents = null;
            if (!document.getElementById('studentWindow').classList.contains('hidden')) {
              renderStudentEvents(true);
            } else {
              _cachedAdminEvents = null;
              renderAdminDashboard();
            }
          },
          onRegsChange: () => {
            _cachedStudentEvents = null;
            if (!document.getElementById('studentWindow').classList.contains('hidden')) {
              renderStudentEvents(true);
              renderStudentMyRegistrations();
            } else {
              _cachedAdminEvents = null;
              renderAdminEventsList();
              renderAdminStats();
              renderAdminEventSummaryTable();
              renderAdminAllRegistrationsList();
            }
          }
        });
      }, 300);
    } else {
      regMsg.textContent = 'Account created! Please check your email inbox to confirm your email before signing in.';
      regMsg.className = 'mt-3 text-xs font-medium text-emerald-600';
      showModal('Confirmation Email Sent', 'A verification email has been sent to ' + email + '. Please click the confirmation link in your email to activate your account.', 'info');
      clearStudentRegister();
      setTimeout(() => switchStudentSub('login'), 2000);
    }
  } catch (err) {
    console.error('Sign up error:', err);
    let msg = err.message || 'Registration failed.';
    if (msg.includes('roll_number_exists')) {
      msg = 'This roll number is already registered with another account. Please check your roll number.';
    } else if (msg.includes('user_already_exists') || msg.includes('already registered')) {
      msg = 'An account with this email already exists. Please login instead.';
    }
    regMsg.textContent = msg;
    regMsg.className = 'mt-3 text-xs font-medium text-rose-600';
  } finally {
    _signUpInProgress = false;
  }
}

function clearStudentRegister() {
  document.getElementById('regName').value = '';
  document.getElementById('regRoll').value = '';
  document.getElementById('regEmail').value = '';
  document.getElementById('regPass').value = '';
  document.getElementById('regMsg').textContent = '';
}

async function handleStudentLogin() {
  const email = document.getElementById('loginEmail').value.trim().toLowerCase();
  const pass = document.getElementById('loginPass').value;
  const loginMsg = document.getElementById('loginMsg');

  loginMsg.textContent = '';

  if (!email || !pass) {
    loginMsg.textContent = 'Please enter both email and password.';
    loginMsg.className = 'text-xs font-medium text-rose-600';
    return;
  }

  if (!(await verifyTurnstileSurface('login', loginMsg))) return;

  loginMsg.textContent = 'Authenticating...';
  loginMsg.className = 'text-xs font-medium text-blue-600';

  _studentAuthInProgress = true;
  try {
    await authSignIn({ email, password: pass });
    sessionStorage.setItem('cem_active_portal', 'student');
    toggleAdminDashboardView(false);
    loginMsg.textContent = 'Login successful!';
    loginMsg.className = 'text-xs font-medium text-emerald-600';
    clearStudentLogin();

    // Check profile completion (if user came from OAuth without roll number)
    const profile = await getMyProfile();
    if (!profile || !profile.roll_number) {
      openCompleteProfileModal();
    } else {
      switchStudentSub('dashboard');
    }

    setupRealtime({
      onEventsChange: () => {
        _cachedStudentEvents = null;
        if (!document.getElementById('studentWindow').classList.contains('hidden')) {
          renderStudentEvents(true);
        } else {
          _cachedAdminEvents = null;
          renderAdminDashboard();
        }
      },
      onRegsChange: () => {
        _cachedStudentEvents = null;
        if (!document.getElementById('studentWindow').classList.contains('hidden')) {
          renderStudentEvents(true);
          renderStudentMyRegistrations();
        } else {
          renderAdminStats();
          renderAdminEventSummaryTable();
          renderAdminAllRegistrationsList();
        }
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    let msg = err.message || 'Login failed.';
    if (msg.includes('Invalid login credentials')) {
      msg = 'Invalid email or password.';
    } else if (msg.includes('Email not confirmed')) {
      msg = 'Email not confirmed. Please check your inbox for the confirmation link.';
    }
    loginMsg.textContent = msg;
    loginMsg.className = 'text-xs font-medium text-rose-600';
  } finally {
    _studentAuthInProgress = false;
  }
}

function clearStudentLogin() {
  document.getElementById('loginEmail').value = '';
  document.getElementById('loginPass').value = '';
  document.getElementById('loginMsg').textContent = '';
}

async function handleGoogleSignIn() {
  try {
    sessionStorage.setItem('cem_active_portal', 'student');
    toggleAdminDashboardView(false);
    const res = await authSignInWithGoogle();
    if (!res) return;
    const profile = await getMyProfile();
    if (!profile || !profile.roll_number || !profile.roll_number.trim()) {
      openCompleteProfileModal();
    } else {
      switchStudentSub('dashboard');
    }
  } catch (err) {
    console.error('Google Sign-In Error:', err);
    showModal('Google Sign-In Failed', err.message || 'Could not initiate Google sign in.', 'error');
  }
}

async function handleStudentLogout() {
  sessionStorage.removeItem('cem_active_portal');
  clearPortalUIState();
  await authSignOut();
  switchStudentSub('login');
  toggleAdminDashboardView(false);
}

// Profile Completion Modal (for Google OAuth users without roll number)
function openCompleteProfileModal() {
  const modal = document.getElementById('completeProfileModal');
  if (modal) {
    _lastActiveElement = document.activeElement;
    modal.classList.remove('hidden');
    setTimeout(() => document.getElementById('cpFullName')?.focus(), 50);
  }
}

async function closeCompleteProfileModal() {
  const profile = await getMyProfile();
  if (!profile || !profile.roll_number || !profile.roll_number.trim()) {
    showModal('Profile Required', 'Please complete your student profile (name & roll number) to access events. Logging you out.', 'error');
    setTimeout(() => handleStudentLogout(), 1200);
    return;
  }
  const modal = document.getElementById('completeProfileModal');
  if (modal) modal.classList.add('hidden');
  if (_lastActiveElement && typeof _lastActiveElement.focus === 'function') {
    _lastActiveElement.focus();
    _lastActiveElement = null;
  }
}

async function handleSaveCompleteProfile() {
  const fullName = document.getElementById('cpFullName').value.trim();
  const rollNumber = document.getElementById('cpRollNumber').value.trim().toUpperCase();
  const msgEl = document.getElementById('cpMsg');

  if (!fullName || !rollNumber) {
    msgEl.textContent = 'Please fill out both your full name and roll number.';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  msgEl.textContent = 'Saving profile...';
  msgEl.className = 'text-xs font-medium text-blue-600';

  try {
    await updateMyProfile({ fullName, rollNumber });
    msgEl.textContent = 'Profile saved!';
    msgEl.className = 'text-xs font-medium text-emerald-600';
    setTimeout(() => {
      closeCompleteProfileModal();
      switchStudentSub('dashboard');
    }, 600);
  } catch (err) {
    console.error('Profile update error:', err);
    msgEl.textContent = (err.message || '').includes('roll_number_exists')
      ? 'This roll number is already registered to another student.'
      : (err.message || 'Could not update profile.');
    msgEl.className = 'text-xs font-medium text-rose-600';
  }
}

async function openProfileModal() {
  const modal = document.getElementById('editProfileModal');
  if (!modal) return;
  _lastActiveElement = document.activeElement;
  const user = await authGetUser();
  let profile = null;
  try {
    profile = await getMyProfile();
  } catch (err) {
    console.warn('openProfileModal load error:', err.message);
  }
  const emailEl = document.getElementById('profEmail');
  const roleEl = document.getElementById('profRole');
  const nameEl = document.getElementById('profFullName');
  const rollEl = document.getElementById('profRollNumber');
  const rollHintEl = document.getElementById('profRollHint');
  const dobEl = document.getElementById('profDob');
  const msgEl = document.getElementById('profMsg');

  if (emailEl) emailEl.textContent = profile?.email || user?.email || '';
  if (roleEl) roleEl.textContent = (profile?.role || 'student').toUpperCase();
  if (nameEl) nameEl.value = profile?.full_name || user?.displayName || '';
  if (rollEl) {
    const existingRoll = (profile?.roll_number || '').trim();
    rollEl.value = existingRoll;
    const lockRoll = Boolean(existingRoll) && (profile?.role !== 'admin');
    rollEl.disabled = lockRoll;
    if (lockRoll) {
      rollEl.classList.add('bg-slate-100', 'text-slate-500', 'cursor-not-allowed');
      rollEl.classList.remove('bg-slate-50');
      if (rollHintEl) rollHintEl.textContent = '🔒 Roll number is locked after registration. Contact Admin to change.';
    } else {
      rollEl.classList.remove('bg-slate-100', 'text-slate-500', 'cursor-not-allowed');
      rollEl.classList.add('bg-slate-50');
      if (rollHintEl) rollHintEl.textContent = 'Once saved, only an Admin can update your roll number.';
    }
  }
  if (dobEl) {
    dobEl.max = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    dobEl.value = profile?.dob || '';
  }
  if (msgEl) msgEl.textContent = '';

  modal.classList.remove('hidden');
  setTimeout(() => nameEl?.focus(), 50);
}

function closeProfileModal() {
  const modal = document.getElementById('editProfileModal');
  if (modal) modal.classList.add('hidden');
  if (_lastActiveElement && typeof _lastActiveElement.focus === 'function') {
    _lastActiveElement.focus();
    _lastActiveElement = null;
  }
}

async function handleSaveProfile() {
  const fullName = (document.getElementById('profFullName')?.value || '').trim();
  const rollNumber = (document.getElementById('profRollNumber')?.value || '').trim().toUpperCase();
  const dob = (document.getElementById('profDob')?.value || '').trim();
  const msgEl = document.getElementById('profMsg');
  const saveBtn = document.getElementById('btnSaveProfile');

  if (!fullName) {
    msgEl.textContent = 'Full name is required.';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }
  if (!rollNumber) {
    msgEl.textContent = 'Roll number is required.';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  msgEl.textContent = 'Saving profile...';
  msgEl.className = 'text-xs font-medium text-blue-600';
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving...'; }

  try {
    await updateMyProfile({ fullName, rollNumber, dob });
    const banner = document.getElementById('studentWelcomeBanner');
    if (banner) {
      banner.textContent = `Welcome, ${fullName} ${rollNumber ? '(' + rollNumber + ')' : ''}`;
    }
    const metaEl = document.getElementById('studentProfileMeta');
    if (metaEl) {
      metaEl.textContent = `DOB: ${dob || 'Not set'}`;
    }
    msgEl.textContent = 'Profile updated successfully!';
    msgEl.className = 'text-xs font-medium text-emerald-600';
    setTimeout(() => closeProfileModal(), 450);
  } catch (err) {
    console.error('Save profile error:', err);
    msgEl.textContent = (err.message || '').includes('roll_number_exists')
      ? 'This roll number is already registered to another student.'
      : (err.message || 'Could not update profile.');
    msgEl.className = 'text-xs font-medium text-rose-600';
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Changes'; }
  }
}

// Forgot Password Flow
function toggleForgotPasswordModal(show) {
  const modal = document.getElementById('forgotPasswordModal');
  if (!modal) return;
  if (show) {
    _lastActiveElement = document.activeElement;
    modal.classList.remove('hidden');
    document.getElementById('fpEmail').value = '';
    document.getElementById('fpMsg').textContent = '';
    setTimeout(() => {
      document.getElementById('fpEmail')?.focus();
      _renderVisibleTurnstileSurface('forgot_password');
    }, 50);
  } else {
    modal.classList.add('hidden');
    if (_lastActiveElement) {
      _lastActiveElement.focus();
      _lastActiveElement = null;
    }
  }
}

async function handleForgotPasswordSubmit() {
  const email = document.getElementById('fpEmail').value.trim().toLowerCase();
  const msgEl = document.getElementById('fpMsg');

  if (!email) {
    msgEl.textContent = 'Please enter your email address.';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  if (!(await verifyTurnstileSurface('forgot_password', msgEl))) return;

  msgEl.textContent = 'Sending password reset email...';
  msgEl.className = 'text-xs font-medium text-blue-600';

  try {
    await authSendPasswordReset(email);
    msgEl.textContent = 'Password reset link sent! Check your inbox.';
    msgEl.className = 'text-xs font-medium text-emerald-600';
    setTimeout(() => toggleForgotPasswordModal(false), 2000);
  } catch (err) {
    console.error('Password reset error:', err);
    msgEl.textContent = err.message || 'Failed to send reset link.';
    msgEl.className = 'text-xs font-medium text-rose-600';
  }
}

// Reset Password Modal
function openResetPasswordModal() {
  const modal = document.getElementById('resetPasswordModal');
  if (modal) {
    _lastActiveElement = document.activeElement;
    modal.classList.remove('hidden');
    document.getElementById('npNewPass').value = '';
    document.getElementById('npConfirmPass').value = '';
    document.getElementById('npMsg').textContent = '';
    setTimeout(() => document.getElementById('npNewPass')?.focus(), 50);
  }
}

function closeResetPasswordModal() {
  const modal = document.getElementById('resetPasswordModal');
  if (modal) {
    modal.classList.add('hidden');
    if (_lastActiveElement) {
      _lastActiveElement.focus();
      _lastActiveElement = null;
    }
  }
}

async function handleUpdatePasswordSubmit() {
  const p1 = document.getElementById('npNewPass').value;
  const p2 = document.getElementById('npConfirmPass').value;
  const msgEl = document.getElementById('npMsg');

  if (!p1 || p1.length < 6) {
    msgEl.textContent = 'Password must be at least 6 characters.';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }
  if (p1 !== p2) {
    msgEl.textContent = 'Passwords do not match.';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  msgEl.textContent = 'Updating password...';
  msgEl.className = 'text-xs font-medium text-blue-600';

  try {
    await authUpdatePassword(p1, _pendingResetOobCode);
    _pendingResetOobCode = null;
    msgEl.textContent = 'Password updated successfully!';
    msgEl.className = 'text-xs font-medium text-emerald-600';
    showModal('Password Changed', 'Your password has been successfully reset. You can now use your new password.', 'success');
    setTimeout(() => {
      closeResetPasswordModal();
      switchStudentSub('login');
    }, 1500);
  } catch (err) {
    console.error('Update password error:', err);
    msgEl.textContent = err.message || 'Could not update password.';
    msgEl.className = 'text-xs font-medium text-rose-600';
  }
}

// ============================================================================
// ADMIN AUTHENTICATION
// ============================================================================
async function handleAdminLogin() {
  const email = document.getElementById('adminEmail').value.trim().toLowerCase();
  const pass = document.getElementById('adminPass').value;
  const loginMsg = document.getElementById('adminLoginMsg');
  const loginBtn = document.querySelector('button[onclick="handleAdminLogin()"]');

  loginMsg.textContent = '';

  if (!email || !pass) {
    loginMsg.textContent = 'Please enter admin credentials.';
    loginMsg.className = 'text-xs font-medium text-rose-600';
    return;
  }

  if (!(await verifyTurnstileSurface('admin_login', loginMsg))) return;

  loginMsg.textContent = 'Verifying administrative clearance...';
  loginMsg.className = 'text-xs font-medium text-amber-600';
  if (loginBtn) { loginBtn.disabled = true; loginBtn.textContent = 'Verifying...'; }

  _adminAuthInProgress = true;
  try {
    await authSignIn({ email, password: pass });

    const profile = await getMyProfile();

    if (!profile || profile.role !== 'admin') {
      await authSignOut();
      loginMsg.textContent = 'Access denied: This account does not have administrator privileges.';
      loginMsg.className = 'text-xs font-medium text-rose-600';
      return;
    }

    sessionStorage.setItem('cem_active_portal', 'admin');
    switchStudentSub('login');
    loginMsg.textContent = 'Admin access granted!';
    loginMsg.className = 'text-xs font-medium text-emerald-600';
    setTimeout(() => {
      toggleAdminDashboardView(true);
      setupRealtime({
        onEventsChange: () => {
          _cachedStudentEvents = null;
          _cachedAdminEvents = null;
          if (!document.getElementById('studentWindow').classList.contains('hidden')) {
            renderStudentEvents(true);
          } else {
            renderAdminDashboard();
          }
        },
        onRegsChange: () => {
          _cachedStudentEvents = null;
          if (!document.getElementById('studentWindow').classList.contains('hidden')) {
            renderStudentEvents(true);
            renderStudentMyRegistrations();
          } else {
            _cachedAdminEvents = null;
            renderAdminEventsList();
            renderAdminStats();
            renderAdminEventSummaryTable();
            renderAdminAllRegistrationsList();
          }
        }
      });
    }, 300);
  } catch (err) {
    console.error('Admin login error:', err);
    let msg = err.message || 'Authentication failed.';
    if (msg.includes('auth/invalid-credential') || msg.includes('Invalid login credentials')) {
      msg = 'Invalid credentials. If this email was created with Google, click "Continue with Google" below.';
    }
    loginMsg.textContent = msg;
    loginMsg.className = 'text-xs font-medium text-rose-600';
  } finally {
    _adminAuthInProgress = false;
    if (loginBtn) { loginBtn.disabled = false; loginBtn.textContent = 'Login as Admin'; }
  }
}

async function handleAdminGoogleSignIn() {
  const loginMsg = document.getElementById('adminLoginMsg');
  loginMsg.textContent = 'Authenticating with Google...';
  loginMsg.className = 'text-xs font-medium text-amber-600';
  _adminAuthInProgress = true;
  try {
    const result = await authSignInWithGoogle();
    if (!result) {
      loginMsg.textContent = 'Google sign-in cancelled.';
      loginMsg.className = 'text-xs font-medium text-slate-500';
      return;
    }
    const user = (result && result.user) ? result.user : firebase.auth().currentUser;
    if (!user) throw new Error('No user returned from Google sign in.');

    const profile = await getMyProfile();

    if (!profile || profile.role !== 'admin') {
      await authSignOut();
      loginMsg.textContent = 'Access denied: Google account ' + (user.email || '') + ' does not have administrator privileges.';
      loginMsg.className = 'text-xs font-medium text-rose-600';
      return;
    }

    sessionStorage.setItem('cem_active_portal', 'admin');
    switchStudentSub('login');
    loginMsg.textContent = 'Admin access granted!';
    loginMsg.className = 'text-xs font-medium text-emerald-600';
    setTimeout(() => toggleAdminDashboardView(true), 300);
  } catch (err) {
    console.error('Admin Google sign-in error:', err);
    loginMsg.textContent = err.message || 'Google sign-in failed.';
    loginMsg.className = 'text-xs font-medium text-rose-600';
  } finally {
    _adminAuthInProgress = false;
  }
}

function clearAdminLogin(preserveMsg = false) {
  document.getElementById('adminEmail').value = '';
  document.getElementById('adminPass').value = '';
  if (!preserveMsg) document.getElementById('adminLoginMsg').textContent = '';
}

async function handleAdminLogout() {
  stopCameraScanner();
  sessionStorage.removeItem('cem_active_portal');
  clearPortalUIState();
  await authSignOut();
  toggleAdminDashboardView(false);
  switchStudentSub('login');
}

// ============================================================================
// STUDENT DASHBOARD: EVENTS & REGISTRATIONS
// ============================================================================
async function renderStudentDashboard() {
  const user = await authGetUser();
  let profile = null;
  try {
    profile = await getMyProfile();
  } catch (e) {
    console.warn('renderStudentDashboard profile load warning:', e.message);
  }

  if (profile) {
    document.getElementById('studentWelcomeBanner').textContent = `Welcome, ${profile.full_name || 'Student'} ${profile.roll_number ? '(' + profile.roll_number + ')' : ''}`;
    const metaEl = document.getElementById('studentProfileMeta');
    if (metaEl) metaEl.textContent = `DOB: ${profile.dob || 'Not set'}`;
  }
  if (user) {
    document.getElementById('studentEmailBanner').textContent = user.email;
  }

  await Promise.all([
    renderStudentEvents(),
    renderStudentMyRegistrations()
  ]);
}

const debouncedStudentSearch = debounce((val) => {
  studentSearchQuery = (val || '').toLowerCase().trim();
  renderStudentEvents(false);
}, 300);

async function renderStudentEvents(forceReload = false) {
  const seq = ++_studentEventsRenderSeq;
  const container = document.getElementById('studentEventsList');
  const countBadge = document.getElementById('eventCountBadge');
  if (forceReload || !_cachedStudentEvents) {
    renderSkeletonCards(container, 2);
  }

  try {
    if (forceReload || !_cachedStudentEvents) {
      _cachedStudentEvents = await apiFetchEventsWithCounts();
    }
    if (seq !== _studentEventsRenderSeq) return;
    const events = _cachedStudentEvents || [];
    let filtered = events;
    if (studentSearchQuery) {
      filtered = events.filter(e =>
        e.title.toLowerCase().includes(studentSearchQuery) ||
        (e.venue || '').toLowerCase().includes(studentSearchQuery) ||
        (e.description || '').toLowerCase().includes(studentSearchQuery)
      );
    }

    countBadge.textContent = `${filtered.length} Events`;
    container.innerHTML = '';

    if (filtered.length === 0) {
      container.innerHTML = '<div class="text-center py-10 text-slate-400 text-xs">No matching events found.</div>';
      return;
    }

    filtered.forEach(ev => {
      const isRegistered = !!ev.my_entry_code;
      const isExpired = !!ev.is_expired;
      const isFull = !!ev.is_full;
      const seatsLeft = ev.seats_left !== undefined ? ev.seats_left : Math.max(0, ev.capacity - (ev.registered || 0));

      const card = document.createElement('div');
      card.className = 'p-4 rounded-xl border border-slate-200 bg-white hover:border-blue-300 transition-all shadow-sm flex flex-col justify-between gap-3';

      card.innerHTML = `
        <div>
          <div class="flex items-start justify-between gap-2">
            <h4 class="text-sm font-bold text-slate-900">${escapeHtml(ev.title)}</h4>
            ${isRegistered
              ? '<span class="text-[11px] font-semibold bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-full shrink-0">Registered</span>'
              : (isExpired
                ? '<span class="text-[11px] font-semibold bg-slate-100 text-slate-600 px-2.5 py-0.5 rounded-full shrink-0">Registration Closed</span>'
                : (isFull
                  ? '<span class="text-[11px] font-semibold bg-rose-100 text-rose-700 px-2.5 py-0.5 rounded-full shrink-0">Event Full</span>'
                  : `<span class="text-[11px] font-semibold bg-blue-100 text-blue-800 px-2.5 py-0.5 rounded-full shrink-0">${seatsLeft} seats left</span>`))
            }
          </div>
          <p class="text-xs text-slate-500 mt-1 line-clamp-2">${escapeHtml(ev.description || 'No description provided.')}</p>
          <div class="flex items-center gap-3 mt-3 text-[11px] text-slate-500 flex-wrap">
            <span>📅 ${escapeHtml(ev.date || 'TBD')}</span>
            <span>⏰ ${escapeHtml(ev.time || 'TBD')}</span>
            <span>📍 ${escapeHtml(ev.venue || 'Campus')}</span>
            <span>👥 Capacity: ${escapeHtml(ev.capacity)}</span>
          </div>
        </div>
        <div class="pt-2 border-t border-slate-100 flex items-center justify-between">
          <div class="text-xs font-medium text-slate-600">
            ${isRegistered
              ? `<span class="text-emerald-700 font-mono font-bold">Pass: ${escapeHtml(ev.my_entry_code)}</span>`
              : (isExpired
                ? '<span class="text-slate-500">Event date/time passed</span>'
                : (isFull ? '<span class="text-rose-600">No seats remaining</span>' : '<span class="text-slate-500">Free Registration</span>'))}
          </div>
          <div>
            ${isRegistered
              ? '<button disabled class="px-3 py-1.5 bg-slate-100 text-slate-400 font-semibold rounded-lg text-xs cursor-not-allowed">Registered</button>'
              : (isExpired
                ? '<button disabled class="px-3 py-1.5 bg-slate-100 text-slate-400 font-semibold rounded-lg text-xs cursor-not-allowed">Closed</button>'
                : (isFull
                  ? '<button disabled class="px-3 py-1.5 bg-slate-100 text-slate-400 font-semibold rounded-lg text-xs cursor-not-allowed">Full</button>'
                  : `<button onclick="handleStudentRegisterForEvent('${ev.id}', this)" class="px-4 py-1.5 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg text-xs transition-all shadow-sm">Register</button>`))
            }
          </div>
        </div>
      `;
      container.appendChild(card);
    });
  } catch (err) {
    console.error('Fetch events error:', err);
    container.innerHTML = `<div class="p-4 text-xs text-rose-600 bg-rose-50 rounded-xl">Failed to load events: ${escapeHtml(err.message)}</div>`;
  }
}

async function handleStudentRegisterForEvent(eventId, btn = null) {
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Registering...';
    btn.classList.add('opacity-75', 'cursor-not-allowed');
  }
  try {
    const entryCode = await apiRegisterForEvent(eventId);
    showModal('Registration Confirmed! 🎉', `You have successfully registered for the event. Your unique gate entry code is: ${entryCode}. You can find your pass and QR code in "My Registrations".`, 'success');
    _cachedStudentEvents = null;
    await Promise.all([
      renderStudentEvents(true),
      renderStudentMyRegistrations()
    ]);
  } catch (err) {
    console.error('Registration error:', err);
    let msg = err.message || 'Registration failed.';
    if (msg.includes('ALREADY_REGISTERED')) {
      msg = 'You are already registered for this event.';
    } else if (msg.includes('EVENT_EXPIRED')) {
      msg = 'Registration is closed for this event as the event date/time has passed.';
    } else if (msg.includes('EVENT_FULL')) {
      msg = 'Sorry! This event has just reached maximum capacity.';
    }
    showModal('Registration Notice', msg, 'error');
    renderStudentEvents(true);
  }
}

async function renderStudentMyRegistrations() {
  const seq = ++_regsRenderSeq;
  const container = document.getElementById('studentMyRegsList');
  const countBadge = document.getElementById('regCountBadge');
  renderSkeletonCards(container, 1);

  try {
    const regs = await apiGetMyRegistrations();
    if (seq !== _regsRenderSeq) return;

    if (regs.length === 0) {
      countBadge.textContent = '0 Passes';
      container.innerHTML = '<div class="text-center py-10 text-slate-400 text-xs">You have not registered for any events yet.</div>';
      return;
    }

    // Batch fetch event details
    const uniqueIds = [...new Set(regs.map(r => r.event_id).filter(id => !!id))];
    const eventObjects = await Promise.all(uniqueIds.map(id => apiFetchEventById(id)));
    if (seq !== _regsRenderSeq) return;

    const eventMap = {};
    uniqueIds.forEach((id, i) => {
      eventMap[id] = eventObjects[i] || null;
    });

    countBadge.textContent = `${regs.length} Passes`;
    container.innerHTML = '';

    for (let i = 0; i < regs.length; i++) {
      const r = regs[i];
      const event = (r.event_id && eventMap[r.event_id]) ? eventMap[r.event_id] : null;
      const title = event?.title || (r.event_id ? `Event (${r.event_id})` : 'College Event Pass');
      const date = event?.date || 'Registered Event';
      const venue = event?.venue || 'Campus';
      const isEntered = !!r.entered;
      const code = r.entry_code || (r.id ? 'PASS-' + r.id.substring(0, 6).toUpperCase() : `PASS-${i+1}`);
      const qrId = `qr_pass_${i}_${code}`;

      const card = document.createElement('div');
      card.className = 'p-4 rounded-xl border border-slate-200 bg-white shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4';

      card.innerHTML = `
        <div class="flex-grow space-y-1">
          <div class="flex items-center gap-2">
            <h4 class="text-sm font-bold text-slate-900">${escapeHtml(title)}</h4>
            ${isEntered
              ? '<span class="text-[10px] font-bold bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded-full">Entered</span>'
              : '<span class="text-[10px] font-bold bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full">Pending</span>'
            }
          </div>
          <div class="text-xs text-slate-500">
            <span>📅 ${escapeHtml(date)}</span> • <span>📍 ${escapeHtml(venue)}</span>
          </div>
          <div class="text-xs font-mono font-bold text-blue-600 mt-1">
            ENTRY CODE: <span class="bg-blue-50 px-2 py-1 rounded border border-blue-200 text-blue-700 text-xs font-bold">${escapeHtml(code)}</span>
          </div>
        </div>
        <div class="flex flex-col items-center justify-center p-2 bg-slate-50 rounded-xl border border-slate-200 shrink-0">
          <div id="${qrId}" class="w-[84px] h-[84px] flex items-center justify-center bg-white p-1 rounded-lg"></div>
          <span class="text-[9px] text-slate-400 font-mono mt-1">Gate Pass QR</span>
        </div>
      `;
      container.appendChild(card);

      // Render QR code reliably
      renderQrCodeSafely(qrId, code);
    }
  } catch (err) {
    console.error('Fetch registrations error:', err);
    container.innerHTML = `<div class="p-4 text-xs text-rose-600 bg-rose-50 rounded-xl">Failed to load passes: ${escapeHtml(err.message)}</div>`;
  }
}

// ============================================================================
// ADMIN DASHBOARD & CONTROLS
// ============================================================================
async function renderAdminDashboard() {
  try {
    // Single consolidated unfiltered fetch; search filtering runs locally without distorting analytics
    const [events, regs, profiles] = await Promise.all([
      apiFetchEventsAdmin(''),
      apiGetAllRegistrationsAdmin(),
      apiGetAllProfilesAdmin()
    ]);
    _cachedAdminEvents = events;
    _cachedAdminUsers = profiles;
    await Promise.all([
      renderAdminEventsList(events, regs),
      renderAdminStats(events, regs),
      renderAdminEventSummaryTable(events, regs),
      renderAdminAllRegistrationsList(regs, profiles, events),
      renderAdminUsersList(profiles)
    ]);
  } catch (err) {
    console.error('Render admin dashboard error:', err);
  }
}

const debouncedAdminSearch = debounce((val) => {
  adminSearchQuery = (val || '').toLowerCase().trim();
  renderAdminEventsList();
}, 300);

async function renderAdminEventsList(preloadedEvents = null, preloadedRegs = null) {
  const seq = ++_adminEventsRenderSeq;
  const container = document.getElementById('adminEventsList');
  if (!preloadedEvents && !_cachedAdminEvents) renderSkeletonCards(container, 2);

  try {
    let regs = preloadedRegs;
    if (preloadedEvents !== null) {
      _cachedAdminEvents = preloadedEvents;
      if (regs === null) regs = await apiGetAllRegistrationsAdmin();
    } else {
      const [evList, regList] = await Promise.all([
        _cachedAdminEvents ? Promise.resolve(_cachedAdminEvents) : apiFetchEventsAdmin(''),
        regs !== null ? Promise.resolve(regs) : apiGetAllRegistrationsAdmin()
      ]);
      _cachedAdminEvents = evList;
      regs = regList;
    }
    if (seq !== _adminEventsRenderSeq) return;

    const regCountMap = {};
    (regs || []).forEach(r => {
      const k = r.event_id || r.eventId;
      if (k) regCountMap[k] = (regCountMap[k] || 0) + 1;
    });

    const allEvents = _cachedAdminEvents || [];
    const events = adminSearchQuery
      ? allEvents.filter(ev =>
          ev.title.toLowerCase().includes(adminSearchQuery) ||
          (ev.venue || '').toLowerCase().includes(adminSearchQuery) ||
          (ev.description || '').toLowerCase().includes(adminSearchQuery)
        )
      : allEvents;
    container.innerHTML = '';

    if (events.length === 0) {
      container.innerHTML = '<div class="text-center py-10 text-slate-400 text-xs">No events found.</div>';
      return;
    }

    events.forEach(ev => {
      const regCount = regCountMap[ev.id] !== undefined ? regCountMap[ev.id] : (ev.registeredCount || 0);
      const capacity = ev.capacity || 0;
      const seatsLeft = Math.max(0, capacity - regCount);
      const seatBadgeClass = seatsLeft === 0
        ? 'bg-rose-50 text-rose-700 border border-rose-200'
        : 'bg-emerald-50 text-emerald-700 border border-emerald-200';
      const card = document.createElement('div');
      card.className = 'p-3.5 rounded-xl border border-slate-200 bg-white hover:border-slate-300 transition-all flex flex-col justify-between gap-2.5';
      card.innerHTML = `
        <div>
          <div class="flex items-start justify-between gap-2">
            <h4 class="text-xs font-bold text-slate-900">${escapeHtml(ev.title)}</h4>
            <span class="text-[10px] font-semibold bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full shrink-0">${regCount} / ${escapeHtml(capacity)} Reg</span>
          </div>
          <div class="text-[11px] text-slate-500 mt-1 flex items-center gap-2 flex-wrap">
            <span>📅 ${escapeHtml(ev.date)}</span>
            <span>📍 ${escapeHtml(ev.venue || 'N/A')}</span>
            <span class="text-[10px] font-semibold px-2 py-0.5 rounded-full ${seatBadgeClass}">${seatsLeft === 0 ? 'Full (0 left)' : seatsLeft + ' seats left'}</span>
          </div>
        </div>
        <div class="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
          <button type="button" class="btn-export-csv text-[11px] text-blue-600 hover:text-blue-800 font-semibold flex items-center gap-1">
            📥 Export CSV
          </button>
          <div class="flex items-center gap-1.5">
            <button onclick="openEditEventModal('${ev.id}')" class="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-[11px] font-medium transition-all">
              Edit
            </button>
            <button onclick="handleDeleteEvent('${ev.id}')" class="px-2.5 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded-lg text-[11px] font-medium transition-all">
              Delete
            </button>
          </div>
        </div>
      `;
      const exportBtn = card.querySelector('.btn-export-csv');
      if (exportBtn) {
        exportBtn.addEventListener('click', () => exportEventCsv(ev.id, ev.title));
      }
      container.appendChild(card);
    });
  } catch (err) {
    console.error('Fetch admin events error:', err);
    container.innerHTML = `<div class="p-3 text-xs text-rose-600">Error loading events: ${escapeHtml(err.message)}</div>`;
  }
}

async function handleCreateEvent() {
  const submitBtn = document.querySelector('button[onclick="handleCreateEvent()"]');
  const title = document.getElementById('evTitle').value.trim();
  const date = document.getElementById('evDate').value;
  const time = document.getElementById('evTime').value;
  const venue = document.getElementById('evVenue').value.trim();
  const desc = document.getElementById('evDesc').value.trim();
  const capRaw = document.getElementById('evCapacity')?.value?.trim();
  const msgEl = document.getElementById('eventMsg');

  if (!title || !date || !venue) {
    msgEl.textContent = 'Please provide event title, date, and venue.';
    msgEl.className = 'mt-2 text-xs font-medium text-rose-600';
    return;
  }

  if (!capRaw || !/^\d+$/.test(capRaw)) {
    msgEl.textContent = 'Event capacity must be a valid whole number (no fractions or decimals).';
    msgEl.className = 'mt-2 text-xs font-medium text-rose-600';
    return;
  }
  const cap = parseInt(capRaw, 10);
  if (cap <= 0 || cap > 100000) {
    msgEl.textContent = 'Event capacity must be greater than 0 (maximum 100,000).';
    msgEl.className = 'mt-2 text-xs font-medium text-rose-600';
    return;
  }

  if (isEventExpired(date, time)) {
    msgEl.textContent = 'Event date/time cannot be in the past (IST).';
    msgEl.className = 'mt-2 text-xs font-medium text-rose-600';
    return;
  }

  msgEl.textContent = 'Publishing event...';
  msgEl.className = 'mt-2 text-xs font-medium text-blue-600';

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Publishing...';
  }
  try {
    await apiCreateEvent({ title, date, time, venue, description: desc, capacity: cap });
    clearEventForm(true);
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Publish Event';
    }
    await renderAdminDashboard();
    msgEl.textContent = 'Event published successfully!';
    msgEl.className = 'mt-2 text-xs font-medium text-emerald-600';
  } catch (err) {
    console.error('Create event error:', err);
    msgEl.textContent = err.message || 'Failed to create event.';
    msgEl.className = 'mt-2 text-xs font-medium text-rose-600';
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Publish Event';
    }
  }
}

function clearEventForm(preserveMsg = false) {
  document.getElementById('evTitle').value = '';
  document.getElementById('evDate').value = '';
  document.getElementById('evTime').value = '';
  document.getElementById('evVenue').value = '';
  document.getElementById('evDesc').value = '';
  if (document.getElementById('evCapacity')) {
    document.getElementById('evCapacity').value = '100';
  }
  if (!preserveMsg) document.getElementById('eventMsg').textContent = '';
}

// Edit Event Modal
async function openEditEventModal(id) {
  try {
    const event = await apiFetchEventById(id, true);
    if (!event) {
      showModal('Not Found', 'Event could not be loaded.', 'error');
      return;
    }
    _lastActiveElement = document.activeElement;
    document.getElementById('editEvId').value = event.id;
    document.getElementById('editEvTitle').value = event.title;
    document.getElementById('editEvDate').value = event.date;
    document.getElementById('editEvTime').value = event.time || '';
    document.getElementById('editEvVenue').value = event.venue || '';
    document.getElementById('editEvCapacity').value = event.capacity;
    document.getElementById('editEvDesc').value = event.description || '';
    document.getElementById('editEvMsg').textContent = '';
    document.getElementById('editEventModal').classList.remove('hidden');
    setTimeout(() => document.getElementById('editEvTitle')?.focus(), 50);
  } catch (err) {
    console.error('Open edit event modal error:', err);
    showModal('Load Error', 'Could not load event details. Please retry.', 'error');
  }
}

function closeEditEventModal() {
  document.getElementById('editEventModal').classList.add('hidden');
  if (_lastActiveElement && typeof _lastActiveElement.focus === 'function') {
    _lastActiveElement.focus();
    _lastActiveElement = null;
  }
}

async function handleSaveEditEvent() {
  const id = document.getElementById('editEvId').value;
  const title = document.getElementById('editEvTitle').value.trim();
  const date = document.getElementById('editEvDate').value;
  const time = document.getElementById('editEvTime').value;
  const venue = document.getElementById('editEvVenue').value.trim();
  const capRaw = document.getElementById('editEvCapacity')?.value?.trim();
  const desc = document.getElementById('editEvDesc').value.trim();
  const msgEl = document.getElementById('editEvMsg');

  if (!title || !date || !venue) {
    msgEl.textContent = 'Please fill all required fields properly.';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  if (isEventExpired(date, time)) {
    msgEl.textContent = 'Event date/time cannot be in the past (IST).';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  if (!capRaw || !/^\d+$/.test(capRaw)) {
    msgEl.textContent = 'Capacity must be a valid whole number (no fractions or decimals).';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }
  const capacity = parseInt(capRaw, 10);
  if (capacity <= 0 || capacity > 100000) {
    msgEl.textContent = 'Capacity must be greater than 0 (maximum 100,000).';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  const currentEv = await apiFetchEventById(id, true);
  const confirmedCount = currentEv?.registeredCount || 0;
  if (capacity < confirmedCount) {
    msgEl.textContent = `Capacity cannot be lower than confirmed bookings (${confirmedCount}).`;
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  msgEl.textContent = 'Updating event...';
  msgEl.className = 'text-xs font-medium text-blue-600';

  try {
    await apiUpdateEvent(id, { title, date, time, venue, description: desc, capacity });
    msgEl.textContent = 'Saved!';
    msgEl.className = 'text-xs font-medium text-emerald-600';
    setTimeout(() => {
      closeEditEventModal();
      renderAdminDashboard();
    }, 600);
  } catch (err) {
    console.error('Update event error:', err);
    msgEl.textContent = err.message || 'Failed to update event.';
    msgEl.className = 'text-xs font-medium text-rose-600';
  }
}

async function handleDeleteEvent(id) {
  const confirmed = confirm('Are you sure you want to delete this event? All student registrations will be permanently deleted.');
  if (!confirmed) return;

  try {
    await apiDeleteEvent(id);
    await renderAdminDashboard();
  } catch (err) {
    console.error('Delete event error:', err);
    showModal('Delete Failed', err.message || 'Could not delete event.', 'error');
  }
}

// ============================================================================
// GATE ENTRY CODE VERIFICATION & CAMERA SCANNER
// ============================================================================
async function handleVerifyEntryCode(codeOverride = null) {
  const inputEl = document.getElementById('entryCodeInput');
  const code = (codeOverride || inputEl.value).trim().toUpperCase();
  const resultContainer = document.getElementById('entryVerificationResult');
  const msgEl = document.getElementById('entryMsg');

  if (!code) {
    msgEl.textContent = 'Please enter or scan an entry code.';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  msgEl.textContent = 'Verifying with database...';
  msgEl.className = 'text-xs font-medium text-amber-600';

  try {
    const attendee = await apiVerifyEntry(code);
    if (!attendee) {
      currentVerifiedAttendee = null;
      msgEl.textContent = 'INVALID_CODE: No registration found matching this code.';
      msgEl.className = 'text-xs font-medium text-rose-600';
      resultContainer.innerHTML = `
        <div class="p-4 rounded-xl border border-rose-200 bg-rose-50 text-center space-y-1">
          <div class="text-rose-700 font-bold text-xs uppercase">❌ Verification Failed</div>
          <div class="text-rose-600 text-xs">Invalid or unrecognized entry code: <b class="font-mono">${escapeHtml(code)}</b></div>
        </div>
      `;
      return;
    }

    currentVerifiedAttendee = attendee;
    const isEntered = !!attendee.entered;
    msgEl.textContent = isEntered ? 'Attendee already admitted.' : 'Valid entry pass detected!';
    msgEl.className = isEntered ? 'text-xs font-medium text-amber-600' : 'text-xs font-medium text-emerald-600';

    resultContainer.innerHTML = `
      <div class="p-4 rounded-xl border ${isEntered ? 'border-amber-300 bg-amber-50/50' : 'border-emerald-300 bg-emerald-50/50'} space-y-3">
        <div class="flex items-start justify-between">
          <div>
            <h4 class="text-sm font-bold text-slate-900">${escapeHtml(attendee.full_name || 'Student')}</h4>
            <div class="text-xs font-mono text-slate-600 font-semibold">${escapeHtml(attendee.roll_number || 'No Roll')} • ${escapeHtml(attendee.email)}</div>
          </div>
          ${isEntered
            ? '<span class="px-2.5 py-1 bg-amber-200 text-amber-900 text-[11px] font-bold rounded-full">ALREADY ENTERED</span>'
            : '<span class="px-2.5 py-1 bg-emerald-200 text-emerald-900 text-[11px] font-bold rounded-full">VERIFIED PASS</span>'
          }
        </div>
        <div class="text-xs text-slate-600 space-y-0.5 pt-2 border-t border-slate-200/60">
          <div><b>Event:</b> ${escapeHtml(attendee.event_title)}</div>
          <div><b>Venue:</b> ${escapeHtml(attendee.event_venue || 'Main Hall')} · <b>Date:</b> ${escapeHtml(attendee.event_date)}</div>
          ${isEntered ? `<div class="text-amber-800 font-semibold pt-1">⚠️ Admitted at: ${attendee.entered_at ? new Date(attendee.entered_at).toLocaleTimeString() : 'Recorded'}</div>` : ''}
        </div>
        ${!isEntered ? `
          <div class="pt-2">
            <button id="btnAdmitAttendeeSubmit" class="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold transition-all shadow-md">
              ✓ Mark ENTERED (Grant Gate Access)
            </button>
          </div>
        ` : ''}
      </div>
    `;

    if (!isEntered) {
      const admitBtn = resultContainer.querySelector('#btnAdmitAttendeeSubmit');
      if (admitBtn) {
        admitBtn.addEventListener('click', () => handleMarkAttendeeEntered(attendee.entry_code));
      }
    }
  } catch (err) {
    console.error('Verify entry error:', err);
    msgEl.textContent = err.message || 'Verification failed.';
    msgEl.className = 'text-xs font-medium text-rose-600';
  }
}

async function handleMarkAttendeeEntered(code) {
  const msgEl = document.getElementById('entryMsg');
  msgEl.textContent = 'Processing gate admission...';
  msgEl.className = 'text-xs font-medium text-blue-600';

  try {
    const res = await apiMarkEntered(code);
    if (!res.ok) {
      if (res.error === 'ALREADY_ENTERED') {
        showModal('Second Scan Blocked', 'ALREADY_ENTERED: This ticket has already been used for gate entry. Multiple admissions with the same pass are strictly prevented.', 'error');
      } else {
        showModal('Gate Error', res.error || 'Could not validate admission.', 'error');
      }
      handleVerifyEntryCode(code);
      return;
    }

    showModal('Access Granted ✅', `Attendee successfully marked as ENTERED for this event!`, 'success');
    await handleVerifyEntryCode(code);
    await Promise.all([
      renderAdminStats(),
      renderAdminEventSummaryTable(),
      renderAdminAllRegistrationsList()
    ]);
  } catch (err) {
    console.error('Mark entered error:', err);
    showModal('System Error', err.message || 'Could not record admission.', 'error');
  }
}

function clearEntryVerification() {
  document.getElementById('entryCodeInput').value = '';
  document.getElementById('entryMsg').textContent = 'Ready for verification';
  document.getElementById('entryMsg').className = 'font-medium text-slate-500';
  document.getElementById('entryVerificationResult').innerHTML = `
    <div class="text-center py-6 text-slate-400 text-xs border-2 border-dashed border-slate-200 rounded-xl">
      Enter a student entry code above and click verify to check participant status and grant hall access.
    </div>
  `;
}

// Camera Scanner with html5-qrcode
async function toggleCameraScanner() {
  const container = document.getElementById('qrScannerContainer');
  const btn = document.getElementById('btnToggleScanner');

  if (isScannerActive || _cameraStarting) {
    stopCameraScanner();
    return;
  }

  container.classList.remove('hidden');
  btn.textContent = '⏳ Starting Camera...';
  btn.className = 'px-3 py-2.5 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5';
  _cameraStarting = true;
  _cameraCancelled = false;

  if (!window.Html5Qrcode) {
    try {
      await loadScript('https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js');
    } catch (err) {
      _cameraStarting = false;
      showModal('Scanner Error', 'Failed to load camera scanner library. Please check your network.', 'error');
      stopCameraScanner();
      return;
    }
  }

  if (_cameraCancelled) {
    _cameraStarting = false;
    stopCameraScanner();
    return;
  }

  try {
    html5QrScanner = new Html5Qrcode('qrReader');
    await html5QrScanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 220, height: 220 } },
      (decodedText) => {
        stopCameraScanner();
        document.getElementById('entryCodeInput').value = decodedText.trim().toUpperCase();
        handleVerifyEntryCode(decodedText.trim().toUpperCase());
      },
      () => {}
    );

    _cameraStarting = false;
    if (_cameraCancelled) {
      stopCameraScanner();
      return;
    }

    isScannerActive = true;
    btn.textContent = '⏹️ Stop Camera';
    btn.className = 'px-3 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5';
  } catch (err) {
    _cameraStarting = false;
    if (!_cameraCancelled) {
      console.error('Camera start error:', err);
      showModal('Camera Access Denied', 'Camera permission was denied or camera is unavailable. Please check your browser camera settings or type the entry code manually.', 'error');
    }
    stopCameraScanner();
  }
}

function stopCameraScanner() {
  _cameraCancelled = true;
  _cameraStarting = false;
  const container = document.getElementById('qrScannerContainer');
  const btn = document.getElementById('btnToggleScanner');

  if (html5QrScanner) {
    const scanner = html5QrScanner;
    html5QrScanner = null;
    try {
      if (scanner.isScanning) {
        scanner.stop().then(() => scanner.clear()).catch(e => console.warn(e));
      } else {
        scanner.clear();
      }
    } catch (e) {
      console.warn(e);
    }
  }

  // Explicitly close any active media tracks in video elements
  const videoEl = document.querySelector('#qrReader video');
  if (videoEl && videoEl.srcObject) {
    try {
      videoEl.srcObject.getTracks().forEach(t => t.stop());
    } catch (e) {}
    videoEl.srcObject = null;
  }

  isScannerActive = false;
  if (container) container.classList.add('hidden');
  if (btn) {
    btn.textContent = '📷 Scan QR';
    btn.className = 'px-3 py-2.5 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5';
  }
}

// ============================================================================
// ADMIN ANALYTICS, PIE CHART, PER-EVENT TABLE & AUDIT LOG
// ============================================================================
async function renderAdminStats(preloadedEvents = null, preloadedRegs = null) {
  const pillsContainer = document.getElementById('adminStatsPills');
  try {
    const [events, regs] = (preloadedEvents !== null && preloadedRegs !== null)
      ? [preloadedEvents, preloadedRegs]
      : await Promise.all([apiFetchEventsAdmin(), apiGetAllRegistrationsAdmin()]);

    const totalEvents = events.length;
    const totalRegs = regs.length;
    const totalEntered = regs.filter(r => r.entered).length;
    const pendingEntered = totalRegs - totalEntered;

    pillsContainer.innerHTML = `
      <div class="p-3 bg-slate-50 rounded-xl border border-slate-200/80 text-center">
        <div class="text-[10px] text-slate-500 uppercase font-bold">Total Regs</div>
        <div class="text-base font-bold text-slate-900">${totalRegs}</div>
      </div>
      <div class="p-3 bg-emerald-50 rounded-xl border border-emerald-200/80 text-center">
        <div class="text-[10px] text-emerald-600 uppercase font-bold">Entered</div>
        <div class="text-base font-bold text-emerald-700">${totalEntered}</div>
      </div>
      <div class="p-3 bg-amber-50 rounded-xl border border-amber-200/80 text-center">
        <div class="text-[10px] text-amber-600 uppercase font-bold">Pending</div>
        <div class="text-base font-bold text-amber-700">${pendingEntered}</div>
      </div>
    `;

    const canvas = document.getElementById('attendancePieChart');
    if (!canvas) return;
    if (!window.Chart) {
      await loadScript('https://cdn.jsdelivr.net/npm/chart.js@4.4.2/dist/chart.umd.min.js');
    }
    if (!window.Chart) return;
    const ctx = canvas.getContext('2d');
    if (attendanceChartInstance) {
      attendanceChartInstance.destroy();
    }

    attendanceChartInstance = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: ['Entered Hall', 'Pending Entry'],
        datasets: [{
          data: [totalEntered, pendingEntered],
          backgroundColor: ['#10b981', '#f59e0b'],
          borderWidth: 2,
          borderColor: '#ffffff'
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'bottom',
            labels: { boxWidth: 12, font: { size: 11, family: 'Inter' } }
          }
        }
      }
    });
  } catch (err) {
    console.error('Render admin stats error:', err);
  }
}

async function renderAdminEventSummaryTable(preloadedEvents = null, preloadedRegs = null) {
  const tbody = document.getElementById('adminEventSummaryTableBody');
  try {
    const [events, regs] = (preloadedEvents !== null && preloadedRegs !== null)
      ? [preloadedEvents, preloadedRegs]
      : await Promise.all([apiFetchEventsAdmin(), apiGetAllRegistrationsAdmin()]);

    tbody.innerHTML = '';
    if (events.length === 0 && regs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="text-center py-6 text-slate-400">No events created yet</td></tr>';
      return;
    }

    const activeEventIds = new Set(events.map(ev => ev.id));
    const orphanedRegs = regs.filter(r => !activeEventIds.has(r.event_id));

    events.forEach(ev => {
      const evRegs = regs.filter(r => r.event_id === ev.id);
      const regCount = evRegs.length;
      const capacity = ev.capacity || 0;
      const seatsLeft = Math.max(0, capacity - regCount);
      const enteredCount = evRegs.filter(r => r.entered).length;

      const tr = document.createElement('tr');
      tr.className = 'hover:bg-slate-50/80';
      tr.innerHTML = `
        <td class="p-2.5 font-medium text-slate-900">${escapeHtml(ev.title)}</td>
        <td class="p-2.5 text-center font-semibold text-blue-600">${regCount} / ${escapeHtml(capacity)}</td>
        <td class="p-2.5 text-center font-semibold ${seatsLeft === 0 ? 'text-rose-600' : 'text-slate-700'}">${seatsLeft === 0 ? '0 (Full)' : seatsLeft}</td>
        <td class="p-2.5 text-center font-semibold text-emerald-600">${enteredCount}</td>
      `;
      tbody.appendChild(tr);
    });

    if (orphanedRegs.length > 0) {
      const orphanEntered = orphanedRegs.filter(r => r.entered).length;
      const tr = document.createElement('tr');
      tr.className = 'hover:bg-slate-50/80 bg-slate-50/50 text-slate-500';
      tr.innerHTML = `
        <td class="p-2.5 font-medium italic text-slate-600">📦 Archived / Deleted Events</td>
        <td class="p-2.5 text-center font-semibold text-slate-700">${orphanedRegs.length}</td>
        <td class="p-2.5 text-center text-slate-400">—</td>
        <td class="p-2.5 text-center font-semibold text-emerald-700">${orphanEntered}</td>
      `;
      tbody.appendChild(tr);
    }
  } catch (err) {
    console.error('Render summary table error:', err);
  }
}

async function renderAdminAllRegistrationsList(preloadedRegs = null, preloadedProfiles = null, preloadedEvents = null) {
  const listEl = document.getElementById('adminAllRegsList');
  const badgeEl = document.getElementById('adminTotalRegsBadge');

  try {
    const [regs, profiles, events] = (preloadedRegs !== null && preloadedProfiles !== null && preloadedEvents !== null)
      ? [preloadedRegs, preloadedProfiles, preloadedEvents]
      : await Promise.all([
          apiGetAllRegistrationsAdmin(),
          apiGetAllProfilesAdmin(),
          apiFetchEventsAdmin()
        ]);

    badgeEl.textContent = `${regs.length} Records`;
    listEl.innerHTML = '';

    if (regs.length === 0) {
      listEl.innerHTML = '<div class="text-center py-8 text-slate-400 text-xs">No registrations recorded in system yet.</div>';
      return;
    }

    regs.forEach(r => {
      const profileMatch = profiles.find(p => p.id === r.user_id);
      const stu = {
        full_name: profileMatch?.full_name || r.student_name || 'Student',
        roll_number: profileMatch?.roll_number || r.roll_number || 'N/A'
      };
      const ev = events.find(e => e.id === r.event_id) || { title: 'Archived / Deleted Event' };
      const isEntered = !!r.entered;

      const card = document.createElement('div');
      card.className = 'p-3.5 rounded-xl border border-slate-200/80 bg-white flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3';
      card.innerHTML = `
        <div>
          <div class="flex items-center gap-2">
            <span class="text-xs font-bold text-slate-900">${escapeHtml(stu.full_name)}</span>
            <span class="text-[11px] font-mono bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded">${escapeHtml(stu.roll_number || 'N/A')}</span>
            ${isEntered
              ? '<span class="text-[10px] font-semibold bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded-full">Entered</span>'
              : '<span class="text-[10px] font-semibold bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full">Pending</span>'}
          </div>
          <p class="text-[11px] text-slate-500 mt-0.5">Event: <b class="text-slate-700">${escapeHtml(ev.title)}</b> · Reg: ${r.created_at ? new Date(r.created_at).toLocaleDateString() : 'Recent'}</p>
        </div>
        <div class="flex items-center gap-3 w-full sm:w-auto justify-between sm:justify-end">
          <div class="text-right">
            <div class="text-[10px] uppercase font-bold text-slate-400">Entry Code</div>
            <div class="text-xs font-mono font-bold text-blue-600">${escapeHtml(r.entry_code)}</div>
          </div>
        </div>
      `;
      listEl.appendChild(card);
    });
  } catch (err) {
    console.error('Render all registrations error:', err);
  }
}

function switchAdminTab(tabName) {
  const opsPanel = document.getElementById('adminOpsPanel');
  const usersPanel = document.getElementById('adminUsersPanel');
  const opsBtn = document.getElementById('adminTabOpsBtn');
  const usersBtn = document.getElementById('adminTabUsersBtn');
  if (!opsPanel || !usersPanel) return;

  const isUsers = tabName === 'users';
  opsPanel.classList.toggle('hidden', isUsers);
  usersPanel.classList.toggle('hidden', !isUsers);

  if (opsBtn && usersBtn) {
    opsBtn.setAttribute('aria-pressed', isUsers ? 'false' : 'true');
    usersBtn.setAttribute('aria-pressed', isUsers ? 'true' : 'false');
    opsBtn.className = isUsers
      ? 'px-3 py-1.5 rounded-lg text-xs font-semibold transition-all text-slate-300 hover:text-white'
      : 'px-3 py-1.5 rounded-lg text-xs font-semibold transition-all bg-amber-500 text-white shadow-sm';
    usersBtn.className = isUsers
      ? 'px-3 py-1.5 rounded-lg text-xs font-semibold transition-all bg-amber-500 text-white shadow-sm'
      : 'px-3 py-1.5 rounded-lg text-xs font-semibold transition-all text-slate-300 hover:text-white';
  }
  if (isUsers) {
    renderAdminUsersList();
  }
}

const debouncedAdminUserSearch = debounce((val) => {
  adminUserSearchQuery = (val || '').toLowerCase().trim();
  renderAdminUsersList(_cachedAdminUsers);
}, 200);

async function renderAdminUsersList(preloadedProfiles = null) {
  const listEl = document.getElementById('adminUsersList');
  const countBadge = document.getElementById('adminUsersCountBadge');
  if (!listEl) return;

  try {
    if (preloadedProfiles !== null) {
      _cachedAdminUsers = preloadedProfiles;
    } else if (!_cachedAdminUsers) {
      renderSkeletonCards(listEl, 2);
      _cachedAdminUsers = await apiGetAllProfilesAdmin();
    }

    const allUsers = _cachedAdminUsers || [];
    const filtered = adminUserSearchQuery
      ? allUsers.filter(u =>
          (u.full_name || '').toLowerCase().includes(adminUserSearchQuery) ||
          (u.roll_number || '').toLowerCase().includes(adminUserSearchQuery) ||
          (u.email || '').toLowerCase().includes(adminUserSearchQuery) ||
          (u.role || '').toLowerCase().includes(adminUserSearchQuery)
        )
      : allUsers;

    if (countBadge) {
      countBadge.textContent = `${filtered.length}${adminUserSearchQuery ? ' / ' + allUsers.length : ''} Users`;
    }
    listEl.innerHTML = '';

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="text-center py-8 text-slate-400 text-xs">No users found matching your search.</div>';
      return;
    }

    const me = await authGetUser();
    filtered.forEach(u => {
      const isAdminRole = u.role === 'admin';
      const isSelf = me && me.uid === u.id;
      const row = document.createElement('div');
      row.className = 'p-3.5 rounded-xl border border-slate-200 bg-white hover:border-slate-300 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3';
      row.innerHTML = `
        <div class="space-y-1 text-ellipsis-wrap">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-xs font-bold text-slate-900">${escapeHtml(u.full_name || 'Unnamed User')}</span>
            <span class="text-[11px] font-mono font-semibold bg-slate-100 text-slate-700 px-2 py-0.5 rounded">${escapeHtml(u.roll_number || 'NO ROLL')}</span>
            <span class="text-[10px] font-bold px-2 py-0.5 rounded-full uppercase ${isAdminRole ? 'bg-amber-100 text-amber-800' : 'bg-blue-50 text-blue-700'}">${escapeHtml(u.role || 'student')}</span>
          </div>
          <div class="text-[11px] text-slate-500 flex items-center gap-2 flex-wrap">
            <span>✉️ ${escapeHtml(u.email || 'No email')}</span>
            <span>· 🎂 DOB: ${escapeHtml(u.dob || 'Not set')}</span>
          </div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <button type="button" class="btn-edit-user px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-[11px] font-semibold transition-all">
            ✏️ Edit
          </button>
          ${!isSelf ? `
            <button type="button" class="btn-delete-user px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded-lg text-[11px] font-semibold transition-all">
              Delete
            </button>
          ` : '<span class="text-[10px] text-slate-400 px-2">You</span>'}
        </div>
      `;
      row.querySelector('.btn-edit-user')?.addEventListener('click', () => openAdminEditUserModal(u));
      row.querySelector('.btn-delete-user')?.addEventListener('click', () => handleAdminDeleteUser(u));
      listEl.appendChild(row);
    });
  } catch (err) {
    console.error('Render admin users error:', err);
    listEl.innerHTML = `<div class="p-3 text-xs text-rose-600 bg-rose-50 rounded-xl">Failed to load users: ${escapeHtml(err.message)}</div>`;
  }
}

function openAdminEditUserModal(userObj) {
  const modal = document.getElementById('adminEditUserModal');
  if (!modal || !userObj) return;
  _lastActiveElement = document.activeElement;
  document.getElementById('adminEditUserUid').value = userObj.id;
  document.getElementById('adminEditUserEmail').textContent = userObj.email || 'No email';
  document.getElementById('adminEditUserRole').textContent = (userObj.role || 'student').toUpperCase();
  document.getElementById('adminEditUserName').value = userObj.full_name || '';
  document.getElementById('adminEditUserRoll').value = userObj.roll_number || '';
  const dobEl = document.getElementById('adminEditUserDob');
  if (dobEl) {
    dobEl.max = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    dobEl.value = userObj.dob || '';
  }
  const msgEl = document.getElementById('adminEditUserMsg');
  if (msgEl) msgEl.textContent = '';
  modal.classList.remove('hidden');
  setTimeout(() => document.getElementById('adminEditUserName')?.focus(), 50);
}

function closeAdminEditUserModal() {
  const modal = document.getElementById('adminEditUserModal');
  if (modal) modal.classList.add('hidden');
  if (_lastActiveElement && typeof _lastActiveElement.focus === 'function') {
    _lastActiveElement.focus();
    _lastActiveElement = null;
  }
}

async function handleSaveAdminUser() {
  const uid = document.getElementById('adminEditUserUid')?.value;
  const fullName = (document.getElementById('adminEditUserName')?.value || '').trim();
  const rollNumber = (document.getElementById('adminEditUserRoll')?.value || '').trim().toUpperCase();
  const dob = (document.getElementById('adminEditUserDob')?.value || '').trim();
  const msgEl = document.getElementById('adminEditUserMsg');
  const saveBtn = document.getElementById('btnAdminSaveUser');

  if (!fullName) {
    msgEl.textContent = 'Full name is required.';
    msgEl.className = 'text-xs font-medium text-rose-600';
    return;
  }

  msgEl.textContent = 'Updating user...';
  msgEl.className = 'text-xs font-medium text-amber-600';
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving...'; }

  try {
    await apiAdminUpdateUser({ uid, fullName, rollNumber, dob });
    _cachedAdminUsers = null;
    await renderAdminDashboard();
    msgEl.textContent = 'User details updated!';
    msgEl.className = 'text-xs font-medium text-emerald-600';
    setTimeout(() => closeAdminEditUserModal(), 400);
  } catch (err) {
    console.error('Admin update user error:', err);
    msgEl.textContent = (err.message || '').includes('roll_number_exists')
      ? 'This roll number is already locked to another user.'
      : (err.message || 'Could not update user.');
    msgEl.className = 'text-xs font-medium text-rose-600';
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save User'; }
  }
}

async function handleAdminDeleteUser(userObj) {
  if (!userObj || !userObj.id) return;
  if (!confirm(`Delete profile & roll number lock for "${userObj.full_name || userObj.email}" (${userObj.roll_number || 'No Roll'})?`)) {
    return;
  }
  try {
    await apiAdminDeleteUser(userObj.id);
    _cachedAdminUsers = null;
    await renderAdminDashboard();
    showModal('User Removed', `Profile and roll number lock for ${userObj.full_name || userObj.email} were removed.`, 'success');
  } catch (err) {
    console.error('Admin delete user error:', err);
    showModal('Delete Error', err.message || 'Could not remove user.', 'error');
  }
}

async function handleSyncLegacyRolls() {
  const btn = document.getElementById('btnSyncRollNumbers');
  const statusEl = document.getElementById('adminSyncStatus');
  if (btn) { btn.disabled = true; btn.textContent = 'Syncing...'; }
  if (statusEl) {
    statusEl.className = 'text-xs font-medium p-3 rounded-xl border bg-slate-50 border-slate-200 text-slate-600';
    statusEl.textContent = 'Checking existing users and locking legacy roll numbers...';
    statusEl.classList.remove('hidden');
  }

  try {
    const res = await apiSyncRollNumbersAdmin();
    if (statusEl) {
      if (res.conflicts.length > 0) {
        statusEl.className = 'text-xs font-medium p-3 rounded-xl border bg-amber-50 border-amber-200 text-amber-800';
        const conflictSummary = res.conflicts.map(c => `${c.rollNumber} (${c.name || c.email})`).join(', ');
        statusEl.textContent = `Synced ${res.synced} new locks, ${res.alreadyLocked} already locked. Conflicts (${res.conflicts.length}): ${conflictSummary} — please edit conflicting users below.`;
      } else {
        statusEl.className = 'text-xs font-medium p-3 rounded-xl border bg-emerald-50 border-emerald-200 text-emerald-700';
        statusEl.textContent = `Roll number sync complete: ${res.synced} newly locked, ${res.alreadyLocked} already locked, ${res.skippedEmpty} blank.`;
      }
    }
    _cachedAdminUsers = null;
    await renderAdminUsersList();
  } catch (err) {
    console.error('Sync roll numbers error:', err);
    if (statusEl) {
      statusEl.className = 'text-xs font-medium p-3 rounded-xl border bg-rose-50 border-rose-200 text-rose-700';
      statusEl.textContent = err.message || 'Failed to sync roll numbers.';
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔄 Sync Old Roll Numbers'; }
  }
}



// ============================================================================

// Setup keyboard Enter key support for all inputs & handheld barcode/QR scanners
function setupKeyboardShortcuts() {
  const onEnter = (id, fn) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        fn();
      }
    });
  };

  onEnter('loginPass', handleStudentLogin);
  onEnter('loginEmail', () => {
    const pass = document.getElementById('loginPass');
    if (pass && !pass.value) pass.focus();
    else handleStudentLogin();
  });
  onEnter('regPass', handleStudentRegister);
  onEnter('adminPass', handleAdminLogin);
  onEnter('adminEmail', () => {
    const pass = document.getElementById('adminPass');
    if (pass && !pass.value) pass.focus();
    else handleAdminLogin();
  });
  onEnter('entryCodeInput', () => handleVerifyEntryCode());
  onEnter('cpRollNumber', handleSaveCompleteProfile);
  onEnter('profFullName', handleSaveProfile);
  onEnter('profRollNumber', handleSaveProfile);
  onEnter('profDob', handleSaveProfile);
  onEnter('fpEmail', handleForgotPasswordSubmit);
  onEnter('npConfirmPass', handleUpdatePasswordSubmit);
  onEnter('studentEventSearch', () => {
    const val = document.getElementById('studentEventSearch')?.value;
    studentSearchQuery = (val || '').toLowerCase().trim();
    renderStudentEvents(false);
  });
  onEnter('adminEventSearch', () => {
    const val = document.getElementById('adminEventSearch')?.value;
    adminSearchQuery = (val || '').toLowerCase().trim();
    renderAdminEventsList();
  });
  onEnter('adminUserSearch', () => {
    const val = document.getElementById('adminUserSearch')?.value;
    adminUserSearchQuery = (val || '').toLowerCase().trim();
    renderAdminUsersList(_cachedAdminUsers);
  });
  onEnter('adminEditUserName', handleSaveAdminUser);
  onEnter('adminEditUserRoll', handleSaveAdminUser);
  onEnter('adminEditUserDob', handleSaveAdminUser);

  // Global Escape Key & Tab Focus Trap Listener for Accessible Modals
  document.addEventListener('keydown', (e) => {
    const modalIds = ['customModal', 'editEventModal', 'resetPasswordModal', 'forgotPasswordModal', 'completeProfileModal', 'editProfileModal', 'adminEditUserModal'];
    const openModalEl = modalIds.map(id => document.getElementById(id)).find(el => el && !el.classList.contains('hidden'));
    if (!openModalEl) return;

    if (e.key === 'Escape') {
      if (openModalEl.id === 'forgotPasswordModal') { toggleForgotPasswordModal(false); return; }
      if (openModalEl.id === 'resetPasswordModal') { closeResetPasswordModal(); return; }
      if (openModalEl.id === 'editEventModal') { closeEditEventModal(); return; }
      if (openModalEl.id === 'customModal') { closeCustomModal(); return; }
      if (openModalEl.id === 'completeProfileModal') { closeCompleteProfileModal(); return; }
      if (openModalEl.id === 'editProfileModal') { closeProfileModal(); return; }
      if (openModalEl.id === 'adminEditUserModal') { closeAdminEditUserModal(); return; }
    }

    if (e.key === 'Tab') {
      const focusables = Array.from(openModalEl.querySelectorAll('button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        .filter(el => el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
}

// SYSTEM BOOTSTRAP & AUTH STATE LISTENER (Firebase)
// ============================================================================
(function initSystem() {
  setupKeyboardShortcuts();
  initTurnstile();

  // Support Firebase password reset links (?mode=resetPassword&oobCode=...)
  const params = new URLSearchParams(window.location.search);
  const resetMode = params.get('mode');
  const oobCode = params.get('oobCode');
  if (resetMode === 'resetPassword' && oobCode) {
    firebase.auth().verifyPasswordResetCode(oobCode)
      .then(() => {
        _pendingResetOobCode = oobCode;
        openResetPasswordModal();
      })
      .catch(() => {
        showModal('Invalid Reset Link', 'This password reset link is invalid or has expired.', 'error');
      });
  }

  // Synchronous portal hint on reload to prevent flashing Student Login before Admin session restores
  if (sessionStorage.getItem('cem_active_portal') === 'admin') {
    switchWindow('admin');
  }

  // Firebase onAuthStateChanged fires on every page load and login/logout
  firebase.auth().onAuthStateChanged(async (user) => {
    if (user) {
      if (_adminAuthInProgress || _signUpInProgress || _studentAuthInProgress) {
        return; // Explicit login/signup flow is handling verification & transition cleanly
      }

      // User is signed in — read their role from Firestore
      let profile = null;
      let profileLoadError = false;
      try {
        profile = await getMyProfile();
      } catch (e) {
        console.warn(e);
        profileLoadError = true;
      }

      const role = profile?.role || 'student';

      let activePortal = sessionStorage.getItem('cem_active_portal');
      if (!activePortal) {
        const adminWin = document.getElementById('adminWindow');
        const isAdminVisible = adminWin && !adminWin.classList.contains('hidden');
        activePortal = (isAdminVisible && role === 'admin') ? 'admin' : 'student';
        sessionStorage.setItem('cem_active_portal', activePortal);
      }

      if (activePortal === 'admin' && role === 'admin') {
        switchWindow('admin');
        toggleAdminDashboardView(true);
        switchStudentSub('login');
      } else {
        if (activePortal === 'admin') sessionStorage.setItem('cem_active_portal', 'student');
        toggleAdminDashboardView(false);
        switchWindow('student');
        // Enforce roll number completion only when profile actually loaded without rollNumber
        if (!profileLoadError && (!profile || !profile.roll_number || !profile.roll_number.trim())) {
          openCompleteProfileModal();
        } else {
          switchStudentSub('dashboard');
        }
      }

      // Start real-time listeners (onSnapshot) for events & registrations
      setupRealtime({
        onEventsChange: () => {
          _cachedStudentEvents = null;
          _cachedAdminEvents = null;
          if (!document.getElementById('studentWindow').classList.contains('hidden')) {
            renderStudentEvents(true);
          } else {
            renderAdminDashboard();
          }
        },
        onRegsChange: () => {
          _cachedStudentEvents = null;
          if (!document.getElementById('studentWindow').classList.contains('hidden')) {
            renderStudentEvents(true);
            renderStudentMyRegistrations();
          } else {
            _cachedAdminEvents = null;
            renderAdminEventsList();
            renderAdminStats();
            renderAdminEventSummaryTable();
            renderAdminAllRegistrationsList();
          }
        }
      });

    } else {
      // Signed out
      if (_signUpInProgress || _adminAuthInProgress || _studentAuthInProgress) return;
      const regWin = document.getElementById('subWindowRegister');
      const isOnRegister = regWin && !regWin.classList.contains('hidden');
      stopCameraScanner();
      teardownRealtime();
      document.getElementById('subBtnDashboard').classList.add('hidden');
      const adminWin = document.getElementById('adminWindow');
      const isOnAdminLogin = adminWin && !adminWin.classList.contains('hidden') && !document.getElementById('adminLoginCard').classList.contains('hidden');
      toggleAdminDashboardView(false, isOnAdminLogin || isOnRegister);
      if (!isOnAdminLogin && !isOnRegister) {
        clearPortalUIState();
        switchWindow('student');
        switchStudentSub('login');
      }
    }
  });
})();
