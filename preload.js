const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);

contextBridge.exposeInMainWorld('pd', {
  getState: invoke('state'),
  setConfig: invoke('config:set'),
  listApps: invoke('apps:list'),
  appIcon: invoke('apps:icon'),
  fileIcon: invoke('file:icon'),
  pickFile: invoke('pick:file'),
  pickImage: invoke('pick:image'),
  pickWallpaper: invoke('pick:wallpaper'),
  importImage: invoke('image:import'),
  searchCity: invoke('weather:search'),
  qr: invoke('qr'),
  openOnPhone: invoke('adb:open'),
  adbReconnect: invoke('adb:reconnect'),
  mirrorSources: invoke('mirror:sources'),
  resetToken: invoke('token:reset'),
  testAction: invoke('action:test'),
  setLogin: invoke('login:set'),
  openExternal: invoke('open:external'),
  capturePrepare: invoke('capture:prepare'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  on: (channel, cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on(channel, fn);
    return () => ipcRenderer.removeListener(channel, fn);
  },
});
