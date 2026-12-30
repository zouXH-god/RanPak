const { ServerTransferService } = require('./server-transfer');

function registerServerTransferIpc({ ipcMain, BrowserWindow, createRuntime, journalPath, getJournalPath, preloadPath, buildRendererUrl, getIcon }) {
    const windows = new Map();
    let service;
    const getService = () => {
        if (!service) {
            // The app's writable runtime directory is initialized after IPC registration.
            service = new ServerTransferService({ runtime: createRuntime(), journalPath: getJournalPath ? getJournalPath() : journalPath });
            service.on('changed', (sessionId, payload) => {
                for (const entry of windows.values()) {
                    if (entry.sessionId === sessionId && !entry.window.isDestroyed()) entry.window.webContents.send('ssh:server-transfer:changed', payload);
                }
            });
        }
        return service;
    };
    const owned = event => {
        const entry = windows.get(event.sender.id);
        if (!entry || entry.window.isDestroyed()) throw new Error('该操作只能在文件传输窗口中使用');
        return entry;
    };
    const safe = handler => async (event, input) => {
        try { return { ok: true, data: await handler(event, input) }; }
        catch (error) { return { ok: false, error: error.message }; }
    };
    ipcMain.handle('ssh:server-transfer:open', safe(async (_event, input = {}) => {
        const manager = getService();
        const payload = manager.createSession(String(input.profileId || ''));
        let window;
        try {
            window = new BrowserWindow({ width: 1240, height: 800, minWidth: 900, minHeight: 580,
                show: false, title: '服务器文件互传', backgroundColor: '#f8fafc', icon: getIcon?.(),
                webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false } });
            const entry = { window, sessionId: payload.id, closing: false };
            windows.set(window.webContents.id, entry);
            window.removeMenu?.();
            window.once('ready-to-show', () => window.show());
            window.on('close', event => {
                if (entry.closing) { event.preventDefault(); return; }
                event.preventDefault(); entry.closing = true;
                window.setTitle('正在清理临时密钥…');
                manager.closeSession(entry.sessionId).catch(error => console.error('[server-transfer] close:', error.message)).finally(() => {
                    windows.delete(window.webContents.id);
                    if (!window.isDestroyed()) window.destroy();
                });
            });
            window.on('closed', () => {
                for (const [senderId, candidate] of windows) if (candidate === entry) windows.delete(senderId);
                manager.closeSession(entry.sessionId).catch(error => console.error('[server-transfer] cleanup:', error.message));
            });
            await window.loadURL(buildRendererUrl('/server-transfer'));
            return { windowId: window.id };
        } catch (error) {
            await manager.closeSession(payload.id);
            if (window && !window.isDestroyed()) window.destroy();
            throw error;
        }
    }));
    const inWindow = handler => safe((event, input) => {
        const entry = owned(event);
        return handler(getService(), entry.sessionId, input);
    });
    ipcMain.handle('ssh:server-transfer:state', inWindow((manager, id) => manager.snapshot(id)));
    ipcMain.handle('ssh:server-transfer:browse', inWindow((manager, id, input) => manager.browse(id, input)));
    ipcMain.handle('ssh:server-transfer:start', inWindow((manager, id, input) => manager.start(id, input)));
    ipcMain.handle('ssh:server-transfer:cancel', inWindow((manager, id, taskId) => manager.cancel(id, taskId)));
    ipcMain.handle('ssh:server-transfer:cleanup', safe(event => { owned(event); return getService().retryCleanup(); }));
    return { dispose: () => service?.dispose() };
}

module.exports = { registerServerTransferIpc };
