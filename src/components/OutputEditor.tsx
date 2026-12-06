import { Box, useTheme } from '@mui/material';
import { alpha } from '@mui/material/styles';
import Editor from './Editor';
import TabList from './TabList';
import { getStderrLabel, type PlaygroundOutput } from './outputState';

interface OutputEditorProps {
    output: PlaygroundOutput;
}

const OutputEditor: React.FC<OutputEditorProps> = ({ output }) => {
    const theme = useTheme();
    const label = getStderrLabel(output);
    const accentColor = output.stderrKind === 'warning' ? theme.palette.warning.main : theme.palette.error.main;

    return (
        <TabList tabs={[{
            label: 'Output',
            value: 'editor',
            content: (
                <Box sx={{ position: 'relative', height: '100%', width: '100%' }}>
                    <Box sx={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                        <Box sx={{ flex: '1 1 0', minHeight: 'min(80px, 55%)', width: '100%', minWidth: 0, overflow: 'hidden' }}>
                            <Editor language="json" readOnly={true} value={output.stdout} />
                        </Box>
                        {output.stderr.length > 0 && (
                            <Box role="region" aria-label={label} sx={{
                                flex: '0 1 auto', minHeight: 0, maxHeight: 'min(45%, 200px)', overflow: 'auto',
                                borderTop: 2, borderColor: accentColor,
                                bgcolor: alpha(accentColor, theme.palette.mode === 'dark' ? 0.14 : 0.08),
                                px: 1.5, py: 1, boxSizing: 'border-box',
                                '@media (max-height: 400px)': { py: 0.25 },
                            }}>
                                <Box component="pre" sx={{
                                    m: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                                    fontFamily: theme.typography.body2.fontFamily, fontSize: theme.typography.body2.fontSize,
                                    color: output.stderrKind === 'error'
                                        ? (theme.palette.mode === 'dark' ? '#ff8a80' : '#c62828')
                                        : 'text.primary',
                                }}>{output.stderr}</Box>
                            </Box>
                        )}
                    </Box>
                </Box>
            ),
        }]} />
    );
}

export default OutputEditor;
