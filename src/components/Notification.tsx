import React, { useEffect, useRef, useState } from 'react';
import { Snackbar, Alert, Box, Button, IconButton, alpha, useTheme } from '@mui/material';
import { keyframes } from '@emotion/react';
import CloseIcon from '@mui/icons-material/Close';
import {
    INITIAL_PAUSE_STATE,
    createInitialDisplayState,
    syncDisplayedNotification,
    closeDisplayedNotification,
    finishExitNotification,
    resolveAutoHideDuration,
    isNotificationPaused,
    transitionPauseState,
    getSnackbarTimerProps,
} from './notificationState';

export interface NotificationProps {
    message?: string;
    messageId?: string;
    actionLabel?: string;
    onAction?: () => void;
    onDismiss?: (messageId: string) => void;
    autoHideDuration?: number | null;
    severity?: 'error' | 'warning' | 'info' | 'success';
}

const countdownShrink = keyframes`
    from { transform: scaleX(1); }
    to { transform: scaleX(0); }
`;

export const Notification: React.FC<NotificationProps> = ({ message, messageId, severity, actionLabel, onAction, onDismiss, autoHideDuration }) => {
    const theme = useTheme();
    const [displayState, setDisplayState] = useState(() => createInitialDisplayState<NotificationProps>());
    const [pauseState, setPauseState] = useState(INITIAL_PAUSE_STATE);
    const prevMessageIdRef = useRef<string | null>(null);

    useEffect(() => {
        const incoming = { message, messageId, severity, actionLabel, onAction, onDismiss, autoHideDuration };
        setDisplayState(prev => syncDisplayedNotification(prev, incoming));
        if (!messageId) {
            prevMessageIdRef.current = null;
        } else if (messageId !== prevMessageIdRef.current) {
            prevMessageIdRef.current = messageId;
            setPauseState(prev => transitionPauseState(prev, 'reset', true));
        }
    }, [message, messageId, severity, actionLabel, onAction, onDismiss, autoHideDuration]);

    const displayed = displayState.displayed;
    if (!displayed?.messageId || !displayed.message) return null;

    const effectiveDuration = resolveAutoHideDuration(displayed.autoHideDuration);
    const isPaused = isNotificationPaused(pauseState);
    const timerProps = getSnackbarTimerProps(effectiveDuration, isPaused);
    const displayedSeverity = displayed.severity || 'info';
    const accentColor = theme.palette[displayedSeverity].main;

    const handleClose = (event?: React.SyntheticEvent | Event | null, reason?: string) => {
        if (reason === 'clickaway' || !displayState.open || !displayed.messageId) return;
        const closingId = displayed.messageId;
        setDisplayState(closeDisplayedNotification);
        onDismiss?.(closingId);
    };

    const handleAction = () => {
        if (!displayState.open || !displayed.messageId) return;
        const closingId = displayed.messageId;
        setDisplayState(closeDisplayedNotification);
        displayed.onAction?.();
        onDismiss?.(closingId);
    };

    const handleExited = () => {
        const exitedId = displayed.messageId;
        if (exitedId) setDisplayState(prev => finishExitNotification(prev, exitedId));
    };

    const handleMouseEnter = () => setPauseState(prev => transitionPauseState(prev, 'mouseEnter', displayState.open));
    const handleMouseLeave = () => setPauseState(prev => transitionPauseState(prev, 'mouseLeave', displayState.open));
    const handleFocus = () => setPauseState(prev => transitionPauseState(prev, 'focus', displayState.open));
    const handleBlur = (event: React.FocusEvent<HTMLDivElement>) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setPauseState(prev => transitionPauseState(prev, 'blur', displayState.open));
    };

    return (
        <Snackbar
            key={displayed.messageId}
            open={displayState.open}
            anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
            disableWindowBlurListener
            autoHideDuration={timerProps.autoHideDuration}
            resumeHideDuration={timerProps.resumeHideDuration}
            onClose={handleClose}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            onFocus={handleFocus}
            onBlur={handleBlur}
            slotProps={{ transition: { onExited: handleExited } }}
        >
            <Alert
                severity={displayedSeverity}
                variant="standard"
                sx={{
                    width: '100%',
                    position: 'relative',
                    overflow: 'hidden',
                    alignItems: 'center',
                    borderRadius: '6px',
                    border: '1px solid',
                    borderColor: alpha(accentColor, theme.palette.mode === 'dark' ? 0.38 : 0.35),
                    boxShadow: theme.shadows[4],
                    fontFamily: theme.typography.fontFamily,
                    fontSize: '0.875rem',
                    lineHeight: 1.4,
                    padding: '8px 10px 10px 14px',
                    '& .MuiAlert-icon': { py: 0, mr: 1.25, alignItems: 'center' },
                    '& .MuiAlert-message': {
                        py: 0,
                        fontFamily: theme.typography.fontFamily,
                        fontSize: '0.875rem',
                        lineHeight: 1.4,
                    },
                    '& .MuiAlert-action': { pt: 0, pb: 0, pl: 1.5, mr: 0, alignItems: 'center', gap: 0.5 },
                }}
                action={<>
                    {displayed.actionLabel && displayed.onAction && (
                        <Button color="inherit" size="small" onClick={handleAction} sx={{ fontWeight: 600, minWidth: 'auto', px: 1 }}>
                            {displayed.actionLabel}
                        </Button>
                    )}
                    <IconButton size="small" aria-label="Close" color="inherit" onClick={() => handleClose()}>
                        <CloseIcon fontSize="small" />
                    </IconButton>
                </>}
            >
                {displayed.message}
                {timerProps.showProgressBar && effectiveDuration !== null && (
                    <Box aria-hidden="true" sx={{
                        position: 'absolute',
                        left: 0,
                        right: 0,
                        bottom: 0,
                        height: 3,
                        bgcolor: 'rgba(128, 128, 128, 0.12)',
                        pointerEvents: 'none',
                        '@media (prefers-reduced-motion: reduce)': { display: 'none' },
                    }}>
                        <Box key={pauseState.timerCycle} sx={{
                            height: '100%',
                            width: '100%',
                            bgcolor: accentColor,
                            transformOrigin: 'left center',
                            animation: `${countdownShrink} ${effectiveDuration}ms linear forwards`,
                            animationPlayState: isPaused || !displayState.open ? 'paused' : 'running',
                        }} />
                    </Box>
                )}
            </Alert>
        </Snackbar>
    );
};
