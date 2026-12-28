import { useEffect } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useAudiobookTextSyncStore } from '@/store/audiobookTextSyncStore';
import { useBookDataStore } from '@/store/bookDataStore';

// Opening the book and its first page come first.
const RESUME_DELAY_MS = 5_000;

/**
 * Goes on timing the text of the paired audiobook where it stopped when the
 * book was closed, takes over what another device has done, or shares what is
 * done with a cloud connected since.
 */
export const useAudiobookTextSyncResume = (bookKey: string) => {
  const { envConfig, appService } = useEnv();

  useEffect(() => {
    if (!appService) return;
    const bookHash = bookKey.split('-')[0]!;
    const { start, stop } = useAudiobookTextSyncStore.getState();
    const timer = setTimeout(() => {
      const { getConfig, getBookData } = useBookDataStore.getState();
      const audiobook = getConfig(bookKey)?.audiobook;
      const bookDoc = getBookData(bookKey)?.bookDoc;
      if (!audiobook || !bookDoc) return;
      if (useAudiobookTextSyncStore.getState().syncs[bookHash]) return;
      void start({ envConfig, appService, bookKey, bookDoc, resume: true });
    }, RESUME_DELAY_MS);
    return () => {
      clearTimeout(timer);
      stop(bookHash);
    };
  }, [bookKey, envConfig, appService]);
};
