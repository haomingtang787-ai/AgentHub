const { BrowserWindow, clipboard, desktopCapturer, ipcMain, screen } = require('electron');
const path = require('node:path');

let activeSnipPromise = null;

async function captureScreenRegion(mainWindow, { hideMainWindow = false } = {}) {
  if (activeSnipPromise) {
    return { ok: false, canceled: true, error: '已有截屏会话正在进行中' };
  }

  let runResolve;
  activeSnipPromise = new Promise((r) => { runResolve = r; });

  const wasVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  const wasMaximized = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized());
  let didHide = false;

  const restoreMain = () => {
    if (didHide && mainWindow && !mainWindow.isDestroyed()) {
      didHide = false;
      if (wasVisible) mainWindow.show();
      if (wasMaximized && !mainWindow.isMaximized()) mainWindow.maximize();
      mainWindow.focus();
    }
  };

  try {
    const targetDisplay = mainWindow && !mainWindow.isDestroyed()
      ? screen.getDisplayMatching(mainWindow.getBounds())
      : screen.getPrimaryDisplay();

    if (hideMainWindow && mainWindow && !mainWindow.isDestroyed() && wasVisible) {
      mainWindow.hide();
      didHide = true;
      await new Promise((r) => setTimeout(r, 280));
    }

    const sf = targetDisplay.scaleFactor || 1;
    const physW = Math.max(320, Math.round(targetDisplay.bounds.width * sf));
    const physH = Math.max(240, Math.round(targetDisplay.bounds.height * sf));

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: physW, height: physH },
    });
    if (!sources || sources.length === 0) {
      restoreMain();
      const out = { ok: false, canceled: false, error: '未能获取屏幕画面，请检查 Windows 屏幕捕获权限' };
      runResolve(out);
      return out;
    }

    const source = sources.find((s) => String(s.display_id) === String(targetDisplay.id)) || sources[0];
    const fullImg = source.thumbnail;
    const imgSize = fullImg.getSize();
    const dataUrl = fullImg.toDataURL();

    const snipWin = new BrowserWindow({
      x: targetDisplay.bounds.x,
      y: targetDisplay.bounds.y,
      width: targetDisplay.bounds.width,
      height: targetDisplay.bounds.height,
      frame: false,
      transparent: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      fullscreenable: false,
      hasShadow: false,
      backgroundColor: '#000000',
      show: false,
      webPreferences: {
        preload: path.win32.join(__dirname, 'snip-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    snipWin.setAlwaysOnTop(true, 'screen-saver');

    const result = await new Promise((resolve) => {
      let settled = false;
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        ipcMain.removeListener('snip:complete', onComplete);
        ipcMain.removeListener('snip:cancel', onCancel);
        if (!snipWin.isDestroyed()) {
          try { snipWin.close(); } catch { /* ignore */ }
        }
        restoreMain();
        resolve(payload);
      };

      const onComplete = (event, relRect) => {
        if (event.sender !== snipWin.webContents) return;
        try {
          const rx = Math.max(0, Math.min(imgSize.width - 2, Math.round((Number(relRect?.x) || 0) * imgSize.width)));
          const ry = Math.max(0, Math.min(imgSize.height - 2, Math.round((Number(relRect?.y) || 0) * imgSize.height)));
          const rw = Math.max(4, Math.min(imgSize.width - rx, Math.round((Number(relRect?.w) || 1) * imgSize.width)));
          const rh = Math.max(4, Math.min(imgSize.height - ry, Math.round((Number(relRect?.h) || 1) * imgSize.height)));
          const cropped = fullImg.crop({ x: rx, y: ry, width: rw, height: rh });
          const cSize = cropped.getSize();
          finish({
            ok: true,
            canceled: false,
            png_base64: cropped.toDataURL(),
            width: cSize.width,
            height: cSize.height,
          });
        } catch (err) {
          finish({ ok: false, canceled: false, error: err?.message || '裁剪截屏失败' });
        }
      };

      const onCancel = (event) => {
        if (event.sender !== snipWin.webContents) return;
        finish({ ok: true, canceled: true });
      };

      ipcMain.on('snip:complete', onComplete);
      ipcMain.on('snip:cancel', onCancel);
      snipWin.on('closed', () => finish({ ok: true, canceled: true }));

      snipWin.webContents.once('did-finish-load', () => {
        snipWin.webContents.send('snip:init', { dataUrl, scaleFactor: sf });
        snipWin.show();
        snipWin.focus();
      });

      snipWin.loadFile(path.win32.join(__dirname, 'snip-overlay.html'))
        .catch((err) => finish({ ok: false, canceled: false, error: err?.message || '加载截屏遮罩失败' }));
    });

    runResolve(result);
    return result;
  } catch (err) {
    restoreMain();
    const out = { ok: false, canceled: false, error: err?.message || '截屏失败' };
    runResolve(out);
    return out;
  } finally {
    activeSnipPromise = null;
  }
}

function readClipboardImage() {
  try {
    const img = clipboard.readImage();
    if (!img || img.isEmpty()) {
      return { ok: false, empty: true, error: '剪贴板中当前没有图片（可先用 Win+Shift+S 或上方区域截屏）' };
    }
    const size = img.getSize();
    return {
      ok: true,
      empty: false,
      png_base64: img.toDataURL(),
      width: size.width,
      height: size.height,
    };
  } catch (err) {
    return { ok: false, empty: false, error: err?.message || '读取剪贴板图片失败' };
  }
}

module.exports = {
  captureScreenRegion,
  readClipboardImage,
};
