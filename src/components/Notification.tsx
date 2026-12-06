import React, { useEffect, useState } from 'react';
import { Snackbar, Alert, Button, IconButton } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';

export interface NotificationProps {
    message?: string;
    messageId?: string;
    actionLabel?: string;
    onAction?: () => void;
    onDismiss?: () => void;
    autoHideDuration?: number;
    severity?: 'error' | 'warning' | 'info' | 'success';
}

export const Notification: React.FC<NotificationProps> = ({ message, messageId, severity, actionLabel, onAction, onDismiss, autoHideDuration }) => {
    const [snackbarOpen, setSnackbarOpen] = useState<boolean>(false);

    useEffect(() => {
        setSnackbarOpen(Boolean(messageId && message));
    }, [messageId, message]);

    const handleClose = (event?: React.SyntheticEvent | Event | null, reason?: string) => {
        if (reason === 'clickaway') {
            return;
        }
        setSnackbarOpen(false);
        onDismiss?.();
    };

    const handleAction = () => {
        setSnackbarOpen(false);
        onAction?.();
        onDismiss?.();
    };

    if (!messageId || !message) return null;

    return (
        <Snackbar key={messageId ?? 'empty'} open={snackbarOpen} autoHideDuration={autoHideDuration ?? 6000} onClose={handleClose}>
            <Alert
                onClose={handleClose}
                severity={severity || 'info'}
                sx={{ width: '100%', alignItems: 'center' }}
                action={actionLabel && onAction ? <>
                    <Button color="inherit" size="small" onClick={handleAction}>{actionLabel}</Button>
                    <IconButton size="small" aria-label="Close" color="inherit" onClick={handleClose}>
                        <CloseIcon fontSize="small" />
                    </IconButton>
                </> : undefined}
            >
                {message}
            </Alert>
        </Snackbar>
    );
};
