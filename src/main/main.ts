import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import type { FileFilter, IpcMainInvokeEvent } from 'electron';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Library } from './library.ts';
import { AUDIO_TYPES, VIDEO_TYPES } from '../core/api.ts';
import type { NewSong } from '../core/api.ts';
import type { Song } from '../core/chart.ts';

// The frame cap is the game's own setting, so Chromium must not impose one.
app.commandLine.appendSwitch('disable-frame-rate-limit');
app.commandLine.appendSwitch('disable-gpu-vsync');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Windows groups taskbar buttons by this id; without its own, the game shows Electron's icon.
app.setAppUserModelId('Prok');

const FILTERS: Record<string, FileFilter[]> = {
  import: [{ name: 'Beatmaps, songs, music and videos', extensions: ['osz', 'prok', ...AUDIO_TYPES, ...VIDEO_TYPES] }],
  audio: [{ name: 'Music or video', extensions: [...AUDIO_TYPES, ...VIDEO_TYPES] }],
  video: [{ name: 'Video', extensions: VIDEO_TYPES }],
  image: [{ name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
};

app.whenReady().then(() => {
  const library = new Library(join(app.getPath('userData'), 'songs'));
  Menu.setApplicationMenu(null);
  const win = new BrowserWindow({
    width: 1280,
    height: 726,
    useContentSize: true,
    backgroundColor: '#000000',
    title: 'Prok',
    icon: join(__dirname, 'assets', 'icon.ico'),
    webPreferences: { preload: join(__dirname, 'preload.cjs'), backgroundThrottling: false },
  });
  // The window only ever shows the game.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  const handle = <A extends unknown[]>(channel: string, fn: (...args: A) => unknown): void => {
    ipcMain.handle(channel, (_event: IpcMainInvokeEvent, ...args) => fn(...(args as A)));
  };
  handle('list', () => library.list());
  handle('pickFile', async (kind: string) => {
    const result = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: FILTERS[kind] });
    return result.canceled ? null : result.filePaths[0];
  });
  handle('importOsz', (path: string) => library.importOsz(path));
  handle('importMedia', (path: string) => library.importMedia(path));
  handle('importPackage', (path: string) => library.importPackage(path));
  handle('createSong', (info: NewSong) => library.create(info));
  handle('retranslate', (id: string, seed?: string) => library.retranslate(id, seed));
  handle('saveSong', (song: Song) => library.save(song));
  handle('exportSong', async (id: string) => {
    const result = await dialog.showSaveDialog(win, {
      defaultPath: `${id}.prok`,
      filters: [{ name: 'Prok song', extensions: ['prok'] }],
    });
    if (result.canceled || !result.filePath) return false;
    await library.exportPackage(id, result.filePath);
    return true;
  });
  handle('deleteSong', (id: string) => shell.trashItem(library.dir(id)));
  handle('readAudio', async (id: string) => {
    const song = await library.load(id);
    return readFile(join(library.dir(id), song.audio));
  });
  handle('openSongsFolder', async () => void (await shell.openPath(library.root)));
  handle('toggleFullscreen', () => win.setFullScreen(!win.isFullScreen()));
  handle('quit', () => app.quit());

  void win.loadFile(join(__dirname, 'index.html'));
});

app.on('window-all-closed', () => app.quit());
