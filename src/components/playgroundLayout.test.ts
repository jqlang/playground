import { describe, it, expect } from 'vitest';
import {
    PLAYGROUND_CONTAINER_SX,
    getPlaygroundAreaSx,
} from './playgroundLayout';

describe('playgroundLayout', () => {
    it('places output between query and json in a single minmax column on narrow viewports (< md)', () => {
        expect(PLAYGROUND_CONTAINER_SX.display).toBe('grid');
        expect(PLAYGROUND_CONTAINER_SX.gridTemplateAreas.xs).toBe('"query" "output" "json"');
        expect(PLAYGROUND_CONTAINER_SX.gridTemplateColumns.xs).toBe('minmax(0, 1fr)');
        expect(PLAYGROUND_CONTAINER_SX.gridTemplateRows.xs).toBe('auto auto auto');
    });

    it('keeps query/json on the left and full-height output on the right on desktop (md+)', () => {
        expect(PLAYGROUND_CONTAINER_SX.gridTemplateAreas.md).toBe('"query output" "json output"');
        expect(PLAYGROUND_CONTAINER_SX.gridTemplateColumns.md).toBe('minmax(0, 1fr) minmax(0, 1fr)');
        expect(PLAYGROUND_CONTAINER_SX.gridTemplateRows.md).toBe('auto 1fr');
        expect(PLAYGROUND_CONTAINER_SX.columnGap).toBe(2);
        expect(PLAYGROUND_CONTAINER_SX.rowGap).toBe(0);
    });

    it('configures grid areas as flex columns with minWidth: 0 and optional minHeight', () => {
        expect(getPlaygroundAreaSx('query')).toEqual({
            gridArea: 'query',
            display: 'flex',
            flexDirection: 'column',
            minWidth: 0,
        });
        expect(getPlaygroundAreaSx('output', 400)).toEqual({
            gridArea: 'output',
            display: 'flex',
            flexDirection: 'column',
            minWidth: 0,
            minHeight: 400,
        });
    });
});
