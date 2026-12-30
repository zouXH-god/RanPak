const assert = require('node:assert/strict');
const review = require('../services/mcp-workflow-review');
let saved = { id: 'workflow', name: 'Before', nodes: [], edges: [] };
let session = { workflow: structuredClone(saved), proposal: { workflow: { ...saved, name: 'After' }, summary: 'Rename', changes: ['Rename'] } };
const channel = { id: 'channel', sources: [{ key: 'workflow1', kind: 'workflow', backendId: 'backend', args: {} }] };
let active = true, persisted = false;
const context = {
    hub: { channels: new Map([[channel.id, channel]]), assertActive(c) { if (!c || !active) throw Error('revoked'); }, persist() { persisted = true; } },
    editor: { get(id) { assert.equal(id, 'backend'); return session; }, update(id, value) { session = { workflow: structuredClone(value), proposal: null }; } },
    workflows: { getWorkflow() { return saved; }, saveWorkflow(value) { saved = structuredClone(value); return saved; } },
};
const initial = review.proposals(context, channel.id)[0];
assert.equal(saved.name, 'Before');
assert.throws(() => review.apply(context, { id: channel.id, key: 'wrong', revision: initial.revision }));
assert.throws(() => review.apply(context, { id: channel.id, key: initial.key, revision: 'stale' }));
saved.name = 'Changed elsewhere';
assert.throws(() => review.apply(context, { id: channel.id, key: initial.key, revision: initial.revision }), /其他页面/);
saved.name = 'Before';
session.proposal.workflow.id = 'another';
const moved = review.proposals(context, channel.id)[0];
assert.throws(() => review.apply(context, { id: channel.id, key: moved.key, revision: moved.revision }), /其他工作流/);
session.proposal.workflow.id = saved.id;
const current = review.proposals(context, channel.id)[0];
assert.equal(review.apply(context, { id: channel.id, key: current.key, revision: current.revision }), true);
assert.equal(saved.name, 'After'); assert.equal(session.proposal, null); assert.equal(persisted, true);
assert.equal(channel.sources[0].args.workflow.name, 'After');
active = false;
assert.throws(() => review.proposals(context, channel.id), /revoked/);
console.log('MCP workflow proposal approval and conflict tests passed');
