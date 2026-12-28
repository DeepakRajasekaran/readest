import { useState } from 'react';
import { MdSubtitles } from 'react-icons/md';

import { useEnv } from '@/context/EnvContext';
import { useFileSelector } from '@/hooks/useFileSelector';
import { useTranslation } from '@/hooks/useTranslation';
import type { BookDoc } from '@/libs/document';
import {
  canTranscribeLocally,
  getMissingLocalPart,
  loadTranscriptionConfig,
  saveTranscriptionConfig,
  type TranscriptionConfig,
  type TranscriptionMode,
} from '@/services/audiobook/align/transcribe';
import { classifySidecarKind } from '@/services/audiobook/analyzer';
import { useAudiobookTextSyncStore } from '@/store/audiobookTextSyncStore';
import type { PairedAudiobook } from '@/types/book';
import { getFileExtension, getFilename } from '@/utils/path';

interface AudiobookTextSyncCardProps {
  bookKey: string;
  bookDoc: BookDoc;
  audiobook: PairedAudiobook;
}

type TextField = 'endpointUrl' | 'model' | 'apiKey' | 'localModelPath' | 'localBinaryPath';

const SettingsField = ({
  label,
  placeholder,
  type = 'text',
  value,
  onChange,
}: {
  label: string;
  placeholder?: string;
  type?: string;
  value: string;
  onChange: (value: string) => void;
}) => (
  <label className='flex flex-col gap-1 text-sm'>
    <span>{label}</span>
    <input
      type={type}
      className='input input-sm eink-bordered w-full'
      placeholder={placeholder}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  </label>
);

/** How far the text of a paired audiobook is timed. */
export const TextSyncStatus = ({
  bookKey,
  audiobook,
}: Pick<AudiobookTextSyncCardProps, 'bookKey' | 'audiobook'>) => {
  const _ = useTranslation();
  const sync = useAudiobookTextSyncStore((state) => state.syncs[bookKey.split('-')[0]!]);
  const syncedCount = Object.keys(audiobook.alignments ?? {}).length;
  const percent = Math.floor((sync?.ratio ?? 0) * 100);
  return sync?.status === 'running'
    ? sync.isDownloading
      ? _('Downloading the speech model: {{percent}}%', { percent })
      : _('Listening to the audiobook: {{percent}}%', { percent })
    : syncedCount > 0
      ? _('Highlighting works in {{count}} section(s).', { count: syncedCount })
      : _('Highlights each sentence as it is read. Not set up for this audiobook yet.');
};

/** Times the text of a paired audiobook, so it is highlighted as it is read. */
const AudiobookTextSyncCard = ({ bookKey, bookDoc, audiobook }: AudiobookTextSyncCardProps) => {
  const _ = useTranslation();
  const { envConfig, appService } = useEnv();
  const { selectFiles } = useFileSelector(appService, _);
  const bookHash = bookKey.split('-')[0]!;
  const sync = useAudiobookTextSyncStore((state) => state.syncs[bookHash]);
  const startSync = useAudiobookTextSyncStore((state) => state.start);
  const cancelSync = useAudiobookTextSyncStore((state) => state.cancel);
  const [config, setConfig] = useState<TranscriptionConfig>(() =>
    appService ? loadTranscriptionConfig(appService) : { mode: 'off' },
  );
  const [showSettings, setShowSettings] = useState(false);
  const [message, setMessage] = useState('');

  const isRunning = sync?.status === 'running';
  const canRunLocally = !!appService && canTranscribeLocally(appService);

  const updateConfig = (update: Partial<TranscriptionConfig>) => {
    const next = { ...config, ...update };
    setConfig(next);
    saveTranscriptionConfig(next);
  };

  const syncText = async () => {
    if (!appService) return;
    setMessage('');
    try {
      if (config.mode === 'off' || (config.mode === 'server' && !config.endpointUrl?.trim())) {
        setShowSettings(true);
        setMessage(_('Choose how the audio is transcribed.'));
        return;
      }
      if (
        config.mode === 'local' &&
        (await getMissingLocalPart(appService, config)) === 'program'
      ) {
        setShowSettings(true);
        setMessage(
          _('whisper-cli was not found. Install whisper.cpp, or enter where the program is.'),
        );
        return;
      }
      await startSync({ envConfig, appService, bookKey, bookDoc, sidecars: [] });
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const importSubtitles = async () => {
    if (!appService) return;
    setMessage('');
    const { files } = await selectFiles({
      type: 'generic',
      multiple: true,
      extensions: ['smil', 'srt', 'vtt', 'lrc', 'json'],
      dialogTitle: _('Select Subtitle Files'),
    });
    if (!files.length) return;
    const sidecars = files.flatMap(({ file, path, name: pickedName }, i) => {
      const name = file?.name || pickedName || getFilename(path ?? '');
      const kind = classifySidecarKind(name, getFileExtension(name).toLowerCase());
      return kind ? [{ id: `picked-${i}`, kind, name, path: path ?? name, file }] : [];
    });
    const count = await startSync({ envConfig, appService, bookKey, bookDoc, sidecars });
    if (!count) setMessage(_('These subtitles do not match the text of this book.'));
  };

  const field = (name: TextField) => ({
    value: config[name] ?? '',
    onChange: (value: string) => updateConfig({ [name]: value }),
  });

  const problem = message || sync?.error;

  return (
    <div className='eink-bordered border-base-200 bg-base-100 mb-5 rounded-lg border p-4'>
      <div className='flex items-center gap-2'>
        <MdSubtitles className='h-5 w-5 shrink-0' />
        <span className='font-medium'>{_('Text Highlighting')}</span>
      </div>
      <p className='text-neutral-content mt-1 text-[0.85em]' role='status'>
        <TextSyncStatus bookKey={bookKey} audiobook={audiobook} />
      </p>
      {isRunning && (
        <>
          <progress
            className='progress eink-bordered mt-2 w-full'
            value={sync.ratio * 100}
            max={100}
          />
          <p className='text-neutral-content mt-1 text-[0.85em]'>
            {_('You can close this and start listening. Chapters are highlighted as they finish.')}
          </p>
        </>
      )}
      {problem && (
        <p className='text-error mt-2 text-[0.85em]' role='alert'>
          {problem}
        </p>
      )}
      <div className='mt-3 flex flex-wrap justify-end gap-2'>
        <button
          type='button'
          className='btn btn-ghost btn-sm'
          onClick={() => setShowSettings((shown) => !shown)}
        >
          {_('Settings')}
        </button>
        <button
          type='button'
          className='btn btn-ghost btn-sm eink-bordered'
          disabled={isRunning}
          onClick={importSubtitles}
        >
          {_('Import Subtitles')}
        </button>
        {isRunning ? (
          <button
            type='button'
            className='btn btn-contrast btn-sm'
            onClick={() => cancelSync(envConfig, bookKey)}
          >
            {_('Stop')}
          </button>
        ) : (
          !audiobook.textSynced && (
            <button type='button' className='btn btn-contrast btn-sm' onClick={syncText}>
              {_('Sync Text')}
            </button>
          )
        )}
      </div>
      {showSettings && (
        <div className='border-base-200 mt-3 grid gap-3 border-t pt-3 sm:grid-cols-2'>
          <label className='flex flex-col gap-1 text-sm'>
            <span>{_('Transcribe Audio')}</span>
            <select
              className='select select-sm eink-bordered w-full'
              value={config.mode}
              onChange={(event) => updateConfig({ mode: event.target.value as TranscriptionMode })}
            >
              <option value='off'>{_('Off')}</option>
              {canRunLocally && <option value='local'>{_('On this device')}</option>}
              <option value='server'>{_('On a Whisper server')}</option>
            </select>
          </label>
          {config.mode === 'server' && (
            <>
              <SettingsField
                label={_('Server URL')}
                type='url'
                placeholder='http://localhost:8000'
                {...field('endpointUrl')}
              />
              <SettingsField label={_('Model')} placeholder='whisper-1' {...field('model')} />
              <SettingsField label={_('API Key (optional)')} type='password' {...field('apiKey')} />
            </>
          )}
          {config.mode === 'local' && !appService?.isMobileApp && (
            <>
              <SettingsField
                label={_('Another Model (optional)')}
                placeholder='/path/to/ggml-base.bin'
                {...field('localModelPath')}
              />
              <SettingsField
                label={_('Path of whisper-cli (optional)')}
                placeholder='whisper-cli'
                {...field('localBinaryPath')}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default AudiobookTextSyncCard;
