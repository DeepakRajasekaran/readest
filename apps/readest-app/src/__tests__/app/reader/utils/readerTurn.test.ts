import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { viewPagination } from '@/app/reader/hooks/usePagination';
import { turnSection } from '@/app/reader/utils/readerTurn';
import type { ViewSettings } from '@/types/book';
import type { FoliateView } from '@/types/view';
import { eventDispatcher } from '@/utils/event';

describe('turning to another section', () => {
  const chosen = vi.fn();
  const onChosen = (event: CustomEvent) => chosen(event.detail);

  beforeEach(() => eventDispatcher.on('chapter-chosen', onChosen));
  afterEach(() => {
    eventDispatcher.off('chapter-chosen', onChosen);
    chosen.mockClear();
  });

  // A book of two sections, opened at the first.
  const open = () => {
    const goTo = async (section: number) => {
      await Promise.resolve();
      if (section >= 0 && section < 2) view.lastLocation = { cfi: `${section}` };
    };
    const view = {
      lastLocation: { cfi: '0' },
      renderer: {
        prevSection: () => goTo(Number(view.lastLocation?.cfi) - 1),
        nextSection: () => goTo(Number(view.lastLocation?.cfi) + 1),
      },
    } as FoliateView;
    return view;
  };

  it('is told of once it is there', async () => {
    const view = open();
    const turning = turnSection(view, true);
    expect(chosen).not.toHaveBeenCalled();
    await turning;
    expect(view.lastLocation).toEqual({ cfi: '1' });
    expect(chosen).toHaveBeenCalledExactlyOnceWith({ view });
  });

  it('is not told of at either end of the book', async () => {
    const view = open();
    await turnSection(view, false);
    expect(chosen).not.toHaveBeenCalled();
    await turnSection(view, true);
    await turnSection(view, true);
    expect(chosen).toHaveBeenCalledOnce();
  });

  it.each([
    [false, 'right', 'left'],
    [true, 'left', 'right'],
  ] as const)('is told of for a key or a button, RTL: %s', async (rtl, onward, back) => {
    const view = open();
    for (const [side, cfi] of [
      [onward, '1'],
      [back, '0'],
      ['down', '1'],
      ['up', '0'],
    ] as const) {
      chosen.mockClear();
      await viewPagination(view, { rtl } as ViewSettings, side, 'section');
      expect(view.lastLocation).toEqual({ cfi });
      expect(chosen).toHaveBeenCalledOnce();
    }
  });
});
