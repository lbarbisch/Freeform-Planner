/** The only bridge between the renderer and the main process: a narrow, typed API (window.ffp).
 * No Node.js, no file system, no arbitrary IPC. */
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { CH } from './channels';
import type { FfpApi } from './ipc';

const invoke =
  <A extends unknown[], R>(channel: string) =>
  (...args: A): Promise<R> =>
    ipcRenderer.invoke(channel, ...args) as Promise<R>;

function listen<T extends unknown[]>(channel: string, cb: (...args: T) => void): () => void {
  const fn = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as T));
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

const api: FfpApi = {
  app: {
    info: invoke(CH.appInfo),
    initialDocument: invoke(CH.initialDocument),
  },
  settings: {
    get: invoke(CH.settingsGet),
    update: invoke(CH.settingsUpdate),
    onChanged: (cb) => listen(CH.settingsChanged, cb),
  },
  libraries: {
    list: invoke(CH.libList),
    onEvent: (cb) => listen(CH.libEvent, cb),
    write: invoke(CH.libWrite),
    remove: invoke(CH.libRemove),
    resolveConflict: invoke(CH.libResolveConflict),
    flush: invoke(CH.libFlush),
    reload: invoke(CH.libReload),
    addExisting: invoke(CH.libAddExisting),
    create: invoke(CH.libCreate),
    removeFromList: invoke(CH.libRemoveFromList),
    setGlobalList: invoke(CH.libSetGlobal),
    rename: invoke(CH.libRename),
    importModel: invoke(CH.libImportModel),
    copyModel: invoke(CH.libCopyModel),
    writeModel: invoke(CH.libWriteModel),
    readModel: invoke(CH.libReadModel),
    setProjectLibraries: invoke(CH.libSetProject),
    pickProjectLibrary: invoke(CH.libPickProject),
    reveal: invoke(CH.libReveal),
  },
  project: {
    open: invoke(CH.projOpen),
    openPath: invoke(CH.projOpenPath),
    save: invoke(CH.projSave),
    example: invoke(CH.projExample),
    stat: invoke(CH.projStat),
    exportObj: invoke(CH.projExportObj),
    writeRecovery: invoke(CH.recoveryWrite),
    clearRecovery: invoke(CH.recoveryClear),
  },
  window: {
    setDocument: (doc) => ipcRenderer.send(CH.winSetDocument, doc),
    open: invoke(CH.winOpen),
    routeOpen: invoke(CH.winRouteOpen),
    messageBox: invoke(CH.winMessageBox),
    onSaveBeforeClose: (cb) => listen(CH.winSaveBeforeClose, cb),
    closeAfterSave: (saved) => ipcRenderer.send(CH.winCloseAfterSave, saved),
    onOpenFile: (cb) => listen(CH.winOpenFile, cb),
    pathForFile: (file) => webUtils.getPathForFile(file),
  },
};

contextBridge.exposeInMainWorld('ffp', api);
