import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { Api } from '../core/api.ts';

const call =
  (channel: string) =>
  (...args: unknown[]): Promise<never> =>
    ipcRenderer.invoke(channel, ...args) as Promise<never>;

const api: Api = {
  list: call('list'),
  pickFile: call('pickFile'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  importOsz: call('importOsz'),
  importMedia: call('importMedia'),
  importPackage: call('importPackage'),
  createSong: call('createSong'),
  retranslate: call('retranslate'),
  saveSong: call('saveSong'),
  exportSong: call('exportSong'),
  deleteSong: call('deleteSong'),
  readAudio: call('readAudio'),
  openSongsFolder: call('openSongsFolder'),
  toggleFullscreen: call('toggleFullscreen'),
  quit: call('quit'),
};

contextBridge.exposeInMainWorld('prok', api);
