// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AudiobookPairingDialog from '@/app/reader/components/audiobook/AudiobookPairingDialog';
import type { BookDoc } from '@/libs/document';
import { saveTranscriptionConfig } from '@/services/audiobook/align/transcribe';
import { useAudiobookTextSyncStore } from '@/store/audiobookTextSyncStore';
import type { AudiobookChapter, PairedAudiobook } from '@/types/book';
import { eventDispatcher } from '@/utils/event';

const h = vi.hoisted(() => {
  const chapters: AudiobookChapter[] = Array.from({ length: 300 }, (_, index) => ({
    id: `audio-0:${index}`,
    fileId: 'audio-0',
    label: `Track ${index + 1}`,
    start: index * 60,
    end: (index + 1) * 60,
  }));
  const association: PairedAudiobook = {
    version: 1,
    files: [
      {
        id: 'audio-0',
        name: 'book.m4b',
        path: 'book-hash/audiobook/book.m4b',
        duration: chapters.length * 60,
      },
    ],
    chapters,
    mappings: chapters.map((chapter, index) => ({
      ebookChapterId: `chapter-${index + 1}.xhtml`,
      audioChapterId: chapter.id,
    })),
    createdAt: 1,
  };
  return {
    association,
    config: { audiobook: association as PairedAudiobook | undefined, updatedAt: 1 },
    book: { hash: 'book-hash', title: 'A Very Good Book', format: 'EPUB' },
    appService: null as Record<string, unknown> | null,
    selectFiles: vi.fn(),
    parseAudiobookFile: vi.fn(),
    saveConfig: vi.fn(),
    previewStop: vi.fn(),
    requestStoragePermission: vi.fn(),
    ttsEnabled: false,
  };
});

vi.mock('@/components/Dialog', () => ({
  default: ({ title, children }: { title: string; children: ReactNode }) => (
    <div role='dialog' aria-label={title}>
      {children}
    </div>
  ),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (value: string, params?: Record<string, string | number>) =>
    Object.entries(params ?? {}).reduce(
      (result, [key, replacement]) => result.replace(`{{${key}}}`, String(replacement)),
      value,
    ),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: h.appService, envConfig: {} }),
}));

vi.mock('@/hooks/useFileSelector', () => ({
  useFileSelector: () => ({ selectFiles: h.selectFiles }),
}));

vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: (selector: (state: unknown) => unknown) =>
    selector({
      getConfig: () => h.config,
      getBookData: () => ({ book: h.book }),
      setConfig: vi.fn(),
      saveConfig: h.saveConfig,
    }),
}));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: {
    getState: () => ({
      getViewSettings: vi.fn(),
      setViewSettings: vi.fn(),
      getViewState: () => ({ ttsEnabled: h.ttsEnabled }),
    }),
  },
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({ settings: {} }),
}));

vi.mock('@/services/audiobook/metadata', () => ({
  parseAudiobookFile: h.parseAudiobookFile,
}));

vi.mock('@/utils/permission', () => ({
  requestStoragePermission: h.requestStoragePermission,
}));

vi.mock('@/services/audiobook/preview', () => ({
  AudiobookPreviewPlayer: class {
    stop = h.previewStop;
    toggle = vi.fn();
    dispose = vi.fn();
  },
}));

const bookDoc = {
  toc: Array.from({ length: 300 }, (_, index) => ({
    id: index,
    label: `Chapter ${index + 1}`,
    href: `chapter-${index + 1}.xhtml`,
    index,
  })),
} as unknown as BookDoc;

describe('AudiobookPairingDialog', () => {
  beforeEach(() => {
    useAudiobookTextSyncStore.setState({ start: vi.fn(async () => 0) });
    h.config.audiobook = h.association;
    h.appService = null;
    h.selectFiles.mockReset();
    h.parseAudiobookFile.mockReset();
    h.saveConfig.mockReset();
    h.previewStop.mockReset();
    h.ttsEnabled = false;
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('identifies the ebook on the first pairing step', () => {
    h.config.audiobook = undefined;
    render(<AudiobookPairingDialog bookKey='book-hash-view' bookDoc={bookDoc} onClose={vi.fn()} />);

    expect(screen.getByRole('dialog', { name: 'Pair Audiobook' })).toBeTruthy();
    expect(screen.getByText(/Pair a local recording with “A Very Good Book”/)).toBeTruthy();
  });

  it('shows book context and mounts only one audio option list while editing a large mapping', () => {
    const { container } = render(
      <AudiobookPairingDialog bookKey='book-hash-view' bookDoc={bookDoc} onClose={vi.fn()} />,
    );

    expect(container.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(
      'Manage Audiobook',
    );
    expect(container.textContent).toContain('A Very Good Book');
    const editButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Edit Mapping',
    );
    fireEvent.click(editButton!);

    expect(container.textContent).toContain('Review Chapter Mapping');
    expect(container.textContent).toContain('Save Changes');
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);

    fireEvent.click(container.querySelector('button[aria-label="Audio for Chapter 1"]')!);
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(301);
  });

  it('adds new audio files to a local pairing and keeps its existing rows', async () => {
    const episode = (fileId: string, number: number): AudiobookChapter => ({
      id: `${fileId}:0`,
      fileId,
      label: `Episode ${number}`,
      start: 0,
      end: 60,
    });
    h.config.audiobook = {
      version: 1,
      files: [
        {
          id: 'audio-0',
          name: 'ep1.mp3',
          path: 'book-hash/audiobook/1-audio-0-ep1.mp3',
          duration: 60,
        },
        {
          id: 'audio-1',
          name: 'ep3.mp3',
          path: 'book-hash/audiobook/1-audio-1-ep3.mp3',
          duration: 60,
        },
      ],
      chapters: [episode('audio-0', 1), episode('audio-1', 3)],
      mappings: [
        { ebookChapterId: 'chapter-1.xhtml', audioChapterId: 'audio-0:0' },
        { ebookChapterId: 'chapter-3.xhtml', audioChapterId: 'audio-1:0' },
      ],
      createdAt: 1,
    };
    const appService = {
      isIOSApp: false,
      loadLibraryBooks: vi.fn().mockResolvedValue([]),
      createDir: vi.fn().mockResolvedValue(undefined),
      copyFile: vi.fn().mockResolvedValue(undefined),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn().mockResolvedValue(undefined),
      deleteDir: vi.fn().mockResolvedValue(undefined),
    };
    h.appService = appService;
    const already = new File(['old'], 'ep1.mp3', { type: 'audio/mpeg' });
    const missing = new File(['new'], 'ep2.mp3', { type: 'audio/mpeg' });
    h.selectFiles.mockResolvedValue({ files: [{ file: missing }, { file: already }] });
    h.parseAudiobookFile.mockImplementation(async (file: File, id: string) => ({
      id,
      name: file.name,
      duration: 60,
      chapters: [episode(id, 2)],
    }));
    h.saveConfig.mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(<AudiobookPairingDialog bookKey='book-hash-view' bookDoc={bookDoc} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add Audio' }));

    await screen.findByText('Review Chapter Mapping');
    expect(h.parseAudiobookFile).toHaveBeenCalledOnce();
    expect(h.parseAudiobookFile).toHaveBeenCalledWith(missing, 'audio-2', undefined);
    expect(screen.getByRole('button', { name: 'Audio for Chapter 1' }).textContent).toContain(
      'Episode 1',
    );
    expect(screen.getByRole('button', { name: 'Audio for Chapter 3' }).textContent).toContain(
      'Episode 3',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Audio for Chapter 2' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'No audio',
      'Episode 1 · 1:00',
      'Episode 2 · 1:00',
      'Episode 3 · 1:00',
    ]);
    fireEvent.click(screen.getByRole('option', { name: 'Episode 2 · 1:00' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(appService.writeFile).toHaveBeenCalledOnce();
    expect(appService.writeFile).toHaveBeenCalledWith(expect.any(String), 'Books', missing);
    expect(appService.deleteFile).not.toHaveBeenCalled();
    const saved = h.saveConfig.mock.calls[0]![2].audiobook as PairedAudiobook;
    expect(saved.files.map((file) => file.name)).toEqual(['ep1.mp3', 'ep2.mp3', 'ep3.mp3']);
    // The speed chosen since stays.
    expect(h.saveConfig.mock.calls[0]![2].viewSettings).not.toHaveProperty('ttsRate');
    expect(saved.mappings).toEqual([
      { ebookChapterId: 'chapter-1.xhtml', audioChapterId: 'audio-0:0' },
      { ebookChapterId: 'chapter-2.xhtml', audioChapterId: 'audio-2:0' },
      { ebookChapterId: 'chapter-3.xhtml', audioChapterId: 'audio-1:0' },
    ]);
  });

  describe('on Android', () => {
    beforeEach(() => {
      h.config.audiobook = undefined;
      h.requestStoragePermission.mockReset().mockResolvedValue(true);
    });

    it('keeps a picked file, which it is only lent, as a copy of its own', async () => {
      const lent = '/data/cache/0f3e.m4b';
      const files: Record<string, string> = {};
      const deleteFile = vi.fn();
      h.appService = {
        appPlatform: 'tauri',
        isAndroidApp: true,
        isMobileApp: true,
        openFile: async () =>
          Object.assign(new File(['audio'], 'book.m4b'), {
            getNativeLocation: () => ({ path: lent }),
          }),
        createDir: vi.fn(),
        copyFile: vi.fn(async (from: string, _: string, to: string) => {
          files[to] = from;
        }),
        deleteFile,
        loadLibraryBooks: async () => [],
      };
      h.selectFiles.mockResolvedValue({
        files: [{ path: 'content://media/audio/7', name: 'book.m4b' }],
      });
      h.parseAudiobookFile.mockResolvedValue({
        id: 'audio-0',
        name: 'book.m4b',
        duration: 60,
        chapters: [{ id: 'audio-0:0', fileId: 'audio-0', label: 'Chapter 1', start: 0, end: 60 }],
      });
      h.saveConfig.mockResolvedValue(undefined);
      const onClose = vi.fn();
      const book = {
        toc: bookDoc.toc!.slice(0, 1),
        sections: [],
        splitTOCHref: (href: string) => [href],
      } as unknown as BookDoc;
      const { unmount } = render(
        <AudiobookPairingDialog bookKey='book-hash-view' bookDoc={book} onClose={onClose} />,
      );

      fireEvent.click(screen.getByRole('button', { name: /Select Audio File/ }));
      await waitFor(() => expect(onClose).toHaveBeenCalled());

      const saved = h.saveConfig.mock.calls[0]![2].audiobook as PairedAudiobook;
      expect(saved.storageMode).toBe('copied');
      // At the narrator's pace, not the faster one of computer voices.
      expect(h.saveConfig.mock.calls[0]![2].viewSettings.ttsRate).toBe(1);
      expect(files[saved.files[0]!.path]).toBe(lent);
      unmount();
      await waitFor(() => expect(deleteFile).toHaveBeenCalledWith(lent, 'None'));
    });

    it('keeps the temporary copies while the tracks are put in order', async () => {
      saveTranscriptionConfig({ mode: 'off' });
      const deleteFile = vi.fn(async () => {});
      h.appService = {
        appPlatform: 'tauri',
        isAndroidApp: true,
        isMobileApp: true,
        openFile: async (path: string) =>
          Object.assign(new File(['audio'], `${path.at(-1)}.mp3`), {
            getNativeLocation: () => ({ path: `/data/cache/${path.at(-1)}.mp3` }),
          }),
        deleteFile,
        loadLibraryBooks: async () => [],
      };
      h.selectFiles.mockResolvedValue({
        files: [1, 2].map((n) => ({ path: `content://media/audio/${n}`, name: `${n}.mp3` })),
      });
      h.parseAudiobookFile.mockImplementation(async (file: File, id: string) => ({
        id,
        name: file.name,
        duration: 60,
        chapters: [{ id: `${id}:0`, fileId: id, label: file.name, start: 0, end: 60 }],
      }));
      const onClose = vi.fn();
      const book = {
        ...bookDoc,
        sections: [],
        splitTOCHref: (href: string) => [href],
      } as unknown as BookDoc;
      const { unmount } = render(
        <AudiobookPairingDialog bookKey='book-hash-view' bookDoc={book} onClose={onClose} />,
      );
      fireEvent.click(screen.getByRole('button', { name: /Select Audio File/ }));
      await screen.findByText('Review Chapter Mapping');
      fireEvent.click(screen.getAllByRole('button', { name: /Move down/i })[0]!);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(deleteFile).not.toHaveBeenCalled();

      unmount();
      await waitFor(() => expect(deleteFile).toHaveBeenCalledTimes(2));
    });

    it('deletes the temporary copy of a recording that is there in another format too', async () => {
      saveTranscriptionConfig({ mode: 'off' });
      const seconds: Record<string, number> = { '1.mp3': 60, '2.mp3': 60, 'book.m4b': 120 };
      const deleteFile = vi.fn(async () => {});
      h.appService = {
        appPlatform: 'tauri',
        isAndroidApp: true,
        isMobileApp: true,
        openFile: async (path: string) => {
          const name = path.split('/').at(-1)!;
          return Object.assign(new File(['audio'], name), {
            getNativeLocation: () => ({ path: `/data/cache/${name}` }),
          });
        },
        deleteFile,
        loadLibraryBooks: async () => [],
      };
      h.selectFiles.mockResolvedValue({
        files: Object.keys(seconds).map((name) => ({ path: `content://audio/${name}`, name })),
      });
      h.parseAudiobookFile.mockImplementation(async ({ name }: File, id: string) => ({
        id,
        name,
        duration: seconds[name],
        chapters: [{ id: `${id}:0`, fileId: id, label: name, start: 0, end: seconds[name] }],
      }));
      const book = {
        ...bookDoc,
        sections: [],
        splitTOCHref: (href: string) => [href],
      } as unknown as BookDoc;
      render(<AudiobookPairingDialog bookKey='book-hash-view' bookDoc={book} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: /Select Audio File/ }));

      await screen.findByText('Review Chapter Mapping');
      expect(deleteFile.mock.calls).toEqual([['/data/cache/book.m4b', 'None']]);
    });

    it('asks for access to files before a folder is picked', async () => {
      h.requestStoragePermission.mockResolvedValue(false);
      const selectDirectory = vi.fn();
      h.appService = {
        appPlatform: 'tauri',
        isAndroidApp: true,
        isMobileApp: true,
        selectDirectory,
        loadLibraryBooks: async () => [],
      };
      render(
        <AudiobookPairingDialog bookKey='book-hash-view' bookDoc={bookDoc} onClose={vi.fn()} />,
      );
      fireEvent.click(screen.getByRole('button', { name: /Select Audio Folder/ }));

      expect((await screen.findByRole('alert')).textContent).toMatch(/access to all files/);
      expect(selectDirectory).not.toHaveBeenCalled();
    });
  });

  describe('picked in the Read Aloud player', () => {
    const speak = vi.fn();
    const book = {
      toc: bookDoc.toc!.slice(0, 2),
      sections: [],
      splitTOCHref: (href: string) => [href],
    } as unknown as BookDoc;
    const pickFiles = (...names: string[]) => {
      h.selectFiles.mockResolvedValue({
        files: names.map((name) => ({ file: new File(['a'], name) })),
      });
      h.parseAudiobookFile.mockImplementation(async (file: File, id: string) => ({
        id,
        name: file.name,
        duration: 60,
        chapters: [{ id: `${id}:0`, fileId: id, label: file.name, start: 0, end: 60 }],
      }));
    };
    const onClose = vi.fn();
    const open = (pick?: 'folder' | 'files', doc = book) =>
      render(
        <StrictMode>
          <AudiobookPairingDialog
            bookKey='book-hash-view'
            bookDoc={doc}
            pick={pick}
            onClose={onClose}
          />
        </StrictMode>,
      );

    beforeEach(() => {
      h.config.audiobook = undefined;
      h.saveConfig.mockResolvedValue(undefined);
      h.requestStoragePermission.mockReset().mockResolvedValue(true);
      h.appService = {
        appPlatform: 'tauri',
        createDir: vi.fn(),
        writeFile: vi.fn(),
        deleteFile: vi.fn(),
        selectDirectory: vi.fn().mockResolvedValue(''),
        loadLibraryBooks: async () => [],
      };
      onClose.mockReset();
      speak.mockReset();
      eventDispatcher.on('tts-speak', speak);
    });
    afterEach(() => eventDispatcher.off('tts-speak', speak));

    it('opens the folder picker by itself, once', async () => {
      open('folder');
      await waitFor(() => expect(h.appService!['selectDirectory']).toHaveBeenCalled());
      expect(h.appService!['selectDirectory']).toHaveBeenCalledOnce();
      expect(h.selectFiles).not.toHaveBeenCalled();
    });

    it('pairs what was picked and goes on reading with it, without another step', async () => {
      pickFiles('Chapter 1.mp3', 'Chapter 2.mp3');
      open('files');

      await waitFor(() => expect(speak).toHaveBeenCalled());
      expect(speak.mock.calls[0]![0].detail).toEqual({ bookKey: 'book-hash-view' });
      expect(onClose).toHaveBeenCalledOnce();
      const saved = h.saveConfig.mock.calls[0]![2].audiobook as PairedAudiobook;
      expect(saved.mappings).toEqual([
        { ebookChapterId: 'chapter-1.xhtml', audioChapterId: 'audio-0:0' },
        { ebookChapterId: 'chapter-2.xhtml', audioChapterId: 'audio-1:0' },
      ]);
    });

    it('gives each book of a collection its own files, in the order of the books', async () => {
      const collection = {
        ...book,
        toc: ['The Time Machine', 'The Invisible Man'].map((label, id) => ({
          ...{ id, label, href: `book-${id}.xhtml`, index: 0 },
          subitems: [{ id: id + 2, label: 'Chapter 1', href: `chapter-${id}.xhtml`, index: 0 }],
        })),
      } as unknown as BookDoc;
      pickFiles('The Invisible Man 01.mp3', 'The Time Machine 01.mp3');
      open('files', collection);

      await waitFor(() => expect(speak).toHaveBeenCalled());
      const saved = h.saveConfig.mock.calls[0]![2].audiobook as PairedAudiobook;
      expect(saved.files.map(({ id, name }) => [id, name])).toEqual([
        ['audio-1', 'The Time Machine 01.mp3'],
        ['audio-0', 'The Invisible Man 01.mp3'],
      ]);
      expect(saved.mappings).toEqual([
        { ebookChapterId: 'book-0.xhtml', audioChapterId: 'audio-1:0' },
        { ebookChapterId: 'chapter-0.xhtml', audioChapterId: 'audio-1:0' },
        { ebookChapterId: 'book-1.xhtml', audioChapterId: 'audio-0:0' },
        { ebookChapterId: 'chapter-1.xhtml', audioChapterId: 'audio-0:0' },
      ]);
    });

    it('shows the match when it could not be saved', async () => {
      pickFiles('Chapter 1.mp3', 'Chapter 2.mp3');
      h.saveConfig.mockRejectedValueOnce(new Error('No space left'));
      open('files');

      expect((await screen.findByRole('alert')).textContent).toBe('No space left');
      expect(speak).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText('Pair Audiobook'));
      await waitFor(() => expect(speak).toHaveBeenCalled());
    });

    it('asks about a doubtful match where the text is not timed to correct it', async () => {
      saveTranscriptionConfig({ mode: 'off' });
      pickFiles('a.mp3', 'b.mp3');
      open('files');

      await screen.findByText('Review Chapter Mapping');
      expect(h.saveConfig).not.toHaveBeenCalled();
    });

    it('asks before it replaces a recording', async () => {
      h.config.audiobook = h.association;
      pickFiles('Chapter 1.mp3', 'Chapter 2.mp3');
      open();
      fireEvent.click(screen.getByRole('button', { name: 'Replace Audio' }));
      fireEvent.click(screen.getByRole('button', { name: /Select Audio File/ }));

      await screen.findByText('Review Chapter Mapping');
      expect(h.saveConfig).not.toHaveBeenCalled();
    });

    it.each([
      true,
      false,
    ])('from the menu, reads on only if it was reading: %s', async (reading) => {
      h.ttsEnabled = reading;
      pickFiles('Chapter 1.mp3', 'Chapter 2.mp3');
      open();
      fireEvent.click(screen.getByRole('button', { name: /Select Audio File/ }));

      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(speak).toHaveBeenCalledTimes(reading ? 1 : 0);
    });
  });

  it('offers Add Audio only for a pairing kept on this device', () => {
    h.config.audiobook = {
      ...h.association,
      source: { kind: 'bookorbit', bookId: 1, tracks: [] },
    };

    render(<AudiobookPairingDialog bookKey='book-hash-view' bookDoc={bookDoc} onClose={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Edit Mapping' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add Audio' })).toBeNull();
  });

  it('realigns the chapters after a row when its switch is on', () => {
    const count = 6;
    h.config.audiobook = {
      ...h.association,
      chapters: h.association.chapters.slice(0, count),
      mappings: h.association.mappings.slice(0, count),
    };
    const smallDoc = { toc: bookDoc.toc!.slice(0, count) } as BookDoc;
    render(
      <AudiobookPairingDialog bookKey='book-hash-view' bookDoc={smallDoc} onClose={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit Mapping' }));
    const openRow = (chapter: number) =>
      fireEvent.click(screen.getByRole('button', { name: `Audio for Chapter ${chapter}` }));
    const rows = () =>
      Array.from({ length: count }, (_, index) =>
        screen
          .getByRole('button', { name: `Audio for Chapter ${index + 1}` })
          .textContent!.replace(/ · .*/, ''),
      );
    const realign = () =>
      screen.getByRole('checkbox', { name: /Realign Later Chapters/ }) as HTMLInputElement;

    // Off by default: a pick changes only its own row.
    openRow(2);
    expect(realign().checked).toBe(false);
    fireEvent.click(screen.getByRole('option', { name: 'Track 1 · 1:00' }));
    expect(rows()).toEqual(['Track 1', 'Track 1', 'Track 3', 'Track 4', 'Track 5', 'Track 6']);

    // Skip Chapter 1: its track moves to Chapter 2 and every later row follows.
    openRow(1);
    fireEvent.click(realign());
    fireEvent.click(screen.getByRole('option', { name: 'No audio' }));
    expect(rows()).toEqual(['No audio', 'Track 1', 'Track 2', 'Track 3', 'Track 4', 'Track 5']);

    // The switch stays on: shift back from Chapter 3, to the end of the tracks.
    openRow(3);
    expect(realign().checked).toBe(true);
    fireEvent.click(screen.getByRole('option', { name: 'Track 5 · 1:00' }));
    expect(rows()).toEqual(['No audio', 'Track 1', 'Track 5', 'Track 6', 'No audio', 'No audio']);
  });

  describe('adding audio', () => {
    const pairLocal = (name: string) => {
      h.config.audiobook = {
        version: 1,
        files: [{ id: 'audio-0', name, path: 'book-hash/audiobook/1-audio-0-a.mp3', duration: 60 }],
        chapters: [{ id: 'audio-0:0', fileId: 'audio-0', label: 'One', start: 0, end: 60 }],
        mappings: [{ ebookChapterId: 'chapter-1.xhtml', audioChapterId: 'audio-0:0' }],
        createdAt: 1,
      };
      h.appService = { isIOSApp: false, loadLibraryBooks: vi.fn().mockResolvedValue([]) };
      h.parseAudiobookFile.mockImplementation(async (file: File, id: string) => ({
        id,
        name: file.name,
        duration: 60,
        chapters: [{ id: `${id}:0`, fileId: id, label: 'Two', start: 0, end: 60 }],
      }));
    };

    it('stops a playing preview when Back discards the added files', async () => {
      pairLocal('ep1.mp3');
      h.selectFiles.mockResolvedValue({ files: [{ file: new File(['b'], 'ep2.mp3') }] });
      render(
        <AudiobookPairingDialog bookKey='book-hash-view' bookDoc={bookDoc} onClose={vi.fn()} />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Add Audio' }));
      await screen.findByText('Review Chapter Mapping');

      fireEvent.click(screen.getByRole('button', { name: 'Back' }));

      expect(screen.getByText('Paired Audiobook')).toBeTruthy();
      expect(h.previewStop).toHaveBeenCalled();
    });

    it('compares a picked file by its own name, backslashes and all', async () => {
      pairLocal('Disc 1\\ep1.mp3');
      h.selectFiles.mockResolvedValue({ files: [{ file: new File(['a'], 'Disc 1\\ep1.mp3') }] });
      render(
        <AudiobookPairingDialog bookKey='book-hash-view' bookDoc={bookDoc} onClose={vi.fn()} />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Add Audio' }));

      expect((await screen.findByRole('alert')).textContent).toBe(
        'These audio files are already in the audiobook.',
      );
      expect(h.parseAudiobookFile).not.toHaveBeenCalled();
    });
  });
});
