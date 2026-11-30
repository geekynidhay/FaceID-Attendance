const { app, BrowserWindow, Menu, dialog } = require('electron');
const path = require('path');
const http = require('http');

// Enforce single instance so second launch doesn't crash on port binding
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  // Another instance is already running; quit this one immediately
  app.quit();
} else {
  let mainWindow = null;

  app.on('second-instance', () => {
    // Someone tried to run a second instance, focus our existing window
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  process.on('uncaughtException', (err) => {
    console.error('[Electron Uncaught Exception]:', err);
  });

  // Start Express Backend inside the Electron process
  function startBackendServer() {
    try {
      require('./server.js');
      console.log('[Electron] In-process attendance server started successfully.');
    } catch (err) {
      console.error('[Electron] Failed to start backend server:', err);
      dialog.showErrorBox('Backend Server Error', 'Failed to start local attendance server:\n' + err.message);
    }
  }

  function waitForServer(callback, retries = 30) {
    const req = http.get('http://127.0.0.1:4000/api/whatsapp/status', (res) => {
      callback();
    });
    req.on('error', (err) => {
      if (retries > 0) {
        setTimeout(() => waitForServer(callback, retries - 1), 500);
      } else {
        console.warn('[Electron] Timeout waiting for server, opening window anyway.');
        callback();
      }
    });
    req.setTimeout(1000, () => {
      req.destroy();
    });
  }

  function createWindow() {
    mainWindow = new BrowserWindow({
      width: 1280,
      height: 850,
      minWidth: 1024,
      minHeight: 700,
      title: 'DOT-CMC Attendance Kiosk',
      icon: path.join(__dirname, 'public', 'icon.png'),
      backgroundColor: '#030712',
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true
      }
    });

    Menu.setApplicationMenu(null);

    mainWindow.loadURL('http://127.0.0.1:4000').catch((err) => {
      console.error('[Electron] Failed to load URL:', err);
      setTimeout(() => {
        if (mainWindow) mainWindow.loadURL('http://127.0.0.1:4000');
      }, 2000);
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  }

  app.whenReady().then(() => {
    startBackendServer();
    waitForServer(() => {
      createWindow();
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
