const { app, BrowserWindow, Menu, Tray, dialog } = require('electron');
const path = require('path');
const http = require('http');

// Check if launched with auto-start flag or minimized flag
const isHiddenLaunch = process.argv.includes('--hidden') || process.argv.includes('--minimized');

// Configure auto-launch at Windows system startup
function setupAutoLaunch() {
  if (app.isPackaged) {
    app.setLoginItemSettings({
      openAtLogin: true,
      openAsHidden: true,
      args: ['--hidden']
    });
  }
}

// Enforce single instance so second launch doesn't crash on port binding
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  // Another instance is already running; quit this one immediately
  app.quit();
} else {
  let mainWindow = null;
  let tray = null;
  let isQuitting = false;

  app.on('second-instance', () => {
    // Someone tried to run a second instance, focus and show our existing window
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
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

  function createTray() {
    try {
      const iconPath = path.join(__dirname, 'public', 'icon.png');
      tray = new Tray(iconPath);
      
      const contextMenu = Menu.buildFromTemplate([
        {
          label: 'Open DOT-CMC Attendance',
          click: () => {
            if (mainWindow) {
              mainWindow.show();
              mainWindow.focus();
            }
          }
        },
        { type: 'separator' },
        {
          label: 'Exit',
          click: () => {
            isQuitting = true;
            app.quit();
          }
        }
      ]);

      tray.setToolTip('DOT-CMC Attendance Kiosk & Background Service');
      tray.setContextMenu(contextMenu);

      tray.on('double-click', () => {
        if (mainWindow) {
          if (mainWindow.isVisible()) {
            mainWindow.focus();
          } else {
            mainWindow.show();
          }
        }
      });
    } catch (err) {
      console.warn('[Electron] Tray initialization notice:', err.message);
    }
  }

  function createWindow() {
    mainWindow = new BrowserWindow({
      width: 1280,
      height: 850,
      minWidth: 1024,
      minHeight: 700,
      show: !isHiddenLaunch, // Start hidden if launched on system startup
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

    // If launched as hidden at startup, minimize it immediately
    if (isHiddenLaunch) {
      mainWindow.minimize();
    }

    mainWindow.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        mainWindow.hide(); // Minimize/hide to system tray so background server & WhatsApp keep running
      }
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  }

  app.whenReady().then(() => {
    setupAutoLaunch();
    startBackendServer();
    createTray();

    waitForServer(() => {
      createWindow();
    });

    app.on('activate', () => {
      if (mainWindow) {
        mainWindow.show();
      } else if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('window-all-closed', () => {
    // Keep running in background / tray even if window is closed
  });
}
