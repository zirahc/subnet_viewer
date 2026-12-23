import { describe, expect, it } from 'vitest';
import { getNotesPanel, openNotesPanel, parseNotesPanel, setNotesPanel, toggleNotesPanel } from './notesPanelState';

describe('notes panel state', () => {
  it('reads the stored state, anything else as closed on "general"', () => {
    expect(parseNotesPanel('{"open":true,"view":"all"}')).toEqual({ open: true, view: 'all', focusSeq: 0 });
    expect(parseNotesPanel('{"open":"yes","view":"other"}')).toEqual({ open: false, view: 'general', focusSeq: 0 });
    for (const raw of [null, '', 'not json', 'null', '42']) expect(parseNotesPanel(raw)).toEqual({ open: false, view: 'general', focusSeq: 0 });
  });

  it('opens with focus, closes without, and keeps the view', () => {
    // No sessionStorage under node: the state still works for the page view.
    expect(getNotesPanel()).toEqual({ open: false, view: 'general', focusSeq: 0 });
    toggleNotesPanel();
    expect(getNotesPanel()).toEqual({ open: true, view: 'general', focusSeq: 1 });
    setNotesPanel({ view: 'all' });
    expect(getNotesPanel()).toEqual({ open: true, view: 'all', focusSeq: 1 });
    const same = getNotesPanel();
    setNotesPanel({ open: true });
    expect(getNotesPanel()).toBe(same);
    toggleNotesPanel();
    expect(getNotesPanel()).toEqual({ open: false, view: 'all', focusSeq: 1 });
    openNotesPanel('general');
    expect(getNotesPanel()).toEqual({ open: true, view: 'general', focusSeq: 2 });
  });
});
