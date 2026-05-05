'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  listArchived: () => ipcRenderer.invoke('sessions:listArchived'),
  unarchive: (filePath) => ipcRenderer.invoke('sessions:unarchive', filePath),
});
