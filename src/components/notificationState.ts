import { hasHttpDraftContent } from './exampleLoading';
import type { HttpType } from '@/schemas';

export const DEFAULT_AUTO_HIDE_DURATION = 6000;
export const PERSIST_NOTIFICATIONS_STORAGE_KEY = 'jqplay:persistNotifications';

export function resolveAutoHideDuration(autoHideDuration: number | null | undefined, persistNotifications?: boolean): number | null {
    if (persistNotifications) return null;
    return autoHideDuration === undefined ? DEFAULT_AUTO_HIDE_DURATION : autoHideDuration;
}

export interface NotificationPauseState {
    isHovered: boolean;
    isFocused: boolean;
    timerCycle: number;
}

export const INITIAL_PAUSE_STATE: NotificationPauseState = { isHovered: false, isFocused: false, timerCycle: 0 };
export type NotificationPauseEvent = 'mouseEnter' | 'mouseLeave' | 'focus' | 'blur' | 'reset';

export function isNotificationPaused(state: NotificationPauseState): boolean {
    return state.isHovered || state.isFocused;
}

export function transitionPauseState(state: NotificationPauseState, event: NotificationPauseEvent, isOpen = true): NotificationPauseState {
    if (!isOpen && event !== 'reset') return state;
    if (event === 'reset') {
        return { isHovered: false, isFocused: false, timerCycle: state.timerCycle + 1 };
    }
    const next = { ...state };
    switch (event) {
        case 'mouseEnter': next.isHovered = true; break;
        case 'mouseLeave': next.isHovered = false; break;
        case 'focus': next.isFocused = true; break;
        case 'blur': next.isFocused = false; break;
    }
    if (isNotificationPaused(state) && !isNotificationPaused(next)) {
        next.timerCycle += 1;
    }
    return next;
}

export function getSnackbarTimerProps(effectiveDuration: number | null, isPaused: boolean): {
    autoHideDuration: number | null;
    resumeHideDuration: number | undefined;
    showProgressBar: boolean;
} {
    return {
        autoHideDuration: isPaused ? null : effectiveDuration,
        resumeHideDuration: effectiveDuration === null ? undefined : effectiveDuration,
        showProgressBar: effectiveDuration !== null,
    };
}

export interface NotificationDisplayState<T extends { messageId?: string; message?: string }> {
    open: boolean;
    displayed: T | null;
    closedMessageId: string | null;
}

export function createInitialDisplayState<T extends { messageId?: string; message?: string }>(): NotificationDisplayState<T> {
    return { open: false, displayed: null, closedMessageId: null };
}

export function syncDisplayedNotification<T extends { messageId?: string; message?: string }>(state: NotificationDisplayState<T>, incoming: T | undefined): NotificationDisplayState<T> {
    if (!incoming?.messageId || !incoming.message) return { ...state, open: false };
    if (incoming.messageId === state.closedMessageId) return { ...state, open: false };
    if (incoming.messageId === state.displayed?.messageId) return { ...state, displayed: incoming };
    return { open: true, displayed: incoming, closedMessageId: null };
}

export function closeDisplayedNotification<T extends { messageId?: string; message?: string }>(state: NotificationDisplayState<T>): NotificationDisplayState<T> {
    if (!state.open || !state.displayed?.messageId) return state;
    return { ...state, open: false, closedMessageId: state.displayed.messageId };
}

export function finishExitNotification<T extends { messageId?: string; message?: string }>(state: NotificationDisplayState<T>, exitedMessageId: string): NotificationDisplayState<T> {
    if (state.open || state.displayed?.messageId !== exitedMessageId) return state;
    return { ...state, displayed: null };
}

export interface UndoRecord<T> {
    messageId: string;
    snapshot: T;
    isRunning: boolean;
}

export function consumeUndoRecord<T>(current: UndoRecord<T> | null, messageId: string): { consumed: UndoRecord<T> | null; next: UndoRecord<T> | null } {
    return current?.messageId === messageId ? { consumed: current, next: null } : { consumed: null, next: current };
}

export function clearUndoRecordForMessage<T>(current: UndoRecord<T> | null, messageId: string): UndoRecord<T> | null {
    return current?.messageId === messageId ? null : current;
}

export function clearNotificationForMessage<T extends { messageId?: string }>(current: T | undefined, messageId: string): T | undefined {
    return current?.messageId === messageId ? undefined : current;
}

export function hasHttpChanged(prev: HttpType | undefined, next: HttpType): boolean {
    if (!hasHttpDraftContent(next)) return false;
    return prev === undefined || prev.method !== next.method || prev.url !== next.url || prev.headers !== next.headers || prev.body !== next.body;
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export function getNotificationStorage(storageHost?: { readonly localStorage: StorageLike }): StorageLike | undefined {
    try {
        return storageHost?.localStorage;
    } catch {
        return undefined;
    }
}

export function readPersistNotificationsPreference(storage?: StorageLike | null): boolean {
    try {
        return storage?.getItem(PERSIST_NOTIFICATIONS_STORAGE_KEY) === 'true';
    } catch {
        return false;
    }
}

export function writePersistNotificationsPreference(persist: boolean, storage?: StorageLike | null): void {
    try {
        storage?.setItem(PERSIST_NOTIFICATIONS_STORAGE_KEY, String(persist));
    } catch {
        // Keep the in-memory preference when browser storage is unavailable.
    }
}
