const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mangaReader', {
  captureWebview: (webContentsId) =>
    ipcRenderer.invoke('mangareader:capture-webview', webContentsId),
});
