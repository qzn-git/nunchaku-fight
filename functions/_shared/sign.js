// 直接用全局 crypto 和 Buffer（Cloudflare nodejs_compat 都支持）
// 不再用动态 import
export async function signSha256Rsa(key, data) {
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(data));
  return arrayBufferToBase64(sig);
}
export async function verifySha256Rsa(key, data, sigBase64) {
  const sig = Uint8Array.from(Buffer.from(sigBase64, 'base64'));
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, encoder.encode(data));
}
// Node crypto 版本签名（用于和 Web Crypto 对比）
export function signNodeCrypto(derBytes, importFormat, signStr) {
  // 用 globalThis.crypto 不行，需要 node:crypto
  // Cloudflare nodejs_compat 会把 Buffer 和 crypto 注入全局
  // 但 createSign 不一定在全局... 
  return null;  // 暂时跳过
}
