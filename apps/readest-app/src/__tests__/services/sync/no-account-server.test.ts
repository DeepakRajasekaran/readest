import { describe, expect, it, vi } from 'vitest';
import type { SystemSettings } from '@/types/settings';

vi.mock('@/utils/accountServer', () => ({
  isSupabaseConfigured: false,
  rawSupabaseUrl: '',
  rawSupabaseAnonKey: '',
}));

import { searchMetadata } from '@/libs/metadata';
import { getCloudSyncProviders, isReadestCloudEnabled } from '@/services/sync/cloudSyncProvider';

describe('a build without an account server', () => {
  it('never counts Readest Cloud, so nothing asks the reader to sign in', () => {
    expect(isReadestCloudEnabled({} as SystemSettings)).toBe(false);
    expect(isReadestCloudEnabled({ readestCloud: { enabled: true } } as SystemSettings)).toBe(
      false,
    );
    expect(getCloudSyncProviders({} as SystemSettings)).toEqual([]);
  });

  it('syncs through the own cloud alone', () => {
    const settings = { webdav: { enabled: true } } as SystemSettings;
    expect(getCloudSyncProviders(settings)).toEqual(['webdav']);
  });

  it('looks book details up at Open Library itself', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"docs":[]}'));
    expect(await searchMetadata({ title: 'Dune' })).toEqual([]);
    expect(fetchMock).toHaveBeenCalled();
    for (const [url] of fetchMock.mock.calls) expect(String(url)).toContain('openlibrary.org');
    fetchMock.mockRestore();
  });
});
