const { isDeepStrictEqual } = require('util');
const { CodexError } = require('./runtime');
const same = isDeepStrictEqual;
function commandDecision(params, decision, file = false) {
  const basic = ['accept', 'acceptForSession', 'decline', 'cancel'];
  const advertised = params.availableDecisions;
  if (advertised && !advertised.some(value => same(value, decision))) throw new CodexError('INVALID_ARGUMENT', '此决定已不在可选范围内');
  if (basic.includes(decision)) return decision;
  if (!file && decision && typeof decision === 'object' && !Array.isArray(decision)) {
    const keys = Object.keys(decision);
    if (keys.length === 1 && keys[0] === 'acceptWithExecpolicyAmendment' &&
        Array.isArray(params.proposedExecpolicyAmendment) &&
        same(decision, { acceptWithExecpolicyAmendment: { execpolicy_amendment: params.proposedExecpolicyAmendment } })) return decision;
    if (keys.length === 1 && keys[0] === 'applyNetworkPolicyAmendment' && (advertised ||
        params.proposedNetworkPolicyAmendments?.some(rule => same(decision, { applyNetworkPolicyAmendment: { network_policy_amendment: rule } })))) return decision;
  }
  throw new CodexError('INVALID_ARGUMENT', '不支持的审批决定');
}
function permissionSubset(requested, selected) {
  if (same(requested, selected)) return structuredClone(selected);
  if (!selected || typeof selected !== 'object' || Array.isArray(selected)) throw new CodexError('INVALID_ARGUMENT', '权限选择无效');
  const result = {};
  for (const [key, value] of Object.entries(selected)) {
    const allowed = requested?.[key];
    if (allowed === undefined || allowed === null) throw new CodexError('INVALID_ARGUMENT', '不能授予未请求的权限');
    if (Array.isArray(value)) {
      if (!Array.isArray(allowed) || value.some(entry => !allowed.some(candidate => same(entry, candidate)))) throw new CodexError('INVALID_ARGUMENT', '权限选择超出请求范围');
      result[key] = structuredClone(value);
    } else if (typeof value === 'object' && value !== null) result[key] = permissionSubset(allowed, value);
    else if (same(allowed, value) || (key === 'enabled' && value === false && allowed === true)) result[key] = value;
    else throw new CodexError('INVALID_ARGUMENT', '权限选择超出请求范围');
  }
  return result;
}
module.exports = { commandDecision, permissionSubset };
