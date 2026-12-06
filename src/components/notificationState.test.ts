import { describe, it, expect } from 'vitest';
import {
    DEFAULT_AUTO_HIDE_DURATION,
    PERSIST_NOTIFICATIONS_STORAGE_KEY,
    INITIAL_PAUSE_STATE,
    resolveAutoHideDuration,
    isNotificationPaused,
    transitionPauseState,
    getSnackbarTimerProps,
    createInitialDisplayState,
    syncDisplayedNotification,
    closeDisplayedNotification,
    finishExitNotification,
    consumeUndoRecord,
    clearUndoRecordForMessage,
    clearNotificationForMessage,
    getNotificationStorage,
    hasHttpChanged,
    readPersistNotificationsPreference,
    writePersistNotificationsPreference,
} from './notificationState';

describe('resolveAutoHideDuration', () => {
    it('defaults only undefined to 6000 and preserves explicit null', () => {
        expect(DEFAULT_AUTO_HIDE_DURATION).toBe(6000);
        expect(resolveAutoHideDuration(undefined)).toBe(6000);
        expect(resolveAutoHideDuration(null)).toBeNull();
        expect(resolveAutoHideDuration(4000)).toBe(4000);
        expect(resolveAutoHideDuration(undefined, true)).toBeNull();
        expect(resolveAutoHideDuration(4000, true)).toBeNull();
    });
});

describe('combined hover + focus pause state & MUI timer props', () => {
    it('ignores hover/focus transitions while closing so exit fade never resets the progress bar, while still allowing reset', () => {
        const hovered = transitionPauseState(INITIAL_PAUSE_STATE, 'mouseEnter');
        expect(transitionPauseState(hovered, 'mouseLeave', false)).toBe(hovered);
        expect(transitionPauseState(hovered, 'blur', false)).toBe(hovered);
        expect(transitionPauseState(hovered, 'mouseEnter', false)).toBe(hovered);
        expect(transitionPauseState(hovered, 'focus', false)).toBe(hovered);
        expect(transitionPauseState(hovered, 'reset', false)).toEqual({
            isHovered: false,
            isFocused: false,
            timerCycle: 1,
        });
    });

    it('keeps autoHideDuration null when pointer leaves while focus remains, and resumes only when both end', () => {
        let state = INITIAL_PAUSE_STATE;
        expect(isNotificationPaused(state)).toBe(false);
        expect(getSnackbarTimerProps(6000, false)).toEqual({
            autoHideDuration: 6000,
            resumeHideDuration: 6000,
            showProgressBar: true,
        });

        state = transitionPauseState(state, 'mouseEnter');
        state = transitionPauseState(state, 'focus');
        state = transitionPauseState(state, 'mouseLeave');
        expect(isNotificationPaused(state)).toBe(true);
        expect(state.timerCycle).toBe(0);
        expect(getSnackbarTimerProps(6000, true)).toEqual({
            autoHideDuration: null,
            resumeHideDuration: 6000,
            showProgressBar: true,
        });

        state = transitionPauseState(state, 'blur');
        expect(isNotificationPaused(state)).toBe(false);
        expect(state.timerCycle).toBe(1);
        expect(getSnackbarTimerProps(6000, false).autoHideDuration).toBe(6000);
    });

    it('resets hover/focus flags and bumps timerCycle on reset, and hides progress bar when timeout is null', () => {
        const paused = transitionPauseState(transitionPauseState(INITIAL_PAUSE_STATE, 'mouseEnter'), 'focus');
        const reset = transitionPauseState(paused, 'reset');
        expect(reset).toEqual({ isHovered: false, isFocused: false, timerCycle: 1 });
        expect(getSnackbarTimerProps(null, false)).toEqual({
            autoHideDuration: null,
            resumeHideDuration: undefined,
            showProgressBar: false,
        });
    });
});

describe('display & exit transition state machine', () => {
    it('ignores repeated close calls while exiting and refreshes active props without resetting open', () => {
        type Msg = { messageId?: string; message?: string; autoHideDuration?: number | null };
        let state = createInitialDisplayState<Msg>();
        state = syncDisplayedNotification(state, { messageId: 'm1', message: 'Error', autoHideDuration: undefined });
        state = syncDisplayedNotification(state, { messageId: 'm1', message: 'Error', autoHideDuration: null });
        expect(state.open).toBe(true);
        expect(state.displayed?.autoHideDuration).toBeNull();

        const closedOnce = closeDisplayedNotification(state);
        const closedTwice = closeDisplayedNotification(closedOnce);
        expect(closedTwice).toBe(closedOnce);
    });

    it('retains displayed payload during exit, ignores stale onExited after replacement, and never re-opens a closed messageId', () => {
        type Msg = { messageId?: string; message?: string };
        let state = createInitialDisplayState<Msg>();

        state = syncDisplayedNotification(state, { messageId: 'm1', message: 'Loaded example' });
        expect(state).toEqual({ open: true, displayed: { messageId: 'm1', message: 'Loaded example' }, closedMessageId: null });

        // External edit dismissal keeps displayed payload mounted while closing
        state = syncDisplayedNotification(state, undefined);
        expect(state.open).toBe(false);
        expect(state.displayed?.messageId).toBe('m1');

        // Replacement arrives mid-exit: m2 opens immediately and stale m1 exit is a no-op
        state = syncDisplayedNotification(state, { messageId: 'm2', message: 'Copied command' });
        expect(state).toEqual({ open: true, displayed: { messageId: 'm2', message: 'Copied command' }, closedMessageId: null });
        state = finishExitNotification(state, 'm1');
        expect(state.open).toBe(true);
        expect(state.displayed?.messageId).toBe('m2');

        // Internal close + exit completes, and re-syncing stale parent prop m2 does not re-open it
        state = closeDisplayedNotification(state);
        expect(state.open).toBe(false);
        expect(state.closedMessageId).toBe('m2');
        state = finishExitNotification(state, 'm2');
        expect(state.displayed).toBeNull();
        state = syncDisplayedNotification(state, { messageId: 'm2', message: 'Copied command' });
        expect(state.open).toBe(false);
        expect(state.displayed).toBeNull();
    });
});

describe('Undo ownership & HTTP change helpers', () => {
    it('consumes and clears Undo records strictly by matching messageId', () => {
        const record = { messageId: 'm1', snapshot: { query: '.a' }, isRunning: false };
        expect(consumeUndoRecord(record, 'm0')).toEqual({ consumed: null, next: record });
        expect(clearUndoRecordForMessage(record, 'm0')).toBe(record);
        expect(consumeUndoRecord(record, 'm1')).toEqual({ consumed: record, next: null });
        expect(clearUndoRecordForMessage(record, 'm1')).toBeNull();
    });

    it('treats untouched GET and identical HTTP objects as unchanged, and non-blank diffs as changed', () => {
        expect(hasHttpChanged(undefined, { method: 'GET', url: '' })).toBe(false);
        const existing = { method: 'POST' as const, url: 'https://example.com', headers: undefined, body: '{}' };
        expect(hasHttpChanged(existing, { ...existing })).toBe(false);
        expect(hasHttpChanged(undefined, { method: 'POST', url: '' })).toBe(true);
        expect(hasHttpChanged(existing, { ...existing, url: 'https://example.com/2' })).toBe(true);
    });
});

describe('persistNotifications storage preference', () => {
    it('reads/writes boolean preference and degrades safely when storage is absent or throws', () => {
        const map = new Map<string, string>();
        const fakeStorage = {
            getItem: (k: string) => map.get(k) ?? null,
            setItem: (k: string, v: string) => { map.set(k, v); },
        };
        expect(readPersistNotificationsPreference(fakeStorage)).toBe(false);
        writePersistNotificationsPreference(true, fakeStorage);
        expect(map.get(PERSIST_NOTIFICATIONS_STORAGE_KEY)).toBe('true');
        expect(readPersistNotificationsPreference(fakeStorage)).toBe(true);

        const throwingStorage = {
            getItem: () => { throw new Error('blocked'); },
            setItem: () => { throw new Error('quota'); },
        };
        expect(readPersistNotificationsPreference(throwingStorage)).toBe(false);
        expect(readPersistNotificationsPreference(null)).toBe(false);
        expect(() => writePersistNotificationsPreference(true, throwingStorage)).not.toThrow();
    });
});

describe('notification contract boundaries', () => {
    it.each([
        [undefined, undefined, 6000],
        [null, undefined, null],
        [4000, false, 4000],
        [0, false, 0],
        [undefined, true, null],
        [4000, true, null],
    ] as const)('resolves duration %s with persistence %s to %s', (duration, persist, expected) => {
        expect(resolveAutoHideDuration(duration, persist)).toBe(expected);
    });

    it('keeps hovering paused after focus leaves, and restarts only when hover also ends', () => {
        const focused = transitionPauseState(INITIAL_PAUSE_STATE, 'focus');
        expect(focused).toEqual({ isHovered: false, isFocused: true, timerCycle: 0 });
        const hovered = transitionPauseState(focused, 'mouseEnter');
        const blurred = transitionPauseState(hovered, 'blur');
        expect(blurred).toEqual({ isHovered: true, isFocused: false, timerCycle: 0 });
        expect(isNotificationPaused(blurred)).toBe(true);
        expect(transitionPauseState(blurred, 'mouseLeave')).toEqual({
            isHovered: false, isFocused: false, timerCycle: 1,
        });
        expect(INITIAL_PAUSE_STATE).toEqual({ isHovered: false, isFocused: false, timerCycle: 0 });
    });

    it('does not restart the timer for duplicate leave or blur events', () => {
        const resumed = { isHovered: false, isFocused: false, timerCycle: 2 };
        expect(transitionPauseState(resumed, 'mouseLeave')).toEqual(resumed);
        expect(transitionPauseState(resumed, 'blur')).toEqual(resumed);
        expect(transitionPauseState(resumed, 'reset')).toEqual({ ...resumed, timerCycle: 3 });
    });

    it.each([false, true])('keeps disabled timers disabled even with paused=%s', (paused) => {
        expect(getSnackbarTimerProps(null, paused)).toEqual({
            autoHideDuration: null, resumeHideDuration: undefined, showProgressBar: false,
        });
    });

    it('maps a custom paused duration to a full-duration resume and visible progress', () => {
        expect(getSnackbarTimerProps(4000, true)).toEqual({
            autoHideDuration: null, resumeHideDuration: 4000, showProgressBar: true,
        });
    });

    it('starts without displayed payload or a closed message ID', () => {
        expect(createInitialDisplayState()).toEqual({ open: false, displayed: null, closedMessageId: null });
    });

    it.each([undefined, {}, { messageId: 'm2' }, { message: 'Missing ID' }, { messageId: 'm2', message: '' }])(
        'retains the exiting payload for invalid incoming notification %j', (incoming) => {
            const displayed = { messageId: 'm1', message: 'Loaded example' };
            const initial = { open: true, displayed, closedMessageId: null };
            expect(syncDisplayedNotification(initial, incoming)).toEqual({ ...initial, open: false });
            expect(initial.open).toBe(true);
        },
    );

    it.each([true, false])('refreshes the same displayed message without changing open=%s', (open) => {
        const initial = { open, displayed: { messageId: 'm1', message: 'Original' }, closedMessageId: null };
        const updated = { messageId: 'm1', message: 'Updated' };
        expect(syncDisplayedNotification(initial, updated)).toEqual({ ...initial, displayed: updated });
    });

    it('ignores stale exits while open and closes only the matching exiting payload', () => {
        const initial = { open: true, displayed: { messageId: 'm1', message: 'Loaded example' }, closedMessageId: null };
        expect(finishExitNotification(initial, 'm1')).toBe(initial);
        const closed = closeDisplayedNotification(initial);
        expect(closed).toEqual({ ...initial, open: false, closedMessageId: 'm1' });
        expect(finishExitNotification(closed, 'm0')).toBe(closed);
        expect(closeDisplayedNotification(closed)).toBe(closed);
        expect(syncDisplayedNotification(closed, initial.displayed)).toEqual(closed);
        expect(finishExitNotification(closed, 'm1')).toEqual({ ...closed, displayed: null });
    });

    it('does not close an empty display state', () => {
        const initial = createInitialDisplayState();
        expect(closeDisplayedNotification(initial)).toBe(initial);
        const noId = { open: true, displayed: { message: 'Missing ID' }, closedMessageId: null };
        expect(closeDisplayedNotification(noId)).toBe(noId);
    });

    it('opens a new message after closing a prior message', () => {
        const initial = { open: false, displayed: null, closedMessageId: 'm1' };
        const replacement = { messageId: 'm2', message: 'Copied command' };
        expect(syncDisplayedNotification(initial, replacement)).toEqual({
            open: true, displayed: replacement, closedMessageId: null,
        });
    });

    it('handles missing Undo records and rejects a stale owner after replacement', () => {
        const replacement = { messageId: 'm2', snapshot: { query: '.replacement' }, isRunning: true };
        expect(consumeUndoRecord(null, 'm1')).toEqual({ consumed: null, next: null });
        expect(clearUndoRecordForMessage(null, 'm1')).toBeNull();
        expect(consumeUndoRecord(replacement, 'm1')).toEqual({ consumed: null, next: replacement });
        expect(clearUndoRecordForMessage(replacement, 'm1')).toBe(replacement);
        const { consumed, next } = consumeUndoRecord(replacement, 'm2');
        expect(consumed).toBe(replacement);
        expect(consumeUndoRecord(next, 'm2')).toEqual({ consumed: null, next: null });
    });

    it.each([
        { method: 'GET' as const, url: 'https://example.com' },
        { method: 'POST' as const, url: '' },
        { method: 'GET' as const, url: '', headers: 'X-Test: yes' },
        { method: 'GET' as const, url: '', body: '{}' },
    ])('recognizes a first nonblank HTTP draft %j as an edit', (next) => {
        expect(hasHttpChanged(undefined, next)).toBe(true);
    });

    it.each([
        { method: 'GET' as const },
        { url: 'https://example.com/2' },
        { headers: 'X-Test: updated' },
        { body: '{"updated":true}' },
    ])('recognizes changed HTTP field %j as an edit', (change) => {
        const prev = { method: 'POST' as const, url: 'https://example.com', headers: 'X-Test: yes', body: '{}' };
        expect(hasHttpChanged(prev, { ...prev, ...change })).toBe(true);
    });

    it('ignores blank HTTP drafts even when a previous HTTP draft exists', () => {
        expect(hasHttpChanged({ method: 'POST', url: 'https://example.com' }, {
            method: 'GET', url: '  ', headers: '\t', body: '\n',
        })).toBe(false);
    });

    it.each(['false', 'TRUE', '1', '', 'invalid'])('treats stored %j as disabled', (value) => {
        expect(readPersistNotificationsPreference({ getItem: () => value, setItem: () => {} })).toBe(false);
    });

    it('writes false under the stable preference key and supports absent storage', () => {
        const map = new Map<string, string>([['jqplay:persistNotifications', 'true']]);
        const storage = {
            getItem: (key: string) => map.get(key) ?? null,
            setItem: (key: string, value: string) => { map.set(key, value); },
        };
        writePersistNotificationsPreference(false, storage);
        expect(map.get('jqplay:persistNotifications')).toBe('false');
        expect(readPersistNotificationsPreference(storage)).toBe(false);
        expect(readPersistNotificationsPreference()).toBe(false);
        expect(() => writePersistNotificationsPreference(true)).not.toThrow();
        expect(() => writePersistNotificationsPreference(false, null)).not.toThrow();
    });
});

describe('individual notification ownership and preference contracts', () => {
    it.each([
        { isHovered: true, isFocused: false, timerCycle: 0 },
        { isHovered: false, isFocused: true, timerCycle: 0 },
    ])('pauses when either interaction remains active: %j', (state) => {
        expect(isNotificationPaused(state)).toBe(true);
    });

    it('clears only the exiting matching payload', () => {
        const closed = { open: false, displayed: { messageId: 'm1', message: 'Loaded example' }, closedMessageId: 'm1' };
        expect(finishExitNotification(closed, 'm1')).toEqual({ ...closed, displayed: null });
    });

    it('clears a matching Undo owner', () => {
        expect(clearUndoRecordForMessage({ messageId: 'm1', snapshot: '.a', isRunning: false }, 'm1')).toBeNull();
    });

    it('reads the enabled preference under the stable storage key', () => {
        const map = new Map([['jqplay:persistNotifications', 'true']]);
        expect(readPersistNotificationsPreference({
            getItem: (key: string) => map.get(key) ?? null,
            setItem: () => {},
        })).toBe(true);
    });
});


describe('edit-dismissal notification ownership', () => {
    it('clears only its message and preserves a replacement arriving during exit', () => {
        expect(clearNotificationForMessage).toBeTypeOf('function');
        const undoM1 = { messageId: 'm1', snapshot: { query: '.orig' }, isRunning: false };
        const activeUndoId = undoM1.messageId;
        const undoRecord = clearUndoRecordForMessage(undoM1, activeUndoId);
        expect(undoRecord).toBeNull();
        expect(clearNotificationForMessage({ messageId: 'm1', message: 'Loaded example' }, activeUndoId)).toBeUndefined();

        const replacement = { messageId: 'm2', message: 'Copied command' };
        expect(consumeUndoRecord(undoRecord, 'm1').consumed).toBeNull();
        expect(clearNotificationForMessage(replacement, activeUndoId)).toBe(replacement);
        expect(clearNotificationForMessage(undefined, activeUndoId)).toBeUndefined();
    });
});

describe('browser storage acquisition', () => {
    it('falls back safely when the localStorage property itself is blocked', () => {
        expect(getNotificationStorage).toBeTypeOf('function');
        const blockedWindow = {
            get localStorage(): Storage {
                throw new Error('SecurityError: access denied');
            },
        };
        expect(getNotificationStorage(blockedWindow)).toBeUndefined();
        expect(readPersistNotificationsPreference(getNotificationStorage(blockedWindow))).toBe(false);
        expect(() => writePersistNotificationsPreference(true, getNotificationStorage(blockedWindow))).not.toThrow();
    });

    it('provides accessible storage and supports an absent browser', () => {
        expect(getNotificationStorage).toBeTypeOf('function');
        const map = new Map<string, string>();
        const storage = {
            getItem: (key: string) => map.get(key) ?? null,
            setItem: (key: string, value: string) => { map.set(key, value); },
        };
        writePersistNotificationsPreference(true, getNotificationStorage({ localStorage: storage }));
        expect(map.get('jqplay:persistNotifications')).toBe('true');
        expect(readPersistNotificationsPreference(getNotificationStorage({ localStorage: storage }))).toBe(true);
        expect(getNotificationStorage()).toBeUndefined();
    });
});
