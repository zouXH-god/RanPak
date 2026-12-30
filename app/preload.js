/**
 * Electron 预加载脚本
 * 通过 contextBridge 安全地向渲染进程暴露有限的 API
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
    platform: process.platform,
    codexRemote: {
        state: () => ipcRenderer.invoke('codex-remote:state'),
        enable: (enabled) => ipcRenderer.invoke('codex-remote:enable', enabled),
        configure: (options) => ipcRenderer.invoke('codex-remote:configure', options),
        pair: () => ipcRenderer.invoke('codex-remote:pair'),
        revoke: (deviceId) => ipcRenderer.invoke('codex-remote:revoke', deviceId),
        confirmThread: (threadId) => ipcRenderer.invoke('codex-remote:confirm-thread', threadId),
        request: (method, params = {}) => ipcRenderer.invoke('codex-remote:request', method, params),
        onState: (callback) => {
            const listener = (_event, state) => callback(state);
            ipcRenderer.on('codex-remote:state', listener);
            return () => ipcRenderer.removeListener('codex-remote:state', listener);
        },
    },
    getPathForFile: (file) => webUtils.getPathForFile(file),
    mcp: {
        workflowProposals: (id) => ipcRenderer.invoke('mcp:workflow-proposals', id),
        workflowApply: (args) => ipcRenderer.invoke('mcp:workflow-apply', args),
        tools: (id) => ipcRenderer.invoke('mcp:tools', id),
        options: () => ipcRenderer.invoke('mcp:options'),
        create: (args) => ipcRenderer.invoke('mcp:create', args),
        list: () => ipcRenderer.invoke('mcp:list'),
        info: (id) => ipcRenderer.invoke('mcp:info', id),
        revoke: (id) => ipcRenderer.invoke('mcp:revoke', id),
        setExpiry: (args) => ipcRenderer.invoke('mcp:expiry', args),
        restore: () => ipcRenderer.invoke('mcp:restore'),
    },
    dnsMcp: {
        setExpiry: (args) => ipcRenderer.invoke('dns:mcp-expiry', args),
        restore: () => ipcRenderer.invoke('dns:mcp-restore'),
        create: (args) => ipcRenderer.invoke('dns:mcp-create', args),
        list: () => ipcRenderer.invoke('dns:mcp-list'),
        info: (id) => ipcRenderer.invoke('dns:mcp-info', id),
        revoke: (id) => ipcRenderer.invoke('dns:mcp-revoke', id),
    },
    getFileTypeIcon: (filename) => ipcRenderer.invoke('app:file-type-icon', filename),
    getFileTypeAssociation: (filename) => ipcRenderer.invoke('app:file-type-association', filename),
    apiBaseUrl: process.env.RAN_PAK_API_BASE_URL || 'http://127.0.0.1:8000/api',
    selectImageFiles: () => ipcRenderer.invoke('dialog:select-image-files'),
    captureCurrentScreenForQr: () => ipcRenderer.invoke('qr-code:capture-current-screen'),
    selectVideoFiles: () => ipcRenderer.invoke('dialog:select-video-files'),
    selectSshPrivateKey: () => ipcRenderer.invoke('dialog:select-ssh-private-key'),
    selectSftpUploadFile: () => ipcRenderer.invoke('dialog:select-sftp-upload-file'),
    selectAlarmSound: () => ipcRenderer.invoke('dialog:select-alarm-sound'),
    selectDirectory: () => ipcRenderer.invoke('dialog:select-directory'),
    selectOutputDirectory: () => ipcRenderer.invoke('dialog:select-directory'),
    selectFfmpegBinary: () => ipcRenderer.invoke('dialog:select-ffmpeg-binary'),
    selectFfprobeBinary: () => ipcRenderer.invoke('dialog:select-ffprobe-binary'),
    selectCookieFile: () => ipcRenderer.invoke('dialog:select-cookie-file'),
    selectLive2dDirectory: () => ipcRenderer.invoke('dialog:select-directory'),
    selectLive2dCatalogFile: () => ipcRenderer.invoke('dialog:select-live2d-catalog-file'),
    selectMemeBinary: () => ipcRenderer.invoke('dialog:select-meme-binary'),
    copyImageToClipboard: (data) => ipcRenderer.invoke('clipboard:copy-image', data),
    showItemInFolder: (filePath) => ipcRenderer.invoke('shell:show-item-in-folder', filePath),
    openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
    openPath: (filePath) => ipcRenderer.invoke('shell:open-path', filePath),
    trashItem: (filePath) => ipcRenderer.invoke('shell:trash-item', filePath),
    selectAnyFile: () => ipcRenderer.invoke('dialog:select-any-file'),
    alarmSoundDataUrl: (filePath) => ipcRenderer.invoke('alarm-sound:data-url', filePath),
    openReminderWindow: (payload) => ipcRenderer.invoke('reminder-window:open', payload),
    getReminderWindowPayload: () => ipcRenderer.invoke('reminder-window:get-payload'),
    sendReminderWindowAction: (action) => ipcRenderer.invoke('reminder-window:action', action),
    getTimeToolsConfig: () => ipcRenderer.invoke('time-tools:get-config'),
    updateTimeToolsConfig: (options) => ipcRenderer.invoke('time-tools:update-config', options),
    openTimerDisplayWindow: (payload) => ipcRenderer.invoke('timer-display:open', payload),
    updateTimerDisplayWindow: (payload) => ipcRenderer.invoke('timer-display:update', payload),
    closeTimerDisplayWindow: () => ipcRenderer.invoke('timer-display:close'),
    getTimerDisplayConfig: () => ipcRenderer.invoke('timer-display:get-config'),
    sendTimerDisplayEvent: (payload) => ipcRenderer.invoke('timer-display:event', payload),
    onTimerDisplayOptions: (callback) => {
        const listener = (_event, options) => callback(options)
        ipcRenderer.on('timer-display:options', listener)
        return () => ipcRenderer.removeListener('timer-display:options', listener)
    },
    onTimerDisplayEvent: (callback) => {
        const listener = (_event, payload) => callback(payload)
        ipcRenderer.on('timer-display:event', listener)
        return () => ipcRenderer.removeListener('timer-display:event', listener)
    },
    onReminderWindowPayload: (callback) => {
        const listener = (_event, payload) => callback(payload)
        ipcRenderer.on('reminder-window:payload', listener)
        return () => ipcRenderer.removeListener('reminder-window:payload', listener)
    },
    onReminderWindowAction: (callback) => {
        const listener = (_event, payload) => callback(payload)
        ipcRenderer.on('reminder-window:action', listener)
        return () => ipcRenderer.removeListener('reminder-window:action', listener)
    },
    openClockWindow: (options) => ipcRenderer.invoke('clock-window:open', options),
    updateClockWindow: (options) => ipcRenderer.invoke('clock-window:update', options),
    closeClockWindow: () => ipcRenderer.invoke('clock-window:close'),
    closeCurrentWindow: () => ipcRenderer.invoke('window:close-current'),
    getClockWindowConfig: () => ipcRenderer.invoke('clock-window:get-config'),
    setClockWindowLocked: (locked) => ipcRenderer.invoke('clock-window:set-locked', locked),
    onClockWindowOptions: (callback) => {
        const listener = (_event, options) => callback(options)
        ipcRenderer.on('clock-window:options', listener)
        return () => ipcRenderer.removeListener('clock-window:options', listener)
    },
    openLive2dWindow: (options) => ipcRenderer.invoke('live2d-window:open', options),
    updateLive2dWindow: (options) => ipcRenderer.invoke('live2d-window:update', options),
    closeLive2dWindow: () => ipcRenderer.invoke('live2d-window:close'),
    getLive2dWindowConfig: () => ipcRenderer.invoke('live2d-window:get-config'),
    setLive2dWindowLocked: (locked) => ipcRenderer.invoke('live2d-window:set-locked', locked),
    onLive2dWindowOptions: (callback) => {
        const listener = (_event, options) => callback(options)
        ipcRenderer.on('live2d-window:options', listener)
        return () => ipcRenderer.removeListener('live2d-window:options', listener)
    },
    openChildWindow: (options) => ipcRenderer.invoke('child-window:open', options),
    updateChildWindow: (options) => ipcRenderer.invoke('child-window:update', options),
    closeChildWindow: () => ipcRenderer.invoke('child-window:close'),
    getChildWindowConfig: () => ipcRenderer.invoke('child-window:get-config'),
    setChildWindowLocked: (locked) => ipcRenderer.invoke('child-window:set-locked', locked),
    onChildWindowOptions: (callback) => {
        const listener = (_event, options) => callback(options)
        ipcRenderer.on('child-window:options', listener)
        return () => ipcRenderer.removeListener('child-window:options', listener)
    },
    weather: {
        forecast: (params) => ipcRenderer.invoke('weather:forecast', params),
        geocode: (params) => ipcRenderer.invoke('weather:geocode', params),
    },
    devTools: {
        httpRequest: (payload) => ipcRenderer.invoke('dev-tools:http-request', payload),
        querySslCertificate: (payload) => ipcRenderer.invoke('dev-tools:ssl-certificate', payload),
        selectSslCertificateFile: () => ipcRenderer.invoke('dev-tools:ssl-certificate-select-file'),
        parseSslCertificate: (payload) => ipcRenderer.invoke('dev-tools:ssl-certificate-parse', payload),
        loadDevToolStore: () => ipcRenderer.invoke('dev-tools:load-store'),
        saveDevToolStore: (payload) => ipcRenderer.invoke('dev-tools:save-store', payload),
    },
    ssh: {
        mcpList: () => ipcRenderer.invoke('ssh:mcp-list'),
        mcpCreate: (args) => ipcRenderer.invoke('ssh:mcp-create', args),
        mcpInfo: (id) => ipcRenderer.invoke('ssh:mcp-info', id),
        mcpRevoke: (id) => ipcRenderer.invoke('ssh:mcp-revoke', id),
        mcpSetExpiry: (args) => ipcRenderer.invoke('ssh:mcp-expiry', args),
        mcpRestore: () => ipcRenderer.invoke('ssh:mcp-restore'),
        shareConnection: (id) => ipcRenderer.invoke('ssh:share-connection', id),
        stopSharing: (id) => ipcRenderer.invoke('ssh:stop-sharing', id),
        listProfiles: () => ipcRenderer.invoke('ssh:list-profiles'),
        listFolders: () => ipcRenderer.invoke('ssh:list-folders'),
        saveFolder: (payload) => ipcRenderer.invoke('ssh:save-folder', payload),
        deleteFolder: (id) => ipcRenderer.invoke('ssh:delete-folder', id),
        moveNode: (payload) => ipcRenderer.invoke('ssh:move-node', payload),
        saveProfile: (payload) => ipcRenderer.invoke('ssh:save-profile', payload),
        importProfilesFromRemote: (payload) => ipcRenderer.invoke('ssh:import-profiles-remote', payload),
        importProfilesFromText: (payload) => ipcRenderer.invoke('ssh:import-profiles-text', payload),
        importProfilesFromFile: (folderId) => ipcRenderer.invoke('ssh:import-profiles-file', folderId || ''),
        listRemoteImportSources: () => ipcRenderer.invoke('ssh:remote-import-sources'),
        saveRemoteImportSource: (payload) => ipcRenderer.invoke('ssh:remote-import-source-save', payload),
        deleteRemoteImportSource: (id) => ipcRenderer.invoke('ssh:remote-import-source-delete', id),
        syncRemoteImportSource: (id) => ipcRenderer.invoke('ssh:remote-import-source-sync', id),
        deleteProfile: (id) => ipcRenderer.invoke('ssh:delete-profile', id),
        listPrivateKeys: () => ipcRenderer.invoke('ssh:list-private-keys'),
        savePrivateKey: (payload) => ipcRenderer.invoke('ssh:save-private-key', payload),
        deletePrivateKey: (id) => ipcRenderer.invoke('ssh:delete-private-key', id),
        readPrivateKeyFile: () => ipcRenderer.invoke('ssh:read-private-key-file'),
        listPresetCommands: () => ipcRenderer.invoke('ssh:list-preset-commands'),
        savePresetCommand: (payload) => ipcRenderer.invoke('ssh:save-preset-command', payload),
        deletePresetCommand: (id) => ipcRenderer.invoke('ssh:delete-preset-command', id),
        importPresetCommandsFromFile: () => ipcRenderer.invoke('ssh:import-preset-commands-file'),
        exportPresetCommandsToFile: () => ipcRenderer.invoke('ssh:export-preset-commands-file'),
        serverStats: (profileId) => ipcRenderer.invoke('ssh:server-stats', profileId),
        killProcess: (profileId, pid) => ipcRenderer.invoke('ssh:kill-process', profileId, pid),
        exec: (profileId, command) => ipcRenderer.invoke('ssh:exec', profileId, command),
        copyPassword: (profileId) => ipcRenderer.invoke('ssh:copy-password', profileId),
        resolveProfileHost: (profileId) => ipcRenderer.invoke('ssh:resolve-profile-host', profileId),
        downloadDir: (payload) => ipcRenderer.invoke('ssh:download-dir', payload),
        readRemoteFile: (payload) => ipcRenderer.invoke('ssh:read-remote-file', payload),
        inspectRemoteFile: (payload) => ipcRenderer.invoke('ssh:inspect-remote-file', payload),
        openFileEditor: (payload) => ipcRenderer.invoke('ssh:sftp-editor-open', payload),
        openServerTransfer: (payload) => ipcRenderer.invoke('ssh:server-transfer:open', payload),
        serverTransfer: {
            state: () => ipcRenderer.invoke('ssh:server-transfer:state'),
            browse: (payload) => ipcRenderer.invoke('ssh:server-transfer:browse', payload),
            start: (payload) => ipcRenderer.invoke('ssh:server-transfer:start', payload),
            cancel: (id) => ipcRenderer.invoke('ssh:server-transfer:cancel', id),
            cleanup: () => ipcRenderer.invoke('ssh:server-transfer:cleanup'),
            onChanged: (callback) => {
                const listener = (_event, payload) => callback(payload);
                ipcRenderer.on('ssh:server-transfer:changed', listener);
                return () => ipcRenderer.removeListener('ssh:server-transfer:changed', listener);
            },
        },
        getFileEditorPayload: () => ipcRenderer.invoke('ssh:sftp-editor-payload'),
        activateFileEditorTab: (key) => ipcRenderer.invoke('ssh:sftp-editor-activate', key),
        closeFileEditorTab: (key) => ipcRenderer.invoke('ssh:sftp-editor-close-tab', key),
        beginFileEditorDrag: (payload) => ipcRenderer.invoke('ssh:sftp-editor-drag-begin', payload),
        acceptFileEditorDrag: (token) => ipcRenderer.invoke('ssh:sftp-editor-drag-accept', token),
        endFileEditorDrag: (token) => ipcRenderer.invoke('ssh:sftp-editor-drag-end', token),
        onFileEditorWorkspace: (callback) => {
            const listener = (_event, payload) => callback(payload)
            ipcRenderer.on('ssh:sftp-editor-workspace', listener)
            return () => ipcRenderer.removeListener('ssh:sftp-editor-workspace', listener)
        },
        addToCollectionTerminal: (payload) => ipcRenderer.invoke('ssh:collection-add', payload),
        listCollectionTerminals: () => ipcRenderer.invoke('ssh:collection-list'),
        removeCollectionTerminal: (key) => ipcRenderer.invoke('ssh:collection-remove', key),
        onCollectionTerminals: (callback) => {
            const listener = (_event, payload) => callback(payload)
            ipcRenderer.on('ssh:collection-terminals', listener)
            return () => ipcRenderer.removeListener('ssh:collection-terminals', listener)
        },
        writeRemoteFile: (payload) => ipcRenderer.invoke('ssh:write-remote-file', payload),
        connect: (id) => ipcRenderer.invoke('ssh:connect', id),
        disconnect: (id) => ipcRenderer.invoke('ssh:disconnect', id),
        listDir: (payload) => ipcRenderer.invoke('ssh:list-dir', payload),
        upload: (payload) => ipcRenderer.invoke('ssh:upload', payload),
        download: (payload) => ipcRenderer.invoke('ssh:download', payload),
        pauseTransfer: (transferId) => ipcRenderer.invoke('ssh:transfer-pause', transferId),
        resumeTransfer: (transferId) => ipcRenderer.invoke('ssh:transfer-resume', transferId),
        cancelTransfer: (transferId) => ipcRenderer.invoke('ssh:transfer-cancel', transferId),
        prepareMedia: (payload) => ipcRenderer.invoke('ssh:media-prepare', payload),
        startHls: (payload) => ipcRenderer.invoke('ssh:media-hls-start', payload),
        hlsStatus: (payload) => ipcRenderer.invoke('ssh:media-hls-status', payload),
        remoteMediaStatus: (payload) => ipcRenderer.invoke('ssh:remote-media-status', payload),
        installRemoteFfmpeg: (payload) => ipcRenderer.invoke('ssh:remote-ffmpeg-install', payload),
        saveRemoteMediaPreferences: (payload) => ipcRenderer.invoke('ssh:remote-media-preferences-save', payload),
        clearRemoteMediaCache: (payload) => ipcRenderer.invoke('ssh:remote-media-cache-clear', payload),
        mediaThumbnail: (payload) => ipcRenderer.invoke('ssh:media-thumbnail', payload),
        cancelThumbnail: (requestId) => ipcRenderer.invoke('ssh:thumbnail-cancel', requestId),
        imageResource: (payload) => ipcRenderer.invoke('ssh:image-resource', payload),
        prepareImagePreview: (payload) => ipcRenderer.invoke('ssh:image-preview-prepare', payload),
        focusImagePreview: (payload) => ipcRenderer.invoke('ssh:image-preview-focus', payload),
        closeImagePreview: (token) => ipcRenderer.invoke('ssh:image-preview-close', token),
        setRemoteWallpaper: (payload) => ipcRenderer.invoke('ssh:set-wallpaper', payload),
        closeMedia: (token) => ipcRenderer.invoke('ssh:media-close', token),
        downloadToTemp: (payload) => ipcRenderer.invoke('ssh:download-temp', payload),
        startDrag: (filePath) => ipcRenderer.invoke('ssh:start-drag', filePath),
        mkdir: (payload) => ipcRenderer.invoke('ssh:mkdir', payload),
        rename: (payload) => ipcRenderer.invoke('ssh:rename', payload),
        delete: (payload) => ipcRenderer.invoke('ssh:delete', payload),
        startTunnel: (payload) => ipcRenderer.invoke('ssh:tunnel-start', payload),
        stopTunnel: (id) => ipcRenderer.invoke('ssh:tunnel-stop', id),
        listSessions: () => ipcRenderer.invoke('ssh:list-sessions'),
        getHistory: () => ipcRenderer.invoke('ssh:get-history'),
        saveHistory: (data) => ipcRenderer.invoke('ssh:save-history', data),
        startShell: (payload) => ipcRenderer.invoke('ssh:shell-start', payload),
        writeShell: (payload) => ipcRenderer.invoke('ssh:shell-write', payload),
        resizeShell: (payload) => ipcRenderer.invoke('ssh:shell-resize', payload),
        stopShell: (payload) => ipcRenderer.invoke('ssh:shell-stop', payload),
        onShellData: (callback) => {
            const listener = (_event, payload) => callback(payload)
            ipcRenderer.on('ssh:shell-data', listener)
            return () => ipcRenderer.removeListener('ssh:shell-data', listener)
        },
        onTransferProgress: (callback) => {
            const listener = (_event, payload) => callback(payload)
            ipcRenderer.on('ssh:transfer-progress', listener)
            return () => ipcRenderer.removeListener('ssh:transfer-progress', listener)
        },
    },
    serverGroups: {
        batchAddServers: payload => ipcRenderer.invoke('server-groups:batchAddServers', payload),
        retryTask: payload => ipcRenderer.invoke('server-groups:retryTask', payload),
        listPluginPackages: payload => ipcRenderer.invoke('server-groups:listPluginPackages', payload),
        listPluginVersions: payload => ipcRenderer.invoke('server-groups:listPluginVersions', payload),
        refreshPluginPackages: payload => ipcRenderer.invoke('server-groups:refreshPluginPackages', payload),
        downloadPluginPackage: payload => ipcRenderer.invoke('server-groups:downloadPluginPackage', payload),
        downloadMatchedPluginPackages: payload => ipcRenderer.invoke('server-groups:downloadMatchedPluginPackages', payload),
        importPluginPackage: payload => ipcRenderer.invoke('server-groups:importPluginPackage', payload),
        ...Object.fromEntries(['listPlugins', 'loadPlugin', 'listBundledPlugins', 'setPluginEnabled', 'installPluginFile', 'installPluginUrl', 'uninstallPlugin', 'pluginInspect', 'pluginSubmitTask', 'pluginSubmitScript', 'getPluginSettings', 'savePluginSettings', 'getPluginCache', 'getPluginCachedFile', 'clearPluginCache'].map(method => [method, payload => ipcRenderer.invoke(`server-groups:${method}`, payload)])),
        ...Object.fromEntries(['listGroups', 'saveGroup', 'deleteGroup', 'profiles', 'listScripts', 'saveScript', 'deleteScript', 'inspect', 'submitTask', 'editTask', 'confirmTask', 'rejectTask', 'listTasks', 'getTask', 'taskLogs', 'cancelTask', 'listBridges', 'closeBridge', 'startCodex'].map(method => [method, payload => ipcRenderer.invoke(`server-groups:${method}`, payload)])),
        onChanged: callback => {
            const listener = (_event, payload) => callback(payload);
            ipcRenderer.on('server-groups:changed', listener);
            return () => ipcRenderer.removeListener('server-groups:changed', listener);
        },
    },
    localCodex: {
        status: () => ipcRenderer.invoke('ssh-plugins:codex-status'),
        install: () => ipcRenderer.invoke('ssh-plugins:codex-install'),
        connectionStatus: (profileId) => ipcRenderer.invoke('ssh-plugins:codex-connection-status', profileId),
        start: (payload) => ipcRenderer.invoke('ssh-plugins:codex-start', payload),
    },
    sshPlugins: {
        list: () => ipcRenderer.invoke('ssh-plugins:list'),
        load: (pluginId) => ipcRenderer.invoke('ssh-plugins:load', pluginId),
        setEnabled: (pluginId, enabled) => ipcRenderer.invoke('ssh-plugins:set-enabled', pluginId, enabled),
        setOrder: (orderedIds) => ipcRenderer.invoke('ssh-plugins:set-order', orderedIds),
        installFromUrl: (url) => ipcRenderer.invoke('ssh-plugins:install-url', url),
        installFromFile: () => ipcRenderer.invoke('ssh-plugins:install-file'),
        uninstall: (pluginId) => ipcRenderer.invoke('ssh-plugins:uninstall', pluginId),
        fetchRegistry: (registryUrl) => ipcRenderer.invoke('ssh-plugins:fetch-registry', registryUrl),
        listBundled: () => ipcRenderer.invoke('ssh-plugins:list-bundled'),
    },
    httpFetch: (url, options) => ipcRenderer.invoke('http:fetch', url, options),
    openTaskFlowWindow: (payload) => ipcRenderer.invoke('task-flow:open', payload),
    closeTaskFlowWindow: (sessionId) => ipcRenderer.invoke('task-flow:close', sessionId),
    getTaskFlowOptions: () => ipcRenderer.invoke('task-flow:get-options'),
    getTaskFlowConfig: () => ipcRenderer.invoke('task-flow:get-config'),
    updateTaskFlowConfig: (options) => ipcRenderer.invoke('task-flow:update-config', options),
    updateTaskFlowSession: (payload) => ipcRenderer.invoke('task-flow:update-session', payload),
    syncTaskFlowNodes: (payload) => ipcRenderer.invoke('task-flow:sync-nodes', payload),
    exportTaskFlow: (payload) => ipcRenderer.invoke('task-flow:export', payload),
    importTaskFlow: (payload) => ipcRenderer.invoke('task-flow:import', payload),
    onTaskFlowOptions: (callback) => {
        const listener = (_event, options) => callback(options)
        ipcRenderer.on('task-flow:options', listener)
        return () => ipcRenderer.removeListener('task-flow:options', listener)
    },
    sendTaskFlowEvent: (payload) => ipcRenderer.invoke('task-flow:event', payload),
    onTaskFlowEvent: (callback) => {
        const listener = (_event, payload) => callback(payload)
        ipcRenderer.on('task-flow:event', listener)
        return () => ipcRenderer.removeListener('task-flow:event', listener)
    },
    openImageViewer: (payload) => ipcRenderer.invoke('image-viewer:open', payload),
    getImageViewerData: () => ipcRenderer.invoke('image-viewer:get-data'),
    meme: {
        start: () => ipcRenderer.invoke('meme:start'),
        stop: () => ipcRenderer.invoke('meme:stop'),
        getStatus: () => ipcRenderer.invoke('meme:status'),
        download: () => ipcRenderer.invoke('meme:download'),
        downloadExternal: (url) => ipcRenderer.invoke('meme:download-external', url),
        getHome: () => ipcRenderer.invoke('meme:get-home'),
        uploadLocalImage: (filePath, port) => ipcRenderer.invoke('meme:upload-local-image', filePath, port),
        saveImageToPath: (imageUrl, savePath) => ipcRenderer.invoke('meme:save-image-to-path', imageUrl, savePath),
        onStatusChanged: (callback) => {
            const listener = (_event, payload) => callback(payload)
            ipcRenderer.on('meme:status-changed', listener)
            return () => ipcRenderer.removeListener('meme:status-changed', listener)
        },
    },
    getAutoLaunch: () => ipcRenderer.invoke('app:get-auto-launch'),
    setAutoLaunch: (enabled) => ipcRenderer.invoke('app:set-auto-launch', enabled),
    minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggle-maximize'),
    closeWindow: () => ipcRenderer.invoke('window:close'),
    cloudSync: {
        getStatus: () => ipcRenderer.invoke('cloud-sync:get-status'),
        login: (payload) => ipcRenderer.invoke('cloud-sync:login', payload),
        register: (payload) => ipcRenderer.invoke('cloud-sync:register', payload),
        logout: () => ipcRenderer.invoke('cloud-sync:logout'),
        syncNow: () => ipcRenderer.invoke('cloud-sync:sync-now'),
        refreshStatus: () => ipcRenderer.invoke('cloud-sync:refresh-status'),
        forcePull: () => ipcRenderer.invoke('cloud-sync:force-pull'),
        createRecoveryKey: () => ipcRenderer.invoke('cloud-sync:create-recovery-key'),
        importRecoveryKey: () => ipcRenderer.invoke('cloud-sync:import-recovery-key'),
        listConflicts: () => ipcRenderer.invoke('cloud-sync:list-conflicts'),
        resolveConflict: (id, choice, value, deleted = false) => ipcRenderer.invoke('cloud-sync:resolve-conflict', id, choice, value, deleted),
        resolveConflicts: (ids, choice) => ipcRenderer.invoke('cloud-sync:resolve-conflicts', ids, choice),
        listDevices: () => ipcRenderer.invoke('cloud-sync:list-devices'),
        revokeDevice: (id) => ipcRenderer.invoke('cloud-sync:revoke-device', id),
        resetSpace: () => ipcRenderer.invoke('cloud-sync:reset-space'),
        getConfig: () => ipcRenderer.invoke('cloud-sync:get-config'),
        getUsers: () => ipcRenderer.invoke('cloud-sync:get-users'),
        createUser: (data) => ipcRenderer.invoke('cloud-sync:create-user', data),
        updateUser: (data) => ipcRenderer.invoke('cloud-sync:update-user', data),
        deleteUser: (id) => ipcRenderer.invoke('cloud-sync:delete-user', id),
        approveUser: (id) => ipcRenderer.invoke('cloud-sync:approve-user', id),
        getServerSettings: () => ipcRenderer.invoke('cloud-sync:get-server-settings'),
        updateServerSettings: (data) => ipcRenderer.invoke('cloud-sync:update-server-settings', data),
        totpSetup: () => ipcRenderer.invoke('cloud-sync:totp-setup'),
        totpEnable: (data) => ipcRenderer.invoke('cloud-sync:totp-enable', data),
        totpDisable: (data) => ipcRenderer.invoke('cloud-sync:totp-disable', data),
        onDataUpdated: (callback) => {
            const listener = (_event, payload) => callback(payload)
            ipcRenderer.on('cloud-sync:data-updated', listener)
            return () => ipcRenderer.removeListener('cloud-sync:data-updated', listener)
        },
    },
    remoteControl: {
        addQuickApps: () => ipcRenderer.invoke('remote-control:apps-add'),
        syncQuickApps: () => ipcRenderer.invoke('remote-control:apps-sync'),
        removeQuickApp: (id) => ipcRenderer.invoke('remote-control:apps-remove', id),
        getState: () => ipcRenderer.invoke('remote-control:get-state'),
        refresh: () => ipcRenderer.invoke('remote-control:refresh'),
        openSession: (deviceId) => ipcRenderer.invoke('remote-control:open-session', deviceId),
        closeSession: (deviceId) => ipcRenderer.invoke('remote-control:close-session', deviceId),
        command: (deviceId, command, args = {}) => ipcRenderer.invoke('remote-control:command', deviceId, command, args),
        setDirectPower: (enabled) => ipcRenderer.invoke('remote-control:set-direct-power', enabled),
        renameDevice: (deviceId, name) => ipcRenderer.invoke('remote-control:rename-device', deviceId, name),
        sendFile: (deviceId) => ipcRenderer.invoke('remote-control:send-file', deviceId),
        sendDroppedFile: (deviceId, file) => ipcRenderer.invoke('remote-control:send-dropped-file', deviceId, webUtils.getPathForFile(file)),
        openTransferFile: (transferId) => ipcRenderer.invoke('remote-control:open-transfer-file', transferId),
        openTransferFolder: (transferId) => ipcRenderer.invoke('remote-control:open-transfer-folder', transferId),
        deleteTransferHistory: (transferId) => ipcRenderer.invoke('remote-control:delete-transfer-history', transferId),
        onState: (callback) => {
            const listener = (_event, payload) => callback(payload)
            ipcRenderer.on('remote-control:state', listener)
            return () => ipcRenderer.removeListener('remote-control:state', listener)
        },
    },
    aiWorkflow: {
        list: () => ipcRenderer.invoke('ai-workflow:list'),
        get: (id) => ipcRenderer.invoke('ai-workflow:get', id),
        save: (value) => ipcRenderer.invoke('ai-workflow:save', value),
        delete: (id) => ipcRenderer.invoke('ai-workflow:delete', id),
        providers: () => ipcRenderer.invoke('ai-workflow:providers'),
        saveProvider: (value) => ipcRenderer.invoke('ai-workflow:provider-save', value),
        deleteProvider: (id) => ipcRenderer.invoke('ai-workflow:provider-delete', id),
        testProvider: (id) => ipcRenderer.invoke('ai-workflow:provider-test', id),
        settings: () => ipcRenderer.invoke('ai-workflow:settings'),
        saveSettings: (value) => ipcRenderer.invoke('ai-workflow:settings-save', value),
        detectPython: (value) => ipcRenderer.invoke('ai-workflow:python-detect', value),
        preparePython: (id) => ipcRenderer.invoke('ai-workflow:python-prepare', id),
        run: (id, options) => ipcRenderer.invoke('ai-workflow:run', id, options),
        retry: (runId, nodeId) => ipcRenderer.invoke('ai-workflow:retry', runId, nodeId),
        cancel: (id) => ipcRenderer.invoke('ai-workflow:cancel', id),
        runs: (workflowId) => ipcRenderer.invoke('ai-workflow:runs', workflowId),
        deleteRun: (id) => ipcRenderer.invoke('ai-workflow:run-delete', id),
        cleanup: () => ipcRenderer.invoke('ai-workflow:cleanup'),
        openEditMcp: (workflow) => ipcRenderer.invoke('ai-workflow:edit-open', workflow),
        updateEditMcp: (sessionId, workflow) => ipcRenderer.invoke('ai-workflow:edit-update', sessionId, workflow),
        planEdit: (sessionId, request, providerId, history) => ipcRenderer.invoke('ai-workflow:edit-plan', sessionId, request, providerId, history),
        editProposal: (sessionId) => ipcRenderer.invoke('ai-workflow:edit-proposal', sessionId),
        closeEditMcp: (sessionId) => ipcRenderer.invoke('ai-workflow:edit-close', sessionId),
        editChats: (workflowId) => ipcRenderer.invoke('ai-workflow:edit-chats', workflowId),
        saveEditChat: (chat) => ipcRenderer.invoke('ai-workflow:edit-chat-save', chat),
        deleteEditChat: (chatId) => ipcRenderer.invoke('ai-workflow:edit-chat-delete', chatId),
        on: (eventName, callback) => {
            const allowed = ['run-status', 'node-status', 'node-output', 'node-log', 'provider-progress']
            if (!allowed.includes(eventName)) return () => {}
            const channel = `ai-workflow:${eventName}`
            const listener = (_event, payload) => callback(payload)
            ipcRenderer.on(channel, listener)
            return () => ipcRenderer.removeListener(channel, listener)
        },
    },
    storage: {
        list: (type) => ipcRenderer.invoke('storage:list', type),
        get: (type, id) => ipcRenderer.invoke('storage:get', type, id),
        put: (type, id, value) => ipcRenderer.invoke('storage:put', type, id, value),
        delete: (type, id) => ipcRenderer.invoke('storage:delete', type, id),
        migrateLegacyLocalStorage: (entries) => ipcRenderer.invoke('storage:migrate-legacy-local-storage', entries),
        onChanged: (callback) => { const listener=(_event,payload)=>callback(payload); ipcRenderer.on('storage:changed',listener); return ()=>ipcRenderer.removeListener('storage:changed',listener) },
    },
    browserIsolation: {
        list: () => ipcRenderer.invoke('browser-isolation:list'),
        create: (payload) => ipcRenderer.invoke('browser-isolation:create', payload),
        update: (id, payload) => ipcRenderer.invoke('browser-isolation:update', id, payload),
        delete: (id, options) => ipcRenderer.invoke('browser-isolation:delete', id, options),
        open: (id) => ipcRenderer.invoke('browser-isolation:open', id),
        createDesktopShortcut: (id) => ipcRenderer.invoke('browser-isolation:create-desktop-shortcut', id),
    },
    badgeHistory: {
        load: () => ipcRenderer.invoke('badge-history:load'),
        save: (records) => ipcRenderer.invoke('badge-history:save', records),
    },
    clicker: {
        getClickerState: () => ipcRenderer.invoke('clicker:get-state'),
        startClickRecording: () => ipcRenderer.invoke('clicker:start-recording'),
        stopClickRecording: () => ipcRenderer.invoke('clicker:stop-recording'),
        clearClickRecording: () => ipcRenderer.invoke('clicker:clear-recording'),
        deleteClickPoint: (index) => ipcRenderer.invoke('clicker:delete-point', index),
        startClickPlayback: (config) => ipcRenderer.invoke('clicker:start-playback', config),
        pauseClickPlayback: () => ipcRenderer.invoke('clicker:pause-playback'),
        resumeClickPlayback: () => ipcRenderer.invoke('clicker:resume-playback'),
        stopClickPlayback: () => ipcRenderer.invoke('clicker:stop-playback'),
        saveClickProfile: (profile) => ipcRenderer.invoke('clicker:save-profile', profile),
        loadClickProfiles: () => ipcRenderer.invoke('clicker:load-profiles'),
        deleteClickProfile: (id) => ipcRenderer.invoke('clicker:delete-profile', id),
        applyClickProfile: (profile) => ipcRenderer.invoke('clicker:apply-profile', profile),
        onClickerEvent: (callback) => {
            const listener = (_event, payload) => callback(payload)
            ipcRenderer.on('clicker:event', listener)
            return () => ipcRenderer.removeListener('clicker:event', listener)
        },
    },
})
