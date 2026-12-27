'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

function trustedSender(event, appPath) {
  const sender = event.sender;
  const frame = event.senderFrame;
  if (!sender || sender.isDestroyed() || !frame || frame !== sender.mainFrame || frame.parent !== null) return false;
  try {
    const url = new URL(frame.url);
    if (url.username || url.password) return false;
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    }
    if (!((url.protocol === 'file:' && (!url.hostname || url.hostname === 'localhost')) ||
          (url.protocol === 'vscode-file:' && url.hostname === 'vscode-app'))) return false;
    let file = decodeURIComponent(url.pathname);
    if (process.platform === 'win32') file = file.replace(/^\/(?=[a-z]:\/)/i, '');
    const relative = path.relative(appPath, path.resolve(file));
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

function register() {
  const { app, ipcMain } = require('electron');
  const appPath = path.resolve(app.getAppPath());
  const dictionary = path.join(os.homedir(), '.antigravity-zh', 'zh-CN.json');
  let signature;
  let snapshot = { revision: 0, contents: '{}' };
  let pending;

  async function refreshDictionary() {
    try {
      const stat = await fs.stat(dictionary, { bigint: true });
      const nextSignature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      if (signature === nextSignature) return;
      const contents = await fs.readFile(dictionary, 'utf8');
      signature = nextSignature;
      if (contents !== snapshot.contents) snapshot = { revision: snapshot.revision + 1, contents };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      signature = undefined;
      if (snapshot.contents !== '{}') snapshot = { revision: snapshot.revision + 1, contents: '{}' };
    }
  }

  ipcMain.handle('agzh:dictionary', async (event, revision) => {
    if (!trustedSender(event, appPath)) return null;
    pending ??= refreshDictionary().finally(() => { pending = undefined; });
    await pending;
    return revision === snapshot.revision ? null : snapshot;
  });
}

module.exports = { register, trustedSender };
