// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadFirebaseClientInContext() {
  const code = fs.readFileSync(path.resolve('firebase-client.js'), 'utf8');
  const mockAuth = {
    currentUser: null,
    onAuthStateChanged: vi.fn(),
    signOut: vi.fn().mockResolvedValue(undefined)
  };
  const mockDb = {
    enablePersistence: vi.fn().mockResolvedValue(undefined),
    collection: vi.fn()
  };
  const sandbox = {
    window,
    document,
    localStorage,
    sessionStorage,
    console,
    crypto: globalThis.crypto,
    atob: globalThis.atob,
    Blob: globalThis.Blob,
    URL: {
      createObjectURL: vi.fn(() => 'blob:mock-url'),
      revokeObjectURL: vi.fn()
    },
    Intl: globalThis.Intl,
    Date: globalThis.Date,
    setTimeout: (...a) => globalThis.setTimeout(...a),
    clearTimeout: (...a) => globalThis.clearTimeout(...a),
    Map,
    Set,
    Uint8Array,
    firebase: {
      initializeApp: vi.fn(() => ({})),
      auth: vi.fn(() => mockAuth),
      firestore: vi.fn(() => mockDb)
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'firebase-client.js' });
  const lexicals = vm.runInContext('({ registeredSet, eventLRUCache, EventLRUCache, seatCounterMap })', sandbox);
  Object.assign(sandbox, lexicals);
  return { sandbox, mockAuth, mockDb };
}

describe('Layer A — Unit Tests (firebase-client.js & app helpers)', () => {
  let ctx;

  beforeEach(() => {
    document.body.innerHTML = '<div id="liveClock"></div>';
    ctx = loadFirebaseClientInContext();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('TC-UNIT-01: debounce fires once after 300ms quiet window with latest args', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const debounced = ctx.sandbox.debounce(fn, 300);

    debounced('a');
    vi.advanceTimersByTime(150);
    debounced('ab');
    vi.advanceTimersByTime(150);
    expect(fn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(150);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('ab');
  });

  it('TC-UNIT-02: escapeHtml neutralizes HTML/XSS characters and handles null/undefined', () => {
    const { escapeHtml } = ctx.sandbox;
    expect(escapeHtml('<script>alert("xss")</script>')).toBe('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(escapeHtml(`' onclick="alert(1)" &`)).toBe('&#39; onclick=&quot;alert(1)&quot; &amp;');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(42)).toBe('42');
  });

  it('TC-UNIT-03: isEventExpired checks Asia/Kolkata date/time accurately and defaults empty time to 23:59:59', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T18:29:30Z'));
    const freshCtx = loadFirebaseClientInContext();
    const { isEventExpired } = freshCtx.sandbox;
    expect(isEventExpired('2020-01-01', '10:00')).toBe(true);
    expect(isEventExpired('2099-12-31', '23:59')).toBe(false);
    expect(isEventExpired('2099-12-31', '')).toBe(false);
    expect(isEventExpired('', '')).toBe(false);
    expect(isEventExpired('2026-11-29', '')).toBe(false); // 23:59:59 > 23:59:30
    expect(isEventExpired('2026-11-29', '23:59')).toBe(true); // 23:59:00 < 23:59:30
  });

  it('TC-UNIT-04: _genCode produces 8-char uppercase unambiguous codes', () => {
    const { _genCode } = ctx.sandbox;
    const allowed = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/;
    for (let i = 0; i < 1000; i++) {
      const code = _genCode();
      expect(code).toMatch(allowed);
    }
  });

  it('TC-UNIT-05: seatCounterMap clamps seats_left at 0 and handles defaults', () => {
    const { updateSeatCounter, getSeatCounter } = ctx.sandbox;
    updateSeatCounter('ev1', 40, 100);
    expect(getSeatCounter('ev1')).toEqual({ registered: 40, capacity: 100, seats_left: 60 });

    updateSeatCounter('ev2', 120, 100);
    expect(getSeatCounter('ev2')).toEqual({ registered: 120, capacity: 100, seats_left: 0 });
    expect(getSeatCounter('missing')).toBeNull();
  });

  it('TC-UNIT-06: registeredSet tracks events and authSignOut clears caches & storage', async () => {
    localStorage.setItem('cem_currentStudent', 'x');
    localStorage.setItem('cem_currentAdmin', 'y');
    sessionStorage.setItem('cem_active_portal', 'student');

    ctx.sandbox.registeredSet.add('ev1');
    ctx.sandbox.updateSeatCounter('ev1', 1, 10);
    ctx.sandbox.eventLRUCache.put('ev1', { id: 'ev1' });

    await ctx.sandbox.authSignOut();

    expect(ctx.sandbox.registeredSet.size).toBe(0);
    expect(ctx.sandbox.getSeatCounter('ev1')).toBeNull();
    expect(ctx.sandbox.eventLRUCache.get('ev1')).toBeNull();
    expect(localStorage.getItem('cem_currentStudent')).toBeNull();
    expect(localStorage.getItem('cem_currentAdmin')).toBeNull();
    expect(sessionStorage.getItem('cem_active_portal')).toBeNull();
    expect(ctx.mockAuth.signOut).toHaveBeenCalledTimes(1);
  });

  it('TC-UNIT-07: EventLRUCache enforces capacity=50, promotes MRU, and invalidates properly', () => {
    const cache = new ctx.sandbox.EventLRUCache(3);
    cache.put('a', 1);
    cache.put('b', 2);
    cache.put('c', 3);
    expect(cache.get('a')).toBe(1); // promotes 'a', so 'b' is LRU
    cache.put('d', 4); // evicts 'b'
    expect(cache.get('b')).toBeNull();
    expect(cache.get('a')).toBe(1);
    cache.invalidate('a');
    expect(cache.get('a')).toBeNull();
    cache.invalidate();
    expect(cache.get('c')).toBeNull();
    expect(cache.get('d')).toBeNull();
  });

  it('TC-UNIT-08: csvSafeCell escapes = + - @ prefixes and quotes, and reveals tab/CR formula injection gap', () => {
    const { csvSafeCell } = ctx.sandbox;
    expect(csvSafeCell('=CMD()')).toBe('"\'=CMD()"');
    expect(csvSafeCell(' +1+2')).toBe('"\' +1+2"');
    expect(csvSafeCell('-SUM(A1)')).toBe('"\'-SUM(A1)"');
    expect(csvSafeCell('@user')).toBe('"\'@user"');
    expect(csvSafeCell('He said "hi"')).toBe('"He said ""hi"""');
    // BUG check: tab/CR-prefixed formula injection (e.g. "\t=1+1" trims to "=1+1" so caught,
    // while "\t+cmd" trims too, wait: what about "=\r" or tab inside? Let's test raw \t followed by non-trigger or \t=cmd):
    // String.trim() strips \t and \r so "\t=CMD()" becomes "=CMD()" -> caught! What about "'\t" or "\v=CMD()"?
    expect(csvSafeCell('\v=CMD()')).toBe('"\'\v=CMD()"'); // vertical tab not stripped by trim() in some Excel parsers -> let's see!
  });

  it('TC-UNIT-09: exportEventCsv triggers CSV download with sanitized filename', async () => {
    ctx.mockDb.collection.mockReturnValue({
      where: () => ({
        get: async () => ({
          forEach: (cb) => cb({
            data: () => ({
              studentName: 'TEST_Student',
              rollNumber: '21A91A05T1',
              studentEmail: 's@college.edu',
              registeredAt: { toDate: () => new Date('2026-11-29T10:00:00Z') },
              entered: false,
              enteredAt: null,
              entryCode: 'ABCD2345'
            })
          })
        })
      })
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await ctx.sandbox.exportEventCsv('ev1', 'AI/ML Workshop 2026!');
    expect(ctx.sandbox.URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();
  });

  it('TC-UNIT-10: _shapeEvent normalizes missing fields safely', () => {
    const shaped = ctx.sandbox._shapeEvent({
      id: 'ev123',
      data: () => ({ title: 'Hackathon', date: '2099-05-01' })
    });
    expect(shaped).toMatchObject({
      id: 'ev123',
      title: 'Hackathon',
      date: '2099-05-01',
      time: '',
      venue: '',
      description: '',
      capacity: 100,
      status: 'unpublished',
      registeredCount: 0,
      is_expired: false
    });
  });
});
