const { CodexError } = require('./runtime');

// Host observers receive summaries only, independently of an open chat's stream.
class HostMonitor {
  constructor(gateway) {
    this.gateway = gateway; this.watchers = new Map(); this.threads = new Map(); this.running = new Map();
    this.latestTurns = new Map(); this.generation = 0;
    this.queue = new Set(); this.following = new Set(); this.workers = 0;
  }
  active() {
    for (const [id, row] of this.watchers) if (row.expires < Date.now()) this.watchers.delete(id);
    return this.watchers.size > 0;
  }
  remove(id) { this.watchers.delete(id); }
  clear() { this.generation++; this.watchers.clear(); this.threads.clear(); this.running.clear(); this.latestTurns.clear(); this.queue.clear(); }
  async watch(deviceId, local = false) {
    this.watchers.set(deviceId, { expires: Date.now() + 120000, threads: new Set(this.threads.keys()) });
    if (!this.loading) this.loading = this.refresh(local).finally(() => { this.loading = null; });
    try { await this.loading; } catch (error) { this.watchers.delete(deviceId); throw error; }
    this.gateway.authorize(deviceId, local);
    if (!this.watchers.has(deviceId)) throw new CodexError('FORBIDDEN', '主机订阅已失效');
    this.watchers.get(deviceId).threads = new Set(this.threads.keys());
    return this.snapshot();
  }
  async refresh(local) {
    const generation = this.generation;
    const gateway = this.gateway;
    const recent = await gateway.listThreads({ limit: 100 }, local);
    const rows = new Map(recent.data.map(thread => [thread.id, thread]));
    const loaded = await gateway.runtime.rpc('thread/loaded/list');
    // Retain active threads even after they leave the recent-list page.
    const extra = [...new Set([...(loaded.data || []), ...this.running.keys()])].filter(id => !rows.has(id));
    for (const id of extra) {
      try { const thread = await gateway.thread(id, true); rows.set(id, gateway.describe(thread)); }
      catch (error) { if (!['PROJECT_EXCLUDED', 'CODEX_RPC', 'DESKTOP_NO_OWNER'].includes(error.code)) throw error; }
    }
    if (!this.active() || generation !== this.generation) return;
    const previous = this.threads;
    this.threads = rows; this.nextCursor = recent.nextCursor;
    for (const watcher of this.watchers.values()) watcher.threads = new Set(rows.keys());
    for (const [id] of rows) {
      const row = gateway.desktop?.threads.get(id);
      if (row?.state) this.desktopSnapshot(id);
      else if (!this.following.has(id)) this.queue.add(id);
    }
    this.pump();
    // Repair missed daemon events with summaries, never item bodies.
    const summaries = [...rows.values()].filter(thread => !gateway.desktop?.threads.get(thread.id) &&
      (!this.latestTurns.has(thread.id) || previous.get(thread.id)?.updatedAt !== thread.updatedAt));
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, summaries.length) }, async () => {
      while (cursor < summaries.length && generation === this.generation && this.active()) {
        const thread = summaries[cursor++];
        try {
          const page = await gateway.turnPage(thread.id, { limit: 1, itemsView: 'summary', sortDirection: 'desc' });
          const turn = page.data?.[0];
          if (turn?.id && generation === this.generation) {
            this.latestTurns.set(thread.id, { id: turn.id, status: turn.status });
            if (turn.status === 'inProgress') this.running.set(thread.id, turn.id);
            else if (['completed', 'failed', 'interrupted'].includes(turn.status)) this.running.delete(thread.id);
          }
        } catch {} // One unavailable history cannot stop other host sessions.
      }
    }));
    for (const id of this.latestTurns.keys()) if (!rows.has(id) && !this.running.has(id)) this.latestTurns.delete(id);
  }
  pump() {
    while (this.active() && this.workers < 4 && this.queue.size) {
      const id = this.queue.values().next().value; this.queue.delete(id);
      if (this.following.has(id)) continue;
      this.workers++; this.following.add(id);
      Promise.resolve().then(() => this.gateway.desktop?.discover(id, true, this.threads.get(id))).catch(() => {})
        .finally(() => { this.following.delete(id); this.workers--; this.pump(); });
    }
  }
  desktopSnapshot(id) {
    const row = this.gateway.desktop?.threads.get(id);
    if (!this.active() || !this.threads.has(id) || !row?.state) return;
    const active = row.turns.findLast(turn => turn.status === 'inProgress');
    // Keep the preceding active turn until its completion notification has
    // passed; one snapshot may finish it and start the next turn together.
    if (active && !this.running.has(id)) this.running.set(id, active.id);
  }
  summary(thread) {
    const row = this.gateway.desktop?.threads.get(thread.id);
    const latest = row?.turns?.at(-1) || this.latestTurns.get(thread.id);
    const active = row?.turns?.findLast(turn => turn.status === 'inProgress');
    const view = this.gateway.describe(thread);
    return { id: thread.id, name: String(view.name || thread.preview || '会话').slice(0, 160),
      projectId: view.projectId, cwd: view.cwd, updatedAt: view.updatedAt, createdAt: view.createdAt,
      status: { type: active ? 'active' : view.status?.type || '' },
      turnId: active?.id || latest?.id || this.running.get(thread.id) || '',
      turnStatus: active?.status || latest?.status || '',
      connected: view.connected, control: view.control };
  }
  snapshot() {
    const requests = [...this.gateway.liveRequests.values()].filter(request => this.threads.has(request.params?.threadId))
      .map(request => ({ id: request.id, threadId: request.params.threadId, method: request.method }));
    return { monitorVersion: 1, epoch: this.gateway.epoch, threads: [...this.threads.values()].map(thread => this.summary(thread)),
      nextCursor: this.nextCursor, requests };
  }
  forward(event) {
    if (!this.active()) return;
    const { kind, threadId, data } = event;
    let activity;
    if (kind === 'request.pending') activity = { type: 'confirmation', requestId: String(data.id), method: data.method };
    else if (kind === 'request.resolved') activity = { type: 'resolved', requestId: String(data.requestId) };
    else if (kind === 'notification') {
      const turn = data.params?.turn; const turnId = turn?.id || data.params?.turnId;
      if (data.method === 'turn/started') {
        if (turnId && this.threads.has(threadId)) { this.running.set(threadId, turnId); this.latestTurns.set(threadId, { id: turnId, status: 'inProgress' }); }
        activity = { type: 'running', turnId };
      } else if (data.method === 'turn/completed') {
        // Initial desktop snapshots emit historical turn/completed records too.
        if (!turnId || this.running.get(threadId) !== turnId) return;
        this.running.delete(threadId);
        this.latestTurns.set(threadId, { id: turnId, status: turn?.status || 'completed' });
        activity = { type: 'completed', turnId, status: turn?.status || 'completed' };
      } else if (['thread/started', 'thread/status/changed', 'thread/name/updated'].includes(data.method)) activity = { type: 'changed' };
    } else if (kind.startsWith('gateway.')) activity = { type: 'refresh' };
    if (!activity) return;
    for (const [deviceId, watcher] of this.watchers) {
      if (threadId && !watcher.threads.has(threadId)) continue;
      try { this.gateway.authorize(deviceId); } catch { this.watchers.delete(deviceId); continue; }
      this.gateway.send(deviceId, { type: 'codex.event', payload: { epoch: event.epoch, sequence: event.sequence,
        kind: 'host.activity', threadId, data: { ...activity, title: this.threads.get(threadId)?.name || '' } } });
    }
  }
}
module.exports = { HostMonitor };
