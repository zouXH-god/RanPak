const fs = require('fs');
const path = require('path');
const { X509Certificate } = require('crypto');

const MAX_CERTIFICATE_BYTES = 10 * 1024 * 1024;

function namePairs(value = '') {
  return String(value).split(/\n|,(?=\s*[A-Z][A-Z0-9.]*=)/).map(entry => {
    const index = entry.indexOf('=');
    return index > 0 ? { key: entry.slice(0, index).trim(), value: entry.slice(index + 1).trim() } : { key: 'DN', value: entry.trim() };
  }).filter(entry => entry.value);
}

function normalizeCertificate(cert) {
  const details = Object.fromEntries(Object.entries(cert.publicKey?.asymmetricKeyDetails || {}).map(([key, value]) => [key, typeof value === 'bigint' ? value.toString() : value]));
  return {
    subject: namePairs(cert.subject), issuer: namePairs(cert.issuer), subjectaltname: cert.subjectAltName || '',
    validFrom: cert.validFrom || '', validTo: cert.validTo || '', serialNumber: cert.serialNumber || '',
    fingerprint: cert.fingerprint || '', fingerprint256: cert.fingerprint256 || '', fingerprint512: cert.fingerprint512 || '',
    daysRemaining: cert.validTo ? Math.ceil((new Date(cert.validTo).getTime() - Date.now()) / 86400000) : null,
    ca: Boolean(cert.ca), keyUsage: Array.isArray(cert.keyUsage) ? cert.keyUsage : [], infoAccess: cert.infoAccess || '',
    publicKey: cert.publicKey ? { type: cert.publicKey.asymmetricKeyType || '', details } : null,
    pem: cert.toString(),
  };
}

function parseCertificateContent(content, sourceName = '粘贴内容') {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content || ''), 'utf8');
  if (!buffer.length) throw new Error('证书内容为空');
  if (buffer.length > MAX_CERTIFICATE_BYTES) throw new Error('证书文件不能超过 10MB');
  const pemBlocks = buffer.toString('utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  const inputs = pemBlocks?.length ? pemBlocks : [buffer];
  const certificates = inputs.map((input, index) => {
    try { return normalizeCertificate(new X509Certificate(input)); }
    catch (error) { throw new Error(`第 ${index + 1} 张证书解析失败：${error.message}`); }
  });
  return { source: 'local', sourceName, authorized: null, authorizationError: '', protocol: '', cipher: '', host: sourceName, port: '', certificate: certificates[0], certificates };
}

function parseLocalCertificate(payload = {}) {
  if (payload.filePath) {
    const filePath = String(payload.filePath);
    if (!path.isAbsolute(filePath) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) throw new Error('证书文件不存在');
    return parseCertificateContent(fs.readFileSync(filePath), path.basename(filePath));
  }
  return parseCertificateContent(String(payload.text || ''), '粘贴证书');
}

module.exports = { MAX_CERTIFICATE_BYTES, namePairs, normalizeCertificate, parseCertificateContent, parseLocalCertificate };
