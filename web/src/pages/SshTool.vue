<template>
  <div class="h-full min-h-0 overflow-auto bg-[#f8fafc] px-4 pb-4">
    <div class="mx-auto flex max-w-[1500px] flex-col gap-4">
      <McpServiceManager v-model="sshMcpVisible" kind="ssh" :profiles="profiles" :folders="folders" :initial-profile="sshMcpProfileId" :initial-folder="sshMcpFolderId" :quick-create="sshMcpQuickCreate" />
      <header class="ssh-session-bar">
        <div class="flex flex-wrap items-center gap-2">
          <button
            v-for="profile in connectedProfiles"
            :key="profile.id"
            class="connection-tab"
            :class="profile.id === activeConnectionId ? 'is-active' : ''"
            @click="activateConnection(profile.id)"
            @contextmenu.prevent="openConnectionContextMenu($event, profile)"
          >
            <span class="session-status-dot"></span>
            <span class="truncate font-semibold">{{ profile.name }}</span>
            <small class="truncate">{{ profile.username }}@{{ profile.host }}:{{ profile.port }}</small>
            <el-button class="session-close" :icon="Close" text size="small" @click.stop="disconnectConnection(profile.id)" />
          </button>
          <el-button class="session-add" :icon="Plus" circle type="primary" @click="openConnectionDialog" />
          <div class="min-w-[120px] flex-1"></div>
          <el-button plain @click="openSshMcp(activeConnectionId)">MCP 服务</el-button>
          <el-button v-if="activeProfile" plain @click="copyConnectionShare">创建连接 MCP</el-button>
          <el-button v-if="activeProfile" plain @click="stopConnectionShare">停止共享</el-button>
          <el-button :icon="Refresh" plain @click="refreshAll">刷新</el-button>
        </div>
      </header>

      <section v-if="connectedProfiles.length === 0" class="rounded-2xl border border-gray-100 bg-white p-6 shadow-soft">
        <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 class="text-xl font-semibold text-gray-900">SSH 连接历史</h1>
            <p class="mt-1 text-sm text-gray-500">选择已保存的服务器快速连接，或点击上方 + 管理连接。</p>
          </div>
          <el-button :icon="Plus" type="primary" @click="openConnectionDialog">新增连接</el-button>
        </div>
        <div class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          <button
            v-for="profile in historyProfiles"
            :key="profile.id"
            class="history-card"
            @click="quickConnect(profile.id)"
            @contextmenu.prevent="openConnectionContextMenu($event, profile)"
          >
            <span class="profile-card-head">
              <span class="server-mark"></span>
              <span class="min-w-0">
                <strong class="truncate">{{ profile.name }}</strong>
                <small class="truncate">{{ profile.username }}@{{ profile.host }}:{{ profile.port }}</small>
                <small v-if="profile.jumpHosts?.length" class="truncate text-blue-400">via {{ profile.jumpHosts.length }} 个跳板机</small>
                <small v-if="profile.remark" class="truncate text-gray-400">{{ profile.remark }}</small>
              </span>
            </span>
            <span class="profile-meta">上次连接 {{ formatConnectionTime(profile.lastConnectedAt) }}</span>
          </button>
        </div>
        <el-empty v-if="historyProfiles.length === 0" description="暂无连接历史，点击上方 + 新增并连接服务器" />
      </section>

      <section v-else-if="activeProfile" class="rounded-2xl border border-gray-100 bg-white p-5 shadow-soft">
        <el-tabs v-model="activeState.workTab" class="ssh-tabs" @tab-change="onWorkTabChange">
          <el-tab-pane label="终端" name="terminal">
            <div class="terminal-window-tabs">
              <button
                v-for="terminalTab in activeState.terminals"
                :key="terminalTab.id"
                class="terminal-window-tab"
                :class="terminalTab.id === activeState.activeTerminalId ? 'is-active' : ''"
                @click="activateTerminal(terminalTab.id)"
                @contextmenu.prevent.stop="openTerminalContextMenu($event, terminalTab)"
              >
                <span class="terminal-tab-glyph"></span>
                <span class="truncate">{{ terminalTab.title }}</span>
                <el-button class="terminal-close" :icon="Close" text size="small" @click.stop="closeTerminalTab(terminalTab.id)" />
              </button>
              <el-button class="terminal-add" :icon="Plus" plain size="small" @click="addTerminalTab">新增终端</el-button>
              <div class="flex-1"></div>
              <el-button :icon="Refresh" plain size="small" @click="restartShell">重启 Shell</el-button>
              <el-button :icon="Setting" plain size="small" :loading="resettingTerminal" @click="resetTerminalDisplay">重置终端</el-button>
              <el-button :icon="Delete" plain size="small" @click="clearTerminal">清屏</el-button>
            </div>
            <div class="terminal-sftp-layout">
              <div class="terminal-frame">
                <div class="terminal-frame-chrome">
                  <span></span><span></span><span></span>
                  <strong>{{ activeProfile.name }}</strong>
                </div>
                <div ref="terminalHost" class="terminal-host"></div>
              </div>
              <aside
                ref="miniSftpRef"
                class="mini-sftp"
                :class="{ 'is-drag-over': miniSftpDragOver }"
                @contextmenu.prevent="openMiniSftpMenu($event, null)"
                @dragenter.prevent.stop="miniSftpDragOver = true"
                @dragover.prevent.stop
                @dragleave.prevent.stop="onMiniSftpDragLeave"
                @drop.prevent.stop="onMiniSftpDrop"
              >
                <div class="mini-sftp-head">
                  <span class="mini-sftp-title"><el-icon><FolderOpened /></el-icon>SFTP</span>
                  <div class="mini-sftp-head-actions">
                    <span v-if="activeMiniSftpTab?.loadingDir" class="mini-sftp-loading">读取中</span>
                    <button type="button" title="返回上一级" aria-label="返回上一级" @click.stop="goUp('mini')">
                      <el-icon><Top /></el-icon>
                    </button>
                    <button type="button" title="让终端定位到当前目录" aria-label="终端跟随当前目录" @click.stop="followSftpPathInTerminal">
                      <el-icon><Location /></el-icon>
                    </button>
                    <button type="button" title="刷新目录" aria-label="刷新目录" @click.stop="loadMiniRemoteDir()">
                      <el-icon><Refresh /></el-icon>
                    </button>
                    <button type="button" title="新建文件夹" aria-label="新建文件夹" @click.stop="createRemoteDir('mini')">
                      <el-icon><FolderAdd /></el-icon>
                    </button>
                    <button type="button" title="新建文件" aria-label="新建文件" @click.stop="createRemoteFile('mini')">
                      <el-icon><DocumentAdd /></el-icon>
                    </button>
                  </div>
                </div>
                <div class="mini-sftp-path-bar">
                  <button class="mini-sftp-path" :title="activeMiniSftpTab?.remotePath || '/'" @dblclick="editMiniSftpPath">{{ activeMiniSftpTab?.remotePath || '/' }}</button>
                  <button class="mini-sftp-copy-path" type="button" title="复制当前路径" aria-label="复制当前路径" @click.stop="copyRemotePath('mini')">
                    <el-icon><CopyDocument /></el-icon>
                  </button>
                </div>
                <div class="mini-sftp-files">
                  <button
                    v-for="row in sortedMiniRemoteFiles"
                    :key="row.name"
                    class="mini-sftp-row"
                    :class="{ 'is-directory': row.isDirectory }"
                    :title="row.name"
                    @click.stop="row.isDirectory && enterDir(row.name, 'mini')"
                    @dblclick.stop="!row.isDirectory && openRemoteFile(row, 'mini')"
                    @contextmenu.prevent.stop="openMiniSftpMenu($event, row)"
                  >
                    <el-icon v-if="row.isDirectory"><Folder /></el-icon>
                    <img v-else-if="remoteFileTypeIcon(row.name)" class="file-type-icon" :src="remoteFileTypeIcon(row.name)" alt="" />
                    <el-icon v-else><Document /></el-icon>
                    <span>{{ row.name }}</span>
                    <small>{{ row.isDirectory ? '目录' : formatBytes(row.size) }}</small>
                  </button>
                  <div v-if="!activeMiniSftpTab?.loadingDir && sortedMiniRemoteFiles.length === 0" class="mini-sftp-empty">目录为空<br><small>右键可新建或上传</small></div>
                </div>
                <div v-if="miniSftpDragOver" class="mini-sftp-drop-hint"><el-icon><Upload /></el-icon><span>释放以上传到<br>{{ activeMiniSftpTab?.remotePath || '/' }}</span></div>
              </aside>
            </div>
            <!-- 终端工具栏 -->
            <div class="terminal-toolbar">
              <div class="toolbar-body">
                <el-tabs v-model="toolbarTab" class="toolbar-tabs" @tab-change="onToolbarTabChange">
                  <el-tab-pane label="快捷输入" name="quickInput">
                    <div class="toolbar-section">
                      <el-input v-model="quickInputText" type="textarea" :rows="5" placeholder="粘贴或输入内容，点击发送写入终端..." />
                      <div class="flex justify-end gap-2 mt-2">
                        <el-button size="small" @click="quickInputText = ''">清空</el-button>
                        <el-button size="small" type="primary" @click="sendQuickInput">发送</el-button>
                      </div>
                    </div>
                  </el-tab-pane>
                  <el-tab-pane label="预设指令" name="preset">
                    <div class="toolbar-section preset-workspace">
                      <div class="preset-toolbar-head">
                        <div class="preset-heading">
                          <span class="preset-heading-icon"><el-icon><Document /></el-icon></span>
                          <span><strong>指令库</strong><small>{{ presetCommandCount }} 条指令 · {{ presetGroupCount }} 个分组</small></span>
                        </div>
                        <div class="preset-head-actions">
                          <el-button size="small" type="primary" :icon="Plus" @click="newPresetCommand">新建指令</el-button>
                          <el-button size="small" :icon="FolderAdd" @click="newPresetGroup">新建分组</el-button>
                          <el-button size="small" :icon="Upload" @click="importPresetCommands">导入</el-button>
                          <el-button size="small" :icon="Download" :disabled="presetCommands.length === 0" @click="exportPresetCommands">导出</el-button>
                        </div>
                      </div>
                      <el-input v-model="presetSearch" class="preset-search" clearable :prefix-icon="Search" placeholder="搜索名称、命令或备注..." />
                      <div class="preset-tree">
                        <template v-for="node in presetVisibleNodes" :key="node.id">
                          <div
                            class="preset-node"
                            :class="[`is-${node.type}`, { 'is-nested': node.depth > 0 }]"
                            :style="{ '--preset-depth': node.depth }"
                          >
                            <template v-if="node.type === 'group'">
                              <button class="preset-group-btn" @click="togglePresetGroup(node.id)">
                                <span class="preset-chevron" :class="{ 'is-open': presetExpandedIds.has(node.id) || presetSearch }"><el-icon><CaretRight /></el-icon></span>
                                <span class="preset-type-icon group"><el-icon><FolderOpened /></el-icon></span>
                                <span class="preset-group-copy">
                                  <strong>{{ node.name }}</strong>
                                  <small>{{ presetGroupChildCount(node.id) }} 项</small>
                                </span>
                              </button>
                              <div class="preset-row-actions">
                                <el-tooltip content="编辑分组" placement="top"><el-button circle text :icon="Edit" @click="editPresetItem(node)" /></el-tooltip>
                                <el-popconfirm title="确认删除指令组？" @confirm="deletePresetItem(node.id)">
                                  <template #reference><el-button circle text type="danger" :icon="Delete" /></template>
                                </el-popconfirm>
                              </div>
                            </template>
                            <template v-else>
                              <span class="preset-type-icon command"><span>$</span></span>
                              <div class="preset-command-body">
                                <div class="preset-command-title">
                                  <strong>{{ node.name }}</strong>
                                  <span v-if="parsePresetParams(node.params).length" class="preset-param-count">{{ parsePresetParams(node.params).length }} 个参数</span>
                                </div>
                                <code>{{ node.command }}</code>
                                <small v-if="node.remark">{{ node.remark }}</small>
                              </div>
                              <div class="preset-row-actions command-actions">
                                <el-tooltip content="编辑" placement="top"><el-button circle text :icon="Edit" @click="editPresetItem(node)" /></el-tooltip>
                                <el-tooltip content="执行指令" placement="top"><el-button circle type="primary" :icon="VideoPlay" @click="executePresetCommand(node)" /></el-tooltip>
                                <el-popconfirm title="确认删除指令？" @confirm="deletePresetItem(node.id)">
                                  <template #reference><el-button circle text type="danger" :icon="Delete" /></template>
                                </el-popconfirm>
                              </div>
                            </template>
                          </div>
                        </template>
                        <div v-if="presetVisibleNodes.length === 0" class="preset-empty">
                          <span><el-icon><Search /></el-icon></span>
                          <strong>{{ presetSearch ? '没有匹配的指令' : '指令库还是空的' }}</strong>
                          <small>{{ presetSearch ? '换个关键词试试' : '新建指令或导入 JSON 指令集' }}</small>
                        </div>
                      </div>
                    </div>
                  </el-tab-pane>
                  <el-tab-pane label="tmux 会话" name="tmux">
                    <div class="toolbar-section tmux-workspace">
                      <div class="tmux-toolbar-head">
                        <div><strong>tmux 会话</strong><small>在当前服务器上恢复或创建持久终端</small></div>
                        <div class="flex gap-2">
                          <el-button size="small" :icon="Refresh" :loading="tmuxLoading" @click="loadTmuxSessions">刷新</el-button>
                          <el-button size="small" type="primary" :icon="Plus" @click="createTmuxSession">新建会话</el-button>
                        </div>
                      </div>
                      <el-alert v-if="tmuxError" :title="tmuxError" type="warning" :closable="false" show-icon />
                      <div v-else-if="tmuxSessions.length" class="tmux-session-list">
                        <div v-for="session in tmuxSessions" :key="session.name" class="tmux-session-row">
                          <span class="tmux-status-dot" :class="{ 'is-attached': session.attached > 0 }"></span>
                          <span class="tmux-session-copy">
                            <strong>{{ session.name }}</strong>
                            <small>{{ session.windows }} 个窗口 · {{ session.attached ? `${session.attached} 个客户端已连接` : '未连接' }}<template v-if="session.created"> · {{ session.created }}</template></small>
                          </span>
                          <el-button size="small" type="primary" plain @click="enterTmuxSession(session.name)">进入会话</el-button>
                        </div>
                      </div>
                      <el-empty v-else :image-size="44" description="暂无 tmux 会话" />
                    </div>
                  </el-tab-pane>
                  <el-tab-pane label="AI 指令" name="aiCmd">
                    <div class="toolbar-section">
                      <template v-if="!aiConfigured">
                        <div class="text-sm text-gray-400 py-4 text-center">
                          AI 助手未配置，请前往
                          <router-link to="/settings?section=ai" class="text-blue-500 hover:underline">设置页</router-link>
                          填写接口参数
                        </div>
                      </template>
                      <template v-else>
                        <div class="flex gap-2 mb-2">
                          <el-input v-model="aiPrompt" placeholder="输入需求，如：查看 Docker 容器日志" class="flex-1" @keyup.enter="generateAiCommand" />
                          <el-button size="small" type="primary" :loading="aiGenerating" @click="generateAiCommand">生成</el-button>
                        </div>
                        <div v-if="aiDescription" class="text-xs text-gray-500 mb-1">{{ aiDescription }}</div>
                        <el-input v-model="aiCommandText" type="textarea" :rows="3" placeholder="AI 生成的命令将显示在此，可编辑后发送..." />
                        <div class="flex justify-end mt-2">
                          <el-button size="small" type="primary" :disabled="!aiCommandText" @click="sendAiCommand">发送</el-button>
                        </div>
                      </template>
                    </div>
                  </el-tab-pane>
                </el-tabs>
              </div>
            </div>
          </el-tab-pane>

          <el-tab-pane label="SFTP" name="sftp">
            <div ref="sftpDropRef" class="sftp-drop-zone" :class="sftpDragOver ? 'is-drag-over' : ''">
              <div v-show="sftpDragOver" class="sftp-drop-hint">
                <el-icon size="32"><Upload /></el-icon>
                <span>释放文件以上传到当前目录</span>
              </div>
              <div class="mb-4 flex flex-wrap items-center gap-2">
                <el-button :icon="ArrowLeft" plain @click="goUp">上级</el-button>
                <el-input v-model="activeState.remotePath" class="min-w-[260px] flex-1" @keyup.enter="loadRemoteDir()" />
                <el-button :icon="Refresh" :loading="activeState.loadingDir" @click="loadRemoteDir()">刷新</el-button>
                <el-button :icon="FolderAdd" @click="createRemoteDir">新建目录</el-button>
                <el-button :icon="Upload" @click="uploadFile">上传</el-button>
                <div class="sftp-sort-bar">
                  <span class="text-xs text-gray-400">排序</span>
                  <el-select v-model="sftpSortField" size="small" class="w-[100px]">
                    <el-option label="类型+名称" value="type" />
                    <el-option label="名称" value="name" />
                    <el-option label="大小" value="size" />
                    <el-option label="修改时间" value="mtime" />
                  </el-select>
                  <el-button size="small" text @click="sftpSortOrder = sftpSortOrder === 'asc' ? 'desc' : 'asc'" :title="sftpSortOrder === 'asc' ? '升序' : '降序'">
                    {{ sftpSortOrder === 'asc' ? '↑' : '↓' }}
                  </el-button>
                  <el-button-group class="sftp-view-switch">
                    <el-button size="small" :type="activeState.sftpViewMode !== 'preview' ? 'primary' : 'default'" @click="setSftpViewMode('list')">列表</el-button>
                    <el-button size="small" :type="activeState.sftpViewMode === 'preview' ? 'primary' : 'default'" @click="setSftpViewMode('preview')">预览</el-button>
                  </el-button-group>
                </div>
              </div>
              <section v-if="activeState.sftpViewMode === 'preview'" class="remote-media-info">
                <div class="remote-media-info-head">
                  <div>
                    <strong>远端媒体加速</strong>
                    <span v-if="remoteMedia.loading">正在检测 FFmpeg…</span>
                    <span v-else-if="remoteMedia.status?.available">{{ remoteMedia.status.version || 'FFmpeg 可用' }}</span>
                    <span v-else>未检测到远端 FFmpeg，将使用本地降级</span>
                  </div>
                  <div class="remote-media-info-actions">
                    <el-button size="small" :loading="remoteMedia.loading" @click="refreshRemoteMediaStatus(true)">重新检测</el-button>
                    <el-button v-if="!remoteMedia.status?.available && remoteMedia.status?.installSupported" size="small" type="primary" :loading="remoteMedia.installing" @click="installRemoteFfmpeg">自动安装</el-button>
                  </div>
                </div>
                <div v-if="remoteMedia.installLogs.length" class="remote-media-install-log">{{ remoteMedia.installLogs.join('\n') }}</div>
                <div class="remote-media-settings">
                  <label>视频分辨率
                    <el-select v-model="remoteMedia.preferences.resolution" size="small" @change="saveRemoteMediaPreferences">
                      <el-option label="原画" value="source" /><el-option label="1080p" value="1080" /><el-option label="720p" value="720" />
                      <el-option label="480p" value="480" /><el-option label="360p" value="360" /><el-option label="自定义" value="custom" />
                    </el-select>
                  </label>
                  <label v-if="remoteMedia.preferences.resolution === 'custom'">高度
                    <el-input-number v-model="remoteMedia.preferences.customHeight" size="small" :min="144" :max="4320" @change="saveRemoteMediaPreferences" />
                  </label>
                  <label>视频码率
                    <el-select v-model="remoteMedia.preferences.bitrateMode" size="small" @change="saveRemoteMediaPreferences">
                      <el-option label="原码率" value="source" /><el-option label="自动" value="auto" /><el-option label="自定义" value="custom" />
                    </el-select>
                  </label>
                  <label v-if="remoteMedia.preferences.bitrateMode === 'custom'">kbps
                    <el-input-number v-model="remoteMedia.preferences.customBitrateKbps" size="small" :min="128" :max="50000" @change="saveRemoteMediaPreferences" />
                  </label>
                  <label>HLS 播放器
                    <el-select v-model="remoteMedia.preferences.hlsPlayer" size="small" @change="saveRemoteMediaPreferences">
                      <el-option label="内置播放器" value="internal" />
                      <el-option v-if="remoteMedia.status?.localPlayers?.length" label="自动（优先 PotPlayer）" value="auto" />
                      <el-option v-for="player in remoteMedia.status?.localPlayers || []" :key="player.id" :label="player.name" :value="player.id" />
                    </el-select>
                  </label>
                  <div class="remote-media-cache">
                    <span>缓存 {{ formatBytes(remoteMedia.status?.cache?.total || 0) }}</span>
                    <small>视频封面 {{ formatBytes(remoteMedia.status?.cache?.thumbnails || 0) }} · 图片 {{ formatBytes(remoteMedia.status?.cache?.images || 0) }} · HLS {{ formatBytes(remoteMedia.status?.cache?.hls || 0) }}</small>
                    <el-dropdown trigger="click" @command="clearRemoteMediaCache">
                      <el-button size="small" :loading="remoteMedia.clearing">清理缓存</el-button>
                      <template #dropdown><el-dropdown-menu>
                        <el-dropdown-item command="thumbnails">视频封面</el-dropdown-item><el-dropdown-item command="images">图片缩略图</el-dropdown-item>
                        <el-dropdown-item command="hls">HLS 视频</el-dropdown-item><el-dropdown-item command="all" divided>全部缓存</el-dropdown-item>
                      </el-dropdown-menu></template>
                    </el-dropdown>
                  </div>
                </div>
              </section>
              <el-table v-if="activeState.sftpViewMode !== 'preview'" :data="sortedRemoteFiles" border height="560" @row-contextmenu="openSftpRowMenu">
                <el-table-column label="名称" min-width="260">
                  <template #default="{ row }">
                    <button class="file-name" :title="row.isDirectory ? row.name : `双击打开 ${row.name}`" @click="row.isDirectory && enterDir(row.name)" @dblclick.stop="!row.isDirectory && openRemoteFile(row)">
                      <el-icon v-if="row.isDirectory"><Folder /></el-icon>
                      <img v-else-if="remoteFileTypeIcon(row.name)" class="file-type-icon" :src="remoteFileTypeIcon(row.name)" alt="" />
                      <el-icon v-else><Document /></el-icon>
                      <span class="truncate">{{ row.name }}</span>
                    </button>
                  </template>
                </el-table-column>
                <el-table-column label="类型" width="90">
                  <template #default="{ row }">{{ row.isDirectory ? '目录' : '文件' }}</template>
                </el-table-column>
                <el-table-column label="大小" width="120">
                  <template #default="{ row }">{{ row.isDirectory ? '-' : formatBytes(row.size) }}</template>
                </el-table-column>
                <el-table-column label="修改时间" width="180">
                  <template #default="{ row }">{{ formatMtime(row.mtime) }}</template>
                </el-table-column>
              </el-table>
              <div v-else ref="sftpPreviewGridRef" class="sftp-preview-grid" @scroll.passive="scheduleRemotePreviewQueueReorder">
                <button
                  v-for="(row, previewIndex) in sortedRemoteFiles"
                  :key="row.name"
                  type="button"
                  class="sftp-preview-card"
                  :data-preview-index="previewIndex"
                  :title="row.isDirectory ? row.name : `双击打开 ${row.name}`"
                  @click="row.isDirectory && enterDir(row.name)"
                  @dblclick.stop="!row.isDirectory && openRemoteFile(row)"
                  @contextmenu.stop.prevent="openSftpViewMenu($event, row)"
                >
                  <span class="sftp-preview-thumb">
                    <img v-if="remoteFilePreview(row)" :src="remoteFilePreview(row)" alt="" />
                    <el-icon v-else-if="row.isDirectory"><Folder /></el-icon>
                    <img v-else-if="remoteFileTypeIcon(row.name)" class="sftp-preview-type-icon" :src="remoteFileTypeIcon(row.name)" alt="" />
                    <el-icon v-else><Document /></el-icon>
                    <small v-if="isVideoFile(row.name)" class="sftp-preview-video-badge">视频</small>
                  </span>
                  <strong>{{ row.name }}</strong>
                  <small>{{ row.isDirectory ? '文件夹' : formatBytes(row.size) }}</small>
                </button>
                <div v-if="!activeState.loadingDir && sortedRemoteFiles.length === 0" class="sftp-preview-empty">目录为空</div>
              </div>
            </div>
          </el-tab-pane>

          <el-tab-pane label="状态监控" name="monitor">
            <div class="monitor-panel">
              <div class="flex items-center gap-2 mb-4">
                <el-button :icon="Refresh" :loading="monitorLoading" size="small" @click="refreshMonitor">刷新</el-button>
                <el-checkbox v-model="monitorAutoRefresh" @change="toggleMonitorAuto">自动刷新</el-checkbox>
                <span v-if="monitorAutoRefresh" class="text-xs text-gray-400">每 5 秒</span>
                <div class="flex-1"></div>
                <span v-if="monitorLastTime" class="text-xs text-gray-400">{{ monitorLastTime }}</span>
              </div>

              <div v-if="!monitorData" class="text-center py-10 text-gray-400 text-sm">
                点击刷新获取服务器状态
              </div>
              <template v-else>
                <div class="monitor-grid">
                  <!-- 系统信息 -->
                  <div class="monitor-card monitor-summary-card">
                    <h3 class="monitor-card-title">系统信息</h3>
                    <div class="monitor-kv">
                      <span>主机名</span><strong>{{ monitorParsed.hostname }}</strong>
                    </div>
                    <div class="monitor-kv">
                      <span>系统</span><strong>{{ monitorParsed.osName }}</strong>
                    </div>
                    <div class="monitor-kv">
                      <span>内核</span><strong>{{ monitorParsed.kernel }}</strong>
                    </div>
                    <div class="monitor-kv">
                      <span>架构</span><strong>{{ monitorParsed.arch }}</strong>
                    </div>
                    <div class="monitor-kv">
                      <span>运行时间</span><strong>{{ monitorParsed.uptime }}</strong>
                    </div>
                  </div>

                  <!-- CPU & 负载 -->
                  <div class="monitor-card monitor-summary-card">
                    <h3 class="monitor-card-title">CPU & 负载</h3>
                    <div class="monitor-kv">
                      <span>CPU</span><strong>{{ monitorParsed.cpuModel }} ({{ monitorParsed.cpuCount }} 核)</strong>
                    </div>
                    <div class="monitor-kv">
                      <span>负载 (1/5/15min)</span><strong>{{ monitorParsed.loadAvg }}</strong>
                    </div>
                    <div v-if="monitorParsed.loadValues.length" class="mt-2">
                      <div v-for="(lv, li) in monitorParsed.loadValues" :key="li" class="mb-1">
                        <div class="flex items-center gap-2 text-xs text-gray-500">
                          <span class="w-10">{{ ['1m','5m','15m'][li] }}</span>
                          <el-progress :percentage="Math.min(100, Math.round(lv / monitorParsed.cpuCount * 100))" :stroke-width="8" :show-text="false" class="flex-1" />
                          <span class="w-10 text-right">{{ lv.toFixed(2) }}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  <!-- 内存 -->
                  <div class="monitor-card monitor-summary-card">
                    <h3 class="monitor-card-title">内存</h3>
                    <div class="monitor-kv">
                      <span>总内存</span><strong>{{ formatBytes(monitorParsed.memTotal) }}</strong>
                    </div>
                    <div class="monitor-kv">
                      <span>已用</span><strong>{{ formatBytes(monitorParsed.memUsed) }}</strong>
                    </div>
                    <el-progress :percentage="monitorParsed.memPercent" :stroke-width="12" class="mt-1" />
                    <div v-if="monitorParsed.swapTotal > 0" class="mt-3">
                      <div class="monitor-kv">
                        <span>Swap</span><strong>{{ formatBytes(monitorParsed.swapUsed) }} / {{ formatBytes(monitorParsed.swapTotal) }}</strong>
                      </div>
                      <el-progress :percentage="monitorParsed.swapPercent" :stroke-width="8" :show-text="false" class="mt-1" />
                    </div>
                  </div>

                  <!-- 网络流量 -->
                  <div class="monitor-card monitor-summary-card">
                    <h3 class="monitor-card-title">网络流量</h3>
                    <div v-for="iface in monitorParsed.netInterfaces" :key="iface.name" class="monitor-kv">
                      <span>{{ iface.name }}</span>
                      <strong>↓{{ formatBytes(iface.rx) }} ↑{{ formatBytes(iface.tx) }}</strong>
                    </div>
                    <div v-if="monitorParsed.netInterfaces.length === 0" class="text-xs text-gray-400">无数据</div>
                  </div>

                  <!-- GPU -->
                  <template v-if="monitorParsed.gpus.length">
                    <div v-for="gpu in monitorParsed.gpus" :key="gpu.index" class="monitor-card monitor-summary-card">
                      <h3 class="monitor-card-title">GPU {{ gpu.index }} — {{ gpu.name }}</h3>
                      <div v-if="gpu.driverVersion" class="text-[11px] text-gray-400 -mt-1 mb-2">Driver {{ gpu.driverVersion }}</div>
                      <div class="monitor-kv">
                        <span>GPU 利用率</span><strong>{{ gpu.gpuUtil }}%</strong>
                      </div>
                      <el-progress :percentage="gpu.gpuUtil" :stroke-width="8" :show-text="false" class="mb-2" />
                      <div class="monitor-kv">
                        <span>显存</span><strong>{{ gpu.memUsed }} / {{ gpu.memTotal }} MiB ({{ gpu.memUtil }}%)</strong>
                      </div>
                      <el-progress :percentage="gpu.memUtil" :stroke-width="8" :show-text="false" status="warning" class="mb-2" />
                      <div class="monitor-kv">
                        <span>温度</span><strong>{{ gpu.temp }}°C</strong>
                      </div>
                      <div v-if="gpu.powerDraw" class="monitor-kv">
                        <span>功耗</span><strong>{{ gpu.powerDraw }} / {{ gpu.powerLimit }} W</strong>
                      </div>
                      <div v-if="gpu.fanSpeed && gpu.fanSpeed !== '[N/A]'" class="monitor-kv">
                        <span>风扇</span><strong>{{ gpu.fanSpeed }}%</strong>
                      </div>
                    </div>
                  </template>
                </div>

                <!-- 实时带宽 -->
                <div class="monitor-card bandwidth-card mt-3">
                  <div class="flex items-center gap-2 mb-2">
                    <h3 class="monitor-card-title mb-0">实时带宽</h3>
                    <el-select v-model="bandwidthIface" size="small" class="max-w-[160px]" v-if="monitorParsed.netInterfaces.length > 0" @change="resetActiveBandwidth">
                      <el-option v-for="iface in monitorParsed.netInterfaces" :key="iface.name" :label="iface.name" :value="iface.name" />
                    </el-select>
                    <span class="text-xs text-gray-400 ml-auto" v-if="bandwidthCurrent">↓{{ formatBytesPerSec(bandwidthCurrent.rx) }} ↑{{ formatBytesPerSec(bandwidthCurrent.tx) }}</span>
                  </div>
                  <div class="bandwidth-chart" v-if="bandwidthHistory.length > 1">
                    <div class="bandwidth-chart-area">
                      <div class="bandwidth-y-labels">
                        <span>{{ formatBytesPerSec(bandwidthMax) }}</span>
                        <span>{{ formatBytesPerSec(bandwidthMax / 2) }}</span>
                        <span>0</span>
                      </div>
                      <div class="bandwidth-bars">
                        <div v-for="(point, idx) in bandwidthChartPoints" :key="idx" class="bandwidth-bar-group" :title="point.time ? point.time + ' ↓' + formatBytesPerSec(point.rx) + ' ↑' + formatBytesPerSec(point.tx) : ''">
                          <div class="bandwidth-bar bandwidth-bar-rx" :style="{ height: bandwidthBarHeight(point.rx) + '%' }"></div>
                          <div class="bandwidth-bar bandwidth-bar-tx" :style="{ height: bandwidthBarHeight(point.tx) + '%' }"></div>
                        </div>
                      </div>
                    </div>
                    <div class="flex justify-between text-[10px] text-gray-400 mt-1 px-6">
                      <span>{{ bandwidthHistory[0]?.time }}</span>
                      <span>{{ bandwidthHistory[bandwidthHistory.length - 1]?.time }}</span>
                    </div>
                    <div class="flex items-center gap-4 justify-center mt-1">
                      <span class="flex items-center gap-1 text-[10px] text-gray-500"><span class="inline-block w-3 h-2 rounded-sm bg-blue-400"></span>接收</span>
                      <span class="flex items-center gap-1 text-[10px] text-gray-500"><span class="inline-block w-3 h-2 rounded-sm bg-green-400"></span>发送</span>
                    </div>
                  </div>
                  <div v-else class="text-xs text-gray-400 text-center py-4">开启自动刷新后将展示实时带宽数据</div>
                </div>

                <!-- 磁盘分区 -->
                <div class="monitor-card mt-3">
                  <h3 class="monitor-card-title">磁盘分区</h3>
                  <el-table :data="monitorParsed.disks" border size="small">
                    <el-table-column prop="fs" label="文件系统" min-width="140" />
                    <el-table-column prop="mount" label="挂载点" min-width="120" />
                    <el-table-column label="总量" width="100"><template #default="{ row }">{{ formatBytes(row.total) }}</template></el-table-column>
                    <el-table-column label="已用" width="100"><template #default="{ row }">{{ formatBytes(row.used) }}</template></el-table-column>
                    <el-table-column label="使用率" width="140">
                      <template #default="{ row }">
                        <el-progress :percentage="row.percent" :stroke-width="8" :show-text="true" />
                      </template>
                    </el-table-column>
                  </el-table>
                </div>

                <!-- 物理磁盘 -->
                <div v-if="monitorParsed.physicalDisks.length" class="monitor-card mt-3">
                  <h3 class="monitor-card-title">物理磁盘</h3>
                  <div v-for="pd in monitorParsed.physicalDisks" :key="pd.name" class="physical-disk-item">
                    <div class="flex items-center gap-2 mb-2 flex-wrap">
                      <el-tag size="small" :type="pd.type === 'SSD' ? 'success' : 'info'" effect="dark">{{ pd.type }}</el-tag>
                      <strong class="text-sm">/dev/{{ pd.name }}</strong>
                      <span v-if="pd.model" class="text-xs text-gray-500">{{ pd.model }}</span>
                      <span v-if="pd.serial" class="text-xs text-gray-400">(S/N: {{ pd.serial }})</span>
                      <span class="text-xs text-gray-500 ml-auto">{{ formatBytes(pd.size) }}</span>
                    </div>
                    <div v-if="pd.percent > 0" class="mb-2">
                      <div class="flex items-center gap-2 text-xs text-gray-500 mb-1">
                        <span>已用 {{ formatBytes(pd.usedBytes) }} / {{ formatBytes(pd.totalMounted) }}</span>
                        <span class="ml-auto">{{ pd.percent }}%</span>
                      </div>
                      <el-progress :percentage="pd.percent" :stroke-width="10" :show-text="false" />
                    </div>
                    <div v-if="pd.readBytes != null" class="flex gap-4 text-xs text-gray-400 mb-2">
                      <span>累计读取 {{ formatBytes(pd.readBytes) }}</span>
                      <span>累计写入 {{ formatBytes(pd.writeBytes) }}</span>
                      <span v-if="pd.ioMs">I/O 时间 {{ (pd.ioMs / 1000).toFixed(1) }}s</span>
                    </div>
                    <el-table v-if="pd.partitions.length" :data="pd.partitions" border size="small" class="mb-1">
                      <el-table-column label="分区" width="120">
                        <template #default="{ row }">{{ row.name }}</template>
                      </el-table-column>
                      <el-table-column label="文件系统" width="100" prop="fstype" />
                      <el-table-column label="挂载点" min-width="120" prop="mount">
                        <template #default="{ row }">{{ row.mount || '-' }}</template>
                      </el-table-column>
                      <el-table-column label="容量" width="100">
                        <template #default="{ row }">{{ formatBytes(row.size) }}</template>
                      </el-table-column>
                      <el-table-column label="使用率" width="140">
                        <template #default="{ row }">
                          <el-progress v-if="row.percent > 0" :percentage="row.percent" :stroke-width="8" :show-text="true" />
                          <span v-else class="text-xs text-gray-400">-</span>
                        </template>
                      </el-table-column>
                    </el-table>
                  </div>
                </div>

                <!-- 进程列表 -->
                <div class="monitor-card mt-3">
                  <div class="flex items-center gap-2 mb-2 flex-wrap">
                    <h3 class="monitor-card-title mb-0">进程列表</h3>
                    <el-radio-group v-model="procSortBy" size="small">
                      <el-radio-button value="cpu">CPU</el-radio-button>
                      <el-radio-button value="mem">内存</el-radio-button>
                    </el-radio-group>
                    <el-input v-model="procFilter" size="small" placeholder="筛选进程..." clearable class="max-w-[200px]" :prefix-icon="Search" />
                    <el-button
                      v-if="!monitorParsed.nethogsAvailable"
                      type="primary"
                      plain
                      size="small"
                      :loading="installingNethogs"
                      @click="installNethogs"
                    >安装 nethogs</el-button>
                  </div>
                  <el-table :data="filteredProcesses" border size="small" max-height="360">
                    <el-table-column prop="user" label="用户" width="90" />
                    <el-table-column prop="pid" label="PID" width="80" />
                    <el-table-column prop="cpu" label="CPU%" width="80" sortable />
                    <el-table-column prop="mem" label="MEM%" width="80" sortable />
                    <el-table-column prop="netRx" label="下行" width="110" sortable>
                      <template #default="{ row }">{{ formatProcessBandwidth(row.netRx) }}</template>
                    </el-table-column>
                    <el-table-column prop="netTx" label="上行" width="110" sortable>
                      <template #default="{ row }">{{ formatProcessBandwidth(row.netTx) }}</template>
                    </el-table-column>
                    <el-table-column prop="command" label="命令" min-width="200" show-overflow-tooltip />
                    <el-table-column label="" width="70" align="center">
                      <template #default="{ row }">
                        <el-popconfirm :title="'强制结束进程 ' + row.pid + '？'" @confirm="killProcess(row.pid)">
                          <template #reference>
                            <el-button size="small" type="danger" :icon="Close" title="结束进程" />
                          </template>
                        </el-popconfirm>
                      </template>
                    </el-table-column>
                  </el-table>
                </div>

                <!-- 监听端口 -->
                <div class="monitor-card mt-3">
                  <div class="flex items-center gap-2 mb-2 flex-wrap">
                    <h3 class="monitor-card-title mb-0">监听端口</h3>
                    <el-input v-model="portFilter" size="small" placeholder="筛选端口、用户、应用..." clearable class="max-w-[240px]" :prefix-icon="Search" />
                    <span class="text-xs text-gray-400">共 {{ filteredListeningPorts.length }} 项</span>
                  </div>
                  <el-table :data="filteredListeningPorts" border size="small" max-height="360" empty-text="未检测到监听端口（需要服务器提供 ss 命令）">
                    <el-table-column prop="protocol" label="协议" width="80" sortable />
                    <el-table-column prop="address" label="绑定地址" min-width="160" show-overflow-tooltip />
                    <el-table-column prop="port" label="端口" width="90" sortable />
                    <el-table-column prop="user" label="用户" width="110" show-overflow-tooltip />
                    <el-table-column prop="pid" label="PID" width="90" sortable />
                    <el-table-column prop="application" label="应用" min-width="180" show-overflow-tooltip />
                    <el-table-column prop="netRx" label="下行" width="110" sortable>
                      <template #default="{ row }">{{ formatProcessBandwidth(row.netRx) }}</template>
                    </el-table-column>
                    <el-table-column prop="netTx" label="上行" width="110" sortable>
                      <template #default="{ row }">{{ formatProcessBandwidth(row.netTx) }}</template>
                    </el-table-column>
                    <el-table-column label="操作" width="90" align="center" fixed="right">
                      <template #default="{ row }">
                        <el-popconfirm
                          v-if="row.pid"
                          :title="'关闭应用 ' + row.application + '（PID ' + row.pid + '）？'"
                          @confirm="killProcess(row.pid)"
                        >
                          <template #reference>
                            <el-button size="small" type="danger" plain :icon="Close">关闭</el-button>
                          </template>
                        </el-popconfirm>
                        <span v-else class="text-xs text-gray-400">无权限</span>
                      </template>
                    </el-table-column>
                  </el-table>
                </div>
              </template>
            </div>
          </el-tab-pane>

          <el-tab-pane
            v-for="plugin in enabledPlugins"
            :key="plugin.id"
            :label="plugin.name"
            :name="'plugin-' + plugin.id"
            lazy
          >
            <KeepAlive v-if="pluginComponents[plugin.id]">
              <component
                :is="pluginComponents[plugin.id]"
                :key="`${plugin.id}:${activeConnectionId}`"
                :profile-id="activeConnectionId"
                :exec="pluginExec"
                :call-ssh="callSsh"
              />
            </KeepAlive>
            <div v-else class="flex items-center justify-center py-10 text-gray-400">
              <el-icon class="is-loading mr-2"><Refresh /></el-icon>
              <span>Loading plugin...</span>
            </div>
          </el-tab-pane>

          <el-tab-pane label="端口映射" name="tunnels">
            <div class="grid gap-4 xl:grid-cols-[420px_minmax(0,1fr)]">
              <section class="rounded-xl border border-gray-100 bg-[#f8fafc] p-4">
                <h2 class="mb-4 text-sm font-semibold text-gray-900">新增映射</h2>
                <el-form label-position="top">
                  <el-form-item label="映射类型">
                    <el-radio-group v-model="activeState.tunnelForm.type">
                      <el-radio-button label="local">本地转发</el-radio-button>
                      <el-radio-button label="remote">远程转发</el-radio-button>
                    </el-radio-group>
                  </el-form-item>
                  <template v-if="activeState.tunnelForm.type === 'local'">
                    <div class="grid gap-3 md:grid-cols-[minmax(0,1fr)_130px]">
                      <el-form-item label="本地监听 Host"><el-input v-model="activeState.tunnelForm.localHost" /></el-form-item>
                      <el-form-item label="本地端口"><el-input-number v-model="activeState.tunnelForm.localPort" class="w-full" :min="1" :max="65535" controls-position="right" /></el-form-item>
                    </div>
                    <div class="grid gap-3 md:grid-cols-[minmax(0,1fr)_130px]">
                      <el-form-item label="远程目标 Host"><el-input v-model="activeState.tunnelForm.remoteHost" /></el-form-item>
                      <el-form-item label="远程目标端口"><el-input-number v-model="activeState.tunnelForm.remotePort" class="w-full" :min="1" :max="65535" controls-position="right" /></el-form-item>
                    </div>
                  </template>
                  <template v-else>
                    <div class="grid gap-3 md:grid-cols-[minmax(0,1fr)_130px]">
                      <el-form-item label="远程监听 Host">
                        <el-input v-model="activeState.tunnelForm.bindHost" />
                        <div class="mt-1 text-xs leading-5 text-gray-500">外部设备访问请使用 0.0.0.0，并确保服务端 sshd 已启用 GatewayPorts。</div>
                      </el-form-item>
                      <el-form-item label="远程端口"><el-input-number v-model="activeState.tunnelForm.bindPort" class="w-full" :min="1" :max="65535" controls-position="right" /></el-form-item>
                    </div>
                    <div class="grid gap-3 md:grid-cols-[minmax(0,1fr)_130px]">
                      <el-form-item label="本地目标 Host"><el-input v-model="activeState.tunnelForm.localHost" /></el-form-item>
                      <el-form-item label="本地目标端口"><el-input-number v-model="activeState.tunnelForm.localPort" class="w-full" :min="1" :max="65535" controls-position="right" /></el-form-item>
                    </div>
                  </template>
                  <el-button :icon="SwitchButton" type="primary" :loading="activeState.startingTunnel" @click="startTunnel">启动映射</el-button>
                </el-form>
              </section>
              <section>
                <el-table :data="activeTunnels" border height="520">
                  <el-table-column label="类型" width="100">
                    <template #default="{ row }">{{ row.type === 'local' ? '本地转发' : '远程转发' }}</template>
                  </el-table-column>
                  <el-table-column label="监听" min-width="190">
                    <template #default="{ row }">{{ row.type === 'local' ? `${row.localHost}:${row.localPort}` : `${row.bindHost}:${row.bindPort}` }}</template>
                  </el-table-column>
                  <el-table-column label="目标" min-width="190">
                    <template #default="{ row }">{{ row.type === 'local' ? `${row.remoteHost}:${row.remotePort}` : `${row.localHost}:${row.localPort}` }}</template>
                  </el-table-column>
                  <el-table-column prop="status" label="状态" width="100" />
                  <el-table-column prop="error" label="最近错误" min-width="180" />
                  <el-table-column label="操作" width="110" fixed="right">
                    <template #default="{ row }"><el-button size="small" text type="danger" @click="stopTunnel(row)">停止</el-button></template>
                  </el-table-column>
                </el-table>
              </section>
            </div>
          </el-tab-pane>

          <el-tab-pane label="插件" name="plugins" lazy>
            <PluginMarketplace />
          </el-tab-pane>
        </el-tabs>
      </section>

      <el-dialog v-model="connectionDialogVisible" title="SSH 配置管理" width="70vw" top="8vh" class="ssh-config-dialog" :close-on-click-modal="false">
        <div class="connection-dialog-head">
          <div>
            <h2>配置文件树</h2>
            <p>左侧管理文件夹与连接，右侧编辑当前选中的配置。</p>
          </div>
          <div class="flex gap-2">
            <el-button v-if="multiSelectedProfileIds.size" type="success" plain :loading="batchConnecting" @click="connectSelectedProfiles">
              批量连接（{{ multiSelectedProfileIds.size }}）
            </el-button>
            <el-button :icon="Upload" plain @click="openTextImportDialog">导入</el-button>
            <el-button :icon="Download" plain @click="openRemoteImportDialog">远端导入</el-button>
            <el-button :icon="FolderAdd" plain @click="newFolderDraft(null)">新建文件夹</el-button>
            <el-button :icon="Plus" type="primary" @click="newProfileDraft(null)">新增连接</el-button>
          </div>
        </div>

        <div class="config-manager">
          <div class="config-tree-wrapper">
            <aside class="config-tree">
              <div class="config-tree-search">
                <el-input v-model="configSearchQuery" clearable placeholder="搜索名称、主机、用户名..." :prefix-icon="Search" />
              </div>
              <button
                class="tree-node"
                :class="[selectedTreeType === 'root' ? 'is-active' : '', dragOverTarget === 'root' ? 'drag-over' : '']"
                @click="selectRootNode"
                @dragover.prevent="onTreeDragOver($event, { type: 'root', id: '', key: 'root' })"
                @dragleave="onTreeDragLeave"
                @drop.prevent="onTreeDrop($event, { type: 'root', id: '', key: 'root' })"
              >
                <span class="tree-spacer"></span>
                <el-icon><Folder /></el-icon>
                <span class="truncate">全部连接</span>
              </button>
              <button
                v-for="node in visibleTreeNodes"
                :key="node.key"
                class="tree-node"
                :class="[node.key === selectedNodeKey ? 'is-active' : '', node.type === 'profile' && multiSelectedProfileIds.has(node.id) ? 'is-multi-selected' : '', dragOverTarget === node.key ? 'drag-over' : '', dragInsertPos === node.key + ':before' ? 'drag-insert-before' : '', dragInsertPos === node.key + ':after' ? 'drag-insert-after' : '']"
                :style="{ paddingLeft: `${10 + node.depth * 18}px` }"
                draggable="true"
                @click="onConfigNodeClick($event, node)"
                @contextmenu.prevent.stop="openConfigNodeContextMenu($event, node)"
                @dblclick.prevent="node.type === 'profile' && connectFromDialog(node.id)"
                @dragstart="onTreeDragStart($event, node)"
                @dragend="onTreeDragEnd"
                @dragover.prevent="onTreeDragOver($event, node)"
                @dragleave="onTreeDragLeave"
                @drop.prevent="onTreeDrop($event, node)"
              >
                <span class="tree-expander" @click.stop="node.type === 'folder' ? toggleFolder(node.id) : null">
                  <el-icon v-if="node.type === 'folder'" :class="isFolderExpanded(node.id) ? 'rotate-90' : ''"><ArrowRight /></el-icon>
                </span>
                <el-icon><Folder v-if="node.type === 'folder'" /><Monitor v-else /></el-icon>
                <span class="truncate">{{ node.name }}</span>
                <small v-if="node.type === 'profile'" class="truncate">{{ node.username }}@{{ node.host }}<template v-if="node.jumpHostCount"> [{{ node.jumpHostCount }}跳]</template></small>
              </button>
              <el-empty v-if="folders.length === 0 && profiles.length === 0" description="暂无配置" />
              <el-empty v-else-if="configSearchQuery.trim() && visibleTreeNodes.length === 0" description="未找到匹配配置" />
            </aside>
          </div>

          <div class="config-editor-wrapper">
            <section class="config-editor">
            <div class="config-editor-head">
              <div>
                <h3>{{ editorTitle }}</h3>
                <p>{{ editorHint }}</p>
              </div>
              <div class="flex gap-2">
                <el-button v-if="selectedTreeType === 'profile' && profileForm.id" :loading="connectingId === profileForm.id" @click="connectFromDialog(profileForm.id)">连接</el-button>
                <el-button v-if="selectedTreeType === 'folder' && folderForm.id" type="danger" plain @click="deleteSelectedFolder">删除文件夹</el-button>
                <el-button v-if="selectedTreeType === 'profile' && profileForm.id" type="danger" plain @click="deleteProfile">删除连接</el-button>
              </div>
            </div>

            <div v-if="selectedTreeType === 'root'" class="config-empty-editor">
              <div class="config-empty-icon"><el-icon><Folder /></el-icon></div>
              <h3>全部连接</h3>
              <p>从左侧选择一个文件夹或连接进行编辑，也可以在根目录下新建配置。</p>
              <div class="flex justify-center gap-2">
                <el-button :icon="FolderAdd" plain @click="newFolderDraft('')">新建文件夹</el-button>
                <el-button :icon="Plus" type="primary" @click="newProfileDraft('')">新增连接</el-button>
              </div>
            </div>

            <el-form v-else-if="selectedTreeType === 'folder'" class="ssh-edit-form" label-position="top">
              <div class="form-section">
                <div class="form-section-title">文件夹</div>
                <el-form-item label="名称"><el-input v-model="folderForm.name" placeholder="文件夹名称" /></el-form-item>
                <el-form-item label="上级文件夹">
                  <el-select v-model="folderForm.parentId" clearable placeholder="全部连接">
                    <el-option label="全部连接" value="" />
                    <el-option
                      v-for="folder in folderParentOptions"
                      :key="folder.id"
                      :label="`${'　'.repeat(folder.depth)}${folder.name}`"
                      :value="folder.id"
                    />
                  </el-select>
                </el-form-item>
              </div>
              <div class="flex justify-end gap-2">
                <el-button :icon="FolderAdd" plain @click="newFolderDraft(null)">新建子文件夹</el-button>
                <el-button type="primary" :loading="saving" @click="saveFolderDraft">保存文件夹</el-button>
              </div>
            </el-form>

            <el-form v-else class="ssh-edit-form" label-position="top">
              <div class="form-section">
                <div class="form-section-title">基础信息</div>
                <div class="profile-overview-grid">
                  <el-form-item label="名称"><el-input v-model="profileForm.name" placeholder="生产机 / 测试机" /></el-form-item>
                  <el-form-item label="所属文件夹">
                    <el-select v-model="profileForm.folderId" clearable placeholder="全部连接">
                      <el-option label="全部连接" value="" />
                      <el-option
                        v-for="folder in flattenedFolders"
                        :key="folder.id"
                        :label="`${'　'.repeat(folder.depth)}${folder.name}`"
                        :value="folder.id"
                      />
                    </el-select>
                  </el-form-item>
                  <el-form-item label="Keepalive (ms)">
                    <el-input-number v-model="profileForm.keepaliveInterval" class="w-full" :min="0" :max="120000" :step="1000" controls-position="right" />
                  </el-form-item>
                </div>
                <div class="profile-endpoint-grid">
                  <el-form-item label="Host"><el-input v-model="profileForm.host" placeholder="127.0.0.1" /></el-form-item>
                  <el-form-item label="Port"><el-input-number v-model="profileForm.port" class="w-full" :min="1" :max="65535" controls-position="right" /></el-form-item>
                  <el-form-item label="用户名"><el-input v-model="profileForm.username" placeholder="root" /></el-form-item>
                </div>
                <el-form-item label="备注"><el-input v-model="profileForm.remark" placeholder="可选，域名会自动解析 IP 填入" /></el-form-item>
              </div>
              <div class="form-section">
                <div class="form-section-title">认证方式</div>
                <div class="profile-auth-grid">
                  <el-form-item label="密码"><el-input v-model="profileForm.password" show-password placeholder="留空则保留已保存密码" /></el-form-item>
                  <el-form-item label="私钥口令"><el-input v-model="profileForm.passphrase" show-password placeholder="留空则保留已保存口令" /></el-form-item>
                </div>
                <el-form-item label="私钥">
                  <div class="flex gap-2 w-full">
                    <el-select v-model="profileForm.privateKeyName" clearable placeholder="选择密钥" class="flex-1">
                      <el-option v-for="k in privateKeyList" :key="k.id" :label="k.name" :value="k.name" />
                    </el-select>
                    <el-button @click="openPrivateKeyDialog()">新建</el-button>
                    <el-button @click="privateKeyManageVisible = true">管理</el-button>
                  </div>
                </el-form-item>
              </div>
              <div class="form-section">
                <div class="form-section-title flex items-center justify-between">
                  <span>跳板机 (Jump Host)</span>
                  <el-button size="small" :icon="Plus" @click="profileForm.jumpHosts.push(createJumpHost())">添加</el-button>
                </div>
                <div v-if="profileForm.jumpHosts.length === 0" class="text-xs text-gray-400 mb-2">未配置跳板机，将直连目标服务器</div>
                <div v-for="(hop, hopIdx) in profileForm.jumpHosts" :key="hopIdx" class="jump-host-item">
                  <div class="flex items-center justify-between mb-1">
                    <span class="text-xs text-gray-500">跳板机 {{ hopIdx + 1 }}</span>
                    <div class="flex items-center gap-1">
                      <el-button v-if="hopIdx > 0" size="small" text @click="profileForm.jumpHosts.splice(hopIdx, 1, ...profileForm.jumpHosts.splice(hopIdx - 1, 1, hop))">上移</el-button>
                      <el-button size="small" text type="danger" @click="profileForm.jumpHosts.splice(hopIdx, 1)">移除</el-button>
                    </div>
                  </div>
                  <el-form-item label="配置方式">
                    <el-radio-group v-model="hop.sourceMode">
                      <el-radio-button value="manual">新增连接信息</el-radio-button>
                      <el-radio-button value="existing">选择已有服务器</el-radio-button>
                    </el-radio-group>
                  </el-form-item>
                  <template v-if="hop.sourceMode === 'existing'">
                    <el-form-item label="已有服务器">
                      <el-select v-model="hop.sourceProfileId" filterable clearable class="w-full" placeholder="搜索名称、地址或用户名" no-data-text="暂无其他服务器，请新增连接信息">
                        <el-option v-if="hop.sourceProfileId && !profiles.some(p => p.id === hop.sourceProfileId)" :value="hop.sourceProfileId" label="关联服务器已删除，请重新选择" disabled />
                        <el-option v-for="server in profiles.filter(p => p.id !== profileForm.id)" :key="server.id" :value="server.id" :label="`${server.name} · ${server.username}@${server.host}:${server.port || 22}`" />
                      </el-select>
                    </el-form-item>
                    <p class="text-xs text-gray-500 mb-2">直接关联该服务器，每次连接使用其最新地址和认证信息；已建立的连接需重连后生效。不包含该服务器自身的跳板机。</p>
                  </template>
                  <template v-else>
                  <div class="jump-host-endpoint-grid">
                    <el-form-item label="Host"><el-input v-model="hop.host" placeholder="跳板机地址" /></el-form-item>
                    <el-form-item label="Port"><el-input-number v-model="hop.port" class="w-full" :min="1" :max="65535" controls-position="right" /></el-form-item>
                    <el-form-item label="用户名"><el-input v-model="hop.username" placeholder="root" /></el-form-item>
                  </div>
                  <div class="jump-host-auth-grid">
                    <el-form-item label="密码"><el-input v-model="hop.password" show-password placeholder="留空则保留已保存密码" /></el-form-item>
                    <el-form-item label="私钥">
                      <el-select v-model="hop.privateKeyName" clearable placeholder="选择密钥" class="w-full">
                        <el-option v-for="k in privateKeyList" :key="k.id" :label="k.name" :value="k.name" />
                      </el-select>
                    </el-form-item>
                    <el-form-item label="私钥口令"><el-input v-model="hop.passphrase" show-password placeholder="留空则保留已保存口令" /></el-form-item>
                  </div>
                  </template>
                </div>
              </div>
              <div class="flex justify-end gap-2">
                <el-button :icon="Plus" plain @click="newProfileDraft(null)">新建连接</el-button>
                <el-button :loading="saving" @click="saveProfile">保存连接</el-button>
                <el-button type="primary" :loading="connecting" @click="saveAndConnect">保存并连接</el-button>
              </div>
            </el-form>
            </section>
          </div>
        </div>
      </el-dialog>

      <el-dialog v-model="remoteImportDialogVisible" title="远端导入 SSH 配置" width="980px" :close-on-click-modal="false">
        <div class="remote-import-manager">
          <aside class="remote-import-list">
            <div class="remote-import-list-head">
              <strong>远端列表</strong>
              <el-button :icon="Plus" size="small" type="primary" @click="newRemoteImportSource">新增</el-button>
            </div>
            <button
              v-for="source in remoteImportSources"
              :key="source.id"
              class="remote-source-item"
              :class="source.id === remoteImportForm.id ? 'is-active' : ''"
              @click="selectRemoteImportSource(source)"
            >
              <span class="remote-source-main">
                <strong class="truncate">{{ source.name }}</strong>
                <small class="truncate">{{ source.method }} {{ source.url }}</small>
                <span v-if="source.lastSyncResult" class="remote-source-sync">
                  新增 {{ source.lastSyncResult.created || 0 }} / 更新 {{ source.lastSyncResult.updated || 0 }} / 跳过 {{ source.lastSyncResult.skipped || 0 }}
                </span>
              </span>
              <el-button size="small" type="primary" plain :loading="remoteImporting" @click.stop="syncRemoteImportSource(source.id)">同步</el-button>
            </button>
            <el-empty v-if="remoteImportSources.length === 0" description="暂无远端配置" />
          </aside>

          <el-form class="remote-import-form" label-position="top">
            <div class="grid gap-3 md:grid-cols-[minmax(0,1fr)_140px]">
              <el-form-item label="名称">
                <el-input v-model="remoteImportForm.name" placeholder="生产 SSH 列表" />
              </el-form-item>
              <el-form-item label="请求方式">
                <el-select v-model="remoteImportForm.method">
                  <el-option v-for="method in httpMethods" :key="method" :label="method" :value="method" />
                </el-select>
              </el-form-item>
            </div>
            <el-form-item label="URL">
              <el-input v-model="remoteImportForm.url" placeholder="https://example.com/ssh-profiles.json" />
            </el-form-item>
            <el-form-item label="导入到文件夹">
              <el-select v-model="remoteImportForm.folderId" clearable placeholder="全部连接">
                <el-option label="全部连接" value="" />
                <el-option
                  v-for="folder in flattenedFolders"
                  :key="folder.id"
                  :label="`${'　'.repeat(folder.depth)}${folder.name}`"
                  :value="folder.id"
                />
              </el-select>
            </el-form-item>
            <div class="form-section">
              <div class="form-section-title">请求头</div>
              <div v-for="(header, index) in remoteImportForm.headers" :key="header.id" class="remote-header-row">
                <el-checkbox v-model="header.enabled" />
                <el-input v-model="header.key" placeholder="Header 名称" />
                <el-input v-model="header.value" placeholder="Header 值" />
                <el-button :icon="Delete" text type="danger" @click="removeRemoteHeader(index)" />
              </div>
              <el-button :icon="Plus" plain size="small" @click="addRemoteHeader">添加请求头</el-button>
            </div>
            <el-form-item label="请求体">
              <el-input
                v-model="remoteImportForm.body"
                type="textarea"
                :rows="6"
                placeholder='POST/PUT/PATCH 可填写 JSON 或其他文本，例如 {"token":"..."}'
              />
            </el-form-item>
            <div class="remote-import-help">
              返回值支持连接数组，或包含 data/items/profiles/servers/list/records 的对象。也可通过 folders 携带嵌套文件夹，每层使用 name、folders 和 profiles；同级同名文件夹会自动复用。
            </div>
          </el-form>
        </div>
        <template #footer>
          <el-button @click="remoteImportDialogVisible = false">取消</el-button>
          <el-button v-if="remoteImportForm.id" type="danger" plain :loading="remoteImportSaving" @click="deleteCurrentRemoteImportSource">删除</el-button>
          <el-button :loading="remoteImportSaving" @click="saveRemoteImportSource">保存</el-button>
          <el-button type="primary" :loading="remoteImporting" @click="syncCurrentRemoteImportSource">同步</el-button>
        </template>
      </el-dialog>

      <el-dialog v-model="textImportDialogVisible" title="导入 SSH 配置" width="680px" :close-on-click-modal="false">
        <el-form label-position="top">
          <el-form-item label="导入到文件夹">
            <el-select v-model="textImportFolderId" clearable placeholder="全部连接">
              <el-option label="全部连接" value="" />
              <el-option
                v-for="folder in flattenedFolders"
                :key="folder.id"
                :label="`${'　'.repeat(folder.depth)}${folder.name}`"
                :value="folder.id"
              />
            </el-select>
          </el-form-item>
          <el-form-item label="JSON 内容">
            <div class="mb-2 flex gap-2">
              <el-button size="small" :icon="Upload" @click="importFromFile">从文件导入</el-button>
              <span class="text-xs leading-6 text-gray-400">选择 .json 文件自动填入，或直接在下方粘贴文本</span>
            </div>
            <el-input
              v-model="textImportContent"
              type="textarea"
              :rows="12"
              placeholder='JSON 数组或对象，格式与远端导入一致。例如：
[{"ip":"127.0.0.1","port":22,"username":"root","password":"***","name":"本地测试机"}]
或
{"data":[{"host":"10.0.0.1","port":22,"user":"admin","pass":"***"}]}'
            />
          </el-form-item>
          <div class="text-xs text-gray-400">
            支持连接数组，或对象中的 data/items/profiles/servers/list/records。也支持 folders 嵌套结构，每层可包含 name、folders 和 profiles，导入时会自动创建文件夹。
          </div>
        </el-form>
        <template #footer>
          <el-button @click="textImportDialogVisible = false">取消</el-button>
          <el-button type="primary" :loading="textImporting" @click="executeTextImport">导入</el-button>
        </template>
      </el-dialog>

      <!-- 新建/编辑预设指令弹窗 -->
      <el-dialog v-model="presetDialogVisible" :title="presetForm.id ? '编辑' : '新建'" width="520px" :close-on-click-modal="false" append-to-body>
        <el-form label-position="top">
          <el-form-item label="名称"><el-input v-model="presetForm.name" placeholder="指令名称" /></el-form-item>
          <template v-if="presetForm.type === 'command'">
            <el-form-item label="参数">
              <div class="preset-params-area">
                <div class="preset-params-tags">
                  <el-tag
                    v-for="(p, idx) in presetFormParams"
                    :key="idx"
                    closable
                    class="cursor-pointer mr-1 mb-1"
                    @click="insertParamPlaceholder(p)"
                    @close="removePresetParam(idx)"
                  >{{ p }}</el-tag>
                </div>
                <div class="flex gap-2 mt-1">
                  <el-input v-model="newParamName" size="small" placeholder="参数名" class="flex-1" @keyup.enter="addPresetParam" />
                  <el-button size="small" @click="addPresetParam">添加</el-button>
                </div>
                <div v-if="presetFormParams.length" class="text-xs text-gray-400 mt-1">点击参数标签可将占位符插入到指令中</div>
              </div>
            </el-form-item>
            <el-form-item label="指令">
              <el-input ref="presetCmdInput" v-model="presetForm.command" type="textarea" :rows="3" placeholder="要执行的命令，如 docker restart {{容器名}}" />
            </el-form-item>
            <el-form-item label="备注"><el-input v-model="presetForm.remark" placeholder="可选" /></el-form-item>
          </template>
          <el-form-item label="所属指令组">
            <el-select v-model="presetForm.parentId" clearable placeholder="根级">
              <el-option label="根级" value="" />
              <el-option v-for="g in presetGroupOptions" :key="g.id" :label="g.name" :value="g.id" />
            </el-select>
          </el-form-item>
        </el-form>
        <template #footer>
          <el-button @click="presetDialogVisible = false">取消</el-button>
          <el-button type="primary" :loading="savingPreset" @click="savePresetItem">保存</el-button>
        </template>
      </el-dialog>

      <!-- SFTP 图片预览弹窗 -->
      <el-dialog v-model="imagePreviewVisible" :title="`图片预览 · ${imagePreviewCurrent?.filename || ''}`" width="min(1100px, 94vw)" append-to-body destroy-on-close @closed="closeImagePreview">
        <div class="sftp-image-layout">
          <div class="sftp-image-stage">
            <el-button class="sftp-image-nav is-prev" circle :icon="ArrowLeft" :disabled="imagePreview.currentIndex <= 0" @click="showPreviousImage" />
            <img v-if="imagePreviewCurrent" :key="imagePreviewCurrent.url" :src="imagePreviewCurrent.url" :alt="imagePreviewCurrent.filename" />
            <el-button class="sftp-image-nav is-next" circle :icon="ArrowRight" :disabled="imagePreview.currentIndex >= imagePreview.items.length - 1" @click="showNextImage" />
            <div class="sftp-image-count">{{ imagePreview.currentIndex + 1 }} / {{ imagePreview.items.length }}</div>
          </div>
          <aside class="sftp-image-queue">
            <div class="sftp-media-queue-title">当前文件夹图片 · {{ imagePreview.items.length }}</div>
            <button v-for="(item, index) in imagePreview.items" :key="item.remotePath" type="button" :class="{ 'is-active': index === imagePreview.currentIndex }" @click="selectImagePreviewItem(index)">
              <span class="sftp-image-queue-thumb">
                <img v-if="imagePreview.cachedIndices.includes(index)" :src="item.thumbnailUrl || item.url" alt="" />
                <el-icon v-else><Document /></el-icon>
              </span>
              <span>{{ item.filename }}</span>
            </button>
          </aside>
        </div>
        <div class="sftp-image-preload" aria-hidden="true">
          <img v-for="item in cachedImagePreviewItems" :key="item.remotePath" :src="item.url" alt="" />
        </div>
        <template #footer>
          <el-button :loading="wallpaperSettingPath === imagePreviewCurrent?.remotePath" @click="setRemoteImageAsWallpaper(imagePreviewCurrent)">设为壁纸</el-button>
          <el-button @click="imagePreviewVisible = false">关闭</el-button>
        </template>
      </el-dialog>

      <!-- SFTP 在线播放弹窗 -->
      <el-dialog v-model="mediaPlayerVisible" :title="`在线播放 · ${mediaPlayback.filename}`" width="min(900px, 92vw)" append-to-body destroy-on-close @closed="closeMediaPlayback">
        <div class="sftp-media-layout">
          <div class="sftp-media-player">
            <audio
              v-if="mediaPlayback.audioOnly"
              :key="mediaPlayback.itemToken"
              ref="mediaElementRef"
              :src="mediaPlayback.url"
              controls
              autoplay
              class="sftp-media-audio"
              @ended="playNextMedia"
              @error="handleMediaPlaybackError"
            />
            <div v-else-if="mediaPlayback.external" class="sftp-media-external">
              <el-icon><VideoPlay /></el-icon>
              <strong>正在使用 {{ mediaPlayback.externalPlayer || '外部播放器' }}</strong>
              <span>播放地址由 RanPak 本机回环服务提供；关闭此窗口会结束本次访问。</span>
            </div>
            <video
              v-else
              :key="mediaPlayback.itemToken"
              ref="mediaElementRef"
              :src="mediaPlayback.url"
              controls
              autoplay
              class="sftp-media-video"
              @ended="playNextMedia"
              @error="handleMediaPlaybackError"
            />
            <div class="sftp-media-controls">
              <el-button :icon="ArrowLeft" :disabled="mediaPlayback.currentIndex <= 0" @click="playPreviousMedia">上一个</el-button>
              <span>{{ mediaPlayback.currentIndex + 1 }} / {{ mediaPlayback.items.length }}</span>
              <el-button :icon="ArrowRight" :disabled="mediaPlayback.currentIndex >= mediaPlayback.items.length - 1" @click="playNextMedia">下一个</el-button>
            </div>
            <div class="sftp-media-meta">
              <el-tag size="small" :type="mediaPlayback.transcoding ? 'warning' : 'success'">
                {{ mediaPlayback.hls ? '远端 HLS' : mediaPlayback.transcoding ? 'FFmpeg 实时转码' : 'Chromium 原生播放' }}
              </el-tag>
              <span v-if="mediaPlayback.message">{{ mediaPlayback.message }}</span>
            </div>
          </div>
          <aside class="sftp-media-queue">
            <div class="sftp-media-queue-title">当前目录媒体 · {{ mediaPlayback.items.length }}</div>
            <button
              v-for="(item, index) in mediaPlayback.items"
              :key="item.token"
              type="button"
              :class="{ 'is-active': index === mediaPlayback.currentIndex }"
              @click="selectMediaQueueItem(index)"
            >
              <el-icon><VideoPlay /></el-icon>
              <span>{{ item.filename }}</span>
              <small>{{ item.audioOnly ? '音频' : '视频' }}</small>
            </button>
          </aside>
        </div>
      </el-dialog>

      <!-- SFTP 目录下载弹窗 -->
      <el-dialog v-model="dirDownloadVisible" title="下载目录" width="460px" :close-on-click-modal="false" append-to-body>
        <template v-if="dirDownloadStatus === 'confirm'">
          <p class="text-sm text-gray-700 mb-3">
            将目录 <strong>{{ dirDownloadName }}</strong> 压缩为 <code>.tar.gz</code> 后下载到本地。
          </p>
          <el-checkbox v-model="dirDownloadAutoExtract" class="mb-2">下载后自动解压到目标目录</el-checkbox>
        </template>
        <template v-else>
          <div class="text-center py-4">
            <div class="text-sm text-gray-600 mb-3">{{ dirDownloadStage }}</div>
            <el-progress :percentage="dirDownloadPercent" :stroke-width="10" :status="dirDownloadStatus === 'done' ? 'success' : dirDownloadStatus === 'error' ? 'exception' : ''" />
            <div v-if="dirDownloadError" class="text-xs text-red-500 mt-2">{{ dirDownloadError }}</div>
            <div v-if="dirDownloadStatus === 'done'" class="text-xs text-green-600 mt-2">下载完成</div>
          </div>
        </template>
        <template #footer>
          <template v-if="dirDownloadStatus === 'confirm'">
            <el-button @click="dirDownloadVisible = false">取消</el-button>
            <el-button type="primary" @click="confirmDirDownload">选择目录并下载</el-button>
          </template>
          <template v-else>
            <el-button v-if="dirDownloadStatus === 'done'" type="primary" @click="openDirDownloadFolder">打开文件夹</el-button>
            <el-button @click="dirDownloadVisible = false" :disabled="dirDownloadStatus === 'running'">
              {{ dirDownloadStatus === 'done' || dirDownloadStatus === 'error' ? '关闭' : '取消' }}
            </el-button>
          </template>
        </template>
      </el-dialog>

      <!-- SFTP 解压弹窗 -->
      <el-dialog v-model="extractDialogVisible" title="解压文件" width="560px" :close-on-click-modal="false" append-to-body @closed="extractStatus = 'idle'">
        <template v-if="extractStatus === 'idle'">
          <el-form label-width="80px" size="small">
            <el-form-item label="压缩文件">
              <el-input :model-value="extractFileName" disabled />
            </el-form-item>
            <el-form-item label="解压目录">
              <div class="flex gap-2 w-full">
                <el-input v-model="extractTargetDir" placeholder="留空则解压到当前目录" class="flex-1" />
                <el-button size="small" @click="openExtractDirPicker">选择</el-button>
              </div>
            </el-form-item>
            <!-- 远程目录选择器 -->
            <div v-if="extractDirPickerVisible" class="extract-dir-picker">
              <div class="flex items-center gap-2 mb-2">
                <el-button size="small" :icon="ArrowLeft" @click="extractDirPickerGoUp" :disabled="extractDirPickerPath === '/'">上级</el-button>
                <span class="text-xs text-gray-500 truncate flex-1">{{ extractDirPickerPath }}</span>
                <el-button size="small" :icon="Refresh" @click="loadExtractDirPicker(extractDirPickerPath)" :loading="extractDirPickerLoading" />
              </div>
              <div class="extract-dir-list" v-loading="extractDirPickerLoading">
                <div
                  v-for="item in extractDirPickerItems"
                  :key="item.name"
                  class="extract-dir-item"
                  @click="extractDirPickerEnter(item.name)"
                >
                  <el-icon><Folder /></el-icon>
                  <span class="truncate">{{ item.name }}</span>
                </div>
                <div v-if="!extractDirPickerLoading && extractDirPickerItems.length === 0" class="text-xs text-gray-400 text-center py-3">无子目录</div>
              </div>
              <div class="flex justify-end gap-2 mt-2">
                <el-button size="small" @click="extractDirPickerVisible = false">取消</el-button>
                <el-button size="small" type="primary" @click="confirmExtractDirPicker">选择当前目录</el-button>
              </div>
            </div>
            <el-form-item label="解压后">
              <el-checkbox v-model="extractDeleteAfter">删除压缩包</el-checkbox>
            </el-form-item>
          </el-form>
        </template>
        <template v-else>
          <div class="flex items-center gap-2 mb-2">
            <span class="text-sm font-semibold">{{ extractStatus === 'running' ? '解压中...' : extractStatus === 'done' ? '解压完成' : '解压失败' }}</span>
            <el-tag :type="extractStatus === 'done' ? 'success' : extractStatus === 'error' ? 'danger' : 'warning'" size="small">
              {{ extractStatus === 'running' ? '进行中' : extractStatus === 'done' ? '成功' : '失败' }}
            </el-tag>
          </div>
          <div ref="extractLogRef" class="extract-log">
            <pre>{{ extractLog }}</pre>
          </div>
        </template>
        <template #footer>
          <template v-if="extractStatus === 'idle'">
            <el-button @click="extractDialogVisible = false">取消</el-button>
            <el-button type="primary" @click="doExtract">开始解压</el-button>
          </template>
          <template v-else>
            <el-button @click="extractDialogVisible = false" :disabled="extractStatus === 'running'">
              {{ extractStatus === 'running' ? '解压中...' : '关闭' }}
            </el-button>
          </template>
        </template>
      </el-dialog>

      <!-- SFTP 压缩弹窗 -->
      <el-dialog v-model="compressDialogVisible" title="压缩文件夹" width="560px" :close-on-click-modal="false" append-to-body @closed="compressStatus = 'idle'">
        <template v-if="compressStatus === 'idle'">
          <el-form label-width="80px" size="small">
            <el-form-item label="目标目录">
              <el-input :model-value="compressDirName" disabled />
            </el-form-item>
            <el-form-item label="压缩格式">
              <el-select v-model="compressFormat" class="w-full" @change="updateCompressOutputName">
                <el-option label="tar.gz（推荐）" value="tar.gz" />
                <el-option label="tar.bz2" value="tar.bz2" />
                <el-option label="tar.xz" value="tar.xz" />
                <el-option label="zip" value="zip" />
                <el-option label="7z" value="7z" />
              </el-select>
            </el-form-item>
            <el-form-item label="输出文件名">
              <el-input v-model="compressOutputName" placeholder="自动生成" />
            </el-form-item>
            <el-form-item label="压缩等级">
              <el-select v-model="compressLevel" class="w-full">
                <el-option label="默认" value="default" />
                <el-option label="快速（低压缩率）" value="fast" />
                <el-option label="最佳（高压缩率）" value="best" />
              </el-select>
            </el-form-item>
            <el-form-item label="压缩后">
              <el-checkbox v-model="compressDeleteAfter">删除源文件夹</el-checkbox>
            </el-form-item>
          </el-form>
        </template>
        <template v-else>
          <div class="flex items-center gap-2 mb-2">
            <span class="text-sm font-semibold">{{ compressStatus === 'running' ? '压缩中...' : compressStatus === 'done' ? '压缩完成' : '压缩失败' }}</span>
            <el-tag :type="compressStatus === 'done' ? 'success' : compressStatus === 'error' ? 'danger' : 'warning'" size="small">
              {{ compressStatus === 'running' ? '进行中' : compressStatus === 'done' ? '成功' : '失败' }}
            </el-tag>
          </div>
          <div ref="compressLogRef" class="extract-log">
            <pre>{{ compressLog }}</pre>
          </div>
        </template>
        <template #footer>
          <template v-if="compressStatus === 'idle'">
            <el-button @click="compressDialogVisible = false">取消</el-button>
            <el-button type="primary" @click="doCompress">开始压缩</el-button>
          </template>
          <template v-else>
            <el-button @click="compressDialogVisible = false" :disabled="compressStatus === 'running'">
              {{ compressStatus === 'running' ? '压缩中...' : '关闭' }}
            </el-button>
          </template>
        </template>
      </el-dialog>

      <!-- 执行预设指令参数填写弹窗 -->
      <el-dialog v-model="presetExecDialogVisible" title="填写参数" width="440px" :close-on-click-modal="false" append-to-body>
        <el-form label-position="top">
          <el-form-item v-for="(p, idx) in presetExecParams" :key="idx" :label="p.name">
            <el-input v-model="p.value" :placeholder="'请输入 ' + p.name" />
          </el-form-item>
        </el-form>
        <div class="rounded bg-slate-50 p-2 mt-2 text-xs text-gray-600 break-all">
          <strong>预览：</strong>{{ presetExecPreview }}
        </div>
        <template #footer>
          <el-button @click="presetExecDialogVisible = false">取消</el-button>
          <el-button type="primary" @click="confirmExecutePreset">执行</el-button>
        </template>
      </el-dialog>

      <!-- 新建/编辑密钥弹窗 -->
      <el-dialog v-model="privateKeyDialogVisible" :title="privateKeyForm.id ? '编辑密钥' : '新建密钥'" width="560px" :close-on-click-modal="false" append-to-body>
        <el-form label-position="top">
          <el-form-item label="密钥名称"><el-input v-model="privateKeyForm.name" placeholder="例如：pre" /></el-form-item>
          <el-form-item label="密钥内容">
            <div class="flex gap-2 mb-2">
              <el-button size="small" @click="readPrivateKeyFile">从文件导入</el-button>
              <span class="text-xs text-gray-400 leading-6">或直接粘贴密钥文本</span>
            </div>
            <el-input v-model="privateKeyForm.content" type="textarea" :rows="6" placeholder="-----BEGIN RSA PRIVATE KEY-----" />
          </el-form-item>
          <el-form-item label="密钥口令"><el-input v-model="privateKeyForm.password" show-password placeholder="可选" /></el-form-item>
        </el-form>
        <template #footer>
          <el-button @click="privateKeyDialogVisible = false">取消</el-button>
          <el-button type="primary" :loading="savingKey" @click="savePrivateKey">保存</el-button>
        </template>
      </el-dialog>

      <!-- 密钥管理面板 -->
      <el-dialog v-model="privateKeyManageVisible" title="密钥管理" width="560px" :close-on-click-modal="false" append-to-body>
        <div class="flex justify-end mb-3">
          <el-button :icon="Plus" type="primary" size="small" @click="openPrivateKeyDialog()">新建密钥</el-button>
        </div>
        <el-table :data="privateKeyList" border size="small" empty-text="暂无密钥">
          <el-table-column prop="name" label="名称" />
          <el-table-column label="创建时间" width="170">
            <template #default="scope">{{ scope.row.createdAt?.slice(0, 19).replace('T', ' ') }}</template>
          </el-table-column>
          <el-table-column label="操作" width="130">
            <template #default="scope">
              <el-button size="small" text type="primary" @click="openPrivateKeyDialog(scope.row)">编辑</el-button>
              <el-popconfirm title="确认删除？" @confirm="deletePrivateKey(scope.row.id)">
                <template #reference><el-button size="small" text type="danger">删除</el-button></template>
              </el-popconfirm>
            </template>
          </el-table-column>
        </el-table>
      </el-dialog>

      <div
        v-if="connectionContext.visible"
        class="connection-context-menu"
        :style="{ left: connectionContext.x + 'px', top: connectionContext.y + 'px' }"
        @pointerdown.stop
      >
        <button @click="editContextConnection"><span><el-icon><Edit /></el-icon></span>编辑连接</button>
        <button @click="openContextServerTransfer"><span><el-icon><SwitchButton /></el-icon></span>服务器文件互传</button>
        <button @click="createContextConnectionMcp"><span><el-icon><Plus /></el-icon></span>创建 MCP 共享</button>
        <button @click="copyConnectionHost"><span>Host</span>复制服务器 Host</button>
        <button @click="openQuickDnsDialog"><span>DNS</span>快速新增解析</button>
        <button @click="copyConnectionPassword"><span>•••</span>复制密码</button>
        <button @click="copyConnectionIp"><span>IP</span>复制 IP</button>
        <button @click="stopContextConnectionShare"><span><el-icon><Close /></el-icon></span>停止共享</button>
      </div>

      <div
        v-if="treeContext.visible"
        class="mini-sftp-context-menu tree-context-menu"
        :style="{ left: treeContext.x + 'px', top: treeContext.y + 'px' }"
        @pointerdown.stop
      >
        <button @click="editContextFolder">编辑文件夹</button>
        <button @click="createContextFolderMcp">创建 MCP 共享</button>
        <button @click="addFolderToContextFolder">创建文件夹</button>
        <button @click="addConnectionToContextFolder">添加连接</button>
        <button @click="connectContextFolder">全部连接</button>
        <button class="is-danger" @click="deleteContextFolder">删除文件夹</button>
      </div>

      <div
        v-if="miniSftpMenu.visible"
        class="mini-sftp-context-menu"
        :style="{ left: miniSftpMenu.x + 'px', top: miniSftpMenu.y + 'px' }"
        @pointerdown.stop
      >
        <template v-if="miniSftpMenu.row">
          <button v-if="miniSftpMenu.row.isDirectory" @click="runMiniSftpAction('open')">打开目录</button>
          <button v-else @click="runMiniSftpAction('edit')">编辑文件</button>
          <button v-if="isArchiveFile(miniSftpMenu.row.name)" @click="runMiniSftpAction('extract')">解压文件</button>
          <button v-if="miniSftpMenu.row.isDirectory" @click="runMiniSftpAction('compress')">压缩目录</button>
          <button @click="runMiniSftpAction('download')">下载</button>
          <button @click="runMiniSftpAction('rename')">重命名</button>
          <button class="is-danger" @click="runMiniSftpAction('delete')">删除</button>
        </template>
        <template v-else>
          <button @click="runMiniSftpAction('up')">返回上级</button>
          <button @click="runMiniSftpAction('refresh')">刷新目录</button>
          <button @click="runMiniSftpAction('path')">输入路径</button>
          <button @click="runMiniSftpAction('mkdir')">新建目录</button>
          <button @click="runMiniSftpAction('new-file')">新建文件</button>
          <button @click="runMiniSftpAction('upload')">上传文件</button>
        </template>
      </div>

      <div
        v-if="sftpViewMenu.visible"
        class="mini-sftp-context-menu sftp-view-menu"
        :style="{ left: sftpViewMenu.x + 'px', top: sftpViewMenu.y + 'px' }"
        @pointerdown.stop
      >
        <template v-if="sftpViewMenu.row">
          <button v-if="sftpViewMenu.row.isDirectory" @click="runSftpMenuAction('open')">打开目录</button>
          <button v-else-if="isImageFile(sftpViewMenu.row.name)" @click="runSftpMenuAction('preview')">预览图片</button>
          <button v-else @click="runSftpMenuAction('open-file')">打开文件</button>
          <button v-if="!sftpViewMenu.row.isDirectory" @click="runSftpMenuAction('edit')">编辑文件</button>
          <button v-if="isImageFile(sftpViewMenu.row.name)" @click="runSftpMenuAction('wallpaper')">设为壁纸</button>
          <button v-if="isArchiveFile(sftpViewMenu.row.name)" @click="runSftpMenuAction('extract')">解压文件</button>
          <button v-if="sftpViewMenu.row.isDirectory" @click="runSftpMenuAction('compress')">压缩目录</button>
          <button @click="runSftpMenuAction('download')">下载</button>
          <button @click="runSftpMenuAction('rename')">重命名</button>
          <button class="is-danger" @click="runSftpMenuAction('delete')">删除</button>
        </template>
      </div>

      <div v-if="terminalContext.visible" class="mini-sftp-context-menu" :style="{ left: terminalContext.x + 'px', top: terminalContext.y + 'px' }" @pointerdown.stop>
        <button @click="extractTerminalToCollection">提取到集合终端</button>
      </div>

      <el-dialog v-model="quickDnsVisible" title="快速新增解析" width="500px" :close-on-click-modal="false" append-to-body>
        <el-alert type="info" :closable="false" show-icon class="mb-4">
          将为服务器 {{ quickDnsProfile?.name || '' }} 创建 {{ quickDnsForm.recordType }} 记录
        </el-alert>
        <el-form label-position="top">
          <el-form-item label="DNS 账号" required>
            <el-select v-model="quickDnsForm.account" class="w-full" placeholder="请选择 DNS 账号" :loading="quickDnsLoadingAccounts" @change="loadQuickDnsDomains">
              <el-option v-for="item in quickDnsAccounts" :key="item.name" :label="item.name" :value="item.name" />
            </el-select>
          </el-form-item>
          <el-form-item label="域名" required>
            <el-select v-model="quickDnsForm.domainKey" class="w-full" placeholder="请选择域名" :loading="quickDnsLoadingDomains" :disabled="!quickDnsForm.account">
              <el-option v-for="item in quickDnsDomains" :key="item.domainId + ':' + item.domain" :label="item.domain" :value="item.domainId + ':' + item.domain" />
            </el-select>
          </el-form-item>
          <el-form-item label="Name" required>
            <el-input v-model="quickDnsForm.name" placeholder="例如：www 或 @" @keyup.enter="submitQuickDns" />
          </el-form-item>
          <div class="quick-dns-preview">
            <span>{{ quickDnsForm.recordType }}</span>
            <code>{{ quickDnsForm.value }}</code>
          </div>
        </el-form>
        <template #footer>
          <el-button @click="quickDnsVisible = false">取消</el-button>
          <el-button type="primary" :loading="quickDnsSubmitting" @click="submitQuickDns">添加解析</el-button>
        </template>
      </el-dialog>

      <!-- 传输进度浮动面板 -->
      <div v-if="transferQueue.length > 0" class="transfer-panel">
        <div class="transfer-panel-header" @click="transferPanelExpanded = !transferPanelExpanded">
          <div class="flex items-center gap-2">
            <el-icon><SwitchButton /></el-icon>
            <span class="font-semibold">传输列表</span>
            <span class="transfer-badge">{{ transferQueue.filter(t => t.status === 'running' || t.status === 'pending' || t.status === 'paused').length }}</span>
          </div>
          <div class="flex items-center gap-2">
            <el-button v-if="transferQueue.some(t => t.status === 'done' || t.status === 'error')" text size="small" @click.stop="clearFinishedTransfers">清除已完成</el-button>
            <el-icon :class="transferPanelExpanded ? 'rotate-180' : ''" class="transfer-chevron"><ArrowRight /></el-icon>
          </div>
        </div>
        <div v-show="transferPanelExpanded" class="transfer-panel-body">
          <div v-for="task in transferQueue" :key="task.id" class="transfer-item">
            <div class="transfer-item-head">
              <el-icon :class="task.type === 'upload' ? 'text-blue-500' : 'text-green-500'">
                <Upload v-if="task.type === 'upload'" /><Download v-else />
              </el-icon>
              <span class="transfer-filename">{{ task.filename }}</span>
              <span class="transfer-status" :class="'is-' + task.status">
                {{ task.status === 'pending' ? '等待中' : task.status === 'running' ? '传输中' : task.status === 'paused' ? '已暂停' : task.status === 'done' ? '完成' : '失败' }}
              </span>
              <div v-if="task.type === 'download'" class="transfer-actions">
                <el-button v-if="task.status === 'running'" text size="small" title="暂停下载" @click.stop="pauseTransferTask(task)">暂停</el-button>
                <el-button v-if="task.status === 'paused'" text size="small" type="primary" title="继续下载" @click.stop="resumeTransferTask(task)">继续</el-button>
                <el-button text size="small" type="danger" :icon="Delete" title="删除任务" aria-label="删除任务" @click.stop="removeTransferTask(task)" />
              </div>
            </div>
            <el-progress
              v-if="task.status === 'running' || task.status === 'paused' || task.status === 'done'"
              :percentage="task.total > 0 ? Math.min(100, Math.round(task.transferred / task.total * 100)) : 0"
              :stroke-width="4"
              :status="task.status === 'done' ? 'success' : task.status === 'error' ? 'exception' : ''"
            />
            <div v-if="(task.status === 'running' || task.status === 'paused') && task.total > 0" class="transfer-size-info">
              {{ formatBytes(task.transferred) }} / {{ formatBytes(task.total) }}
            </div>
            <div v-if="task.error" class="transfer-error">{{ task.error }}</div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import McpServiceManager from '../components/McpServiceManager.vue'
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { persistentStorage } from '../utils/sqliteStorage'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import Hls from 'hls.js'
import '@xterm/xterm/css/xterm.css'
import { ArrowLeft, ArrowRight, CaretRight, Close, CopyDocument, Delete, Document, DocumentAdd, Download, Edit, EditPen, Folder, FolderAdd, FolderOpened, Location, Monitor, Plus, Refresh, Search, Setting, SwitchButton, Top, Upload, VideoPlay } from '@element-plus/icons-vue'
import { formatBytes } from '../utils/devTools'
import { addDomainRecord, getAccountList, getDomainList } from '../utils/api/dns.ts'
import { useSshPlugins } from '../composables/useSshPlugins'
import PluginMarketplace from './ssh/PluginMarketplace.vue'

const { pluginList, pluginComponents, initPlugins, loadPlugin } = useSshPlugins()
const enabledPlugins = computed(() => pluginList.value.filter((p) => p.enabled))

const profiles = ref([])
const folders = ref([])
const tunnels = ref([])
const activeConnectionId = ref('')
const HISTORY_STORAGE_KEY = 'ran-pak-ssh-connection-history'
const EXPANDED_FOLDERS_STORAGE_KEY = 'ran-pak-ssh-expanded-folders'
const connectionHistory = ref([])
const connectionContext = reactive({ visible: false, x: 0, y: 0, profile: null })
const treeContext = reactive({ visible: false, x: 0, y: 0, folderId: '' })
const quickDnsVisible = ref(false)
const quickDnsProfile = ref(null)
const quickDnsAccounts = ref([])
const quickDnsDomains = ref([])
const quickDnsLoadingAccounts = ref(false)
const quickDnsLoadingDomains = ref(false)
const quickDnsSubmitting = ref(false)
const quickDnsForm = reactive({ account: '', domainKey: '', name: '', recordType: 'A', value: '' })

function closeConnectionContextMenu() {
  connectionContext.visible = false
  connectionContext.profile = null
  miniSftpMenu.visible = false
  miniSftpMenu.row = null
  sftpViewMenu.visible = false
  sftpViewMenu.row = null
  terminalContext.visible = false
  terminalContext.tab = null
  treeContext.visible = false
  treeContext.folderId = ''
}

function openConnectionContextMenu(event, profile) {
  const menuWidth = 210
  const menuHeight = 310
  closeConnectionContextMenu()
  connectionContext.profile = profile
  connectionContext.x = Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8))
  connectionContext.y = Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8))
  connectionContext.visible = true
}

function openConfigNodeContextMenu(event, node) {
  if (node.type === 'folder') {
    openTreeContextMenu(event, node)
    return
  }
  const profile = profiles.value.find((item) => item.id === node.id)
  if (profile) openConnectionContextMenu(event, profile)
}

async function copyText(text, successMessage) {
  try {
    await navigator.clipboard.writeText(String(text || ''))
    ElMessage.success(successMessage)
  } catch {
    ElMessage.error('写入剪贴板失败')
  }
}

function takeContextProfile() {
  const profile = connectionContext.profile
  closeConnectionContextMenu()
  return profile
}

function editContextConnection() {
  const profile = takeContextProfile()
  if (profile) openConnectionDialog(profile)
}

async function openContextServerTransfer() {
  const profile = takeContextProfile()
  if (!profile) return
  try {
    const response = await callSsh('openServerTransfer', { profileId: profile.id })
    if (!response?.ok) throw new Error(response?.error || '打开文件传输窗口失败')
  } catch (error) { ElMessage.error(error.message) }
}

function openTreeContextMenu(event, node) {
  if (node.type !== 'folder') return
  const menuWidth = 180
  const menuHeight = 236
  closeConnectionContextMenu()
  treeContext.folderId = node.id
  treeContext.x = Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8))
  treeContext.y = Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8))
  treeContext.visible = true
}

function takeContextFolderId() {
  const folderId = treeContext.folderId
  closeConnectionContextMenu()
  return folderId
}

function editContextFolder() {
  const folderId = takeContextFolderId()
  if (folderId) selectFolderNode(folderId)
}

function addConnectionToContextFolder() {
  const folderId = takeContextFolderId()
  if (folderId) newProfileDraft(folderId)
}

function addFolderToContextFolder() {
  const folderId = takeContextFolderId()
  if (folderId) newFolderDraft(folderId)
}

async function connectContextFolder() {
  const folderId = takeContextFolderId()
  if (!folderId) return
  const descendantIds = new Set([folderId])
  let changed = true
  while (changed) {
    changed = false
    for (const folder of folders.value) {
      if (descendantIds.has(folder.parentId) && !descendantIds.has(folder.id)) {
        descendantIds.add(folder.id)
        changed = true
      }
    }
  }
  const profileIds = profiles.value.filter((profile) => descendantIds.has(profile.folderId)).map((profile) => profile.id)
  if (!profileIds.length) return ElMessage.info('该文件夹下没有连接')
  multiSelectedProfileIds.value = new Set(profileIds)
  await connectSelectedProfiles()
}

async function deleteContextFolder() {
  const folderId = takeContextFolderId()
  if (!folderId) return
  selectFolderNode(folderId)
  await deleteSelectedFolder()
}

async function copyConnectionHost() {
  const profile = takeContextProfile()
  if (profile?.host) await copyText(profile.host, 'Host 已复制')
}

async function copyConnectionPassword() {
  const profile = takeContextProfile()
  if (!profile) return
  const response = await callSsh('copyPassword', profile.id)
  if (response?.ok) ElMessage.success('密码已复制')
  else ElMessage.error(response?.error || '复制密码失败')
}

async function copyConnectionIp() {
  const profile = takeContextProfile()
  if (!profile) return
  const response = await callSsh('resolveProfileHost', profile.id)
  if (!response?.ok) return ElMessage.error(response?.error || '解析服务器 IP 失败')
  await copyText(response.data.address, `IP ${response.data.address} 已复制`)
}

function inferDnsRecord(host) {
  const value = String(host || '').trim().replace(/^\[|\]$/g, '')
  const ipv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) && value.split('.').every((part) => Number(part) <= 255)
  if (ipv4) return { recordType: 'A', value }
  if (value.includes(':')) return { recordType: 'AAAA', value }
  return { recordType: 'CNAME', value }
}

async function openQuickDnsDialog() {
  const profile = takeContextProfile()
  if (!profile) return
  quickDnsProfile.value = profile
  Object.assign(quickDnsForm, { account: '', domainKey: '', name: '', ...inferDnsRecord(profile.host) })
  quickDnsAccounts.value = []
  quickDnsDomains.value = []
  quickDnsVisible.value = true
  quickDnsLoadingAccounts.value = true
  try {
    const response = await getAccountList()
    quickDnsAccounts.value = Array.isArray(response?.data) ? response.data : []
    if (quickDnsAccounts.value.length === 1) {
      quickDnsForm.account = quickDnsAccounts.value[0].name
      await loadQuickDnsDomains()
    }
  } finally {
    quickDnsLoadingAccounts.value = false
  }
}

async function loadQuickDnsDomains() {
  quickDnsForm.domainKey = ''
  quickDnsDomains.value = []
  if (!quickDnsForm.account) return
  quickDnsLoadingDomains.value = true
  try {
    const response = await getDomainList(quickDnsForm.account)
    quickDnsDomains.value = Array.isArray(response?.data) ? response.data : []
    if (quickDnsDomains.value.length === 1) {
      const item = quickDnsDomains.value[0]
      quickDnsForm.domainKey = `${item.domainId}:${item.domain}`
    }
  } finally {
    quickDnsLoadingDomains.value = false
  }
}

async function submitQuickDns() {
  const domain = quickDnsDomains.value.find((item) => `${item.domainId}:${item.domain}` === quickDnsForm.domainKey)
  const name = quickDnsForm.name.trim()
  if (!quickDnsForm.account) return ElMessage.warning('请选择 DNS 账号')
  if (!domain) return ElMessage.warning('请选择域名')
  if (!name) return ElMessage.warning('请输入 Name')
  quickDnsSubmitting.value = true
  try {
    const response = await addDomainRecord(quickDnsForm.account, {
      domainId: domain.domainId,
      domain: domain.domain,
      rr: name,
      record_type: quickDnsForm.recordType,
      value: quickDnsForm.value,
      line: '',
    })
    if (!response) return ElMessage.error('添加解析失败')
    ElMessage.success('解析添加成功')
    quickDnsVisible.value = false
  } finally {
    quickDnsSubmitting.value = false
  }
}

function normalizeConnectionHistory(data) {
  const seen = new Set()
  return (Array.isArray(data) ? data : []).map((entry, index) => {
    const id = typeof entry === 'object' && entry !== null ? entry.id : entry
    const rawTime = typeof entry === 'object' && entry !== null ? entry.lastConnectedAt : 0
    const parsedTime = typeof rawTime === 'number' ? rawTime : Date.parse(rawTime || '')
    return {
      id: String(id || ''),
      lastConnectedAt: Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : 0,
      legacyOrder: index,
    }
  }).filter((entry) => {
    if (!entry.id || seen.has(entry.id)) return false
    seen.add(entry.id)
    return true
  }).sort((left, right) => right.lastConnectedAt - left.lastConnectedAt || left.legacyOrder - right.legacyOrder)
    .map(({ id, lastConnectedAt }) => ({ id, lastConnectedAt }))
}

async function loadConnectionHistory() {
  let localHistory = []
  try { localHistory = normalizeConnectionHistory(JSON.parse(persistentStorage.getItem(HISTORY_STORAGE_KEY) || '[]')) } catch {}
  const res = await window.electronAPI?.ssh?.getHistory?.()
  if (res?.ok && Array.isArray(res.data)) {
    const localById = new Map(localHistory.map((entry, index) => [entry.id, { ...entry, index }]))
    return normalizeConnectionHistory(res.data).map((entry, index) => ({
      ...entry,
      lastConnectedAt: entry.lastConnectedAt || localById.get(entry.id)?.lastConnectedAt || 0,
      legacyOrder: localById.get(entry.id)?.index ?? index,
    })).sort((left, right) => right.lastConnectedAt - left.lastConnectedAt || left.legacyOrder - right.legacyOrder)
      .map(({ id, lastConnectedAt }) => ({ id, lastConnectedAt }))
  }
  return localHistory
}
function saveConnectionHistory() {
  const data = normalizeConnectionHistory(connectionHistory.value)
  connectionHistory.value = data
  persistentStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(data))
  window.electronAPI?.ssh?.saveHistory?.(data)
}
function pushConnectionHistory(profileId) {
  const id = String(profileId || '')
  connectionHistory.value = [
    { id, lastConnectedAt: Date.now() },
    ...connectionHistory.value.filter((entry) => entry.id !== id),
  ]
  saveConnectionHistory()
}
function removeConnectionHistory(profileId) {
  const id = String(profileId || '')
  connectionHistory.value = connectionHistory.value.filter((entry) => entry.id !== id)
  saveConnectionHistory()
}
const connectionDialogVisible = ref(false)
const selectedTreeType = ref('root')
const selectedTreeId = ref('')
const multiSelectedProfileIds = ref(new Set())
const batchConnecting = ref(false)
const expandedFolderIds = ref(loadExpandedFolderIds())
const saving = ref(false)
const connecting = ref(false)
const connectingId = ref('')
const disconnectingProfileIds = ref(new Set())
const terminalHost = ref(null)
const sftpDropRef = ref(null)
const sftpPreviewGridRef = ref(null)
const miniSftpRef = ref(null)
const activeTerminal = ref(null)
const mountedTerminalKey = ref('')
let terminalResizeObserver = null
let terminalResizeFrame = 0
let terminalWasAtBottom = true
let terminalFitAddon = null
let sshPageDeactivated = false
const stateByProfile = reactive({})
const profileForm = reactive(defaultProfileForm())
const folderForm = reactive(defaultFolderForm())
const dragNode = ref(null)
const dragOverTarget = ref('')
const dragInsertPos = ref('')
const sftpDragOver = ref(false)
const miniSftpDragOver = ref(false)
const miniSftpMenu = reactive({ visible: false, x: 0, y: 0, row: null })
const sftpViewMenu = reactive({ visible: false, x: 0, y: 0, row: null })
const terminalContext = reactive({ visible: false, x: 0, y: 0, tab: null })
const sftpSortField = ref('type')
const sftpSortOrder = ref('asc')
const transferQueue = ref([])
const transferPanelExpanded = ref(true)
const fileTypeIcons = reactive({})
const pendingFileTypeIcons = new Set()
const remoteFilePreviews = reactive({})
const resolvedRemotePreviews = new Set()
const pendingRemotePreviews = new Set()
const remotePreviewQueue = []
let remotePreviewWorkers = 0
let remotePreviewReorderFrame = 0
const activeRemotePreviewTasks = new Map()
const remotePreviewDirectoryByProfile = new Map()
const remotePreviewGenerationByProfile = new Map()
const remoteMedia = reactive({
  loading: false, installing: false, clearing: false, status: null, installLogs: [],
  preferences: { resolution: 'source', customHeight: 480, bitrateMode: 'source', customBitrateKbps: 1000, hlsPlayer: 'internal' },
})
const fileOpeningPath = ref('')
const remoteImportDialogVisible = ref(false)
const remoteImporting = ref(false)
const remoteImportSaving = ref(false)
const textImportDialogVisible = ref(false)
const textImportContent = ref('')
const textImportFolderId = ref('')
const textImporting = ref(false)
const privateKeyDialogVisible = ref(false)
const privateKeyManageVisible = ref(false)
const privateKeyList = ref([])
const privateKeyForm = reactive({ id: '', name: '', content: '', password: '' })
const savingKey = ref(false)
const toolbarTab = ref('quickInput')
const resettingTerminal = ref(false)
const quickInputText = ref('')
const tmuxSessions = ref([])
const tmuxLoading = ref(false)
const tmuxError = ref('')
const presetCommands = ref([])
const presetSearch = ref('')
const presetExpandedIds = ref(new Set())
const presetDialogVisible = ref(false)
const presetForm = reactive({ id: '', type: 'command', name: '', command: '', params: '', remark: '', parentId: '' })
const presetFormParams = ref([])
const newParamName = ref('')
const presetCmdInput = ref(null)
const presetExecDialogVisible = ref(false)
const presetExecParams = ref([])
const presetExecCommand = ref('')
const savingPreset = ref(false)
const dirDownloadVisible = ref(false)
const dirDownloadName = ref('')
const dirDownloadRow = ref(null)
const dirDownloadScope = ref('main')
const dirDownloadAutoExtract = ref(false)
const dirDownloadStatus = ref('confirm')
const dirDownloadStage = ref('')
const dirDownloadPercent = ref(0)
const dirDownloadError = ref('')
const dirDownloadLocalPath = ref('')
const mediaPlayerVisible = ref(false)
const mediaPreparingPath = ref('')
const mediaElementRef = ref(null)
const mediaPlayback = reactive({ token: '', hlsToken: '', itemToken: '', filename: '', url: '', streamUrl: '', transcodeUrl: '', mime: '', audioOnly: false, ffmpegAvailable: false, transcoding: false, hls: false, external: false, externalPlayer: '', message: '', items: [], currentIndex: 0, transcodeCapabilities: { audio: false, video: false }, closing: false })
let hlsPlayer = null
let hlsStatusTimer = null
const imagePreviewVisible = ref(false)
const imagePreviewPreparingPath = ref('')
const wallpaperSettingPath = ref('')
const imagePreview = reactive({ token: '', items: [], currentIndex: 0, cachedIndices: [], scope: 'main' })
let monitorTimer = null
const BANDWIDTH_MAX_POINTS = 30
const extractDialogVisible = ref(false)
const extractScope = ref('main')
const extractFileName = ref('')
const extractTargetDir = ref('')
const extractDeleteAfter = ref(false)
const extractStatus = ref('idle')
const extractLog = ref('')
const extractLogRef = ref(null)
const extractDirPickerVisible = ref(false)
const extractDirPickerPath = ref('/')
const extractDirPickerItems = ref([])
const extractDirPickerLoading = ref(false)
const compressDialogVisible = ref(false)
const compressScope = ref('main')
const compressDirName = ref('')
const compressFormat = ref('tar.gz')
const compressOutputName = ref('')
const compressLevel = ref('default')
const compressDeleteAfter = ref(false)
const compressStatus = ref('idle')
const compressLog = ref('')
const compressLogRef = ref(null)
const aiPrompt = ref('')
const aiCommandText = ref('')
const aiDescription = ref('')
const aiGenerating = ref(false)
const aiConfigured = ref(false)
const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const remoteImportSources = ref([])
const remoteImportForm = reactive(defaultRemoteImportForm())
const configSearchQuery = ref('')
let unsubscribeShellData = null
let unsubscribeTransferProgress = null
let unsubscribeCloudSync = null
let unsubscribeSftpDrop = null

const connectedProfiles = computed(() => profiles.value
  .filter((profile) => profile.status === 'connected' && !disconnectingProfileIds.value.has(profile.id))
  .sort((left, right) => {
    const leftTime = Date.parse(left.connectedAt || '') || 0
    const rightTime = Date.parse(right.connectedAt || '') || 0
    if (leftTime !== rightTime) return leftTime - rightTime
    return String(left.id).localeCompare(String(right.id))
  }))
const historyProfiles = computed(() => {
  return connectionHistory.value
    .map((entry) => {
      const profile = profiles.value.find((item) => String(item.id) === entry.id)
      return profile ? { ...profile, lastConnectedAt: entry.lastConnectedAt } : null
    })
    .filter(Boolean)
    .sort((left, right) => right.lastConnectedAt - left.lastConnectedAt)
})
const activeProfile = computed(() => profiles.value.find((profile) => profile.id === activeConnectionId.value) || null)
const activeState = computed(() => stateFor(activeConnectionId.value))
const monitorData = computed({ get: () => activeState.value.monitorData, set: (value) => { activeState.value.monitorData = value } })
const monitorLoading = computed({ get: () => activeState.value.monitorLoading, set: (value) => { activeState.value.monitorLoading = value } })
const monitorAutoRefresh = computed({ get: () => activeState.value.monitorAutoRefresh, set: (value) => { activeState.value.monitorAutoRefresh = value } })
const monitorLastTime = computed({ get: () => activeState.value.monitorLastTime, set: (value) => { activeState.value.monitorLastTime = value } })
const procSortBy = computed({ get: () => activeState.value.procSortBy, set: (value) => { activeState.value.procSortBy = value } })
const procFilter = computed({ get: () => activeState.value.procFilter, set: (value) => { activeState.value.procFilter = value } })
const portFilter = computed({ get: () => activeState.value.portFilter, set: (value) => { activeState.value.portFilter = value } })
const installingNethogs = computed({ get: () => activeState.value.installingNethogs, set: (value) => { activeState.value.installingNethogs = value } })
const bandwidthIface = computed({ get: () => activeState.value.bandwidthIface, set: (value) => { activeState.value.bandwidthIface = value } })
const bandwidthHistory = computed({ get: () => activeState.value.bandwidthHistory, set: (value) => { activeState.value.bandwidthHistory = value } })
const bandwidthPrevSnapshot = computed({ get: () => activeState.value.bandwidthPrevSnapshot, set: (value) => { activeState.value.bandwidthPrevSnapshot = value } })
const bandwidthPrevTime = computed({ get: () => activeState.value.bandwidthPrevTime, set: (value) => { activeState.value.bandwidthPrevTime = value } })
const activeTerminalTab = computed(() => activeState.value.terminals.find((tab) => tab.id === activeState.value.activeTerminalId) || null)
const activeMiniSftpTab = activeTerminalTab
const activeTunnels = computed(() => tunnels.value.filter((tunnel) => tunnel.profileId === activeConnectionId.value))
function sortRemoteItems(files = []) {
  const field = sftpSortField.value
  const asc = sftpSortOrder.value === 'asc'
  return [...files].sort((a, b) => {
    if (field === 'type') {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
    }
    if (field === 'name') {
      const cmp = a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
      return asc ? cmp : -cmp
    }
    if (field === 'size') {
      const sa = a.isDirectory ? -1 : (a.size || 0)
      const sb = b.isDirectory ? -1 : (b.size || 0)
      const cmp = sa - sb
      return asc ? cmp : -cmp
    }
    if (field === 'mtime') {
      const cmp = (a.mtime || 0) - (b.mtime || 0)
      return asc ? cmp : -cmp
    }
    return 0
  })
}
const sortedRemoteFiles = computed(() => sortRemoteItems(activeState.value.remoteFiles || []))
const sortedMiniRemoteFiles = computed(() => sortRemoteItems(activeMiniSftpTab.value?.remoteFiles || []))
const imagePreviewCurrent = computed(() => imagePreview.items[imagePreview.currentIndex] || null)
const cachedImagePreviewItems = computed(() => imagePreview.items.slice(
  Math.max(0, imagePreview.currentIndex - 5),
  Math.min(imagePreview.items.length, imagePreview.currentIndex + 6),
))
const flattenedFolders = computed(() => flattenFolders())
const selectedNodeKey = computed(() => selectedTreeType.value === 'root' ? 'root' : `${selectedTreeType.value}:${selectedTreeId.value}`)
const visibleTreeNodes = computed(() => {
  const query = configSearchQuery.value.trim()
  return query ? buildSearchVisibleTreeNodes('', 0, query) : buildVisibleTreeNodes()
})
const folderParentOptions = computed(() => flattenedFolders.value.filter((folder) => folder.id !== folderForm.id && !isFolderDescendant(folder.id, folderForm.id)))
const editorTitle = computed(() => {
  if (selectedTreeType.value === 'root') return '全部连接'
  if (selectedTreeType.value === 'folder') return folderForm.id ? '编辑文件夹' : '新建文件夹'
  return profileForm.id ? '编辑连接' : '新增连接'
})
const editorHint = computed(() => {
  if (selectedTreeType.value === 'root') return '选择左侧节点后可在右侧编辑配置。'
  if (selectedTreeType.value === 'folder') return '文件夹用于对 SSH 配置进行分组，支持多级嵌套。'
  return '连接配置保存后可直接连接，并在连接页使用终端、SFTP 和端口映射。'
})

onMounted(async () => {
  window.addEventListener('pointerdown', closeConnectionContextMenu)
  window.addEventListener('blur', closeConnectionContextMenu)
  window.addEventListener('resize', closeConnectionContextMenu)
  window.addEventListener('resize', scheduleRemotePreviewQueueReorder)
  unsubscribeShellData = window.electronAPI?.ssh?.onShellData?.((payload) => {
    const terminalKey = `${payload?.profileId || ''}:${payload?.shellId || ''}`
    if (terminalKey === mountedTerminalKey.value && activeTerminal.value) {
      const data = String(payload.data || '')
      activeTerminal.value.write(data)
      trackShellOutputPath(data, activeTerminalTab.value)
      trackAlternateScreen(data, activeTerminal.value, activeTerminalTab.value, payload.profileId)
    }
  })
  unsubscribeTransferProgress = window.electronAPI?.ssh?.onTransferProgress?.((payload) => {
    const task = transferQueue.value.find((t) => t.id === payload.transferId)
    if (task) {
      task.transferred = payload.transferred || 0
      task.total = payload.total || task.total
    }
  })
  unsubscribeCloudSync = window.electronAPI?.cloudSync?.onDataUpdated?.((payload) => {
    if (payload?.type === 'ssh_profiles') refreshAll()
    if (payload?.type === 'ssh_preset_commands') loadPresetCommands()
    if (payload?.type === 'ssh_history') loadConnectionHistory().then((d) => { connectionHistory.value = d })
  })
  unsubscribeSftpDrop = setupSftpDropListeners()
  connectionHistory.value = await loadConnectionHistory()
  await refreshAll()
  loadPresetCommands()
  checkAiConfig()
  initPlugins()
})

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', closeConnectionContextMenu)
  window.removeEventListener('blur', closeConnectionContextMenu)
  window.removeEventListener('resize', closeConnectionContextMenu)
  window.removeEventListener('resize', scheduleRemotePreviewQueueReorder)
  unsubscribeShellData?.()
  unsubscribeTransferProgress?.()
  unsubscribeCloudSync?.()
  unsubscribeSftpDrop?.()
  disposeTerminal()
  if (remotePreviewReorderFrame) cancelAnimationFrame(remotePreviewReorderFrame)
  if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null }
  closeMediaPlayback()
  closeImagePreview()
})

onActivated(async () => {
  await checkAiConfig()
  if (sshPageDeactivated) {
    sshPageDeactivated = false
    await refreshAll()
  }
  await nextTick()
  if (!activeTerminal.value || activeState.value.workTab !== 'terminal') return
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  resizeTerminalToHost(activeTerminal.value, activeTerminalTab.value, true)
  if (terminalWasAtBottom) activeTerminal.value.scrollToBottom()
  activeTerminal.value.refresh(0, activeTerminal.value.rows - 1)
})

onDeactivated(() => {
  sshPageDeactivated = true
  const buffer = activeTerminal.value?.buffer?.active
  terminalWasAtBottom = !buffer || buffer.viewportY >= buffer.baseY
  if (terminalResizeFrame) cancelAnimationFrame(terminalResizeFrame)
  terminalResizeFrame = 0
})

watch([activeConnectionId, () => activeState.value.workTab, () => activeState.value.activeTerminalId], async () => {
  if (activeState.value.workTab === 'terminal') await mountTerminal()
  else disposeTerminal()
})

watch(activeConnectionId, () => {
  remoteMedia.status = null
  remoteMedia.installLogs = []
  applyActiveMediaPreferences()
  if (activeState.value.sftpViewMode === 'preview') refreshRemoteMediaStatus()
})

watch([sftpSortField, sftpSortOrder], () => {
  if (activeState.value.sftpViewMode !== 'preview') return
  const profileId = activeConnectionId.value
  const basePath = activeState.value.remotePath
  activateRemotePreviewDirectory(profileId, basePath, true)
  loadRemotePreviews(activeState.value.remoteFiles, basePath, profileId)
})

watch(connectionDialogVisible, (visible) => {
  if (!visible) {
    configSearchQuery.value = ''
    multiSelectedProfileIds.value = new Set()
  }
})
function resetActiveBandwidth() {
  bandwidthHistory.value = []
  bandwidthPrevSnapshot.value = null
  bandwidthPrevTime.value = 0
}

function createJumpHost() {
  return { id: '', sourceMode: 'manual', sourceProfileId: '', host: '', port: 22, username: '', password: '', privateKeyName: '', privateKeyPath: '', passphrase: '' }
}

function defaultProfileForm() {
  return { id: '', name: '', folderId: '', host: '', port: 22, username: '', remark: '', password: '', privateKeyName: '', privateKeyPath: '', passphrase: '', keepaliveInterval: 15000, jumpHosts: [] }
}

function defaultFolderForm() {
  return { id: '', name: '', parentId: '' }
}

function createRemoteHeader(key = '', value = '') {
  return { id: `header-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`, enabled: true, key, value }
}

function defaultRemoteImportForm() {
  return {
    id: '',
    name: '',
    url: '',
    method: 'GET',
    folderId: '',
    headers: [createRemoteHeader('Accept', 'application/json')],
    body: '',
  }
}

function defaultConnectionState() {
  const firstId = createLocalTerminalId()
  return {
    workTab: 'terminal',
    remotePath: '',
    homePath: '',
    previousRemotePath: '',
    remoteFiles: [],
    loadingDir: false,
    sftpViewMode: 'list',
    startingTunnel: false,
    terminals: [{ id: firstId, shellId: '', title: '终端 1', remotePath: '', previousRemotePath: '', remoteFiles: [], loadingDir: false }],
    activeTerminalId: firstId,
    terminalSeq: 1,
    monitorData: null,
    monitorLoading: false,
    monitorAutoRefresh: false,
    monitorLastTime: '',
    procSortBy: 'cpu',
    procFilter: '',
    portFilter: '',
    installingNethogs: false,
    bandwidthIface: '',
    bandwidthHistory: [],
    bandwidthPrevSnapshot: null,
    bandwidthPrevTime: 0,
    tunnelForm: {
      type: 'local',
      localHost: '127.0.0.1',
      localPort: 3307,
      remoteHost: '127.0.0.1',
      remotePort: 3306,
      bindHost: '0.0.0.0',
      bindPort: 18080,
    },
  }
}

function createLocalTerminalId() {
  return `local-terminal-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

function stateFor(profileId) {
  if (!profileId) return defaultConnectionState()
  if (!stateByProfile[profileId]) stateByProfile[profileId] = defaultConnectionState()
  return stateByProfile[profileId]
}

async function callSsh(action, ...args) {
  const fn = window.electronAPI?.ssh?.[action]
  if (!fn) return { ok: false, error: 'SSH API 不可用，请在 Electron 中运行' }
  return await fn(...args)
}

const sshMcpVisible = ref(false)
const sshMcpProfileId = ref('')
const sshMcpFolderId = ref('')
const sshMcpQuickCreate = ref(false)
function openSshMcp(profileId = '', folderId = '', quickCreate = false) {
  connectionDialogVisible.value = false
  sshMcpProfileId.value = profileId
  sshMcpFolderId.value = folderId
  sshMcpQuickCreate.value = quickCreate
  sshMcpVisible.value = true
}
function copyConnectionShare() { openSshMcp(activeConnectionId.value) }
function createContextConnectionMcp() {
  const profile = takeContextProfile()
  if (profile) openSshMcp(profile.id, '', true)
}
function createContextFolderMcp() {
  const folderId = takeContextFolderId()
  if (folderId) openSshMcp('', folderId, true)
}

async function stopContextConnectionShare() {
  const profile = takeContextProfile()
  if (profile) await stopConnectionShare(profile.id)
}

async function stopConnectionShare(profileId) {
  try {
    const response = await callSsh('stopSharing', typeof profileId === 'string' ? profileId : activeConnectionId.value)
    if (!response?.ok) throw new Error(response?.error || '停止共享失败')
    ElMessage.success('当前连接的共享已停止')
  } catch (error) { ElMessage.error(error.message) }
}

async function refreshAll() {
  const response = await callSsh('listSessions')
  if (!response?.ok) {
    ElMessage.error(response?.error || '读取 SSH 状态失败')
    return
  }
  profiles.value = response.data.profiles || []
  folders.value = response.data.folders || []
  tunnels.value = response.data.tunnels || []
  if (selectedTreeType.value === 'folder' && selectedTreeId.value && !folders.value.some((folder) => folder.id === selectedTreeId.value)) selectRootNode()
  if (selectedTreeType.value === 'profile' && selectedTreeId.value && !profiles.value.some((profile) => profile.id === selectedTreeId.value)) selectRootNode()
  if (!connectedProfiles.value.some((profile) => profile.id === activeConnectionId.value)) {
    activeConnectionId.value = connectedProfiles.value[0]?.id || ''
  }
  if (activeConnectionId.value && activeState.value.workTab === 'terminal') await mountTerminal()
}

function activateConnection(profileId) {
  if (profileId === activeConnectionId.value) return
  if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null }
  activeConnectionId.value = profileId
  if (monitorAutoRefresh.value) toggleMonitorAuto(true)
}

async function openConnectionDialog(profile = null) {
  connectionDialogVisible.value = true
  configSearchQuery.value = ''
  await refreshAll()
  await loadPrivateKeys()
  if (profile?.id) selectProfileNode(profile.id)
  else selectRootNode()
}

function applyProfileToForm(profile) {
  Object.assign(profileForm, {
    id: profile.id,
    name: profile.name,
    folderId: profile.folderId || '',
    host: profile.host,
    port: profile.port,
    username: profile.username,
    remark: profile.remark || '',
    password: '',
    privateKeyName: profile.privateKeyName || '',
    privateKeyPath: profile.privateKeyPath || '',
    passphrase: '',
    keepaliveInterval: profile.keepaliveInterval || 15000,
    jumpHosts: (profile.jumpHosts || []).map((h) => ({
      id: h.id || '',
      sourceMode: h.sourceProfileId ? 'existing' : 'manual',
      sourceProfileId: h.sourceProfileId || '',
      host: h.host || '',
      port: h.port || 22,
      username: h.username || '',
      password: '',
      privateKeyName: h.privateKeyName || '',
      privateKeyPath: h.privateKeyPath || '',
      passphrase: '',
    })),
  })
}

function flattenFolders(parentId = '', depth = 0) {
  return folders.value
    .filter((folder) => (folder.parentId || '') === parentId)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    .flatMap((folder) => [
      { ...folder, depth },
      ...flattenFolders(folder.id, depth + 1),
    ])
}

function sortByOrder(a, b) {
  const orderA = a.sortOrder ?? 0
  const orderB = b.sortOrder ?? 0
  if (orderA !== orderB) return orderA - orderB
  return a.name.localeCompare(b.name, 'zh-CN')
}

function buildVisibleTreeNodes(parentId = '', depth = 0) {
  const childFolders = folders.value
    .filter((folder) => (folder.parentId || '') === parentId)
    .sort(sortByOrder)
  const childProfiles = profiles.value
    .filter((profile) => (profile.folderId || '') === parentId)
    .sort(sortByOrder)
  const nodes = []
  childFolders.forEach((folder) => {
    nodes.push({ key: `folder:${folder.id}`, type: 'folder', id: folder.id, name: folder.name, depth })
    if (expandedFolderIds.value.has(folder.id)) nodes.push(...buildVisibleTreeNodes(folder.id, depth + 1))
  })
  childProfiles.forEach((profile) => {
    nodes.push(createProfileTreeNode(profile, depth))
  })
  return nodes
}

function profileMatchesSearch(profile, query) {
  const haystack = `${profile.name} ${profile.host} ${profile.username} ${profile.port} ${profile.remark || ''}`.toLowerCase()
  return haystack.includes(query.toLowerCase())
}

function folderNameMatchesSearch(folder, query) {
  return folder.name.toLowerCase().includes(query.toLowerCase())
}

function folderHasSearchMatch(folderId, query) {
  if (profiles.value.some((profile) => (profile.folderId || '') === folderId && profileMatchesSearch(profile, query))) return true
  return folders.value
    .filter((folder) => (folder.parentId || '') === folderId)
    .some((folder) => folderNameMatchesSearch(folder, query) || folderHasSearchMatch(folder.id, query))
}

function createProfileTreeNode(profile, depth) {
  return {
    key: `profile:${profile.id}`,
    type: 'profile',
    id: profile.id,
    name: profile.name,
    username: profile.username,
    host: profile.host,
    jumpHostCount: profile.jumpHosts?.length || 0,
    depth,
  }
}

function buildSearchVisibleTreeNodes(parentId = '', depth = 0, query = '') {
  const nodes = []
  folders.value
    .filter((folder) => (folder.parentId || '') === parentId)
    .sort(sortByOrder)
    .filter((folder) => folderNameMatchesSearch(folder, query) || folderHasSearchMatch(folder.id, query))
    .forEach((folder) => {
      nodes.push({ key: `folder:${folder.id}`, type: 'folder', id: folder.id, name: folder.name, depth })
      nodes.push(...buildSearchVisibleTreeNodes(folder.id, depth + 1, query))
    })
  profiles.value
    .filter((profile) => (profile.folderId || '') === parentId)
    .sort(sortByOrder)
    .filter((profile) => profileMatchesSearch(profile, query))
    .forEach((profile) => {
      nodes.push(createProfileTreeNode(profile, depth))
    })
  return nodes
}

function isFolderDescendant(candidateId, targetId) {
  if (!candidateId || !targetId) return false
  let cursor = folders.value.find((folder) => folder.id === candidateId)
  while (cursor) {
    if ((cursor.parentId || '') === targetId) return true
    cursor = folders.value.find((folder) => folder.id === cursor.parentId)
  }
  return false
}

/** 拖拽开始：记录正在拖拽的节点 */
function onTreeDragStart(event, node) {
  dragNode.value = node
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/plain', node.key)
}

/** 拖拽结束：清除所有拖拽状态 */
function onTreeDragEnd() {
  dragNode.value = null
  dragOverTarget.value = ''
  dragInsertPos.value = ''
}

/** 拖拽经过目标节点：判断放置位置（进入文件夹 / 排在前后） */
function onTreeDragOver(event, targetNode) {
  if (!dragNode.value) return
  if (dragNode.value.key === targetNode.key) return

  const rect = event.currentTarget.getBoundingClientRect()
  const offsetY = event.clientY - rect.top
  const height = rect.height

  if (targetNode.type === 'folder' || targetNode.type === 'root') {
    if (offsetY < height * 0.25 && targetNode.type !== 'root') {
      dragOverTarget.value = ''
      dragInsertPos.value = targetNode.key + ':before'
    } else if (offsetY > height * 0.75 && targetNode.type !== 'root') {
      dragOverTarget.value = ''
      dragInsertPos.value = targetNode.key + ':after'
    } else {
      dragOverTarget.value = targetNode.key
      dragInsertPos.value = ''
    }
  } else {
    if (offsetY < height * 0.5) {
      dragOverTarget.value = ''
      dragInsertPos.value = targetNode.key + ':before'
    } else {
      dragOverTarget.value = ''
      dragInsertPos.value = targetNode.key + ':after'
    }
  }
  event.dataTransfer.dropEffect = 'move'
}

function onTreeDragLeave() {
  dragOverTarget.value = ''
  dragInsertPos.value = ''
}

/** 拖拽放下：调用后端完成节点移动 */
async function onTreeDrop(event, targetNode) {
  const source = dragNode.value
  const currentOverTarget = dragOverTarget.value
  const currentInsertPos = dragInsertPos.value
  onTreeDragEnd()
  if (!source) return
  if (source.key === targetNode.key) return

  let targetParentId = ''
  let afterId = ''
  let afterType = ''

  if (currentOverTarget === 'root' || (targetNode.type === 'root' && !currentInsertPos)) {
    targetParentId = ''
  } else if (currentOverTarget && targetNode.type === 'folder') {
    targetParentId = targetNode.id
  } else if (currentInsertPos) {
    if (targetNode.type === 'root') {
      targetParentId = ''
    } else {
      const parentId = targetNode.type === 'folder'
        ? (folders.value.find((f) => f.id === targetNode.id)?.parentId || '')
        : (profiles.value.find((p) => p.id === targetNode.id)?.folderId || '')
      targetParentId = parentId
    }
    if (currentInsertPos.endsWith(':after')) {
      afterId = targetNode.id
      afterType = targetNode.type
    }
  } else {
    targetParentId = targetNode.type === 'folder' ? targetNode.id : (profiles.value.find((p) => p.id === targetNode.id)?.folderId || '')
  }

  const response = await callSsh('moveNode', {
    type: source.type,
    id: source.id,
    targetParentId,
    afterId,
    afterType,
  })
  if (!response?.ok) {
    ElMessage.error(response?.error || '移动失败')
    return
  }
  await refreshAll()
}

function isFolderExpanded(folderId) {
  return expandedFolderIds.value.has(folderId)
}

function loadExpandedFolderIds() {
  try {
    const value = JSON.parse(persistentStorage.getItem(EXPANDED_FOLDERS_STORAGE_KEY) || '[]')
    return new Set(Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

function saveExpandedFolderIds() {
  persistentStorage.setItem(EXPANDED_FOLDERS_STORAGE_KEY, JSON.stringify([...expandedFolderIds.value]))
}

function toggleFolder(folderId) {
  const next = new Set(expandedFolderIds.value)
  if (next.has(folderId)) next.delete(folderId)
  else next.add(folderId)
  expandedFolderIds.value = next
  saveExpandedFolderIds()
}

function expandAncestors(folderId) {
  const next = new Set(expandedFolderIds.value)
  let cursor = folders.value.find((folder) => folder.id === folderId)
  while (cursor) {
    next.add(cursor.id)
    cursor = folders.value.find((folder) => folder.id === cursor.parentId)
  }
  expandedFolderIds.value = next
  saveExpandedFolderIds()
}

function defaultParentFolderId() {
  if (selectedTreeType.value === 'folder' && folderForm.id) return folderForm.id
  if (selectedTreeType.value === 'profile') return profileForm.folderId || ''
  return ''
}

function selectRootNode() {
  selectedTreeType.value = 'root'
  selectedTreeId.value = ''
}

function selectFolderNode(folderId) {
  const folder = folders.value.find((item) => item.id === folderId)
  if (!folder) {
    selectRootNode()
    return
  }
  selectedTreeType.value = 'folder'
  selectedTreeId.value = folder.id
  Object.assign(folderForm, { id: folder.id, name: folder.name, parentId: folder.parentId || '' })
  expandAncestors(folder.parentId || '')
}

function selectProfileNode(profileId) {
  const profile = profiles.value.find((item) => item.id === profileId)
  if (!profile) {
    selectRootNode()
    return
  }
  selectedTreeType.value = 'profile'
  selectedTreeId.value = profile.id
  applyProfileToForm(profile)
  expandAncestors(profile.folderId || '')
}

function selectTreeNode(node) {
  if (node.type === 'folder') selectFolderNode(node.id)
  else selectProfileNode(node.id)
}

function onConfigNodeClick(event, node) {
  if (node.type === 'folder') {
    toggleFolder(node.id)
    return
  }
  if (node.type === 'profile' && (event.ctrlKey || event.metaKey)) {
    const next = new Set(multiSelectedProfileIds.value)
    if (next.has(node.id)) next.delete(node.id)
    else next.add(node.id)
    multiSelectedProfileIds.value = next
    if (next.has(node.id)) selectProfileNode(node.id)
    return
  }
  multiSelectedProfileIds.value = new Set()
  selectTreeNode(node)
}

function newFolderDraft(parentId = null) {
  const resolvedParentId = parentId === null ? defaultParentFolderId() : parentId
  selectedTreeType.value = 'folder'
  selectedTreeId.value = ''
  Object.assign(folderForm, { ...defaultFolderForm(), parentId: resolvedParentId || '' })
  if (resolvedParentId) expandAncestors(resolvedParentId)
}

function newProfileDraft(folderId = null) {
  const resolvedFolderId = folderId === null ? defaultParentFolderId() : folderId
  selectedTreeType.value = 'profile'
  selectedTreeId.value = ''
  Object.assign(profileForm, { ...defaultProfileForm(), folderId: resolvedFolderId || '' })
  if (resolvedFolderId) expandAncestors(resolvedFolderId)
}

async function saveFolderDraft() {
  const payload = { ...folderForm, name: String(folderForm.name || '').trim(), parentId: folderForm.parentId || '' }
  if (!payload.name) {
    ElMessage.warning('请输入文件夹名称')
    return
  }
  saving.value = true
  try {
    const response = await callSsh('saveFolder', payload)
    if (!response?.ok) {
      ElMessage.error(response?.error || '保存文件夹失败')
      return
    }
    await refreshAll()
    selectFolderNode(response.data.id)
    ElMessage.success('文件夹已保存')
  } finally {
    saving.value = false
  }
}

async function deleteSelectedFolder() {
  if (!folderForm.id) return
  const targetId = folderForm.id
  const descendantIds = new Set([targetId])
  let changed = true
  while (changed) {
    changed = false
    for (const folder of folders.value) {
      if (descendantIds.has(folder.parentId) && !descendantIds.has(folder.id)) {
        descendantIds.add(folder.id)
        changed = true
      }
    }
  }
  const nestedFolderCount = descendantIds.size - 1
  const connectionCount = profiles.value.filter((profile) => descendantIds.has(profile.folderId)).length
  const nonEmpty = nestedFolderCount > 0 || connectionCount > 0
  const confirmed = await ElMessageBox.confirm(`确定删除文件夹“${folderForm.name}”？`, '删除文件夹', {
    type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消',
  }).catch(() => false)
  if (!confirmed) return
  if (nonEmpty) {
    const recursiveConfirmed = await ElMessageBox.confirm(
      `此文件夹包含 ${nestedFolderCount} 个子文件夹和 ${connectionCount} 个连接配置。继续将永久删除全部内容，并断开其中已连接的会话。`,
      '确认删除非空文件夹',
      { type: 'error', confirmButtonText: '删除文件夹及全部内容', cancelButtonText: '取消' },
    ).catch(() => false)
    if (!recursiveConfirmed) return
  }
  const parentId = folders.value.find((folder) => folder.id === targetId)?.parentId || ''
  const response = await callSsh('deleteFolder', { id: targetId, recursive: nonEmpty })
  if (!response?.ok) {
    ElMessage.error(response?.error || '删除文件夹失败')
    return
  }
  await refreshAll()
  if (parentId) selectFolderNode(parentId)
  else selectRootNode()
  ElMessage.success('文件夹已删除')
}

/** 加载密钥列表 */
async function loadPrivateKeys() {
  const res = await callSsh('listPrivateKeys')
  if (res?.ok) privateKeyList.value = res.data || []
}

/** 打开新建/编辑密钥弹窗 */
function openPrivateKeyDialog(existing = null) {
  Object.assign(privateKeyForm, {
    id: existing?.id || '',
    name: existing?.name || '',
    content: '',
    password: '',
  })
  privateKeyDialogVisible.value = true
}

/** 保存密钥 */
async function savePrivateKey() {
  if (!privateKeyForm.name.trim()) { ElMessage.warning('密钥名称不能为空'); return }
  if (!privateKeyForm.id && !privateKeyForm.content.trim()) { ElMessage.warning('密钥内容不能为空'); return }
  savingKey.value = true
  try {
    const res = await callSsh('savePrivateKey', { ...privateKeyForm })
    if (!res?.ok) { ElMessage.error(res?.error || '保存失败'); return }
    ElMessage.success('密钥已保存')
    privateKeyDialogVisible.value = false
    await loadPrivateKeys()
  } finally { savingKey.value = false }
}

/** 删除密钥 */
async function deletePrivateKey(id) {
  const res = await callSsh('deletePrivateKey', id)
  if (!res?.ok) { ElMessage.error(res?.error || '删除失败'); return }
  ElMessage.success('密钥已删除')
  await loadPrivateKeys()
}

/** 从文件读取密钥内容 */
async function readPrivateKeyFile() {
  const res = await callSsh('readPrivateKeyFile')
  if (res?.ok && res.data) privateKeyForm.content = res.data
  else if (res?.error) ElMessage.error(res.error)
}

function openRemoteImportDialog() {
  remoteImportDialogVisible.value = true
  loadRemoteImportSources()
}

function openTextImportDialog() {
  textImportContent.value = ''
  textImportFolderId.value = defaultParentFolderId()
  textImportDialogVisible.value = true
}

async function importFromFile() {
  const response = await callSsh('importProfilesFromFile', textImportFolderId.value)
  if (!response?.ok) {
    if (response?.error) ElMessage.error(response.error)
    return
  }
  if (!response.data) return
  const result = response.data
  textImportDialogVisible.value = false
  await refreshAll()
  const message = `共 ${result.total} 项：新增 ${result.created} / 更新 ${result.updated} / 跳过 ${result.skipped}`
  if (result.errors?.length) ElMessage.warning(message)
  else ElMessage.success(message)
}

async function executeTextImport() {
  if (!textImportContent.value.trim()) {
    ElMessage.warning('请输入或粘贴 JSON 内容')
    return
  }
  textImporting.value = true
  try {
    const response = await callSsh('importProfilesFromText', {
      text: textImportContent.value,
      folderId: textImportFolderId.value,
    })
    if (!response?.ok) {
      ElMessage.error(response?.error || '导入失败')
      return
    }
    const result = response.data
    textImportDialogVisible.value = false
    await refreshAll()
    const message = `共 ${result.total} 项：新增 ${result.created} / 更新 ${result.updated} / 跳过 ${result.skipped}`
    if (result.errors?.length) ElMessage.warning(message)
    else ElMessage.success(message)
  } finally {
    textImporting.value = false
  }
}

function addRemoteHeader() {
  remoteImportForm.headers.push(createRemoteHeader())
}

function removeRemoteHeader(index) {
  remoteImportForm.headers.splice(index, 1)
}

function normalizeRemoteImportPayload() {
  const url = String(remoteImportForm.url || '').trim()
  return {
    id: remoteImportForm.id || '',
    name: String(remoteImportForm.name || '').trim(),
    url,
    method: remoteImportForm.method,
    folderId: remoteImportForm.folderId || '',
    headers: remoteImportForm.headers
      .filter((header) => header.enabled && String(header.key || '').trim())
      .map((header) => ({ key: String(header.key).trim(), value: String(header.value ?? ''), enabled: true })),
    body: remoteImportForm.body,
  }
}

function applyRemoteImportSourceToForm(source = {}) {
  Object.assign(remoteImportForm, {
    ...defaultRemoteImportForm(),
    ...source,
    headers: (source.headers?.length ? source.headers : [createRemoteHeader('Accept', 'application/json')])
      .map((header) => createRemoteHeader(header.key, header.value))
      .map((header, index) => ({ ...header, enabled: source.headers?.[index]?.enabled !== false })),
  })
}

async function loadRemoteImportSources() {
  const response = await callSsh('listRemoteImportSources')
  if (!response?.ok) {
    ElMessage.error(response?.error || '读取远端导入列表失败')
    return
  }
  remoteImportSources.value = response.data || []
  if (remoteImportForm.id) {
    const current = remoteImportSources.value.find((source) => source.id === remoteImportForm.id)
    if (current) applyRemoteImportSourceToForm(current)
    else newRemoteImportSource()
  } else if (remoteImportSources.value.length > 0) {
    applyRemoteImportSourceToForm(remoteImportSources.value[0])
  } else {
    newRemoteImportSource()
  }
}

function newRemoteImportSource() {
  applyRemoteImportSourceToForm({ ...defaultRemoteImportForm(), folderId: defaultParentFolderId() })
}

function selectRemoteImportSource(source) {
  applyRemoteImportSourceToForm(source)
}

async function saveRemoteImportSource() {
  const payload = normalizeRemoteImportPayload()
  if (!payload.name) {
    ElMessage.warning('请输入远端导入名称')
    return null
  }
  if (!payload.url) {
    ElMessage.warning('请输入远端 URL')
    return null
  }
  remoteImportSaving.value = true
  try {
    const response = await callSsh('saveRemoteImportSource', payload)
    if (!response?.ok) {
      ElMessage.error(response?.error || '保存远端导入失败')
      return null
    }
    await loadRemoteImportSources()
    applyRemoteImportSourceToForm(response.data)
    ElMessage.success('远端导入配置已保存')
    return response.data
  } finally {
    remoteImportSaving.value = false
  }
}

async function deleteCurrentRemoteImportSource() {
  if (!remoteImportForm.id) return
  const confirmed = await ElMessageBox.confirm('确定删除该远端导入配置？', '删除远端导入', { type: 'warning' }).catch(() => false)
  if (!confirmed) return
  remoteImportSaving.value = true
  try {
    const response = await callSsh('deleteRemoteImportSource', remoteImportForm.id)
    if (!response?.ok) {
      ElMessage.error(response?.error || '删除远端导入失败')
      return
    }
    remoteImportSources.value = response.data || []
    if (remoteImportSources.value.length > 0) applyRemoteImportSourceToForm(remoteImportSources.value[0])
    else newRemoteImportSource()
    ElMessage.success('远端导入配置已删除')
  } finally {
    remoteImportSaving.value = false
  }
}

async function syncCurrentRemoteImportSource() {
  let sourceId = remoteImportForm.id
  if (!sourceId) {
    const saved = await saveRemoteImportSource()
    if (!saved) return
    sourceId = saved.id
  }
  await syncRemoteImportSource(sourceId)
}

async function syncRemoteImportSource(sourceId) {
  if (!sourceId) return
  remoteImporting.value = true
  try {
    const response = await callSsh('syncRemoteImportSource', sourceId)
    if (!response?.ok) {
      ElMessage.error(response?.error || '远端同步失败')
      return
    }
    const result = response.data || {}
    await refreshAll()
    await loadRemoteImportSources()
    if (remoteImportForm.folderId) expandAncestors(remoteImportForm.folderId)
    const firstProfile = result.profiles?.[0]
    if (firstProfile?.id) selectProfileNode(firstProfile.id)
    const message = `同步完成：新增 ${result.created || 0}，更新 ${result.updated || 0}，跳过 ${result.skipped || 0}`
    if (result.skipped > 0) ElMessage.warning(message)
    else ElMessage.success(message)
  } finally {
    remoteImporting.value = false
  }
}

async function saveProfile() {
  const plainProfile = JSON.parse(JSON.stringify(profileForm))
  const payload = {
    ...plainProfile,
    name: String(profileForm.name || '').trim(),
    host: String(profileForm.host || '').trim(),
    username: String(profileForm.username || '').trim(),
  }
  if (!payload.name) { ElMessage.warning('请输入连接名称'); return null }
  if (!payload.host) { ElMessage.warning('请输入服务器 Host'); return null }
  if (!payload.username) { ElMessage.warning('请输入用户名'); return null }
  for (const [index, hop] of payload.jumpHosts.entries()) {
    if (hop.sourceMode === 'existing') {
      if (!hop.sourceProfileId || hop.sourceProfileId === payload.id) {
        ElMessage.warning(`请为跳板机 ${index + 1} 选择其他已有服务器`)
        return null
      }
    } else if (!String(hop.host || '').trim() || !String(hop.username || '').trim()) {
      ElMessage.warning(`请填写跳板机 ${index + 1} 的 Host 和用户名`)
      return null
    }
  }
  saving.value = true
  try {
    const response = await callSsh('saveProfile', payload)
    if (!response?.ok) {
      ElMessage.error(response?.error || '保存失败')
      return null
    }
    await refreshAll()
    applyProfileToForm(response.data)
    selectedTreeType.value = 'profile'
    selectedTreeId.value = response.data.id
    expandAncestors(response.data.folderId || '')
    ElMessage.success('SSH 连接已保存')
    return response.data
  } catch (error) {
    ElMessage.error(error?.message || '保存 SSH 连接失败，请重启应用后重试')
    return null
  } finally {
    saving.value = false
  }
}

async function saveAndConnect() {
  const profile = await saveProfile()
  if (!profile) return
  await connectProfile(profile.id)
}

async function quickConnect(profileId) {
  await connectProfile(profileId)
}

async function connectFromDialog(profileId) {
  await connectProfile(profileId)
}

async function connectSelectedProfiles() {
  const profileIds = [...multiSelectedProfileIds.value]
  if (!profileIds.length || batchConnecting.value) return
  batchConnecting.value = true
  let successCount = 0
  try {
    for (const profileId of profileIds) {
      if (await connectProfile(profileId)) successCount += 1
    }
    if (successCount) ElMessage.success(`批量连接完成：成功 ${successCount}/${profileIds.length}`)
  } finally {
    batchConnecting.value = false
  }
}

async function connectProfile(profileId) {
  connecting.value = true
  connectingId.value = profileId
  try {
    const response = await callSsh('connect', profileId)
    if (!response?.ok) {
      ElMessage.error(response?.error || '连接失败')
      return false
    }
    activeConnectionId.value = profileId
    stateFor(profileId)
    pushConnectionHistory(profileId)
    await refreshAll()
    ElMessage.success('SSH 已连接')
    return true
  } catch (error) {
    ElMessage.error(error?.message || 'SSH 连接请求失败，请重启应用后重试')
    return false
  } finally {
    connecting.value = false
    connectingId.value = ''
  }
}

async function disconnectConnection(profileId) {
  if (disconnectingProfileIds.value.has(profileId)) return
  const wasActive = activeConnectionId.value === profileId
  disconnectingProfileIds.value = new Set([...disconnectingProfileIds.value, profileId])
  if (mountedTerminalKey.value.startsWith(`${profileId}:`)) disposeTerminal()
  clearRemotePreviewCache(profileId)
  for (const task of transferQueue.value) {
    if (task.profileId !== profileId || !['pending', 'running', 'paused'].includes(task.status)) continue
    task.cancelled = true
    task.status = 'cancelled'
  }
  if (wasActive) {
    await Promise.allSettled([closeMediaPlayback(), closeImagePreview()])
    activeConnectionId.value = connectedProfiles.value[0]?.id || ''
  }
  let response
  try {
    response = await callSsh('disconnect', profileId)
  } catch (error) {
    response = { ok: false, error: error?.message || '断开失败' }
  }
  if (!response?.ok) {
    disconnectingProfileIds.value = new Set([...disconnectingProfileIds.value].filter((id) => id !== profileId))
    if (wasActive) activeConnectionId.value = profileId
    await refreshAll()
    ElMessage.error(response?.error || '断开失败')
    return
  }
  delete stateByProfile[profileId]
  await refreshAll()
  disconnectingProfileIds.value = new Set([...disconnectingProfileIds.value].filter((id) => id !== profileId))
}

async function deleteProfile() {
  if (!profileForm.id) return
  const confirmed = await ElMessageBox.confirm('确定删除该 SSH 连接配置？', '删除连接', { type: 'warning' }).catch(() => false)
  if (!confirmed) return
  const response = await callSsh('deleteProfile', profileForm.id)
  if (!response?.ok) {
    ElMessage.error(response?.error || '删除失败')
    return
  }
  ElMessage.success('连接已删除')
  removeConnectionHistory(profileForm.id)
  Object.assign(profileForm, defaultProfileForm())
  await refreshAll()
  selectRootNode()
}

async function onWorkTabChange() {
  if (activeState.value.workTab === 'sftp' && activeState.value.remoteFiles.length === 0) await loadRemoteDir()
  if (activeState.value.workTab === 'monitor' && !monitorData.value) refreshMonitor()
  const tab = activeState.value.workTab
  if (tab.startsWith('plugin-')) {
    const pluginId = tab.slice('plugin-'.length)
    if (!pluginComponents.value[pluginId]) await loadPlugin(pluginId)
  }
}

async function pluginExec(cmd) {
  const fn = window.electronAPI?.ssh?.exec
  if (!fn) return { code: -1, stdout: '', stderr: 'SSH API not available' }
  const res = await fn(activeConnectionId.value, cmd)
  if (!res?.ok) return { code: -1, stdout: '', stderr: res?.error || '' }
  return res.data
}

const monitorParsed = computed(() => {
  const d = monitorData.value || {}
  const osLines = (d.os || '').split('\n')
  const osName = osLines.find((l) => l.startsWith('PRETTY_NAME='))?.replace('PRETTY_NAME=', '').replace(/"/g, '') || ''
  const loadParts = (d.load || '').split(' ')
  const loadValues = loadParts.slice(0, 3).map(Number).filter((n) => !isNaN(n))
  const memParts = (d.memory || '').split(/\s+/).map(Number)
  const memTotal = memParts[1] || 0
  const memUsed = memParts[2] || 0
  const swapParts = (d.swap || '').split(/\s+/).map(Number)
  const swapTotal = swapParts[1] || 0
  const swapUsed = swapParts[2] || 0
  const cpuCount = parseInt(d.cpu) || 1
  const uptimeRaw = (d.uptime || '').replace(/^.*up\s+/, '').replace(/,\s*\d+ user.*$/, '').trim()
  const diskLines = (d.disk || '').split('\n').filter(Boolean)
  const disks = diskLines.map((line) => {
    const p = line.split(/\s+/)
    const total = parseInt(p[1]) || 0
    const used = parseInt(p[2]) || 0
    return { fs: p[0], total, used, available: parseInt(p[3]) || 0, percent: total > 0 ? Math.round(used / total * 100) : 0, mount: p[5] || '' }
  })
  const netLines = (d.netTraffic || '').split('\n').filter(Boolean)
  const netInterfaces = netLines.map((line) => {
    const m = line.trim().match(/^(\S+):\s*(.*)$/)
    if (!m) return null
    const nums = m[2].split(/\s+/).map(Number)
    return { name: m[1], rx: nums[0] || 0, tx: nums[8] || 0 }
  }).filter((n) => n && n.name !== 'lo')
  const procLines = (d.topProcesses || '').split('\n').filter(Boolean)
  const processBandwidth = new Map()
  for (const line of (d.processBandwidth || '').split('\n').filter(Boolean)) {
    // nethogs trace mode: program/pid/uid sent_kb_s received_kb_s
    const match = line.trim().match(/^(.+)\/(\d+)\/(\d+)\s+([\d.]+)\s+([\d.]+)$/)
    if (!match) continue
    const pid = match[2]
    // 多次采样时保留最新一帧，避免把不同时间点的速率累加。
    processBandwidth.set(pid, { tx: (Number(match[4]) || 0) * 1024, rx: (Number(match[5]) || 0) * 1024 })
  }
  const processes = procLines.slice(1).map((line) => {
    const p = line.split(/\s+/)
    const bandwidth = processBandwidth.get(p[1])
    return { user: p[0], pid: p[1], cpu: p[2], mem: p[3], command: p.slice(10).join(' '), netRx: bandwidth?.rx ?? null, netTx: bandwidth?.tx ?? null }
  })
  const processOwners = new Map()
  for (const line of (d.processOwners || '').split('\n').filter(Boolean)) {
    const match = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/)
    if (match) processOwners.set(match[1], { user: match[2], command: match[3] })
  }
  const listeningPorts = (d.listeningPorts || '').split('\n').filter(Boolean).map((line) => {
    const match = line.trim().match(/^(tcp|udp)\S*\s+\S+\s+\d+\s+\d+\s+(\S+)\s+\S+(?:\s+(.*))?$/i)
    if (!match) return null
    const local = match[2]
    const separator = local.lastIndexOf(':')
    if (separator < 0) return null
    const processText = match[3] || ''
    const processMatch = processText.match(/\("([^"]+)",pid=(\d+)/)
    const pid = processMatch?.[2] || ''
    const owner = processOwners.get(pid)
    return {
      protocol: match[1].toUpperCase(),
      address: local.slice(0, separator).replace(/^\[|\]$/g, '') || '*',
      port: Number(local.slice(separator + 1)) || local.slice(separator + 1),
      pid,
      user: owner?.user || '-',
      application: processMatch?.[1] || owner?.command || '-',
      netRx: processBandwidth.get(pid)?.rx ?? null,
      netTx: processBandwidth.get(pid)?.tx ?? null,
    }
  }).filter(Boolean).sort((a, b) => Number(a.port) - Number(b.port) || a.protocol.localeCompare(b.protocol))
  const gpuLines = (d.gpu || '').split('\n').filter(Boolean)
  const gpus = gpuLines.map((line) => {
    const p = line.split(',').map((s) => s.trim())
    if (p.length < 8) return null
    const index = Number(p[0])
    const name = p[1]
    const memTotal = Number(p[4])
    // nvidia-smi 在驱动短暂不可用时可能输出 [N/A] 或不完整行；
    // 这些行之前会被 parseFloat(... ) || 0 转成一张全为 0 的假 GPU 卡片。
    if (!Number.isInteger(index) || index < 0 || !name || /^\[?N\/A\]?$/i.test(name) || !Number.isFinite(memTotal) || memTotal <= 0) return null
    return {
      index, name,
      gpuUtil: parseFloat(p[2]) || 0,
      memUtil: parseFloat(p[3]) || 0,
      memTotal,
      memUsed: parseFloat(p[5]) || 0,
      memFree: parseFloat(p[6]) || 0,
      temp: parseFloat(p[7]) || 0,
      powerDraw: parseFloat(p[8]) || 0,
      powerLimit: parseFloat(p[9]) || 0,
      fanSpeed: p[10] || '',
      driverVersion: p[11] || '',
    }
  }).filter((gpu, index, list) => gpu && list.findIndex((item) => item?.index === gpu.index) === index)
  const blkLines = (d.blockDevices || '').split('\n').filter(Boolean)
  const blkAll = blkLines.map((line) => {
    const obj = {}
    for (const m of line.matchAll(/(\w+)="([^"]*)"/g)) obj[m[1]] = m[2]
    return obj
  }).filter((b) => b.NAME)
  const physicalDisks = blkAll.filter((b) => b.TYPE === 'disk').map((disk) => {
    const size = parseInt(disk.SIZE) || 0
    const isHDD = disk.ROTA === '1'
    const parts = blkAll.filter((b) => b.TYPE === 'part' && b.NAME.startsWith(disk.NAME) && b.NAME !== disk.NAME)
    const usedByDf = disks.filter((d) => parts.some((p) => d.fs.includes(p.NAME)))
    const usedBytes = usedByDf.reduce((sum, d) => sum + d.used, 0)
    const totalMounted = usedByDf.reduce((sum, d) => sum + d.total, 0)
    return {
      name: disk.NAME,
      model: (disk.MODEL || '').trim(),
      serial: (disk.SERIAL || '').trim(),
      size,
      type: isHDD ? 'HDD' : 'SSD',
      partitions: parts.map((p) => {
        const pSize = parseInt(p.SIZE) || 0
        const dfMatch = disks.find((d) => d.fs.includes(p.NAME))
        return {
          name: p.NAME,
          size: pSize,
          fstype: p.FSTYPE || '',
          mount: p.MOUNTPOINT || '',
          used: dfMatch?.used || 0,
          total: dfMatch?.total || pSize,
          percent: dfMatch?.percent || 0,
        }
      }),
      usedBytes,
      totalMounted,
      percent: totalMounted > 0 ? Math.round(usedBytes / totalMounted * 100) : 0,
    }
  })
  const diskIoLines = (d.diskIo || '').split('\n').filter(Boolean)
  const diskIoMap = {}
  for (const line of diskIoLines) {
    const p = line.trim().split(/\s+/)
    if (p.length < 14) continue
    const devName = p[2]
    diskIoMap[devName] = { readSectors: parseInt(p[5]) || 0, writeSectors: parseInt(p[9]) || 0, ioMs: parseInt(p[12]) || 0 }
  }
  for (const pd of physicalDisks) {
    const io = diskIoMap[pd.name]
    if (io) {
      pd.readBytes = io.readSectors * 512
      pd.writeBytes = io.writeSectors * 512
      pd.ioMs = io.ioMs
    }
  }
  return {
    hostname: (d.hostname || '').trim(),
    osName,
    kernel: (d.kernel || '').trim(),
    arch: (d.arch || '').trim(),
    uptime: uptimeRaw,
    cpuModel: (d.cpuModel || '').trim(),
    cpuCount,
    loadAvg: loadValues.map((v) => v.toFixed(2)).join(' / '),
    loadValues,
    memTotal, memUsed,
    memPercent: memTotal > 0 ? Math.round(memUsed / memTotal * 100) : 0,
    swapTotal, swapUsed,
    swapPercent: swapTotal > 0 ? Math.round(swapUsed / swapTotal * 100) : 0,
    disks, netInterfaces, processes, listeningPorts, gpus, physicalDisks,
    nethogsAvailable: String(d.nethogsAvailable || '').trim() === '1',
  }
})

async function refreshMonitor() {
  const profileId = activeConnectionId.value
  if (!profileId) return
  const targetState = stateFor(profileId)
  targetState.monitorLoading = true
  try {
    const res = await callSsh('serverStats', profileId)
    if (!res?.ok) { ElMessage.error(res?.error || '获取状态失败'); return }
    targetState.monitorData = res.data
    targetState.monitorLastTime = new Date().toLocaleTimeString()
    // 仅在请求对应的服务器仍处于当前页时更新依赖解析结果的带宽采样，
    // 避免切换期间完成的异步请求写入另一台服务器的状态。
    if (activeConnectionId.value === profileId) nextTick(() => updateBandwidth(monitorParsed.value.netInterfaces))
  } catch { ElMessage.error('获取服务器状态异常') }
  finally { targetState.monitorLoading = false }
}

function toggleMonitorAuto(val) {
  if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null }
  if (val) {
    refreshMonitor()
    monitorTimer = setInterval(() => {
      if (activeState.value.workTab === 'monitor') refreshMonitor()
    }, 5000)
  }
}

const filteredProcesses = computed(() => {
  let list = monitorParsed.value.processes || []
  const q = procFilter.value.trim().toLowerCase()
  if (q) list = list.filter((p) => p.user.toLowerCase().includes(q) || p.pid.includes(q) || p.command.toLowerCase().includes(q))
  const key = procSortBy.value === 'mem' ? 'mem' : 'cpu'
  return [...list].sort((a, b) => parseFloat(b[key]) - parseFloat(a[key]))
})

const filteredListeningPorts = computed(() => {
  const q = portFilter.value.trim().toLowerCase()
  const list = monitorParsed.value.listeningPorts || []
  if (!q) return list
  return list.filter((item) => [item.protocol, item.address, item.port, item.user, item.pid, item.application]
    .some((value) => String(value || '').toLowerCase().includes(q)))
})

async function killProcess(pid) {
  if (!activeConnectionId.value) return
  try {
    const res = await callSsh('killProcess', activeConnectionId.value, Number(pid))
    if (!res?.ok) { ElMessage.error(res?.error || '结束进程失败'); return }
    ElMessage.success(`进程 ${pid} 已终止`)
    await refreshMonitor()
  } catch (e) { ElMessage.error(e?.message || '结束进程异常') }
}

async function installNethogs() {
  if (!activeConnectionId.value || installingNethogs.value) return
  installingNethogs.value = true
  const command = `
set -e
if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo -n"; fi
if command -v apt-get >/dev/null 2>&1; then
  $SUDO apt-get update && $SUDO apt-get install -y nethogs
elif command -v dnf >/dev/null 2>&1; then
  $SUDO dnf install -y nethogs
elif command -v yum >/dev/null 2>&1; then
  $SUDO yum install -y nethogs
elif command -v pacman >/dev/null 2>&1; then
  $SUDO pacman -Sy --noconfirm nethogs
elif command -v zypper >/dev/null 2>&1; then
  $SUDO zypper --non-interactive install nethogs
elif command -v apk >/dev/null 2>&1; then
  $SUDO apk add nethogs
else
  echo "未找到受支持的包管理器" >&2
  exit 127
fi
command -v nethogs >/dev/null 2>&1
`.trim()
  try {
    const response = await callSsh('exec', activeConnectionId.value, command)
    if (!response?.ok || response.data?.code !== 0) {
      const detail = response?.error || response?.data?.stderr || response?.data?.stdout || '安装失败'
      ElMessage.error(/password|sudo/i.test(detail) ? '安装需要 sudo 密码，请在终端中手动安装 nethogs' : detail)
      return
    }
    ElMessage.success('nethogs 安装成功')
    await refreshMonitor()
  } catch (error) {
    ElMessage.error(error?.message || '安装 nethogs 异常')
  } finally {
    installingNethogs.value = false
  }
}

function formatBytesPerSec(bps) {
  return formatBytes(bps) + '/s'
}

function formatProcessBandwidth(value) {
  return Number.isFinite(value) ? formatBytesPerSec(value) : '—'
}

const bandwidthCurrent = computed(() => bandwidthHistory.value.length ? bandwidthHistory.value[bandwidthHistory.value.length - 1] : null)
const bandwidthChartPoints = computed(() => {
  const missing = Math.max(0, BANDWIDTH_MAX_POINTS - bandwidthHistory.value.length)
  return [...Array.from({ length: missing }, () => ({ rx: 0, tx: 0, time: '' })), ...bandwidthHistory.value]
})
const bandwidthMax = computed(() => {
  let max = 1024
  for (const p of bandwidthHistory.value) { max = Math.max(max, p.rx, p.tx) }
  return max
})
function bandwidthBarHeight(value) {
  return bandwidthMax.value > 0 ? Math.max(1, Math.round(value / bandwidthMax.value * 100)) : 0
}

function updateBandwidth(netInterfaces) {
  const now = Date.now()
  const snapshot = {}
  for (const iface of netInterfaces) snapshot[iface.name] = { rx: iface.rx, tx: iface.tx }
  if (!bandwidthIface.value && netInterfaces.length) bandwidthIface.value = netInterfaces[0].name
  const prev = bandwidthPrevSnapshot.value
  const elapsed = (now - bandwidthPrevTime.value) / 1000
  if (prev && elapsed > 0 && bandwidthIface.value) {
    const ifName = bandwidthIface.value
    const prevIf = prev[ifName]
    const curIf = snapshot[ifName]
    if (prevIf && curIf) {
      const rxDiff = Math.max(0, curIf.rx - prevIf.rx)
      const txDiff = Math.max(0, curIf.tx - prevIf.tx)
      bandwidthHistory.value.push({
        rx: Math.round(rxDiff / elapsed),
        tx: Math.round(txDiff / elapsed),
        time: new Date().toLocaleTimeString(),
      })
      if (bandwidthHistory.value.length > BANDWIDTH_MAX_POINTS) bandwidthHistory.value.shift()
    }
  }
  bandwidthPrevSnapshot.value = snapshot
  bandwidthPrevTime.value = now
}

function addTerminalTab() {
  const state = activeState.value
  state.terminalSeq += 1
  const id = createLocalTerminalId()
  state.terminals.push({ id, shellId: '', title: `终端 ${state.terminalSeq}`, remotePath: state.homePath || '', previousRemotePath: '', remoteFiles: [], loadingDir: false })
  state.activeTerminalId = id
  loadRemoteDir(state.homePath || '.', { terminalId: id, silent: true })
}

function activateTerminal(id) {
  activeState.value.activeTerminalId = id
  const tab = activeState.value.terminals.find((item) => item.id === id)
  loadRemoteDir(tab?.remotePath || activeState.value.homePath || '.', { terminalId: id, silent: true })
}

function openTerminalContextMenu(event, tab) {
  terminalContext.tab = tab
  terminalContext.x = Math.max(8, Math.min(event.clientX, window.innerWidth - 184))
  terminalContext.y = Math.max(8, Math.min(event.clientY, window.innerHeight - 52))
  terminalContext.visible = true
}

async function extractTerminalToCollection() {
  const tab = terminalContext.tab
  terminalContext.visible = false
  terminalContext.tab = null
  if (!tab?.shellId) return ElMessage.warning('请先打开该终端，使 Shell 完成启动')
  const response = await callSsh('addToCollectionTerminal', {
    profileId: activeConnectionId.value, shellId: tab.shellId, title: tab.title, profileName: activeProfile.value?.name || '',
  })
  if (!response?.ok) ElMessage.error(response?.error || '加入集合终端失败')
}

async function closeTerminalTab(id) {
  const state = activeState.value
  const target = state.terminals.find((tab) => tab.id === id)
  if (target?.shellId) await callSsh('stopShell', { profileId: activeConnectionId.value, shellId: target.shellId })
  const index = state.terminals.findIndex((tab) => tab.id === id)
  if (index >= 0) state.terminals.splice(index, 1)
  if (state.terminals.length === 0) {
    const nextId = createLocalTerminalId()
    state.terminals.push({ id: nextId, shellId: '', title: '终端 1', remotePath: state.homePath || '', previousRemotePath: '', remoteFiles: [], loadingDir: false })
    state.terminalSeq = 1
  }
  if (state.activeTerminalId === id) {
    state.activeTerminalId = state.terminals[Math.max(0, index - 1)]?.id || state.terminals[0].id
    const nextTab = state.terminals.find((tab) => tab.id === state.activeTerminalId)
    loadRemoteDir(nextTab?.remotePath || state.homePath || '.', { terminalId: nextTab?.id, silent: true })
  }
}

function disposeTerminal() {
  terminalResizeObserver?.disconnect()
  terminalResizeObserver = null
  if (terminalResizeFrame) cancelAnimationFrame(terminalResizeFrame)
  terminalResizeFrame = 0
  activeTerminal.value?.dispose()
  activeTerminal.value = null
  terminalFitAddon = null
  mountedTerminalKey.value = ''
}

function resizeTerminalToHost(terminal = activeTerminal.value, terminalTab = activeTerminalTab.value, notifyRemote = false) {
  const host = terminalHost.value
  if (!terminal || !terminalFitAddon || !host || !host.isConnected || host.clientWidth < 100 || host.clientHeight < 80) return false
  const dimensions = terminalFitAddon.proposeDimensions()
  if (!dimensions?.cols || !dimensions?.rows) return false
  const cols = Math.max(20, dimensions.cols)
  const rows = Math.max(5, dimensions.rows)
  if (terminal.cols === cols && terminal.rows === rows) return false
  terminal.resize(cols, rows)
  if (notifyRemote && terminalTab?.shellId) {
    callSsh('resizeShell', { profileId: activeConnectionId.value, shellId: terminalTab.shellId, cols, rows })
  }
  return true
}

function scheduleTerminalResize() {
  if (terminalResizeFrame) cancelAnimationFrame(terminalResizeFrame)
  terminalResizeFrame = requestAnimationFrame(() => {
    terminalResizeFrame = requestAnimationFrame(() => {
      terminalResizeFrame = 0
      const terminal = activeTerminal.value
      if (!terminal || !resizeTerminalToHost(terminal, activeTerminalTab.value, true)) return
      terminal.refresh(0, terminal.rows - 1)
    })
  })
}

function resolveShellCdPath(rawTarget, state, terminalTab) {
  let target = String(rawTarget || '').trim()
  if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
    target = target.slice(1, -1)
  }
  target = target.replace(/\\ /g, ' ')
  if (!target || target === '~' || target === '$HOME' || target === '${HOME}') return state.homePath || '.'
  if (target === '-') return terminalTab?.previousRemotePath || terminalTab?.remotePath || state.homePath || '.'
  if (target.startsWith('~/')) return joinRemote(state.homePath || terminalTab?.remotePath || '/', target.slice(2))
  if (target.startsWith('/')) return normalizeRemotePath(target)
  return normalizeRemotePath(joinRemote(terminalTab?.remotePath || state.homePath || '/', target))
}

function trackShellInput(data, state, terminalTab, buffer) {
  let next = buffer
  for (const char of String(data || '')) {
    if (char === '\u007f' || char === '\b') next = next.slice(0, -1)
    else if (char === '\r' || char === '\n') {
      const command = next.trim()
      next = ''
      const match = command.match(/^\s*cd(?:\s+--)?(?:\s+(.+?))?\s*$/)
      if (match) {
        const target = resolveShellCdPath(match[1], state, terminalTab)
        window.setTimeout(() => loadRemoteDir(target, { terminalId: terminalTab?.id, silent: true }), 160)
      }
    } else if (char === '\u0015') next = ''
    else if (char >= ' ' && char !== '\u007f') next += char
  }
  return next.slice(-2048)
}

function followOscWorkingDirectory(data, terminalTab) {
  try {
    const url = new URL(String(data || ''))
    if (url.protocol !== 'file:' || !url.pathname) return true
    const target = decodeURIComponent(url.pathname)
    window.setTimeout(() => loadRemoteDir(target, { terminalId: terminalTab?.id, silent: true }), 40)
  } catch { /* 部分 Shell 会发送非标准 OSC 7，忽略即可 */ }
  return true
}

function stripTerminalControlSequences(value) {
  return String(value || '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '')
    .replace(/\r/g, '')
}

function trackShellOutputPath(data, terminalTab) {
  if (!terminalTab) return
  terminalTab.cwdOutputBuffer = `${terminalTab.cwdOutputBuffer || ''}${stripTerminalControlSequences(data)}`.slice(-4096)
  const lines = terminalTab.cwdOutputBuffer.split('\n')
  const tail = lines.slice(-3).join('\n')
  const patterns = [
    /(?:^|\n)[^@\s\n]+@[^:\s\n]+:((?:~|\/)[^\n]*?)[#$>]\s*$/,
    /(?:^|\n)\[[^@\s\n]+@[^\s\]\n]+\s+((?:~|\/)[^\]\n]*?)\][#$>]\s*$/,
  ]
  const match = patterns.map((pattern) => tail.match(pattern)).find(Boolean)
  if (!match?.[1]) return
  const state = stateFor(activeConnectionId.value)
  const target = resolveShellCdPath(match[1].trim(), state, terminalTab)
  if (!target || normalizeRemotePath(target) === normalizeRemotePath(terminalTab.remotePath)) return
  clearTimeout(terminalTab.cwdFollowTimer)
  terminalTab.cwdFollowTimer = window.setTimeout(() => loadRemoteDir(target, { terminalId: terminalTab.id, silent: true }), 80)
}

function trackAlternateScreen(data, terminal, terminalTab, profileId) {
  if (!terminal || !terminalTab) return
  terminalTab.modeOutputBuffer = `${terminalTab.modeOutputBuffer || ''}${String(data || '')}`.slice(-64)
  if (!/\x1b\[\?(?:47|1047|1049)[hl]/.test(terminalTab.modeOutputBuffer)) return
  terminalTab.modeOutputBuffer = ''
  clearTimeout(terminalTab.modeSyncTimer)
  terminalTab.modeSyncTimer = window.setTimeout(async () => {
    if (activeTerminal.value !== terminal || activeTerminalTab.value?.id !== terminalTab.id) return
    await nextTick()
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    if (activeTerminal.value !== terminal) return
    resizeTerminalToHost(terminal, terminalTab)
    if (profileId && terminalTab.shellId) {
      await callSsh('resizeShell', {
        profileId,
        shellId: terminalTab.shellId,
        cols: terminal.cols,
        rows: terminal.rows,
      })
    }
    terminal.refresh(0, terminal.rows - 1)
    terminal.focus()
  }, 60)
}

async function mountTerminal() {
  await nextTick()
  const terminalTab = activeTerminalTab.value
  if (!activeConnectionId.value || !terminalTab || !terminalHost.value) return
  const targetKey = `${activeConnectionId.value}:${terminalTab.shellId || terminalTab.id}`
  if (mountedTerminalKey.value === targetKey && activeTerminal.value) return
  disposeTerminal()
  await nextTick()
  if (!terminalHost.value) return
  const terminal = new Terminal({
    cursorBlink: true,
    fontFamily: 'Consolas, "Cascadia Mono", "Liberation Mono", monospace',
    fontSize: 13,
    rows: 28,
    cols: 110,
    theme: { background: '#0f172a', foreground: '#e5e7eb', cursor: '#f8fafc' },
  })
  terminalFitAddon = new FitAddon()
  terminal.loadAddon(terminalFitAddon)
  terminal.parser.registerOscHandler(7, (data) => followOscWorkingDirectory(data, terminalTab))
  terminal.open(terminalHost.value)
  resizeTerminalToHost(terminal, terminalTab)
  terminal.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'C') {
      const sel = terminal.getSelection()
      if (sel) navigator.clipboard.writeText(sel)
      return false
    }
    return true
  })
  terminal.focus()
  activeTerminal.value = terminal
  terminalResizeObserver = new ResizeObserver(scheduleTerminalResize)
  terminalResizeObserver.observe(terminalHost.value)
  const response = await callSsh('startShell', { profileId: activeConnectionId.value, shellId: terminalTab.shellId, rows: terminal.rows, cols: terminal.cols })
  if (!response?.ok) {
    terminal.write(`\r\n${response?.error || 'Shell 启动失败'}\r\n`)
    return
  }
  terminalTab.shellId = response.data.shellId
  mountedTerminalKey.value = `${activeConnectionId.value}:${terminalTab.shellId}`
  const shellProfileId = activeConnectionId.value
  const shellState = stateFor(shellProfileId)
  let shellInputBuffer = ''
  terminal.onData((data) => {
    shellInputBuffer = trackShellInput(data, shellState, terminalTab, shellInputBuffer)
    callSsh('writeShell', { profileId: shellProfileId, shellId: terminalTab.shellId, data })
  })
  if (response.data?.buffer) terminal.write(response.data.buffer)
  if (!terminalTab.remotePath) loadRemoteDir('.', { terminalId: terminalTab.id, silent: true })
}

async function restartShell() {
  const tab = activeTerminalTab.value
  if (!activeConnectionId.value || !tab) return
  const profileId = activeConnectionId.value
  const reconnectResponse = await callSsh('connect', profileId)
  if (!reconnectResponse?.ok) {
    ElMessage.error(reconnectResponse?.error || 'SSH 重连失败')
    return
  }
  if (tab.shellId) await callSsh('stopShell', { profileId, shellId: tab.shellId })
  tab.shellId = ''
  disposeTerminal()
  await mountTerminal()
}

async function resetTerminalDisplay() {
  if (resettingTerminal.value) return
  const host = terminalHost.value
  const terminal = activeTerminal.value
  const terminalTab = activeTerminalTab.value
  const profileId = activeConnectionId.value
  if (!host || !terminal) return

  resettingTerminal.value = true
  try {
    const activeElement = terminal.element
    const roots = [...host.querySelectorAll(':scope > .xterm')]
    for (const element of roots) {
      if (element !== activeElement) element.remove()
    }
    for (const element of [...host.children]) {
      if (element !== activeElement) element.remove()
    }

    const structureInvalid = !activeElement
      || !host.contains(activeElement)
      || !activeElement.querySelector('.xterm-screen')
      || !activeElement.querySelector('.xterm-viewport')

    if (structureInvalid) {
      disposeTerminal()
      host.replaceChildren()
      await mountTerminal()
      return
    }

    await nextTick()
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    if (activeTerminal.value !== terminal) return
    resizeTerminalToHost(terminal, terminalTab)
    if (profileId && terminalTab?.shellId) {
      await callSsh('resizeShell', {
        profileId,
        shellId: terminalTab.shellId,
        cols: terminal.cols,
        rows: terminal.rows,
      })
    }
    terminal.refresh(0, terminal.rows - 1)
    terminal.scrollToBottom()
    terminal.focus()
  } finally {
    resettingTerminal.value = false
  }
}

async function clearTerminal() {
  const terminal = activeTerminal.value
  const terminalTab = activeTerminalTab.value
  const profileId = activeConnectionId.value
  if (!terminal) return

  terminal.clear()
  await nextTick()
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  if (activeTerminal.value !== terminal) return

  resizeTerminalToHost(terminal, terminalTab)
  if (profileId && terminalTab?.shellId) {
    await callSsh('resizeShell', {
      profileId,
      shellId: terminalTab.shellId,
      cols: terminal.cols,
      rows: terminal.rows,
    })
  }
  terminal.refresh(0, terminal.rows - 1)
  terminal.scrollToBottom()
  terminal.focus()
}

/** 向当前终端发送数据 */
function writeToTerminal(text) {
  const tab = activeTerminalTab.value
  if (!activeConnectionId.value || !tab?.shellId) { ElMessage.warning('请先连接 SSH'); return false }
  trackShellInput(text, activeState.value, tab, '')
  callSsh('writeShell', { profileId: activeConnectionId.value, shellId: tab.shellId, data: text })
  return true
}

function followSftpPathInTerminal() {
  const remotePath = String(sftpScopePath('mini') || '').trim()
  if (!remotePath) return ElMessage.warning('当前 SFTP 路径不可用')
  const escapedPath = remotePath.replace(/'/g, `'"'"'`)
  if (writeToTerminal(`cd '${escapedPath}'\r`)) {
    activeTerminal.value?.focus()
  }
}

async function copyRemotePath(scope = 'main') {
  const remotePath = String(sftpScopePath(scope) || '/').trim() || '/'
  await copyText(remotePath, '远程路径已复制')
}

/** 快捷输入：发送内容到终端 */
function sendQuickInput() {
  if (!quickInputText.value.trim()) return
  let text = quickInputText.value
  if (!text.endsWith('\n')) text += '\n'
  if (writeToTerminal(text)) quickInputText.value = ''
}

function onToolbarTabChange(tabName) {
  if (tabName === 'tmux') loadTmuxSessions()
}

async function loadTmuxSessions() {
  if (!activeConnectionId.value || tmuxLoading.value) return
  tmuxLoading.value = true
  tmuxError.value = ''
  try {
    const command = "command -v tmux >/dev/null 2>&1 || { echo '__RANPAK_TMUX_MISSING__' >&2; exit 127; }; tmux list-sessions -F '#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created_string}'"
    const response = await callSsh('exec', activeConnectionId.value, command)
    if (!response?.ok) {
      tmuxError.value = response?.error || '获取 tmux 会话失败'
      return
    }
    const result = response.data || {}
    if (result.code === 127 || String(result.stderr || '').includes('__RANPAK_TMUX_MISSING__')) {
      tmuxError.value = '当前服务器未安装 tmux'
      tmuxSessions.value = []
      return
    }
    const stderr = String(result.stderr || '')
    if (result.code !== 0 && !/no server running|no sessions/i.test(stderr)) {
      tmuxError.value = stderr.trim() || `获取 tmux 会话失败（退出码 ${result.code}）`
      return
    }
    tmuxSessions.value = String(result.stdout || '').split(/\r?\n/).filter(Boolean).map((line) => {
      const [name, windows, attached, created] = line.split('\t')
      return { name, windows: Number(windows) || 0, attached: Number(attached) || 0, created: created || '' }
    })
  } finally {
    tmuxLoading.value = false
  }
}

async function createTmuxSession() {
  const result = await ElMessageBox.prompt('请输入 tmux 会话名称', '新建 tmux 会话', {
    inputPlaceholder: '例如 deploy',
    inputPattern: /^[A-Za-z0-9_.-]+$/,
    inputErrorMessage: '仅支持字母、数字、下划线、点和短横线',
  }).catch(() => null)
  const name = String(result?.value || '').trim()
  if (!name) return
  writeToTerminal(`[ -n "$TMUX" ] && { tmux has-session -t ${name} 2>/dev/null || tmux new-session -d -s ${name}; tmux switch-client -t ${name}; } || tmux new-session -A -s ${name}\n`)
  window.setTimeout(loadTmuxSessions, 500)
}

function enterTmuxSession(name) {
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) return ElMessage.error('tmux 会话名称不安全，无法进入')
  writeToTerminal(`[ -n "$TMUX" ] && tmux switch-client -t ${name} || tmux attach-session -t ${name}\n`)
  window.setTimeout(loadTmuxSessions, 500)
}

/** 预设指令：构建树形节点列表 */
const presetGroupOptions = computed(() => presetCommands.value.filter((c) => c.type === 'group'))
const presetTreeNodes = computed(() => buildPresetTree('', 0))
const presetCommandCount = computed(() => presetCommands.value.filter((c) => c.type !== 'group').length)
const presetGroupCount = computed(() => presetCommands.value.filter((c) => c.type === 'group').length)
const presetVisibleNodes = computed(() => {
  const query = presetSearch.value.trim().toLowerCase()
  if (!query) return presetTreeNodes.value
  const visibleIds = new Set()
  const visit = (parentId = '') => {
    let branchMatches = false
    for (const item of presetCommands.value.filter((c) => (c.parentId || '') === parentId)) {
      const childMatches = item.type === 'group' ? visit(item.id) : false
      const selfMatches = [item.name, item.command, item.remark].some((value) => String(value || '').toLowerCase().includes(query))
      if (selfMatches || childMatches) { visibleIds.add(item.id); branchMatches = true }
    }
    return branchMatches
  }
  visit('')
  return buildPresetTree('', 0, visibleIds, true)
})
function buildPresetTree(parentId = '', depth = 0, visibleIds = null, expandAll = false) {
  const nodes = []
  const children = presetCommands.value
    .filter((c) => (c.parentId || '') === parentId)
    .filter((c) => !visibleIds || visibleIds.has(c.id))
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
  for (const child of children) {
    nodes.push({ ...child, depth })
    if (child.type === 'group' && (expandAll || presetExpandedIds.value.has(child.id))) {
      nodes.push(...buildPresetTree(child.id, depth + 1, visibleIds, expandAll))
    }
  }
  return nodes
}
function presetGroupChildCount(id) {
  return presetCommands.value.filter((item) => (item.parentId || '') === id).length
}
function togglePresetGroup(id) {
  if (presetExpandedIds.value.has(id)) presetExpandedIds.value.delete(id)
  else presetExpandedIds.value.add(id)
}

async function loadPresetCommands() {
  const res = await callSsh('listPresetCommands')
  if (res?.ok) presetCommands.value = res.data || []
}

async function importPresetCommands() {
  const res = await callSsh('importPresetCommandsFromFile')
  if (!res?.ok) { ElMessage.error(res?.error || '导入失败'); return }
  if (!res.data) return
  ElMessage.success(`已导入 ${res.data.imported} 条预设指令`)
  await loadPresetCommands()
}

async function exportPresetCommands() {
  const res = await callSsh('exportPresetCommandsToFile')
  if (!res?.ok) { ElMessage.error(res?.error || '导出失败'); return }
  if (res.data) ElMessage.success('预设指令已导出')
}

function parsePresetParams(params) {
  if (Array.isArray(params)) return params
  try { const arr = JSON.parse(params); if (Array.isArray(arr)) return arr } catch {}
  return params ? [params] : []
}

function newPresetCommand() {
  Object.assign(presetForm, { id: '', type: 'command', name: '', command: '', params: '', remark: '', parentId: '' })
  presetFormParams.value = []
  newParamName.value = ''
  presetDialogVisible.value = true
}
function newPresetGroup() {
  Object.assign(presetForm, { id: '', type: 'group', name: '', command: '', params: '', remark: '', parentId: '' })
  presetFormParams.value = []
  newParamName.value = ''
  presetDialogVisible.value = true
}
function editPresetItem(item) {
  Object.assign(presetForm, { id: item.id, type: item.type, name: item.name, command: item.command || '', params: item.params || '', remark: item.remark || '', parentId: item.parentId || '' })
  presetFormParams.value = parsePresetParams(item.params)
  newParamName.value = ''
  presetDialogVisible.value = true
}

function addPresetParam() {
  const name = newParamName.value.trim()
  if (!name) return
  if (presetFormParams.value.includes(name)) { ElMessage.warning('参数已存在'); return }
  presetFormParams.value.push(name)
  newParamName.value = ''
}
function removePresetParam(idx) {
  presetFormParams.value.splice(idx, 1)
}
function insertParamPlaceholder(paramName) {
  const placeholder = `{{${paramName}}}`
  presetForm.command = (presetForm.command || '') + placeholder
  nextTick(() => {
    const textarea = presetCmdInput.value?.$el?.querySelector('textarea') || presetCmdInput.value?.ref
    textarea?.focus()
  })
}
async function savePresetItem() {
  if (!presetForm.name.trim()) { ElMessage.warning('名称不能为空'); return }
  if (presetForm.type === 'command' && !presetForm.command.trim()) { ElMessage.warning('指令不能为空'); return }
  savingPreset.value = true
  try {
    const payload = { ...presetForm, params: JSON.stringify(presetFormParams.value) }
    const res = await callSsh('savePresetCommand', payload)
    if (!res?.ok) { ElMessage.error(res?.error || '保存失败'); return }
    ElMessage.success('已保存')
    presetDialogVisible.value = false
    await loadPresetCommands()
  } finally { savingPreset.value = false }
}
async function deletePresetItem(id) {
  const res = await callSsh('deletePresetCommand', id)
  if (!res?.ok) { ElMessage.error(res?.error || '删除失败'); return }
  ElMessage.success('已删除')
  await loadPresetCommands()
}
const presetExecPreview = computed(() => {
  let cmd = presetExecCommand.value
  for (const p of presetExecParams.value) {
    cmd = cmd.replaceAll(`{{${p.name}}}`, p.value || `{{${p.name}}}`)
  }
  return cmd
})

function executePresetCommand(node) {
  const cmd = node.command || ''
  const placeholders = [...new Set((cmd.match(/\{\{([^}]+)\}\}/g) || []).map((m) => m.slice(2, -2)))]
  if (placeholders.length === 0) {
    writeToTerminal(cmd.endsWith('\n') ? cmd : cmd + '\n')
    return
  }
  presetExecCommand.value = cmd
  presetExecParams.value = placeholders.map((name) => ({ name, value: '' }))
  presetExecDialogVisible.value = true
}

function confirmExecutePreset() {
  let cmd = presetExecCommand.value
  for (const p of presetExecParams.value) {
    cmd = cmd.replaceAll(`{{${p.name}}}`, p.value)
  }
  if (!cmd.endsWith('\n')) cmd += '\n'
  writeToTerminal(cmd)
  presetExecDialogVisible.value = false
}

/** AI 指令：检查 AI 配置并生成命令 */
async function checkAiConfig() {
  try {
    const res = await (await import('../utils/api/tools')).fetchToolsConfig()
    aiConfigured.value = Boolean(res?.data?.ai?.baseUrl && res?.data?.ai?.apiKey)
  } catch { aiConfigured.value = false }
}
async function generateAiCommand() {
  if (!aiPrompt.value.trim()) { ElMessage.warning('请输入需求'); return }
  aiGenerating.value = true
  aiDescription.value = ''
  aiCommandText.value = ''
  try {
    const { aiChat } = await import('../utils/api/tools')
    const res = await aiChat(aiPrompt.value)
    if (res?.code === 200 && res.data) {
      aiDescription.value = res.data.description || ''
      aiCommandText.value = res.data.command || ''
    } else {
      ElMessage.error(res?.message || 'AI 请求失败')
    }
  } catch (e) { ElMessage.error('AI 请求异常') }
  finally { aiGenerating.value = false }
}
function sendAiCommand() {
  if (!aiCommandText.value.trim()) return
  let cmd = aiCommandText.value
  if (!cmd.endsWith('\n')) cmd += '\n'
  writeToTerminal(cmd)
}

function joinRemote(base, name) {
  const root = String(base || '/').replace(/\\/g, '/')
  if (root === '/') return `/${name}`
  return `${root.replace(/\/+$/g, '')}/${name}`
}

function parentRemote(value) {
  const normalized = String(value || '/').replace(/\\/g, '/').replace(/\/+$/g, '')
  if (!normalized || normalized === '/') return '/'
  const index = normalized.lastIndexOf('/')
  if (index <= 0) return '/'
  return normalized.slice(0, index)
}

function normalizeRemotePath(value) {
  const source = String(value || '/').replace(/\\/g, '/')
  const absolute = source.startsWith('/')
  const parts = []
  for (const part of source.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `${absolute ? '/' : ''}${parts.join('/')}` || (absolute ? '/' : '.')
}

async function loadRemoteDir(targetPath = null, { silent = false, terminalId = '' } = {}) {
  const profileId = activeConnectionId.value
  if (!profileId) return false
  const state = stateFor(profileId)
  const terminalTab = terminalId ? state.terminals.find((tab) => tab.id === terminalId) : null
  // Vue event handlers receive the DOM event as their first argument when the
  // function is referenced directly. Only strings are valid remote paths.
  const explicitPath = typeof targetPath === 'string' ? targetPath.trim() : ''
  const requestedPath = explicitPath || terminalTab?.remotePath || state.remotePath || state.homePath || '.'
  if (!terminalTab && state.sftpViewMode === 'preview') activateRemotePreviewDirectory(profileId, requestedPath)
  if (terminalTab) terminalTab.loadingDir = true
  else state.loadingDir = true
  try {
    const response = await callSsh('listDir', {
      profileId,
      remotePath: requestedPath,
    })
    if (!response?.ok) {
      if (!silent) ElMessage.error(response?.error || '读取目录失败')
      return false
    }
    if (activeConnectionId.value !== profileId) return false
    const resolvedPath = response.data.remotePath || requestedPath || '/'
    if (!state.homePath && requestedPath === '.') state.homePath = resolvedPath
    if (terminalTab) {
      if (terminalTab.remotePath && terminalTab.remotePath !== resolvedPath) terminalTab.previousRemotePath = terminalTab.remotePath
      terminalTab.remotePath = resolvedPath
      terminalTab.remoteFiles = (response.data.items || []).filter((item) => !['.', '..'].includes(item.name))
      loadRemoteFileTypeIcons(terminalTab.remoteFiles)
      return true
    }
    if (state.remotePath && state.remotePath !== resolvedPath) state.previousRemotePath = state.remotePath
    state.remotePath = resolvedPath
    state.remoteFiles = (response.data.items || []).filter((item) => !['.', '..'].includes(item.name))
    loadRemoteFileTypeIcons(state.remoteFiles)
    if (state.sftpViewMode === 'preview') loadRemotePreviews(state.remoteFiles, resolvedPath, profileId)
    return true
  } finally {
    if (terminalTab) terminalTab.loadingDir = false
    else state.loadingDir = false
  }
}

function sftpScopePath(scope = 'main') {
  return scope === 'mini'
    ? (activeMiniSftpTab.value?.remotePath || activeState.value.homePath || '.')
    : (activeState.value.remotePath || activeState.value.homePath || '.')
}

function sftpScopeFiles(scope = 'main') {
  return scope === 'mini' ? (activeMiniSftpTab.value?.remoteFiles || []) : (activeState.value.remoteFiles || [])
}

async function loadMiniRemoteDir(targetPath = null, options = {}) {
  const terminalId = activeMiniSftpTab.value?.id
  if (!terminalId) return false
  return loadRemoteDir(targetPath, { ...options, terminalId })
}

async function reloadSftpScope(scope = 'main') {
  return scope === 'mini' ? loadMiniRemoteDir() : loadRemoteDir()
}

async function enterDir(name, scope = 'main') {
  const target = joinRemote(sftpScopePath(scope), name)
  await (scope === 'mini' ? loadMiniRemoteDir(target) : loadRemoteDir(target))
}

async function goUp(scope = 'main') {
  const target = parentRemote(sftpScopePath(scope))
  await (scope === 'mini' ? loadMiniRemoteDir(target) : loadRemoteDir(target))
}

function openMiniSftpMenu(event, row) {
  const menuWidth = 176
  const menuHeight = row ? 252 : 210
  miniSftpMenu.row = row
  miniSftpMenu.x = Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8))
  miniSftpMenu.y = Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8))
  miniSftpMenu.visible = true
}

function openSftpViewMenu(event, row = null) {
  const menuHeight = row ? 348 : 80
  sftpViewMenu.row = row
  sftpViewMenu.x = Math.max(8, Math.min(event.clientX, window.innerWidth - 184))
  sftpViewMenu.y = Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8))
  sftpViewMenu.visible = true
}

function openSftpRowMenu(row, _column, event) {
  event?.preventDefault?.()
  event?.stopPropagation?.()
  openSftpViewMenu(event, row)
}

function runSftpMenuAction(action) {
  const row = sftpViewMenu.row
  sftpViewMenu.visible = false
  sftpViewMenu.row = null
  if (!row) return
  if (action === 'open') return enterDir(row.name)
  if (action === 'preview') return openImagePreview(row)
  if (action === 'open-file') return openRemoteFile(row)
  if (action === 'edit') return openFileEditor(row)
  if (action === 'wallpaper') return setRemoteImageAsWallpaper(row)
  if (action === 'extract') return openExtractDialog(row)
  if (action === 'compress') return openCompressDialog(row)
  if (action === 'download') return row.isDirectory ? downloadDir(row) : downloadFile(row)
  if (action === 'rename') return renameRemote(row)
  if (action === 'delete') return deleteRemote(row)
}

function setSftpViewMode(mode) {
  activeState.value.sftpViewMode = mode === 'preview' ? 'preview' : 'list'
  sftpViewMenu.visible = false
  if (activeState.value.sftpViewMode === 'preview') {
    refreshRemoteMediaStatus()
    loadRemotePreviews(activeState.value.remoteFiles, activeState.value.remotePath, activeConnectionId.value)
  }
}

function applyActiveMediaPreferences() {
  const value = activeProfile.value?.mediaPreferences || {}
  Object.assign(remoteMedia.preferences, {
    resolution: value.resolution || 'source', customHeight: Number(value.customHeight) || 480,
    bitrateMode: value.bitrateMode || 'source', customBitrateKbps: Number(value.customBitrateKbps) || 1000,
    hlsPlayer: value.hlsPlayer || 'internal',
  })
}

async function refreshRemoteMediaStatus(force = false) {
  const profileId = activeConnectionId.value
  if (!profileId || remoteMedia.loading) return
  applyActiveMediaPreferences()
  remoteMedia.loading = true
  try {
    const response = await callSsh('remoteMediaStatus', { profileId, force })
    if (activeConnectionId.value === profileId) remoteMedia.status = response?.ok ? response.data : { available: false, installSupported: false, error: response?.error }
  } finally { remoteMedia.loading = false }
}

async function installRemoteFfmpeg() {
  const profileId = activeConnectionId.value
  remoteMedia.installing = true
  remoteMedia.installLogs = []
  try {
    const response = await callSsh('installRemoteFfmpeg', { profileId })
    if (!response?.ok) return ElMessage.error(response?.error || '远端 FFmpeg 安装失败')
    remoteMedia.installLogs = response.data?.logs || []
    remoteMedia.status = response.data
    ElMessage.success('远端 FFmpeg 安装完成')
    clearRemotePreviewCache(profileId)
    loadRemotePreviews(activeState.value.remoteFiles, activeState.value.remotePath, profileId)
  } finally { remoteMedia.installing = false }
}

async function saveRemoteMediaPreferences() {
  const profileId = activeConnectionId.value
  const preferences = { ...remoteMedia.preferences }
  const response = await callSsh('saveRemoteMediaPreferences', { profileId, preferences })
  if (!response?.ok) return ElMessage.error(response?.error || '媒体画质设置保存失败')
  const profile = profiles.value.find((item) => item.id === profileId)
  if (profile) profile.mediaPreferences = response.data
}

async function clearRemoteMediaCache(scope) {
  const names = { thumbnails: '视频封面', images: '图片缩略图', hls: 'HLS 视频', all: '全部' }
  const bytes = scope === 'all' ? remoteMedia.status?.cache?.total : remoteMedia.status?.cache?.[scope]
  const confirmed = await ElMessageBox.confirm(`将清理当前服务器的${names[scope]}缓存，预计释放 ${formatBytes(bytes || 0)}。`, '清理远端缓存', { type: 'warning' }).catch(() => false)
  if (!confirmed) return
  remoteMedia.clearing = true
  try {
    const response = await callSsh('clearRemoteMediaCache', { profileId: activeConnectionId.value, scope })
    if (!response?.ok) return ElMessage.error(response?.error || '缓存清理失败')
    remoteMedia.status.cache = response.data.cache
    if (scope === 'all' || scope === 'thumbnails' || scope === 'images') {
      clearRemotePreviewCache(activeConnectionId.value)
      loadRemotePreviews(activeState.value.remoteFiles, activeState.value.remotePath, activeConnectionId.value)
    }
    ElMessage.success('远端缓存已清理')
  } finally { remoteMedia.clearing = false }
}

async function editMiniSftpPath() {
  const result = await ElMessageBox.prompt('输入远程目录路径', '打开路径', {
    inputValue: sftpScopePath('mini') || '/',
  }).catch(() => null)
  const path = String(result?.value || '').trim()
  if (path) await loadMiniRemoteDir(path)
}

function onMiniSftpDragLeave(event) {
  if (miniSftpRef.value?.contains(event.relatedTarget)) return
  miniSftpDragOver.value = false
}

function onMiniSftpDrop(event) {
  miniSftpDragOver.value = false
  const files = event.dataTransfer?.files
  if (!files?.length) return
  for (const file of files) {
    const localPath = window.electronAPI?.getPathForFile?.(file) || file.path || ''
    if (localPath) enqueueUpload(localPath, 'mini')
  }
}

async function runMiniSftpAction(action) {
  const row = miniSftpMenu.row
  miniSftpMenu.visible = false
  miniSftpMenu.row = null
  if (action === 'open' && row) return enterDir(row.name, 'mini')
  if (action === 'edit' && row) return openFileEditor(row, null, 'mini')
  if (action === 'extract' && row) return openExtractDialog(row, 'mini')
  if (action === 'compress' && row) return openCompressDialog(row, 'mini')
  if (action === 'download' && row) return row.isDirectory ? downloadDir(row, 'mini') : downloadFile(row, 'mini')
  if (action === 'rename' && row) return renameRemote(row, 'mini')
  if (action === 'delete' && row) return deleteRemote(row, 'mini')
  if (action === 'up') return goUp('mini')
  if (action === 'refresh') return loadMiniRemoteDir()
  if (action === 'path') return editMiniSftpPath()
  if (action === 'mkdir') return createRemoteDir('mini')
  if (action === 'new-file') return createRemoteFile('mini')
  if (action === 'upload') return uploadFile('mini')
}

async function createRemoteDir(scope = 'main') {
  const name = await ElMessageBox.prompt('输入目录名', '新建目录').catch(() => null)
  const dirName = String(name?.value || '').trim()
  if (!dirName) return
  const response = await callSsh('mkdir', { profileId: activeConnectionId.value, remotePath: joinRemote(sftpScopePath(scope), dirName) })
  if (!response?.ok) {
    ElMessage.error(response?.error || '创建目录失败')
    return
  }
  await reloadSftpScope(scope)
}

async function createRemoteFile(scope = 'main') {
  const result = await ElMessageBox.prompt('输入文件名', '新建文件', {
    inputPlaceholder: '例如 index.html',
  }).catch(() => null)
  const fileName = String(result?.value || '').trim()
  if (!fileName) return
  if (fileName === '.' || fileName === '..' || /[\\/]/.test(fileName)) {
    return ElMessage.warning('文件名不能包含路径分隔符')
  }
  if (sftpScopeFiles(scope).some((item) => item.name === fileName)) {
    return ElMessage.warning('当前目录已存在同名文件或文件夹')
  }
  const response = await callSsh('writeRemoteFile', {
    profileId: activeConnectionId.value,
    remotePath: joinRemote(sftpScopePath(scope), fileName),
    content: '',
  })
  if (!response?.ok) return ElMessage.error(response?.error || '新建文件失败')
  await reloadSftpScope(scope)
  ElMessage.success('文件已创建')
}

async function uploadFile(scope = 'main') {
  const localPath = await window.electronAPI?.selectSftpUploadFile?.()
  if (!localPath) return
  enqueueUpload(localPath, scope)
}

/** 创建传输任务 ID */
function createTransferId() {
  return `transfer-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

/** 将上传任务加入队列并异步执行 */
function enqueueUpload(localPath, scope = 'main') {
  const filename = localPath.split(/[\\/]/).pop()
  const transferId = createTransferId()
  const task = {
    id: transferId,
    type: 'upload',
    filename,
    localPath,
    remotePath: joinRemote(sftpScopePath(scope), filename),
    scope,
    profileId: activeConnectionId.value,
    status: 'pending',
    transferred: 0,
    total: 0,
    error: '',
  }
  transferQueue.value.push(task)
  transferPanelExpanded.value = true
  executeTransferTask(task)
}

/** 将下载任务加入队列并异步执行 */
function enqueueDownload(row, localDir, scope = 'main') {
  const remotePath = joinRemote(sftpScopePath(scope), row.name)
  const transferId = createTransferId()
  const task = {
    id: transferId,
    type: 'download',
    filename: row.name,
    remotePath,
    localDir,
    profileId: activeConnectionId.value,
    size: row.size || 0,
    mtime: row.mtime || 0,
    scope,
    status: 'pending',
    transferred: 0,
    total: row.size || 0,
    error: '',
  }
  transferQueue.value.push(task)
  transferPanelExpanded.value = true
  executeTransferTask(task)
}

/** 执行传输任务 */
async function executeTransferTask(task) {
  task.status = 'running'
  try {
    if (task.type === 'upload') {
      const response = await callSsh('upload', {
        profileId: task.profileId,
        localPath: task.localPath,
        remotePath: task.remotePath,
        transferId: task.id,
      })
      if (!response?.ok) throw new Error(response?.error || '上传失败')
      task.total = response.data?.fileSize || task.total
      task.transferred = task.total
      task.status = 'done'
      if (activeConnectionId.value === task.profileId) await reloadSftpScope(task.scope || 'main')
    } else {
      const response = await callSsh('download', {
        profileId: task.profileId,
        remotePath: task.remotePath,
        localDir: task.localDir,
        transferId: task.id,
        size: task.size,
        mtime: task.mtime,
      })
      if (!response?.ok) throw new Error(response?.error || '下载失败')
      task.total = response.data?.fileSize || task.total
      task.transferred = task.total
      task.status = 'done'
    }
  } catch (error) {
    if (task.cancelled) return
    task.status = 'error'
    task.error = error?.message || '传输失败'
  }
}

async function pauseTransferTask(task) {
  if (task.type !== 'download' || task.status !== 'running') return
  const response = await window.electronAPI?.ssh?.pauseTransfer?.(task.id)
  if (!response?.ok || response.data?.active === false) return ElMessage.warning(response?.error || '下载任务已结束')
  task.status = 'paused'
}

async function resumeTransferTask(task) {
  if (task.type !== 'download' || task.status !== 'paused') return
  const response = await window.electronAPI?.ssh?.resumeTransfer?.(task.id)
  if (!response?.ok || response.data?.active === false) return ElMessage.warning(response?.error || '下载任务已结束')
  task.status = 'running'
}

async function removeTransferTask(task) {
  if (task.type === 'download' && (task.status === 'running' || task.status === 'paused')) {
    const confirmed = await ElMessageBox.confirm('将取消下载并删除未完成的临时文件，是否继续？', '删除下载任务', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    }).then(() => true).catch(() => false)
    if (!confirmed) return
    task.cancelled = true
    await window.electronAPI?.ssh?.cancelTransfer?.(task.id)
  }
  transferQueue.value = transferQueue.value.filter((item) => item.id !== task.id)
}

/** 清除已完成/失败的传输记录 */
function clearFinishedTransfers() {
  transferQueue.value = transferQueue.value.filter((t) => t.status === 'running' || t.status === 'pending' || t.status === 'paused')
}

/** 使用 window 级别事件监听拖拽上传，确保不被 el-table 内部拦截 */
function setupSftpDropListeners() {
  let dragCounter = 0

  const isSftpActive = () => {
    return activeConnectionId.value && activeState.value.workTab === 'sftp' && sftpDropRef.value
  }

  const onDragEnter = (e) => {
    if (!isSftpActive()) return
    if (!e.dataTransfer?.types?.includes('Files')) return
    dragCounter++
    sftpDragOver.value = true
  }

  const onDragOver = (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault()
    if (!isSftpActive()) return
    e.dataTransfer.dropEffect = 'copy'
  }

  const onDragLeave = (e) => {
    if (!isSftpActive()) return
    dragCounter--
    if (dragCounter <= 0) {
      dragCounter = 0
      sftpDragOver.value = false
    }
  }

  const onDrop = (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault()
    if (!isSftpActive()) {
      dragCounter = 0
      sftpDragOver.value = false
      return
    }
    dragCounter = 0
    sftpDragOver.value = false
    const files = e.dataTransfer?.files
    if (!files || files.length === 0) return
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const localPath = window.electronAPI?.getPathForFile?.(file) || file.path || ''
      if (!localPath) continue
      enqueueUpload(localPath)
    }
  }

  window.addEventListener('dragenter', onDragEnter)
  window.addEventListener('dragover', onDragOver)
  window.addEventListener('dragleave', onDragLeave)
  window.addEventListener('drop', onDrop)

  return () => {
    window.removeEventListener('dragenter', onDragEnter)
    window.removeEventListener('dragover', onDragOver)
    window.removeEventListener('dragleave', onDragLeave)
    window.removeEventListener('drop', onDrop)
  }
}

async function downloadFile(row, scope = 'main') {
  const localDir = await window.electronAPI?.selectOutputDirectory?.()
  if (!localDir) return
  enqueueDownload(row, localDir, scope)
}

function downloadDir(row, scope = 'main') {
  dirDownloadRow.value = row
  dirDownloadScope.value = scope
  dirDownloadName.value = row.name
  dirDownloadAutoExtract.value = false
  dirDownloadStatus.value = 'confirm'
  dirDownloadStage.value = ''
  dirDownloadPercent.value = 0
  dirDownloadError.value = ''
  dirDownloadLocalPath.value = ''
  dirDownloadVisible.value = true
}

async function confirmDirDownload() {
  const localDir = await window.electronAPI?.selectOutputDirectory?.()
  if (!localDir) return
  const row = dirDownloadRow.value
  const remotePath = joinRemote(sftpScopePath(dirDownloadScope.value), row.name)
  const transferId = createTransferId()
  dirDownloadStatus.value = 'running'
  dirDownloadStage.value = '正在远程压缩...'
  dirDownloadPercent.value = 0

  const unsub = window.electronAPI?.ssh?.onTransferProgress?.((p) => {
    if (p.transferId !== transferId) return
    dirDownloadStage.value = '正在下载...'
    dirDownloadPercent.value = p.total > 0 ? Math.min(99, Math.round(p.transferred / p.total * 100)) : 0
  })

  try {
    const res = await callSsh('downloadDir', {
      profileId: activeConnectionId.value,
      remotePath,
      localDir,
      transferId,
      autoExtract: dirDownloadAutoExtract.value,
    })
    unsub?.()
    if (!res?.ok) { dirDownloadStatus.value = 'error'; dirDownloadError.value = res?.error || '下载失败'; return }
    dirDownloadPercent.value = 100
    dirDownloadStage.value = res.data?.extracted ? '已下载并解压' : '已下载压缩包'
    dirDownloadLocalPath.value = res.data?.localPath || localDir
    dirDownloadStatus.value = 'done'
  } catch (e) {
    unsub?.()
    dirDownloadStatus.value = 'error'
    dirDownloadError.value = e?.message || '下载异常'
  }
}

function openDirDownloadFolder() {
  if (dirDownloadLocalPath.value) window.electronAPI?.showItemInFolder?.(dirDownloadLocalPath.value)
  dirDownloadVisible.value = false
}

async function renameRemote(row, scope = 'main') {
  const result = await ElMessageBox.prompt('输入新名称', '重命名', { inputValue: row.name }).catch(() => null)
  const nextName = String(result?.value || '').trim()
  if (!nextName || nextName === row.name) return
  const response = await callSsh('rename', {
    profileId: activeConnectionId.value,
    from: joinRemote(sftpScopePath(scope), row.name),
    to: joinRemote(sftpScopePath(scope), nextName),
  })
  if (!response?.ok) {
    ElMessage.error(response?.error || '重命名失败')
    return
  }
  await reloadSftpScope(scope)
}

async function deleteRemote(row, scope = 'main') {
  const isDirectory = Boolean(row.isDirectory)
  const confirmed = await ElMessageBox.confirm(
    `确定删除“${row.name}”${isDirectory ? '文件夹' : '文件'}？`,
    '删除远程文件',
    { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
  ).catch(() => false)
  if (!confirmed) return
  if (isDirectory) {
    const recursiveConfirmed = await ElMessageBox.confirm(
      `文件夹“${row.name}”可能包含文件。继续将永久删除其中的所有内容，此操作不可撤销。`,
      '确认递归删除',
      { type: 'error', confirmButtonText: '删除文件夹及全部内容', cancelButtonText: '取消' },
    ).catch(() => false)
    if (!recursiveConfirmed) return
  }
  const response = await callSsh('delete', {
    profileId: activeConnectionId.value,
    remotePath: joinRemote(sftpScopePath(scope), row.name),
    recursive: isDirectory,
  })
  if (!response?.ok) {
    ElMessage.error(response?.error || '删除失败')
    return
  }
  await reloadSftpScope(scope)
}

async function openRemoteFile(row, scope = 'main') {
  if (row.isDirectory) return
  if (isImageFile(row.name)) return openImagePreview(row, scope)
  if (isMediaFile(row.name)) return playRemoteMedia(row, scope)
  const remotePath = joinRemote(sftpScopePath(scope), row.name)
  if (fileOpeningPath.value) return
  fileOpeningPath.value = remotePath
  try {
    const inspection = await callSsh('inspectRemoteFile', { profileId: activeConnectionId.value, remotePath })
    if (!inspection?.ok) return ElMessage.error(inspection?.error || '检测文件类型失败')
    if (!inspection.data?.binary) return openFileEditor(row, inspection.data, scope)

    const association = await window.electronAPI?.getFileTypeAssociation?.(row.name)
    if (!association?.supported) {
      return ElMessage.warning(`本机没有可打开 ${association?.extension || '该类型文件'} 的默认应用，未下载文件`)
    }
    if (EXECUTABLE_EXTENSIONS.includes(association.extension)) {
      const confirmed = await ElMessageBox.confirm(
        `“${row.name}”属于可执行或脚本文件，打开后可能直接运行其中的代码。确定要临时下载并运行吗？`,
        '运行远程文件',
        { type: 'error', confirmButtonText: '下载并运行', cancelButtonText: '取消' },
      ).catch(() => false)
      if (!confirmed) return
    }
    ElMessage.info(`正在临时下载并打开 ${row.name}`)
    const downloaded = await callSsh('downloadToTemp', {
      profileId: activeConnectionId.value,
      remotePath,
      purpose: 'open',
    })
    if (!downloaded?.ok) return ElMessage.error(downloaded?.error || '临时下载失败')
    const opened = await window.electronAPI?.openPath?.(downloaded.data.localPath)
    if (!opened?.ok) return ElMessage.error(opened?.error || '本地应用无法打开该文件')
    ElMessage.success(`已使用本地默认应用打开 ${row.name}`)
  } catch (error) {
    ElMessage.error(error?.message || '打开远程文件失败')
  } finally {
    fileOpeningPath.value = ''
  }
}

async function openFileEditor(row, knownInspection = null, scope = 'main') {
  if (row.isDirectory) return
  const remotePath = joinRemote(sftpScopePath(scope), row.name)
  let inspection = knownInspection ? { ok: true, data: knownInspection } : null
  if (!inspection) {
    inspection = await callSsh('inspectRemoteFile', { profileId: activeConnectionId.value, remotePath })
    if (!inspection?.ok) {
      ElMessage.error(inspection?.error || '检测文件类型失败')
      return
    }
  }
  if (inspection.data?.binary) {
    const confirmed = await ElMessageBox.confirm(
      `“${row.name}”可能是二进制文件。使用文本编辑器打开可能显示乱码，保存还可能损坏文件，是否仍要打开？`,
      '检测到二进制文件',
      { type: 'warning', confirmButtonText: '仍然打开', cancelButtonText: '取消' },
    ).catch(() => false)
    if (!confirmed) return
  }
  const response = await callSsh('openFileEditor', { profileId: activeConnectionId.value, remotePath })
  if (!response?.ok) ElMessage.error(response?.error || '打开文件编辑窗口失败')
}

const ARCHIVE_EXTENSIONS = ['.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tar.xz', '.txz', '.tar.zst', '.tar', '.zip', '.gz', '.bz2', '.xz', '.7z', '.rar']
const MEDIA_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm', '.ogv', '.ogg', '.mp3', '.m4a', '.aac', '.wav', '.flac', '.opus', '.wma', '.ape', '.oga', '.aif', '.aiff', '.amr', '.ac3', '.dts', '.mka', '.mkv', '.avi', '.wmv', '.flv', '.ts', '.m2ts', '.mpeg', '.mpg', '.vob', '.3gp', '.asf', '.rm', '.rmvb']
const VIDEO_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm', '.ogv', '.mkv', '.avi', '.wmv', '.flv', '.ts', '.m2ts', '.mpeg', '.mpg', '.vob', '.3gp', '.asf', '.rm', '.rmvb']
const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.avif', '.heic']
const EXECUTABLE_EXTENSIONS = ['.exe', '.msi', '.msix', '.bat', '.cmd', '.com', '.scr', '.ps1', '.vbs', '.js', '.jse', '.wsf', '.wsh', '.reg', '.lnk']

function isArchiveFile(name) {
  const lower = (name || '').toLowerCase()
  return ARCHIVE_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

function isMediaFile(name) {
  const lower = String(name || '').toLowerCase()
  return MEDIA_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function isVideoFile(name) {
  const lower = String(name || '').toLowerCase()
  return VIDEO_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function isImageFile(name) {
  const lower = String(name || '').toLowerCase()
  return IMAGE_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function isPreviewableFile(name) {
  const lower = String(name || '').toLowerCase()
  return isVideoFile(lower) || isImageFile(lower)
}

function fileTypeIconKey(filename) {
  const match = String(filename || '').toLowerCase().match(/(\.[a-z0-9]{1,16})$/i)
  return match?.[1] || ''
}

function remoteFileTypeIcon(filename) {
  return fileTypeIcons[fileTypeIconKey(filename)] || ''
}

function loadRemoteFileTypeIcons(items) {
  const extensions = new Map()
  for (const item of items || []) {
    if (item.isDirectory) continue
    const key = fileTypeIconKey(item.name)
    if (key && !(key in fileTypeIcons) && !pendingFileTypeIcons.has(key)) extensions.set(key, item.name)
  }
  for (const [key, filename] of extensions) {
    pendingFileTypeIcons.add(key)
    window.electronAPI?.getFileTypeIcon?.(filename)
      .then((dataUrl) => { fileTypeIcons[key] = dataUrl || '' })
      .catch(() => { fileTypeIcons[key] = '' })
      .finally(() => pendingFileTypeIcons.delete(key))
  }
}

function remotePreviewKey(row, basePath = activeState.value.remotePath, profileId = activeConnectionId.value) {
  return `${profileId}\u0000${joinRemote(basePath || '/', row.name)}\u0000${Number(row.size) || 0}\u0000${Number(row.mtime) || 0}`
}

function clearRemotePreviewCache(profileId) {
  activateRemotePreviewDirectory(profileId, '', true)
  const prefix = `${profileId}\u0000`
  for (const key of Object.keys(remoteFilePreviews)) {
    if (key.startsWith(prefix)) delete remoteFilePreviews[key]
  }
  for (const key of [...resolvedRemotePreviews]) {
    if (key.startsWith(prefix)) resolvedRemotePreviews.delete(key)
  }
  for (const key of [...pendingRemotePreviews]) {
    if (key.startsWith(prefix)) pendingRemotePreviews.delete(key)
  }
  remotePreviewDirectoryByProfile.delete(profileId)
}

function activateRemotePreviewDirectory(profileId, basePath, force = false) {
  const directory = String(basePath || '')
  const previousDirectory = remotePreviewDirectoryByProfile.get(profileId)
  if (!force && previousDirectory === directory) return remotePreviewGenerationByProfile.get(profileId) || 0
  const generation = (remotePreviewGenerationByProfile.get(profileId) || 0) + 1
  remotePreviewDirectoryByProfile.set(profileId, directory)
  remotePreviewGenerationByProfile.set(profileId, generation)
  for (let index = remotePreviewQueue.length - 1; index >= 0; index -= 1) {
    const task = remotePreviewQueue[index]
    if (task.profileId !== profileId) continue
    remotePreviewQueue.splice(index, 1)
    pendingRemotePreviews.delete(task.key)
  }
  for (const task of activeRemotePreviewTasks.values()) {
    if (task.profileId !== profileId || !isVideoFile(task.row.name)) continue
    window.electronAPI?.ssh?.cancelThumbnail?.(task.requestId).catch?.(() => {})
  }
  return generation
}

function remoteFilePreview(row) {
  if (!row || row.isDirectory || !isPreviewableFile(row.name)) return ''
  return remoteFilePreviews[remotePreviewKey(row)] || ''
}

function remotePreviewTaskPriority(task) {
  const grid = sftpPreviewGridRef.value
  const isCurrentDirectory = task.profileId === activeConnectionId.value
    && task.basePath === String(activeState.value.remotePath || '/')
  if (!grid || !isCurrentDirectory) return [2, task.listIndex]

  const card = grid.querySelector(`[data-preview-index="${task.listIndex}"]`)
  if (!card) return [2, task.listIndex]
  const gridRect = grid.getBoundingClientRect()
  const cardRect = card.getBoundingClientRect()
  const viewportTop = Math.max(0, gridRect.top)
  const viewportBottom = Math.min(window.innerHeight, gridRect.bottom)
  const viewportLeft = Math.max(0, gridRect.left)
  const viewportRight = Math.min(window.innerWidth, gridRect.right)
  const visible = cardRect.bottom > viewportTop
    && cardRect.top < viewportBottom
    && cardRect.right > viewportLeft
    && cardRect.left < viewportRight
  if (visible) return [0, cardRect.top, cardRect.left]

  const verticalDistance = cardRect.bottom <= viewportTop
    ? viewportTop - cardRect.bottom
    : Math.max(0, cardRect.top - viewportBottom)
  const horizontalDistance = cardRect.right <= viewportLeft
    ? viewportLeft - cardRect.right
    : Math.max(0, cardRect.left - viewportRight)
  return [1, verticalDistance + horizontalDistance, cardRect.top, cardRect.left]
}

function reorderRemotePreviewQueue() {
  const priorities = new Map()
  for (const task of remotePreviewQueue) priorities.set(task.requestId, remotePreviewTaskPriority(task))
  remotePreviewQueue.sort((left, right) => {
    const leftPriority = priorities.get(left.requestId)
    const rightPriority = priorities.get(right.requestId)
    const length = Math.max(leftPriority.length, rightPriority.length)
    for (let index = 0; index < length; index += 1) {
      const difference = (leftPriority[index] || 0) - (rightPriority[index] || 0)
      if (difference) return difference
    }
    return left.listIndex - right.listIndex
  })
}

function scheduleRemotePreviewQueueReorder() {
  if (remotePreviewReorderFrame) cancelAnimationFrame(remotePreviewReorderFrame)
  remotePreviewReorderFrame = requestAnimationFrame(() => {
    remotePreviewReorderFrame = 0
    reorderRemotePreviewQueue()
    pumpRemotePreviewQueue()
  })
}

function remotePreviewConcurrencyLimit(nextTask) {
  const sizes = [nextTask, ...activeRemotePreviewTasks.values()]
    .map((task) => Math.max(0, Number(task?.row?.size) || 0))
  const largestSize = Math.max(0, ...sizes)
  const mb = 1024 * 1024
  if (largestSize <= 500 * mb) return 3
  return 3
}

function pumpRemotePreviewQueue() {
  // Submit in viewport order while scaling concurrency down for large source files.
  while (remotePreviewQueue.length) {
    const concurrencyLimit = remotePreviewConcurrencyLimit(remotePreviewQueue[0])
    if (remotePreviewWorkers >= concurrencyLimit) break
    const task = remotePreviewQueue.shift()
    remotePreviewWorkers += 1
    activeRemotePreviewTasks.set(task.requestId, task)
    const resourceMethod = window.electronAPI?.ssh?.mediaThumbnail
    Promise.resolve(resourceMethod?.({
      profileId: task.profileId,
      remotePath: task.remotePath,
      size: task.row.size,
      mtime: task.row.mtime,
      variant: 'thumbnail',
      requestId: task.requestId,
    }) || { ok: false }).then((response) => {
      const stillCurrent = remotePreviewGenerationByProfile.get(task.profileId) === task.generation
        && remotePreviewDirectoryByProfile.get(task.profileId) === task.basePath
      if (stillCurrent && response?.ok && response.data?.dataUrl) {
        remoteFilePreviews[task.key] = response.data.dataUrl
        resolvedRemotePreviews.add(task.key)
      }
    }).catch(() => {}).finally(() => {
      activeRemotePreviewTasks.delete(task.requestId)
      pendingRemotePreviews.delete(task.key)
      remotePreviewWorkers -= 1
      pumpRemotePreviewQueue()
      if (remotePreviewWorkers === 0 && remotePreviewQueue.length === 0) refreshRemoteMediaStatus(true)
    })
  }
}

function loadRemotePreviews(items, basePath = activeState.value.remotePath, profileId = activeConnectionId.value) {
  const normalizedBasePath = String(basePath || '/')
  const generation = activateRemotePreviewDirectory(profileId, normalizedBasePath)
  // The grid renders sortedRemoteFiles, so enqueue that exact order as well.
  for (const [listIndex, row] of sortRemoteItems(items || []).slice(0, 300).entries()) {
    if (row.isDirectory || !isPreviewableFile(row.name)) continue
    const key = remotePreviewKey(row, basePath, profileId)
    if (resolvedRemotePreviews.has(key) || pendingRemotePreviews.has(key)) continue
    pendingRemotePreviews.add(key)
    remotePreviewQueue.push({
      key,
      row,
      profileId,
      basePath: normalizedBasePath,
      listIndex,
      generation,
      requestId: `preview-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      remotePath: joinRemote(basePath || '/', row.name),
    })
  }
  nextTick(scheduleRemotePreviewQueueReorder)
}

function chromiumCanPlay(mime, audioOnly) {
  const element = document.createElement(audioOnly ? 'audio' : 'video')
  return Boolean(element.canPlayType(mime))
}

async function openImagePreview(row, scope = 'main') {
  const remotePath = joinRemote(sftpScopePath(scope), row.name)
  if (imagePreviewPreparingPath.value) return
  imagePreviewPreparingPath.value = remotePath
  await closeImagePreview()
  try {
    const queueRows = sortRemoteItems(sftpScopeFiles(scope)).filter((item) => !item.isDirectory && isImageFile(item.name))
    const response = await window.electronAPI?.ssh?.prepareImagePreview?.({
      profileId: activeConnectionId.value,
      remotePath,
      items: queueRows.map((item) => ({
        filename: item.name,
        remotePath: joinRemote(sftpScopePath(scope), item.name),
        size: item.size,
        mtime: item.mtime,
      })),
    })
    if (!response?.ok) return ElMessage.error(response?.error || '无法准备图片预览')
    Object.assign(imagePreview, {
      token: response.data?.token || '',
      items: response.data?.items || [],
      currentIndex: response.data?.startIndex || 0,
      cachedIndices: response.data?.cachedIndices || [],
      scope,
    })
    if (!imagePreview.items.length) return ElMessage.warning('当前文件夹没有可预览的图片')
    imagePreviewVisible.value = true
  } catch (error) {
    ElMessage.error(error?.message || '无法打开图片预览')
  } finally {
    imagePreviewPreparingPath.value = ''
  }
}

async function selectImagePreviewItem(index) {
  const nextIndex = Number(index)
  if (!Number.isInteger(nextIndex) || !imagePreview.items[nextIndex] || nextIndex === imagePreview.currentIndex) return
  imagePreview.currentIndex = nextIndex
  const cached = new Set(imagePreview.cachedIndices)
  for (let itemIndex = Math.max(0, nextIndex - 5); itemIndex <= Math.min(imagePreview.items.length - 1, nextIndex + 5); itemIndex += 1) cached.add(itemIndex)
  imagePreview.cachedIndices = [...cached].sort((left, right) => left - right)
  const response = await window.electronAPI?.ssh?.focusImagePreview?.({ token: imagePreview.token, index: nextIndex })
  if (!response?.ok) ElMessage.error(response?.error || '图片加载失败')
}

function showPreviousImage() {
  if (imagePreview.currentIndex > 0) selectImagePreviewItem(imagePreview.currentIndex - 1)
}

function showNextImage() {
  if (imagePreview.currentIndex < imagePreview.items.length - 1) selectImagePreviewItem(imagePreview.currentIndex + 1)
}

async function closeImagePreview() {
  const token = imagePreview.token
  imagePreviewVisible.value = false
  imagePreview.token = ''
  imagePreview.items = []
  imagePreview.currentIndex = 0
  imagePreview.cachedIndices = []
  if (token) await window.electronAPI?.ssh?.closeImagePreview?.(token)
}

async function setRemoteImageAsWallpaper(row, scope = imagePreview.scope || 'main') {
  if (!row) return
  const remotePath = row.remotePath || joinRemote(sftpScopePath(scope), row.name || row.filename)
  if (!isImageFile(remotePath) || wallpaperSettingPath.value) return
  wallpaperSettingPath.value = remotePath
  try {
    const response = await window.electronAPI?.ssh?.setRemoteWallpaper?.({
      profileId: activeConnectionId.value,
      remotePath,
      size: row.size,
      mtime: row.mtime,
    })
    if (!response?.ok) return ElMessage.error(response?.error || '设置壁纸失败')
    ElMessage.success(`壁纸已保存并应用：${response.data?.localPath || '图片\\ranTerminal'}`)
  } catch (error) {
    ElMessage.error(error?.message || '设置壁纸失败')
  } finally {
    wallpaperSettingPath.value = ''
  }
}

async function playRemoteMedia(row, scope = 'main') {
  const remotePath = joinRemote(sftpScopePath(scope), row.name)
  if (mediaPreparingPath.value) return
  mediaPreparingPath.value = remotePath
  await closeMediaPlayback()
  try {
    const queueRows = sortRemoteItems(sftpScopeFiles(scope)).filter((item) => !item.isDirectory && isMediaFile(item.name))
    const startIndex = Math.max(0, queueRows.findIndex((item) => item.name === row.name))
    const response = await window.electronAPI?.ssh?.prepareMedia?.({
      profileId: activeConnectionId.value,
      remotePath,
      items: queueRows.map((item) => ({
        filename: item.name,
        remotePath: joinRemote(sftpScopePath(scope), item.name),
        size: item.size,
        mtime: item.mtime,
      })),
      startIndex,
      preferExternal: remoteMedia.preferences.resolution === 'source' && remoteMedia.preferences.bitrateMode === 'source',
    })
    if (!response?.ok) return ElMessage.error(response?.error || '无法准备媒体播放')
    const data = response.data || {}
    if (data.mode === 'external') {
      ElMessage.success(`已使用 ${data.player?.name || '本地播放器'} 打开 ${data.count || queueRows.length} 个媒体文件`)
      return
    }
    Object.assign(mediaPlayback, {
      token: data.token,
      items: data.items || [],
      currentIndex: data.startIndex || 0,
      transcodeCapabilities: data.transcodeCapabilities || { audio: false, video: false },
      closing: false,
    })
    if (!mediaPlayback.items.length) return ElMessage.error('当前目录没有可播放的媒体文件')
    mediaPlayerVisible.value = true
    selectMediaQueueItem(mediaPlayback.currentIndex)
  } catch (error) {
    ElMessage.error(error?.message || '无法启动媒体播放')
  } finally {
    mediaPreparingPath.value = ''
  }
}

function destroyHlsPlayer() {
  if (hlsStatusTimer) { clearInterval(hlsStatusTimer); hlsStatusTimer = null }
  hlsPlayer?.destroy?.()
  hlsPlayer = null
}

async function selectMediaQueueItem(index) {
  const nextIndex = Number(index)
  const item = mediaPlayback.items[nextIndex]
  if (!item) return
  const previousHlsToken = mediaPlayback.hlsToken
  mediaPlayback.hlsToken = ''
  if (previousHlsToken) await window.electronAPI?.ssh?.closeMedia?.(previousHlsToken)
  destroyHlsPlayer()
  mediaElementRef.value?.pause?.()
  const nativeSupported = chromiumCanPlay(item.mime, item.audioOnly)
  const wantsHls = !item.audioOnly && (remoteMedia.preferences.resolution !== 'source' || remoteMedia.preferences.bitrateMode !== 'source' || !nativeSupported)
  const ffmpegAvailable = item.audioOnly
    ? mediaPlayback.transcodeCapabilities.audio
    : mediaPlayback.transcodeCapabilities.video
  Object.assign(mediaPlayback, {
    currentIndex: nextIndex,
    itemToken: item.token,
    filename: item.filename,
    streamUrl: item.streamUrl,
    transcodeUrl: item.transcodeUrl,
    mime: item.mime,
    audioOnly: Boolean(item.audioOnly),
    ffmpegAvailable: Boolean(ffmpegAvailable),
    hls: wantsHls,
    external: false,
    externalPlayer: '',
    transcoding: wantsHls || (!nativeSupported && Boolean(ffmpegAvailable)),
    url: wantsHls ? '' : nativeSupported ? item.streamUrl : ffmpegAvailable ? item.transcodeUrl : '',
    message: wantsHls ? '正在准备远端 HLS 分片…' : nativeSupported
      ? '支持拖动进度和分段读取'
      : ffmpegAvailable
        ? '原格式不受支持，已自动使用兼容格式播放'
        : 'Chromium 不支持该媒体格式，且 FFmpeg 转码不可用',
  })
  if (wantsHls) {
    const response = await callSsh('startHls', {
      profileId: activeConnectionId.value, remotePath: item.remotePath, size: item.size, mtime: item.mtime,
      preferences: { ...remoteMedia.preferences },
    })
    if (!response?.ok) {
      mediaPlayback.hls = false
      mediaPlayback.transcoding = !nativeSupported && Boolean(ffmpegAvailable)
      mediaPlayback.message = `${response?.error || '远端 HLS 生成失败'}${ffmpegAvailable && !nativeSupported ? '，已切换本地实时转码' : ''}`
      mediaPlayback.url = nativeSupported ? item.streamUrl : ffmpegAvailable ? item.transcodeUrl : ''
      nextTick(() => mediaElementRef.value?.play?.().catch(() => {}))
      return
    }
    if (mediaPlayback.itemToken !== item.token || mediaPlayback.closing) {
      await window.electronAPI?.ssh?.closeMedia?.(response.data.token)
      return
    }
    mediaPlayback.hlsToken = response.data.token
    if (response.data.mode === 'external') {
      mediaPlayback.external = true
      mediaPlayback.externalPlayer = response.data.player?.name || '外部播放器'
      mediaPlayback.url = ''
      mediaPlayback.message = response.data.cached ? '正在使用远端缓存播放' : '外部播放器已启动，远端 HLS 继续生成中'
      ElMessage.success(`已使用 ${mediaPlayback.externalPlayer} 打开 HLS 视频`)
      hlsStatusTimer = window.setInterval(async () => {
        const result = await callSsh('hlsStatus', { token: mediaPlayback.hlsToken })
        if (result?.ok && result.data?.status === 'cached') {
          mediaPlayback.message = '远端 HLS 已缓存完成'
          clearInterval(hlsStatusTimer); hlsStatusTimer = null
          refreshRemoteMediaStatus(true)
        } else if (result?.ok && result.data?.status === 'failed') mediaPlayback.message = result.data.error || 'HLS 生成失败'
      }, 2000)
      return
    }
    mediaPlayback.url = Hls.isSupported() ? '' : response.data.url
    mediaPlayback.message = response.data.externalError
      ? `外部播放器启动失败，已切换内置播放器：${response.data.externalError}`
      : response.data.cached ? '正在播放远端缓存' : '远端 HLS 生成中'
    await nextTick()
    const element = mediaElementRef.value
    if (element && Hls.isSupported()) {
      hlsPlayer = new Hls({ enableWorker: true, backBufferLength: 30 })
      hlsPlayer.loadSource(response.data.url)
      hlsPlayer.attachMedia(element)
      hlsPlayer.on(Hls.Events.MANIFEST_PARSED, () => element.play?.().catch(() => {}))
      hlsPlayer.on(Hls.Events.ERROR, (_event, data) => {
        if (data?.fatal) mediaPlayback.message = `HLS 播放失败：${data.details || '未知错误'}`
      })
    } else if (element) {
      element.src = response.data.url
      element.play?.().catch(() => {})
    }
    hlsStatusTimer = window.setInterval(async () => {
      const result = await callSsh('hlsStatus', { token: mediaPlayback.hlsToken })
      if (result?.ok && result.data?.status === 'cached') {
        mediaPlayback.message = '已缓存到远端'
        clearInterval(hlsStatusTimer); hlsStatusTimer = null
        refreshRemoteMediaStatus(true)
      } else if (result?.ok && result.data?.status === 'failed') mediaPlayback.message = result.data.error || 'HLS 生成失败'
    }, 2000)
    return
  }
  nextTick(() => mediaElementRef.value?.play?.().catch(() => {}))
}

function playPreviousMedia() {
  if (mediaPlayback.currentIndex > 0) selectMediaQueueItem(mediaPlayback.currentIndex - 1)
}

function playNextMedia() {
  if (mediaPlayback.currentIndex < mediaPlayback.items.length - 1) {
    selectMediaQueueItem(mediaPlayback.currentIndex + 1)
  } else {
    mediaPlayback.message = '当前目录媒体已播放完毕'
  }
}

function handleMediaPlaybackError() {
  if (mediaPlayback.closing) return
  if (!mediaPlayerVisible.value || mediaPlayback.transcoding) {
    if (mediaPlayerVisible.value) mediaPlayback.message = '媒体流播放失败，请检查网络连接或 FFmpeg 编码器支持'
    return
  }
  if (!mediaPlayback.ffmpegAvailable) {
    mediaPlayback.message = 'Chromium 无法解码该媒体，且未检测到可用的 FFmpeg'
    return
  }
  mediaPlayback.transcoding = true
  mediaPlayback.message = '原始媒体解码失败，已切换为 FFmpeg 实时转码'
  mediaPlayback.url = mediaPlayback.transcodeUrl
  nextTick(() => mediaElementRef.value?.play?.().catch(() => {}))
}

async function closeMediaPlayback() {
  const token = mediaPlayback.token
  const hlsToken = mediaPlayback.hlsToken
  destroyHlsPlayer()
  mediaPlayback.closing = true
  mediaElementRef.value?.pause?.()
  mediaPlayback.url = ''
  mediaPlayback.token = ''
  mediaPlayback.hlsToken = ''
  mediaPlayback.items = []
  mediaPlayback.currentIndex = 0
  if (token) await window.electronAPI?.ssh?.closeMedia?.(token)
  if (hlsToken) await window.electronAPI?.ssh?.closeMedia?.(hlsToken)
}

function getArchiveType(name) {
  const lower = (name || '').toLowerCase()
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz'
  if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2')) return 'tar.bz2'
  if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz'
  if (lower.endsWith('.tar.zst')) return 'tar.zst'
  if (lower.endsWith('.tar')) return 'tar'
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.gz')) return 'gz'
  if (lower.endsWith('.bz2')) return 'bz2'
  if (lower.endsWith('.xz')) return 'xz'
  if (lower.endsWith('.7z')) return '7z'
  if (lower.endsWith('.rar')) return 'rar'
  return ''
}

function buildExtractCommand(filePath, targetDir, archiveType) {
  const dir = targetDir ? `mkdir -p '${targetDir}' && cd '${targetDir}' && ` : ''
  const tDir = targetDir ? ` -C '${targetDir}'` : ''
  switch (archiveType) {
    case 'tar.gz': return `${dir ? `mkdir -p '${targetDir}' && ` : ''}tar -xzvf '${filePath}'${tDir} 2>&1`
    case 'tar.bz2': return `${dir ? `mkdir -p '${targetDir}' && ` : ''}tar -xjvf '${filePath}'${tDir} 2>&1`
    case 'tar.xz': return `${dir ? `mkdir -p '${targetDir}' && ` : ''}tar -xJvf '${filePath}'${tDir} 2>&1`
    case 'tar.zst': return `${dir ? `mkdir -p '${targetDir}' && ` : ''}tar --zstd -xvf '${filePath}'${tDir} 2>&1`
    case 'tar': return `${dir ? `mkdir -p '${targetDir}' && ` : ''}tar -xvf '${filePath}'${tDir} 2>&1`
    case 'zip': return `${dir}unzip -o '${filePath}'${targetDir ? ` -d '${targetDir}'` : ''} 2>&1`
    case 'gz': return `${dir}gunzip -k '${filePath}' 2>&1`
    case 'bz2': return `${dir}bunzip2 -k '${filePath}' 2>&1`
    case 'xz': return `${dir}unxz -k '${filePath}' 2>&1`
    case '7z': return `${dir}7z x -y '${filePath}'${targetDir ? ` -o'${targetDir}'` : ''} 2>&1`
    case 'rar': return `${dir}unrar x -o+ '${filePath}'${targetDir ? ` '${targetDir}/'` : ''} 2>&1`
    default: return ''
  }
}

function openExtractDialog(row, scope = 'main') {
  extractScope.value = scope
  extractFileName.value = row.name
  extractTargetDir.value = ''
  extractDeleteAfter.value = false
  extractStatus.value = 'idle'
  extractLog.value = ''
  extractDirPickerVisible.value = false
  extractDialogVisible.value = true
}

async function openExtractDirPicker() {
  const startPath = extractTargetDir.value.trim() || sftpScopePath(extractScope.value) || '/'
  extractDirPickerVisible.value = true
  await loadExtractDirPicker(startPath)
}

async function loadExtractDirPicker(dirPath) {
  extractDirPickerLoading.value = true
  extractDirPickerPath.value = dirPath
  extractDirPickerItems.value = []
  const res = await callSsh('exec', activeConnectionId.value, `ls -1pA '${dirPath}' 2>/dev/null`)
  if (res?.ok && res.data?.code === 0) {
    extractDirPickerItems.value = res.data.stdout.trim().split('\n')
      .filter((name) => name.endsWith('/'))
      .map((name) => ({ name: name.replace(/\/$/, '') }))
  }
  extractDirPickerLoading.value = false
}

async function extractDirPickerEnter(name) {
  const next = extractDirPickerPath.value === '/' ? '/' + name : extractDirPickerPath.value + '/' + name
  await loadExtractDirPicker(next)
}

async function extractDirPickerGoUp() {
  const parts = extractDirPickerPath.value.split('/').filter(Boolean)
  parts.pop()
  await loadExtractDirPicker('/' + parts.join('/'))
}

function confirmExtractDirPicker() {
  extractTargetDir.value = extractDirPickerPath.value
  extractDirPickerVisible.value = false
}

function scrollExtractLog() {
  nextTick(() => {
    if (extractLogRef.value) extractLogRef.value.scrollTop = extractLogRef.value.scrollHeight
  })
}

async function doExtract() {
  const fileName = extractFileName.value
  const archiveType = getArchiveType(fileName)
  if (!archiveType) { ElMessage.error('不支持的压缩格式'); return }

  const filePath = joinRemote(sftpScopePath(extractScope.value), fileName)
  const targetDir = extractTargetDir.value.trim()
  const cmd = buildExtractCommand(filePath, targetDir, archiveType)
  if (!cmd) { ElMessage.error('无法构建解压命令'); return }

  extractStatus.value = 'running'
  extractLog.value = `$ ${cmd}\n`
  scrollExtractLog()

  const checkToolCmd = archiveType === 'zip' ? 'which unzip' : archiveType === '7z' ? 'which 7z' : archiveType === 'rar' ? 'which unrar' : ''
  if (checkToolCmd) {
    const checkRes = await callSsh('exec', activeConnectionId.value, `${checkToolCmd} 2>/dev/null`)
    if (checkRes?.ok && checkRes.data?.code !== 0) {
      const toolName = checkToolCmd.split(' ')[1]
      extractLog.value += `\n❌ 未找到 ${toolName}，请先安装: sudo apt install ${toolName} 或 sudo yum install ${toolName}\n`
      extractStatus.value = 'error'
      scrollExtractLog()
      return
    }
  }

  const res = await callSsh('exec', activeConnectionId.value, cmd)
  if (res?.ok) {
    const output = (res.data?.stdout || '') + (res.data?.stderr || '')
    extractLog.value += output
    scrollExtractLog()
    if (res.data?.code === 0) {
      extractLog.value += '\n✅ 解压完成\n'
      extractStatus.value = 'done'
      if (extractDeleteAfter.value) {
        extractLog.value += `\n正在删除压缩包 ${fileName}...\n`
        scrollExtractLog()
        await callSsh('exec', activeConnectionId.value, `rm -f '${filePath}'`)
        extractLog.value += `已删除 ${fileName}\n`
      }
      await reloadSftpScope(extractScope.value)
    } else {
      extractLog.value += '\n❌ 解压失败\n'
      extractStatus.value = 'error'
    }
  } else {
    extractLog.value += `\n❌ 执行失败: ${res?.error || '未知错误'}\n`
    extractStatus.value = 'error'
  }
  scrollExtractLog()
}

function formatExtension(format) {
  const map = { 'tar.gz': '.tar.gz', 'tar.bz2': '.tar.bz2', 'tar.xz': '.tar.xz', 'zip': '.zip', '7z': '.7z' }
  return map[format] || '.tar.gz'
}

function openCompressDialog(row, scope = 'main') {
  compressScope.value = scope
  compressDirName.value = row.name
  compressFormat.value = 'tar.gz'
  compressOutputName.value = row.name + '.tar.gz'
  compressLevel.value = 'default'
  compressDeleteAfter.value = false
  compressStatus.value = 'idle'
  compressLog.value = ''
  compressDialogVisible.value = true
}

function updateCompressOutputName() {
  const baseName = compressDirName.value.replace(/\.[^.]+$/, '')
  compressOutputName.value = baseName + formatExtension(compressFormat.value)
}

function buildCompressCommand(dirPath, outputPath, format, level) {
  const levelFlag = (defaultFlag, fastFlag, bestFlag) => level === 'fast' ? fastFlag : level === 'best' ? bestFlag : defaultFlag
  switch (format) {
    case 'tar.gz': {
      const env = level === 'fast' ? 'GZIP=-1 ' : level === 'best' ? 'GZIP=-9 ' : ''
      return `${env}tar -czvf '${outputPath}' '${dirPath}' 2>&1`
    }
    case 'tar.bz2': {
      const env = level === 'fast' ? 'BZIP2=-1 ' : level === 'best' ? 'BZIP2=-9 ' : ''
      return `${env}tar -cjvf '${outputPath}' '${dirPath}' 2>&1`
    }
    case 'tar.xz': {
      const env = level === 'fast' ? 'XZ_OPT=-1 ' : level === 'best' ? 'XZ_OPT=-9 ' : ''
      return `${env}tar -cJvf '${outputPath}' '${dirPath}' 2>&1`
    }
    case 'zip':
      return `zip -r ${levelFlag('-6', '-1', '-9')} '${outputPath}' '${dirPath}' 2>&1`
    case '7z':
      return `7z a ${levelFlag('', '-mx=1', '-mx=9')} '${outputPath}' '${dirPath}' 2>&1`
    default:
      return ''
  }
}

function scrollCompressLog() {
  nextTick(() => {
    if (compressLogRef.value) compressLogRef.value.scrollTop = compressLogRef.value.scrollHeight
  })
}

async function doCompress() {
  const dirName = compressDirName.value
  const format = compressFormat.value
  const outputName = compressOutputName.value.trim() || dirName + formatExtension(format)
  const parentDir = sftpScopePath(compressScope.value)
  const dirPath = dirName
  const outputPath = joinRemote(parentDir, outputName)

  const checkToolCmd = format === 'zip' ? 'which zip' : format === '7z' ? 'which 7z' : ''
  compressStatus.value = 'running'
  compressLog.value = ''

  if (checkToolCmd) {
    const checkRes = await callSsh('exec', activeConnectionId.value, `${checkToolCmd} 2>/dev/null`)
    if (checkRes?.ok && checkRes.data?.code !== 0) {
      const toolName = checkToolCmd.split(' ')[1]
      compressLog.value += `❌ 未找到 ${toolName}，请先安装: sudo apt install ${toolName} 或 sudo yum install ${toolName}\n`
      compressStatus.value = 'error'
      scrollCompressLog()
      return
    }
  }

  const cdCmd = `cd '${parentDir}' && `
  const cmd = cdCmd + buildCompressCommand(dirPath, outputPath, format, compressLevel.value)
  compressLog.value += `$ ${cmd}\n`
  scrollCompressLog()

  const res = await callSsh('exec', activeConnectionId.value, cmd)
  if (res?.ok) {
    const output = (res.data?.stdout || '') + (res.data?.stderr || '')
    compressLog.value += output
    scrollCompressLog()
    if (res.data?.code === 0) {
      const sizeRes = await callSsh('exec', activeConnectionId.value, `stat -c%s '${outputPath}' 2>/dev/null`)
      const sizeStr = sizeRes?.ok ? (sizeRes.data?.stdout || '').trim() : ''
      compressLog.value += `\n✅ 压缩完成${sizeStr ? ' (' + formatBytes(parseInt(sizeStr)) + ')' : ''}\n`
      compressStatus.value = 'done'
      if (compressDeleteAfter.value) {
        compressLog.value += `\n正在删除源文件夹 ${dirName}...\n`
        scrollCompressLog()
        await callSsh('exec', activeConnectionId.value, `rm -rf '${joinRemote(parentDir, dirName)}'`)
        compressLog.value += `已删除 ${dirName}\n`
      }
      await reloadSftpScope(compressScope.value)
    } else {
      compressLog.value += '\n❌ 压缩失败\n'
      compressStatus.value = 'error'
    }
  } else {
    compressLog.value += `\n❌ 执行失败: ${res?.error || '未知错误'}\n`
    compressStatus.value = 'error'
  }
  scrollCompressLog()
}

async function startTunnel() {
  activeState.value.startingTunnel = true
  try {
    const response = await callSsh('startTunnel', { ...activeState.value.tunnelForm, profileId: activeConnectionId.value })
    if (!response?.ok) {
      ElMessage.error(response?.error || '启动映射失败')
      return
    }
    await refreshAll()
  } finally {
    activeState.value.startingTunnel = false
  }
}

async function stopTunnel(row) {
  const response = await callSsh('stopTunnel', row.id)
  if (!response?.ok) {
    ElMessage.error(response?.error || '停止映射失败')
    return
  }
  await refreshAll()
}

function formatMtime(value) {
  if (!value) return '-'
  return new Date(Number(value) * 1000).toLocaleString()
}

function formatDate(value) {
  if (!value) return '-'
  return new Date(value).toLocaleString()
}

function formatConnectionTime(value) {
  return value ? formatDate(value) : '未记录'
}
</script>

<style scoped>
.shadow-soft { box-shadow: 0 4px 14px rgba(15, 23, 42, 0.06); }
.ssh-tabs :deep(.el-tabs__content) { overflow: visible; }
.ssh-session-bar {
  border: 1px solid rgba(203, 213, 225, 0.72);
  border-radius: 18px;
  background:
    linear-gradient(135deg, rgba(255,255,255,0.98), rgba(248,250,252,0.92)),
    radial-gradient(circle at 12% 0%, rgba(20,184,166,0.10), transparent 34%);
  padding: 12px;
  box-shadow: 0 18px 40px rgba(15, 23, 42, 0.07);
  backdrop-filter: blur(16px);
}
.connection-tab {
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr) 28px;
  gap: 0 9px;
  min-width: 180px;
  max-width: 260px;
  border: 1px solid rgba(203, 213, 225, 0.86);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.76);
  padding: 9px 8px 9px 12px;
  text-align: left;
  color: #334155;
  box-shadow: 0 8px 22px rgba(15, 23, 42, 0.04);
  transition: transform .16s ease, border-color .16s ease, box-shadow .16s ease, background .16s ease;
}
.connection-tab small { grid-column: 2; color: #64748b; font-size: 12px; }
.connection-tab .session-close { grid-column: 3; grid-row: 1 / span 2; align-self: center; opacity: .65; }
.session-status-dot {
  grid-column: 1;
  grid-row: 1 / span 2;
  align-self: center;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: #10b981;
  box-shadow: 0 0 0 4px rgba(16, 185, 129, 0.13);
}
.connection-tab:hover,
.connection-tab.is-active {
  border-color: rgba(37, 99, 235, 0.55);
  background: linear-gradient(135deg, #ffffff, #eff6ff);
  box-shadow: 0 16px 30px rgba(37, 99, 235, 0.11);
  transform: translateY(-1px);
}
.session-add {
  box-shadow: 0 12px 26px rgba(37, 99, 235, 0.20);
}
.connection-context-menu {
  position: fixed;
  z-index: 5000;
  width: 202px;
  overflow: hidden;
  border: 1px solid rgba(203, 213, 225, .9);
  border-radius: 12px;
  background: rgba(255, 255, 255, .98);
  padding: 6px;
  box-shadow: 0 18px 45px rgba(15, 23, 42, .2);
  backdrop-filter: blur(12px);
}
.connection-context-menu button {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  padding: 9px 10px;
  color: #334155;
  font-size: 13px;
  text-align: left;
}
.connection-context-menu button:hover { background: #eff6ff; color: #1d4ed8; }
.connection-context-menu button span {
  display: inline-flex;
  width: 28px;
  height: 22px;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: #e2e8f0;
  color: #475569;
  font-size: 10px;
  font-weight: 700;
}
.quick-dns-preview {
  display: flex;
  align-items: center;
  gap: 10px;
  border-radius: 10px;
  background: #f8fafc;
  padding: 11px 12px;
}
.quick-dns-preview span { border-radius: 6px; background: #dbeafe; padding: 3px 8px; color: #1d4ed8; font-weight: 700; }
.quick-dns-preview code { overflow-wrap: anywhere; color: #334155; }
.history-card,
.saved-profile {
  display: grid;
  gap: 10px;
  border: 1px solid rgba(226, 232, 240, 0.92);
  border-radius: 16px;
  background:
    linear-gradient(135deg, rgba(255,255,255,0.98), rgba(248,250,252,0.96));
  padding: 15px;
  text-align: left;
  box-shadow: 0 10px 24px rgba(15, 23, 42, 0.04);
  transition: transform .16s ease, border-color .16s ease, box-shadow .16s ease;
}
.saved-profile {
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
}
.history-card:hover,
.saved-profile:hover {
  border-color: rgba(37, 99, 235, 0.36);
  box-shadow: 0 16px 32px rgba(15, 23, 42, 0.08);
  transform: translateY(-2px);
}
.profile-card-head {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 10px;
}
.profile-card-head strong {
  display: block;
  color: #0f172a;
  font-size: 14px;
}
.profile-card-head small,
.profile-meta {
  display: block;
  color: #64748b;
  font-size: 12px;
}
.server-mark {
  width: 34px;
  height: 34px;
  border-radius: 11px;
  background:
    linear-gradient(135deg, #1e293b, #2563eb);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.24), 0 10px 20px rgba(37,99,235,.14);
  flex: 0 0 auto;
  position: relative;
}
.server-mark::after {
  content: "";
  position: absolute;
  left: 9px;
  right: 9px;
  top: 10px;
  height: 2px;
  border-radius: 999px;
  background: rgba(255,255,255,.72);
  box-shadow: 0 6px 0 rgba(255,255,255,.52);
}
.connection-dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  margin-bottom: 16px;
  border-radius: 16px;
  border: 1px solid rgba(226,232,240,.82);
  background: linear-gradient(135deg, #f8fafc, #ffffff);
  padding: 14px;
}
.connection-dialog-head h2 {
  margin: 0;
  color: #0f172a;
  font-size: 16px;
  font-weight: 700;
}
.connection-dialog-head p {
  margin: 4px 0 0;
  color: #64748b;
  font-size: 12px;
}
.config-manager {
  display: grid;
  grid-template-columns: 310px minmax(0, 1fr);
  gap: 14px;
  height: calc(84vh - 160px);
  min-height: 300px;
}
.config-tree-wrapper {
  overflow-y: auto;
  border-radius: 18px;
}
.config-tree {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-height: 100%;
  border: 1px solid rgba(226,232,240,.9);
  border-radius: 18px;
  background:
    linear-gradient(180deg, rgba(255,255,255,.98), rgba(248,250,252,.94)),
    radial-gradient(circle at 20% 0%, rgba(37,99,235,.08), transparent 34%);
  padding: 10px;
}
.config-tree-search {
  position: sticky;
  top: 0;
  z-index: 1;
  margin-bottom: 4px;
  padding-bottom: 6px;
  background: linear-gradient(180deg, rgba(255,255,255,.98) 70%, rgba(255,255,255,0));
}
.config-tree-search :deep(.el-input__wrapper) {
  border-radius: 10px;
  box-shadow: 0 0 0 1px rgba(203,213,225,.82) inset;
}
.tree-node {
  display: grid;
  grid-template-columns: 22px 20px minmax(0, 1fr);
  align-items: center;
  gap: 7px;
  min-height: 38px;
  border: 1px solid transparent;
  border-radius: 12px;
  color: #334155;
  font-size: 13px;
  text-align: left;
  transition: background .16s ease, border-color .16s ease, box-shadow .16s ease, transform .16s ease;
}
.tree-node small {
  grid-column: 3;
  margin-top: -4px;
  color: #94a3b8;
  font-size: 11px;
}
.tree-node:hover,
.tree-node.is-active {
  border-color: rgba(37,99,235,.24);
  background: rgba(239,246,255,.86);
  color: #1d4ed8;
  box-shadow: 0 8px 18px rgba(37,99,235,.08);
  transform: translateX(1px);
}
.tree-node.is-multi-selected {
  border-color: rgba(22,163,74,.34);
  background: rgba(240,253,244,.94);
  color: #15803d;
  box-shadow: inset 3px 0 0 #22c55e;
}
.tree-node.drag-over {
  border-color: rgba(37,99,235,.7);
  background: rgba(219,234,254,.6);
  box-shadow: 0 0 0 2px rgba(37,99,235,.22);
}
.tree-node.drag-insert-before {
  border-top: 2px solid #2563eb;
}
.tree-node.drag-insert-after {
  border-bottom: 2px solid #2563eb;
}
.tree-node[draggable="true"] {
  cursor: grab;
}
.tree-node[draggable="true"]:active {
  cursor: grabbing;
  opacity: 0.6;
}
.tree-expander,
.tree-spacer {
  display: grid;
  width: 20px;
  height: 20px;
  place-items: center;
}
.tree-expander :deep(.el-icon) {
  transition: transform .16s ease;
}
.config-editor-wrapper {
  overflow-y: auto;
  border-radius: 18px;
}
.config-editor {
  min-width: 0;
  min-height: 100%;
  border: 1px solid rgba(226,232,240,.9);
  border-radius: 18px;
  background: #ffffff;
  padding: 14px;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.8);
}
.config-editor-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
  border-radius: 14px;
  background: linear-gradient(135deg, #f8fafc, #ffffff);
  padding: 12px;
}
.config-editor-head h3 {
  margin: 0;
  color: #0f172a;
  font-size: 16px;
  font-weight: 700;
}
.config-editor-head p {
  margin: 4px 0 0;
  color: #64748b;
  font-size: 12px;
}
.config-empty-editor {
  display: grid;
  min-height: 420px;
  align-content: center;
  justify-items: center;
  gap: 10px;
  border: 1px dashed rgba(148,163,184,.55);
  border-radius: 16px;
  background: linear-gradient(135deg, #ffffff, #f8fafc);
  padding: 24px;
  text-align: center;
}
.config-empty-editor h3 {
  margin: 0;
  color: #0f172a;
  font-size: 18px;
  font-weight: 700;
}
.config-empty-editor p {
  max-width: 360px;
  margin: 0 0 4px;
  color: #64748b;
  font-size: 13px;
}
.config-empty-icon {
  display: grid;
  width: 54px;
  height: 54px;
  place-items: center;
  border-radius: 16px;
  background: #eff6ff;
  color: #2563eb;
  font-size: 24px;
}
.folder-browser {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 14px;
  min-height: 480px;
}
.folder-sidebar {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow: auto;
  border: 1px solid rgba(226,232,240,.9);
  border-radius: 16px;
  background: linear-gradient(180deg, #ffffff, #f8fafc);
  padding: 8px;
}
.folder-node {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  border-radius: 10px;
  color: #475569;
  font-size: 13px;
  text-align: left;
  transition: background .16s ease, color .16s ease, transform .16s ease;
}
.folder-node:hover,
.folder-node.is-active {
  background: #eff6ff;
  color: #1d4ed8;
}
.folder-node:hover { transform: translateX(1px); }
.folder-content {
  min-width: 0;
  border: 1px solid rgba(226,232,240,.9);
  border-radius: 16px;
  background: #ffffff;
  padding: 12px;
}
.folder-content-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  border-radius: 12px;
  background: #f8fafc;
  padding: 10px 12px;
}
.folder-card {
  display: flex;
  align-items: center;
  gap: 11px;
  border: 1px solid rgba(226,232,240,.92);
  border-radius: 16px;
  background: linear-gradient(135deg, #ffffff, #f8fafc);
  padding: 14px;
  text-align: left;
  transition: transform .16s ease, border-color .16s ease, box-shadow .16s ease;
}
.folder-card:hover {
  border-color: rgba(37, 99, 235, 0.32);
  box-shadow: 0 14px 28px rgba(15,23,42,.07);
  transform: translateY(-2px);
}
.folder-card strong {
  display: block;
  color: #0f172a;
  font-size: 14px;
}
.folder-card small {
  color: #64748b;
  font-size: 12px;
}
.folder-card-mark {
  display: grid;
  width: 36px;
  height: 36px;
  place-items: center;
  border-radius: 12px;
  background: #eff6ff;
  color: #2563eb;
  flex: 0 0 auto;
}
.terminal-window-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
  align-items: center;
  border: 1px solid rgba(226,232,240,.86);
  border-radius: 16px;
  background: linear-gradient(135deg, #ffffff, #f8fafc);
  padding: 8px;
}
.terminal-window-tab {
  display: grid;
  grid-template-columns: 12px minmax(0, 1fr) 24px;
  align-items: center;
  gap: 7px;
  min-width: 118px;
  max-width: 180px;
  border: 1px solid transparent;
  border-radius: 12px;
  background: transparent;
  padding: 7px 5px 7px 10px;
  color: #334155;
  font-size: 13px;
  transition: background .16s ease, border-color .16s ease, box-shadow .16s ease, transform .16s ease;
}
.terminal-window-tab.is-active,
.terminal-window-tab:hover {
  border-color: rgba(148,163,184,.42);
  background: #ffffff;
  box-shadow: 0 8px 18px rgba(15,23,42,.05);
  transform: translateY(-1px);
}
.terminal-tab-glyph {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: #94a3b8;
}
.terminal-window-tab.is-active .terminal-tab-glyph {
  background: #22c55e;
  box-shadow: 0 0 0 4px rgba(34,197,94,.12);
}
.terminal-close { opacity: .55; }
.terminal-add {
  border-style: dashed;
  background: rgba(239,246,255,.72);
}
.terminal-sftp-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 292px;
  align-items: stretch;
  gap: 12px;
  min-width: 0;
}
.terminal-frame {
  display: flex;
  flex-direction: column;
  height: 556px;
  min-width: 0;
  overflow: hidden;
  border: 1px solid rgba(30, 41, 59, 0.86);
  border-radius: 16px;
  background: #0f172a;
  box-shadow: 0 22px 46px rgba(15, 23, 42, 0.18);
}
.terminal-frame-chrome {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
  background: linear-gradient(180deg, #172033, #111827);
  padding: 0 12px;
}
.terminal-frame-chrome span {
  width: 10px;
  height: 10px;
  border-radius: 999px;
}
.terminal-frame-chrome span:nth-child(1) { background: #fb7185; }
.terminal-frame-chrome span:nth-child(2) { background: #facc15; }
.terminal-frame-chrome span:nth-child(3) { background: #34d399; }
.terminal-frame-chrome strong {
  margin-left: 8px;
  color: #cbd5e1;
  font-size: 12px;
  font-weight: 600;
}
.terminal-host {
  box-sizing: border-box;
  flex: 1;
  height: auto;
  min-height: 0;
  max-height: none;
  overflow: hidden;
  background: #0f172a;
  padding: 10px;
}
.terminal-host :deep(.xterm) {
  height: 100%;
}
.mini-sftp {
  position: relative;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  height: 556px;
  min-width: 0;
  overflow: hidden;
  border: 1px solid #dbe4f0;
  border-radius: 16px;
  background: #fff;
  box-shadow: 0 18px 38px rgba(15, 23, 42, .08);
  transition: border-color .16s ease, box-shadow .16s ease;
}
.mini-sftp.is-drag-over { border-color: #409eff; box-shadow: 0 0 0 3px rgba(64,158,255,.14), 0 18px 38px rgba(15,23,42,.08); }
.mini-sftp-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; height: 40px; flex: 0 0 40px; padding: 0 8px 0 12px; border-bottom: 1px solid #edf1f7; background: linear-gradient(180deg,#f8fafc,#f1f5f9); }
.mini-sftp-title { display: inline-flex; align-items: center; gap: 6px; color: #334155; font-size: 12px; font-weight: 700; }
.mini-sftp-loading { color: #409eff; font-size: 11px; }
.mini-sftp-head-actions { display: flex; align-items: center; justify-content: flex-end; gap: 3px; min-width: 0; }
.mini-sftp-head-actions button { display: inline-grid; place-items: center; width: 26px; height: 26px; border: 0; border-radius: 7px; background: transparent; padding: 0; color: #64748b; font-size: 15px; cursor: pointer; }
.mini-sftp-head-actions button:hover { background: #e0ecff; color: #2563eb; }
.mini-sftp-path-bar { display: flex; align-items: stretch; flex: 0 0 auto; min-width: 0; border-bottom: 1px solid #edf1f7; background: #fff; }
.mini-sftp-path { flex: 1; min-width: 0; overflow: hidden; border: 0; background: transparent; padding: 9px 5px 9px 12px; color: #64748b; font: 11px/1.25 Consolas, monospace; text-align: left; text-overflow: ellipsis; white-space: nowrap; cursor: text; }
.mini-sftp-copy-path { display: grid; place-items: center; flex: 0 0 34px; width: 34px; border: 0; background: transparent; color: #94a3b8; font-size: 14px; cursor: pointer; }
.mini-sftp-copy-path:hover { background: #eff6ff; color: #2563eb; }
.mini-sftp-files { flex: 1; min-height: 0; overflow: auto; padding: 6px; }
.mini-sftp-row { display: grid; grid-template-columns: 18px minmax(0,1fr) auto; align-items: center; gap: 7px; width: 100%; border: 0; border-radius: 8px; background: transparent; padding: 7px 8px; color: #334155; text-align: left; cursor: default; }
.mini-sftp-row:hover { background: #eff6ff; color: #2563eb; }
.mini-sftp-row > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.mini-sftp-row small { color: #94a3b8; font-size: 10px; }
.mini-sftp-empty { padding: 52px 12px; color: #94a3b8; font-size: 12px; line-height: 1.8; text-align: center; }
.mini-sftp-drop-hint { position: absolute; inset: 0; z-index: 3; display: grid; place-content: center; justify-items: center; gap: 10px; background: rgba(239,246,255,.94); color: #2563eb; font-size: 13px; line-height: 1.55; text-align: center; pointer-events: none; }
.mini-sftp-drop-hint .el-icon { font-size: 30px; }
.mini-sftp-context-menu { position: fixed; z-index: 5000; width: 168px; max-height: calc(100vh - 16px); overflow-y: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: rgba(255,255,255,.98); padding: 5px; box-shadow: 0 16px 42px rgba(15,23,42,.18); }
.mini-sftp-context-menu button { display: block; width: 100%; border: 0; border-radius: 7px; background: transparent; padding: 8px 10px; color: #334155; font-size: 12px; text-align: left; cursor: pointer; }
.mini-sftp-context-menu button:hover { background: #eff6ff; color: #2563eb; }
.mini-sftp-context-menu button.is-danger { color: #ef4444; }
@media (max-width: 1180px) {
  .terminal-sftp-layout { grid-template-columns: minmax(0, 1fr) 250px; }
}
.terminal-toolbar {
  border-top: 1px solid #e5e7eb;
  background: #f8fafc;
}
.toolbar-body { padding: 8px 12px; }
.toolbar-tabs :deep(.el-tabs__header) { margin-bottom: 8px; }
.toolbar-section { min-height: 80px; }
.tmux-workspace { display: grid; gap: 10px; padding: 4px 2px 8px; }
.tmux-toolbar-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.tmux-toolbar-head > div:first-child { display: grid; gap: 2px; }
.tmux-toolbar-head small, .tmux-session-copy small { color: #64748b; font-size: 12px; }
.tmux-session-list { display: grid; gap: 8px; max-height: 230px; overflow: auto; }
.tmux-session-row { display: flex; align-items: center; gap: 10px; padding: 9px 11px; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.tmux-session-copy { display: grid; flex: 1; min-width: 0; gap: 2px; }
.tmux-session-copy strong, .tmux-session-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tmux-status-dot { flex: 0 0 auto; width: 8px; height: 8px; border-radius: 50%; background: #94a3b8; }
.tmux-status-dot.is-attached { background: #10b981; box-shadow: 0 0 0 3px rgba(16,185,129,.13); }
.preset-workspace { padding: 4px 2px 8px; }
.preset-toolbar-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 12px; }
.preset-heading { display: flex; align-items: center; gap: 10px; min-width: 150px; }
.preset-heading > span:last-child { display: flex; flex-direction: column; line-height: 1.25; }
.preset-heading strong { color: #172033; font-size: 15px; }
.preset-heading small { margin-top: 3px; color: #94a3b8; font-size: 11px; }
.preset-heading-icon { display: grid; place-items: center; width: 36px; height: 36px; border-radius: 12px; color: #fff; font-size: 18px; background: linear-gradient(135deg, #6366f1, #8b5cf6); box-shadow: 0 7px 18px rgba(99, 102, 241, .25); }
.preset-head-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.preset-head-actions :deep(.el-button) { margin-left: 0; border-radius: 9px; }
.preset-search { margin-bottom: 12px; }
.preset-search :deep(.el-input__wrapper) { border-radius: 11px; box-shadow: 0 0 0 1px #e2e8f0 inset; background: rgba(255, 255, 255, .88); }
.preset-search :deep(.el-input__wrapper.is-focus) { box-shadow: 0 0 0 1px #818cf8 inset, 0 4px 14px rgba(99, 102, 241, .1); }
.preset-tree { max-height: 390px; overflow-y: auto; padding: 2px 5px 6px 2px; scrollbar-width: thin; scrollbar-color: #cbd5e1 transparent; }
.preset-node { --indent: calc(var(--preset-depth) * 22px); position: relative; display: flex; align-items: center; gap: 10px; margin: 6px 2px 6px var(--indent); border: 1px solid transparent; border-radius: 13px; transition: transform .18s ease, border-color .18s ease, box-shadow .18s ease, background .18s ease; }
.preset-node.is-nested::before { content: ''; position: absolute; left: -13px; top: -8px; bottom: -8px; width: 1px; background: linear-gradient(#e2e8f0, #c7d2fe, #e2e8f0); }
.preset-node.is-group { min-height: 46px; padding: 6px 8px; background: linear-gradient(100deg, #f8fafc, #f5f3ff); border-color: #e9e7ff; }
.preset-node.is-group:hover { border-color: #c7d2fe; box-shadow: 0 6px 18px rgba(99, 102, 241, .08); }
.preset-node.is-command { min-height: 62px; padding: 10px 10px 10px 12px; background: #fff; border-color: #e8edf4; box-shadow: 0 2px 8px rgba(15, 23, 42, .035); }
.preset-node.is-command:hover { z-index: 1; transform: translateY(-1px); border-color: #c7d2fe; box-shadow: 0 9px 24px rgba(79, 70, 229, .1); }
.preset-group-btn { display: flex; align-items: center; gap: 9px; flex: 1; min-width: 0; color: #334155; background: none; border: 0; cursor: pointer; padding: 0; text-align: left; }
.preset-chevron { display: grid; place-items: center; color: #94a3b8; transition: transform .2s ease; }
.preset-chevron.is-open { transform: rotate(90deg); color: #6366f1; }
.preset-type-icon { display: grid; place-items: center; flex: 0 0 auto; width: 31px; height: 31px; border-radius: 9px; }
.preset-type-icon.group { color: #7c3aed; background: #ede9fe; font-size: 16px; }
.preset-type-icon.command { color: #059669; background: #ecfdf5; font: 700 14px/1 Consolas, monospace; }
.preset-group-copy { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.preset-group-copy strong { overflow: hidden; color: #334155; font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.preset-group-copy small { flex: 0 0 auto; color: #a1aab8; font-size: 10px; }
.preset-command-body { display: flex; flex: 1; flex-direction: column; gap: 4px; min-width: 0; }
.preset-command-title { display: flex; align-items: center; gap: 7px; }
.preset-command-title strong { overflow: hidden; color: #1e293b; font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.preset-param-count { flex: 0 0 auto; padding: 2px 6px; border-radius: 999px; color: #7c3aed; font-size: 9px; background: #f3e8ff; }
.preset-command-body code { overflow: hidden; color: #64748b; font: 11px/1.45 "Cascadia Code", Consolas, monospace; text-overflow: ellipsis; white-space: nowrap; }
.preset-command-body > small { overflow: hidden; color: #a1aab8; font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.preset-row-actions { display: flex; align-items: center; gap: 1px; flex: 0 0 auto; opacity: .48; transition: opacity .18s ease; }
.preset-node:hover .preset-row-actions { opacity: 1; }
.preset-row-actions :deep(.el-button) { margin-left: 0; width: 28px; height: 28px; }
.command-actions :deep(.el-button--primary) { box-shadow: 0 5px 12px rgba(64, 158, 255, .22); }
.preset-empty { display: flex; align-items: center; flex-direction: column; padding: 34px 16px; color: #94a3b8; text-align: center; }
.preset-empty > span { display: grid; place-items: center; width: 44px; height: 44px; margin-bottom: 9px; border-radius: 14px; color: #8b5cf6; font-size: 20px; background: #f3e8ff; }
.preset-empty strong { color: #64748b; font-size: 13px; }
.preset-empty small { margin-top: 4px; font-size: 11px; }
@media (max-width: 780px) {
  .preset-toolbar-head { align-items: flex-start; flex-direction: column; }
  .preset-head-actions { justify-content: flex-start; }
  .preset-node { --indent: calc(var(--preset-depth) * 12px); }
  .preset-row-actions { opacity: 1; }
}
.preset-params-area { width: 100%; }
.preset-params-tags { display: flex; flex-wrap: wrap; min-height: 28px; }
.file-editor-textarea :deep(textarea) { font-family: Consolas, "Cascadia Mono", "Liberation Mono", monospace; font-size: 13px; line-height: 1.6; }
.monitor-panel { min-height: 400px; }
.monitor-grid {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 320px;
  gap: 12px;
  overflow-x: auto;
  overflow-y: hidden;
  padding-bottom: 8px;
  scrollbar-gutter: stable;
}
.monitor-card { background: #f8fafc; border: 1px solid #e5e7eb; border-radius: 10px; padding: 14px 16px; }
.monitor-summary-card {
  width: 320px;
  height: 220px;
  overflow: auto;
}
.bandwidth-card {
  width: min(652px, 100%);
  height: 230px;
  overflow: hidden;
}
.monitor-panel :deep(.el-progress-bar__inner) { transition: none !important; }
.monitor-card-title { font-size: 13px; font-weight: 600; color: #374151; margin-bottom: 10px; }
.monitor-kv { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: #6b7280; padding: 3px 0; }
.monitor-kv strong { color: #1f2937; font-weight: 500; text-align: right; max-width: 65%; word-break: break-all; }
.physical-disk-item { padding: 12px 0; border-bottom: 1px solid #f0f0f0; }
.physical-disk-item:first-child { padding-top: 0; }
.physical-disk-item:last-child { border-bottom: none; padding-bottom: 0; }
.bandwidth-chart { padding: 4px 0; }
.bandwidth-chart-area { display: flex; gap: 4px; height: 140px; }
.bandwidth-y-labels { display: flex; flex-direction: column; justify-content: space-between; width: 70px; text-align: right; font-size: 10px; color: #9ca3af; padding-right: 6px; }
.bandwidth-bars { display: flex; align-items: flex-end; gap: 2px; flex: 1; border-bottom: 1px solid #e5e7eb; border-left: 1px solid #e5e7eb; padding: 0 2px; }
.bandwidth-bar-group { display: flex; gap: 1px; flex: 1; align-items: flex-end; height: 100%; min-width: 0; }
.bandwidth-bar { flex: 1; min-width: 0; border-radius: 2px 2px 0 0; transition: none; }
.bandwidth-bar-rx { background: #60a5fa; }
.bandwidth-bar-tx { background: #4ade80; }
.sftp-action-bar { display: flex; align-items: center;gap: 4px; }
.sftp-sort-bar { display: inline-flex; align-items: center; gap: 4px; margin-left: 4px; }
.extract-log { background: #0f172a; color: #e5e7eb; border-radius: 8px; padding: 12px; max-height: 400px; overflow-y: auto; font-family: Consolas, "Cascadia Mono", monospace; font-size: 12px; scroll-behavior: smooth; }
.extract-log pre { margin: 0; white-space: pre-wrap; word-break: break-all; }
.extract-dir-picker { background: #f8fafc; border: 1px solid #e5e7eb; border-radius: 8px; padding: 10px 12px; margin-bottom: 12px; }
.extract-dir-list { border: 1px solid #e5e7eb; border-radius: 6px; max-height: 220px; overflow-y: auto; background: #fff; }
.extract-dir-item { display: flex; align-items: center; gap: 6px; padding: 6px 10px; cursor: pointer; font-size: 13px; border-bottom: 1px solid #f5f5f5; transition: background .15s; }
.extract-dir-item:last-child { border-bottom: none; }
.extract-dir-item:hover { background: #f0f7ff; }
.ssh-edit-form {
  display: grid;
  gap: 10px;
}
.form-section {
  border: 1px solid rgba(226,232,240,.9);
  border-radius: 16px;
  background: linear-gradient(135deg, #ffffff, #f8fafc);
  padding: 12px 12px 1px;
}
.form-section-title {
  margin-bottom: 8px;
  color: #0f172a;
  font-size: 13px;
  font-weight: 700;
}
.jump-host-item {
  border: 1px dashed rgba(148, 163, 184, .5);
  border-radius: 10px;
  padding: 8px 10px 0;
  margin-bottom: 10px;
  background: rgba(241, 245, 249, .5);
}
.jump-host-item + .jump-host-item {
  margin-top: 0;
}
.profile-overview-grid,
.profile-endpoint-grid,
.profile-auth-grid,
.jump-host-endpoint-grid,
.jump-host-auth-grid {
  display: grid;
  gap: 10px;
}
.profile-overview-grid { grid-template-columns: minmax(150px, 1.15fr) minmax(140px, .9fr) 150px; }
.profile-endpoint-grid { grid-template-columns: minmax(180px, 1.4fr) 105px minmax(130px, .8fr); }
.profile-auth-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.jump-host-endpoint-grid { grid-template-columns: minmax(170px, 1.35fr) 100px minmax(120px, .8fr); }
.jump-host-auth-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.ssh-edit-form :deep(.el-form-item) { margin-bottom: 10px; }
@media (max-width: 980px) {
  .profile-overview-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .profile-overview-grid > :last-child { grid-column: span 2; max-width: 180px; }
  .jump-host-auth-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 760px) {
  .profile-overview-grid,
  .profile-endpoint-grid,
  .profile-auth-grid,
  .jump-host-endpoint-grid,
  .jump-host-auth-grid { grid-template-columns: 1fr; }
  .profile-overview-grid > :last-child { grid-column: auto; max-width: none; }
}
.remote-import-manager {
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  gap: 14px;
  min-height: 560px;
}
.remote-import-list {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 8px;
  overflow: auto;
  border: 1px solid rgba(226,232,240,.9);
  border-radius: 16px;
  background: linear-gradient(180deg, #ffffff, #f8fafc);
  padding: 10px;
}
.remote-import-list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 2px 6px;
  color: #0f172a;
  font-size: 13px;
}
.remote-source-item {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  border: 1px solid rgba(226,232,240,.9);
  border-radius: 12px;
  background: #ffffff;
  padding: 10px;
  text-align: left;
  transition: background .16s ease, border-color .16s ease, box-shadow .16s ease;
}
.remote-source-item:hover,
.remote-source-item.is-active {
  border-color: rgba(37,99,235,.32);
  background: #eff6ff;
  box-shadow: 0 10px 20px rgba(37,99,235,.08);
}
.remote-source-main {
  display: grid;
  min-width: 0;
  gap: 3px;
}
.remote-source-main strong {
  color: #0f172a;
  font-size: 13px;
}
.remote-source-main small,
.remote-source-sync {
  color: #64748b;
  font-size: 11px;
}
.remote-import-form {
  display: grid;
  gap: 12px;
}
.remote-header-row {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) minmax(0, 1fr) 36px;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.remote-import-help {
  border-radius: 12px;
  background: #f8fafc;
  padding: 10px 12px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.6;
}
.ssh-edit-form :deep(.el-form-item__label) {
  color: #475569;
  font-size: 12px;
  font-weight: 600;
}
.ssh-edit-form :deep(.el-input__wrapper),
.ssh-edit-form :deep(.el-input-number .el-input__wrapper) {
  border-radius: 10px;
  box-shadow: 0 0 0 1px rgba(203,213,225,.82) inset;
}
.file-name {
  display: inline-flex;
  max-width: 100%;
  align-items: center;
  gap: 8px;
  color: #334155;
}
.file-name:hover { color: #2563eb; }
.file-type-icon { display: block; flex: 0 0 16px; width: 16px; height: 16px; object-fit: contain; }
.sftp-drop-zone {
  position: relative;
  border: 2px solid transparent;
  border-radius: 12px;
  transition: border-color .2s ease, background .2s ease;
}
.sftp-drop-zone.is-drag-over {
  border-color: #2563eb;
  background: rgba(219, 234, 254, 0.3);
}
.sftp-drop-hint {
  position: absolute;
  inset: 0;
  z-index: 10;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border-radius: 10px;
  background: rgba(239, 246, 255, 0.92);
  color: #2563eb;
  font-size: 15px;
  font-weight: 600;
  pointer-events: none;
}
.transfer-panel {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 2000;
  width: 360px;
  max-height: 400px;
  display: flex;
  flex-direction: column;
  border: 1px solid rgba(226,232,240,.9);
  border-radius: 16px;
  background: #ffffff;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.14);
  overflow: hidden;
}
.transfer-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  background: linear-gradient(135deg, #f8fafc, #ffffff);
  border-bottom: 1px solid rgba(226,232,240,.7);
  cursor: pointer;
  user-select: none;
  font-size: 13px;
  color: #334155;
}
.transfer-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background: #2563eb;
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
}
.transfer-chevron {
  transition: transform .2s ease;
}
.transfer-panel-body {
  overflow-y: auto;
  max-height: 320px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.transfer-item {
  padding: 8px 10px;
  border: 1px solid rgba(226,232,240,.7);
  border-radius: 10px;
  background: #f8fafc;
}
.transfer-item-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}
.transfer-filename {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: #334155;
  font-weight: 500;
}
.transfer-status {
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
}
.transfer-status.is-pending { color: #94a3b8; }
.transfer-status.is-running { color: #2563eb; }
.transfer-status.is-paused { color: #d97706; }
.transfer-status.is-done { color: #16a34a; }
.transfer-status.is-error { color: #dc2626; }
.transfer-size-info {
  margin-top: 2px;
  font-size: 11px;
  color: #64748b;
}
.transfer-error {
  margin-top: 2px;
  font-size: 11px;
  color: #dc2626;
}
.transfer-actions { display: inline-flex; align-items: center; flex-shrink: 0; }
.transfer-actions :deep(.el-button) { margin-left: 2px; padding: 3px 5px; }
.sftp-view-menu button.is-active { background: #dbeafe; color: #1d4ed8; font-weight: 700; }
.remote-media-info { margin-bottom: 12px; border: 1px solid #dbeafe; border-radius: 12px; background: linear-gradient(135deg,#f8fbff,#eff6ff); padding: 12px 14px; }
.remote-media-info-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.remote-media-info-head > div:first-child { display: flex; min-width: 0; flex-direction: column; gap: 3px; }
.remote-media-info-head strong { color: #1e3a8a; font-size: 13px; }
.remote-media-info-head span { overflow: hidden; color: #64748b; font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.remote-media-info-actions { display: flex; flex: 0 0 auto; gap: 6px; }
.remote-media-install-log { max-height: 88px; overflow: auto; margin-top: 8px; border-radius: 7px; background: #0f172a; padding: 7px 9px; color: #cbd5e1; font: 10px/1.5 Consolas,monospace; white-space: pre-wrap; }
.remote-media-settings { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px; margin-top: 10px; }
.remote-media-settings label { display: flex; flex-direction: column; gap: 4px; color: #64748b; font-size: 11px; }
.remote-media-settings label :deep(.el-select) { width: 112px; }
.remote-media-cache { display: grid; grid-template-columns: auto auto; align-items: center; gap: 2px 10px; margin-left: auto; color: #334155; font-size: 12px; }
.remote-media-cache small { grid-column: 1; color: #94a3b8; font-size: 10px; }
.remote-media-cache .el-dropdown { grid-column: 2; grid-row: 1 / span 2; }
.sftp-media-external { min-height: 360px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; border-radius: 8px; background: #0f172a; color: #e2e8f0; text-align: center; }
.sftp-media-external .el-icon { font-size: 52px; color: #60a5fa; }
.sftp-media-external span { max-width: 520px; color: #94a3b8; font-size: 12px; }
.sftp-preview-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  align-content: start;
  gap: 14px;
  min-height: 560px;
  max-height: 560px;
  overflow: auto;
  padding: 4px;
}
.sftp-preview-card {
  display: flex;
  min-width: 0;
  aspect-ratio: 1 / 1;
  flex-direction: column;
  gap: 6px;
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  background: #fff;
  padding: 9px;
  color: #334155;
  text-align: left;
  cursor: default;
  transition: border-color .16s ease, box-shadow .16s ease, transform .16s ease;
}
.sftp-preview-card:hover { border-color: #93c5fd; box-shadow: 0 8px 22px rgba(37, 99, 235, .12); transform: translateY(-1px); }
.sftp-preview-thumb {
  position: relative;
  display: flex;
  min-height: 0;
  flex: 1;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: 8px;
  background: #f1f5f9;
  color: #94a3b8;
}
.sftp-preview-thumb > img:not(.sftp-preview-type-icon) { width: 100%; height: 100%; object-fit: contain; }
.sftp-preview-thumb > .el-icon { font-size: 54px; }
.sftp-preview-type-icon { width: 48px; height: 48px; object-fit: contain; }
.sftp-preview-video-badge { position: absolute; right: 6px; bottom: 6px; border-radius: 999px; background: rgba(15, 23, 42, .75); padding: 2px 7px; color: #fff; font-size: 10px; }
.sftp-preview-card > strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.sftp-preview-card > small { color: #94a3b8; font-size: 10px; }
.sftp-preview-empty { grid-column: 1 / -1; padding: 80px 0; color: #94a3b8; text-align: center; }
.sftp-image-layout { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 12px; min-height: 420px; }
.sftp-image-stage { position: relative; display: flex; min-width: 0; min-height: 420px; align-items: center; justify-content: center; overflow: hidden; border-radius: 12px; background: #020617; }
.sftp-image-stage > img { display: block; max-width: 100%; max-height: 72vh; object-fit: contain; }
.sftp-image-nav { position: absolute; z-index: 2; top: 50%; transform: translateY(-50%); opacity: .82; }
.sftp-image-nav.is-prev { left: 14px; }
.sftp-image-nav.is-next { right: 14px; }
.sftp-image-count { position: absolute; right: 12px; bottom: 10px; border-radius: 999px; background: rgba(15,23,42,.72); padding: 4px 10px; color: #fff; font-size: 11px; }
.sftp-image-queue { max-height: 72vh; overflow-y: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: #f8fafc; padding: 6px; }
.sftp-image-queue button { display: grid; grid-template-columns: 44px minmax(0, 1fr); align-items: center; gap: 8px; width: 100%; border: 0; border-radius: 8px; background: transparent; padding: 6px; color: #475569; text-align: left; cursor: pointer; }
.sftp-image-queue button:hover { background: #eaf2ff; color: #2563eb; }
.sftp-image-queue button.is-active { background: #dbeafe; color: #1d4ed8; }
.sftp-image-queue button > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.sftp-image-queue-thumb { display: grid; width: 44px; height: 34px; place-items: center; overflow: hidden; border-radius: 6px; background: #e2e8f0; }
.sftp-image-queue-thumb img { width: 100%; height: 100%; object-fit: cover; }
.sftp-image-preload { position: fixed; width: 1px; height: 1px; overflow: hidden; opacity: 0; pointer-events: none; }
.sftp-image-preload img { width: 1px; height: 1px; }
.sftp-media-layout { display: grid; grid-template-columns: minmax(0, 1fr) 250px; gap: 12px; min-height: 180px; }
.sftp-media-player { display: flex; min-width: 0; flex-direction: column; gap: 12px; }
.sftp-media-video { width: 100%; max-height: 68vh; border-radius: 10px; background: #020617; outline: none; }
.sftp-media-audio { width: 100%; margin: 18px 0 8px; }
.sftp-media-controls { display: flex; align-items: center; justify-content: center; gap: 12px; color: #64748b; font-size: 12px; }
.sftp-media-meta { display: flex; align-items: center; gap: 8px; color: #64748b; font-size: 12px; }
.sftp-media-queue { max-height: 68vh; overflow-y: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: #f8fafc; padding: 6px; }
.sftp-media-queue-title { padding: 7px 8px 9px; color: #64748b; font-size: 12px; font-weight: 700; }
.sftp-media-queue button { display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; align-items: center; gap: 7px; width: 100%; border: 0; border-radius: 7px; background: transparent; padding: 8px; color: #475569; text-align: left; cursor: pointer; }
.sftp-media-queue button:hover { background: #eaf2ff; color: #2563eb; }
.sftp-media-queue button.is-active { background: #dbeafe; color: #1d4ed8; }
.sftp-media-queue button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.sftp-media-queue button small { color: #94a3b8; font-size: 10px; }

@media (max-width: 900px) {
  .sftp-image-layout { grid-template-columns: 1fr; }
  .sftp-image-queue { max-height: 190px; }
  .sftp-media-layout { grid-template-columns: 1fr; }
  .sftp-media-queue { max-height: 190px; }
  .remote-import-manager {
    grid-template-columns: 1fr;
  }

  .remote-import-list {
    max-height: 240px;
  }
}
</style>

<style>
.ssh-config-dialog {
  max-width: 1200px;
  min-width: 720px;
  margin: 0 auto;
}
.ssh-config-dialog .el-dialog__body {
  overflow: hidden;
  padding: 16px 20px;
}
</style>
