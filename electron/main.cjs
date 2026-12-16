const { app, BrowserWindow, dialog, ipcMain, session, webContents } = require('electron');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');

let mainWindow;

const CHROME_WINDOWS_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.8195.19 Safari/537.36';

function configureWebRequest(browserSession) {
  browserSession.webRequest.onBeforeSendHeaders(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      callback({ requestHeaders: { ...details.requestHeaders, 'User-Agent': CHROME_WINDOWS_USER_AGENT } });
    }
  );
  browserSession.webRequest.onHeadersReceived(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      const responseHeaders = { ...details.responseHeaders };
      for (const header of Object.keys(responseHeaders)) {
        if (['x-frame-options', 'content-security-policy', 'content-security-policy-report-only'].includes(header.toLowerCase())) delete responseHeaders[header];
      }
      callback({ responseHeaders });
    }
  );
}

function configureBrowserSession() {
  configureWebRequest(session.defaultSession);
  configureWebRequest(session.fromPartition('persist:mangareader'));
  ipcMain.handle('mangareader:capture-webview', async (_event, guestId) => {
    const guest = webContents.fromId(Number(guestId));
    if (!guest || guest.isDestroyed() || guest.getType() !== 'webview') throw new Error('Встроенная страница браузера недоступна для захвата.');
    return (await guest.capturePage()).toDataURL();
  });
}

function getAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close((error) => {
        if (error) reject(error);
        else if (port) resolve(port);
        else reject(new Error('Не удалось выбрать локальный порт.'));
      });
    });
  });
}

async function waitForServer(url) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The local server may need a moment to start.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Локальный сервер MangaReader не запустился за 30 секунд.');
}

async function copyBundledModels(dataDirectory) {
  await fs.mkdir(dataDirectory, { recursive: true });
  for (const folder of ['.silero-models']) {
    const source = path.join(process.resourcesPath, folder);
    const destination = path.join(dataDirectory, folder);
    await fs.cp(source, destination, {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
  }
}

async function createMainWindow() {
  const port = await getAvailablePort();
  const url = `http://127.0.0.1:${port}`;

  process.env.NODE_ENV = 'production';
  process.env.PORT = String(port);
  process.env.MANGAREADER_DATA_DIR = app.getPath('userData');

  await copyBundledModels(process.env.MANGAREADER_DATA_DIR);
  require(path.join(app.getAppPath(), 'server.cjs'));
  await waitForServer(url);

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  await mainWindow.loadURL(url);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  try {
    configureBrowserSession();
    await createMainWindow();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox('MangaReader Studio', message);
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createMainWindow();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
