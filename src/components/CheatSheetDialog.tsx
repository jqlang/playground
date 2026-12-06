import React from 'react';
import {
    Dialog,
    DialogTitle,
    DialogContent,
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableRow,
    Typography,
    Paper,
    useTheme,
    IconButton,
    Box,
    Link,
    Checkbox,
    FormControlLabel
} from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';

import { CHEATSHEET_EXAMPLES, buildExampleHref, isPlainLeftClick } from './exampleLoading';

interface CheatsheetDialogProps {
    open: boolean;
    onClose: () => void;
    persistNotifications: boolean;
    onPersistNotificationsChange: (persist: boolean) => void;
    onExampleClick: (json: string, query: string) => void;
}

const CheatsheetDialog: React.FC<CheatsheetDialogProps> = ({ open, onClose, onExampleClick, persistNotifications, onPersistNotificationsChange }) => {
    const theme = useTheme();

    return (
        <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
            <DialogTitle sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                Cheatsheet
                <IconButton aria-label="close" onClick={onClose} sx={{ color: 'grey.500' }}>
                    <CloseIcon />
                </IconButton>
            </DialogTitle>
            <DialogContent dividers>
                <Box sx={{ mb: 1.5 }}>
                    <FormControlLabel
                        control={
                            <Checkbox
                                size="small"
                                checked={persistNotifications}
                                onChange={(_, checked) => onPersistNotificationsChange(checked)}
                            />
                        }
                        label="Keep notifications open until dismissed"
                    />
                </Box>
                <TableContainer component={Paper} sx={{ bgcolor: 'background.default' }}>
                    <Table>
                        <TableHead>
                            <TableRow>
                                <TableCell>
                                    <Typography variant="body1" sx={{ fontWeight: 'bold', color: 'text.primary' }}>
                                        Example
                                    </Typography>
                                </TableCell>
                                <TableCell>
                                    <Typography variant="body1" sx={{ fontWeight: 'bold', color: 'text.primary' }}>
                                        Description
                                    </Typography>
                                </TableCell>
                            </TableRow>
                        </TableHead>
                        <TableBody>
                            {CHEATSHEET_EXAMPLES.map((row, index) => {
                                const href = buildExampleHref(row.json, row.query);
                                const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
                                    if (!isPlainLeftClick(event)) return;
                                    event.preventDefault();
                                    onExampleClick(row.json, row.query);
                                };
                                const linkSx = { display: 'flex', alignItems: 'center', p: 2, width: '100%', height: '100%', boxSizing: 'border-box' };

                                return (
                                    <TableRow key={index} sx={{ '&:hover': { bgcolor: 'action.hover' } }}>
                                        <TableCell sx={{ p: 0, height: '1px' }}>
                                            <Link href={href} onClick={handleClick} underline="none" color="inherit" sx={linkSx}>
                                                <Box
                                                    component="code"
                                                    sx={{
                                                        display: 'inline-block',
                                                        px: 0.5,
                                                        py: 0.25,
                                                        bgcolor: theme.palette.code.background,
                                                        borderRadius: 1,
                                                        fontFamily: 'Monaco, Menlo, "Courier New", monospace',
                                                        fontSize: '0.875em',
                                                        color: theme.palette.code.text,
                                                    }}
                                                >
                                                    {row.query}
                                                </Box>
                                            </Link>
                                        </TableCell>
                                        <TableCell sx={{ p: 0, height: '1px' }}>
                                            <Link href={href} onClick={handleClick} underline="none" color="inherit" sx={linkSx} tabIndex={-1}>
                                                <Typography variant="body1" sx={{ color: 'text.secondary' }}>
                                                    {row.description}
                                                </Typography>
                                            </Link>
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                </TableContainer>
                <Box sx={{ mt: 2, display: 'flex', justifyContent: 'center' }}>
                    <Typography variant="body1" sx={{ color: 'text.secondary' }}>
                        <Link href="https://jqlang.github.io/jq/manual/" target="_blank" style={{ textDecoration: 'none', color: 'inherit' }}>
                            More Examples and References
                        </Link>
                    </Typography>
                </Box>
            </DialogContent>
        </Dialog>
    );
};

export default CheatsheetDialog;
