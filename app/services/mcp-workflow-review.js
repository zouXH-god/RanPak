const crypto = require('crypto');
const { safeSnapshot } = require('./ai-workflow/editor');
function proposals({ hub, editor }, id) {
    const channel = hub.channels.get(id);
    hub.assertActive(channel);
    return channel.sources.filter(s => s.kind === 'workflow').map(source => {
        const session = editor.get(source.backendId);
        return { key: source.key, workflowId: session.workflow.id, name: session.workflow.name || session.workflow.id, proposal: session.proposal,
            revision: crypto.createHash('sha256').update(JSON.stringify(session.proposal)).digest('hex') };
    });
}
function apply({ hub, editor, workflows }, args) {
    const channel = hub.channels.get(args.id);
    hub.assertActive(channel);
    const preview = proposals({ hub, editor }, args.id).find(p => p.key === args.key);
    if (!preview?.proposal || preview.revision !== args.revision) throw new Error('提案已变化，请重新查看后确认');
    const source = channel.sources.find(s => s.key === args.key && s.kind === 'workflow');
    const session = editor.get(source.backendId);
    const current = workflows.getWorkflow(session.workflow.id);
    if (!current || JSON.stringify(safeSnapshot(current)) !== JSON.stringify(session.workflow)) throw new Error('工作流已在其他页面修改，请重新创建通道后再编辑');
    if (preview.proposal.workflow.id !== session.workflow.id) throw new Error('不能修改其他工作流');
    const saved = workflows.saveWorkflow(preview.proposal.workflow);
    editor.update(source.backendId, saved);
    source.args.workflow = safeSnapshot(saved);
    hub.persist(channel);
    return true;
}
module.exports = { proposals, apply };
