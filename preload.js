'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  listArchived: () => ipcRenderer.invoke('sessions:listArchived'),
  unarchive: (filePath) => ipcRenderer.invoke('sessions:unarchive', filePath),
  restoreWorktree: (filePath) => ipcRenderer.invoke('sessions:restoreWorktree', filePath),
  openInEditor: (filePath) => ipcRenderer.invoke('sessions:openInEditor', filePath),
  showInExplorer: (filePath) => ipcRenderer.invoke('sessions:showInExplorer', filePath),
  openTranscript: (cwd, cliSessionId) =>
    ipcRenderer.invoke('sessions:openTranscript', cwd, cliSessionId),
  summarize: (cwd, cliSessionId) =>
    ipcRenderer.invoke('sessions:summarize', cwd, cliSessionId),
  detectEditors: () => ipcRenderer.invoke('editors:detect'),
  openWithEditor: (editorKey, filePath) =>
    ipcRenderer.invoke('editors:open', editorKey, filePath),
});
