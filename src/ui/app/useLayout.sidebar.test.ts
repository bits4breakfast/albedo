import { describe, expect, it } from 'vitest';
import { SIDEBAR_MIN, sidebarCodec } from './useLayout';

describe('the task list width (#306, #493)', () => {
  it('is never narrower than the width at which both tabs fit whole beside the head’s three buttons', () => {
    expect(SIDEBAR_MIN).toBe(336);
    // A width saved under an older minimum (200px, then 300px) opens at 336px.
    expect(sidebarCodec.decode('260')).toBe(336);
    expect(sidebarCodec.decode('200')).toBe(336);
    expect(sidebarCodec.decode('300')).toBe(336);
    expect(sidebarCodec.decode('360')).toBe(360);
    expect(sidebarCodec.decode('')).toBe(336);
  });
});
