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
  unlockSetPin: invoke('unlock:setPin'),
  unlockTest: invoke('unlock:test'),
  mirrorSources: invoke('mirror:sources'),
  resetToken: invoke('token:reset'),
  testAction: invoke('action:test'),
  setLogin: invoke('login:set'),
  openExternal: invoke('open:external'),
  capturePrepare: invoke('capture:prepare'),
  runScene: invoke('scene:run'),
  scenesState: invoke('scenes:state'),
  browsers: invoke('browsers'),
  monitors: invoke('monitors'),
  audioDevices: invoke('audio:devices'),
  runningApps: invoke('windows:apps'),
  pickSound: invoke('pick:sound'),
  exportSetup: invoke('setup:export'),
  importSetup: invoke('setup:import'),
  camState: invoke('cam:state'),
  camInstall: invoke('cam:install'),
  camUninstall: invoke('cam:uninstall'),
  camCommand: invoke('cam:cmd'),
  camPreview: invoke('cam:preview'),
  micCommand: invoke('mic:cmd'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  on: (channel, cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on(channel, fn);
    return () => ipcRenderer.removeListener(channel, fn);
  },
});
