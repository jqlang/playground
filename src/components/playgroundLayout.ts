import type { SxProps, Theme } from '@mui/material';

export type PlaygroundGridArea = 'query' | 'json' | 'output';

export const PLAYGROUND_CONTAINER_SX = {
    display: 'grid',
    flexGrow: 1,
    minWidth: '100%',
    columnGap: 2,
    rowGap: 0,
    gridTemplateColumns: {
        xs: 'minmax(0, 1fr)',
        md: 'minmax(0, 1fr) minmax(0, 1fr)',
    },
    gridTemplateRows: {
        xs: 'auto auto auto',
        md: 'auto 1fr',
    },
    gridTemplateAreas: {
        xs: '"query" "output" "json"',
        md: '"query output" "json output"',
    },
} satisfies SxProps<Theme>;

export function getPlaygroundAreaSx(area: PlaygroundGridArea, minHeight?: number) {
    return {
        gridArea: area,
        display: 'flex' as const,
        flexDirection: 'column' as const,
        minWidth: 0,
        ...(minHeight !== undefined ? { minHeight } : {}),
    } satisfies SxProps<Theme>;
}
