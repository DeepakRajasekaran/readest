import { getActiveFileSyncBackends } from '@/services/sync/cloudSyncProvider';
import { useSettingsStore } from '@/store/settingsStore';
import { OWN_CLOUD_USER_ID } from '@/types/replica';
import { getUserID } from '@/utils/access';

export const isOwnCloudActive = (): boolean =>
  getActiveFileSyncBackends(useSettingsStore.getState().settings).length > 0;

/** The account changes sync under, or null while they stay on this device. */
export const getSyncOwner = async (): Promise<string | null> =>
  (await getUserID()) ?? (isOwnCloudActive() ? OWN_CLOUD_USER_ID : null);

/** The same without waiting for a session: for changes saved while offline. */
export const getStoredSyncOwner = (): string => {
  const user = JSON.parse(localStorage.getItem('user') || '{}') as { id?: string };
  return user.id || (isOwnCloudActive() ? OWN_CLOUD_USER_ID : '');
};
