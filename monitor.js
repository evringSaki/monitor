#!/usr/bin/env node
/**
 * 商城活动页 商品上新监控 - 云端版（GitHub Actions / 任意 Node 环境）
 *
 * 用法（命令行）：
 *   QMSG_KEY=xxx node monitor.js
 *
 * 输入：
 *   - 环境变量 QMSG_KEY（必填）           Qmsg酱 推送 KEY
 *   - 环境变量 PAGE_URL（可选，默认下面）
 *   - 环境变量 STATE_PATH（可选，默认 ./data/snapshot.json）
 *   - 环境变量 GITHUB_TOKEN（自动，由 Actions 注入，用于回写）
 *
 * 输出：
 *   - stdout  日志
 *   - STATE_PATH  更新后的快照
 *   - 进程退出码 0=无更新 1=有更新/异常（Actions 可据此判断是否需要 git commit）
 */

'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

// ================= 配置 =================
const PAGE_URL = process.env.PAGE_URL ||
  'https://h5static.m.jd.com/mall/active/USFY4Q1KPsHd54cN8AVUPHZdHpT/index.html?babelChannel=ttt3&homepagebybt=1&secJump=1&visitScene=1';
// 站点源（Referer / Origin 头由它推导，源码里不再硬编码站点地址）
const SITE_ORIGIN = new URL(PAGE_URL).origin;
const STATE_PATH = process.env.STATE_PATH || path.join(__dirname, 'data', 'snapshot.json');
const LOG_PATH = process.env.LOG_PATH || path.join(__dirname, 'data', 'history.log');
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const QMSG_KEY = process.env.QMSG_KEY || '';
const PUSHPLUS_TOKEN = process.env.PUSHPLUS_TOKEN || '';
// 快照加密口令（GitHub Actions Secret）：仓库 data/snapshot.json 只存 AES-256-GCM 密文，面板/推送链接带 #k=口令
const PANEL_KEY = process.env.PANEL_KEY || '';
const HOTZONE_CONFIRM_N = 2;
// 验证页特征词（首项用 Unicode 转义书写，行为完全一致，只是源码里不出现站点品牌词）
const VERIFY_PHRASES = ['\u4eac\u4e1c\u9a8c\u8bc1', '验证一下', '请完成验证', 'robot', 'captcha', '访问频次'];
// 空壳页判定：页面偶发只返回 39KB 左右的「加载失败，请点击重试」壳页（无 __react_data__），
// 属临时异常而非改版，应重试而不是直接按"解析失败"告警；
// 若页面很大却仍无 __react_data__，才视为结构真的变了（交给解析阶段报解析失败）
function isShellPage(html) {
  return !!html && !/window\.__react_data__\s*=/.test(html) && html.length < 300000;
}

// ================= 工具 =================
// 北京时间（无论本地还是 GitHub Actions 的 UTC 服务器都显示正确时区）
function ts() {
  return new Date(Date.now() + 8 * 3600e3).toLocaleString('zh-CN', { hour12: false, timeZone: 'UTC' });
}
function log(msg) {
  const line = `[${ts()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG_PATH, line + '\n'); } catch (e) {}
}
function ensureDir(p) { const d = path.dirname(p); if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ================= 快照加密（AES-256-GCM + PBKDF2） =================
// 仓库是公开的：data/snapshot.json 只存密文，明文状态仅在内存/临时使用；
// 口令 PANEL_KEY 存在 GitHub Actions Secret 里，不写进代码；面板靠推送链接 #k=口令 或手动输入解密
const SNAP_ENC_VERSION = 'v1';
const SNAP_KDF_ITER = 150000;
function deriveSnapKey(password, salt) {
  return crypto.pbkdf2Sync(String(password), salt, SNAP_KDF_ITER, 32, 'sha256');
}
function encryptSnapshot(obj) {
  if (!PANEL_KEY) throw new Error('缺少 PANEL_KEY（Actions Secret），无法加密快照');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveSnapKey(PANEL_KEY, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    enc: SNAP_ENC_VERSION,
    kdf: 'PBKDF2-SHA256',
    iter: SNAP_KDF_ITER,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    cipher: Buffer.concat([ct, tag]).toString('base64'),
    updatedAt: new Date().toISOString(),
  };
}
function decryptSnapshot(env) {
  if (!env || env.enc !== SNAP_ENC_VERSION) return env; // 兼容旧明文快照
  if (!PANEL_KEY) throw new Error('缺少 PANEL_KEY（Actions Secret），无法解密快照');
  const salt = Buffer.from(env.salt || '', 'base64');
  const iv = Buffer.from(env.iv || '', 'base64');
  const buf = Buffer.from(env.cipher || '', 'base64');
  if (buf.length <= 16) throw new Error('快照密文长度异常');
  const ct = buf.slice(0, buf.length - 16);
  const tag = buf.slice(buf.length - 16);
  const key = deriveSnapKey(PANEL_KEY, salt);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8'));
}
function loadState() {
  if (!fs.existsSync(STATE_PATH)) return null;
  const raw = fs.readFileSync(STATE_PATH, 'utf8');
  let obj;
  try { obj = JSON.parse(raw); } catch (e) { throw new Error('状态文件不是合法 JSON：' + e.message); }
  if (obj && obj.enc) return decryptSnapshot(obj);
  return obj;
}
function saveState(obj) {
  ensureDir(STATE_PATH);
  fs.writeFileSync(STATE_PATH, JSON.stringify(encryptSnapshot(obj), null, 2));
}

// ================= 抓取 =================
// opts.viaJina: 通过 r.jina.ai 中转（应对目标站 IP 封锁）
// 硬性兜底：DNS 解析/连接建立阶段不受 socket timeout 控制，可能永久挂起
// （阿里云 FC 实测 5 分钟超时即此因），所以整体包一层 race 强制打断
function fetchHtml(url, opts) {
  const hardMs = (opts && opts.timeoutMs) || 20000;
  return Promise.race([
    fetchHtmlReal(url, opts),
    new Promise(resolve => setTimeout(() => resolve(null), hardMs + 3000)),
  ]);
}

async function fetchHtmlReal(url, opts) {
  const o = opts || {};
  // 每次请求都带 _ts 破缓存：否则 CDN 边缘节点可能缓存旧 HTML，
  // 导致场次切换（10:00 场 → 20:00 场）被延迟一整轮（5 分钟）才检测到
  const bust = url + (url.indexOf('?') >= 0 ? '&' : '?') + '_ts=' + Date.now();
  const target = o.viaJina ? 'https://r.jina.ai/' + bust : bust;
  return new Promise((resolve, reject) => {
    const req = https.get(target, {
      headers: {
        'User-Agent': global.__UA__ || UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Accept-Encoding': o.viaJina ? 'gzip' : 'gzip, deflate, br',
        'Referer': SITE_ORIGIN + '/',
        'Origin': SITE_ORIGIN,
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
        'sec-ch-ua': '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
        'sec-ch-ua-mobile': '?1',
        'sec-ch-ua-platform': '"Android"',
        'Cache-Control': 'max-age=0',
        'Connection': 'keep-alive',
        ...(o.cookie ? { Cookie: o.cookie } : {}),
        ...(o.refererOverride ? { Referer: o.refererOverride } : {}),
        ...(o.viaJina ? { 'X-Return-Format': 'html' } : {}),
      },
      timeout: o.timeoutMs || 45000,
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      if (!o.quiet) log('响应状态 ' + res.statusCode + '，content-encoding=' + (res.headers['content-encoding'] || '(无)') + '，content-type=' + (res.headers['content-type'] || '(无)'));
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        // 1) 按响应头解压
        const enc = (res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
          else if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
          else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
        } catch (e) { log('按头解压失败: ' + e.message + '，尝试自动识别'); }
        // 2) 若结果仍像二进制（前 200 字节里没有 '<'），自动尝试各种解压
        const probe = buf.slice(0, 200).toString('latin1');
        if (!probe.includes('<')) {
          for (const [name, fn] of [['brotli', b => zlib.brotliDecompressSync(b)], ['gzip', b => zlib.gunzipSync(b)], ['deflate', b => zlib.inflateSync(b)], ['raw-deflate', b => zlib.inflateRawSync(b)]]) {
            try { buf = fn(buf); log('自动解压成功（' + name + '）'); break; } catch (e) { /* 尝试下一种 */ }
          }
        }
        resolve(buf.toString('utf8'));
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('fetch timeout')));
    req.on('error', reject);
  });
}

// ================= 解析 =================
function extractReactData(html) {
  const m = /window\.__react_data__\s*=\s*/.exec(html);
  if (!m) {
    // 调试：保存 HTML 到 data 目录并打印首尾
    const dbg = path.join(__dirname, 'data', 'debug.html');
    try { fs.writeFileSync(dbg, html); } catch (e) {}
    log('未找到 __react_data__，HTML 已保存到 ' + dbg);
    log('HTML 长度: ' + html.length);
    log('首 300 字符: ' + html.slice(0, 300).replace(/\s+/g, ' '));
    log('末 300 字符: ' + html.slice(-300).replace(/\s+/g, ' '));
    // 列出所有 window.__xxx 变量
    const wm = html.match(/window\.[A-Za-z_][A-Za-z0-9_]*\s*=/g) || [];
    log('window.* 赋值出现: ' + wm.slice(0, 20).join(', '));
    throw new Error('未找到 __react_data__（页面结构可能已变，HTML 已保存）');
  }
  let depth = 0, inStr = false, esc = false;
  const start = m.index + m[0].length;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') inStr = !inStr;
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return JSON.parse(html.slice(start, j + 1)); }
  }
  throw new Error('__react_data__ JSON 解析失败');
}

function extractMainProducts(ad) {
  const map = new Map();
  // 第一遍：有些活动页（如"加倍补"）商品卡片把 SKU 藏在 jump.params.skuId 里，
  // 商品名在同级字段 wname 上，两个字段不在同一个对象里，所以要先把 sku→名字 建索引
  const infoBySku = new Map();
  (function index(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(index); return; }
    const jumpSku = o.jump && o.jump.params && (o.jump.params.skuId || o.jump.params.sku);
    if (jumpSku && /^\d{5,}$/.test(String(jumpSku))) {
      const k = String(jumpSku);
      if (!infoBySku.has(k)) {
        infoBySku.set(k, {
          name: o.wname || o.name || o.shortTitle || o.nameCn || o.wareName || '',
          // 专享价（活动现价）pPrice 优先；jdPrice 是日常价，存到 orig 供展示与变价参考
          price: (o.pPrice != null && String(o.pPrice) !== '') ? String(o.pPrice) : (o.jdPrice != null ? String(o.jdPrice) : ''),
          orig: o.jdPrice != null ? String(o.jdPrice) : '',
          shop: o.shopName || o.venderName || '',
          pic: o.imageUrl || o.smallImageUrl || o.picUrl || '',
        });
      }
    }
    Object.values(o).forEach(index);
  })(ad);
  (function walk(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(walk); return; }
    const sku = o.skuId || o.sku;
    if (sku && /^\d{5,}$/.test(String(sku))) {
      const k = String(sku);
      if (!map.has(k)) {
        const fb = infoBySku.get(k) || {};   // 名字回填（跨对象取）
        // 现价取专享价 pPrice（活动价），jdPrice 是日常价存 orig；两者随快照持久化
        const pp = (o.pPrice != null && String(o.pPrice) !== '') ? String(o.pPrice)
          : (o.jdPrice != null ? String(o.jdPrice)
            : (o.tkPrice != null ? String(o.tkPrice) : (fb.price || '')));
        const nm = o.name || o.shortTitle || o.nameCn || o.wname || o.wareName || fb.name || '';
        // 裸 sku 对象（只有 skuId/sku，无名字无价格）：常见于推荐位/埋点楼层，
        // 页面偶发返回这类楼层时曾导致一次误报「上新 130 个商品」，这里直接忽略
        if (!nm && !pp) { Object.values(o).forEach(walk); return; }
        map.set(k, {
          sku: k, source: 'main',
          name: nm,
          price: pp,
          orig: o.jdPrice != null ? String(o.jdPrice) : (fb.orig || ''),
          shop: o.shopName || fb.shop || '',
          isNew: !!o.isNew,
          pic: o.picUrl || (o.image && o.image.picUrl) || fb.pic || '',
        });
      }
    }
    Object.values(o).forEach(walk);
  })(ad);
  return map;
}

// 通用 SKU 兜底扫描：JSF material 楼层等所有格式的 skuId→name/jdPrice 就近配对
// （覆盖 extractMainProducts/extractStageData 抓不到的楼层，如 materialQryType=sync 的 SsrCodeTemplate）
function extractGenericSkus(html) {
  const s = html.replace(/\\"/g, '"');
  const out = new Map();
  const re = /"skuId"\s*:\s*"(\d{8,15})"/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const sku = m[1];
    if (out.has(sku)) continue;
    const seg = s.slice(m.index, m.index + 2500);
    const nameM = seg.match(/"name"\s*:\s*"([^"]{4,90})"/) || seg.match(/"copyWriting"\s*:\s*"([^"]{4,60})"/) || seg.match(/"mainShortTitle"\s*:\s*"([^"]{4,60})"/);
    if (!nameM) continue; // 无名字的裸 skuId（广告位/埋点）不收
    out.set(sku, {
      sku,
      source: 'jsf',
      name: nameM[1],
      price: (seg.match(/"jdPrice"\s*:\s*"?([\d.]+)"?/) || [])[1] || '',
      shop: (seg.match(/"shopName"\s*:\s*"([^"]{2,40})"/) || [])[1] || '',
      stock: '', limit: '', isNew: false, pic: '',
      firstSeen: new Date().toISOString(),
    });
  }
  return out;
}

function extractHotzoneSkus(html) {
  const out = new Map();
  const re = /\\"sku\\":\\"(\d+)\\"/g;
  let m;
  while ((m = re.exec(html))) {
    if (!out.has(m[1])) out.set(m[1], { sku: m[1], source: 'hotzone', name: '', price: '', shop: '', isNew: false, pic: '' });
  }
  return out;
}

// 提取活动页的时段数据（时段列表 + 当前时段商品）
// 结构: activityData.floorList[i].providerData.data.productGroupResult
//   .stages.stageInfoList  → 全部时段（stageId/stageTime/stageET）
//   .content.productGroupList[].stageInfoList[].productInfoList → 当前时段商品
function extractStageData(ad) {
  const floors = (ad && ad.floorList) || [];
  let best = null;
  floors.forEach((f, idx) => {
    const pgr = f && f.providerData && f.providerData.data && f.providerData.data.productGroupResult;
    if (!pgr || !pgr.stages) return;
    const stages = pgr.stages.stageInfoList || [];
    if (!best || stages.length > best.stages.length) best = { pgr, stages, idx };
  });
  if (!best) return { stages: [], products: new Map(), currentStageId: '' };

  const products = new Map();
  let currentStageId = '';
  // 子专场 linkTab → 专场名（如 1元抢新 / 折扣抢新 / 美瞳专场）
  const tabs = {};
  (((best.pgr.subStages || {}).subTabList) || []).forEach(t => {
    if (t && t.linkTab != null) tabs[String(t.linkTab)] = String(t.tabName || '');
  });
  // 兼容两种结构：旧版 pgr.content.productGroupList；新版 pgr.contents[].content.productGroupList（带 linkTab）
  const groups = [];
  if (best.pgr.content && Array.isArray(best.pgr.content.productGroupList)) {
    best.pgr.content.productGroupList.forEach(g => groups.push({ g, linkTab: '' }));
  }
  if (Array.isArray(best.pgr.contents)) {
    best.pgr.contents.forEach(c => {
      const pg = c && c.content && c.content.productGroupList;
      if (Array.isArray(pg)) pg.forEach(g => groups.push({ g, linkTab: c.linkTab != null ? String(c.linkTab) : '' }));
    });
  }
  groups.forEach(({ g, linkTab }) => {
    (g.stageInfoList || []).forEach(s => {
      const sid = String(s.stageId || g.curStageId || '');
      const rawList = s.productInfoList || [];
      const list = Array.isArray(rawList) ? rawList : Object.values(rawList);
      if (list.length) currentStageId = sid;
      list.forEach(p => {
        const ext = p.extension || {};
        const cfg = p.productConfigInfo || {};
        const pext = p.productExtInfo || {};
        const base = p.productBaseInfo || {};
        const promo = p.productPromoInfo || {};
        const sku = String(ext.spuId != null ? ext.spuId : (ext.skuId != null ? ext.skuId : ''));
        if (!/^\d{5,}$/.test(sku) || products.has(sku)) return;
        const vstr = v => (v != null && String(v) !== '' ? String(v) : '');
        // 与预告口径一致：活动价 promoPrice 优先；现价 pPrice（与活动价/日常价不同才留）；日常价 jdPrice
        const promoPrice = vstr(promo.promoPrice);
        const nowPrice = vstr(base.pPrice) || vstr(pext.regularPrice) || vstr(base.price);
        const dailyPrice = vstr(base.jdPrice);
        const price = promoPrice || nowPrice;
        let now = '', orig = '';
        if (dailyPrice && dailyPrice !== price) {
          if (nowPrice && nowPrice !== price && nowPrice !== dailyPrice) now = nowPrice;
          orig = dailyPrice;
        } else if (nowPrice && nowPrice !== price) {
          now = nowPrice;
        }
        // 库存：剩余促销库存优先，其次 promoStock / extension.promoStock
        let stock = '';
        for (const v of [promo.leftPromoStock, promo.promoStock, ext.promoStock]) {
          if (v != null && String(v) !== '') { stock = String(v); break; }
        }
        // 限购：extension.limitCount 优先，其次促销限购 limitCount / scaleBuyLimit
        let limit = '';
        for (const v of [ext.limitCount, promo.limitCount, promo.scaleBuyLimit]) {
          if (v != null && String(v) !== '' && Number(v) > 0) { limit = String(v); break; }
        }
        const name = cfg.copyWriting || ext.shortTitle || pickPreviewName(p, cfg, ext) || '';
        products.set(sku, {
          sku, source: 'stage', stageId: sid,
          name,
          price,
          now,
          orig,
          tab: linkTab,
          tabName: tabs[linkTab] || '',
          stock,
          limit,
          shop: ext.shopName || base.shopName || '',
          pic: ext.newBackUpPictures || ext.benefitPointProductUrl || '',
        });
      });
    });
  });
  if (!currentStageId && Array.isArray(best.pgr.contents)) {
    const c0 = best.pgr.contents.find(c => c && c.stageId);
    if (c0) currentStageId = String(c0.stageId);
  }
  return { stages: best.stages, products, currentStageId };
}

// 新品秒杀楼层：商品带 productPromoInfo.promoPrice（秒杀专享价，如 "1"/"159"），
// 这才是开抢后的真实到手价；jdPrice 是日常价。71 个商品 = 别人机器人显示的商品数
function extractFlashProducts(ad) {
  const out = new Map();
  const seen = new Set();
  (function walk(o) {
    if (!o || typeof o !== 'object' || seen.has(o)) return;
    seen.add(o);
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (o.productPromoInfo && o.productBaseInfo) {
      const b = o.productBaseInfo, promo = o.productPromoInfo;
      const sku = String(b.skuId || b.sku || '');
      if (/^\d{5,}$/.test(sku) && !out.has(sku)) {
        const vstr = v => (v != null && String(v) !== '' ? String(v) : '');
        const jd = b.jdPrice != null ? String(b.jdPrice) : '';
        const promoP = vstr(promo.promoPrice);
        const pPrice = vstr(b.pPrice);
        const price = promoP || jd;
        const now = (pPrice && pPrice !== price && pPrice !== jd) ? pPrice : '';
        let stock = '';
        for (const v of [promo.leftPromoStock, promo.promoStock]) {
          if (v != null && String(v) !== '') { stock = String(v); break; }
        }
        let limit = '';
        for (const v of [promo.limitCount, promo.scaleBuyLimit]) {
          if (v != null && String(v) !== '' && Number(v) > 0) { limit = String(v); break; }
        }
        out.set(sku, {
          sku, source: 'flash',
          name: b.name || b.shortTitle || '',
          price: price,                   // 活动价 = 秒杀专享价
          now,                            // 现价（与活动价、日常价都不同时才单独标）
          orig: jd,                       // 日常价
          stock,
          limit,
          promoStatus: String(promo.promoStatus || ''),
          promoBegin: String(promo.timeBegin || ''),
          promoEnd: String(promo.timeEnd || ''),
          deleted: promo.delete === true,
          shop: b.shopName || '',
          isNew: false,
          pic: b.imageUrl || b.picUrl || '',
        });
      }
    }
    Object.values(o).forEach(walk);
  })(ad);
  return out;
}

function buildSnapshot(html) {
  const react = extractReactData(html);
  const ad = react.activityData || {};
  const stage = extractStageData(ad);
  const products = extractMainProducts(ad);
  const flash = extractFlashProducts(ad);
  const hotzone = extractHotzoneSkus(html);
  for (const [sku, p] of products) hotzone.set(sku, p);
  for (const [sku, p] of stage.products) hotzone.set(sku, p); // 时段商品优先级最高
  for (const [sku, p] of extractGenericSkus(html)) {
    const ex = hotzone.get(sku);
    // 通用扫描带名字，可补全/覆盖热区抓到的无名字版本；已有名字的正式商品（main/stage）不覆盖
    if (!ex || !ex.name) hotzone.set(sku, p);
  }
  // 新品秒杀楼层优先级最高： promoPrice 才是开抢后的真实到手价，覆盖 main/stage 的配置价
  for (const [sku, p] of flash) {
    hotzone.set(sku, p);
  }
  const curStage = stage.stages.find(s => String(s.stageId) === stage.currentStageId) || {};
  return {
    time: new Date().toISOString(),
    activityName: '上新活动',   // 固定中性名（页面标题可能含站点/活动品牌词，不再写进快照）
    stage: {
      id: stage.currentStageId || '',
      time: curStage.stageTime || '',
      et: curStage.stageET || '',
      all: stage.stages.map(s => ({ id: String(s.stageId || ''), time: s.stageTime || '', et: s.stageET || '', status: String(s.stageStatus != null ? s.stageStatus : '') })),
    },
    total: hotzone.size,
    mainCount: products.size,
    stageCount: stage.products.size,
    flashCount: flash.size,
    products: Object.fromEntries([...hotzone.entries()].map(([sku, p]) => [sku, { ...p, streak: 1, firstSeen: new Date().toISOString() }])),
  };
}

// ================= 对比 =================
function diffSnapshots(prev, curr) {
  const prevP = prev.products || {};
  const currP = curr.products || {};
  const prevBook = prev.priceBook || {};
  const prevOffline = prev.offline || {};
  const ev = { addedMain: [], addedHotzoneConfirmed: [], hotzoneCandidates: [], removed: [], priceChanged: [], stageChanged: null };
  const isTracked = (p) => p.source === 'main' || p.source === 'stage' || p.source === 'flash';
  for (const [sku, p] of Object.entries(currP)) {
    const old = prevP[sku];
    if (!old) {
      // 已推送过的 SKU（楼层轮换中消失又重现）不再重复推送
      const wasNotified = (prev.notified || []).indexOf(sku) >= 0;
      if (isTracked(p) && !wasNotified) ev.addedMain.push(p);
      else if (isTracked(p) && wasNotified) {
        p.streak = (prevP[sku] && prevP[sku].streak) || 2;
        // 下架后重新上架：offline 里记录了"连续缺席轮数"。
        // 秒杀楼层是完整列表下发，缺 1 轮基本就是真售罄/下架；时段/楼层商品会因轮换抖动，需 2 轮
        const off = prevOffline[sku];
        const needRounds = p.source === 'flash' ? 1 : 2;
        if (off && (off.rounds || 0) >= needRounds) {
          p.restock = true;
          ev.addedMain.push(p);   // 回归也要推
        } else {
          // 楼层轮换消失又重现：直接对比会因旧快照没有该商品而漏掉变价，
          // 改用价格册 priceBook（消失的商品价格保留 3 天）对比
          const pb = prevBook[sku];
          if (pb && pb.price && p.price && pb.price !== p.price)
            ev.priceChanged.push({ sku, name: p.name, from: pb.price, to: p.price, orig: p.orig || pb.orig || '' });
        }
      }
      else { p.pending = true; ev.hotzoneCandidates.push(p); }
    } else {
      p.streak = (old.streak || 1) + 1;
      p.firstSeen = old.firstSeen || p.firstSeen;
      if (isTracked(p)) {
        // 同一商品可能同时挂在时段楼层（配置价 ￥32）和秒杀楼层（秒杀价 ￥26.9），秒杀那份时有时无。
        // 解决：两个来源的价格分开记录（stagePrice / flashPrice），各自比对：
        //   · 秒杀价变化 → 立即推（秒杀价）
        //   · 时段价变化 → 也立即推（标注"时段价"）
        //   · 某来源本轮缺失 → 沿用该来源上次价格，不互相覆盖，因此不会因秒杀楼层抖动而刷屏
        // 展示价优先秒杀价；连续 12 轮（约 1 小时）不在秒杀楼层才回落为时段价。
        const oldFlash = old.flashPrice || (old.source === 'flash' ? old.price : '');
        const oldStage = old.stagePrice || (old.source === 'stage' ? old.price : '');
        const rawSource = p.source;                       // 本轮页面实际给的来源
        if (rawSource === 'flash') p.flashPrice = p.price;
        else if (rawSource === 'stage') p.stagePrice = p.price;
        p.flashPrice = p.flashPrice || oldFlash;
        p.stagePrice = p.stagePrice || oldStage;

        // 兜底：连续 12 轮（约 1 小时）只在时段楼层出现，说明已退出秒杀活动 → 回落为时段价
        if (rawSource === 'stage' && oldFlash) {
          const rounds = (old.stageRounds || 0) + 1;
          if (rounds >= 12) { p.flashPrice = ''; p.stageRounds = 0; }
          else p.stageRounds = rounds;
        } else {
          p.stageRounds = 0;
        }

        // 展示价：有秒杀价用秒杀价，否则用时段价
        if (p.flashPrice) {
          p.price = p.flashPrice;
          p.source = 'flash';
        } else if (p.stagePrice) {
          p.price = p.stagePrice;
          p.source = 'stage';
        }

        if (oldFlash && p.flashPrice && String(oldFlash) !== String(p.flashPrice)) {
          ev.priceChanged.push({ sku, name: p.name, from: oldFlash, to: p.flashPrice, orig: p.orig || old.orig || '', kind: 'flash' });
        } else if (!oldFlash && p.flashPrice && old.price && String(old.price) !== String(p.flashPrice)) {
          // 之前秒杀价已回落/首次进入秒杀楼层：用上一轮展示价做基线，避免漏推
          ev.priceChanged.push({ sku, name: p.name, from: old.price, to: p.flashPrice, orig: p.orig || old.orig || '', kind: 'flash' });
        } else if (oldStage && p.stagePrice && String(oldStage) !== String(p.stagePrice)) {
          ev.priceChanged.push({ sku, name: p.name, from: oldStage, to: p.stagePrice, orig: p.orig || old.orig || '', kind: 'stage' });
        }
      } else {
        if (old.pending && p.streak >= HOTZONE_CONFIRM_N) {
          p.pending = false;
          ev.addedHotzoneConfirmed.push(p);
        } else p.pending = !!old.pending;
      }
    }
  }
  for (const [sku, p] of Object.entries(prevP)) {
    if (!currP[sku]) {
      if (isTracked(p)) ev.removed.push(p);
      else if (!p.pending && (p.streak || 1) >= HOTZONE_CONFIRM_N) ev.removed.push(p);
    }
  }
  // 时段切换检测（如 10:00 场 → 20:00 场）
  const pid = (prev.stage && prev.stage.id) || '';
  const cid = (curr.stage && curr.stage.id) || '';
  if (pid && cid && pid !== cid) ev.stageChanged = { from: prev.stage, to: curr.stage };
  return ev;
}

function fmtProduct(p) {
  const name = (p.restock ? '[重新上架] ' : '') + (p.name ? p.name.slice(0, 40) : '(热区商品)');
  const price = p.price ? `￥${p.price}${p.orig && p.orig !== p.price ? `（日常价￥${p.orig}）` : ''}` : '';
  const extra = [];
  if (p.stock) extra.push(`库存${p.stock}`);
  if (p.limit) extra.push(`限购${p.limit}`);
  const tag = extra.length ? ' [' + extra.join(' ') + ']' : '';
  const stageTag = p.stageId ? ` <场次${p.stageId}>` : '';
  return `${name} ${price}${tag}${stageTag} | ${p.shop || '-'} | SKU:${p.sku} | https://item.m.jd.com/product/${p.sku}.html`;
}

// 时段的简短描述，如 "10:00 场"
function stageLabel(stage) {
  if (!stage) return '';
  const t = (stage.time || '').match(/\s(\d{2}:\d{2}):/);
  return t ? t[1] + ' 场' : '';
}

// ================= 商品页取名（热区 SKU 补名） =================
// 热区商品在活动页里只有 SKU 链接没有名字；商品页 <title> 是服务端渲染的，能直接拿到
function resolveItemName(sku) {
  return new Promise((resolve) => {
    const req = https.get('https://item.m.jd.com/product/' + encodeURIComponent(sku) + '.html', {
      headers: { 'User-Agent': UA, 'Accept-Encoding': 'gzip, deflate' },
      timeout: 12000,
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return resolve(''); }
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        let b = Buffer.concat(chunks);
        const enc = (res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc.includes('gzip')) b = zlib.gunzipSync(b);
          else if (enc.includes('deflate')) b = zlib.inflateSync(b);
        } catch (e) {}
        const t = b.toString('utf8').match(/<title[^>]*>([^<]*)<\/title>/i);
        const name = t
          // 标题尾部站点后缀用 Unicode 转义书写（同上，功能不变）
          ? t[1].replace(/【图片[^】]*】/g, '').replace(/[-—]+\s*\u4eac\u4e1c\s*$/, '').trim()
          : '';
        resolve(name.slice(0, 60));
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(''); });
    req.on('error', () => resolve(''));
  });
}

// ================= Qmsg 推送 =================// 坑（已踩，2026-10-09）：Qmsg 会对消息做合规检测，URL / IPv4 / 连续数字串 / 敏感词 属
// "绝对禁止内容"，命中后消息被【静默丢弃】—— 接口照样返回 success:true 并给出 msgId，
// 但 QQ 永远收不到。所以"接口返回成功"不等于"人收到了"。
// 对策：推送前清洗违禁内容 + 提交后查询真实投递状态。
const QMSG_STATUS_TEXT = {
  1: '✅ 已送达 QQ',
  0: '⚠️ 未回执（QQ 未返回结果，可能仍在投递）',
  2: '❌ 消息违规，已被丢弃',
  '-1': '❌ 发送失败',
};
let qmsgLastPostAt = 0;
// 当前场次 id（用于生成活动页定位链接的 linkStage 参数）
let CURRENT_STAGE_ID = '';

// 剔除 Qmsg 判违规的内容（实测规律，见上方注释）：
//   URL、IPv4、长数字串(SKU)，以及最隐蔽的【价格表达】(￥1299 / 1299 元)——
//   价格会被"云文字识别"判成电商价格广告而静默丢弃，文档里没写，是实测出来的
function sanitizeForQmsg(text) {
  return String(text)
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '')
    .replace(/[￥¥]\s*[\d,]+(?:\.\d+)?/g, '')
    .replace(/[\d,]+(?:\.\d+)?\s*(?:元|块钱|块)/g, '')
    .replace(/\bSKU\s*[:：]\s*/gi, '')
    .replace(/链接\s*[:：]\s*/g, '')
    .replace(/[￥¥]/g, '')
    .replace(/(价格|售价|特价|低价|半价|单价|参考价|促销|折扣|优惠券|优惠|秒杀)/g, '')
    .replace(/\d{5,}/g, m => m.replace(/(\d{3})(?=\d)/g, '$1 '))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n[ \t]*\n+/g, '\n')
    .trim();
}

// 商品名里若含"特价/秒杀"这类电商价格词，会连累整条消息被判违规，先清掉
function cleanName(name) {
  return String(name || '')
    .replace(/[￥¥]/g, '')
    .replace(/(价格|售价|特价|低价|半价|单价|参考价|促销|折扣|优惠券|优惠|秒杀|抢购)/g, '');
}

function qmsgRequest(method, urlPath, body) {
  return new Promise((resolve) => {
    const headers = body
      ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
      : {};
    const req = https.request({ hostname: 'qmsg.zendee.cn', path: urlPath, method, headers, timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (e) {}
        resolve({ http: res.statusCode, raw, json });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', e => resolve({ http: 0, raw: 'ERR ' + e.message, json: null }));
    if (body) req.write(body);
    req.end();
  });
}

// 提交推送（官方限制：同一 KEY 每 5 秒最多一次；实测状态查询也占限流窗口，
// 客户端按 6.5s 排队仍可能撞上，所以撞限流时自动再等 6s 重试一次）
async function qmsgSend(text) {
  let r = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const wait = 6500 - (Date.now() - qmsgLastPostAt);
    if (qmsgLastPostAt && wait > 0) await sleep(wait);
    qmsgLastPostAt = Date.now();
    r = await qmsgRequest('POST', '/v3/send/' + encodeURIComponent(QMSG_KEY), 'msg=' + encodeURIComponent(text));
    if (r.http !== 400 || !/频率/.test(r.raw) || attempt >= 2) break;
    log('撞上 Qmsg 5s 限流（' + r.raw.slice(0, 80) + '），等 6 秒重试');
  }
  const j = r.json || {};
  const msgId = typeof j.data === 'number' ? j.data : ((j.info && j.info.msgId) || null);
  return { ok: !!(j.success && msgId), http: r.http, msgId, raw: r.raw };
}

// 查询投递状态：0=未回执 1=发送成功 2=消息违规 -1=发送失败（推送是异步的，需轮询几次）
async function qmsgStatus(msgId) {
  let last = 0;
  for (let i = 0; i < 5; i++) {
    await sleep(1600);
    const r = await qmsgRequest('GET', '/v3/msg/status/' + encodeURIComponent(QMSG_KEY) + '?msgId=' + msgId);
    if (r.json && r.json.success && typeof r.json.data === 'number') last = r.json.data;
    if (last === 1 || last === 2 || last === -1) return last;
  }
  return last;
}

// 发一条并查询真实投递状态；返回 { st, msgId }（st: 1=送达 2=违规 -1=失败 0=未回执）
async function qmsgSendChecked(text) {
  const r = await qmsgSend(text);
  if (!r.ok) { log(`Qmsg 提交失败 HTTP ${r.http} ${r.raw.slice(0, 150)}`); return { st: -1, msgId: null }; }
  const st = await qmsgStatus(r.msgId);
  log(`Qmsg 投递结果 msgId=${r.msgId} → ${QMSG_STATUS_TEXT[st] || ('状态 ' + st)}`);
  return { st, msgId: r.msgId };
}

// 兜底文案：只保留首行（首行不含商品名，实测可送达）
function fallbackForQmsg(text) {
  const head = String(text).split('\n')[0].slice(0, 60).trim();
  return head + '\n（详情请打开官方 App 查看）';
}

async function qmsgPush(text) {
  if (!QMSG_KEY) { log('未配置 QMSG_KEY，跳过推送'); return false; }
  const safe = sanitizeForQmsg(text);
  const first = await qmsgSendChecked(safe);
  if (first.st === 1) return true;
  if (first.st === 2) {
    // 被判违规（商品名里带"特价/秒杀"之类词时也会）→ 用兜底文案重发，保证至少能提醒到
    const fb = sanitizeForQmsg(fallbackForQmsg(safe));
    log('⚠️ 主文案被判违规，改用兜底文案重发：\n' + fb);
    const second = await qmsgSendChecked(fb);
    return second.st === 1;
  }
  log('推送未送达，清洗后的正文如下（供排查）：\n' + safe);
  return false;
}

// 列表推送：整条发 → 若整条被判违规（个别商品名含违禁词，如"神仙水"这类代购热词），
// 逐个商品重发，不让人一个名字连累整单；全军覆没才退到"只发标题"兜底
async function qmsgPushList(head, lines, tail) {
  if (!QMSG_KEY) { log('未配置 QMSG_KEY，跳过推送'); return false; }
  const full = sanitizeForQmsg(head + '\n' + lines.join('\n') + (tail ? '\n' + tail : ''));
  const first = await qmsgSendChecked(full);
  if (first.st === 1) return true;
  if (first.st === 2) {
    log('⚠️ 整条被判违规，改为逐个商品重发');
    let ok = 0, blocked = 0;
    for (const line of lines) {
      const r = await qmsgSendChecked(sanitizeForQmsg(head + '\n' + line + '\n（详情请打开官方 App 查看）'));
      if (r.st === 1) ok++;
      else if (r.st === 2) blocked++;
    }
    log(`逐个重发完成：${ok}/${lines.length} 条送达${blocked ? `（${blocked} 个商品名被平台过滤）` : ''}`);
    if (blocked > 0 && ok > 0) {
      // 被过滤的商品在 QQ 里无声消失会让人误以为漏推，补一条提示
      await qmsgSendChecked(sanitizeForQmsg(head + `\n（另有 ${blocked} 个商品名被平台过滤无法显示，请打开官方 App 查看）`));
    }
    if (ok > 0) return true;
    return qmsgPush(head + '\n（详情请打开官方 App 查看）');
  }
  return qmsgPush(full); // 其他失败（未回执/失败）走常规兜底
}

// ================= PushPlus（微信）推送 =================
// 与 Qmsg(QQ) 双通道并行：微信通道无内容审查——价格、链接、任意商品名（避孕套/美瞳/神仙水
// 这些 QQ 通道被拦的）都能发。免费版 200 条/天，需 PUSHPLUS_TOKEN（pushplus.plus，需实名认证）
function httpPostJson(hostname, urlPath, body) {
  return new Promise((resolve) => {
    const req = https.request({
      hostname, path: urlPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 15000,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (e) {}
        resolve({ http: res.statusCode, json, raw });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ http: 0, json: null, raw: 'timeout' }); });
    req.on('error', (e) => resolve({ http: 0, json: null, raw: e.message }));
    req.end(body);
  });
}

// 推送带重试：网络抖动/接口 5xx 时最多尝试 3 次，避免"变化了但没推出去"
async function pushWithRetry(label, body, name) {
  let r = null, ok = false;
  for (let i = 1; i <= 4; i++) {
    r = await httpPostJson('www.pushplus.plus', '/send', body);
    ok = !!(r.json && r.json.code === 200);
    if (ok) break;
    if (i < 4) {
      // code 999 = 推送频率过快：多等一会再试，普通失败 2 秒后重试
      const waitMs = (r.json && r.json.code === 999) ? 15000 : 2000;
      log(`${label} 第 ${i}/4 次提交失败，${waitMs / 1000} 秒后重试`);
      await sleep(waitMs);
    }
  }
  log(`${label} ` + (ok ? '✅ 已提交' : '❌ ' + String(r && r.raw).slice(0, 150)));
  return ok;
}

// 注意：微信渠道（PUSHPLUS_TOKEN 默认 wechat）已停用，pushPlusAll 不再调用此函数
async function pushPlusSend(title, content) {
  if (!PUSHPLUS_TOKEN) { log('未配置 PUSHPLUS_TOKEN，跳过微信推送'); return false; }
  const body = JSON.stringify({ token: PUSHPLUS_TOKEN, title: String(title).slice(0, 18), content: String(content), template: 'html' });
  return pushWithRetry('PushPlus(微信)', body);
}

// QQ 渠道（PushPlus 官方 QQ 机器人，需在 pushplus 后台绑定）：与微信同内容，
// 不走 Qmsg 的内容审查——链接/价格/商品名完整可发。
// QQ 渠道可用独立 token（PUSHPLUS_QQ_TOKEN，绑定 QQ 机器人的账号），缺省回落到微信 token
const PUSHPLUS_QQ_TOKEN = process.env.PUSHPLUS_QQ_TOKEN || '';
async function pushPlusQQSend(title, content) {
  const tk = PUSHPLUS_QQ_TOKEN || PUSHPLUS_TOKEN;
  if (!tk) { log('未配置 PUSHPLUS token，跳过 QQ 机器人推送'); return false; }
  const body = JSON.stringify({ token: tk, title: String(title).slice(0, 18), content: String(content), template: 'html', channel: 'qq' });
  return pushWithRetry('PushPlus(QQ机器人)', body);
}

// PushPlus App 渠道：推送到 PushPlus 官方 App（独立 token，内容与微信一致）
const PUSHPLUS_APP_TOKEN = process.env.PUSHPLUS_APP_TOKEN || '';
async function pushPlusAppSend(title, content) {
  const tk = PUSHPLUS_APP_TOKEN || PUSHPLUS_TOKEN;
  if (!tk) { log('未配置 PUSHPLUS_APP_TOKEN，跳过 App 推送'); return false; }
  const body = JSON.stringify({ token: tk, title: String(title).slice(0, 18), content: String(content), template: 'html', channel: 'app' });
  return pushWithRetry('PushPlus(App)', body);
}

// 微信渠道已停用：只推 QQ 机器人 + App（两个渠道内容一致）
async function pushPlusAll(title, content) {
  const b = await pushPlusQQSend(title, content);
  const c = await pushPlusAppSend(title, content);
  return b || c;
}

// ===== PushPlus 分段推送（整场/大批量清单）=====
// PushPlus 单条内容上限约 2 万字符：整场清单按实际字符长度自动切成多段依次推送，
// 标题带「1/N」按顺序查看；段间留 2.5 秒，降低 code 999 频率限制概率
const PUSH_SEG_MAX = Number(process.env.PUSH_SEG_MAX || 19000); // 单条目标上限（留 1k 余量）
const PUSH_SEG_BUDGET = Number(process.env.PUSH_SEG_BUDGET || 0); // 调试用：强制每段商品字符预算

// opts: { title, titleShort, prefix, items, tail, newSkus }
async function pushProductSegments(opts) {
  const { title, titleShort, prefix, items, tail, newSkus } = opts;
  const set = newSkus || null;
  const list = items || [];
  if (!list.length) return false;
  const perItem = list.map(p => productsHtml([p], set));
  const pre = prefix || '';
  const suf = tail || '';
  // 预算 = 单条上限 - 前言/尾部/分段标记/时间等固定开销（尾部变价段最多约 5k 字符）
  const overhead = pre.length + suf.length + 420;
  const budget = PUSH_SEG_BUDGET > 0 ? PUSH_SEG_BUDGET : Math.max(4000, PUSH_SEG_MAX - overhead);
  const chunks = [];
  let cur = [], curLen = 0;
  for (let i = 0; i < list.length; i++) {
    const addLen = perItem[i].length + 4;
    if (cur.length && curLen + addLen > budget) { chunks.push(cur); cur = []; curLen = 0; }
    cur.push(perItem[i]); curLen += addLen;
  }
  if (cur.length) chunks.push(cur);
  const n = chunks.length;
  const base = n > 1 ? (titleShort || title) : title;
  let anyOk = false;
  for (let i = 0; i < n; i++) {
    if (i > 0) await sleep(2500);
    const segTitle = n > 1 ? `${base} ${i + 1}/${n}` : title;
    const marker = n > 1 ? `<b>（第 ${i + 1}/${n} 段）</b> ` : '';
    const body = marker + pre + chunks[i].join('<br>') +
      (i === n - 1 ? suf : '<br>——<br>时间: ' + ts());
    if (n > 1) log(`  分段推送 ${i + 1}/${n}：${segTitle}（约 ${body.length} 字符）`);
    const ok = await pushPlusAll(String(segTitle).slice(0, 18), body);
    anyOk = anyOk || ok;
  }
  return anyOk;
}

// 京东 App 深链（官方 openapp scheme）：点开直达商品详情页，skuId 逐个替换
function buildDeepLink(sku) {
  return 'openapp.jdmobile://virtual?params=' + JSON.stringify({
    category: 'jump',
    des: 'productDetail',
    skuId: String(sku),
    source_type: 'tongtianta',
    pdExtFlagSpu: { channelParam: { channelId: '1000002033' } },
    yrqNew: '1',
    isFromOpenApp: true,
    firstEnterDetail: '0',
    eventId: 'Babel_H5FirstClick',
  });
}

// HTML 属性转义（深链里含大量引号）
function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// 二维码页：只传 sku + t=deep，深链由页面自己拼（否则每条要多 300+ 字符）
function qrPageUrl(p) {
  return 'https://evringsaki.github.io/monitor/p/9iqpver7qz.html?t=deep&sku=' + encodeURIComponent(p.sku);
}
// 面板页（完整清单）：新场次/上新条目超过 30 条时折叠，消息末尾附面板链接兜底
const PANEL_URL = 'https://evringsaki.github.io/monitor/p/b4wx39saxv8x.html';
function panelLink(label) {
  const hash = PANEL_KEY ? '#k=' + encodeURIComponent(PANEL_KEY) : '';
  return " · <a href='" + PANEL_URL + hash + "'>" + (label || '查看面板') + '</a>';
}

// 同一商品常以不同 SKU 出现在时段/楼层与秒杀楼层（如 嘉士利牛肉薄脆饼：时段￥39.9 / 秒杀￥1），
// 推送时按名字前 6 个字符去重，优先保留秒杀楼层（价格更真实）的版本
function dedupePush(list) {
  const norm = (p) => String(p.name || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(0, 6);
  const out = [];
  for (const p of list) {
    const k = norm(p);
    const i = k ? out.findIndex(q => norm(q) === k && q.source !== p.source) : -1;
    if (i < 0) { out.push(p); continue; }
    const q = out[i];
    out[i] = (p.source === 'flash' && q.source !== 'flash') ? p : q;
  }
  return out;
}

// 新场次清单排序：真正没推送过的新品排最前面（避免被 30 条上限截掉），老品/回归品放后面；组内按价格升序
function sortStageProducts(products, notifiedList) {
  const notifiedSet = new Set(notifiedList || []);
  return products
    .filter(p => p.source === 'flash' || p.source === 'stage' || p.source === 'main')
    .sort((a, b) => {
      const na = notifiedSet.has(a.sku) ? 1 : 0;
      const nb = notifiedSet.has(b.sku) ? 1 : 0;
      if (na !== nb) return na - nb;
      return (parseFloat(a.price) || 99999) - (parseFloat(b.price) || 99999);
    });
}

// items：商品数组；newSkus：本轮新品 SKU 集合（只有新品才附「二维码·链接」）
function productsHtml(items, newSkus) {
  const linkSet = newSkus || null;
  return items.map((p, i) => {
    const name = (p.restock ? '🔄 ' : '') + (String(p.name || '').slice(0, 40) || '（热区商品）');
    const bits = [];
    // 预告价/现价/日常价：日常价不同则加删除线展示，对齐"￥229（原价 ￥350）"的常见样式
    if (p.price) {
      bits.push('￥' + p.price
        + (p.now && p.now !== p.price ? ' 现价￥' + p.now : '')
        + (p.orig && p.orig !== p.price ? ' <s>日常价￥' + p.orig + '</s>' : ''));
    }
    if (p.stock) bits.push('库存' + p.stock);
    if (p.limit) bits.push('限购' + p.limit);
    // 单引号属性：深链里有大量双引号，用单引号可免去 &quot; 转义（每条省 100+ 字符）
    const tools = (linkSet && linkSet.has(p.sku))
      ? " · <a href='" + qrPageUrl(p) + "'>二维码</a> · <a href='" + buildDeepLink(p.sku) + "'>链接</a>"
      : '';
    return (i + 1) + '. <a href="https://item.m.jd.com/product/' + p.sku + '.html">' + name + '</a><br>&nbsp;&nbsp;' + bits.join(' ｜ ') + tools;
  }).join('<br>');
}

// 变价明细（微信）：对齐"￥839（日常价 ￥1399） → ￥419.5（日常价 ￥1399）"样式
// 每条同样附「二维码 · 链接」
function priceChangeHtml(list) {
  return list.map(c => {
    const og = c.orig ? `（日常价 ￥${c.orig}）` : '';
    const kindTag = c.kind === 'stage' ? '（时段价）' : '';
    const extra = [c.now && ('现价' + c.now), c.stock && ('库存' + c.stock), c.limit && ('限购' + c.limit)].filter(Boolean).join(' ');
    const extraTag = extra ? ` [${extra}]` : '';
    const tools = ` · <a href='${qrPageUrl(c)}'>二维码</a> · <a href='${buildDeepLink(c.sku)}'>链接</a>`;
    return `· <a href="https://item.m.jd.com/product/${c.sku}.html">${c.name || '（未命名）'}</a>：￥${c.from}${og} → <b>￥${c.to}</b>${og}${kindTag}${extraTag}${tools}`;
  }).join('<br>');
}

// ================= 未来场次预告 =================
// 场次开抢前，页面 stageInfoList 会列出接下来 1~2 个场次；带 ?linkStage=<场次ID> 可提前拿到该场商品，
// 拆了子专场的场次还需再带 ?linkTab=<子专场linkTab>（如美瞳专场 43、新年装饰 42）。
function withStageParams(stageId, linkTab) {
  const u = new URL(PAGE_URL);
  u.searchParams.set('linkStage', String(stageId));
  if (linkTab != null && linkTab !== '') u.searchParams.set('linkTab', String(linkTab));
  u.searchParams.set('_ts', String(Date.now()));
  return u.toString();
}

// 预告商品取名：不同子专场的商品结构不一样，先查常见字段，再在商品对象内浅层兜底找 name-ish 字段
function pickPreviewName(p, cfg, ext) {
  const cands = [
    cfg.copyWriting, cfg.shortTitle, cfg.name, cfg.wname, cfg.productName, cfg.wareName,
    p.name, p.shortTitle, p.productName, p.skuName, p.wname, p.wareName, p.title,
    (p.productBaseInfo && (p.productBaseInfo.name || p.productBaseInfo.shortTitle)),
    ext.shortTitle, ext.name, ext.wname,
  ];
  for (const v of cands) if (v && String(v).trim()) return String(v).trim();
  let found = '';
  (function w(o, d) {
    if (found || !o || typeof o !== 'object' || d > 3) return;
    if (Array.isArray(o)) { o.forEach(x => w(x, d + 1)); return; }
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (typeof v === 'string') {
        const t = v.trim();
        if (t.length >= 2 && t.length <= 80 && /^(name|shortTitle|copyWriting|wareName|wname|productName|skuName|goodsName|displayName|title)$/i.test(k)) { found = t; return; }
      } else if (v && typeof v === 'object') w(v, d + 1);
    }
  })(p, 0);
  return found;
}

// 从预告页 HTML 提取指定场次的商品与子专场配置
// opts.linkTab：按子专场指定抓取时，该子专场内容可能属于独立子活动（stageId 不同于父场次，如“新年装饰”），放行不匹配的 stageId
function extractPreviewFromHtml(html, stageId, opts) {
  const react = extractReactData(html);
  const ad = (react && react.activityData) || {};
  let best = null;
  ((ad && ad.floorList) || []).forEach(f => {
    const pgr = f && f.providerData && f.providerData.data && f.providerData.data.productGroupResult;
    if (!pgr || !pgr.stages) return;
    const stages = pgr.stages.stageInfoList || [];
    if (!best || stages.length > best.stages.length) best = { pgr };
  });
  if (!best) return { tabs: {}, baseTabs: [], products: [] };
  const tabs = {};
  (((best.pgr.subStages || {}).subTabList) || []).forEach(t => {
    if (t && t.linkTab != null) tabs[String(t.linkTab)] = String(t.tabName || '');
  });
  const products = [];
  const seen = new Set();
  const baseTabs = new Set();
  (Array.isArray(best.pgr.contents) ? best.pgr.contents : []).forEach(c => {
    if (!c) return;
    const lt = c.linkTab != null ? String(c.linkTab) : '';
    if (opts && opts.linkTab != null && lt && lt !== String(opts.linkTab)) return; // 指定子专场时只取其内容
    if (lt) baseTabs.add(lt);
    const ignoreStage = !!(opts && opts.linkTab != null && lt === String(opts.linkTab));
    const pg = c.content && c.content.productGroupList;
    (Array.isArray(pg) ? pg : []).forEach(g => {
      (g.stageInfoList || []).forEach(s => {
        const sid = String(s.stageId || g.curStageId || '');
        if (!ignoreStage && stageId && sid && sid !== String(stageId)) return; // 只认目标场次，防止回退时把当前场商品当成预告
        const raw = s.productInfoList || [];
        const list = Array.isArray(raw) ? raw : Object.values(raw);
        list.forEach(p => {
          const ext = p.extension || {};
          const cfg = p.productConfigInfo || {};
          const pext = p.productExtInfo || {};
          // 优先取 skuId：部分子专场（如美瞳专场）同一 spuId 下有多个规格/色号 SKU，
          // 只用 spuId 会把 86 个商品去重成 4 个；没有 skuId 时回落到 spuId
          const skuCands = [ext.skuId, p.skuId, p.sku, p.productBaseInfo && p.productBaseInfo.skuId, ext.spuId, p.spuId];
          const skuRaw = skuCands.find(x => x != null && /^\d{5,}$/.test(String(x)));
          const sku = skuRaw != null ? String(skuRaw) : '';
          if (!sku || seen.has(sku)) return;
          seen.add(sku);
          const base = p.productBaseInfo || {};
          const promo = p.productPromoInfo || {};
          // 预告价（开抢活动价）：productPromoInfo.promoPrice（与秒杀楼层一致，如 1元抢新=1）
          // 现在价：productBaseInfo.pPrice 优先，回落 regularPrice / base.price
          // 日常价：productBaseInfo.jdPrice
          const vstr = v => (v != null && String(v) !== '' ? String(v) : '');
          const promoPrice = vstr(promo.promoPrice);
          const nowPrice = vstr(base.pPrice) || vstr(pext.regularPrice) || vstr(base.price);
          const dailyPrice = vstr(base.jdPrice);
          const price = promoPrice || nowPrice; // 预告展示价=开抢活动价，没有活动价时回落现价
          let now = '';
          let orig = '';
          if (dailyPrice && dailyPrice !== price) {
            if (nowPrice && nowPrice !== price && nowPrice !== dailyPrice) now = nowPrice; // 现价与日常价不同才单独展示
            orig = dailyPrice; // 日常价
          } else if (nowPrice && nowPrice !== price) {
            now = nowPrice; // 没有可区分的日常价时把当前售价标出来
          }
          const name = pickPreviewName(p, cfg, ext);
          if (!name) {
            // 无名称的商品（图片位/裸数据）不进预告、不推送；打一次诊断日志便于后续适配字段
            if (!global.__prevNameDiag) {
              global.__prevNameDiag = 1;
              log('预告无名样本 sku=' + sku + ' ￥' + price + ' | pKeys=' + Object.keys(p).join(',') + ' | cfg=' + JSON.stringify(cfg).slice(0, 160) + ' | extKeys=' + Object.keys(ext).join(',') + ' | base=' + JSON.stringify(p.productBaseInfo || {}).slice(0, 160));
            }
            return;
          }
          if (!price) return; // 无价格不进入预告
          // 库存：剩余促销库存 leftPromoStock 优先，其次 promoStock / extension.promoStock
          let stock = '';
          for (const v of [promo.leftPromoStock, promo.promoStock, ext.promoStock]) {
            if (v != null && String(v) !== '') { stock = String(v); break; }
          }
          // 限购：extension.limitCount 优先，其次促销限购 limitCount / scaleBuyLimit
          let limit = '';
          for (const v of [ext.limitCount, promo.limitCount, promo.scaleBuyLimit]) {
            if (v != null && String(v) !== '' && Number(v) > 0) { limit = String(v); break; }
          }
          products.push({
            sku,
            name,
            price,
            now,
            orig,
            stock,
            limit,
            shop: ext.shopName || '',
            tab: lt,
            tabName: '',
          });
        });
      });
    });
  });
  return { tabs, baseTabs: [...baseTabs], products };
}

// 轻量抓取（预告用）：最多 2 次直连尝试，命中验证页/空壳页/失败就放弃本轮，不抛错不告警
async function fetchPreviewHtml(url) {
  for (let a = 1; a <= 2; a++) {
    global.__UA__ = UA_POOL[(Date.now() + a) % UA_POOL.length];
    let h = null;
    try { h = await fetchHtml(url, { timeoutMs: 12000, quiet: true }); } catch (e) { h = null; }
    if (!h) { await sleep(600); continue; }
    if (VERIFY_PHRASES.some(p => h.includes(p)) || isShellPage(h)) { await sleep(900 + Math.floor(Math.random() * 900)); continue; }
    if (!/window\.__react_data__\s*=/.test(h)) { await sleep(600); continue; }
    return h;
  }
  return null;
}

// 抓取一个未来场次（每轮实时）：base + 子专场逐个抓；
// 已确认是“纯子专场场次”（base 不下发商品）的，下一轮直接抓子专场，省掉 base 请求
async function fetchStagePreview(stageId, prevRec) {
  const out = { ok: false, partial: false, tabs: {}, baseTabs: [], mode: '', products: [] };
  const knownTabs = prevRec && prevRec.tabs ? Object.keys(prevRec.tabs) : [];
  const pickTabName = lt => String((out.tabs[lt] != null ? out.tabs[lt] : '') || '');
  const getTab = async lt => {
    const h = await fetchPreviewHtml(withStageParams(stageId, lt));
    if (!h) return null; // 抓取失败
    let r;
    try { r = extractPreviewFromHtml(h, stageId, { linkTab: lt }); } catch (e) { return null; }
    Object.assign(out.tabs, r.tabs || {}); // 子专场返回里可能带更新后的 tabs 名称
    return (r.products || []).map(p => ({ ...p, tab: lt, tabName: pickTabName(lt) }));
  };
  await sleep(200 + Math.floor(Math.random() * 300));
  if (prevRec && prevRec.mode === 'tabs' && knownTabs.length) {
    // 已知该场是子专场结构（base 无商品）：直接抓各子专场
    out.tabs = { ...(prevRec.tabs || {}) };
    out.baseTabs = prevRec.baseTabs || [];
    const merged = [];
    let failed = 0;
    for (const lt of knownTabs.slice(0, 6)) {
      const got = await getTab(lt);
      if (got == null) failed++; else merged.push(...got);
      await sleep(250 + Math.floor(Math.random() * 350));
    }
    if (failed === knownTabs.length) return out; // 全部失败：本轮放弃（保留上轮）
    out.products = merged;
    out.mode = 'tabs';
    out.ok = true;
    out.partial = failed > 0;
    return out;
  }
  // 先抓 base
  const hb = await fetchPreviewHtml(withStageParams(stageId));
  if (!hb) return out;
  let base;
  try { base = extractPreviewFromHtml(hb, stageId); } catch (e) { return out; }
  out.tabs = { ...(base.tabs || {}) };
  out.baseTabs = base.baseTabs || [];
  const merged = (base.products || []).map(p => ({ ...p, tabName: pickTabName(p.tab) }));
  const baseTabSet = new Set(out.baseTabs);
  const allTabs = Object.keys(out.tabs);
  // base 有商品：只补抓 base 没带出来的子专场（如 饰品专场）；
  // base 无商品：抓全部子专场（如 美瞳专场/新年装饰）
  const extraTabs = merged.length ? allTabs.filter(lt => !baseTabSet.has(lt)) : allTabs;
  let failedTabs = 0;
  for (const lt of extraTabs.slice(0, 6)) {
    await sleep(250 + Math.floor(Math.random() * 350));
    const got = await getTab(lt);
    if (got == null) failedTabs++; else merged.push(...got);
  }
  const uniq = new Map();
  merged.forEach(p => { if (!uniq.has(p.sku)) uniq.set(p.sku, p); });
  out.products = [...uniq.values()];
  out.ok = true;
  out.partial = failedTabs > 0;
  out.mode = (base.products || []).length ? 'base' : 'tabs';
  return out;
}

// 用于判断快照里的预告数据是否有变化（去掉 updatedAt 时间戳）
function stripUpcoming(u) {
  const out = {};
  Object.keys(u || {}).sort().forEach(sid => {
    const r = u[sid] || {};
    out[sid] = {
      time: r.time || '', et: r.et || '', tabs: r.tabs || {}, baseTabs: r.baseTabs || [], mode: r.mode || '', notified: r.notified || [],
      products: Object.keys(r.products || {}).sort().map(sku => { const p = r.products[sku]; return [sku, p.name, p.price, p.now || '', p.orig || '', p.tab]; }),
    };
  });
  return JSON.stringify(out);
}

// ================= 主流程 =================
const UA_POOL = [
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 12; Redmi Note 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; V2309A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36',
];

// ===== 异常告警（PushPlus）：同类问题 30 分钟内只通知一次，避免刷屏 =====
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;
async function alertAdmin(kind, title, detail) {
  try {
    let state = {};
    try { state = ((loadState() || {}).alertState) || {}; } catch (e) {}
    const now = Date.now();
    if (state[kind] && now - state[kind] < ALERT_COOLDOWN_MS) {
      log(`告警[${kind}] 30 分钟内已通知过，跳过`);
      return false;
    }
    const ok = await pushPlusAll(title, String(detail || '') + '<br>时间: ' + ts());
    // 记录到快照（工作流会一并提交），实现跨轮/跨次运行的冷却
    try {
      const po = loadState() || {};
      po.alertState = Object.assign({}, po.alertState || {}, { [kind]: now });
      saveState(po);
    } catch (e) {}
    log(`告警已通过 PushPlus 发送[${kind}]：${ok ? '成功' : '失败'}`);
    return ok;
  } catch (e) { log('告警发送异常: ' + e.message); return false; }
}

async function main() {
  ensureDir(STATE_PATH);
  // Qmsg 通道已停用，这里不再提示

  // 1) 抓取（带重试：1-2 次直连，3 次起走 r.jina.ai 中转）
  //    调试：可用 PAGE_FILE 环境变量直接读取本地 HTML
  let html = null;
  if (process.env.PAGE_FILE && fs.existsSync(process.env.PAGE_FILE)) {
    html = fs.readFileSync(process.env.PAGE_FILE, 'utf8');
    log('从本地文件读取页面（调试模式）：' + process.env.PAGE_FILE);
  }
  const MAX_RETRY = html ? 0 : 5;
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    const viaJina = attempt >= 3;
    global.__UA__ = UA_POOL[(attempt - 1) % UA_POOL.length];
    try { html = await fetchHtml(PAGE_URL, { viaJina }); }
    catch (e) { log(`第 ${attempt}/${MAX_RETRY} 次${viaJina ? '（jina中转）' : '（直连）'}抓取失败：${e.message}`); html = null; }
    if (html) {
      if (VERIFY_PHRASES.some(p => html.includes(p))) {
        log(`第 ${attempt}/${MAX_RETRY} 次命中验证页，稍后${viaJina ? '重试' : '换 UA 重试'}`);
        html = null;
      } else if (isShellPage(html)) {
        log(`第 ${attempt}/${MAX_RETRY} 次拿到空壳页（无 __react_data__，长度 ${html.length}），稍后重试`);
        html = null;
      } else {
        log(`第 ${attempt} 次尝试${viaJina ? '（jina中转）' : '（直连）'}获取到真实页面，长度 ${html.length}`);
        break;
      }
    }
    if (attempt < MAX_RETRY) {
      const wait = viaJina ? 2000 : (3000 + Math.floor(Math.random() * 5000));
      log(`等待 ${(wait / 1000).toFixed(1)} 秒后重试...`);
      await sleep(wait);
    }
  }
  if (!html) {
    log('全部重试均失败（验证页/空壳页/网络），本轮跳过（整轮巡检全部失败时由循环器统一告警）');
    process.exit(3);
  }

  // 3) 解析
  let snap;
  try { snap = buildSnapshot(html); }
  catch (e) {
    log('解析失败：' + e.message + '（页面结构可能已变）');
    await alertAdmin('parse_fail', '解析失败', '活动页解析出错，页面结构可能已更新：<br>' + e.message);
    process.exit(2);
  }
  CURRENT_STAGE_ID = (snap.stage && snap.stage.id) || '';

  log(`抓取成功：${snap.total} 个 SKU（时段商品 ${snap.stageCount || 0} 个 / 楼层商品 ${snap.mainCount} 个）`);
  if (snap.stage && snap.stage.id) {
    const allStages = (snap.stage.all || []).map(x => (x.time || '').replace(/^\d{4}-\d{2}-\d{2}\s/, '')).filter(Boolean).join(' → ');
    log(`当前场次：${stageLabel(snap.stage)}（stageId=${snap.stage.id}）；全部场次：${allStages}`);
  }

  // 防御：若解析出 0 商品，可能页面是验证页/空壳（关键词没匹配上但实际有问题），跳过不破坏快照
  if (snap.total === 0) {
    log('警告：解析出 0 个商品，疑似异常页面，跳过本次（不更新快照）');
    await alertAdmin('zero_products', '解析0商品', '本轮解析出 0 个商品，疑似异常页面，已跳过（未更新快照）。');
    process.exit(0);
  }

  // 防御：风控降级页（缺少时段模块 → 场次解析不到 + 时段商品为 0）
  // 若上一轮还有在架时段商品，本轮突然一个都没有，说明拿到的是降级页而不是真的全下架。
  // 直接写快照会把时段商品误记为下架，下一轮正常页面回来时又全部"重新上架"，造成刷屏。
  if ((!snap.stage || !snap.stage.id) && (snap.stageCount || 0) === 0) {
    let prevStageCount = 0;
    try {
      const ps = loadState() || {};
      prevStageCount = Object.values(ps.products || {}).filter(p => p.source === 'stage').length;
    } catch (e) {}
    if (prevStageCount > 0) {
      log(`警告：本轮缺少时段模块（场次未解析、时段商品 0 个），疑似风控降级页，沿用上一轮快照，跳过本次`);
      await alertAdmin('degraded', '疑似降级页', `本轮缺少时段模块（场次未解析、时段商品 0 个），疑似风控降级页，已沿用上一轮快照跳过。上一轮时段商品 ${prevStageCount} 个。`);
      process.exit(0);
    }
  }

  // 4) 首跑：建立基线
  if (!fs.existsSync(STATE_PATH)) {
    saveState(snap);
    log('基准快照已建立（首次运行）');
    process.exit(0);
  }

  // 5) 对比
  let prev;
  try { prev = loadState() || { products: {} }; }
  catch (e) {
    log('读取快照状态失败：' + e.message);
    await alertAdmin('state_fail', '快照读取失败', '读取/解密快照失败：' + e.message + '（本轮跳过）');
    process.exit(2);
  }

  // 页面降级时可能解析不到场次（stage.id 为空）：沿用上一轮场次。
  // 否则下一轮 prev.stage.id 为空，会漏掉「新场次开始」的推送（商品又被 notified 去重，等于整场没提示）
  if ((!snap.stage || !snap.stage.id) && prev.stage && prev.stage.id) {
    log(`警告：本轮未解析到场次信息，沿用上一轮场次（stageId=${prev.stage.id}）`);
    await alertAdmin('stage_missing', '场次未解析', `本轮未解析到场次信息，沿用上一轮场次（stageId=${prev.stage.id}），新场次切换检测可能延迟。`);
    snap.stage = prev.stage;
    CURRENT_STAGE_ID = prev.stage.id;
  }

  // ---- 下一场次开抢倒计时 ----
  // 说明：场次是服务端按时间切的，时刻表全在快照里，可以提前提醒"该准备了"；
  //      开抢前若京东下发了商品，还可通过 linkStage/linkTab 提前抓到（见下方未来场次预告）
  snap.reminders = (prev && prev.reminders) || {};
  const nowMs = Date.now();
  Object.keys(snap.reminders).forEach(k => {
    const t = Date.parse(snap.reminders[k]);
    if (!t || nowMs - t > 7 * 864e5) delete snap.reminders[k]; // 只保留 7 天，防止无限增长
  });
  const allStages = (snap.stage && snap.stage.all) || [];
  const curIdx = allStages.findIndex(s => s.id === snap.stage.id);
  const nextStage = curIdx >= 0 ? (allStages[curIdx + 1] || null) : null;
  const remindEvents = [];
  if (nextStage) {
    const startMs = Date.parse(String(nextStage.time || '').replace(' ', 'T') + '+08:00');
    if (!isNaN(startMs)) {
      const minsLeft = (startMs - nowMs) / 60000;
      for (const th of [30, 10, 3]) {
        const key = nextStage.id + '@' + th;
        if (minsLeft > 0 && minsLeft <= th && !snap.reminders[key]) {
          snap.reminders[key] = new Date().toISOString();
          remindEvents.push({ th, minsLeft });
        }
      }
    }
  }

  const ev = diffSnapshots(prev, snap);
  // 保留告警冷却时间戳（否则正常轮写回快照时会把 alertState 抹掉，导致冷却失效重复告警）
  if (prev && prev.alertState) snap.alertState = prev.alertState;
  // 价格册：记录 tracked 商品的最新价，楼层轮换导致商品短暂消失时仍保留 3 天，
  // 重现时可对比出变价（否则消失期间的旧价丢失，变价永远检测不到）
  const bookNow = Date.now();
  const prevBook = (prev && prev.priceBook) || {};
  const book = {};
  for (const p of Object.values(snap.products)) {
    if ((p.source === 'main' || p.source === 'stage' || p.source === 'flash') && p.price)
      book[p.sku] = { price: p.price, orig: p.orig || '', name: p.name, at: bookNow };
  }
  for (const [sku, e] of Object.entries(prevBook)) {
    if (!book[sku] && bookNow - (e.at || 0) <= 3 * 864e5) book[sku] = e;
  }
  snap.priceBook = book;

  // 下架记录表：记录"本轮消失"的 tracked 商品及连续缺席轮数，
  // ≥2 轮视为真下架；之后重新出现会以"重新上架"再推一次（价格册用于保留旧价）
  const prevOffline = (prev && prev.offline) || {};
  const offline = {};
  for (const [sku, old] of Object.entries((prev && prev.products) || {})) {
    if (snap.products[sku]) continue;
    if (!(old.source === 'main' || old.source === 'stage' || old.source === 'flash')) continue;
    const rec = prevOffline[sku];
    offline[sku] = { name: old.name || '', price: old.price || '', rounds: (rec ? (rec.rounds || 0) : 0) + 1, at: bookNow };
  }
  for (const [sku, rec] of Object.entries(prevOffline)) {
    if (!offline[sku] && !snap.products[sku]) offline[sku] = rec;
  }
  // 不按时间过期（3 天后回归也要能识别为"重新上架"），只保数量上限，超出丢最久未出现的
  const offKeys = Object.keys(offline);
  if (offKeys.length > 2000) {
    offKeys.sort((a, b) => (offline[a].at || 0) - (offline[b].at || 0));
    offKeys.slice(0, offKeys.length - 2000).forEach(k => { delete offline[k]; });
  }
  snap.offline = offline;
  // 只推楼层/时段商品（有名字有价格的正经商品）；热区图片位不推（无名、噪音大，只在快照里记录）
  const confirmed = ev.addedMain.length;
  // 已推送名单持久化：本轮推送的 SKU 记入 snap.notified（楼层轮换导致商品消失重现时不再重复推送）
  const prevNotified = (prev && prev.notified) || [];
  if (confirmed > 0) {
    const add = ev.addedMain.map(p => p.sku);
    snap.notified = [...new Set([...prevNotified, ...add])].slice(-1500); // 上限 1500，防无限增长
  } else snap.notified = prevNotified;

  // 5.5) 给无名字的新商品（热区 SKU）补名字：活动页热区只有链接没名字，
  //      去商品页抓 <title>（截掉平台水印式尾缀），成功则随快照持久化
  if (confirmed > 0) {
    const unnamed = ev.addedMain
      .filter(p => !String(p.name || '').trim()).slice(0, 8);
    for (const p of unnamed) {
      const nm = await resolveItemName(p.sku);
      if (nm) {
        p.name = nm;
        if (snap.products[p.sku]) snap.products[p.sku].name = nm;
        log('  ↳ 热区商品补名 ' + p.sku + ' → ' + nm);
      }
    }
  }

  // ===== 未来场次预告（每轮实时抓取，不降频）=====
  // 对 stageInfoList 里未开始的场次（通常 1~2 个）逐个抓：?linkStage=id（+子专场 linkTab）
  // 出现商品即推送预告；之后新增/变价实时推。抓取失败（验证页/网络）只跳过该场次本轮，不告警不打扰
  const prevUpcoming = (prev && prev.upcoming) || {};
  const upcoming = {};
  const previewEvents = [];
  {
    const futStages = process.env.PREVIEW_DISABLED === '1' ? [] : ((snap.stage && snap.stage.all) || []).filter(s => s && s.id && String(s.id) !== String(snap.stage.id) && String(s.status) !== '0');
    for (const st of futStages) {
      const sid = String(st.id);
      const prevRecRaw = prevUpcoming[sid] || null;
      // 旧版本/旧结构记录（无 schema:3）视为无记录，避免拿错误基线推一堆“新增”
      const prevRec = prevRecRaw && prevRecRaw.schema === 5 ? prevRecRaw : null;
      const evBefore = previewEvents.length;
      let res = null;
      try { res = await fetchStagePreview(sid, prevRec); } catch (e) { res = null; }
      if (!res || !res.ok) {
        log(`预告 ${stageLabel(st)}（${sid}）本轮抓取未成功，沿用上轮记录/跳过`);
        if (prevRec) upcoming[sid] = prevRec;
        continue;
      }
      const prevProds = (prevRec && prevRec.products) || {};
      const list = res.products || [];
      const nowIso = new Date().toISOString();
      const prodsObj = {};
      list.forEach(p => {
        prodsObj[p.sku] = { sku: p.sku, name: p.name, price: p.price, now: p.now || '', orig: p.orig || '', stock: p.stock || '', limit: p.limit || '', shop: p.shop || '', tab: p.tab || '', tabName: p.tabName || '' };
      });
      // 部分子专场抓取失败时：保留上轮同场商品，避免下次补齐时被当成“新增”重复推送
      if (res.partial && prevRec) {
        Object.values(prevProds).forEach(p => { if (p && p.sku && !prodsObj[p.sku]) prodsObj[p.sku] = p; });
      }
      if (!Object.keys(prodsObj).length) {
        if (prevRec && Object.keys(prevProds).length) {
          upcoming[sid] = { ...prevRec, updatedAt: nowIso }; // 成功解析但 0 件：保留上轮，避免误清空
        } else {
          upcoming[sid] = {
            schema: 5, stageId: sid, time: st.time || '', et: st.et || '', tabs: res.tabs || {}, baseTabs: res.baseTabs || [], mode: res.mode || '',
            products: {}, notified: [], updatedAt: nowIso,
          };
        }
        continue;
      }
      const prevNotifiedPrev = (prevRec && prevRec.notified) || [];
      const hadProducts = Object.keys(prevProds).length > 0;
      const label = stageLabel({ time: st.time }) || '下一场';
      const dateTag = String(st.time || '').slice(5, 16); // MM-DD HH:mm
      const baseRec = {
        schema: 5, stageId: sid, time: st.time || '', et: st.et || '', tabs: res.tabs || {}, baseTabs: res.baseTabs || [], mode: res.mode || '', updatedAt: nowIso,
      };
      if (!hadProducts) {
        // 首次拿到该未来场次商品 → 预告
        const items = Object.values(prodsObj).map(p => ({ ...p, restock: false }));
        items.sort((a, b) => (parseFloat(a.price) || 99999) - (parseFloat(b.price) || 99999));
        previewEvents.push({ kind: 'first', sid, label, dateTag, items });
        upcoming[sid] = { ...baseRec, products: prodsObj, notified: items.map(p => p.sku) };
      } else {
        // 已有预告记录：检测新增 & 变价
        const added = [];
        const changed = [];
        for (const p of Object.values(prodsObj)) {
          const old = prevProds[p.sku];
          if (!old) added.push({ ...p, restock: prevNotifiedPrev.includes(p.sku) });
          else if (old.price && p.price && String(old.price) !== String(p.price)) {
            changed.push({ sku: p.sku, name: p.name, from: old.price, to: p.price, now: p.now || '', orig: p.orig || '', stock: p.stock || '', limit: p.limit || '' });
          }
        }
        added.sort((a, b) => (parseFloat(a.price) || 99999) - (parseFloat(b.price) || 99999));
        if (added.length) previewEvents.push({ kind: 'add', sid, label, dateTag, items: added });
        if (changed.length) previewEvents.push({ kind: 'price', sid, label, dateTag, items: changed });
        upcoming[sid] = { ...baseRec, products: prodsObj, notified: [...new Set([...prevNotifiedPrev, ...Object.keys(prodsObj)])] };
      }
      log(`预告 ${label}（${sid}）：${Object.keys(prodsObj).length} 个商品${res.mode === 'tabs' ? '（子专场）' : ''}${previewEvents.length > evBefore ? '，有变动' : ''}`);
      if (Object.keys(prodsObj).length) {
        const byTab = {};
        Object.values(prodsObj).forEach(p => { const k = p.tabName || p.tab || '?'; (byTab[k] = byTab[k] || []).push(p); });
        const brief = Object.keys(byTab).map(t => {
          const arr = byTab[t].slice().sort((a, b) => (parseFloat(a.price) || 99999) - (parseFloat(b.price) || 99999));
          const p0 = arr[0];
          return `${t}${arr.length}件(最低￥${p0.price}${p0.now ? ' 现价￥' + p0.now : ''}${p0.orig ? ' 日常价￥' + p0.orig : ''})`;
        }).join('；');
        log(`  ↳ 预告价格概览：${brief}`);
      }
    }
  }
  const previewChanged = stripUpcoming(upcoming) !== stripUpcoming(prevUpcoming);
  if (Object.keys(upcoming).length || (prev && prev.upcoming)) snap.upcoming = upcoming;

  // 无论是否有更新，都把最新状态（含 streak/pending/notified 累积）写回，避免重复报警
  saveState(snap);

  // 倒计时提醒（快照已落盘，标记随快照一起 commit，不会重复推送）
  if (remindEvents.length) {
    const mins = Math.max(1, Math.round(remindEvents[remindEvents.length - 1].minsLeft));
    const label = stageLabel({ time: nextStage.time }) || '下一场';
    const schedule = allStages.map(x => String(x.time || '').slice(11, 16)).filter(Boolean).join(' → ');
    log(`【倒计时】${label} 开抢还有约 ${mins} 分钟（${nextStage.time}）`);
    await pushPlusAll(`倒计时${mins}分`,
      `距 <b>${label}</b> 开抢还有约 <b>${mins} 分钟</b>，请提前打开官方 App 准备<br>今日场次: ${schedule}<br>时间: ${ts()}`);
  }

  const hasNew = confirmed > 0;
  const hasPrice = ev.priceChanged.length > 0;

  if (hasNew || ev.stageChanged) {
    const label = stageLabel(snap.stage);
    const isStageStart = !!ev.stageChanged;
    // 新场次：推"本场全部在售商品"，而不是只推本轮新增——
    // 老商品因 notified 去重不会重复推送，但新场次的清单必须完整（否则用户只看到 11 个/实际 42 个）
    const stageAll = isStageStart
      ? sortStageProducts(Object.values(snap.products), prevNotified)
      : [];
    const listAll = dedupePush(stageAll.length ? stageAll : ev.addedMain);
    const totalN = listAll.length;
    const restockN = listAll.filter(p => p.restock).length;
    // 通知栏只显示很短的一段，标题必须短（长标题会被截断成"有一条…新消息"）
    const head = isStageStart
      ? `新场次 ${totalN}件`
      : `上新 ${totalN}件${restockN ? ` 回归${restockN}` : ''}`;
    log((isStageStart ? '【新场次】' : '【上新】') + `${totalN} 个商品：\n` + listAll.map(p => '  + ' + fmtProduct(p)).join('\n'));
    // PushPlus 通道：完整版——名称可点链接 + 价格/库存/限购
    // 推送清单里每个商品都附「二维码 · 链接」（点开二维码页，不占消息体积）
    const newSkuSet = new Set(listAll.map(x => x.sku));
    // 标题放不下详情，正文补一行说明
    const sub = isStageStart ? `${label || '新时段'} 开始，本场 ${totalN} 个商品${confirmed ? `（新上 ${confirmed}）` : ''}<br>` : '';
    // 尾部：变价段 + 面板链接 + 时间；整场商品全部在分段清单里，不再截断成前 30 条
    let tail = '';
    if (hasPrice) {
      tail += `<br>——<br>💰 <b>变价 ${ev.priceChanged.length} 个</b><br>` +
        priceChangeHtml(ev.priceChanged.slice(0, 10)) +
        (ev.priceChanged.length > 10 ? `<br>...等共 ${ev.priceChanged.length} 个` + panelLink() : '');
    }
    if (totalN > 30) tail += `<br>——<br>共 ${totalN} 个商品` + panelLink('查看面板');
    tail += '<br>——<br>时间: ' + ts();
    await pushProductSegments({
      title: head,
      titleShort: head.replace(/\s+/g, ''),
      prefix: sub,
      items: listAll,
      tail,
      newSkus: newSkuSet,
    });
  }

  // ===== 1 元商品单独提醒 =====
  // 大清单只列前 30 条（PushPlus 单条约 2 万字上限），低价商品容易被挤掉；这里把本轮新上/重新上架的 1 元档商品单独推一条
  // （新场次时清单已含全部商品，且新品排在前面，故不重复推）
  // PushPlus 对同一 token 连续推送有频率限制（code 999 推送频率过快），多条之间留间隔
  await sleep(2000);
  const CHEAP_MAX = Number(process.env.CHEAP_MAX || 2);
  const cheapList = dedupePush(ev.addedMain.filter(p => p.price && parseFloat(p.price) <= CHEAP_MAX));
  if (cheapList.length && !ev.stageChanged) {
    const cheapSkuSet = new Set(cheapList.map(p => p.sku));
    const head = `1元秒杀 ${cheapList.length}件`;
    log(head + '\n' + cheapList.map(p => '  ' + fmtProduct(p)).join('\n'));
    let tail = '';
    if (cheapList.length > 30) tail += `<br>——<br>共 ${cheapList.length} 个商品` + panelLink('查看面板');
    tail += '<br>——<br>时间: ' + ts();
    await pushProductSegments({
      title: head,
      titleShort: head.replace(/\s+/g, ''),
      prefix: '',
      items: cheapList,
      tail,
      newSkus: cheapSkuSet,
    });
  }

  // 变价推送：独立于上新/场次切换判断（不再被 else-if 吞掉）
  if (hasPrice && !hasNew && !ev.stageChanged) {
    await sleep(2000);
    log(`【价格变动】${ev.priceChanged.length} 个`);
    await pushPlusAll(`变价 ${ev.priceChanged.length}件`,
      `当前商品数：${snap.total}（上轮 ${prev.total || '?'}）<br>` +
      priceChangeHtml(ev.priceChanged.slice(0, 10)) +
      (ev.priceChanged.length > 10 ? `<br>...等共 ${ev.priceChanged.length} 个` + panelLink() : '') + '<br>时间: ' + ts());
  }

  // ===== 未来场次预告推送 =====
  for (const pe of previewEvents) {
    await sleep(2000);
    const dateTag = pe.dateTag || pe.label || '下一场';
    if (pe.kind === 'first') {
      const total = pe.items.length;
      const set = new Set(pe.items.map(x => x.sku));
      log(`【预告】${dateTag} 场 ${total} 个商品（开抢前提前下发）`);
      const tail = `<br>——<br>共 ${total} 个商品` + panelLink('查看面板') + '<br>时间: ' + ts();
      await pushProductSegments({
        title: `预告${dateTag} ${total}件`,
        titleShort: `预告${dateTag}`,
        prefix: `${dateTag} 场次预告，共 <b>${total}</b> 个商品（开抢前提前抓取）<br>`,
        items: pe.items,
        tail,
        newSkus: set,
      });
    } else if (pe.kind === 'add') {
      const total = pe.items.length;
      const set = new Set(pe.items.map(x => x.sku));
      log(`【预告新增】${dateTag} 场 +${total} 个`);
      const tail = `<br>——<br>共 ${total} 个新增` + panelLink('查看面板') + '<br>时间: ' + ts();
      await pushProductSegments({
        title: `预告新增 ${total}件`,
        titleShort: `预告新增${total}件`,
        prefix: `${dateTag} 场次预告·新增 <b>${total}</b> 个商品<br>`,
        items: pe.items,
        tail,
        newSkus: set,
      });
    } else {
      const total = pe.items.length;
      log(`【预告变价】${dateTag} 场 ${total} 个`);
      const body = `${dateTag} 场次预告·变价 <b>${total}</b> 个<br>` +
        priceChangeHtml(pe.items.slice(0, 10)) +
        (total > 10 ? `<br>...等共 ${total} 个` + panelLink() : '') +
        '<br>——<br>时间: ' + ts();
      await pushPlusAll(`预告变价 ${total}件`, body);
    }
  }

  if (hasNew || ev.stageChanged || hasPrice || previewEvents.length || previewChanged) {
    process.exit(1); // 1 = 有更新，触发 git commit
  } else {
    const cand = ev.hotzoneCandidates.length ? `（热区 ${ev.hotzoneCandidates.length} 个，仅记录不推送）` : '';
    log(`检查完成，无上新 ${cand}`);
    process.exit(0);
  }
}

// ================= 场B：今日抢购（带登录 cookie 抓 SSR 直出数据） =================
// 原理：活动页对登录用户会把「今日抢购」商品（itemIdentityId + productResult）直接 SSR 进 HTML，
// 无需 h5st 签名接口——带 cookie GET 一次页面 + 字符串解析即可，1-3 秒出全量清单。
const JD_COOKIE = process.env.JD_COOKIE || '';
// 今日抢购全量清单的最小可信数量（2026-10-09 实测完整 17 个；被风控降级时只剩 6 个）
// 低于此值视为风控降级页，跳过本次，防止坏数据进基线
const MIN_TODAY_PRODUCTS = Number(process.env.MIN_TODAY_PRODUCTS || 12);

// 还原页面里多层转义的 JSON 字符串，再按字段正则抽取（不依赖整体 JSON.parse，抗结构变化）
function unescapePageJson(html) {
  let s = html;
  for (let i = 0; i < 5 && /\\+"/.test(s); i++) s = s.replace(/\\+"/g, '"');
  return s;
}

function extractObj(str, startIdx) {
  let depth = 0, inStr = false, esc = false;
  for (let i = startIdx; i < str.length; i++) {
    const c = str[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') inStr = !inStr;
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return str.slice(startIdx, i + 1); }
  }
  return null;
}

function pickField(str, field) {
  // \s* 兼容格式化 JSON（冒号后带空格）与紧凑 JSON
  const m = str.match(new RegExp('"' + field + '"\\s*:\\s*"?([^",}\\s][^",}\\\\]*?)"?\\s*[,}]'));
  return m ? m[1] : '';
}

// 从 SSR HTML 提取今日抢购全部商品
// 页面里两种商品格式：
//   A: "itemIdentityId":"X" + "productResult":{...}          （appointment_buy 楼层）
//   B: "baseSpuId":"X" + 平铺 name/jdPrice/skuStockInfo       （feeds 楼层）
// 实时字段在深层：skuStockInfo.soldRate=真实已抢%、remainNum=剩余件数、skuPriceInfo.price=真实抢购价
function extractTodayProducts(html) {
  const s = unescapePageJson(html);
  const map = new Map();

  function upsert(sku, patch) {
    if (!/^\d{6,15}$/.test(String(sku))) return;
    const cur = map.get(sku) || {
      sku, name: '', price: '', priceSrc: '', process: '', processSrc: '',
      canSell: '', shop: '', stageStatus: '', stageStartTime: '',
      soldOut: '', remainNum: '', soldRate: '',
      firstSeen: new Date().toISOString(),
    };
    for (const [k, v] of Object.entries(patch)) {
      if (v === '' || v == null) continue;
      if (k === 'price') {
        // promo(真实抢购价) > base(原价)
        if (!cur.price || (patch.priceSrc === 'promo' && cur.priceSrc !== 'promo')) { cur.price = v; cur.priceSrc = patch.priceSrc; }
      } else if (k === 'process') {
        // stock(soldRate 实时已抢) > base(productProcess)
        if (!cur.process || (patch.processSrc === 'stock' && cur.processSrc !== 'stock')) { cur.process = v; cur.processSrc = patch.processSrc; }
      } else if (['soldOut', 'remainNum', 'soldRate'].includes(k) || !cur[k]) {
        cur[k] = v;
      }
    }
    map.set(sku, cur);
  }

  function findObjAfter(str, key) {
    const i = str.indexOf('"' + key + '"');
    if (i < 0) return '';
    const brace = str.indexOf('{', i);
    if (brace < 0) return '';
    return extractObj(str, brace) || '';
  }

  // ---- 格式A ----
  const re = /"itemIdentityId"\s*:\s*"(\d+)"/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    let prIdx = s.indexOf('"productResult"', m.index);
    if (prIdx < 0 || prIdx - m.index > 300) continue;
    prIdx = s.indexOf('{', prIdx);
    if (prIdx < 0) continue;
    const raw = extractObj(s, prIdx) || s.slice(prIdx, prIdx + 9000);
    upsert(m[1], {
      name: pickField(raw, 'name') || pickField(raw, 'shortTitle') || pickField(raw, 'shopName'),
      price: pickField(raw, 'pPrice'), priceSrc: 'base',
      process: pickField(raw, 'productProcess'), processSrc: 'base',
      canSell: pickField(raw, 'canSell'),
      shop: pickField(raw, 'shopName'),
      stageStatus: pickField(raw, 'stageStatus'),
      stageStartTime: pickField(raw, 'stageStartTime'),
    });
    const stock = findObjAfter(raw, 'skuStockInfo');
    if (stock) {
      const rate = pickField(stock, 'soldRate');
      upsert(m[1], {
        soldRate: rate, remainNum: pickField(stock, 'remainNum'), soldOut: pickField(stock, 'soldOut'),
        process: rate ? rate + '%' : '', processSrc: 'stock',
      });
    }
    const priceInfo = findObjAfter(raw, 'skuPriceInfo');
    if (priceInfo) upsert(m[1], { price: pickField(priceInfo, 'price'), priceSrc: 'promo' });
  }

  // ---- 格式B ----
  const re2 = /"baseSpuId"\s*:\s*"(\d{6,15})"/g;
  while ((m = re2.exec(s)) !== null) {
    const seg = s.slice(m.index, m.index + 9000);
    const stock = findObjAfter(seg.slice(seg.indexOf('"skuStockInfo"') >= 0 ? seg.indexOf('"skuStockInfo"') : 0), 'skuStockInfo');
    upsert(m[1], {
      name: pickField(seg, 'name'),
      price: pickField(seg, 'jdPrice'), priceSrc: 'base',
      shop: pickField(seg, 'shopName'),
      soldRate: pickField(stock, 'soldRate'),
      remainNum: pickField(stock, 'remainNum'),
      soldOut: pickField(stock, 'soldOut'),
      process: pickField(stock, 'soldRate') ? pickField(stock, 'soldRate') + '%' : '', processSrc: 'stock',
    });
  }

  return [...map.values()];
}

function fmtToday(p) {
  // productProcess 自带 "16%"，去重；开抢时间用 UTC+8 显示北京时间
  const pct = String(p.process || '').replace(/%$/, '');
  const t = p.stageStartTime ? new Date(+p.stageStartTime + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) : '';
  return `${p.name || '(未命名)'} ￥${p.price || '?'} 已抢${pct}% ${p.shop || '-'} SKU:${p.sku}${t ? ' 开抢:' + t : ''} https://item.m.jd.com/product/${p.sku}.html`;
}

async function mainToday() {
  ensureDir(STATE_PATH);
  if (!JD_COOKIE) { log('错误：未设置 JD_COOKIE 环境变量（需要登录态才能拿到今日抢购数据）'); process.exit(2); }

  // 1) 带登录 cookie 抓活动页（不走 jina 中转——cookie 只应发给京东 itself）
  // 海外 CI 的 IP + 登录态容易被风控：首轮验证页/部分楼层降级页概率高，多重试几次
  // 云函数机房 IP 还会被京东间歇性路由到替代活动页「大牌1元抢新」（title 不同、无今日抢购数据）
  // → 加 title 校验 + 自动重试；全部失败时退回最后一次替代页（解析出 0 自然跳过，无害）
  const ENTRY_REFERER = 'https://pro.m.jd.com/mall/active/23tsgwDHV1PDuZFshYDVeJMPDyDJ/index.html';
  let html = null, lastHtml = null;
  const MAX_TRY = Number(process.env.MAX_TRY || 3);
  for (let attempt = 1; attempt <= MAX_TRY; attempt++) {
    global.__UA__ = UA_POOL[(attempt - 1) % UA_POOL.length];
    try {
      html = await fetchHtml(PAGE_URL, { cookie: JD_COOKIE, refererOverride: ENTRY_REFERER, timeoutMs: 20000 });
      if (!html) { log(`第 ${attempt} 次抓取卡死（DNS/连接挂起），已强制打断`); continue; }
      const t = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
      if (VERIFY_PHRASES.some(p => html.includes(p))) { log(`第 ${attempt} 次命中验证页，cookie 可能失效`); html = null; }
      else if (t && !/加倍补|超级补贴/.test(t)) {
        log(`第 ${attempt} 次拿到替代页面「${t.slice(0, 20)}」（机房IP被路由），重试`);
        lastHtml = html; html = null;
      }
    } catch (e) { log(`第 ${attempt}/${MAX_TRY} 次抓取失败：${e.message}`); html = null; }
    if (html) break;
    await sleep(1500 + Math.floor(Math.random() * 1500));
  }
  if (!html && lastHtml) { log('6 次均未命中目标页，用最后一次替代页做最终尝试'); html = lastHtml; }
  if (!html) { log('抓取失败（验证页/网络/cookie 失效），本次跳过'); process.exit(0); }
  // 每次都留存页面样本（云函数场景由 scf-index 回传 GitHub，用于远程诊断）
  // 注意：云函数代码目录 /var/user 只读，必须写 /tmp
  try { fs.writeFileSync('/tmp/last-page.html', html); } catch (e) {}
  try { fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true }); fs.writeFileSync(path.join(__dirname, 'data', 'last-page.html'), html); } catch (e) {}

  // 2) 解析
  let products;
  try { products = extractTodayProducts(html); }
  catch (e) { log('解析失败：' + e.message); process.exit(2); }
  log(`抓取成功：今日抢购 ${products.length} 个商品（页面 ${html.length} 字节）`);
  if (!products.length) {
    const dbg = path.join(__dirname, 'data', 'b-today-debug.html');
    try { fs.writeFileSync(dbg, html); } catch (e) {}
    // 诊断信息直接进日志（云函数场景日志即可见）
    const cnt = (re2s) => (html.match(re2s) || []).length;
    const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '?';
    log(`[诊断] 页面长度=${html.length} title=${title.slice(0, 50)}`);
    log(`[诊断] itemIdentityId=${cnt(/itemIdentityId/g)} baseSpuId=${cnt(/baseSpuId/g)} productResult=${cnt(/productResult/g)} __react_data__=${cnt(/__react_data__/g)} 验证词命中=${VERIFY_PHRASES.some(p => html.includes(p))}`);
    const wm = [...new Set(html.match(/window\.[A-Za-z_$][\w$]*\s*=/g) || [])];
    log(`[诊断] window赋值: ${wm.slice(0, 12).join(' ')}`);
    // 搜可能的数据载体字段
    ['skuId', 'skuName', 'wareId', 'wname', 'providerData', 'spuId'].forEach(k => {
      const c = cnt(new RegExp(k, 'g'));
      if (c) log(`[诊断] 字段 ${k}: ${c} 次`);
    });
    log('解析出 0 个商品，疑似 cookie 失效或页面结构变化，HTML 已存 ' + dbg);
    process.exit(0);
  }

  // 2.5) 降级页防护（海外 IP + 登录态易被京东风控）：
  // 完整页 ~50 万字节 / 全量清单；被风控时只渲染部分楼层（实测 17 个 → 6 个）。
  // 用降级页做基线或对比都会产生错误结果，必须跳过。
  if (products.length < MIN_TODAY_PRODUCTS) {
    log(`警告：仅 ${products.length} 个商品（< 阈值 ${MIN_TODAY_PRODUCTS}），疑似风控降级页，本次跳过（不建基线/不对比/不覆盖快照）`);
    process.exit(0);
  }
  let prev0 = null;
  if (fs.existsSync(STATE_PATH)) {
    try { prev0 = loadState(); } catch (e) {}
  }
  // 骤降保护（修正版）：只防"真降级页"。降级页特征 = 页面字节也明显偏小
  // （风控降级页 ~36万字节，全量页 ~50万）。页面全量但商品骤减 = 真实业务变化
  // （如 20:00 开抢后原价 SPU 从楼层撤下），必须放行，否则监控卡死在旧基线。
  if (prev0 && prev0.total && products.length < prev0.total * 0.7 && html.length < 450000) {
    log(`警告：本次 ${products.length} 个比上次 ${prev0.total} 个骤降且页面仅 ${html.length} 字节，疑似降级页，跳过本次`);
    process.exit(0);
  }

  products.forEach(p => log('  · ' + fmtToday(p)));

  // 3) 首跑建基线
  if (!fs.existsSync(STATE_PATH)) {
    saveState({ time: new Date().toISOString(), total: products.length, products });
    log('基准快照已建立（首次运行，' + products.length + ' 个商品）');
    process.exit(0);
  }

  // 4) 对比
  let prev;
  try { prev = loadState() || { products: [] }; }
  catch (e) { prev = { products: [] }; }
  const prevBySku = new Map((prev.products || []).map(p => [p.sku, p]));
  const ev = { added: [], sellable: [], priceChanged: [], soldOut: [] };
  for (const p of products) {
    const old = prevBySku.get(p.sku);
    if (!old) { ev.added.push(p); continue; }
    p.streak = (old.streak || 1) + 1;
    if (String(old.canSell) !== 'Y' && String(p.canSell) === 'Y') ev.sellable.push(p);
    if (String(old.canSell) === 'Y' && String(p.canSell) !== 'Y') ev.soldOut.push(p);
    if (old.price && p.price && old.price !== p.price) ev.priceChanged.push({ ...p, from: old.price, to: p.price });
  }

  // 5) 写回快照（无论是否有变化，累积 streak 防重复报警）
  saveState({ time: new Date().toISOString(), total: products.length, products });

  // 6) 推送
  const notify = async (title, lines, html2) => {
    log(title + '\n' + lines.map(l => '  ' + l).join('\n'));
    await pushPlusAll('【今日抢购】' + title, html2);
  };

  if (ev.added.length) {
    const lines = ev.added.map(p => `${p.name || '新品'} ￥${p.price} 已抢${String(p.process).replace(/%$/, '')}%`);
    const htmlBody = ev.added.slice(0, 20).map((p, i) =>
      `${i + 1}. <a href="https://item.m.jd.com/product/${p.sku}.html">${p.name || '新品'}</a><br>&nbsp;&nbsp;￥${p.price} ｜ 已抢 ${p.process}% ｜ ${p.shop || ''}`).join('<br>');
    await notify(`新上 ${ev.added.length} 个商品！`, lines, htmlBody + '<br>——<br>时间: ' + ts());
    process.exit(1);
  }
  if (ev.sellable.length) {
    const lines = ev.sellable.map(p => `${p.name} 可以抢了！`);
    const htmlBody = ev.sellable.slice(0, 20).map(p =>
      `<a href="https://item.m.jd.com/product/${p.sku}.html"><b>${p.name}</b></a> 开抢！￥${p.price}｜已抢 ${String(p.process).replace(/%$/, '')}%`).join('<br>');
    await notify(`${ev.sellable.length} 个商品开抢！`, lines, htmlBody + '<br>——<br>时间: ' + ts());
    process.exit(1);
  }
  if (ev.soldOut.length) {
    await notify(`${ev.soldOut.length} 个商品已售罄`, ev.soldOut.map(p => `${p.name} 已抢完`),
      ev.soldOut.slice(0, 10).map(p => `${p.name} 已售罄（已抢 ${String(p.process).replace(/%$/, '')}%）`).join('<br>'));
    process.exit(1);
  }
  if (ev.priceChanged.length) {
    await notify(`${ev.priceChanged.length} 个商品价格变动`, ev.priceChanged.map(c => `${c.name} ￥${c.from}→￥${c.to}`),
      ev.priceChanged.slice(0, 10).map(c => `· <a href="https://item.m.jd.com/product/${c.sku}.html">${c.name}</a>：￥${c.from} → <b>￥${c.to}</b>`).join('<br>'));
    process.exit(1);
  }
  log('检查完成，今日抢购无变化');
  process.exit(0);
}

if (process.env.FORCE_ALERT === 'fetch_fail') {
  // 循环器判定"整轮（全部巡检轮次）都抓取失败"后调用，统一发一次告警
  (async () => {
    await alertAdmin('fetch_fail', '抓取失败', `本轮 ${process.env.LOOP_TIMES || 5} 次巡检全部抓取失败（验证页/网络），请检查活动页或网络。`);
    process.exit(0);
  })();
} else if (process.env.QMSG_TEST === '1') {
  // GitHub Actions → Run workflow 勾选 test_push：用快照里的下一场预告清单做一次真实的「分段推送」测试
  (async () => {
    try {
      let items = [], title = '【上新监控】QQ+App通道测试', titleShort = 'QQ+App通道测试', prefix = '';
      try {
        const snap = loadState() || {};
        const up = snap.upcoming || {};
        const sids = Object.keys(up).sort((a, b) => String(up[a].time || '').localeCompare(String(up[b].time || '')));
        for (const sid of sids) {
          const rec = up[sid] || {};
          const list = Object.values(rec.products || {}).filter(p => p && p.name && p.price)
            .sort((a, b) => (parseFloat(a.price) || 99999) - (parseFloat(b.price) || 99999));
          if (list.length) {
            items = list;
            const dt = String(rec.time || '').slice(5, 16);
            title = `测试${dt} ${items.length}件`;
            titleShort = `测试${dt}`;
            prefix = `【测试推送】${dt} 场次预告，共 <b>${items.length}</b> 个商品（分段推送测试）<br>`;
            break;
          }
        }
      } catch (e) { log('读取快照预告失败：' + e.message); }
      if (items.length) {
        const ok = await pushProductSegments({
          title, titleShort, prefix, items,
          tail: '<br>——<br>（测试分段推送结束）<br>时间: ' + ts(),
          newSkus: new Set(items.map(x => x.sku)),
        });
        log(ok ? '分段测试消息已提交 ✅' : '分段测试消息未提交 ❌（请看上方 PushPlus 结果）');
      } else {
        const okW = await pushPlusAll('【上新监控】QQ+App通道测试',
          'QQ 机器人 + App 双通道测试<br>可带 <a href="https://example.com/product/100241543515.html">商品链接</a>、价格、库存等完整信息<br>时间: ' + ts());
        log(okW ? 'QQ/App 测试消息已提交 ✅' : 'QQ/App 测试消息未提交 ❌（请看上方 PushPlus 结果）');
      }
      process.exit(0);
    } catch (e) { log('测试推送异常：' + e.message); process.exit(2); }
  })();
} else if (process.env.MODE === 'today') {
  // 场B：今日抢购监控（带登录 cookie 抓 SSR）
  mainToday().catch(e => { log('致命错误：' + e.message); process.exit(2); });
} else if (require.main === module) {
  main().catch(e => { log('致命错误：' + e.message); process.exit(2); });
}

// 供 qmsg_selftest.js 复用（验证推送是否真的送达 QQ，而不只是接口返回 success）
module.exports = { extractStageData, extractFlashProducts, encryptSnapshot, decryptSnapshot, loadState, saveState, sortStageProducts, isShellPage, extractPreviewFromHtml, stripUpcoming, withStageParams, sanitizeForQmsg, cleanName, qmsgPush, qmsgPushList, pushPlusSend, pushPlusQQSend, pushPlusAppSend, pushPlusAll, pushProductSegments, productsHtml, priceChangeHtml, qmsgSend, qmsgStatus, qmsgSendChecked, fallbackForQmsg, QMSG_STATUS_TEXT };
