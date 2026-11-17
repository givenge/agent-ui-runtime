const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('desktopHost', {
  snapshot: () => ipcRenderer.invoke('desktop:snapshot'),
  connect: instanceId => ipcRenderer.invoke('desktop:connect', instanceId),
  send: message => ipcRenderer.invoke('desktop:send', message),
  confirm: request => ipcRenderer.invoke('desktop:confirm', request),
  remove: request => ipcRenderer.invoke('desktop:remove', request),
  removeHuman: request => ipcRenderer.invoke('desktop:remove-human', request),
  onMessage: listener => {
    const receive = (_event, message) => listener(message);
    ipcRenderer.on('runtime:message', receive);
    return () => ipcRenderer.removeListener('runtime:message', receive);
  },
});
