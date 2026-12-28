import clsx from 'clsx';
import React from 'react';
import { MdFolderOpen } from 'react-icons/md';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { isTauriAppPlatform } from '@/services/environment';
import { useSettingsStore } from '@/store/settingsStore';
import { eventDispatcher } from '@/utils/event';
import { Tips } from '../primitives';
import FileSyncForm from './FileSyncForm';
import { persistCloudProviderEnabled } from './cloudSync';

const turnOffButtonClass = clsx(
  'eink-bordered',
  'h-10 rounded-lg px-4 text-sm font-medium',
  'text-error hover:bg-error/10',
  'transition-colors duration-150',
  'focus-visible:ring-error/40 focus-visible:outline-hidden focus-visible:ring-2',
);

const primaryButtonClass = clsx(
  'btn btn-contrast',
  'h-10 min-h-10 rounded-lg border-0 px-5 text-sm font-medium',
  'focus-visible:ring-base-content/40 focus-visible:outline-hidden focus-visible:ring-2',
);

/**
 * Local Folder sync panel (Syncthing, Resilio Sync, rclone mount, SMB/NFS, etc.).
 * Uses atomic dot-prefixed temp files + rename so external sync tools never
 * propagate half-written JSON files.
 */
const LocalFolderForm: React.FC = () => {
  const _ = useTranslation();
  const { settings, setSettings, saveSettings } = useSettingsStore();
  const { envConfig, appService } = useEnv();

  const stored = settings.localFolder;
  const folderPath = stored?.folderPath ?? '';
  const isActive = !!stored?.enabled && !!folderPath;
  const supported = isTauriAppPlatform();

  const persistLocal = async (patch: Partial<NonNullable<typeof stored>>) => {
    const latest = useSettingsStore.getState().settings;
    const next = {
      ...latest,
      localFolder: {
        enabled: !!latest.localFolder?.enabled,
        folderPath: latest.localFolder?.folderPath ?? '',
        ...latest.localFolder,
        ...patch,
      },
    };
    setSettings(next);
    await saveSettings(envConfig, next);
  };

  const chooseFolder = async () => {
    if (!appService) return;
    const pickedPath = await appService.selectDirectory('read');
    if (!pickedPath) return;
    await persistCloudProviderEnabled(envConfig, 'local', true, (current) => ({
      ...current,
      localFolder: {
        ...current.localFolder,
        enabled: true,
        folderPath: pickedPath,
      },
    }));
    eventDispatcher.dispatch('toast', {
      type: 'info',
      message: _('Local sync folder connected.'),
    });
  };

  const handleTurnOff = async () => {
    await persistCloudProviderEnabled(envConfig, 'local', false);
  };

  if (!supported) {
    return (
      <Tips>
        <li>{_('Local folder sync is available in the desktop and mobile apps.')}</li>
        <li>{_('On the web, use WebDAV, S3, Google Drive, OneDrive, or Dropbox instead.')}</li>
      </Tips>
    );
  }

  return (
    <div className='space-y-5'>
      <div className='eink-bordered border-base-200 bg-base-100 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3'>
        <div className='min-w-0 flex-1'>
          <p className='text-sm font-medium'>{_('Sync Folder')}</p>
          <p className='text-neutral-content truncate text-xs' title={folderPath}>
            {folderPath || _('No folder selected')}
          </p>
        </div>
        <button type='button' onClick={chooseFolder} className={primaryButtonClass}>
          <MdFolderOpen className='me-1.5 inline h-4 w-4' />
          {folderPath ? _('Change Folder') : _('Choose Folder')}
        </button>
      </div>

      {isActive && (
        <>
          <FileSyncForm kind='local' stored={stored} persist={persistLocal} />
          <div className='flex justify-end'>
            <button type='button' onClick={handleTurnOff} className={turnOffButtonClass}>
              {_('Turn Off')}
            </button>
          </div>
        </>
      )}

      <Tips>
        <li>
          {_(
            'Point this at a folder synced by Syncthing, Resilio Sync, rclone, or a network drive. Writes are atomic so partial files are never synced.',
          )}
        </li>
      </Tips>
    </div>
  );
};

export default LocalFolderForm;
