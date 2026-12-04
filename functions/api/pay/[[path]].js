/**
 * Pages Functions 入口 — Web Crypto API 调试版
 * Cloudflare Workers 原生支持 crypto.subtle，比 nodejs_compat 的 polyfill 完整
 */

// 不要 import node:crypto — Cloudflare nodejs_compat 的 createSign/createVerify 不完整！
// 用全局 crypto.subtle（Web Crypto API）

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function corsJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type' },
  });
}
function cors(res) {
  const h = new Headers(res.headers);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Content-Type');
  return new Response(res.body, { status: res.status, headers: h });
}

// 北京时间戳
function beijingTimestamp() {
  const d = new Date();
  const bj = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth()+1)}-${p(bj.getUTCDate())} ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}

function genOrderNo() {
  const now = new Date();
  const p = n => String(n).padStart(2, '0');
  return `N${now.getFullYear()}${p(now.getMonth()+1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}${String(Math.floor(Math.random()*10000)).padStart(4,'0')}`;
}

async function storeOrder(env, order) {
  if (env.NUNCHAKU_ORDERS) await env.NUNCHAKU_ORDERS.put(order.outTradeNo, JSON.stringify(order));
}

// ============ Web Crypto 密钥处理 ============

// 自动检测并导入私钥（Web Crypto importKey）
// privateKey: env.ALIPAY_APP_PRIVATE_KEY 的原始值
// 返回 { key, detectedFormat, error }
async function importPrivateKeyWebCrypto(raw) {
  const s = (raw || '').trim();
  if (!s) return { error: 'empty' };
  
  // 去掉 PEM 头尾 + 所有换行空白，得到裸 Base64
  let clean;
  if (s.includes('BEGIN')) {
    clean = s.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  } else {
    clean = s.replace(/\s+/g, '');
  }
  
  const der = atob(clean);
  const derBytes = new Uint8Array(der.length);
  for (let i = 0; i < der.length; i++) derBytes[i] = der.charCodeAt(i);
  
  // DER 格式自动检测：PKCS#1 和 PKCS#8 开头都是 0x30 (SEQUENCE)，
  // 但内部结构不同——PKCS#8 有 AlgorithmIdentifier (0x30 0x0d ...)，
  // 我们靠 importKey 自动判断，先试 pkcs8 再 pkcs1
  // （因为支付宝官方工具生成的私钥两种格式都有，先试哪个都行）
  
  // 统一的算法参数（支付宝 RSA2 标准）
  const alg = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  
  // 先试 PKCS#8（Node crypto.createPrivateKey 默认支持）
  try {
    const key = await crypto.subtle.importKey('pkcs8', derBytes, alg, false, ['sign']);
    return { key, detectedFormat: 'PKCS#8', rawPrefix: s.slice(0, 30), importFormat: 'pkcs8', derBytes };
  } catch(e1) {
    // 再试 PKCS#1
    try {
      const key = await crypto.subtle.importKey('pkcs1', derBytes, alg, false, ['sign']);
      return { key, detectedFormat: 'PKCS#1', rawPrefix: s.slice(0, 30), importFormat: 'pkcs1', derBytes };
    } catch(e2) {
      return { error: 'import pkcs8: ' + e1.message + '; import pkcs1: ' + e2.message, rawPrefix: s.slice(0, 30) };
    }
  }
}

async function importPublicKeyWebCrypto(raw) {
  const s = (raw || '').trim();
  if (!s) return { error: 'empty' };
  let clean = s.includes('BEGIN') ? s.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '') : s.replace(/\s+/g, '');
  const der = atob(clean);
  const derBytes = new Uint8Array(der.length);
  for (let i = 0; i < der.length; i++) derBytes[i] = der.charCodeAt(i);
  try {
    const key = await crypto.subtle.importKey('spki', derBytes, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return { key };
  } catch (e) {
    return { error: e.message };
  }
}

// ============ 签名 ============

// RSASSA-PKCS1-v1_5 + SHA-256 签名（支付宝 RSA2 标准）
// 返回 Promise<string> (Base64)
async function signSha256Rsa(privateKeyObj, data) {
  const dataBytes = encoder.encode(data);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKeyObj, dataBytes);
  const sigArr = new Uint8Array(sig);
  let bin = '';
  for (let i = 0; i < sigArr.length; i++) bin += String.fromCharCode(sigArr[i]);
  return btoa(bin);
}

async function verifySha256Rsa(publicKeyObj, data, sigB64) {
  const dataBytes = encoder.encode(data);
  const sigBin = atob(sigB64);
  const sigBytes = new Uint8Array(sigBin.length);
  for (let i = 0; i < sigBin.length; i++) sigBytes[i] = sigBin.charCodeAt(i);
  try {
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKeyObj, sigBytes, dataBytes);
  } catch (e) { return false; }
}

// ============ 签名字符串构建 ============

function buildSignString(params) {
  // ★ 只排除 sign！sign_type 必须参与签名（和 alipay-sdk 一致）
  const keys = Object.keys(params).filter(k =>
    k !== 'sign' &&
    params[k] !== undefined && params[k] !== ''
  ).sort();
  return keys.map(k => `${k}=${params[k]}`).join('&');
}

function htmlescape(v) {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (!path.startsWith('/api/pay')) {
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return new Response('Not Found', { status: 404 });
    }
    if (request.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));

    try {
      if (path === '/api/pay/health' && request.method === 'GET') {
        const missing = [];
        if (!env.ALIPAY_APP_ID) missing.push('ALIPAY_APP_ID');
        if (!env.ALIPAY_APP_PRIVATE_KEY) missing.push('ALIPAY_APP_PRIVATE_KEY');
        if (!env.ALIPAY_PUBLIC_KEY) missing.push('ALIPAY_PUBLIC_KEY');
        
        let keyInfo = null;
        if (env.ALIPAY_APP_PRIVATE_KEY) {
          const pi = await importPrivateKeyWebCrypto(env.ALIPAY_APP_PRIVATE_KEY);
          const pu = await importPublicKeyWebCrypto(env.ALIPAY_PUBLIC_KEY);
          keyInfo = {
            privateKeyOk: !!pi.key,
            privateKeyFormat: pi.detectedFormat,
            privateKeyError: pi.error,
            privateKeyPrefix: pi.rawPrefix,
            publicKeyOk: !!pu.key,
            publicKeyError: pu.error,
          };
          
          // 自验签测试
          if (pi.key && pu.key) {
            const testStr = 'app_id=2021007104632576&charset=utf-8&format=JSON';
            try {
              const sig = await signSha256Rsa(pi.key, testStr);
              const valid = await verifySha256Rsa(pu.key, testStr, sig);
              keyInfo.selfSignVerify = valid;
            } catch (e) {
              keyInfo.selfSignVerify = 'error: ' + e.message;
            }
          }
        }
        
        return corsJson({
          ok: true, env: env.ALIPAY_SANDBOX === 'true' ? 'sandbox' : 'prod',
          missing, hasKv: !!env.NUNCHAKU_ORDERS, keyInfo, runtime: 'web-crypto-debug',
          cryptoSubtleAvailable: typeof crypto !== 'undefined' && !!crypto.subtle,
        });
      }

      if (path === '/api/pay/create' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        if (!body) return corsJson({ ok: false, msg: 'invalid json' }, 400);
        const amount = Number(body.amount);
        if (!amount || amount < 0.01) return corsJson({ ok: false, msg: 'invalid amount' }, 400);
        const outTradeNo = genOrderNo();
        const subject = body.subject || '打赏';
        await storeOrder(env, { outTradeNo, totalAmount: String(amount), subject, status: 'CREATED', createdAt: Date.now() });
        
        const pk = await importPrivateKeyWebCrypto(env.ALIPAY_APP_PRIVATE_KEY);
        if (!pk.key) return corsJson({ ok: false, msg: 'private key load: ' + pk.error }, 500);
        
        // ★★★ 关键修复：JSON.stringify 中文用 \uXXXX 转义，避免编码导致的签名不一致！
        const bizContent = JSON.stringify({ out_trade_no: outTradeNo, total_amount: String(amount), subject, product_code: 'FAST_INSTANT_TRADE_PAY' }).replace(/[\u0080-\uFFFF]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
        const params = {
          app_id: env.ALIPAY_APP_ID,
          method: 'alipay.trade.page.pay',
          format: 'JSON',
          charset: 'utf-8',
          sign_type: env.ALIPAY_SIGN_TYPE || 'RSA2',   // ★ sign_type 必须参与签名！
          timestamp: beijingTimestamp(),
          version: '1.0',
          notify_url: env.ALIPAY_NOTIFY_URL || '',
          return_url: env.ALIPAY_RETURN_URL || '',
          biz_content: bizContent,
        };
        
        const signStr = buildSignString(params);
        const sign = await signSha256Rsa(pk.key, signStr);
        
        const finalParams = { ...params, sign };  // sign_type 已在 params 里，加 sign 即可
        const entries = Object.entries(finalParams).map(([k, v]) =>
          `<input type="hidden" name="${htmlescape(k)}" value="${htmlescape(v)}"/>`).join('\n');
        const paymentHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><form id="payForm" method="POST" action="${htmlescape(env.ALIPAY_GATEWAY || 'https://openapi.alipay.com/gateway.do')}">\n${entries}\n</form><script>document.getElementById('payForm').submit();</script></body></html>`;
        
        // 自验签（用应用私钥 + 支付宝公钥）
        let selfVerify = null;
        const pub = await importPublicKeyWebCrypto(env.ALIPAY_PUBLIC_KEY);
        if (pub.key) {
          selfVerify = await verifySha256Rsa(pub.key, signStr, sign);
        }
        
        return corsJson({
          ok: true, outTradeNo, paymentHtml,
          debug: {
            signStr,
            subjectEscaped: bizContent.match(/"subject":"([^"]+)"/)?.[1],
            timestamp: params.timestamp,
            signLength: sign.length,
          }
        });
      }

      if (path === '/api/pay/notify' && request.method === 'POST') {
        const params = Object.fromEntries(new URLSearchParams(await request.text()));
        let valid = false;
        try {
          const pub = await importPublicKeyWebCrypto(env.ALIPAY_PUBLIC_KEY);
          const signStr = buildSignString(params);
          valid = await verifySha256Rsa(pub.key, signStr, params.sign);
        } catch { valid = false; }
        if (!valid) return new Response('fail', { headers: { 'Content-Type': 'text/plain' } });
        if ((params.trade_status === 'TRADE_SUCCESS' || params.trade_status === 'TRADE_FINISHED') && env.NUNCHAKU_ORDERS) {
          const prev = await env.NUNCHAKU_ORDERS.get(params.out_trade_no).then(s => s ? JSON.parse(s) : {});
          await env.NUNCHAKU_ORDERS.put(params.out_trade_no, JSON.stringify({ ...prev, status: 'PAID', tradeNo: params.trade_no, paidAt: Date.now() }));
        }
        return new Response('success', { headers: { 'Content-Type': 'text/plain' } });
      }

      if (path === '/api/pay/return' && request.method === 'GET') {
        return new Response(
          `<!DOCTYPE html><html><body style="display:flex;align-items:center;justify-content:center;min-height:100vh;background:#05070a;color:#f2ece0"><div style="text-align:center"><h1 style="color:#ffcf3a">感谢打赏 🙏</h1><p>订单号：${url.searchParams.get('out_trade_no') || '-'}</p><p>支付宝单号：${url.searchParams.get('trade_no') || '-'}</p><p style="opacity:.7;margin-top:16px">可以关闭此页面回到游戏～</p></div></body></html>`,
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }

      return corsJson({ ok: false, msg: 'not found' }, 404);
    } catch (e) {
      console.error('[api]', e);
      return corsJson({ ok: false, msg: 'error: ' + e.message }, 500);
    }
  }
};
