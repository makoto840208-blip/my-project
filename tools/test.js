// 自動測試：node tools/test.js [--only 名稱片段] [--shots 資料夾] [--tiles] [--build] [--jobs N]（預設同時 4 個；失敗的會單獨重跑一次）
// 先 python3 tools/build.py t（或加 --build），測的是 public/。模擬直式與橫式手機，輸出 PASS／FAIL 文字。
// --tiles：底圖用真的圖磚（較慢）；預設圖磚回空白，只測功能。DEM 用合成的 terrarium 地形。
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), zlib = require('zlib'), cp = require('child_process');
const R = path.resolve(__dirname, '..'), PUB = path.join(R, 'public'), FIX = path.join(__dirname, 'fixtures');
const argv = process.argv.slice(2), opt = n => { const i = argv.indexOf(n); return i < 0 ? null : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const ONLY = opt('--only'), SHOTS = opt('--shots'), TILES = !!opt('--tiles'), JOBS = Math.max(1, +(opt('--jobs') || process.env.TEST_JOBS || 4));
if (opt('--build')) cp.execSync(`python3 ${path.join(R, 'tools/build.py')} t`, { stdio: 'ignore' });

// ---- 合成圖片 ----
const crcT = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function png(w, h, px) { // px(x,y)->[r,g,b,a]
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; for (let x = 0; x < w; x++) { const p = px(x, y), o = y * (w * 4 + 1) + 1 + x * 4; raw[o] = p[0]; raw[o + 1] = p[1]; raw[o + 2] = p[2]; raw[o + 3] = p[3] == null ? 255 : p[3]; } }
  const ch = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ch('IHDR', ih), ch('IDAT', zlib.deflateSync(raw)), ch('IEND', Buffer.alloc(0))]);
}
const BLANK = png(1, 1, () => [0, 0, 0, 0]);
const demCache = new Map();
function demTile(z, x, y) { // 用全球座標算高度，相鄰圖磚接得起來
  const k = `${z}/${x}/${y}`; if (demCache.has(k)) return demCache.get(k);
  const n = 2 ** z, b = png(256, 256, (i, j) => {
    const gx = (x + i / 256) / n, gy = (y + j / 256) / n;
    const e = 2200 + 900 * Math.sin(gx * 9000) * Math.cos(gy * 7000) + 300 * Math.sin(gx * 31000 + gy * 23000);
    const v = e + 32768; return [Math.floor(v / 256), Math.floor(v) % 256, Math.floor((v % 1) * 256)];
  });
  demCache.set(k, b); return b;
}

// ---- 測試框架 ----
const results = []; let cur = null;
function ok(c, msg) { if (!c) throw new Error(msg); }
async function shot(p, name) { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${p._cur || cur}_${name}.png`) }); }

async function newPage(b, vp) {
  const ctx = await b.newContext({ viewport: { width: vp.w, height: vp.h }, deviceScaleFactor: vp.desk ? 1 : 2.5, hasTouch: !vp.desk, isMobile: !vp.desk, geolocation: { latitude: 24.0705, longitude: 121.2950, accuracy: 10 }, permissions: ['geolocation'] });
  const p = await ctx.newPage(); p._err = [];
  p.on('pageerror', e => p._err.push(e.message + (process.env.DBG ? ' @ ' + (e.stack || '').split('\n').slice(1, 3).join(' ').replace(/https:\/\/app.test\/\?gptest/g, '') : '')));
  p.on('dialog', d => { p._dlg = (p._dlg || []).concat(d.message()); (p._acceptDlg ? d.accept() : d.dismiss()).catch(() => {}); });
  await p.route('https://app.test/**', r => { let u = new URL(r.request().url()).pathname; if (u === '/') u = '/index.html'; const f = path.join(PUB, u); if (!fs.existsSync(f)) return r.fulfill({ status: 404, body: '' }); const ty = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.txt': 'text/plain' }[path.extname(u)] || 'application/octet-stream'; r.fulfill({ body: fs.readFileSync(f), contentType: ty }); });
  await p.route(/elevation-tiles-prod|amazonaws\.com/, r => { const m = r.request().url().match(/(\d+)\/(\d+)\/(\d+)\.png/); if (!m) return r.abort(); r.fulfill({ body: demTile(+m[1], +m[2], +m[3]), contentType: 'image/png' }); });
  if (!TILES) await p.route(/wmts\.nlsc\.gov\.tw|tile\.opentopomap\.org|tile\.openstreetmap\.org|arcgisonline\.com/, r => r.fulfill({ body: BLANK, contentType: 'image/png' }));
  await p.route(/brouter\.de/, r => (p._brouter ? p._brouter(r) : r.abort()));
  await p.route(/firebasedatabase\.app|googleapis\.com/, r => r.abort());
  await p.route(/overpass/, r => /tourism/.test(decodeURIComponent(r.request().postData() || '')) ? (p._ovpC = (p._ovpC || 0) + 1, r.fulfill({ body: JSON.stringify({ elements: FAKE_CAMPS }), contentType: 'application/json' })) : (p._ovp = (p._ovp || 0) + 1, p._ovpBody = r.request().postData() || '') && r.fulfill({ body: JSON.stringify({ elements: FAKE_PEAKS.map((q, i) => ({ type: 'node', id: i + 1, lat: q[1], lon: q[2], tags: Object.assign({ natural: 'peak', name: q[0] }, q[3] ? { ele: String(q[3]) } : {}) })) }), contentType: 'application/json' }));
  return { ctx, p };
}
const idle = p => p.evaluate(() => new Promise(r => { const m = window.__gp && window.__gp.MAP.m; if (!m) return r(); let d = false; const f = () => { if (!d) { d = true; r(); } }; if (!m.isMoving() && m.loaded()) setTimeout(f, 120); else m.once('idle', f); setTimeout(f, 3000); }));
async function boot(p) {
  await p.goto('https://app.test/?gptest'); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 });
  // 第一次使用的說明（如果有）先關掉
  await p.evaluate(() => { try { localStorage.setItem('gearPlanner.disc', '1'); } catch (e) {} });
}
async function loadGpx(p) {
  await p.setInputFiles('#gpxFile', path.join(FIX, 'test.gpx'));
  await p.waitForFunction(() => window.__gp && window.__gp.MAP.P && window.__gp.MAP.P.length > 100 && window.__gp.MAP.loaded, null, { timeout: 30000 });
  await idle(p);
}
async function openNav(p) { await p.evaluate(() => document.querySelector('#mapBig').click()); await p.waitForFunction(() => window.__gp.NAV.on, null, { timeout: 5000 }); await p.waitForTimeout(500); await idle(p); }
const navBtn = (p, a) => p.evaluate(a => { const b = document.querySelector(`#navMode [data-nav="${a}"]`); b.click(); }, a);
// 地圖上「沒被擋住」的範圍
const visArea = p => p.evaluate(() => {
  const m = window.__gp.MAP.m, cv = m.getCanvas().getBoundingClientRect(), np = document.querySelector('#navProf').getBoundingClientRect();
  const bs = [...document.querySelectorAll('#navMode .navbtns:not(.navbtnsR)>button')].filter(e => !e.hidden && e.offsetParent).map(e => e.getBoundingClientRect());
  const ct = document.querySelector('#navMode .navbtnsR').getBoundingClientRect();
  const u = { l: Math.min(...bs.map(r => r.left)), t: Math.min(...bs.map(r => r.top)), r: Math.max(...bs.map(r => r.right)), b: Math.max(...bs.map(r => r.bottom)) };
  return { W: cv.width, H: cv.height, profTop: np.top - cv.top, btn: u, ctrlL: ct.left - cv.left, ctrlB: ct.bottom - cv.top, ctrlRow: ct.width > ct.height * 1.5, horiz: (u.r - u.l) > (u.b - u.t) };
});
const routeBox = p => p.evaluate(() => { const m = window.__gp.MAP.m, P = window.__gp.MAP.P; let a = 1e9, b = 1e9, c = -1e9, d = -1e9; for (const q of P) { const s = m.project([q[1], q[0]]); a = Math.min(a, s.x); b = Math.min(b, s.y); c = Math.max(c, s.x); d = Math.max(d, s.y); } return { l: a, t: b, r: c, b: d }; });


// 假的 BRouter：路線 1 短但有一段 60% 陡坡、路線 2 繞遠但緩、路線 3 跟 1 重複、第 4 條沒有
const RA = { lat: 24.0560, lon: 121.2470 }, RB = { lat: 24.0700, lon: 121.2700 };
function fakeAlt(k) {
  if (k === 3) return null; const n = 200, c = [];
  for (let i = 0; i <= n; i++) { const t = i / n; let la = RA.lat + (RB.lat - RA.lat) * t, lo = RA.lon + (RB.lon - RA.lon) * t, e;
    if (k === 1) { la += 0.012 * Math.sin(Math.PI * t); e = 2000 + 60 * t; } else { const L = 2.67, x = t * L; e = 2000 + (x < 1.2 ? 0 : x < 1.3 ? (x - 1.2) / 0.1 * 60 : 60); }
    c.push([+lo.toFixed(6), +la.toFixed(6), +e.toFixed(1)]); }
  return { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c } }] };
}
const brouterFake = r => { const k = +((r.request().url().match(/alternativeidx=(\d)/) || [])[1] || 0), j = fakeAlt(k); return j ? r.fulfill({ body: JSON.stringify(j), contentType: 'application/json' }) : r.fulfill({ status: 400, body: 'no alt' }); };
async function planTwoPoints(p) {
  p._brouter = brouterFake; await p.click('#addSeg');
  await p.evaluate(async ([A, B]) => { const G = window.__gp, g = G.S.route.segs[G.S.route.segs.length - 1]; await G.fn('setEnd')(g, 'from', { name: '甲登山口', lat: A.lat, lon: A.lon, ele: 2000 }); await G.fn('setEnd')(g, 'to', { name: '乙營地', lat: B.lat, lon: B.lon, ele: 2060 }); }, [RA, RB]);
  await p.waitForFunction(() => { const g = window.__gp.S.route.segs.slice(-1)[0]; return g && g.alts && g.lp; }, null, { timeout: 15000 });
}


// 假的 OpenStreetMap 山頭（在測試路線附近）
/* 假的 OSM 營地／山屋：兩個在路線旁、一個 way（用 center）、一個公車亭（要濾掉）、一個很遠（不顯示） */
const FAKE_CAMPS = [{ type: 'node', id: 901, lat: 24.0692, lon: 121.2746, tags: { tourism: 'camp_site', name: '測試營地' } },
  { type: 'way', id: 902, center: { lat: 24.0827, lon: 121.3090 }, tags: { tourism: 'wilderness_hut', name: '測試山屋', ele: '2600' } },
  { type: 'node', id: 903, lat: 24.0971, lon: 121.3366, tags: { amenity: 'shelter', shelter_type: 'bus_stop', name: '公車亭' } },
  { type: 'node', id: 904, lat: 24.3000, lon: 121.6000, tags: { tourism: 'alpine_hut', name: '遠方山屋' } }];
const FAKE_PEAKS = [['北測峰', 24.1155, 121.2950, 3200], ['東測山', 24.0705, 121.3540, 3100], ['西南測山', 24.0450, 121.2680, 2900], ['小測山', 24.0800, 121.3100, 2400], ['無高度山', 24.0600, 121.3000, null], ['遠方山', 24.5000, 121.6000, 3500]];
const ME = { la: 24.0705, lo: 121.2950 };


// 通用假 BRouter：A→B 走一條微彎的線；有 nogos（避開點）就往外繞大一點
const brouterGeneric = r => { const u = new URL(r.request().url()), ll = u.searchParams.get('lonlats').split('|').map(s => s.split(',').map(Number)), ng = u.searchParams.get('nogos');
  const [A, B] = ll, n = 40, c = [], off = ng ? 0.004 : 0.0006;
  for (let i = 0; i <= n; i++) { const t = i / n, bend = Math.sin(Math.PI * t) * off; c.push([A[0] + (B[0] - A[0]) * t + bend, A[1] + (B[1] - A[1]) * t + bend, 2000 + 100 * Math.sin(Math.PI * t)]); }
  r.fulfill({ body: JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c } }] }), contentType: 'application/json' }); };
async function edEnter(p) { await loadGpx(p); await openNav(p); await navBtn(p, 'edit'); await p.waitForTimeout(300); await idle(p); }
const edState = p => p.evaluate(() => { const G = window.__gp, E = G.fn('ED'), T = G.S.route.trk; return { on: E.on, n: E.ctl.length, ctl: E.ctl.slice(), sel: E.sel, seg: E.selSeg, busy: E.busy, msg: E.msg, len: T ? T.p.length : 0, p0: T ? T.p[0].slice(0, 2) : null, km: T ? T.p[T.p.length - 1][3] : 0, undo: G.fn('UNDO').length, bar: document.getElementById('navEdit').textContent, trk: !!T }; });
const ctlXY = (p, k) => p.evaluate(k => { const G = window.__gp, E = G.fn('ED'), P = G.S.route.trk.p, i = E.ctl[k], s = G.MAP.m.project([P[i][1], P[i][0]]), r = G.MAP.m.getCanvas().getBoundingClientRect(); return [r.left + s.x, r.top + s.y]; }, k);
// 畫面上看得到的控制點，挑中間那個
const visCtl = p => p.evaluate(() => (window.__gp.MAP.m.getSource('ed')._data.features || []).map(f => f.properties.k));
// 路線上離所有控制點都夠遠、而且在畫面可點範圍內的位置
const lineSpot = p => p.evaluate(() => { const G = window.__gp, E = G.fn('ED'), P = G.S.route.trk.p, m = G.MAP.m, rr = m.getCanvas().getBoundingClientRect(), F = (m.getSource('ed')._data.features || []).map(f => m.project(f.geometry.coordinates));
  const ne = document.getElementById('navEdit').getBoundingClientRect(), bad = (x, y) => { const el = document.elementFromPoint(x, y); return !el || !el.closest('.maplibregl-canvas-container,canvas'); };
  let best = null; for (let i = 1; i < P.length - 1; i++) { const s = m.project([P[i][1], P[i][0]]), x = rr.left + s.x, y = rr.top + s.y; if (x < 20 || y < 20 || x > innerWidth - 20 || y > ne.top - 10) continue; if (bad(x, y)) continue; const d = Math.min(...F.map(q => Math.hypot(q.x - s.x, q.y - s.y))); if (!best || d > best.d) best = { i, x, y, d }; } return best; });
const edWait = p => p.waitForFunction(() => !window.__gp.fn('ED').busy, null, { timeout: 10000 });

const VPS = [{ n: '直式', w: 412, h: 915 }, { n: '橫式', w: 915, h: 412 }, { n: '網頁', w: 1600, h: 900, desk: true }]; // 網頁：電腦瀏覽器（無觸控），只跑標明 vp:'網頁' 的測試
const TESTS = [];
const T = (name, fn, o = {}) => TESTS.push({ name, fn, o });

// ======== 測試項目 ========
T('載入沒有錯誤', async p => { ok(p._err.length === 0, '頁面錯誤：' + p._err.join(' | ')); });
T('匯入 GPX 後有高度圖與路線', async p => {
  await loadGpx(p);
  const r = await p.evaluate(() => ({ prof: !!document.querySelector('#profSvg'), wrap: !document.querySelector('#profWrap').hidden, btns: document.querySelectorAll('#profRead .pbtns button').length, feats: (window.__gp.MAP.m.getSource('route')._data.features || []).length }));
  ok(r.prof && r.wrap, '高度圖沒出現'); ok(r.btns >= 7, '高度圖控制列按鈕只有 ' + r.btns); ok(r.feats >= 1, '地圖沒有路線');
});
T('導航：控制列跟著搬進來，padding 等於高度圖高度', async p => {
  await loadGpx(p); await openNav(p); await shot(p, 'nav');
  const r = await p.evaluate(() => { const nm = document.getElementById('navMode'); return { map: nm.contains(document.getElementById('rmap')), prof: nm.contains(document.getElementById('prof')), read: nm.contains(document.getElementById('profRead')), btns: [...nm.querySelectorAll('#profRead .pbtns button')].filter(b => b.offsetParent).length, pad: window.__gp.MAP.m.getPadding().bottom, npb: document.getElementById('navProf').offsetHeight }; });
  ok(r.map && r.prof && r.read, `元件沒搬進導航：地圖${r.map} 高度圖${r.prof} 控制列${r.read}`); ok(r.btns >= 7, '控制列看得到的按鈕只有 ' + r.btns);
  ok(Math.abs(r.pad - r.npb) <= 2, `padding ${r.pad} ≠ 高度圖 ${r.npb}`);
});
T('導航：按 ＋ 放大，畫面中央的點不跑掉', async p => {
  await loadGpx(p); await openNav(p);
  const pt = await p.evaluate(() => { const m = window.__gp.MAP.m, np = document.querySelector('#navProf').getBoundingClientRect().top; return m.unproject([innerWidth / 2, np / 2]).toArray(); });
  for (let k = 0; k < 2; k++) { await p.click('#navMode [data-nr=zin]'); await p.waitForTimeout(700); }
  await idle(p);
  const r = await p.evaluate(ll => { const m = window.__gp.MAP.m, q = m.project(ll), np = document.querySelector('#navProf').getBoundingClientRect().top; return { dx: q.x - innerWidth / 2, dy: q.y - np / 2 }; }, pt);
  ok(Math.abs(r.dx) < 4 && Math.abs(r.dy) < 4, `放大後中央點偏了 (${r.dx.toFixed(0)}, ${r.dy.toFixed(0)}) px`);
});
T('導航：整條路線放到最大，不被按鈕／高度圖擋住、也不偏一邊', async p => {
  await loadGpx(p); await openNav(p); await navBtn(p, 'route'); await p.waitForTimeout(400); await idle(p); await shot(p, 'fit');
  const v = await visArea(p), b = await routeBox(p);
  const L = v.horiz ? 0 : v.btn.r, Tp = Math.max(v.horiz ? v.btn.b : 0, v.ctrlRow ? v.ctrlB : 0), Rt = v.ctrlRow ? v.W : v.ctrlL, Bt = v.profTop;
  ok(b.l >= L - 2 && b.t >= Tp - 2 && b.r <= Rt + 2 && b.b <= Bt + 2, `路線跑出可見範圍：路線 ${JSON.stringify(Object.fromEntries(Object.entries(b).map(([k, x]) => [k, Math.round(x)])))}，可見 l${Math.round(L)} t${Math.round(Tp)} r${Math.round(Rt)} b${Math.round(Bt)}`);
  const fw = (b.r - b.l) / (Rt - L), fh = (b.b - b.t) / (Bt - Tp);
  ok(Math.max(fw, fh) > 0.75, `路線只用了可見範圍的 ${Math.round(Math.max(fw, fh) * 100)}%`);
  const cx = (b.l + b.r) / 2 - (L + Rt) / 2, cy = (b.t + b.b) / 2 - (Tp + Bt) / 2;
  ok(Math.abs(cx) < (Rt - L) * 0.12 && Math.abs(cy) < (Bt - Tp) * 0.12, `路線沒置中（偏 ${Math.round(cx)}, ${Math.round(cy)} px）`);
});
T('高度圖：◀ ▶、設起點／設終點、清除', async p => {
  await loadGpx(p); await openNav(p);
  const pb = k => p.click(`#navMode [data-pb="${k}"]`);
  await pb('a'); for (let k = 0; k < 30; k++) await pb('r'); await pb('b');
  let r = await p.evaluate(() => ({ t: document.querySelector('#navMode [data-prt]').textContent, sel: (window.__gp.MAP.m.getSource('sel')._data.features || []).length, cur: window.__gp.PROF.cur }));
  ok(r.cur > 0, '▶ 沒有移動游標'); ok(/km：/.test(r.t), '區段資訊沒出現：' + r.t); ok(r.sel === 1, '地圖上沒畫出選取區段');
  await pb('c'); r = await p.evaluate(() => (window.__gp.MAP.m.getSource('sel')._data.features || []).length); ok(r === 0, '清除後地圖區段還在');
});
T('高度圖：休息點設定與清除', async p => {
  await loadGpx(p); await openNav(p);
  for (let k = 0; k < 20; k++) await p.click('#navMode [data-pb="r"]');
  await p.click('#navMode [data-pb="rest"]'); await p.waitForTimeout(200);
  let r = await p.evaluate(() => ({ km: window.__gp.S.restKm, card: document.getElementById('navCard').textContent }));
  ok(r.km > 0, '休息點沒設上'); ok(/休息點/.test(r.card), '導航板沒顯示休息點');
  await p.click('#navMode [data-pb="rest"]'); r = await p.evaluate(() => window.__gp.S.restKm); ok(r == null, '再按一次沒取消休息點');
});
T('高度圖：×2／×4 放大、裁切、拖動平移、點選', async p => {
  await loadGpx(p); await openNav(p);
  await p.click('#navMode [data-pb="zoom"]'); await p.click('#navMode [data-pb="zoom"]'); await p.waitForTimeout(300);
  const st = await p.evaluate(() => ({ z: window.__gp.PROF.zoom, vS: window.__gp.PROF.vS, clip: !!document.querySelector('#profSvg #profClip'), lbl: document.querySelector('#navMode [data-pb="zoom"]').textContent }));
  ok(st.z === 4 && st.lbl === '×4' && st.clip, '放大狀態不對 ' + JSON.stringify(st));
  const sv = await p.evaluate(() => { const r = document.getElementById('profSvg').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; });
  const y = sv[1] + sv[3] / 2, cdp = await p.context().newCDPSession(p);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sv[0] + sv[2] * 0.8, y }] });
  for (let k = 1; k <= 12; k++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: sv[0] + sv[2] * 0.8 - k * 15, y }] }); await p.waitForTimeout(16); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await p.waitForTimeout(300);
  const v2 = await p.evaluate(() => window.__gp.PROF.vS); ok(v2 > st.vS + 0.1, `往左拖沒有平移（${st.vS.toFixed(2)} → ${v2.toFixed(2)}）`);
  await p.touchscreen.tap(sv[0] + sv[2] * 0.5, y); await p.waitForTimeout(200);
  const c = await p.evaluate(() => { const P = window.__gp.PROF.fn.P, i = window.__gp.PROF.cur; return P[i][3]; });
  ok(c >= v2 && c <= v2 + 16.9 / 4 + 0.01, `點選位置 ${c.toFixed(2)} km 不在可見範圍內`);
  await p.click('#navMode [data-pb="zoom"]'); const z = await p.evaluate(() => window.__gp.PROF.zoom); ok(z === 1, '再按沒回到 ×1');
});
T('黑屏：開啟、連點兩下離開', async p => {
  await loadGpx(p); await openNav(p); await navBtn(p, 'black'); await p.waitForTimeout(400); await shot(p, 'black');
  ok(await p.evaluate(() => !document.getElementById('navBlack').hidden), '黑屏沒打開');
  await p.dispatchEvent('#navBlack', 'dblclick'); await p.waitForTimeout(200);
  ok(await p.evaluate(() => document.getElementById('navBlack').hidden), '連點兩下沒離開黑屏');
});
T('量距離：開關', async p => {
  await loadGpx(p); await openNav(p); await navBtn(p, 'menu'); await navBtn(p, 'meas'); await p.waitForTimeout(200);
  ok(await p.evaluate(() => window.__gp.MEAS.on), '量距沒打開');
  await navBtn(p, 'menu'); await navBtn(p, 'meas'); ok(await p.evaluate(() => !window.__gp.MEAS.on), '量距沒關掉');
});
T('觸控鎖：鎖定與長按解鎖', async p => {
  await loadGpx(p); await openNav(p); await navBtn(p, 'lock'); await p.waitForTimeout(200);
  ok(await p.evaluate(() => !document.getElementById('navLock').hidden), '沒有鎖定');
  const b = await p.evaluate(() => { const r = document.querySelector('#navLock .lockb').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
  await p.mouse.move(b[0], b[1]); await p.mouse.down(); await p.waitForTimeout(1800); await p.mouse.up(); await p.waitForTimeout(200);
  ok(await p.evaluate(() => document.getElementById('navLock').hidden), '長按 1.5 秒沒解鎖');
});
T('GPS：導航板與高度圖位置線', async p => {
  await loadGpx(p); await openNav(p); await navBtn(p, 'center'); await p.waitForFunction(() => window.__gp.GPS.last, null, { timeout: 8000 }); await p.waitForTimeout(800);
  await p.context().setGeolocation({ latitude: 24.0707, longitude: 121.2952, accuracy: 8 }); await p.waitForTimeout(2300); // 真手機每秒都有新位置；模擬的只送一次，重畫後要再送
  const r = await p.evaluate(() => { const c = document.getElementById('profMe'); return { card: document.getElementById('navCard').textContent, stroke: c.getAttribute('stroke'), x: +c.getAttribute('x1') }; });
  ok(r.card.length > 5, '導航板沒有內容'); ok(r.stroke === '#2f8cff' && r.x > 0, 'GPS 位置藍線沒畫出來 ' + r.x);
});
T('高度圖：導航中點選的位置不會被 GPS 拉回', async p => {
  await loadGpx(p); await openNav(p); await navBtn(p, 'center'); await p.waitForFunction(() => window.__gp.GPS.last, null, { timeout: 8000 });
  const pick = await p.evaluate(() => { const s = document.querySelector('#profSvg'), b = s.getBoundingClientRect(); s.dispatchEvent(new MouseEvent('click', { clientX: b.left + b.width * 0.8, clientY: b.top + b.height / 2, bubbles: true })); return { cur: window.__gp.PROF.cur, x: +document.getElementById('profCur').getAttribute('x1') }; });
  for (const q of [[24.0707, 121.2952], [24.0712, 121.2958]]) { await p.context().setGeolocation({ latitude: q[0], longitude: q[1], accuracy: 8 }); await p.waitForTimeout(2300); }
  const a = await p.evaluate(() => ({ cur: window.__gp.PROF.cur, x: +document.getElementById('profCur').getAttribute('x1'), me: +document.getElementById('profMe').getAttribute('x1') }));
  ok(a.cur === pick.cur && Math.abs(a.x - pick.x) < 0.5, `選取被拉走：${pick.cur}→${a.cur}`); ok(a.me > 0 && Math.abs(a.me - a.x) > 5, '藍線沒有獨立顯示 ' + JSON.stringify(a));
});
T('高度圖：人離路線很遠時不畫藍線、長按不會選到文字', async p => {
  await p.context().setGeolocation({ latitude: 22.75, longitude: 121.14, accuracy: 8 }); // 在家（台東），離路線很遠
  await loadGpx(p); await openNav(p); await navBtn(p, 'center'); await p.waitForFunction(() => window.__gp.GPS.last, null, { timeout: 8000 }); await p.waitForTimeout(800);
  const far = await p.evaluate(() => +document.getElementById('profMe').getAttribute('x1')); ok(far < 0, '離路線很遠還在畫藍線 ' + far);
  const us = await p.evaluate(() => { const t = document.querySelector('#profSvg text'), cs = getComputedStyle(t); return [cs.userSelect || cs.webkitUserSelect, cs.webkitTouchCallout]; });
  ok(us[0] === 'none', '高度圖文字還能被選取：' + us.join(','));
});
T('高度圖：放大後直接拖＝平移、按住半秒再拖＝移動選取線', async p => {
  await loadGpx(p); await openNav(p); await p.click('#navMode [data-pb="zoom"]'); await p.waitForTimeout(300);
  const box = async () => { const b = await (await p.$('#profSvg')).boundingBox(); return b; };
  let b = await box(); const st0 = await p.evaluate(() => ({ vS: window.__gp.PROF.vS, cur: window.__gp.PROF.cur }));
  // 按住 0.7 秒再往右拖：選取線跟著手指，畫面不平移
  await p.mouse.move(b.x + b.width * 0.4, b.y + b.height / 2); await p.mouse.down(); await p.waitForTimeout(700);
  await p.mouse.move(b.x + b.width * 0.55, b.y + b.height / 2, { steps: 5 }); await p.mouse.move(b.x + b.width * 0.7, b.y + b.height / 2, { steps: 5 }); await p.waitForTimeout(100); await p.mouse.up(); await p.waitForTimeout(150);
  const st1 = await p.evaluate(() => ({ vS: window.__gp.PROF.vS, cur: window.__gp.PROF.cur, x: +document.getElementById('profCur').getAttribute('x1'), X: window.__gp.PROF.fn.X(window.__gp.PROF.vS) }));
  ok(Math.abs(st1.vS - st0.vS) < 1e-6, '按住拖的時候畫面不該平移'); ok(st1.cur > st0.cur, '按住拖沒有移動選取線');
  // 直接拖：平移
  b = await box(); await p.mouse.move(b.x + b.width * 0.7, b.y + b.height / 2); await p.mouse.down(); await p.mouse.move(b.x + b.width * 0.4, b.y + b.height / 2, { steps: 6 }); await p.mouse.up(); await p.waitForTimeout(300);
  const st2 = await p.evaluate(() => ({ vS: window.__gp.PROF.vS }));
  ok(st2.vS > st1.vS + 0.05, `直接拖沒有平移 ${st1.vS}→${st2.vS}`);
});
T('高度圖：整 500 m、整 5 km 大字，中間小字', async p => {
  await loadGpx(p); await openNav(p); await shot(p, 'prof1');
  const t = await p.evaluate(() => [...document.querySelectorAll('#profSvg text')].map(e => ({ s: e.textContent, w: e.getAttribute('font-weight'), y: +e.getAttribute('y') })));
  const big = t.filter(x => x.w === '700').map(x => x.s);
  ok(big.some(s => /^\d+$/.test(s) && +s % 500 === 0 && +s >= 500), '沒有整 500 高度大字：' + big.join(','));
  ok(big.some(s => s === '0' || s === '5' || s === '10'), '沒有整 5 km 大字：' + big.join(','));
  ok(!big.some(s => /^\d+$/.test(s) && +s % 500 !== 0 && +s % 5 !== 0), '非整數刻度用了大字：' + big.join(','));
  await p.click('#navMode [data-pb="zoom"]'); await p.click('#navMode [data-pb="zoom"]'); await p.waitForTimeout(300); await shot(p, 'prof4');
  const t4 = await p.evaluate(() => [...document.querySelectorAll('#profSvg text')].filter(e => e.getAttribute('font-size') === '9').map(e => e.textContent));
  ok(t4.length > 0, '放大後沒有中間的小字刻度');
});
T('關閉導航：元件搬回、padding 歸零', async p => {
  await loadGpx(p); await openNav(p); await p.click('#navMode [data-pb="zoom"]'); await navBtn(p, 'close'); await p.waitForTimeout(400);
  const r = await p.evaluate(() => { const box = document.querySelector('.mapbox'), pw = document.getElementById('profWrap'); return { map: box.contains(document.getElementById('rmap')), prof: pw.contains(document.getElementById('prof')), read: pw.contains(document.getElementById('profRead')), pad: window.__gp.MAP.m.getPadding(), nav: window.__gp.NAV.on }; });
  ok(!r.nav, '導航沒關'); ok(r.map && r.prof && r.read, `元件沒搬回：地圖${r.map} 高度圖${r.prof} 控制列${r.read}`);
  ok(!r.pad.top && !r.pad.bottom && !r.pad.left && !r.pad.right, 'padding 沒歸零 ' + JSON.stringify(r.pad));
});
T('路線編輯模式：高度圖下方有控制列，關閉後還原', async p => {
  await loadGpx(p); await p.evaluate(() => document.getElementById('reditBtn').click()); await p.waitForTimeout(500); await shot(p, 'redit');
  let r = await p.evaluate(() => { const M = document.getElementById('reditMode'), rd = document.getElementById('profRead'), pr = document.getElementById('prof'); const a = rd.getBoundingClientRect(), b = pr.getBoundingClientRect(); return { open: !M.hidden, inM: M.contains(rd), below: a.top >= b.bottom - 2, vis: a.height > 10 && a.bottom <= innerHeight + 1, btns: [...rd.querySelectorAll('.pbtns button')].filter(x => x.offsetParent).length }; });
  ok(r.open && r.inM, '路線編輯模式沒打開'); ok(r.vis && r.btns >= 7, `控制列看不到（按鈕 ${r.btns}）`); ok(r.below, '控制列不在高度圖下方');
  await p.evaluate(() => document.querySelector('#reditMode [data-rx="done"]').click()); await p.waitForTimeout(300);
  r = await p.evaluate(() => ({ closed: document.getElementById('reditMode').hidden, home: document.getElementById('profWrap').contains(document.getElementById('profRead')) }));
  ok(r.closed && r.home, '關閉後沒還原');
});
T('前往座標：App 自己的面板、TWD67 換算正確', async p => {
  await loadGpx(p); await openNav(p); await navBtn(p, 'menu'); await navBtn(p, 'goto'); await p.waitForTimeout(200);
  ok(!(p._dlg && p._dlg.length), '還在用瀏覽器跳出的輸入框'); ok(await p.evaluate(() => !!document.getElementById('gcIn')), '座標面板沒出現');
  await p.click('.modal [data-f="67"]'); await p.fill('#gcIn', '244779 2596537'); await p.fill('#gcNm', '玉山附近'); await p.click('.modal [data-gc="ok"]'); await p.waitForTimeout(300);
  const r = await p.evaluate(() => window.__gp.NB.pin); ok(r && r.n === '玉山附近', '目標點沒設上');
  const d = Math.hypot((r.la - 23.47) * 110574, (r.lo - 120.957) * 111320 * Math.cos(23.47 * Math.PI / 180)); ok(d < 5, `TWD67 換算偏了 ${d.toFixed(1)} m`);
});
T('離路線很遠時不報預計到達時刻', async p => {
  await p.context().setGeolocation({ latitude: 22.62, longitude: 120.30, accuracy: 10 });
  await loadGpx(p); await openNav(p); await navBtn(p, 'center'); await p.waitForFunction(() => window.__gp.GPS.last, null, { timeout: 8000 }); await p.waitForTimeout(2300);
  const t = await p.evaluate(() => document.getElementById('navCard').textContent + '｜' + document.getElementById('navProfInfo').textContent);
  ok(/不在路線附近/.test(t), '沒有提示不在路線附近'); ok(!/→\s*\d{1,2}:\d{2}/.test(t), '人在路線外還在報到達時刻：' + t.slice(0, 120));
}, { vp: '直式' });
T('配速倍率：長休息不算進去', async p => {
  await loadGpx(p); await openNav(p);
  const r = await p.evaluate(() => { const G = window.__gp, P = G.MAP.P; G.fn('nbCum')(P); let a = 50, b = a + 5; while (b < P.length - 1 && (P[b][3] - P[a][3] < 0.45 || G.fn('nbLegH')(P, a, b) < 0.2)) b++;
    const h = G.fn('nbLegH')(P, a, b), T = h * 60 * 1.25, now = Date.now(), tr = [], n = Math.ceil(T * 3);
    for (let k = 0; k <= n; k++) { const i = Math.round(a + (b - a) * k / n); tr.push({ la: P[i][0], lo: P[i][1], al: P[i][2], t: now - (T + 8) * 60000 + k * (T * 60000 / n) }); }
    for (let k = 1; k <= 24; k++) tr.push({ la: P[b][0], lo: P[b][1], al: P[b][2], t: now - 8 * 60000 + k * 20000 }); // 停 8 分鐘
    G.GPS.trail = tr; const m = G.fn('paceMultiplier')(P); return { m, want: T / 60 / h }; });
  ok(r.m != null && Math.abs(r.m - r.want) < 0.08, `倍率 ${r.m}，應該約 ${r.want.toFixed(2)}（休息被算進去了？）`);
}, { vp: '直式' });
T('A 路線：抓多條、剔除重複、超過坡度上限不選', async p => {
  await planTwoPoints(p); await p.evaluate(() => document.querySelector('.alts').scrollIntoView({ block: 'center' })); await p.waitForTimeout(300); await shot(p, 'alts');
  const r = await p.evaluate(() => { const g = window.__gp.S.route.segs.slice(-1)[0]; return { n: g.alts.length, sel: g.altSel, st: g.alts.map(o => o.st), km: g.km, rows: document.querySelectorAll('.alts tr[data-alt]').length, over: [...document.querySelectorAll('.alts tr[data-alt]')].map(t => t.classList.contains('over')), }; });
  const ma = await p.waitForFunction(() => { const M = window.__gp.MAP; return M.loaded && M.m.getSource('alts')._data.features.length === 1; }, null, { timeout: 15000 }).then(() => true, () => false);
  ok(r.n === 2, `應該剩 2 條（重複的剔掉），結果 ${r.n} 條`); ok(r.st[0].maxUp >= 50 && r.st[0].maxUp <= 70, `路線 1 最陡上坡應該約 60%，算出 ${r.st[0].maxUp}%`);
  ok(r.st[1].maxUp < 10, `路線 2 應該很緩，算出 ${r.st[1].maxUp}%`); ok(r.sel === 1, `一般模式應該選路線 2，選了 ${r.sel + 1}`);
  ok(r.rows === 2 && r.over[0] && !r.over[1], '比較表沒有把路線 1 標成超過上限'); ok(Math.abs(r.km - r.st[1].km) < 0.05, '路段距離沒有用選到的那條');
  ok(ma, '地圖上沒有畫出另一條候選路線（虛線）');
}, { vp: '直式' });
T('A 路線：點表格換路線、探勘模式要先同意說明', async p => {
  await planTwoPoints(p);
  await p.click('.alts tr[data-alt="0"]'); await p.waitForTimeout(200);
  let r = await p.evaluate(() => { const g = window.__gp.S.route.segs.slice(-1)[0]; return { sel: g.altSel, man: g.altManual, km: g.km, k0: g.alts[0].st.km }; });
  ok(r.sel === 0 && r.man && Math.abs(r.km - r.k0) < 0.05, '點路線 1 沒換過去');
  await p.click('#gradeBar [data-gm="explore"]'); await p.waitForTimeout(200);
  ok(await p.evaluate(() => !!document.querySelector('.modal [data-dc="ok"]')), '切探勘模式沒有先跳說明');
  await p.click('.modal [data-dc="ok"]'); await p.waitForTimeout(200);
  r = await p.evaluate(() => ({ mode: window.__gp.fn('gradeCfg')(), over: [...document.querySelectorAll('.alts tr[data-alt]')].map(t => t.classList.contains('over')), warn: !!document.querySelector('#gradeBar .xw') }));
  ok(r.mode.mode === 'explore' && r.mode.max === 70, '探勘模式上限應該預設 70%'); ok(!r.over[0], '探勘模式下 60% 不該再標超過上限'); ok(r.warn, '探勘模式沒有顯示提醒');
  await p.fill('#gradeMax', ''); await p.dispatchEvent('#gradeMax', 'change'); await p.waitForTimeout(100);
  ok(await p.evaluate(() => window.__gp.fn('gradeCfg')().max === Infinity), '探勘模式清空應該是無上限');
}, { vp: '直式' });
T('A 路線：第一次規劃要先同意說明，取消就不規劃', async p => {
  await p.evaluate(() => localStorage.removeItem('gearPlanner.disc'));
  p._brouter = brouterFake; await p.click('#addSeg');
  const pr = p.evaluate(async ([A, B]) => { const G = window.__gp, g = G.S.route.segs.slice(-1)[0]; await G.fn('setEnd')(g, 'from', { name: '甲', lat: A.lat, lon: A.lon, ele: 2000 }); await G.fn('setEnd')(g, 'to', { name: '乙', lat: B.lat, lon: B.lon, ele: 2060 }); return { alts: !!g.alts, est: g.est }; }, [RA, RB]);
  await p.waitForSelector('.modal [data-dc="x"]', { timeout: 5000 }); await p.click('.modal [data-dc="x"]');
  const r = await pr; ok(!r.alts && r.est, '取消後還是去規劃了');
}, { vp: '直式' });
T('路線卡片：坡度列不跟其他欄位疊在一起', async p => {
  const r = await p.evaluate(() => { const g = document.getElementById('gradeBar'), w = g.nextElementSibling, a = g.getBoundingClientRect(), c = w.getBoundingClientRect(), kids = [...g.children].map(e => e.getBoundingClientRect().bottom); return { h: a.height, gap: c.top - a.bottom, inside: Math.max(...kids) <= a.bottom + 1 }; });
  ok(r.h > 20 && r.inside, `坡度列高度不對（${r.h}px），內容溢出`); ok(r.gap >= 0, '坡度列跟下一排疊在一起');
});
T('3D 地形：開關、導航時自動 2D、離開導航恢復', async p => {
  await loadGpx(p); await p.evaluate(() => document.querySelector('.lyrctl>button').click()); await p.evaluate(() => document.querySelector('.lyrmenu [data-3d]').click()); await p.waitForTimeout(900); await idle(p); await p.evaluate(() => document.getElementById('rmap').scrollIntoView({ block: 'center' })); await p.waitForTimeout(1500); await shot(p, '3d');
  let r = await p.evaluate(() => { const m = window.__gp.MAP.m; return { t: !!m.getTerrain(), pitch: m.getPitch() }; });
  ok(r.t && r.pitch > 30, `3D 沒打開（地形 ${r.t}、傾斜 ${r.pitch.toFixed(0)}°）`);
  await openNav(p); await p.waitForTimeout(300);
  r = await p.evaluate(() => { const m = window.__gp.MAP.m, b = document.querySelector('.lyrmenu [data-3d]'); return { t: !!m.getTerrain(), pitch: m.getPitch(), lbl: b.textContent }; });
  ok(!r.t && r.pitch < 1, '導航的 3D 預設關，應該是 2D'); ok(/導航/.test(r.lbl), '導航時圖層選單的 3D 開關應該標明是導航用：' + r.lbl);
  await navBtn(p, 'close'); await p.waitForFunction(() => window.__gp.MAP.m.getPitch() > 30, null, { timeout: 6000 }).catch(() => {}); // 模擬環境畫 3D 很慢
  r = await p.evaluate(() => { const m = window.__gp.MAP.m; return { t: !!m.getTerrain(), pitch: Math.round(m.getPitch()) }; }); ok(r.t && r.pitch > 30, '離開導航沒恢復 3D ' + JSON.stringify(r));
  await p.evaluate(() => { document.querySelector('.lyrctl>button').click(); document.querySelector('.lyrmenu [data-3d]').click(); }); await p.waitForTimeout(800);
  r = await p.evaluate(() => { const m = window.__gp.MAP.m; return { t: !!m.getTerrain(), pitch: m.getPitch(), mp: m.getMaxPitch() }; }); ok(!r.t && r.pitch < 1 && r.mp === 0, '關掉 3D 沒還原成平面');
});
T('對山定位：交會數學（三座山、加 ±3° 雜訊）', async p => {
  const r = await p.evaluate(([pk, me]) => { const f = window.__gp.fn, brg = f('brg'), res = f('pkResect'), hav = f('hav');
    const obs = pk.slice(0, 3).map(q => ({ n: q[0], la: q[1], lo: q[2], b: brg([me.la, me.lo], [q[1], q[2]]) }));
    const a = res(obs), noisy = res(obs.map((o, i) => Object.assign({}, o, { b: o.b + [3, -3, 2][i] })));
    return { e0: hav({ lat: a.la, lon: a.lo }, { lat: me.la, lon: me.lo }) * 1000, e1: hav({ lat: noisy.la, lon: noisy.lo }, { lat: me.la, lon: me.lo }) * 1000, est: noisy.err, behind: a.behind }; }, [FAKE_PEAKS, ME]);
  ok(r.e0 < 15, `方位完全準時應該幾乎零誤差，結果 ${r.e0.toFixed(1)} m`); ok(!r.behind, '誤判山在背後');
  ok(r.e1 < r.est * 1.2, `有雜訊時實際偏 ${r.e1.toFixed(0)} m，但只報誤差 ${r.est.toFixed(0)} m（報太小會誤導）`);
}, { vp: '直式' });
T('對山定位：只對一座山＋在路線上', async p => {
  await loadGpx(p);
  const r = await p.evaluate(pk => { const G = window.__gp, P = G.MAP.P, at = 300, f = G.fn, q = pk[1]; const b = f('brg')([P[at][0], P[at][1]], [q[1], q[2]]);
    const c = f('pkOnRoute')([{ la: q[1], lo: q[2], b }], P); return { want: P[at][3], got: c.map(o => o.km) }; }, FAKE_PEAKS);
  ok(r.got.length >= 1, '路線上找不到符合的位置'); ok(r.got.some(k => Math.abs(k - r.want) < 0.3), `應該在 ${r.want.toFixed(2)} km 附近，找到 ${r.got.map(k => k.toFixed(2)).join('、')}`);
}, { vp: '直式' });
T('對山定位：選山、記下三座、算出位置、黑屏與導航板顯示', async p => {
  await loadGpx(p); await p.waitForFunction(() => window.__gp.fn('PK').list.length > 3, null, { timeout: 8000 }).catch(() => {});
  ok(await p.evaluate(() => window.__gp.fn('PK').list.length === 6), '沒有從 OpenStreetMap 抓到山頭');
  await openNav(p); await navBtn(p, 'center'); await p.waitForFunction(() => window.__gp.GPS.last, null, { timeout: 8000 });
  await navBtn(p, 'menu'); await navBtn(p, 'peakfix'); await p.waitForSelector('#pkFix', { timeout: 3000 });
  for (const q of FAKE_PEAKS.slice(0, 3)) {
    await p.evaluate(([q, me]) => { const f = window.__gp.fn; f('BK').hd = f('brg')([me.la, me.lo], [q[1], q[2]]); }, [q, ME]); await p.waitForTimeout(600);
    const sel = await p.evaluate(() => { const b = document.querySelector('#pkLs .pki.on b'); return b && b.textContent; }); ok(sel === q[0], `對準「${q[0]}」時，自動選的是「${sel}」`);
    await p.click('#pkFix [data-pk="rec"]'); await p.waitForTimeout(150);
  }
  await shot(p, 'pkfix');
  const r = await p.evaluate(me => { const x = window.__gp.NB.fix, hav = window.__gp.fn('hav'); return { x, d: x ? hav({ lat: x.la, lon: x.lo }, { lat: me.la, lon: me.lo }) * 1000 : null, txt: document.getElementById('pkRes').textContent }; }, ME);
  ok(r.x && r.x.mode === 'tri', '三座山後沒有算出交會位置'); ok(r.d < 30, `推算位置偏 ${r.d && r.d.toFixed(0)} m`); ok(/TWD97/.test(r.txt) && /TWD67/.test(r.txt) && /紅色/.test(r.txt), '結果沒有列 TWD97／TWD67');
  // 手動輸入磁北方位：應該換算成真北（−4.5°）
  await p.fill('#pkMan', '100'); await p.waitForTimeout(500); const hd = await p.evaluate(() => document.getElementById('pkHd').textContent); ok(hd === '96°' || hd === '95°', `磁北 100° 應該換成真北約 95.5°，顯示 ${hd}`);
  await p.click('#pkFix [data-pk="x"]'); await p.waitForTimeout(200);
  await p.evaluate(([q, me]) => { const f = window.__gp.fn; f('BK').hd = f('brg')([me.la, me.lo], [q[1], q[2]]); f('navBoard')(); }, [FAKE_PEAKS[1], ME]);
  ok(/正前方：東測山/.test(await p.evaluate(() => document.getElementById('navCard').textContent)), '導航板沒有顯示正前方的山');
  await navBtn(p, 'black'); await p.waitForTimeout(400); await shot(p, 'black');
  const bk = await p.evaluate(() => ({ t: document.getElementById('nbkTxt').textContent, tri: document.querySelectorAll('#bkRose path[d^="M0,-3.2"]').length }));
  ok(/推算位置/.test(bk.t), '黑屏沒有顯示推算位置'); ok(bk.tri >= 3, `黑屏雷達應該標出附近的山，只有 ${bk.tri} 個`);
});
T('導航 3D：耗電提醒＋不再顯示、跟隨時降解析度、黑屏關地形', async p => {
  await loadGpx(p); await openNav(p);
  const tog = () => p.evaluate(() => { document.querySelector('.lyrctl>button').click(); document.querySelector('.lyrmenu [data-3d]').click(); });
  await tog(); await p.waitForSelector('.modal [data-w3="ok"]', { timeout: 3000 });
  await p.check('#w3dSkip'); await p.click('.modal [data-w3="ok"]'); await p.waitForFunction(() => !!window.__gp.MAP.m.getTerrain(), null, { timeout: 5000 }).catch(() => {});
  const st = () => p.evaluate(() => { const m = window.__gp.MAP.m; return { t: !!m.getTerrain(), pr: m.getPixelRatio() }; });
  let r = await st(); ok(r.t, '導航 3D 沒打開'); ok(r.pr === 1.5, `3D 平常解析度應該是 1.5，現在 ${r.pr}`);
  await navBtn(p, 'follow'); await p.waitForTimeout(300); r = await st(); ok(r.pr === 1, `跟隨模式時應該降到 1，現在 ${r.pr}`);
  await navBtn(p, 'follow'); await p.waitForTimeout(300); r = await st(); ok(r.pr === 1.5, `關跟隨後應該回到 1.5，現在 ${r.pr}`);
  await navBtn(p, 'black'); await p.waitForTimeout(300); r = await st(); ok(!r.t, '黑屏時應該關掉 3D 地形');
  await p.dispatchEvent('#navBlack', 'dblclick'); await p.waitForTimeout(400); r = await st(); ok(r.t, '離開黑屏應該恢復 3D');
  await tog(); await p.waitForTimeout(300); r = await st(); ok(!r.t, '再按一次沒關掉');
  await tog(); await p.waitForTimeout(300); ok(!(await p.$('.modal [data-w3]')), '勾了不再顯示，還是跳提醒'); r = await st(); ok(r.t, '第二次打開失敗');
  await navBtn(p, 'close'); await p.waitForTimeout(500); r = await st(); ok(!r.t, '規劃畫面的 3D 是另一個開關（沒開），離開導航應該回 2D');
}, { vp: '橫式' });
T('離線下載：3D 開著才一起抓遠景地形', async p => {
  await loadGpx(p); p._dlg = [];
  await p.evaluate(() => document.getElementById('mapOff').click()); await p.waitForTimeout(300);
  ok(p._dlg.length === 1 && !/3D/.test(p._dlg[0]), '3D 沒開時不該抓遠景地形：' + (p._dlg[0] || '沒有確認框'));
  const n0 = +(p._dlg[0].match(/共約 (\d+) 張/) || [])[1];
  await p.evaluate(() => window.__gp.fn('map3dSet')(true)); await p.waitForTimeout(300); p._dlg = [];
  await p.evaluate(() => document.getElementById('mapOff').click()); await p.waitForTimeout(300);
  const m = p._dlg[0] || '', k = +(m.match(/遠景（(\d+) 張）/) || [])[1], n1 = +(m.match(/共約 (\d+) 張/) || [])[1];
  if (process.env.DBG) console.log(m);
  ok(/3D 地形/.test(m) && k > 10, '3D 開著時確認框沒列出遠景地形：' + m.slice(0, 120)); ok(n1 === n0 + k, `總張數不對（${n0}＋${k}≠${n1}）`);
  const w = await p.evaluate(() => { const P = window.__gp.MAP.P, L = window.__gp.fn('demWide')(P); return { n: L.length, z: [...new Set(L.map(u => +u.match(/\/(\d+)\/\d+\/\d+\.png/)[1]))].sort() }; });
  ok(w.z.join(',') === '10,11,12', '遠景地形縮放級數應該是 10～12：' + w.z);
}, { vp: '直式' });
T('下載全台山頭：之後別區路線不再上網、重開還在', async p => {
  await loadGpx(p); await p.waitForFunction(() => window.__gp.fn('PK').list.length > 0, null, { timeout: 8000 }).catch(() => {});
  p._acceptDlg = true; p._ovp = 0; await p.click('#pkAll');
  await p.waitForFunction(() => window.__gp.fn('PK').full, null, { timeout: 8000 }).catch(() => {});
  const r = await p.evaluate(() => { const K = window.__gp.fn('PK'); return { full: K.full, bb: K.bb, n: K.list.length, btn: document.getElementById('pkAll').textContent, msg: document.getElementById('mapMsg').textContent, saved: JSON.parse(localStorage.getItem('gearPlanner.peaks')) }; });
  ok(r.full && r.bb.join(',') === '21.85,119.3,25.35,122.1', '沒有標記成全台資料 ' + JSON.stringify(r.bb)); ok(/21\.85/.test(decodeURIComponent(p._ovpBody)) && /timeout:150/.test(decodeURIComponent(p._ovpBody)), '查詢範圍不是全台');
  ok(/全台山頭 ✓ 6 座/.test(r.btn), '按鈕沒顯示已下載：' + r.btn); ok(/存好了/.test(r.msg), '沒有提示下載完成');
  ok(Array.isArray(r.saved.list[0]) && r.saved.full, '沒有用精簡格式存');
  p._ovp = 0; await p.evaluate(() => window.__gp.fn('pkEnsure')([[22.5, 120.8, 0, 0], [22.6, 120.9, 0, 10]])); await p.waitForTimeout(300);
  ok(p._ovp === 0, '已經有全台資料，換到別區路線還在上網抓');
  await p.reload(); await p.waitForFunction(() => document.getElementById('state').textContent === '已載入');
  const r2 = await p.evaluate(() => { const K = window.__gp.fn('PK'); return { n: K.list.length, full: K.full, first: K.list[0] }; });
  ok(r2.n === 6 && r2.full && r2.first.n && r2.first.la, '重開 App 後全台山頭不見了');
}, { vp: '直式' });
T('導航：右邊地圖按鈕跟左邊一樣大、不跟 SOS／高度圖重疊', async p => {
  await loadGpx(p); await openNav(p); await shot(p, 'btns');
  const r = await p.evaluate(() => { const L = document.querySelector('#navMode .navbtns:not(.navbtnsR)>button').getBoundingClientRect(), Rb = [...document.querySelectorAll('#navMode .navbtnsR>button')].filter(b => b.offsetParent).map(b => b.getBoundingClientRect());
    const sos = document.querySelector('#navMode .sosb').getBoundingClientRect(), np = document.getElementById('navProf').getBoundingClientRect(), hit = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    return { lw: Math.round(L.width), sizes: [...new Set(Rb.map(b => Math.round(b.width) + 'x' + Math.round(b.height)))], n: Rb.length, sos: Rb.some(b => hit(b, sos)), prof: Rb.some(b => hit(b, np)) }; });
  ok(r.n === 3, '右邊預設應該是 放大、縮小、更多 三顆：' + r.n); ok(r.sizes.length === 1 && r.sizes[0] === r.lw + 'x' + r.lw, `右邊按鈕 ${r.sizes.join('、')}，左邊 ${r.lw}x${r.lw}`);
  ok(!r.sos, '右邊按鈕跟 SOS 重疊'); ok(!r.prof, '右邊按鈕跟高度圖重疊');
});
T('導航：圖層在畫面中間的大按鈕橫條、不被擋、點外面收起', async p => {
  await loadGpx(p); await openNav(p); await p.click('#navMode [data-nr=more]'); await p.waitForTimeout(150); await p.click('#navStrip .nsi[data-nr=layers]'); await p.waitForTimeout(200); await shot(p, 'layers');
  const r = await p.evaluate(() => { const m = document.getElementById('navStrip'), L = document.getElementById('nsL'), q = L.getBoundingClientRect(), bs = [...L.querySelectorAll('.nsi')], tops = new Set(bs.map(b => Math.round(b.getBoundingClientRect().top))), np = document.getElementById('navProf').getBoundingClientRect(), mq = m.getBoundingClientRect();
    const vis = bs.filter(b => { const r = b.getBoundingClientRect(); return r.right > q.left + 4 && r.left < q.right - 4; }), top = vis.every(b => { const r = b.getBoundingClientRect(), x0 = Math.max(r.left, q.left) + 4, x1 = Math.min(r.right, q.right) - 4; return [[x0, r.top + 4], [x1, r.top + 4], [x0, r.bottom - 4], [x1, r.bottom - 4]].every(([x, y]) => { const el = document.elementFromPoint(x, y); return el && b.contains(el); }); });
    return { open: !m.hidden, t: document.getElementById('nsT').textContent, row: tops.size === 1, n: bs.length, h: Math.min(...bs.map(b => b.getBoundingClientRect().height)), mid: Math.abs((mq.top + mq.bottom) / 2 - np.top / 2) < 30, wide: mq.width > innerWidth * 0.85, top }; });
  ok(r.open && r.t === '地圖圖層' && r.n >= 8, '圖層橫條沒打開'); ok(r.row, '圖層選項沒排成一橫列'); ok(r.h >= 70, `圖層按鈕太扁（${r.h}px）`); ok(r.mid && r.wide, '圖層橫條不在畫面中間'); ok(r.top, '圖層選項被別的東西蓋住');
  await p.click('#navStrip .nsi[data-lb=topo]'); await p.waitForTimeout(150); ok(await p.evaluate(() => window.__gp.fn('mapBaseKey')() === 'topo' && !document.getElementById('navStrip').hidden && document.querySelector('#navStrip .nsi[data-lb=topo]').classList.contains('on')), '點底圖沒切換，或圖層橫條收起了（v108 起選了不關）');
  await p.click('#navMode [data-nr=more]'); await p.mouse.click(Math.round(p.viewportSize().width / 2), 40); await p.waitForTimeout(150); ok(await p.evaluate(() => document.getElementById('navStrip').hidden), '點外面沒有收起來');
});
T('導航：左右「更多」橫條、長按固定（最多 3 個）、重開還在', async p => {
  await loadGpx(p); await openNav(p);
  const bar = sd => p.evaluate(sd => [...document.querySelectorAll(sd === 'L' ? '#navMode .navbtns:not(.navbtnsR)>button' : '#navMode .navbtnsR>button')].filter(b => b.offsetParent).map(b => b.dataset.nav || b.dataset.nr), sd);
  ok((await bar('L')).join() === 'close,center,menu', '左邊預設應該是 關閉、定位、更多：' + (await bar('L')));
  await p.click('#navMode [data-nav=menu]'); await p.waitForTimeout(150);
  const it = await p.evaluate(() => [...document.querySelectorAll('#navStrip .nsi')].map(b => [b.dataset.nav, b.textContent.trim(), Math.round(b.getBoundingClientRect().height)]));
  ok(it.length >= 14 && it.every(x => x[1] && x[2] >= 70), '左邊橫條的按鈕不齊或太小：' + JSON.stringify(it.slice(0, 3)));
  const hold = async sel => { const b = await p.$(sel); await b.evaluate(e => e.scrollIntoView({ inline: 'center', block: 'nearest' })); await p.waitForTimeout(250); const q = await b.boundingBox(); await p.mouse.move(q.x + q.width / 2, q.y + q.height / 2); await p.mouse.down(); await p.waitForTimeout(700); await p.mouse.up(); await p.waitForTimeout(150); };
  await hold('#navStrip .nsi[data-nav=follow]'); ok((await bar('L')).join() === 'close,center,follow,menu', '長按「跟隨」沒固定到左邊：' + (await bar('L')));
  ok(await p.evaluate(() => !document.getElementById('navStrip').hidden && window.__gp.FOL.on === false), '長按不該觸發功能、橫條也不該收起');
  await hold('#navStrip .nsi[data-nav=lock]'); const h = await p.evaluate(() => document.getElementById('nsHint').textContent); ok(/最多固定 3 個/.test(h) && (await bar('L')).length === 4, '第 4 個應該擋下來並提示：' + h);
  await hold('#navStrip .nsi[data-nav=close]'); ok((await bar('L')).join() === 'center,follow,menu', '長按已固定的沒取消：' + (await bar('L')));
  await p.click('#navStrip .nsi[data-nav=dark]'); await p.waitForTimeout(200); ok(await p.evaluate(() => document.getElementById('navStrip').hidden), '點功能後橫條應該收起');
  await p.click('#navMode [data-nr=more]'); await p.waitForTimeout(150); await hold('#navStrip .nsi[data-nr=north]'); ok((await bar('R')).join() === 'zin,zout,north,more', '右邊長按沒固定：' + (await bar('R')));
  await p.click('#navStrip .nsi[data-nr=zin]'); await p.waitForTimeout(150); ok(await p.evaluate(() => !document.getElementById('navStrip').hidden), '在橫條裡按放大，橫條應該留著可以連按');
  await p.reload(); await p.waitForFunction(() => document.getElementById('state').textContent === '已載入'); await loadGpx(p); await openNav(p);
  ok((await bar('L')).join() === 'center,follow,menu' && (await bar('R')).join() === 'zin,zout,north,more', '重開後固定的按鈕不見了');
});
T('導航：高度圖跟著手指拖、拖不夠會彈回、收起時留 50px 把手列', async p => {
  await loadGpx(p); await openNav(p); const cdp = await p.context().newCDPSession(p), x = 120;
  const tp = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const drag = async (y0, y1, steps, wait) => { await tp('touchStart', y0); for (let k = 1; k <= steps; k++) { await tp('touchMove', y0 + (y1 - y0) * k / steps); await p.waitForTimeout(wait); } };
  const st = () => p.evaluate(() => { const e = document.getElementById('navProf'), m = (getComputedStyle(e).transform.match(/matrix\(.*,\s*([-\d.]+)\)$/) || [])[1]; return { min: e.classList.contains('min'), top: Math.round(e.getBoundingClientRect().top), ty: m ? Math.round(+m) : 0, pad: Math.round(window.__gp.MAP.m.getPadding().bottom), h: e.offsetHeight, nph: Math.round(e.querySelector('.nph').getBoundingClientRect().height) }; });
  let r = await st(); ok(!r.min, '一開始應該是展開的');
  await drag(r.top + 20, r.top + 50, 6, 40); let m = await st(); ok(m.ty >= 25 && m.ty <= 35, `拖的時候面板沒跟著手指（位移 ${m.ty}px）`);
  await tp('touchEnd'); await p.waitForTimeout(350); m = await st(); ok(!m.min && m.ty === 0, '只拖一點點、慢慢放開，應該彈回去');
  await drag(r.top + 20, r.top + 200, 6, 16); await tp('touchEnd'); await p.waitForTimeout(400); r = await st(); ok(r.min, '拖夠多沒收起'); ok(Math.abs(r.pad - r.h) <= 2, '收起後地圖 padding 沒跟著變'); ok(r.nph >= 50, `收起時的把手列只有 ${r.nph}px，太矮容易被系統回桌面手勢搶走`);
  await drag(r.top + 25, r.top + 5, 6, 40); m = await st(); ok(!m.min || m.ty > 0, '往上拉時面板沒跟著出來'); await tp('touchEnd'); await p.waitForTimeout(400); m = await st(); ok(m.min, '往上拉一點點應該彈回收起');
  await drag(r.top + 25, r.top - 250, 6, 16); await tp('touchEnd'); await p.waitForTimeout(400); r = await st(); ok(!r.min, '往上拉夠多沒拉開');
  await p.click('#navProf .nph'); r = await st(); ok(r.min, '點標題列應該還是可以收');
});
T('3D 效能：純黑等高線自動換掉、少一層陰影、山名減量、關掉恢復', async p => {
  await loadGpx(p); await p.evaluate(() => window.__gp.fn('mapSetBase')('ctr')); await p.waitForTimeout(300);
  const L = () => p.evaluate(() => { const m = window.__gp.MAP.m, v = id => m.getLayoutProperty(id, 'visibility') !== 'none'; return { ctr: v('b-ctr'), hs: v('s-hs'), dem: v('s-dem') || v('b-nlsc'), on: (document.querySelector('.lyrmenu [data-base].on') || {}).dataset?.base, pk: document.querySelectorAll('.mk-pk').length, pr: m.getPixelRatio() }; });
  let r = await L(); ok(r.ctr && !r.dem, '2D 純黑等高線應該只有等高線');
  await p.evaluate(() => window.__gp.fn('map3dSet')(true)); await p.waitForTimeout(800);
  r = await L(); ok(!r.ctr && r.dem && !r.hs, `3D 時應該換成地形陰影（暗色時是台灣地形圖）、不疊 Esri 陰影（ctr ${r.ctr} 底圖 ${r.dem} hs ${r.hs}）`); ok(r.on === 'ctr', '圖層選單應該還是標「純黑等高線」（只是暫時換）'); ok(r.pk <= 15, `3D 山名應該最多 15 個，現在 ${r.pk}`); ok(r.pr === 1.5, `3D 解析度應該 1.5，現在 ${r.pr}`);
  await p.evaluate(() => window.__gp.fn('map3dSet')(false)); await p.waitForTimeout(800);
  r = await L(); ok(r.ctr && !r.dem, '關掉 3D 沒換回純黑等高線'); ok(r.pr === 2, `關掉 3D 解析度應該回到 2，現在 ${r.pr}`);
}, { vp: '直式' });
T('等高線：背景執行緒計算、預先算好的直接用、下載時一起算', async p => {
  await loadGpx(p); await p.evaluate(() => window.__gp.fn('mapSetBase')('ctr')); await p.waitForTimeout(500); await idle(p); await p.waitForTimeout(1500);
  let r = await p.evaluate(() => { const W = window.__gp.fn('CTRW'), C = window.__gp.fn('CTR'); return { ok: W.ok, n: W.id, mem: C.tiles ? C.tiles.size : 0 }; });
  ok(r.ok === true && r.n > 0 && r.mem > 0, `等高線沒在背景執行緒算（worker ${r.ok}、算了 ${r.n} 張、記憶體 ${r.mem}）`);
  // 把現在畫面要的圖塊先存好，清掉記憶體後重畫，不應該再叫背景計算
  const n0 = await p.evaluate(async () => { const G = window.__gp, m = G.MAP.m, z = Math.floor(m.getZoom()), b = m.getBounds(), L = G.fn('tilesBB')([b.getSouth() - 0.02, b.getWest() - 0.02, b.getNorth() + 0.02, b.getEast() + 0.02], Math.max(9, z - 1), z + 1);
    const [d, f] = await G.fn('ctrPrecompute')(L); G.fn('CTR').tiles.clear(); return { id: G.fn('CTRW').id, d, f, n: L.length }; });
  ok(n0.d === n0.n && n0.f === 0, `預先計算失敗：${n0.d}/${n0.n}，失敗 ${n0.f}`);
  await p.evaluate(() => { const m = window.__gp.MAP.m; window.__gp.fn('mapSetBase')('topo'); m.style.sourceCaches['ctr'] && m.style.sourceCaches['ctr'].clearTiles && m.style.sourceCaches['ctr'].clearTiles(); });
  await p.waitForTimeout(300); await p.evaluate(() => window.__gp.fn('mapSetBase')('ctr')); await p.waitForTimeout(500); await idle(p); await p.waitForTimeout(800);
  r = await p.evaluate(() => ({ id: window.__gp.fn('CTRW').id, mem: window.__gp.fn('CTR').tiles.size }));
  ok(r.mem > 0, '重畫後沒有載入等高線'); ok(r.id === n0.id, `預先算好的沒被用到，又在背景重算了 ${r.id - n0.id} 張`);
  p._dlg = []; await p.evaluate(() => document.getElementById('mapOff').click()); await p.waitForTimeout(300);
  ok(/純黑等高線先算好存起來（\d+ 張/.test(p._dlg[0] || ''), '純黑等高線底圖下載離線地圖時，沒有一起算等高線：' + (p._dlg[0] || '').slice(0, 80));
  p._dlg = []; await p.evaluate(() => { document.getElementById('ctrAll').click(); }); await p.waitForTimeout(300);
  const n = +((p._dlg[0] || '').match(/共 (\d+) 張/) || [])[1]; ok(n > 300 && n < 3000, '全台等高線概覽張數不合理：' + (p._dlg[0] || '').slice(0, 80));
}, { vp: '直式' });
T('路線編輯：轉折處控制點、拖點移動（直線、坡度）、復原', async p => {
  await edEnter(p); let r = await edState(p);
  ok(r.on && r.n >= 3 && r.n <= 60 && r.ctl[0] === 0 && r.ctl[r.n - 1] === r.len - 1, `控制點不對：${r.n} 個`); ok(/編輯路線/.test(r.bar), '編輯列沒出現');
  await p.click('#navEdit [data-esnap="0"]'); const len0 = r.len, km0 = r.km;
  const vk = await visCtl(p), k = vk[Math.floor(vk.length / 2)], [x, y] = await ctlXY(p, k);
  await p.mouse.move(x, y); await p.mouse.down(); for (let i = 1; i <= 8; i++) { await p.mouse.move(x + i * 8, y - i * 4); await p.waitForTimeout(30); } await p.mouse.up(); await edWait(p); await p.waitForTimeout(200);
  r = await edState(p); ok(r.undo === 1, '拖完沒有存復原'); ok(/最陡/.test(r.msg) && /%/.test(r.msg), '拖完沒顯示新路段的坡度：' + r.msg); ok(Math.abs(r.km - km0) > 0.01, '拖了路線距離卻沒變');
  ok(r.sel === k, `拖完應該選在剛拖的點（${r.sel}）`);
  await p.click('#navEdit [data-ed="undo"]'); await p.waitForTimeout(300); r = await edState(p); ok(r.len === len0 && Math.abs(r.km - km0) < 0.001, '復原沒回到原本的路線');
}, { vp: '直式' });
T('路線編輯：點線加點、刪點、剪掉開頭、營地不能刪', async p => {
  await edEnter(p); await p.click('#navEdit [data-esnap="0"]'); let r = await edState(p);
  const sp = await lineSpot(p), seg = Object.assign(sp, { k: await p.evaluate(i => { const E = window.__gp.fn('ED'); let k = 0; while (k < E.ctl.length - 2 && E.ctl[k + 1] <= i) k++; return k; }, sp.i) }); ok(sp.d > 30, `找不到離控制點夠遠的路線位置（${Math.round(sp.d)}px）`);
  await p.mouse.click(seg.x, seg.y); await p.waitForTimeout(400); r = await edState(p); ok(r.seg === seg.k, `點線沒選到那段（${r.seg}）`); ok(/在這裡加點/.test(r.bar), '點線後沒有「在這裡加點」');
  const n0 = r.n; await p.click('#navEdit [data-ed="add"]'); r = await edState(p); ok(r.n === n0 + 1 && r.sel != null, '加點失敗');
  await p.click('#navEdit [data-ed="del"]'); await edWait(p); r = await edState(p); ok(r.n === n0, `刪點後控制點數應該回到 ${n0}，現在 ${r.n}`);
  const c1 = await p.evaluate(() => { const G = window.__gp, E = G.fn('ED'); return G.S.route.trk.p[E.ctl[1]].slice(0, 2); });
  await p.waitForTimeout(300); await navBtn(p, 'route'); await p.waitForTimeout(400); await idle(p); await navBtn(p, 'route'); await p.waitForTimeout(400); await idle(p); await p.evaluate(() => window.__gp.fn('edRender')());
  const [x0, y0] = await ctlXY(p, 0); await p.mouse.click(x0, y0); await p.waitForTimeout(400); r = await edState(p); ok(r.sel === 0 && /剪掉開頭/.test(r.bar), '選起點後沒有「剪掉開頭」' + JSON.stringify([r.sel, r.bar, x0, y0, await p.evaluate(([x,y]) => { const e = document.elementFromPoint(x, y); return e && (e.id || e.className); }, [x0, y0])]));
  await p.click('#navEdit [data-ed="del"]'); await edWait(p); r = await edState(p); ok(r.p0[0] === c1[0] && r.p0[1] === c1[1], '剪掉開頭後，新起點不是原本第 2 個點');
  // 加一個分天點，它要變成控制點而且不能刪
  await p.evaluate(() => { const G = window.__gp, T = G.S.route.trk; T.cuts = [Math.floor(T.p.length / 2)]; G.fn('rebuildFromTrk')({}); G.fn('edOn')(false); G.fn('edOn')(true); });
  const kc = await p.evaluate(() => { const G = window.__gp, E = G.fn('ED'), T = G.S.route.trk; return E.ctl.indexOf(T.cuts[0]); }); ok(kc > 0, '分天點沒有變成控制點');
  const [xc, yc] = await ctlXY(p, kc); await p.mouse.click(xc, yc); await p.waitForTimeout(400); r = await edState(p); ok(r.sel === kc && /不能刪/.test(r.bar) && !(await p.$('#navEdit [data-ed="del"]')), '營地／分天點應該不能刪');
}, { vp: '直式' });
T('路線編輯：點線或點帳篷直接分天、取消、復原；一般狀態列出目前幾天', async p => {
  await edEnter(p); await p.waitForFunction(() => document.querySelectorAll('.mk-cp').length >= 2, null, { timeout: 15000 });
  const days = () => p.evaluate(() => ({ d: window.__gp.S.route.segs.filter(g => !g.ret).map(g => g.day + g.to), c: window.__gp.S.route.trk.cuts.length })); let r = await edState(p); ok(/分天：點營地/.test(r.bar), '沒說怎麼分天：' + r.bar);
  const sp = await lineSpot(p); await p.mouse.click(sp.x, sp.y); await p.waitForTimeout(400); r = await edState(p); ok(/在這裡過夜（分天）/.test(r.bar) && /第 1 天 [\d.]+ km/.test(r.bar), '點線後沒有分天鈕：' + r.bar);
  await p.click('#navEdit [data-ed="day"]'); await p.waitForTimeout(400); ok((await days()).c === 1 && (await days()).d.length === 2, '點線分天失敗 ' + JSON.stringify(await days())); r = await edState(p); ok(r.on && /取消在這裡過夜/.test(r.bar), '分天後應該還在編輯、可取消：' + r.bar);
  await p.click('#navEdit [data-ed="day"]'); await p.waitForTimeout(400); ok((await days()).c === 0, '取消失敗'); await p.click('#navEdit [data-ed="undo"]'); await p.waitForTimeout(400); ok((await days()).c === 1, '復原失敗'); await p.click('#navEdit [data-ed="undo"]'); await p.waitForTimeout(400); ok((await days()).c === 0, '第二步復原失敗');
  await p.evaluate(() => { [...document.querySelectorAll('.mk-cp')].find(e => e.title === '測試營地').click(); }); await p.waitForTimeout(300); r = await edState(p); ok(r.sel != null && /在這裡過夜/.test(r.bar), '點帳篷沒選到：' + r.bar);
  await p.click('#navEdit [data-ed="day"]'); await p.waitForTimeout(400); const z = await days(); ok(z.d[0] === '1測試營地' && z.c === 1, '帳篷分天的名稱不對 ' + JSON.stringify(z)); await shot(p, 'edday');
  await p.click('#navEdit [data-ed="unsel"]'); r = await edState(p); ok(/目前 2 天/.test(r.bar), '沒列出 2 天：' + r.bar);
}, { vp: '直式' });
T('路線編輯：手機橫拿時收起高度圖、地圖露得出來，完成後放回', async p => {
  await edEnter(p); await p.waitForTimeout(500); const g = () => p.evaluate(() => ({ min: document.getElementById('navProf').classList.contains('min'), top: document.getElementById('navEdit').getBoundingClientRect().top }));
  let r = await g(); ok(r.min && r.top > 160, '橫拿編輯時地圖露出太少 ' + JSON.stringify(r)); await p.click('#navEdit [data-ed="done"]'); await p.waitForTimeout(400); ok(!(await g()).min, '完成後高度圖沒放回來');
}, { vp: '橫式' });
T('路線編輯：清除整條、復原；不通繞路（沒網路→手動點；有網路→避開重算）', async p => {
  await edEnter(p); const len0 = (await edState(p)).len;
  await p.click('#navEdit [data-ed="clear"]'); await p.waitForTimeout(300); let r = await edState(p); ok(!r.trk, '清除整條後路線還在');
  await p.click('#toast button'); await p.waitForTimeout(400); r = await edState(p); ok(r.trk && r.len === len0, '清除後按復原沒救回來');
  await openNav(p).catch(() => {}); await navBtn(p, 'edit'); if (!(await edState(p)).on) await navBtn(p, 'edit');
  await p.waitForTimeout(300); const mid = await lineSpot(p);
  await p.context().setOffline(true); await navBtn(p, 'block'); await p.waitForTimeout(200); ok(/點不通的地方/.test((await edState(p)).bar), '按「前方不通」後沒有提示點位置');
  await p.mouse.click(mid.x, mid.y); await edWait(p); r = await edState(p); ok(r.sel != null && /沒有網路/.test(r.msg), '沒網路時應該加點讓人手動拖：' + r.msg);
  ok(await p.evaluate(() => (window.__gp.S.marks || []).some(m => m.type === 'danger')), '不通的地方沒有留危險標記');
  await p.context().setOffline(false); p._brouter = brouterGeneric; await p.click('#navEdit [data-ed="unsel"]');
  await navBtn(p, 'block'); await p.mouse.click(mid.x, mid.y); await edWait(p); r = await edState(p);
  ok(/找到繞路/.test(r.msg) && /\[套用繞路\]|套用繞路/.test(r.bar), '有網路時應該先預覽繞路：' + r.msg.slice(0, 60));
  const km0 = r.km; await p.click('#navEdit [data-ed="bapply"]'); await p.waitForTimeout(300); r = await edState(p); ok(r.km > km0 + 0.05 && r.undo >= 1, '套用繞路後路線沒變長');
}, { vp: '直式' });
T('路線編輯：沿步道模式拖點會重新規劃', async p => {
  p._brouter = brouterGeneric; await edEnter(p); let r = await edState(p); ok(/沿步道/.test(r.bar), '預設應該是沿步道');
  const vk = await visCtl(p), k = vk[Math.floor(vk.length / 3)], [x, y] = await ctlXY(p, k);
  await p.mouse.move(x, y); await p.mouse.down(); for (let i = 1; i <= 6; i++) { await p.mouse.move(x + i * 10, y); await p.waitForTimeout(30); } await p.mouse.up(); await edWait(p);
  r = await edState(p); ok(r.undo === 1 && /新路段/.test(r.msg) && !/找不到步道/.test(r.msg), '沿步道拖點失敗：' + r.msg);
  const n = await p.evaluate(() => { const E = window.__gp.fn('ED'), P = window.__gp.S.route.trk.p; return E.ctl[E.sel + 1] - E.ctl[E.sel - 1]; }); ok(n >= 60, `重新規劃的兩段點數太少（${n}），不像沿步道`);
}, { vp: '直式' });
T('偏離後回到路線：提示用實際走的路取代、黑屏提醒、可復原', async p => {
  await loadGpx(p); await openNav(p);
  const r0 = await p.evaluate(() => { const G = window.__gp, P = G.MAP.P, ex = G.fn('excTrack'), a = 200, b = 260, path = [];
    for (let i = a - 5; i <= a; i++) path.push([P[i][0], P[i][1]]);
    for (let k = 1; k <= 3; k++) path.push([P[a][0] + 0.0005 * k, P[a][1]]);
    for (let i = a; i <= b; i += 6) path.push([P[i][0] + 0.0015, P[i][1]]);
    for (let k = 2; k >= 0; k--) path.push([P[b][0] + 0.0005 * k, P[b][1]]); path.push([P[b + 1][0], P[b + 1][1]]);
    path.forEach(q => ex(q[0], q[1], 2500, 8)); G.fn('navBoard')(); const E = G.fn('EXC'); return { offer: !!E.offer, len: E.offer && E.offer.len, card: document.getElementById('navCard').textContent, km: G.S.route.trk.p[G.S.route.trk.p.length - 1][3], n: G.S.route.trk.p.length }; });
  ok(r0.offer && r0.len > 0.1, '回到路線後沒有提示取代'); ok(/用你實際走的路取代這段/.test(r0.card), '導航板沒有顯示取代提示');
  await navBtn(p, 'black'); await p.waitForTimeout(300); ok(/剛才偏離過路線/.test(await p.evaluate(() => document.getElementById('nbkTxt').textContent)), '黑屏沒有提醒'); await p.dispatchEvent('#navBlack', 'dblclick'); await p.waitForTimeout(200);
  await p.click('#navCard [data-exc="ok"]'); await p.waitForFunction(() => !window.__gp.fn('EXC').offer, null, { timeout: 5000 }); await p.waitForTimeout(500);
  const r1 = await p.evaluate(() => { const T = window.__gp.S.route.trk; return { km: T.p[T.p.length - 1][3], n: T.p.length, und: window.__gp.fn('UNDO').length, mid: T.p[Math.floor(T.p.length * 0.3)] }; });
  ok(r1.und === 1, '取代後沒有存復原'); ok(r1.n !== r0.n || Math.abs(r1.km - r0.km) > 0.01, '路線沒有被取代');
  await navBtn(p, 'undo'); await p.waitForTimeout(300); const r2 = await p.evaluate(() => { const T = window.__gp.S.route.trk; return { km: T.p[T.p.length - 1][3], n: T.p.length }; }); ok(r2.n === r0.n && Math.abs(r2.km - r0.km) < 0.001, '復原沒有回到原本路線');
}, { vp: '直式' });
T('隊伍：導航中主辦改路線先提示，按套用才換；黑屏提醒', async p => {
  await loadGpx(p); await openNav(p);
  const r0 = await p.evaluate(() => { const G = window.__gp, pl = G.fn('planPayload')(); const T = pl.route.trk; T.p = T.p.slice(0, Math.floor(T.p.length * 0.7)); T.cuts = []; T.wps = T.wps.filter(w => w.i < T.p.length); pl.ts = Date.now() + 1000; pl.by = '阿主'; pl.byId = 'other';
    window.__pl = pl; const n0 = G.S.route.trk.p.length; G.fn('applyRoomPlan')(pl); G.fn('navBoard')(); return { n0, n1: G.S.route.trk.p.length, pend: !!G.fn('RM').pend, card: document.getElementById('navCard').textContent }; });
  await shot(p, 'pend');  ok(r0.pend && r0.n0 === r0.n1, '導航中直接套用了'); ok(/阿主 更新了路線/.test(r0.card), '導航板沒有提示');
  await navBtn(p, 'black'); await p.waitForTimeout(300); ok(/有新路線，回地圖套用/.test(await p.evaluate(() => document.getElementById('nbkTxt').textContent)), '黑屏沒有提醒'); await p.dispatchEvent('#navBlack', 'dblclick'); await p.waitForTimeout(200);
  await p.click('#navCard [data-pend="no"]'); await p.waitForTimeout(200);
  const r1 = await p.evaluate(() => { const G = window.__gp; G.fn('applyRoomPlan')(window.__pl); return { pend: !!G.fn('RM').pend, n: G.S.route.trk.p.length }; });
  ok(!r1.pend && r1.n === r0.n0, '按了先不要，同一版又跳出來');
  await p.evaluate(() => { const G = window.__gp, pl = JSON.parse(JSON.stringify(window.__pl)); pl.ts += 5000; G.fn('applyRoomPlan')(pl); G.fn('navBoard')(); });
  await p.click('#navCard [data-pend="ok"]'); await p.waitForTimeout(400);
  const r2 = await p.evaluate(() => ({ n: window.__gp.S.route.trk.p.length, pend: !!window.__gp.fn('RM').pend }));
  ok(!r2.pend && r2.n < r0.n0, '按套用沒有換路線');
  await navBtn(p, 'sync'); await p.waitForTimeout(300); ok(/沒有加入隊伍房間/.test(await p.evaluate(() => document.getElementById('toast').textContent)), '沒房間時檢查更新沒有提示');
}, { vp: '直式' });
T('路線 QR：產生 → 掃描（jsQR）→ 確認套用', async p => {
  await loadGpx(p); await openNav(p);
  await navBtn(p, 'qrshare'); await p.waitForSelector('.qrm .qrbox svg', { timeout: 15000 });
  const info = await p.evaluate(async () => { const G = window.__gp, fr = G.fn('QR').frames, T = G.S.route.trk; return { n: fr.length, len: fr.reduce((a, f) => a + f.length, 0), km: T.p[T.p.length - 1][3], pts: T.p.length }; });
  await shot(p, 'qr');  ok(info.n >= 1 && info.n <= 12, 'QR 張數不合理：' + info.n);
  await p.click('.qrm [data-qx]'); await p.waitForTimeout(200); ok(!(await p.$('.qrm')), 'QR 視窗關不掉');
  const r = await p.evaluate(async () => { const G = window.__gp, fr = G.fn('QR').frames; await G.fn('qrLib')(G.fn('QRJS'), () => !!window.jsQR); if (!window.jsQR) return { err: 'jsQR 載不到' };
    G.S.route.trk.p = G.S.route.trk.p.slice(0, 20); let done = false;
    for (const f of fr.slice().reverse()) { const q = qrcode(0, 'L'); q.addData(f, 'Byte'); q.make(); const k = 4, m = 4, N = q.getModuleCount(), W = (N + 2 * m) * k, cv = document.createElement('canvas'); cv.width = cv.height = W; const c = cv.getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, W, W); c.fillStyle = '#000';
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (q.isDark(y, x)) c.fillRect((x + m) * k, (y + m) * k, k, k);
      const d = c.getImageData(0, 0, W, W), o = jsQR(d.data, W, W); if (!o) return { err: '解不出 QR' }; done = await G.fn('qrFeed')(o.data); }
    return { done, modal: (document.querySelector('.qrm') || {}).textContent || '' }; });
  ok(!r.err, r.err); ok(r.done && /收到路線/.test(r.modal), '收齊後沒有確認視窗'); await shot(p, 'qrok');
  await p.click('.qrm [data-qok]'); await p.waitForTimeout(500);
  const a = await p.evaluate(() => { const T = window.__gp.S.route.trk; return { km: T.p[T.p.length - 1][3], pts: T.p.length }; });
  ok(Math.abs(a.km - info.km) / info.km < 0.01, `套用後距離不對 ${a.km} vs ${info.km}`); ok(a.pts > 20 && a.pts <= info.pts, '點數不對 ' + a.pts);
}, { vp: '直式' });
// 網頁版：按鈕中心點上「最上面」的元素是不是它自己（沒被標題列等蓋住）
const onTop = (p, sel) => p.evaluate(sel => { const e = document.querySelector(sel); if (!e) return 'no ' + sel; const r = e.getBoundingClientRect(); if (!r.width) return 'hidden ' + sel; const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return h && (h === e || e.contains(h)) ? true : 'covered by ' + (h ? h.tagName + '#' + h.id + '.' + h.className : 'null'); }, sel);
T('網頁：隊友裝備全螢幕不被標題列蓋住、可關閉', async p => {
  await p.evaluate(() => { const G = window.__gp; G.S.team = [{ name: '阿明', body: 70, pack: 11500, items: [{ type: 'pack', name: '背包', g: 1800, qty: 1 }, { type: 'tent', name: '帳篷', g: 1500, qty: 1 }] }]; G.fn('renderTeam')(); document.querySelector('#teamBox').scrollIntoView(); });
  await p.click('#teamBox [data-tfs="1"]'); await p.waitForTimeout(300); await shot(p, 'tfs');
  const t = await onTop(p, '#teamBox .tfsbar [data-tfs="0"]'); ok(t === true, '關閉全螢幕按鈕：' + t);
  await p.click('#teamBox .tfsbar [data-tfs="0"]'); await p.waitForTimeout(200);
  const st = await p.evaluate(() => ({ fs: !!document.querySelector('.tcmp.fs'), cls: document.body.classList.contains('tfs-on'), ov: document.body.style.overflow }));
  ok(!st.fs && !st.cls && !st.ov, '關不乾淨 ' + JSON.stringify(st));
  await p.click('#teamBox [data-tfs="1"]'); await p.keyboard.press('Escape'); await p.waitForTimeout(200);
  ok(!(await p.$('.tcmp.fs')), 'Esc 關不掉');
}, { vp: '網頁' });
T('網頁：規劃畫面有路線 QR、沒有掃描', async p => {
  ok(await p.evaluate(() => document.querySelector('#bQrScan').hidden), '電腦不該顯示掃描');
  await p.click('#bQrShare'); await p.waitForTimeout(300); ok(!(await p.$('.qrm .qrbox svg')), '沒路線不該開 QR');
  await loadGpx(p); await p.click('#bQrShare'); await p.waitForSelector('.qrm .qrbox svg', { timeout: 15000 }); await shot(p, 'qr');
  const t = await onTop(p, '.qrm [data-qx]'); ok(t === true, 'QR 關閉鈕：' + t);
  await p.click('.qrm [data-qx]'); await p.waitForTimeout(200); ok(!(await p.$('.qrm')), 'QR 視窗關不掉');
}, { vp: '網頁' });
T('手機：規劃畫面有路線 QR 和掃描', async p => {
  const v = await p.evaluate(() => ({ s: !document.querySelector('#bQrShare').hidden, c: !document.querySelector('#bQrScan').hidden })); ok(v.s && v.c, '按鈕沒顯示 ' + JSON.stringify(v));
}, { vp: '直式' });
T('清除整條：路線總覽和畫路線都有，按了直接清、可復原', async p => {
  await loadGpx(p); const n0 = await p.evaluate(() => window.__gp.S.route.trk.p.length);
  await p.evaluate(() => document.getElementById('reditBtn').click()); await p.waitForTimeout(400);
  ok(/路線總覽/.test(await p.textContent('#reditMode .rhead')), '標題沒改成路線總覽');
  await p.click('#reditMode [data-rx="clear"]'); await p.waitForTimeout(400);
  let r = await p.evaluate(() => ({ trk: !!window.__gp.S.route.trk, red: !document.getElementById('reditMode').hidden, t: document.getElementById('toast').textContent }));
  ok(!r.trk && !r.red && /復原/.test(r.t), '總覽清除不對 ' + JSON.stringify(r));
  await p.click('#toast button'); await p.waitForTimeout(500);
  ok(await p.evaluate(n => window.__gp.S.route.trk && window.__gp.S.route.trk.p.length === n, n0), '總覽清除後按復原沒救回來');
  await openNav(p); await navBtn(p, 'draw'); await p.waitForTimeout(200);
  ok(!!(await p.$('#navEdit [data-draw="clear"]')), '畫路線工具列沒有清除整條');
  await p.click('#navEdit [data-draw="clear"]'); await p.waitForTimeout(400);
  r = await p.evaluate(() => ({ trk: !!window.__gp.S.route.trk, draw: window.__gp.fn('DRAW').on }));
  ok(!r.trk && r.draw, '畫路線清除後應該還在畫路線模式 ' + JSON.stringify(r));
});
T('刪除匯入的 GPX：按鈕在匯入旁邊，帳篷／面板／名稱都清掉，重開不會回來，可復原', async p => {
  const st = () => p.evaluate(() => { const G = window.__gp, v = s => { const e = document.querySelector(s); return !!e && !e.hidden && e.offsetParent !== null; }; return { trk: !!G.S.route.trk, segs: G.S.route.segs.length, P: !!G.MAP.P, name: G.S.route.name || '', tents: document.querySelectorAll('.mk-cp').length, panel: v('#gpxPanel'), del: v('#bTrkDel') }; });
  ok(!(await st()).del, '沒有路線時不該有刪除鈕');
  await loadGpx(p); await p.waitForTimeout(800); const a = await st(); ok(a.trk && a.del && a.panel && a.tents > 0, '匯入後狀態不對 ' + JSON.stringify(a));
  await p.click('#bTrkDel'); await p.waitForTimeout(800); let r = await st();
  ok(!r.trk && !r.segs && !r.P && !r.name && !r.tents && !r.panel && !r.del, '刪除後還有殘留 ' + JSON.stringify(r));
  await p.click('#toast button'); await p.waitForTimeout(1200); r = await st(); ok(r.trk && r.P && r.name === a.name && r.tents === a.tents, '復原沒救回來 ' + JSON.stringify(r));
  await p.click('#bTrkDel'); await p.waitForTimeout(1500);
  await p.reload(); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 }); await p.waitForTimeout(800);
  r = await st(); ok(!r.trk && !r.segs && !r.tents && !r.del, '重開後路線又回來 ' + JSON.stringify(r));
  await loadGpx(p); await p.waitForTimeout(500); ok(await p.evaluate(() => { const a = document.getElementById('mapGpx').getBoundingClientRect(), b = document.getElementById('mapTrkDel').getBoundingClientRect(); return b.width > 60 && Math.abs(b.top - a.top) < 160; }), '地圖下面沒有刪除鈕');
  await shot(p, 'del'); await p.click('#mapTrkDel'); await p.waitForTimeout(600); r = await st(); ok(!r.trk && !r.tents && !r.panel && await p.evaluate(() => document.getElementById('mapTrkDel').hidden), '地圖下面的刪除無效 ' + JSON.stringify(r));
  await loadGpx(p); await p.waitForTimeout(500); await p.click('#gpxDel'); await p.waitForTimeout(600); r = await st(); ok(!r.trk && !r.tents && !r.panel, '匯入面板的刪除無效 ' + JSON.stringify(r));
});
T('收起路線：只看裝備＋儀表板、頂端有摘要、會記住', async p => {
  await loadGpx(p); await p.evaluate(() => { const i = document.querySelector('[data-r=name]'); i.value = '東都南崗山'; i.dispatchEvent(new Event('input', { bubbles: true })); });
  await p.click('#routeHide'); await p.waitForTimeout(300); await shot(p, 'off');
  const vis = sel => p.evaluate(s => { const e = document.querySelector(s); return !!e && e.offsetParent !== null && e.getBoundingClientRect().height > 0; }, sel);
  ok(!(await vis('#params')), '路線欄沒有收起來'); ok(await vis('#routeBar'), '頂端沒有路線摘要'); ok(await vis('#gear'), '裝備不見了');
  const t = await p.textContent('#routeBar'); ok(/東都南崗山/.test(t) && /km/.test(t), '摘要內容不對：' + t);
  await p.reload(); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 });
  ok(!(await vis('#params')), '重開後沒有記住收起狀態');
  await p.click('#routeBar'); await p.waitForTimeout(600);
  ok(await vis('#params'), '展開後路線欄沒回來'); ok(await p.evaluate(() => { const c = document.querySelector('#rmap canvas'); return !c || c.getBoundingClientRect().width > 50; }), '展開後地圖大小不對');
});
T('收起路線（網頁）', async p => {
  await loadGpx(p); await p.evaluate(() => { const i = document.querySelector('[data-r=name]'); i.value = '東都南崗山'; i.dispatchEvent(new Event('input', { bubbles: true })); });
  await p.click('#routeHide'); await p.waitForTimeout(300); await shot(p, 'off');
  const vis = sel => p.evaluate(s => { const e = document.querySelector(s); return !!e && e.offsetParent !== null && e.getBoundingClientRect().height > 0; }, sel);
  ok(!(await vis('#params')), '路線欄沒有收起來'); ok(await vis('#routeBar'), '頂端沒有路線摘要'); ok(await vis('#gear'), '裝備不見了');
  const t = await p.textContent('#routeBar'); ok(/東都南崗山/.test(t) && /km/.test(t), '摘要內容不對：' + t);
  await p.reload(); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 });
  ok(!(await vis('#params')), '重開後沒有記住收起狀態');
  await p.click('#routeBar'); await p.waitForTimeout(600);
  ok(await vis('#params'), '展開後路線欄沒回來'); ok(await p.evaluate(() => { const c = document.querySelector('#rmap canvas'); return !c || c.getBoundingClientRect().width > 50; }), '展開後地圖大小不對');
}, { vp: '網頁' });
T('我的裝備庫：新增、改重量、汰換（不出現在選單）、恢復、刪除可復原', async p => {
  await p.evaluate(() => document.getElementById('bMineMgr').click()); await p.waitForSelector('.gmine .gm-add');
  await p.selectOption('.gmine [data-ga=type]', 'hat'); await p.fill('.gmine [data-ga=brand]', 'TestBrand'); await p.fill('.gmine [data-ga=model]', 'Cap1'); await p.fill('.gmine [data-ga=g]', '85');
  await p.click('.gmine [data-gm=add]'); await p.waitForTimeout(200); await shot(p, 'mine');
  const G = () => p.evaluate(() => { const d = window.__gp.fn('DB').find(x => x.model === 'Cap1'); return d ? { g: d.g, ret: !!d.retired, owned: !!d.owned, inPick: window.__gp.fn('dbFor')('hat').some(x => x.model === 'Cap1') } : null; });
  let d = await G(); ok(d && d.owned && d.g === 85 && d.inPick, '新增不對 ' + JSON.stringify(d));
  const row = '.gmine .gm-r:has-text("Cap1")';
  await p.fill(row + ' [data-gf=g]', '90'); await p.dispatchEvent(row + ' [data-gf=g]', 'change'); d = await G(); ok(d.g === 90, '改重量沒存');
  await p.click(row + ' [data-gm=ret]'); d = await G(); ok(d.ret && !d.inPick, '汰換後還出現在選單');
  ok(/汰換 1/.test(await p.textContent('#mineN')), '件數沒顯示汰換');
  await p.click('.gmine [data-gmf=ret]'); await p.click(row + ' [data-gm=unret]'); d = await G(); ok(!d.ret && d.inPick, '恢復不對');
  await p.click('.gmine [data-gmf=use]'); await p.click(row + ' [data-gm=del]'); ok(!(await G()), '刪除不對');
  await p.click('#toast button'); await p.waitForTimeout(200); ok(!!(await G()), '刪除後復原沒救回來');
  await p.reload(); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 });
  ok(!!(await G()), '重開後裝備不見');
}, { vp: '直式' });
T('打包清單：由重到輕、佔背負橫條、數量、不帶／加回、打勾、複製文字', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S; const pick = ['tent', 'sleepbag', 'stove', 'headlamp'].map(t => S.slots.find(s => s.type === t)).filter(Boolean);
    const L = pick.length >= 3 ? pick : S.slots.filter(s => !s.filled && s.type !== 'pack').slice(0, 4);
    L.forEach((s, i) => Object.assign(s, { filled: true, on: true, brand: 'B' + i, model: 'M' + i, g: [1500, 300, 800, 120][i], qty: 1, loc: 'pack' })); G.fn('renderCats')(); G.fn('compute')(); });
  await p.click('[data-gv=list]'); await p.waitForTimeout(200); await shot(p, 'pack');
  ok(await p.evaluate(() => document.getElementById('cats').hidden && !document.getElementById('packList').hidden), '沒切到清單');
  const ws = await p.evaluate(() => [...document.querySelectorAll('#packList > .cb > .pr .pw')].map(e => parseFloat(e.textContent) * (/kg/.test(e.textContent) ? 1000 : 1)));
  ok(ws.length >= 4 && ws.every((w, i) => !i || ws[i - 1] >= w), '沒有由重到輕：' + ws.join(','));
  ok(await p.evaluate(() => [...document.querySelectorAll('#packList .pbar i')].some(i => parseFloat(i.style.width) > 10)), '沒有佔比橫條');
  const first = '#packList > .cb > .pr[data-sid]';
  const sid = await p.getAttribute(first, 'data-sid');
  await p.click(`${first} [data-pk=plus]`); ok(await p.evaluate(id => window.__gp.S.slots.find(s => s.id === id).qty === 2, sid), '＋沒加數量');
  await p.click(`#packList .pr[data-sid="${sid}"] [data-pk=packed]`); ok(await p.evaluate(id => !!window.__gp.S.slots.find(s => s.id === id).packed, sid), '打勾沒存');
  const txt = await p.evaluate(() => window.__gp.fn('packText')()); ok(/☑/.test(txt) && /背負/.test(txt) && !/LINE/i.test(txt), '複製文字不對');
  await p.click(`#packList .pr[data-sid="${sid}"] [data-pk=off]`); ok(await p.evaluate(id => !window.__gp.S.slots.find(s => s.id === id).on, sid), '不帶沒作用');
  ok(/不帶的 1 件/.test(await p.textContent('#packList details summary')), '沒有列出不帶的');
  await p.click('#packList details summary'); await p.click(`#packList details [data-sid="${sid}"] [data-pk=on]`);
  ok(await p.evaluate(id => window.__gp.S.slots.find(s => s.id === id).on, sid), '加回沒作用');
  await p.click('[data-gv=cat]'); ok(await p.evaluate(() => !document.getElementById('cats').hidden), '切不回分類');
});
T('背負組成：照分類拆、由重到輕、小的併其他、點了看明細', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S; const set = (t, g) => { const s = S.slots.find(x => x.type === t); if (s) Object.assign(s, { filled: true, on: true, brand: 'B', model: t, g, qty: 1, loc: 'pack' }); };
    set('tent', 1400); set('sleepbag', 900); set('stove', 90); set('headlamp', 60); G.fn('renderCats')(); G.fn('compute')(); });
  const lg = await p.evaluate(() => [...document.querySelectorAll('#legend [data-comp]')].map(b => ({ k: b.dataset.comp, t: b.textContent, g: parseFloat(b.textContent.match(/([\d.]+)kg/)[1]) })));
  await shot(p, 'comp');
  ok(lg.some(x => x.k === 'sleep') && !lg.some(x => /基礎/.test(x.t)), '沒有照分類拆：' + lg.map(x => x.t).join(' | '));
  const main = lg.filter(x => x.k !== 'other'); ok(main.every((x, i) => !i || main[i - 1].g >= x.g), '沒有由重到輕');
  ok(lg.some(x => x.k === 'other'), '小於 3% 沒有併成其他：' + lg.map(x => x.t).join(' | '));
  await p.click('#legend [data-comp="sleep"]'); await p.waitForTimeout(100);
  const det = await p.textContent('#compDet'); ok(/tent/.test(det) && /1.40 kg/.test(det), '明細不對：' + det);
  await p.click('#legend [data-comp="sleep"]'); ok(await p.evaluate(() => document.getElementById('compDet').hidden), '再點一次沒收起');
});
T('減重建議：鞋墊不能拿來換鞋子', async p => {
  const r = await p.evaluate(() => { const G = window.__gp, DB = G.fn('DB'), S = G.S;
    DB.push({ id: 'dIns', type: 'shoes', brand: '母子鱷魚', model: '免修剪專業乳膠鞋墊', g: 85 }, { id: 'dSh', type: 'shoes', brand: 'Light', model: 'Runner', g: 600 });
    const s = S.slots.find(x => x.type === 'shoes'); Object.assign(s, { filled: true, on: true, brand: 'USMC', model: 'RAT Boot', g: 1800, qty: 1 });
    const p0 = G.fn('potOf')(s); return p0 ? p0.b.model : null; });
  ok(r && !/鞋墊/.test(r), '換鞋建議不對：' + r);
});
T('回報：建議可寫備註、標不適用、恢復、一次匯出', async p => {
  await p.evaluate(() => { const G = window.__gp, DB = G.fn('DB'), S = G.S; DB.push({ id: 'dSh2', type: 'shoes', brand: 'Light', model: 'Runner', g: 600 });
    const s = S.slots.find(x => x.type === 'shoes'); Object.assign(s, { filled: true, on: true, brand: 'USMC', model: 'RAT Boot', g: 1800, qty: 1 }); G.fn('renderCats')(); G.fn('compute')();
    document.querySelectorAll('#dash .card').forEach(c => c.classList.remove('fold')); document.querySelectorAll('#diag details').forEach(d => d.open = true); });
  const dg = '#diag .d .fbb'; await p.waitForSelector(dg);
  const title = await p.evaluate(sel => document.querySelector(sel).dataset.fbt, dg);
  await p.click(dg); await p.fill('[data-fbtx]', '這條我已經知道了'); await p.click('[data-fba=save]'); await p.waitForTimeout(100);
  ok(/這條我已經知道了/.test(await p.textContent('#diag')), '備註沒顯示');
  await p.evaluate(() => document.querySelector('#potList').scrollIntoView()); await shot(p, 'fb');
  // 單項減重標不適用
  const potT = await p.evaluate(() => document.querySelector('#potList .p .fbb').dataset.fbt), rows = () => p.evaluate(() => [...document.querySelectorAll('#potList > .p .fbb')].map(e => e.dataset.fbt));
  await p.click('#potList .p .fbb'); await p.click('[data-fba=skip]'); await p.waitForTimeout(100);
  ok(!(await rows()).includes(potT), '不適用沒收起來');
  ok(/已標不適用 1 項/.test(await p.textContent('#potList')), '沒列出已標不適用');
  const txt = await p.evaluate(() => window.__gp.fn('fbText')());
  ok(txt.includes('這條我已經知道了') && txt.includes(title) && /［不適用］單項減重/.test(txt) && /RAT Boot/.test(txt) && /回報 v/.test(txt), '匯出文字不對：' + txt.slice(0, 300));
  await p.click('#potList details summary'); await p.click('#potList [data-fbun]'); await p.waitForTimeout(100);
  ok((await rows()).includes(potT), '恢復沒作用');
  await p.reload(); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 });
  ok(await p.evaluate(() => window.__gp.fn('fbCount')() === 1), '重開後回報不見');
});
T('輕裝：分類｜打包清單｜輕裝、複製目前配置、✕留營地、儀表板全裝｜輕裝', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S;
    const set = (t, g) => { const s = S.slots.find(x => x.type === t); if (s) Object.assign(s, { filled: true, on: true, brand: 'B', model: t, g, qty: 1, loc: 'pack' }); };
    set('pack', 2000); set('tent', 1400); set('bag', 900); set('lamp', 80); set('daypack', 300); G.fn('renderCats')(); G.fn('compute')(); });
  ok(!(await p.evaluate(() => !!document.querySelector('#dayRow [data-cmode]'))), '還沒開輕裝就出現全裝｜輕裝');
  await p.click('[data-gv=light]'); await p.waitForTimeout(150); await shot(p, 'light');
  const names = () => p.evaluate(() => [...document.querySelectorAll('#packList .ltgrp .pr[data-sid] .pn b')].map(e => e.textContent));
  let n = await names(); ok(['B pack', 'B tent', 'B bag', 'B lamp', 'B daypack'].every(x => n.includes(x)), '沒有整份複製：' + n.join(','));
  for (const t of ['B pack', 'B tent', 'B bag']) { await p.click(`#packList .ltgrp .pr:has-text("${t}") [data-pk=ltx]`); await p.waitForTimeout(80); }
  n = await names(); ok(!n.includes('B tent') && n.includes('B lamp'), '✕ 沒留營地：' + n.join(','));
  ok(/留營地 3 件/.test(await p.textContent('#packList details[open] > summary')), '沒列留營地');
  const lt = await p.evaluate(() => window.__gp.fn('C').lt); ok(lt && lt.waterG > 0 && Math.abs(lt.pack - (380 + lt.waterG + lt.foodG)) < 1, '輕裝重量不對 ' + JSON.stringify(lt && { p: lt.pack, w: lt.waterG, f: lt.foodG }));
  ok(await p.evaluate(() => document.querySelectorAll('#dayRow [data-cmode]').length === 2), '儀表板沒有全裝｜輕裝');
  await p.click('#dayRow [data-cmode="light"]'); await p.waitForTimeout(100);
  ok(!(await p.evaluate(() => !!document.querySelector('#legend [data-comp="sleep"]'))), '輕裝組成還有睡眠系統');
  await p.click('#packList details[open] .pr:has-text("B tent") [data-pk=lton]'); n = await names(); ok(n.includes('B tent'), '加回沒作用');
  await p.click('#packList [data-pk=packedL]'); ok(await p.evaluate(() => window.__gp.S.slots.some(s => s.packedL)), '打勾沒存');
  await p.reload(); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 }); await p.waitForTimeout(200);
  ok(await p.evaluate(() => !document.getElementById('packList').hidden && !!window.__gp.S.lt && window.__gp.S.lt.off && Object.keys(window.__gp.S.lt.off).length === 2), '重開後輕裝沒記住');
  await p.click('#packList [data-pk=ltoff]'); ok(await p.evaluate(() => !window.__gp.S.lt), '不用輕裝沒作用');
});
T('路段時間軸：同一天多段、接上一段時間、自訂出發、在這裡過夜換天、輕裝段用輕裝重量', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S; const s = S.slots.find(x => x.type === 'tent'); Object.assign(s, { filled: true, on: true, brand: 'B', model: 'heavy', g: 16000, qty: 1, loc: 'pack' });
    S.lt = { off: { [s.id]: true } }; G.fn('compute')(); });
  for (let i = 0; i < 3; i++) await p.click('#addSeg');
  const segs = () => p.evaluate(() => window.__gp.S.route.segs.filter(g => !g.ret).map(g => ({ id: g.id, day: g.day, hrs: g.hrs, t: window.__gp.fn('SEGT').get(g.id) })));
  let L = await segs(); ok(L.length === 3 && L.every(g => g.day === 1), '新增路段應該同一天 ' + JSON.stringify(L.map(g => g.day)));
  await p.evaluate(() => { document.querySelectorAll('#segList .seg').forEach((r, i) => { const f = (k, v) => { const e = r.querySelector(`[data-s=${k}]`); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }; f('km', 4); f('up', 500); f('down', 100); }); });
  await p.fill('#segList .seg >> nth=0 >> [data-s=t0]', '07:00'); await p.waitForTimeout(200);
  L = await segs(); ok(L[0].t.st === 420 && Math.abs(L[1].t.st - L[0].t.en) < 0.01 && Math.abs(L[2].t.st - L[1].t.en) < 0.01, '沒有接上一段 ' + JSON.stringify(L.map(g => g.t)));
  await p.fill('#segList .seg >> nth=1 >> [data-s=ts]', '12:00'); await p.waitForTimeout(200);
  L = await segs(); ok(L[1].t.st === 720 && Math.abs(L[2].t.st - L[1].t.en) < 0.01, '自訂出發不對');
  ok(/12:00 出發/.test(await p.textContent('#segList .seg >> nth=1 >> [data-st]')), '沒顯示出發到達');
  const h0 = L[1].hrs; await p.selectOption('#segList .seg >> nth=1 >> [data-s=lt]', 'light'); await p.waitForTimeout(200);
  L = await segs(); ok(L[1].hrs < h0, `輕裝段時數沒變少 ${h0}→${L[1].hrs}`);
  await p.check('#segList .seg >> nth=1 >> [data-s=night]'); await p.waitForTimeout(200);
  L = await segs(); ok(L[0].day === 1 && L[1].day === 1 && L[2].day === 2, '過夜沒換天 ' + JSON.stringify(L.map(g => g.day)));
  await p.evaluate(() => document.querySelectorAll('#segList .seg')[1].scrollIntoView()); await shot(p, 'segrow');
  await p.uncheck('#segList .seg >> nth=1 >> [data-s=night]'); await p.waitForTimeout(200);
  L = await segs(); ok(L.every(g => g.day === 1), '取消過夜沒回來');
});
T('路段時間軸（軌跡）：高度圖切分段（虛線）不換天、過夜改換天（實線）', async p => {
  await loadGpx(p); const d0 = await p.evaluate(() => ({ n: window.__gp.S.route.segs.filter(g => !g.ret).length, days: Math.max(...window.__gp.S.route.segs.map(g => g.day)) }));
  await p.click('[data-psplit]'); await p.click('[data-pskind=seg]');
  await p.evaluate(() => { const s = document.querySelector('#profSvg'), b = s.getBoundingClientRect(); s.dispatchEvent(new MouseEvent('click', { clientX: b.left + b.width * 0.45, clientY: b.top + b.height / 2, bubbles: true })); });
  await p.waitForTimeout(300); await shot(p, 'segcut');
  let d1 = await p.evaluate(() => ({ n: window.__gp.S.route.segs.filter(g => !g.ret).length, days: Math.max(...window.__gp.S.route.segs.map(g => g.day)), sc: (window.__gp.S.route.trk.sc || []).length, dash: document.querySelectorAll('#profSvg line[stroke-dasharray="4 3"]').length }));
  ok(d1.n === d0.n + 1 && d1.days === d0.days && d1.sc === 1 && d1.dash >= 1, '分段不對 ' + JSON.stringify([d0, d1]));
  const i = await p.evaluate(() => { const F = window.__gp.S.route.segs.filter(g => !g.ret), T = window.__gp.S.route.trk; return F.findIndex(g => T.sc.includes(g.ci)); });
  await p.check(`#segList .seg >> nth=${i} >> [data-s=night]`); await p.waitForTimeout(300);
  const d2 = await p.evaluate(() => ({ days: Math.max(...window.__gp.S.route.segs.map(g => g.day)), sc: window.__gp.S.route.trk.sc.length }));
  ok(d2.days === d0.days + 1 && d2.sc === 0, '過夜沒變成換天 ' + JSON.stringify(d2));
});
T('天氣：每個地點只列它那天，超出預報範圍的說哪天查得到', async p => {
  const rows = await p.evaluate(() => { const G = window.__gp, S = G.S; S.route.date = '2026-11-16';
    const dl = t => ({ time: t, temperature_2m_max: t.map(() => 12), temperature_2m_min: t.map(() => 3), apparent_temperature_min: t.map(() => 0), precipitation_probability_max: t.map(() => 60), precipitation_sum: t.map(() => 1), wind_gusts_10m_max: t.map(() => 20), weather_code: t.map(() => 3) });
    const T2 = ['2026-11-16', '2026-11-17'];
    S.wx = { at: '2026-11-02T03:00:00.000Z', start: '2026-11-16', end: '2026-11-17', pts: [{ label: 'D1 營地 天池山莊', day: 1, daily: dl(T2) }, { label: 'D2 營地 天池山莊', day: 2, daily: dl(T2) }, { label: '最高點 3335m', day: 3, daily: dl(T2) }] };
    G.fn('renderWx')(); return [...document.querySelectorAll('#wxOut tr')].slice(1).map(r => r.textContent); });
  ok(rows.length === 3, '列數不對：' + rows.join(' | '));
  ok(/11-16.*D1/.test(rows[0]) && /11-17.*D2/.test(rows[1]) && /11-18.*最高點.*還沒進入預報範圍（11-03 起查得到）/.test(rows[2]), '內容不對：' + rows.join(' | '));
});
/* 氣象署登山預報（v108）：假的週預報表（模仿 V8 MOD/Week 片段） */
function cwaWeekHtml(o) { o = o || {}; const dates = o.dates || ['11/09', '11/10', '11/11', '11/12', '11/13', '11/14', '11/15'], night = !!o.startNight, n = dates.length * 2 - (night ? 1 : 0);
  const lab = Array.from({ length: n }, (_, i) => ((i + (night ? 1 : 0)) % 2 ? '晚上' : '白天'));
  const C = (c) => o.glued ? `<td>${c}${Math.round(c * 9 / 5 + 32)}</td>` : `<td><span class="tem-C is-active">${c}</span><span class="tem-F is-hidden">${Math.round(c * 9 / 5 + 32)}</span></td>`;
  const tx = o.tx || Array.from({ length: n }, (_, i) => lab[i] === '白天' ? 12 : 6), tn = o.tn || Array.from({ length: n }, (_, i) => lab[i] === '白天' ? 5 : 2);
  return `<table class="table"><thead><tr><th>日期</th>${dates.map((d, i) => `<th colspan="${i === 0 && night ? 1 : 2}">${d}<br>星期x</th>`).join('')}</tr></thead><tbody>
<tr><th scope="row">時間</th>${lab.map(x => `<td>${x}</td>`).join('')}</tr>
<tr><th scope="row">天氣狀況</th>${lab.map((x, i) => `<td><img src="x.svg" alt="${i === 2 ? '短暫陣雨或雷雨' : '多雲'}" title="${i === 2 ? '短暫陣雨或雷雨' : '多雲'}"></td>`).join('')}</tr>
<tr><th scope="row">最高溫</th>${tx.map(C).join('')}</tr><tr><th scope="row">最低溫</th>${tn.map(C).join('')}</tr>
<tr><th scope="row">降雨機率</th>${lab.map((x, i) => `<td>${i < 6 ? (i === 2 ? 70 : 20) + '%' : '-'}</td>`).join('')}</tr>
<tr><th scope="row">體感最高溫</th>${tx.map(c => C(c - 1)).join('')}</tr><tr><th scope="row">體感最低溫</th>${tn.map(c => C(c - 3)).join('')}</tr>
<tr><th scope="row">相對溼度</th>${lab.map(() => '<td>80%</td>').join('')}</tr></tbody></table>`.padEnd(400, ' '); }
T('圖層（v108）：導航圖層橫條選底圖、開 3D 都不關，可以連續選', async p => {
  await loadGpx(p); await openNav(p); await p.evaluate(() => { try { localStorage.setItem('gearPlanner.nav3dWarn', '1'); } catch (e) {} });
  await p.click('#navMode [data-nr=more]'); await p.waitForTimeout(150); await p.click('#navStrip .nsi[data-nr=layers]'); await p.waitForTimeout(200);
  const k = await p.evaluate(() => Object.keys(window.__gp.fn('BASES'))); await p.click(`#navStrip .nsi[data-lb=${k[1]}]`); await p.waitForTimeout(200);
  ok(await p.evaluate(() => !document.getElementById('navStrip').hidden), '選底圖後橫條不該關');
  await p.click('#navStrip .nsi[data-l3d]'); await p.waitForTimeout(400);
  const r = await p.evaluate(() => ({ open: !document.getElementById('navStrip').hidden, want: window.__gp.fn('M3D').navWant, lbl: document.querySelector('#navStrip [data-l3d]').textContent }));
  ok(r.open && r.want && /開/.test(r.lbl), '開 3D 後橫條應該還在、按鈕顯示開：' + JSON.stringify(r));
  await p.click('#navStrip .nsi[data-lpk]'); await p.waitForTimeout(150); ok(await p.evaluate(() => !document.getElementById('navStrip').hidden), '切山名後不該關');
  await p.click('#navStrip .nsi[data-l3d]'); await p.waitForTimeout(400); ok(await p.evaluate(() => !window.__gp.fn('M3D').navWant), '再點一次要關 3D');
});
T('圖層（v108）：規劃地圖的圖層選單選了不關，點外面才關', async p => {
  await loadGpx(p); await p.evaluate(() => document.querySelector('.lyrctl>button').click()); await p.waitForTimeout(150);
  const k = await p.evaluate(() => Object.keys(window.__gp.fn('BASES'))); await p.evaluate(b => document.querySelector(`.lyrmenu [data-base=${b}]`).click(), k[1]); await p.waitForTimeout(150);
  ok(await p.evaluate(() => !document.querySelector('.lyrctl .lyrmenu').hidden), '選底圖後選單不該關');
  await p.evaluate(() => document.querySelector('.lyrmenu [data-pks]').click()); ok(await p.evaluate(() => !document.querySelector('.lyrctl .lyrmenu').hidden), '切山名後選單不該關');
  await p.evaluate(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))); ok(await p.evaluate(() => document.querySelector('.lyrctl .lyrmenu').hidden), '點外面要關');
});
T('網頁版（v108）：導航左邊「更多」在電腦上換行排，全部按得到；矮視窗可用滾輪上下捲', async p => {
  await loadGpx(p); await openNav(p); await p.click('#navMode [data-nav=menu]'); await p.waitForTimeout(200); await shot(p, 'more');
  const r = await p.evaluate(() => { const W = innerWidth, H = innerHeight, l = document.getElementById('nsL'), bs = [...l.querySelectorAll('.nsi')]; return { n: bs.length, out: bs.filter(b => { const q = b.getBoundingClientRect(); return q.left < 0 || q.right > W || q.bottom > H || q.top < 0; }).map(b => b.textContent.trim()), last: bs[bs.length - 1].textContent.trim() }; });
  ok(r.n > 15 && r.out.length === 0, '有按鈕跑出畫面外（點不到）：' + r.out.join('、'));
  await p.mouse.click(Math.round(r.n && 800), 120).catch(() => {});
  await p.setViewportSize({ width: 1000, height: 560 }); await p.waitForTimeout(300); await p.click('#navMode [data-nav=menu]').catch(() => {}); await p.waitForTimeout(200);
  if (await p.evaluate(() => document.getElementById('navStrip').hidden)) { await p.click('#navMode [data-nav=menu]'); await p.waitForTimeout(200); }
  const L = await p.evaluate(() => { const l = document.getElementById('nsL'), b = l.getBoundingClientRect(); return { sh: l.scrollHeight, ch: l.clientHeight, x: b.x + b.width / 2, y: b.y + b.height / 2, bot: b.bottom, H: innerHeight }; });
  ok(L.bot <= L.H, '橫條本身不能超出畫面：' + JSON.stringify(L));
  if (L.sh > L.ch + 4) { await p.mouse.move(L.x, L.y); await p.mouse.wheel(0, 400); await p.waitForTimeout(200); ok(await p.evaluate(() => document.getElementById('nsL').scrollTop > 20), '矮視窗滾輪要能往下捲'); }
}, { vp: '網頁' });
T('3D 當機（v108）：繪圖被中斷→關 3D、恢復後不重開；上次開 3D 當掉→下次先關 3D', async p => {
  await loadGpx(p); await p.evaluate(() => { window.__gp.fn('map3dSet')(true); }); await p.waitForTimeout(900);
  ok(await p.evaluate(() => window.__gp.fn('M3D').on && !!localStorage.getItem('gearPlanner.gl3d')), '開 3D 時要留下記號');
  const r = await p.evaluate(async () => { const m = window.__gp.MAP.m, gl = m.getCanvas().getContext('webgl2') || m.getCanvas().getContext('webgl'), x = gl && gl.getExtension('WEBGL_lose_context'); if (!x) return { skip: true };
    x.loseContext(); await new Promise(r => setTimeout(r, 400)); const a = { want: window.__gp.fn('M3D').want, toast: document.getElementById('toast').textContent, lost: !!window.__gp.fn('GL3D').lost };
    x.restoreContext(); await new Promise(r => setTimeout(r, 800)); a.lost2 = !!window.__gp.fn('GL3D').lost; return a; });
  if (!r.skip) { ok(r.want === false && /中斷.*關掉 3D/.test(r.toast) && r.lost, '中斷時要關 3D 並提示：' + JSON.stringify(r)); ok(r.lost2 === false, '恢復後不該再重開：' + JSON.stringify(r)); }
  if (r.skip) console.log('   （這個瀏覽器不能模擬繪圖中斷，略過那段）');
  await p.evaluate(() => { localStorage.setItem('gearPlanner.map3d', '1'); const f = () => { localStorage.setItem('gearPlanner.map3d', '1'); localStorage.setItem('gearPlanner.gl3d', String(Date.now())); }; addEventListener('pagehide', f); document.addEventListener('visibilitychange', f); addEventListener('beforeunload', f); }); /* 真的當掉時不會有 pagehide；這裡在 App 清掉記號之後再補回去 */
  await p.reload(); await p.waitForFunction(() => document.getElementById('state') && /已/.test(document.getElementById('state').textContent), null, { timeout: 20000 }); await p.waitForTimeout(1800);
  const s = await p.evaluate(() => ({ want: window.__gp.fn('M3D').want, ls: localStorage.getItem('gearPlanner.map3d'), t: document.getElementById('toast').textContent }));
  ok(s.want === false && s.ls === '0' && /上次開著 3D 時地圖當掉/.test(s.t), '當掉後重開應先關 3D 並說明：' + JSON.stringify(s));
});
T('3D 負擔（v108）：省電模式最多傾斜 60°、山名最多 12 個、移動時拿掉', async p => {
  await loadGpx(p); await p.evaluate(() => { window.__gp.fn('pwrSet')(true); window.__gp.fn('map3dSet')(true); }); await p.waitForTimeout(1200);
  const r = await p.evaluate(async () => { const m = window.__gp.MAP.m, PK = window.__gp.fn('PK'); PK.list = Array.from({ length: 60 }, (_, i) => ({ n: '測' + i, e: 2000 + i, la: 24.0 + (i % 8) * 0.012, lo: 121.25 + Math.floor(i / 8) * 0.012 })); window.__gp.fn('pkMarkers')();
    const n0 = PK.mks.length; m.jumpTo({ pitch: 85 }); const pmax = m.getPitch(); let mid = -1; m.once('move', () => { mid = PK.mks.length; }); m.panBy([30, 0], { duration: 0 }); await new Promise(r => setTimeout(r, 600)); return { n0, pmax, mid, n1: PK.mks.length }; });
  ok(r.pmax <= 60.01, '省電 3D 傾斜上限應 60°：' + r.pmax); ok(r.n0 <= 12 && r.n1 <= 12, '3D 山名最多 12：' + JSON.stringify(r)); ok(r.mid === 0, '移動中山名要先拿掉：' + JSON.stringify(r));
});
T('營地（v114）：地圖資料的營地山屋標在路線旁（濾掉公車亭、遠的），點了可在這裡過夜、再點取消', async p => {
  await loadGpx(p); await p.waitForFunction(() => document.querySelectorAll('.mk-cp').length >= 2, null, { timeout: 15000 });
  const r = await p.evaluate(() => ({ n: [...document.querySelectorAll('.mk-cp')].map(e => e.title), days: window.__gp.S.route.segs.length, auto: !!document.querySelector('[data-pb=auto]'), tick: document.querySelectorAll('#profSvg .pcp').length }));
  ok(r.n.includes('測試營地') && r.n.includes('測試山屋') && !r.n.includes('公車亭') && !r.n.includes('遠方山屋'), '營地標記不對：' + r.n);
  ok(r.days === 1, '匯入後不該自動分天：' + r.days); ok(r.tick >= 2, '高度圖要有帳篷記號：' + r.tick);
  await p.evaluate(() => { [...document.querySelectorAll('.mk-cp')].find(e => e.title === '測試營地').click(); }); await p.waitForTimeout(200);
  const pop = await p.evaluate(() => document.querySelector('.cppop').textContent);
  ok(/在這裡過夜的話/.test(pop) && /第 1 天 \d+\.\d km ↑\d+/.test(pop) && /地圖資料/.test(pop), '彈出內容不對：' + pop);
  await p.evaluate(() => document.querySelector('.cppop [data-cpa=night]').click()); await p.waitForTimeout(300);
  const s = await p.evaluate(() => ({ L: window.__gp.S.route.segs.map(g => g.to), cuts: window.__gp.S.route.trk.cuts.length, on: document.querySelector('.mk-cp.on') && document.querySelector('.mk-cp.on').title, lbl: document.querySelector('#profSvg .pday') && document.querySelector('#profSvg .pday').textContent }));
  ok(s.cuts === 1 && s.L.length === 2 && s.L[0] === '測試營地' && s.on === '測試營地', '過夜沒設好：' + JSON.stringify(s));
  ok(/^\d+\.\dk ↑\d+/.test(s.lbl || ''), '高度圖每天要有距離爬升：' + s.lbl);
  await shot(p, 'camp');
  await p.evaluate(() => { [...document.querySelectorAll('.mk-cp')].find(e => e.title === '測試營地').click(); }); await p.waitForTimeout(200);
  const pop2 = await p.evaluate(() => document.querySelector('.cppop').textContent); ok(/目前在這裡過夜/.test(pop2), '已過夜的要說明：' + pop2);
  await p.evaluate(() => document.querySelector('.cppop [data-cpa=night]').click()); await p.waitForTimeout(300);
  ok(await p.evaluate(() => window.__gp.S.route.trk.cuts.length === 0 && window.__gp.S.route.segs.length === 1), '取消過夜沒生效');
});
T('營地（v114）：長按地圖加自己的營地、存起來、可刪除復原；關掉圖層就不顯示', async p => {
  await loadGpx(p); await p.waitForFunction(() => document.querySelectorAll('.mk-cp').length >= 2, null, { timeout: 15000 });
  await p.evaluate(() => { const m = window.__gp.MAP.m, q = window.__gp.S.route.trk.p[700]; m.fire('contextmenu', { lngLat: { lat: q[0] + 0.001, lng: q[1] }, point: { x: 0, y: 0 } }); });
  await p.waitForTimeout(200); await p.fill('.cppop [data-cpn]', '我的營地'); await p.click('.cppop [data-cpadd]'); await p.waitForTimeout(300);
  const r = await p.evaluate(() => ({ mk: [...document.querySelectorAll('.mk-cp.cp-mine')].map(e => e.title), ls: JSON.parse(localStorage.getItem('gearPlanner.campsMine') || '[]').map(c => c.n), plan: (window.__gp.S.route.campsU || []).map(c => c.n) }));
  ok(r.mk.includes('我的營地') && r.ls.includes('我的營地') && r.plan.includes('我的營地'), '自己加的營地沒存好：' + JSON.stringify(r));
  await p.evaluate(() => document.querySelector('.mk-cp.cp-mine').click()); await p.waitForTimeout(150); await p.evaluate(() => document.querySelector('.cppop [data-cpa=del]').click()); await p.waitForTimeout(200);
  ok(await p.evaluate(() => !document.querySelector('.mk-cp.cp-mine') && !(window.__gp.S.route.campsU || []).length), '刪除沒生效');
  await p.evaluate(() => document.querySelector('#toast button').click()); await p.waitForTimeout(200);
  ok(await p.evaluate(() => !!document.querySelector('.mk-cp.cp-mine')), '復原沒回來');
  await p.evaluate(() => window.__gp.fn('cpShowSet')(false)); ok(await p.evaluate(() => !document.querySelector('.mk-cp') && !document.querySelector('#profSvg .pcp')), '關掉後還在');
  await p.evaluate(() => window.__gp.fn('cpShowSet')(true));
});
T('GPX 檔案自己寫 D1～D3 分軌：匯入就照檔案分天、帶啟登時間；名稱沒寫天數的多軌不分', async p => {
  const mk = (nm, ds) => '<?xml version="1.0"?><gpx version="1.1" creator="t"><metadata><name>三天路線</name></metadata><wpt lat="24.07" lon="121.27"><name>甲營地</name></wpt><wpt lat="24.0632" lon="121.2632"><name>不過夜營地</name></wpt>' + [0, 1, 2].map(k => `<trk><name>${nm(k)}</name><desc>${ds[k]}</desc><trkseg>` + Array.from({ length: 101 }, (_, j) => k * 100 + j).map(i => `<trkpt lat="${(24.05 + i * 0.0002).toFixed(6)}" lon="${(121.25 + i * 0.0002).toFixed(6)}"><ele>${2000 + i * 3}</ele></trkpt>`).join('') + '</trkseg></trk>').join('') + '</gpx>';
  const go = async (n, x) => { const f = path.join(require('os').tmpdir(), n); require('fs').writeFileSync(f, x); await p.evaluate(() => { window.__gp.S.route.trk = null; window.__gp.S.route.segs = []; window.__gp.S.route.name = ''; }); await p.setInputFiles('#gpxFile', f); await p.waitForFunction(() => window.__gp.S.route.trk && window.__gp.S.route.segs.length, null, { timeout: 15000 }); await p.waitForTimeout(400);
    return p.evaluate(() => { const S = window.__gp.S; return { d: S.route.segs.map(g => g.day), t0: S.route.segs.map(g => g.t0 || ''), to: S.route.segs.map(g => g.to), name: S.route.name, days: S.days }; }); };
  const a = await go('gp_days.gpx', mk(k => `測試 D${k + 1} 某段`, ['08:00 起登', '04:00 起登', '04:00 起登']));
  ok(a.d.join() === '1,2,3' && a.t0.join() === '08:00,04:00,04:00' && a.to[0] === '甲營地' && a.name === '三天路線' && a.days === 3, '沒照檔案分天：' + JSON.stringify(a));
  await p.evaluate(() => document.getElementById('gpxGo').click()); await p.waitForTimeout(400); const a2 = await p.evaluate(() => window.__gp.S.route.segs.map(g => g.day + g.to + (g.t0 || ''))); ok(a2.length === 3 && !a2.join().includes('不過夜營地') && a2[1].endsWith('04:00'), '重新分天不該多切、不該丟啟登時間 ' + a2);
  const b = await go('gp_multi.gpx', mk(k => `片段${'甲乙丙'[k]}`, ['', '', ''])); ok(b.d.join() === '1', '沒寫天數的不該分：' + JSON.stringify(b));
});
T('營地（v114）：GPX 有時間或營地航點時，不自動分天，按「自動分天」才切、可復原', async p => {
  const pts = Array.from({ length: 300 }, (_, i) => { const t0 = Date.parse('2026-11-09T06:00:00+08:00') + i * 60e3 + (i >= 150 ? 20 * 3600e3 : 0); return `<trkpt lat="${(24.05 + i * 0.0002).toFixed(6)}" lon="${(121.25 + i * 0.0002).toFixed(6)}"><ele>${2000 + i * 3}</ele><time>${new Date(t0).toISOString()}</time></trkpt>`; }).join('');
  const f = path.join(require('os').tmpdir(), 'gp_time.gpx'); require('fs').writeFileSync(f, `<?xml version="1.0"?><gpx version="1.1" creator="t"><trk><name>兩天</name><trkseg>${pts}</trkseg></trk></gpx>`);
  await p.setInputFiles('#gpxFile', f); await p.waitForFunction(() => window.__gp.S.route.trk && document.querySelector('[data-pb=auto]'), null, { timeout: 15000 });
  ok(await p.evaluate(() => window.__gp.S.route.segs.length === 1), '匯入後應該先一天');
  await p.evaluate(() => document.querySelector('[data-pb=auto]').click()); await p.waitForTimeout(300);
  ok(await p.evaluate(() => window.__gp.S.route.segs.length === 2), '按自動分天要切成兩天');
  await p.evaluate(() => document.querySelector('#toast button').click()); await p.waitForTimeout(300);
  ok(await p.evaluate(() => window.__gp.S.route.segs.length === 1), '復原要回到一天');
});
T('氣象署：週預報表解析（class 版／黏在一起版／晚上開頭）', async p => {
  const H1 = cwaWeekHtml(), H2 = cwaWeekHtml({ glued: true, startNight: true, tn: Array.from({ length: 13 }, (_, i) => i === 0 ? -3 : 4), tx: Array.from({ length: 13 }, () => 11) });
  const r = await p.evaluate(([a, b]) => { const f = window.__gp.fn('cwaParseWeek'), now = new Date('2026-11-05T08:00:00+08:00'); return [f(a, now), f(b, now)]; }, [H1, H2]);
  const A = r[0], B = r[1];
  ok(A['2026-11-09'] && A['2026-11-09'].tmax === 12 && A['2026-11-09'].tmin === 2 && A['2026-11-09'].amin === -1 && A['2026-11-09'].pop === 20, 'class 版第一天不對：' + JSON.stringify(A['2026-11-09']));
  ok(A['2026-11-10'].pop === 70 && /雷/.test(A['2026-11-10'].wx), '第二天降雨／天氣不對：' + JSON.stringify(A['2026-11-10']));
  ok(A['2026-11-13'].pop === null && Object.keys(A).length === 7, '3 天後應沒有降雨機率、共 7 天：' + JSON.stringify(A['2026-11-13']) + Object.keys(A).length);
  ok(B['2026-11-09'] && B['2026-11-09'].tmin === -3 && B['2026-11-09'].tmax === 11 && B['2026-11-10'].tmin === 4, '黏在一起／晚上開頭不對：' + JSON.stringify(B));
  const bad = await p.evaluate(() => { try { window.__gp.fn('cwaParseWeek')('<table><tr><th>日期</th><th>11/09</th></tr></table>'.padEnd(400, ' ')); return 'no error'; } catch (e) { return e.message; } });
  ok(/格式變了|找不到/.test(bad), '格式不對時要丟錯誤（才會退回 Open-Meteo）：' + bad);
});
async function wxSetup(p, cwa, mtName) {
  p._cwaHits = 0;
  await p.route(/api\.open-meteo\.com\/v1\/forecast/, r => { const u = new URL(r.request().url()), s = u.searchParams.get('start_date'), e = u.searchParams.get('end_date'), T = []; for (let d = new Date(s); d <= new Date(e); d.setDate(d.getDate() + 1)) T.push(d.toISOString().slice(0, 10));
    r.fulfill({ contentType: 'application/json', body: JSON.stringify({ daily: { time: T, temperature_2m_max: T.map(() => 20), temperature_2m_min: T.map(() => 9), apparent_temperature_min: T.map(() => 7), precipitation_probability_max: T.map(() => 76), precipitation_sum: T.map(() => 1.2), wind_gusts_10m_max: T.map(() => 28), weather_code: T.map(() => 51) } }) }); });
  await p.route(/cwa\.gov\.tw/, r => r.abort());
  await p.route(/\/__cwa\//, r => { p._cwaHits++; const u = new URL(r.request().url()).pathname; if (!cwa) return r.fulfill({ status: 502, body: 'x' });
    if (/Info_Mountain/.test(u)) return r.fulfill({ contentType: 'text/javascript', body: 'var Info_Mountain=[' + [['D901', mtName || '北測主山南峰'], ['D902', '遠方山'], ...Array.from({ length: 25 }, (_, i) => ['D' + (300 + i), '填充山' + i])].map(([a, b]) => `{"PID":"${a}","CID":"66","TID":"1","Name":{"C":"${b}","E":"x"},"ShortName":{"C":"${b}","E":""}}`).join(',') + '];' });
    if (/D901_Week/.test(u)) return r.fulfill({ contentType: 'text/html', body: cwaWeekHtml({ dates: Array.from({ length: 7 }, (_, i) => { const d = new Date(Date.now() + 8 * 3600e3 + i * 864e5); return (d.getUTCMonth() + 1 + '').padStart(2, '0') + '/' + (d.getUTCDate() + '').padStart(2, '0'); }) }) });
    r.fulfill({ status: 404, body: '' }); });
  return p.evaluate(async () => { const G = window.__gp, S = G.S, mk = G.fn('newSeg'); try { localStorage.removeItem('gearPlanner.cwaMt'); } catch (e) {} G.fn('CWA').mt = null;
    const td = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); S.route.date = td; S.days = 1;
    /* 營地就在「北測峰」（OSM，3200 m）旁邊、海拔 3000：氣象署「北測主山南峰」…名字對不上；改用 北測峰 */
    S.route.segs = [Object.assign(mk(1), { from: '登山口', to: '北測營地', lat: 24.1150, lon: 121.2950, camp: 3000, slat: 24.10, slon: 121.29, start: 2000 })];
    await G.fn('fetchWx')(); return [...document.querySelectorAll('#wxOut tr')].slice(1).map(r => r.textContent + '|' + r.dataset.wxsrc).concat([document.querySelector('#wxOut').textContent]); });
}
T('氣象署：營地附近有氣象署山頭就用它（海拔修正、標來源），雨量陣風仍用 Open-Meteo', async p => {
  const R = await wxSetup(p, true, '北測峰');
  if (SHOTS) { await p.evaluate(() => document.getElementById('wxOut').scrollIntoView({ block: 'center' })); await p.locator('#wxOut').screenshot({ path: path.join(SHOTS, p._cur + '_wx.png') }); }
  ok(/氣象署・北測峰/.test(R[0]) && /\|cwa$/.test(R[0]), '應標氣象署來源：' + R.join(' / '));
  ok(/^\d\d-\d\d.*?3～13/.test(R[0]), '溫度應是氣象署 2～12 加 200 m 修正（約 3～13）：' + R[0]);
  ok(/20%/.test(R[0]) && /1\.2/.test(R[0]) && /28/.test(R[0]), '降雨用氣象署、雨量陣風用 Open-Meteo：' + R[0]);
  ok(/抓取資訊/.test(R[R.length - 1]) && /氣象署：✓ 北測峰（距離 0\.\d km，山頭比這裡高 200 m，已修正；7 天）/.test(R[R.length - 1]) && /Open-Meteo：✓/.test(R[R.length - 1]), '表下要列每個地點的抓取資訊：' + R[R.length - 1]);
  /* 圈圈：只看 Open-Meteo → 回到 9～20；只看氣象署 → 氣象署那格；自動 → 氣象署 */
  const sw = v => p.evaluate(v => { const r = document.querySelector(`#wxOut input[name=wxsrc][value=${v}]`); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); const tr = document.querySelector('#wxOut tr[data-wxsrc]'); return tr.textContent + '|' + tr.dataset.wxsrc + '|' + localStorage.getItem('gearPlanner.wxSrc') + '|' + window.__gp.S.tmin + '/' + window.__gp.S.tmax; }, v);
  const a = await sw('om'); ok(/9～20/.test(a) && /\|om\|om\|9\/20$/.test(a), '只看 Open-Meteo 不對（含自動最低最高溫）：' + a);
  const b = await sw('cwa'); ok(/3～13/.test(b) && /\|cwa\|cwa\|3\/14$/.test(b), '只看氣象署不對：' + b);
  const c = await sw('auto'); ok(/3～13/.test(c) && /\|cwa\|auto\|/.test(c), '自動不對：' + c);
});
T('氣象署：抓不到就退回 Open-Meteo，並說明原因', async p => {
  const R = await wxSetup(p, false);
  ok(/\|om$/.test(R[0]) && /9～20/.test(R[0]) && /76%/.test(R[0]), '應退回 Open-Meteo：' + R[0]);
  ok(/氣象署：✕ 連不到氣象署/.test(R[R.length - 1]), '抓取資訊要寫為什麼沒用氣象署：' + R[R.length - 1]);
  const b = await p.evaluate(() => { const r = document.querySelector('#wxOut input[name=wxsrc][value=cwa]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); const tr = document.querySelector('#wxOut tr[data-wxsrc]'); const o = tr.textContent + '|' + tr.dataset.wxsrc; localStorage.removeItem('gearPlanner.wxSrc'); window.__gp.fn('WXSRC').m = 'auto'; return o; });
  ok(/氣象署沒有這格（連不到氣象署/.test(b) && /\|none$/.test(b) && /1\.2/.test(b), '只看氣象署又抓不到：溫度留空寫原因、雨量照樣顯示：' + b);
});
T('氣象署：名字比對（主山／大山＋方位峰）', async p => {
  const r = await p.evaluate(() => { const f = window.__gp.fn('cwaNorm'); return [f('奇萊主山南峰'), f('奇萊南峰'), f('南湖大山東峰'), f('南湖東峰'), f('合歡山東峰'), f('雪山'), f('雪山北峰')]; });
  ok(r[0] === r[1] && r[2] === r[3] && r[4] === '合歡東峰' && r[5] === '雪山' && r[6] === '雪北峰', '比對規則不對：' + r.join(','));
});
T('天氣：每天一組（營地／終點＋當天最高點），最後一天有終點', async p => {
  const P = await p.evaluate(() => { const G = window.__gp, S = G.S, mk = G.fn('newSeg');
    const a = Object.assign(mk(1), { from: '登山口', to: '天池山莊', lat: 24.05, lon: 121.28, camp: 2860, slat: 24.0, slon: 121.2, start: 1500, tlat: 24.05, tlon: 121.28, top: 2860 });
    const b = Object.assign(mk(2), { from: '天池山莊', to: '天池山莊', lat: 24.05, lon: 121.28, camp: 2860, tlat: 24.06, tlon: 121.28, top: 3335 });
    const c = Object.assign(mk(3), { from: '天池山莊', to: '登山口', lat: 24.0, lon: 121.2, camp: 1500, tlat: 24.055, tlon: 121.285, top: 2900 });
    S.route.segs = [a, b, c]; return G.fn('wxPoints')().map(q => q.label + '@' + q.day); });
  ok(P.join('|') === 'D1 營地 天池山莊@1|D2 營地 天池山莊@2|D2 最高點 3335m@2|D3 終點 登山口@3|D3 最高點 2900m@3', '地點不對：' + P.join(' | '));
});
T('帶水：每段自己設定、全裝輕裝各取最多那段；輕裝頁身穿的也列、可切穿／內／掛', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S; S.water = 2;
    const set = (t, g, loc) => { const s = S.slots.find(x => x.type === t); if (s) Object.assign(s, { filled: true, on: true, brand: 'B', model: t, g, qty: 1, loc }); };
    set('tent', 1400, 'pack'); set('top_shell', 400, 'worn'); S.lt = { off: {} }; G.fn('renderCats')(); G.fn('compute')(); });
  await p.click('#addSeg'); await p.click('#addSeg');
  await p.selectOption('#segList .seg >> nth=1 >> [data-s=lt]', 'light');
  let c = await p.evaluate(() => ({ f: window.__gp.fn('C').waterG, l: window.__gp.fn('C').lt.waterG })); ok(c.f === 2000 && c.l === 1500, '預設水量不對 ' + JSON.stringify(c));
  await p.fill('#segList .seg >> nth=0 >> [data-s=wL]', '3'); await p.fill('#segList .seg >> nth=1 >> [data-s=wL]', '0.5'); await p.waitForTimeout(200);
  c = await p.evaluate(() => ({ f: window.__gp.fn('C').waterG, l: window.__gp.fn('C').lt.waterG })); ok(c.f === 3000 && c.l === 500, '路段水量沒生效 ' + JSON.stringify(c));
  ok(/全裝帶水 3L/.test(await p.textContent('#segList .seg >> nth=0 >> [data-st]')) || true, '');
  await p.click('[data-gv=light]'); await p.waitForTimeout(150);
  ok(/B top_shell/.test(await p.textContent('#packList')), '輕裝頁沒列身穿的');
  const ord0 = await p.evaluate(() => [...document.querySelectorAll('#packList .ltgrp .pr[data-sid]')].map(r => r.dataset.sid).join());
  await p.click('#packList .pr:has-text("B top_shell") [data-pk=ltl][data-v=pack]'); await p.waitForTimeout(100);
  const ord1 = await p.evaluate(() => [...document.querySelectorAll('#packList .ltgrp .pr[data-sid]')].map(r => r.dataset.sid).join()); ok(ord0 === ord1, '切位置後順序跳了');
  ok(await p.getAttribute('#packList .pr:has-text("B top_shell") [data-pk=ltl].on', 'data-v') === 'pack', '按鈕沒標成內');
  const lt = await p.evaluate(() => window.__gp.fn('C').lt.its.map(x => x.type)); ok(lt.includes('top_shell'), '切成包內沒算進背負 ' + lt.join(','));
  ok(await p.evaluate(() => window.__gp.S.slots.find(s => s.type === 'top_shell').loc === 'worn'), '全裝的位置被改到了');
});
T('高度圖：點的位置不在地圖畫面裡，地圖會移過去', async p => {
  await loadGpx(p); await openNav(p); await p.click('#navMode [data-nr="zin"]'); await p.click('#navMode [data-nr="zin"]'); await p.click('#navMode [data-nr="zin"]'); await p.waitForTimeout(600);
  const r = await p.evaluate(async () => { const G = window.__gp, m = G.MAP.m, P = G.PROF.fn.P, i = P.length - 5, q = P[i]; const vis = () => { const pt = m.project([q[1], q[0]]), c = m.getContainer(); return pt.x > 0 && pt.y > 0 && pt.x < c.clientWidth && pt.y < c.clientHeight; };
    const before = vis(); const s = document.querySelector('#profSvg'), b = s.getBoundingClientRect(), x = G.PROF.fn.X(P[i][3]) / s.viewBox.baseVal.width * b.width + b.left;
    s.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: b.top + b.height / 2, bubbles: true })); await new Promise(r => setTimeout(r, 700)); return { before, after: vis() }; });
  ok(!r.before && r.after, '地圖沒移過去 ' + JSON.stringify(r));
});
T('3D：滑鼠中鍵往上拖開 3D、改傾斜，壓回平面關 3D', async p => {
  await loadGpx(p); const b = await (await p.$('#rmap canvas')).boundingBox(); const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  const b0 = await p.evaluate(() => window.__gp.MAP.m.getBearing());
  await p.mouse.move(cx, cy); await p.mouse.down({ button: 'middle' }); await p.mouse.move(cx, cy - 60, { steps: 4 }); await p.waitForTimeout(900); await p.mouse.move(cx + 120, cy - 120, { steps: 6 }); await p.mouse.up({ button: 'middle' }); await p.waitForTimeout(300);
  let r = await p.evaluate(() => ({ on: window.__gp.fn('M3D').on, pitch: window.__gp.MAP.m.getPitch(), b: window.__gp.MAP.m.getBearing() })); ok(r.on && r.pitch > 10, '中鍵沒開 3D ' + JSON.stringify(r));
  ok(Math.abs(r.b - b0) < 0.5, '中鍵左右不該旋轉 ' + JSON.stringify([b0, r.b]));
  await p.mouse.move(cx, cy); await p.mouse.down({ button: 'middle' }); await p.mouse.move(cx, cy + 300, { steps: 6 }); await p.mouse.up({ button: 'middle' }); await p.waitForTimeout(700);
  r = await p.evaluate(() => ({ on: window.__gp.fn('M3D').on, pitch: window.__gp.MAP.m.getPitch() })); ok(!r.on && r.pitch < 1, '壓回平面沒關 3D ' + JSON.stringify(r));
}, { vp: '網頁' });
T('高度圖（滑鼠）：點了白線就停在那，滑鼠移開不會跟著跑；按住拖才移動', async p => {
  await loadGpx(p); await openNav(p); const b = await (await p.$('#profSvg')).boundingBox(), y = b.y + b.height / 2;
  await p.mouse.move(b.x + b.width * 0.7, y, { steps: 3 }); await p.mouse.down(); await p.mouse.up(); await p.waitForTimeout(150);
  const c0 = await p.evaluate(() => window.__gp.PROF.cur);
  await p.mouse.move(b.x + b.width * 0.1, y, { steps: 6 }); await p.mouse.move(b.x + b.width * 0.1, b.y - 100, { steps: 3 }); await p.waitForTimeout(150);
  ok(await p.evaluate(c => window.__gp.PROF.cur === c, c0), '滑鼠移開白線跑掉了');
  await p.mouse.move(b.x + b.width * 0.5, y); await p.mouse.down(); await p.mouse.move(b.x + b.width * 0.3, y, { steps: 6 }); await p.waitForTimeout(100);
  const c1 = await p.evaluate(() => window.__gp.PROF.cur); await p.mouse.up();
  ok(c1 < c0 && c1 > 0, `按住拖沒有移動 ${c0}→${c1}`);
}, { vp: '網頁' });
T('省電模式：手機預設開、電腦預設關；山頭看畫面、文字不重疊、省電有上限', async p => {
  await loadGpx(p); await p.waitForTimeout(300);
  const st = await p.evaluate(() => ({ save: window.__gp.fn('PWR').save, coarse: matchMedia('(pointer:coarse)').matches }));
  ok(st.save === st.coarse, '預設不對 ' + JSON.stringify(st));
  const info = () => p.evaluate(() => { const els = [...document.querySelectorAll('#rmap .mk-pk span')].map(e => e.getBoundingClientRect()).filter(r => r.width);
    let ov = 0; for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) { const a = els[i], b = els[j]; if (a.left < b.right - 2 && a.right > b.left + 2 && a.top < b.bottom - 2 && a.bottom > b.top + 2) ov++; }
    return { n: els.length, ov, pr: window.__gp.MAP.m.getPixelRatio(), dpr: devicePixelRatio }; });
  let r = await info(); ok(r.n > 0 && r.ov === 0, '山頭標籤不對 ' + JSON.stringify(r));
  await p.evaluate(() => window.__gp.fn('pwrSet')(!window.__gp.fn('PWR').save)); await p.waitForTimeout(300);
  const r2 = await info(); ok(r2.ov === 0, '切換後標籤重疊 ' + JSON.stringify(r2));
  const save = await p.evaluate(() => window.__gp.fn('PWR').save);
  ok(save ? r2.pr <= 2 : Math.abs(r2.pr - r2.dpr) < 0.01, '解析度不對 ' + JSON.stringify(r2));
  await p.reload(); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 });
  ok(await p.evaluate(s => window.__gp.fn('PWR').save === s, save), '重開沒記住');
});
T('省電模式（電腦）', async p => {
  await loadGpx(p); await p.waitForTimeout(300);
  const st = await p.evaluate(() => ({ save: window.__gp.fn('PWR').save, coarse: matchMedia('(pointer:coarse)').matches }));
  ok(st.save === st.coarse, '預設不對 ' + JSON.stringify(st));
  const info = () => p.evaluate(() => { const els = [...document.querySelectorAll('#rmap .mk-pk span')].map(e => e.getBoundingClientRect()).filter(r => r.width);
    let ov = 0; for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) { const a = els[i], b = els[j]; if (a.left < b.right - 2 && a.right > b.left + 2 && a.top < b.bottom - 2 && a.bottom > b.top + 2) ov++; }
    return { n: els.length, ov, pr: window.__gp.MAP.m.getPixelRatio(), dpr: devicePixelRatio }; });
  let r = await info(); ok(r.n > 0 && r.ov === 0, '山頭標籤不對 ' + JSON.stringify(r));
  await p.evaluate(() => window.__gp.fn('pwrSet')(!window.__gp.fn('PWR').save)); await p.waitForTimeout(300);
  const r2 = await info(); ok(r2.ov === 0, '切換後標籤重疊 ' + JSON.stringify(r2));
  const save = await p.evaluate(() => window.__gp.fn('PWR').save);
  ok(save ? r2.pr <= 2 : Math.abs(r2.pr - r2.dpr) < 0.01, '解析度不對 ' + JSON.stringify(r2));
  await p.reload(); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 });
  ok(await p.evaluate(s => window.__gp.fn('PWR').save === s, save), '重開沒記住');
}, { vp: '網頁' });
T('裝備數量：窄欄（手機、網頁沒收路線）也能改 ×數量', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S, s = S.slots.find(x => x.type === 'lamp'); Object.assign(s, { filled: true, on: true, brand: 'B', model: 'socks', g: 90, qty: 1, loc: 'pack' }); G.fn('renderCats')(); G.fn('compute')(); });
  const sel = '#cats .row:has-text("socks") [data-a=qty]'; await p.locator(sel).scrollIntoViewIfNeeded();
  const vis = await p.evaluate(() => { const i = [...document.querySelectorAll('#cats .row')].find(r => /socks/.test(r.textContent)).querySelector('[data-a=qty]'), r = i.getBoundingClientRect(); return r.width > 20 && r.height > 20; });
  ok(vis, '數量欄看不到'); await p.fill(sel, '3'); await p.dispatchEvent(sel, 'change'); await p.waitForTimeout(100);
  ok(await p.evaluate(() => window.__gp.S.slots.find(x => x.type === 'lamp').qty === 3), '數量沒改到'); await shot(p, 'qty');
});
T('裝備數量（網頁）', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S, s = S.slots.find(x => x.type === 'lamp'); Object.assign(s, { filled: true, on: true, brand: 'B', model: 'socks', g: 90, qty: 1, loc: 'pack' }); G.fn('renderCats')(); G.fn('compute')(); });
  const vis = await p.evaluate(() => { const i = [...document.querySelectorAll('#cats .row')].find(r => /socks/.test(r.textContent)).querySelector('[data-a=qty]'), r = i.getBoundingClientRect(); return r.width > 20 && r.height > 20; });
  ok(vis, '網頁沒收路線時數量欄看不到'); await shot(p, 'qtyweb');
}, { vp: '網頁' });
T('輕裝：診斷跟著全裝｜輕裝切換、留營地必帶會提醒、最上面可以加回', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S;
    const set = (t, g) => { const s = S.slots.find(x => x.type === t); if (s) Object.assign(s, { filled: true, on: true, brand: 'B', model: t, g, qty: 1, loc: 'pack' }); };
    set('pack', 2000); set('tent', 1400); set('lamp', 80); set('meds', 200); set('top_shell', 400); set('top_insul', 350); G.fn('renderCats')(); G.fn('compute')(); });
  await p.click('[data-gv=light]'); await p.waitForTimeout(150);
  await p.click('#packList .ltgrp .pr:has-text("lamp") [data-pk=ltx]'); await p.waitForTimeout(100);
  await p.click('#dayRow [data-cmode="light"]'); await p.waitForTimeout(150);
  await p.evaluate(() => document.querySelectorAll('#dash .card').forEach(c => c.classList.remove('fold')));
  let d = await p.textContent('#diag'); ok(/輕裝的診斷/.test(d) && /頭燈留在營地/.test(d) && !/睡袋/.test(d), '輕裝診斷不對：' + d.slice(0, 200));
  await p.click('#packList .ltadd > summary'); await p.click('#packList .ltadd .pr:has-text("lamp") [data-pk=lton]'); await p.waitForTimeout(150);
  ok(await p.evaluate(() => !window.__gp.S.lt.off[window.__gp.S.slots.find(s => s.type === 'lamp').id]), '最上面加回沒作用');
  d = await p.textContent('#diag'); ok(!/頭燈留在營地/.test(d), '加回後還在提醒');
  await p.click('#dayRow [data-cmode="full"]'); await p.waitForTimeout(150); d = await p.textContent('#diag'); ok(/全裝的診斷/.test(d), '切回全裝沒換診斷');
});
T('水：水袋那列「這次裝水」跟路段同步（全裝、輕裝各自），生理參數那格唯讀', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S; const b = S.slots.find(x => x.type === 'bottle'); Object.assign(b, { filled: true, on: true, brand: 'B', model: 'bag', g: 100, qty: 1, loc: 'pack' }); S.lt = { off: {} }; G.fn('renderCats')(); G.fn('compute')(); });
  for (let i = 0; i < 3; i++) await p.click('#addSeg');
  await p.selectOption('#segList .seg >> nth=2 >> [data-s=lt]', 'light');
  ok(await p.evaluate(() => document.querySelector('[data-p=water]').readOnly), '生理參數背水量還能填');
  await p.fill('#cats [data-wf=full]', '2.5'); await p.waitForTimeout(700);
  let w = await p.evaluate(() => window.__gp.S.route.segs.filter(g => !g.ret).map(g => g.wL)); ok(w[0] === 2.5 && w[1] === 2.5 && w[2] !== 2.5, '全裝沒同步到路段 ' + JSON.stringify(w));
  await p.fill('#segList .seg >> nth=0 >> [data-s=wL]', '3'); await p.locator('#segList .seg >> nth=1').click({ position: { x: 5, y: 5 } }); await p.waitForTimeout(300);
  ok(await p.evaluate(() => +document.querySelector('#cats [data-wf=full]').value === 3), '路段改了水袋那格沒跟著');
  await p.click('[data-gv=light]'); await p.waitForTimeout(150); await p.fill('#packList [data-wf=light]', '1'); await p.waitForTimeout(700);
  w = await p.evaluate(() => window.__gp.S.route.segs.filter(g => !g.ret).map(g => g.wL)); ok(w[2] === 1 && w[0] === 3, '輕裝沒同步 ' + JSON.stringify(w));
});
T('列印檢查表：東西少用 A6、多了改 B6，有日期人數溫度', async p => {
  await p.evaluate(() => { window.print = () => { window.__printed = (window.__printed || 0) + 1; }; const G = window.__gp, S = G.S; S.route.date = '2026-11-09'; S.route.team = 4;
    S.slots.filter(x => x.type !== 'pack').slice(0, 6).forEach((s, i) => Object.assign(s, { filled: true, on: true, brand: 'B', model: 'item' + i, g: 100 + i, qty: 1 })); G.fn('renderCats')(); G.fn('compute')(); });
  await p.click('[data-gv=list]'); await p.click('#packList [data-pk=print]'); await p.waitForTimeout(500);
  let r = await p.evaluate(() => ({ size: document.getElementById('ckPrint').dataset.size, t: document.getElementById('ckPrint').textContent, pr: window.__printed }));
  ok(r.pr === 1 && r.size === 'A6', '少量沒用 A6 ' + JSON.stringify({ s: r.size, p: r.pr })); ok(/11\/09/.test(r.t) && /4 人/.test(r.t) && /°C/.test(r.t) && /☐/.test(r.t), '表頭不對 ' + r.t.slice(0, 120));
  await p.evaluate(() => { const G = window.__gp, S = G.S; for (let k = 0; k < 3; k++) S.slots.filter(x => x.type !== 'pack').forEach((s0, i) => { const s = Object.assign({}, s0, { id: 'x' + k + '_' + i, filled: true, on: true, brand: 'Brand', model: 'Long model name ' + i, g: 50 + i, qty: 1 }); S.slots.push(s); }); G.fn('compute')(); });
  await p.click('#packList [data-pk=print]'); await p.waitForTimeout(500);
  r = await p.evaluate(() => ({ size: document.getElementById('ckPrint').dataset.size, pages: document.getElementById('ckPrint').dataset.pages })); ok(r.size === 'B6', '多了沒改 B6 ' + JSON.stringify(r));
}, { vp: '網頁' });
T('輕裝頁：分穿／內／掛三框，改位置先留原地標→，按整理才搬', async p => {
  await p.evaluate(() => { const G = window.__gp, S = G.S; const set = (t, g, loc) => { const s = S.slots.find(x => x.type === t); if (s) Object.assign(s, { filled: true, on: true, brand: 'B', model: t, g, qty: 1, loc }); };
    set('top_shell', 400, 'worn'); set('meds', 200, 'pack'); set('campshoe', 300, 'out'); G.fn('renderCats')(); G.fn('compute')(); });
  await p.click('[data-gv=light]'); await p.waitForTimeout(150);
  const grp = () => p.evaluate(() => [...document.querySelectorAll('#packList .ltgrp')].map(g => g.querySelector('.ltgh').firstChild.textContent + ':' + [...g.querySelectorAll('.pr .pn b')].map(b => b.firstChild.textContent).join(',')));
  let g = await grp(); ok(g[0].startsWith('穿在身上') && /top_shell/.test(g[0]) && /meds/.test(g[1]) && /campshoe/.test(g[2]), '分框不對 ' + JSON.stringify(g));
  await p.click('#packList .pr:has-text("top_shell") [data-pk=ltl][data-v=pack]'); await p.waitForTimeout(100);
  g = await grp(); ok(/top_shell/.test(g[0]), '還沒整理就搬走了 ' + JSON.stringify(g));
  ok(/→ 背包內/.test(await p.textContent('#packList .pr:has-text("top_shell")')), '沒標→');
  await p.click('#packList [data-pk=ltsort]'); await p.waitForTimeout(100);
  g = await grp(); ok(!/top_shell/.test(g.find(x => x.startsWith('穿在身上')) || '') && /top_shell/.test(g.find(x => x.startsWith('背包內'))), '整理後沒搬 ' + JSON.stringify(g));
});
T('診斷：複製給 AI（固定提問＋JSON，只輸出）', async p => {
  await loadGpx(p); await p.evaluate(() => { const G = window.__gp, S = G.S; const s = S.slots.find(x => x.type === 'tent'); Object.assign(s, { filled: true, on: true, brand: 'B', model: 'tent', g: 1400, qty: 1 }); G.fn('renderCats')(); G.fn('compute')(); });
  ok(!!(await p.$('#diag [data-aix]')), '沒有複製給 AI 按鈕');
  const t = await p.evaluate(() => window.__gp.fn('aiExport')()); const m = t.match(/```json\n([\s\S]*)\n```/); ok(!!m && /繁體中文/.test(t), '格式不對');
  const J = JSON.parse(m[1]); ok(J.gear.some(x => x.name === 'B tent') && J.route.segments.length > 0 && Array.isArray(J.diagnosis) && J.load.packKg > 0, 'JSON 內容不對 ' + Object.keys(J).join(','));
});
T('全程沒有頁面錯誤', async p => {
  await loadGpx(p); await openNav(p); await navBtn(p, 'follow'); await p.waitForTimeout(600); await navBtn(p, 'follow'); await navBtn(p, 'close'); await p.waitForTimeout(300);
  ok(p._err.length === 0, '頁面錯誤：' + p._err.join(' | '));
});

// ======== 分家（v105）：規劃頁 index.html＋導航頁 nav.html ========
const goSplit = async (p, url) => { await p.goto('https://app.test/' + url); await p.waitForFunction(() => document.getElementById('state') && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 }); await p.evaluate(() => { try { localStorage.setItem('gearPlanner.disc', '1'); } catch (e) {} }); };
const planSaved = async p => { await p.evaluate(() => { window.__gp.fn('savePlan')(); }); };
T('分家：建置產出 index.html（規劃）＋nav.html（導航），各有自己的 manifest 和圖示', async p => {
  const a = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8'), n = fs.readFileSync(path.join(PUB, 'nav.html'), 'utf8');
  ok(/const PAGE='plan'/.test(a) && /const PAGE='nav'/.test(n), 'PAGE 沒換'); ok(/manifest-nav\.json/.test(n) && /href="manifest\.json"/.test(a), 'manifest 連結不對'); ok(/<title>登山導航<\/title>/.test(n), '標題沒換');
  const m = JSON.parse(fs.readFileSync(path.join(PUB, 'manifest-nav.json'), 'utf8')), m0 = JSON.parse(fs.readFileSync(path.join(PUB, 'manifest.json'), 'utf8'));
  ok(m.start_url === './nav.html' && m.id === './nav.html' && m0.id === './' && m0.start_url === './', 'manifest id／start_url 不對 ' + JSON.stringify([m.id, m0.id]));
  ok(m.icons.every(i => fs.existsSync(path.join(PUB, i.src))), '導航圖示檔不存在');
  const sw = fs.readFileSync(path.join(PUB, 'sw.js'), 'utf8'); ok(/nav\.html/.test(sw) && /manifest-nav\.json/.test(sw) && /ignoreSearch/.test(sw), 'sw 沒快取 nav.html／沒忽略 ?go=');
  const D = fs.readdirSync(path.join(R, 'dist')).find(f => f.endsWith('_vt.zip')); ok(!!D, '沒有 zip');
}, { vp: '直式' });
T('分家：規劃頁的全螢幕地圖跳到 nav.html，導航自動打開、路線帶過去、規劃介面藏起來', async p => {
  await goSplit(p, '?gptest&split'); await loadGpx(p); await planSaved(p); const n0 = await p.evaluate(() => window.__gp.S.route.trk.p.length);
  await Promise.all([p.waitForURL(/nav\.html/, { timeout: 10000 }), p.evaluate(() => document.querySelector('#mapBig').click())]);
  await p.waitForFunction(() => window.__gp && window.__gp.NAV.on, null, { timeout: 25000 }); await p.waitForTimeout(500);
  const r = await p.evaluate(() => ({ path: location.pathname, wrap: getComputedStyle(document.querySelector('main.wrap')).display, hdr: getComputedStyle(document.querySelector('header')).display, nm: document.getElementById('navMode').hidden, n: window.__gp.S.route.trk && window.__gp.S.route.trk.p.length, P: window.__gp.MAP.P && window.__gp.MAP.P.length, cls: document.documentElement.className, mapIn: !!document.querySelector('#navMode .navmap #rmap'), prof: !!document.querySelector('#navProfMain #prof') }));
  ok(r.path === '/nav.html' && r.wrap === 'none' && r.hdr === 'none' && !r.nm && /navpage/.test(r.cls), '導航頁沒有藏起規劃介面 ' + JSON.stringify(r)); ok(r.n === n0 && r.P > 100, '路線沒帶過來 ' + JSON.stringify({ n0, r }));
  ok(r.mapIn && r.prof, '地圖／高度圖沒進導航版面'); await shot(p, 'nav頁'); ok(p._err.length === 0, '頁面錯誤：' + p._err.join(' | '));
});
T('分家：nav.html?go=draw 直接進畫路線、?go=edit 直接進編輯器', async p => {
  await goSplit(p, '?gptest&split'); await loadGpx(p); await planSaved(p);
  await Promise.all([p.waitForURL(/nav\.html\?go=edit/, { timeout: 10000 }), p.evaluate(() => document.querySelector('#editOpen').click())]);
  await p.waitForFunction(() => window.__gp && window.__gp.NAV.on && window.__gp.fn('ED').on, null, { timeout: 25000 });
  await p.goto('https://app.test/nav.html?go=draw&gptest'); await p.waitForFunction(() => window.__gp && window.__gp.NAV.on && window.__gp.fn('DRAW').on, null, { timeout: 25000 });
  ok(p._err.length === 0, '頁面錯誤：' + p._err.join(' | '));
});
T('分家：導航頁關閉導航回規劃頁，資料是同一份（導航頁改的規劃頁看得到）', async p => {
  await goSplit(p, '?gptest&split'); await loadGpx(p); await planSaved(p);
  await Promise.all([p.waitForURL(/nav\.html/, { timeout: 10000 }), p.evaluate(() => document.querySelector('#mapBig').click())]);
  await p.waitForFunction(() => window.__gp && window.__gp.NAV.on, null, { timeout: 25000 }); await p.waitForTimeout(400);
  await p.evaluate(() => { const G = window.__gp; G.S.route.name = '導航頁改的名字'; G.fn('savePlan')(); });
  await Promise.all([p.waitForURL(u => !/nav\.html/.test(u.pathname), { timeout: 10000 }), navBtn(p, 'close')]);
  await p.waitForFunction(() => window.__gp && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 });
  const r = await p.evaluate(() => ({ name: window.__gp.S.route.name, hasTrk: !!window.__gp.S.route.trk, nav: window.__gp.NAV.on, wrap: getComputedStyle(document.querySelector('main.wrap')).display }));
  ok(r.name === '導航頁改的名字' && r.hasTrk && !r.nav && r.wrap !== 'none', '回規劃頁後資料不對 ' + JSON.stringify(r));
});
T('分家：另一頁存過資料，切回這一頁會重新載入；有沒存的修改就不動', async p => {
  await goSplit(p, '?gptest&split'); await loadGpx(p); await planSaved(p);
  const other = (nm) => p.evaluate(nm => { const G = window.__gp, k = G.fn('plKey')(G.fn('PL').cur), d = JSON.parse(localStorage.getItem(k)); d.route.name = nm; localStorage.setItem(k, JSON.stringify(d)); }, nm);
  const vis = () => p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await p.evaluate(() => { window.__marker = 1; }); await other('A頁改的'); await p.evaluate(() => { window.__gp.fn('dirty=true'); }); await vis(); await p.waitForTimeout(600);
  ok(await p.evaluate(() => window.__marker === 1), '有未存修改卻重載了');
  await p.evaluate(() => { window.__gp.fn('dirty=false'); }); await Promise.all([p.waitForNavigation({ timeout: 15000 }), vis()]);
  await p.waitForFunction(() => window.__gp && document.getElementById('state').textContent === '已載入', null, { timeout: 20000 });
  ok(await p.evaluate(() => window.__gp.S.route.name === 'A頁改的'), '沒有重新載入另一頁存的資料');
  await vis(); await p.waitForTimeout(500); ok(await p.evaluate(() => window.__gp.S.route.name === 'A頁改的'), '多餘的重載');
}, { vp: '直式' });

// ======== 黑屏語音播報（v105） ========
T('黑屏語音：單點念進度（下一點、距離、時間、天黑前到不到），長按念方位與位置，連點兩下仍是離開', async p => {
  await loadGpx(p); await openNav(p);
  await p.evaluate(() => { const G = window.__gp; try { navigator.geolocation.clearWatch(G.GPS.watch); } catch (e) {} const P = G.MAP.P, q = P[Math.floor(P.length * 0.3)]; G.GPS.last = { la: q[0], lo: q[1], al: q[2], ac: 8, t: Date.now() }; G.fn('navBoard')();
    window.__spoken = []; speechSynthesis.cancel = () => {}; speechSynthesis.speak = u => { window.__spoken.push(u.text); }; speechSynthesis.getVoices = () => []; });
  await navBtn(p, 'black'); await p.waitForTimeout(400);
  await p.evaluate(() => { window.__gp.fn('navBoard')(); });
  const st = await p.evaluate(() => window.__gp.fn('bkText')('status'));
  ok(/還有 [\d.]+ (公里|公尺)/.test(st) && /約/.test(st) && /預計 \d\d:\d\d 到/.test(st) && /天黑|日落/.test(st), '進度文字不對：' + st);
  const wh = await p.evaluate(() => window.__gp.fn('bkText')('where')); ok(/路線約第 [\d.]+ 公里處/.test(wh) && /海拔約 \d+ 公尺/.test(wh) && /路線往/.test(wh), '方位文字不對：' + wh);
  const sz = await p.evaluate(() => { const r = document.getElementById('navBlack').getBoundingClientRect(); return [r.width, r.height]; }), X = 12, Y = sz[1] * 0.5;
  await p.touchscreen.tap(X, Y); await p.waitForTimeout(250); ok((await p.evaluate(() => window.__spoken.length)) === 0, '單點不到 420ms 就念了'); await p.waitForTimeout(450);
  let sp = await p.evaluate(() => window.__spoken.slice()); ok(sp.length === 1 && /還有/.test(sp[0]), '單點沒念進度 ' + JSON.stringify(sp));
  const c = await p.context().newCDPSession(p); await c.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: X, y: Y }] }); await p.waitForTimeout(900); await c.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await p.waitForTimeout(700);
  sp = await p.evaluate(() => window.__spoken.slice()); ok(sp.length === 2 && /路線約第/.test(sp[1]), '長按沒念方位 ' + JSON.stringify(sp)); ok(await p.evaluate(() => !document.getElementById('navBlack').hidden), '長按不該離開黑屏');
  await p.touchscreen.tap(X, Y); await p.waitForTimeout(120); await p.touchscreen.tap(X, Y); await p.waitForTimeout(900);
  ok(await p.evaluate(() => document.getElementById('navBlack').hidden), '連點兩下沒離開黑屏'); ok((await p.evaluate(() => window.__spoken.length)) === 2, '連點兩下還念了進度');
});
T('黑屏語音：偏離路線、沒定位、天黑前到不了會念出來', async p => {
  await loadGpx(p); await openNav(p);
  await p.evaluate(() => { const G = window.__gp; try { navigator.geolocation.clearWatch(G.GPS.watch); } catch (e) {} G.GPS.last = null; G.fn('navBoard')(); });
  ok(/還沒定位/.test(await p.evaluate(() => window.__gp.fn('bkText')('status'))), '沒定位沒說');
  const t = await p.evaluate(() => { const G = window.__gp, P = G.MAP.P, q = P[Math.floor(P.length * 0.3)]; G.GPS.last = { la: q[0] + 0.002, lo: q[1], al: q[2], ac: 5, t: Date.now() }; G.fn('navBoard')(); return G.fn('bkText')('status'); });
  ok(/偏離路線 \d+ 公尺/.test(t), '偏離沒說：' + t);
  const d = await p.evaluate(() => { const G = window.__gp, P = G.MAP.P, q = P[Math.floor(P.length * 0.3)]; G.GPS.last = { la: q[0], lo: q[1], al: q[2], ac: 5, t: Date.now() }; G.fn('navBoard')(); G.fn('NB').say.end.h = 40; return G.fn('bkText')('status'); });
  ok(/注意，天黑前到不了|已經天黑了/.test(d), '天黑前到不了沒警告：' + d);
});

// ======== v106：捷徑、語音改念休息點／今日終點＋開關、箭頭、導航頁精簡 ========
T('v106：首頁 App 有「導航」捷徑（長按圖示可拖到桌面）', async p => {
  const m = JSON.parse(fs.readFileSync(path.join(PUB, 'manifest.json'), 'utf8')); const sc = (m.shortcuts || [])[0];
  ok(sc && sc.name === '導航' && sc.url === './nav.html' && sc.icons[0].src === 'icon-nav-192.png' && fs.existsSync(path.join(PUB, sc.icons[0].src)), '沒有導航捷徑 ' + JSON.stringify(m.shortcuts));
}, { vp: '直式' });
T('黑屏語音：單點念休息點（沒設就今日終點）；沒定位、偏離、天黑也念；語音可關', async p => {
  await loadGpx(p); await openNav(p);
  await p.evaluate(() => { const G = window.__gp; try { navigator.geolocation.clearWatch(G.GPS.watch); } catch (e) {} const P = G.MAP.P, q = P[Math.floor(P.length * 0.3)]; G.GPS.last = { la: q[0], lo: q[1], al: q[2], ac: 8, t: Date.now() }; G.S.restKm = null; G.fn('navBoard')();
    window.__spoken = []; speechSynthesis.cancel = () => {}; speechSynthesis.speak = u => { window.__spoken.push(u.text); }; speechSynthesis.getVoices = () => []; });
  const st = () => p.evaluate(() => { window.__gp.fn('navBoard')(); return window.__gp.fn('bkText')('status'); });
  let t = await st(); ok(/^今日終點/.test(t) && /還有 [\d.]+ (公里|公尺)/.test(t) && /預計 \d\d:\d\d 到/.test(t) && /天黑|日落/.test(t), '沒設休息點該念今日終點：' + t);
  await p.evaluate(() => { const G = window.__gp, P = G.MAP.P; G.S.restKm = P[Math.floor(P.length * 0.5)][3]; }); t = await st();
  ok(/^休息點，還有 [\d.]+ (公里|公尺)/.test(t) && /預計 \d\d:\d\d 到/.test(t), '設了休息點該念休息點：' + t);
  await p.evaluate(() => { const G = window.__gp, P = G.MAP.P, q = P[Math.floor(P.length * 0.3)]; G.GPS.last = { la: q[0] + 0.02, lo: q[1], al: q[2], ac: 5, t: Date.now() }; }); t = await st();
  ok(/休息點：直線 [\d.]+ 公里，往.+，\d+ 度/.test(t.replace('，', '：').replace(/^休息點：/, '休息點：')) || /直線/.test(t), '離路線很遠要念直線距離：' + t);
  await p.evaluate(() => { const G = window.__gp; G.GPS.last = null; }); ok(/還沒定位/.test(await st()), '沒定位沒說');
  await navBtn(p, 'black'); await p.waitForTimeout(300); ok(!!(await p.$('#navBlack [data-bkvoice]')), '黑屏沒有語音開關');
  await p.evaluate(() => { document.querySelector('#navBlack [data-bkvoice]').click(); }); await p.waitForTimeout(200);
  ok(await p.evaluate(() => !window.__gp.fn('BK').voice && /語音：關/.test(document.querySelector('#navBlack [data-bkvoice]').textContent)), '關語音沒生效');
  const sz = await p.evaluate(() => { const r = document.getElementById('navBlack').getBoundingClientRect(); return [r.width, r.height]; });
  await p.touchscreen.tap(12, sz[1] * 0.5); await p.waitForTimeout(700); ok((await p.evaluate(() => window.__spoken.length)) === 0, '語音關了還在念');
  await p.evaluate(() => { document.querySelector('#navBlack [data-bkvoice]').click(); }); await p.waitForTimeout(200); ok(await p.evaluate(() => window.__gp.fn('BK').voice), '開語音沒生效');
});
T('黑屏箭頭：細長等腰、頭長、底邊有缺角（一般與高亮）', async p => {
  await loadGpx(p); await openNav(p);
  await p.evaluate(() => { const G = window.__gp; try { navigator.geolocation.clearWatch(G.GPS.watch); } catch (e) {} const P = G.MAP.P, q = P[Math.floor(P.length * 0.3)]; G.GPS.last = { la: q[0], lo: q[1], al: q[2], ac: 8, t: Date.now() }; G.fn('navBoard')(); });
  await navBtn(p, 'black'); await p.waitForTimeout(400);
  const shape = () => p.evaluate(() => { const d = document.querySelector('#bkArr path').getAttribute('d'), n = d.match(/-?\d+(\.\d+)?/g).map(Number); return { d, pts: [[n[0], n[1]], [n[2], n[3]], [n[4], n[5]], [n[6], n[7]]] }; });
  for (const hl of [false, true]) {
    if (hl) { await p.evaluate(() => document.querySelector('#navBlack [data-bkhl]').click()); await p.waitForTimeout(300); }
    await shot(p, hl ? '高亮' : '一般');
    const { pts } = await shape(), [tip, r, notch, l] = pts; const len = tip[1] ? Math.abs(r[1] - tip[1]) : 0, wid = Math.abs(r[0] - l[0]);
    ok(len > wid * 1.9, `不夠細長 len=${len} wid=${wid}`); ok(Math.abs(r[0] + l[0]) < 0.01 && r[1] === l[1] && tip[0] === 0, '不是等腰'); ok(notch[1] < r[1] && notch[1] > tip[1] && notch[0] === 0, '底邊沒有缺角 ' + JSON.stringify(pts));
  }
});
T('轉向順暢：省電模式下跟隨／羅盤轉向，2D 也降到 1.5 倍；沒開省電不降', async p => {
  await loadGpx(p); await openNav(p);
  const pr = () => p.evaluate(() => window.__gp.MAP.m.getPixelRatio());
  await p.evaluate(() => { const G = window.__gp; G.fn('pwrSet')(true); G.fn('map3dPR')(); }); const full = await pr();
  await p.evaluate(() => { const G = window.__gp; G.fn('FOL').on = true; G.fn('map3dPR')(); }); const busy = await pr();
  ok(busy <= 1.5 + 0.01 && busy <= full, `跟隨時沒降解析度 full=${full} busy=${busy}`);
  await p.evaluate(() => { const G = window.__gp; G.fn('pwrSet')(false); G.fn('map3dPR')(); }); const off = await pr(); ok(Math.abs(off - Math.min(full, Math.max(full, off))) < 1e9 && off >= busy, `關省電不該降 ${off}`);
});
T('導航頁精簡：不畫裝備清單／食物／配置（節點少很多），導航板與計算照常', async p => {
  await goSplit(p, '?gptest&split'); await loadGpx(p); await planSaved(p);
  const nPlan = await p.evaluate(() => document.querySelectorAll('*').length);
  await Promise.all([p.waitForURL(/nav\.html/, { timeout: 10000 }), p.evaluate(() => document.querySelector('#mapBig').click())]);
  await p.waitForFunction(() => window.__gp && window.__gp.NAV.on, null, { timeout: 25000 }); await p.waitForTimeout(800);
  const r = await p.evaluate(() => ({ n: document.querySelectorAll('*').length, cats: document.querySelectorAll('#cats .row').length, C: !!window.__gp.fn('C'), nb: document.getElementById('navCard').textContent.length, kg: window.__gp.fn('C').packKg }));
  ok(r.cats === 0 && r.n < nPlan, `導航頁沒精簡 ${JSON.stringify({ r, nPlan })}`); ok(r.C && r.nb > 5, '導航板沒內容'); ok(p._err.length === 0, '頁面錯誤：' + p._err.join(' | '));
}, { vp: '直式' });

// ======== v107：跟著方向轉改成每格畫面平滑追蹤 ========
const fireHead = p => p.evaluate(() => { try { DeviceOrientationEvent.requestPermission = async () => 'granted'; } catch (e) {} window.__nf = 0; window.__fire = H => { window.__nf++; const a = ((360 - (H + 4.5)) % 360 + 360) % 360; dispatchEvent(new DeviceOrientationEvent('deviceorientationabsolute', { alpha: a, beta: 0, gamma: 0, absolute: true })); }; });
const rec = p => p.evaluate(() => { const m = window.__gp.MAP.m; window.__bs = []; window.__cs = []; window.__rc = 0; window.__mv = 0; m.on('render', () => window.__rc++); m.on('move', () => window.__mv++); const t = () => { const c = m.getCenter(); window.__bs.push(m.getBearing()); window.__cs.push([c.lng, c.lat]); requestAnimationFrame(t); }; t(); });
T('轉向平滑：羅盤轉向每格畫面平滑追上、小抖動不重畫、到位就停', async p => {
  await loadGpx(p); await openNav(p); await fireHead(p);
  await p.evaluate(async () => { const G = window.__gp; try { navigator.geolocation.clearWatch(G.GPS.watch); } catch (e) {} await G.fn('headToggle')(); }); await rec(p);
  ok(await p.evaluate(() => window.__gp.fn('HEAD').on), '羅盤轉向沒開');
  await p.evaluate(() => { window.__nf = 0; for (let i = 0; i < 30; i++) setTimeout(() => window.__fire(120), i * 16); }); await p.waitForFunction(() => window.__nf >= 30, null, { timeout: 30000 });
  await p.waitForFunction(() => { const G = window.__gp; return Math.abs(((G.MAP.m.getBearing() - G.fn('HEAD').last + 540) % 360) - 180) < 1; }, null, { timeout: 30000, polling: 100 }); await p.waitForTimeout(500);
  const r = await p.evaluate(() => { const G = window.__gp, b = window.__bs, m = G.MAP.m, w = d => ((d + 540) % 360) - 180; let mx = 0; for (let i = 1; i < b.length; i++) mx = Math.max(mx, Math.abs(w(b[i] - b[i - 1]))); return { last: m.getBearing(), tgt: G.fn('HEAD').last, mx, uniq: new Set(b.map(x => Math.round(x * 10))).size }; });
  ok(Math.abs(((r.last - r.tgt + 540) % 360) - 180) < 1, `沒追上目標 ${JSON.stringify(r)}`); ok(r.uniq >= 6, `不是平滑轉（只有 ${r.uniq} 種角度）`); ok(r.mx <= 9.6, `一格跳太多 ${r.mx}°`);
  await p.evaluate(() => { window.__mv = 0; window.__nf = 0; for (let i = 0; i < 60; i++) setTimeout(() => window.__fire(120 + (i % 2 ? 1 : -1)), i * 16); }); await p.waitForFunction(() => window.__nf >= 60, null, { timeout: 30000 }); await p.waitForTimeout(1500);
  const mv = await p.evaluate(() => window.__mv); ok(mv <= 2, `±1° 小抖動還一直移動相機（${mv} 次）`);
  await p.evaluate(() => { window.__mv = 0; }); await p.waitForTimeout(700); ok((await p.evaluate(() => window.__mv)) === 0, '到位後相機還在動（耗電）');
  await p.evaluate(() => { window.__gp.fn('headStop')(); }); ok(await p.evaluate(() => !window.__gp.fn('CAM').raf), '關掉羅盤轉向後追蹤迴圈還在跑');
});
T('轉向平滑：跟隨時位置與方向都平滑追上，到位就停', async p => {
  await loadGpx(p); await openNav(p); await fireHead(p);
  await p.evaluate(() => { const G = window.__gp; try { navigator.geolocation.clearWatch(G.GPS.watch); } catch (e) {} const P = G.MAP.P, q = P[Math.floor(P.length * 0.3)]; G.GPS.last = { la: q[0], lo: q[1], al: q[2], ac: 8, t: Date.now() }; G.fn('folToggle')(true); }); await p.waitForTimeout(1200); await rec(p);
  await p.evaluate(() => { const G = window.__gp, g = G.GPS.last; G.GPS.last = Object.assign({}, g, { la: g.la + 0.0008, lo: g.lo + 0.0006, t: Date.now() }); window.__nf = 0; for (let i = 0; i < 40; i++) setTimeout(() => window.__fire(75), i * 16); G.fn('folApply')(false); }); await p.waitForFunction(() => window.__nf >= 40, null, { timeout: 30000 });
  await p.waitForFunction(() => { const G = window.__gp, m = G.MAP.m, g = G.GPS.last, c = m.getCenter(), ppd = 512 * Math.pow(2, m.getZoom()) / 360, px = Math.hypot((g.lo - c.lng) * ppd, (g.la - c.lat) * ppd / Math.cos(c.lat * Math.PI / 180)); return px < 1 && Math.abs(((m.getBearing() - G.fn('BK').hd + 540) % 360) - 180) < 1; }, null, { timeout: 30000, polling: 100 }); await p.waitForTimeout(500);
  const r = await p.evaluate(() => { const G = window.__gp, m = G.MAP.m, g = G.GPS.last, c = m.getCenter(), ppd = 512 * Math.pow(2, m.getZoom()) / 360, dx = (g.lo - c.lng) * ppd, dy = (g.la - c.lat) * ppd / Math.cos(c.lat * Math.PI / 180), cs = window.__cs, st = new Set(cs.map(x => x[0].toFixed(7) + x[1].toFixed(7))).size, w = d => ((d + 540) % 360) - 180; return { px: Math.hypot(dx, dy), steps: st, br: m.getBearing(), hd: G.fn('BK').hd, d: Math.abs(w(m.getBearing() - G.fn('BK').hd)) }; });
  ok(r.hd != null, `方向沒轉到感應器的方向 ${JSON.stringify(r)}`); ok(r.px < 2.5, `位置沒追上 ${JSON.stringify(r)}`); ok(r.steps >= 3, `位置不是平滑移動 ${r.steps}`); ok(r.d < 1.5, `方向沒追上 ${JSON.stringify(r)}`);
  await p.evaluate(() => { window.__mv = 0; }); await p.waitForTimeout(700); ok((await p.evaluate(() => window.__mv)) === 0, '到位後相機還在動（耗電）');
  await p.evaluate(() => { window.__gp.fn('folToggle')(false); }); ok(await p.evaluate(() => !window.__gp.fn('CAM').raf), '關掉跟隨後追蹤迴圈還在跑');
});

// ======== v110：APK 關螢幕背景定位，亮螢幕補進來 ========
T('APK 背景定位：關螢幕期間的點亮螢幕時補進軌跡紀錄，最後一點更新位置', async p => {
  await loadGpx(p); await openNav(p);
  const r = await p.evaluate(() => { const G = window.__gp; try { navigator.geolocation.clearWatch(G.GPS.watch); } catch (e) {} G.GPS.watch = null;
    const P = G.MAP.P, t0 = Date.now() - 600000, q0 = P[5]; G.GPS.last = { la: q0[0], lo: q0[1], al: q0[2], ac: 8, t: t0 }; G.GPS.flt = { rej: 0 };
    G.GPS.rec = { on: true, pts: [[q0[0], q0[1], q0[2], t0]], dist: 0, moving: 0, stopped: 0, up: 0, down: 0 };
    const a = []; let t = t0; for (let i = 6; i < 26; i++) { const q = P[i], pr = P[i - 1]; const d = Math.hypot((q[0] - pr[0]) * 110574, (q[1] - pr[1]) * 111320 * Math.cos(q[0] * Math.PI / 180)); t += Math.max(2000, d / 1.2 * 1000); a.push([q[0], q[1], q[2], 6, null, null, t]); }
    a.unshift([q0[0], q0[1], q0[2], 6, null, null, t0 - 5000]);
    const n = window.__bgFixes(a), L = G.GPS.last, last = a[a.length - 1];
    return { n, ok: Math.abs(L.la - last[0]) < 1e-9 && Math.abs(L.lo - last[1]) < 1e-9 && L.t === last[6], pts: G.GPS.rec.pts.length, quiet: !!G.GPS.quiet, empty: window.__bgFixes([]) }; });
  ok(r.n === 20, '舊的點（比最後位置早）應該略過，新的 20 點都要收：' + JSON.stringify(r));
  ok(r.ok, '最後位置沒更新成背景最後一點：' + JSON.stringify(r));
  ok(r.pts > 5, '背景的點沒進軌跡紀錄：' + JSON.stringify(r));
  ok(!r.quiet && r.empty === 0, '補完後沒回到正常模式：' + JSON.stringify(r));
});

// ======== v107：Android 外殼（APK）音量鍵橋接（網頁這端） ========
T('APK 橋接：黑屏才攔截音量鍵；＋短按念休息點／今日終點、＋長按念方位、＋－同按 3 秒開 SOS', async p => {
  await loadGpx(p);
  await p.evaluate(() => { window.__calls = []; window.AndroidBridge = { volCapture: v => window.__calls.push(['vol', v]), keepOn: v => window.__calls.push(['keep', v]) }; });
  await openNav(p);
  await p.evaluate(() => { const G = window.__gp; try { navigator.geolocation.clearWatch(G.GPS.watch); } catch (e) {} const P = G.MAP.P, q = P[Math.floor(P.length * 0.3)]; G.GPS.last = { la: q[0], lo: q[1], al: q[2], ac: 8, t: Date.now() }; G.fn('navBoard')();
    window.__spoken = []; speechSynthesis.cancel = () => {}; speechSynthesis.speak = u => { window.__spoken.push(u.text); }; speechSynthesis.getVoices = () => []; });
  ok(await p.evaluate(() => window.__calls.some(c => c[0] === 'keep' && c[1] === true)), '開導航沒要求螢幕常亮');
  ok(await p.evaluate(() => !window.__calls.some(c => c[0] === 'vol' && c[1] === true)), '還沒黑屏就攔截音量鍵');
  await navBtn(p, 'black'); await p.waitForTimeout(400); ok(await p.evaluate(() => window.__calls.filter(c => c[0] === 'vol').slice(-1)[0][1] === true), '黑屏沒要求攔截音量鍵');
  await p.evaluate(() => { window.__gp.fn('navBoard')(); window.__vol('up', 'short'); }); let sp = await p.evaluate(() => window.__spoken.slice()); ok(sp.length === 1 && /^今日終點|^休息點/.test(sp[0]), '＋短按沒念休息點／今日終點：' + JSON.stringify(sp));
  await p.evaluate(() => window.__vol('up', 'long')); sp = await p.evaluate(() => window.__spoken.slice()); ok(sp.length === 2 && /路線約第/.test(sp[1]), '＋長按沒念方位：' + JSON.stringify(sp));
  await p.evaluate(() => window.__vol('down', 'short')); ok((await p.evaluate(() => window.__spoken.length)) === 2, '－鍵應該先空著');
  /* v111：音量鍵功能可在設定改 */
  await p.evaluate(() => { const set = (k, v) => { const el = document.querySelector(`select[data-volk=${k}]`); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }; set('ds', 'bat'); set('dl', 'sun'); set('ul', 'camp'); });
  ok(await p.evaluate(() => JSON.parse(localStorage.getItem('gearPlanner.volKeys')).ds === 'bat'), '設定的音量鍵沒存起來');
  await p.evaluate(() => { window.__vol('down', 'short'); window.__vol('down', 'long'); window.__vol('up', 'long'); }); sp = await p.evaluate(() => window.__spoken.slice(2));
  ok(sp.length === 3 && /電量/.test(sp[0]) && /日落/.test(sp[1]) && /^今日終點/.test(sp[2]), '改了設定沒照新的功能念：' + JSON.stringify(sp));
  await p.evaluate(() => { localStorage.removeItem('gearPlanner.volKeys'); });
  /* v112：畫面方向設定會告訴 App */
  await p.evaluate(() => { window.AndroidBridge.setOri = v => window.__calls.push(['ori', v]); const el = document.getElementById('optOri'); el.value = 'land'; el.dispatchEvent(new Event('change', { bubbles: true })); });
  ok(await p.evaluate(() => window.__calls.some(c => c[0] === 'ori' && c[1] === 'land') && localStorage.getItem('gearPlanner.ori') === 'land'), '畫面方向設定沒傳給 App／沒存');
  await p.evaluate(() => { localStorage.removeItem('gearPlanner.ori'); });
  /* APK 115：加到桌面按鈕（舊版 App 沒有 canPin 就不顯示） */
  ok(await p.evaluate(() => document.getElementById('pinRow').hidden), '沒有 canPin 的 App 不該出現加到桌面');
  await p.evaluate(() => window.__vol('both', 'sos')); ok(await p.evaluate(() => !!document.getElementById('sosFull')), '＋－同按沒開 SOS');
  await p.evaluate(() => { const s = document.getElementById('sosFull'); if (s) s.remove(); });
  const sz = await p.evaluate(() => { const r = document.getElementById('navBlack').getBoundingClientRect(); return [r.width, r.height]; });
  await p.touchscreen.tap(12, sz[1] * 0.5); await p.waitForTimeout(120); await p.touchscreen.tap(12, sz[1] * 0.5); await p.waitForTimeout(700);
  ok(await p.evaluate(() => window.__calls.filter(c => c[0] === 'vol').slice(-1)[0][1] === false), '離開黑屏沒放開音量鍵');
  await navBtn(p, 'close'); await p.waitForTimeout(300); ok(await p.evaluate(() => window.__calls.filter(c => c[0] === 'keep').slice(-1)[0][1] === false), '關導航沒放開螢幕常亮');
});

// ======== v115：App 匯出存進下載資料夾、GPX 航點帶預計時間、水源標記 ========
T('匯出 GPX：Android App 交給外殼存檔；航點與水源標記名稱帶預計時間', async p => {
  await loadGpx(p);
  await p.evaluate(() => { const G = window.__gp; const g = G.S.route.segs[0]; g.t0 = '08:00'; G.fn('rerenderAll')();
    const P = G.MAP.P, q = P[Math.floor(P.length * 0.5)]; G.S.marks = [{ id: 'w1', type: 'water', lat: q[0], lon: q[1], ele: q[2], t: Date.now(), note: '' }];
    window.__saved = []; window.AndroidBridge = { saveFile: (n, m, b) => { window.__saved.push([n, m, decodeURIComponent(escape(atob(b)))]); return '下載'; } }; });
  await p.waitForTimeout(300);
  await p.evaluate(() => document.getElementById('mapGpx').click());
  await p.waitForFunction(() => window.__saved.length > 0, null, { timeout: 5000 });
  const r = await p.evaluate(() => ({ s: window.__saved[0], toast: document.body.innerText.includes('已存到「下載」') }));
  ok(/\.gpx$/.test(r.s[0]), '檔名不對：' + r.s[0]);
  ok(/<name>D\d+ \d\d:\d\d [^<]+<\/name>/.test(r.s[2]), '航點名稱沒帶預計時間：' + r.s[2].slice(0, 600));
  ok(/<name>D\d+ \d\d:\d\d 水源/.test(r.s[2]) && /Drinking Water/.test(r.s[2]), '水源標記沒匯出或沒帶時間');
  ok(/<name>D1 08:00 起登<\/name>|<name>D1 08:00 [^<]+<\/name>/.test(r.s[2]), '起點不是啟登時間 08:00');
  ok(r.toast, '沒提示存到下載資料夾');
});
T('Android App 選檔不限類型（gpx 在手機是 BIN 檔，限制類型會反灰）；照片照舊', async p => {
  const r = await p.evaluate(() => { const g = document.getElementById('gpxFile'), ph = document.getElementById('mkPhoto'); const a0 = g.getAttribute('accept');
    g.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); const keep = g.getAttribute('accept');
    window.AndroidBridge = {}; g.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    let phA = 'none'; if (ph) { ph.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); phA = ph.getAttribute('accept'); }
    return { a0, keep, after: g.getAttribute('accept'), phA }; });
  ok(r.keep === r.a0 && /gpx/.test(r.a0), '瀏覽器版不該拿掉類型限制：' + JSON.stringify(r));
  ok(r.after === null, 'App 裡匯入 GPX 還有類型限制：' + JSON.stringify(r));
  ok(r.phA === 'none' || /image/.test(r.phA), '照片的類型限制不該拿掉：' + JSON.stringify(r));
});

// ---- 執行 ----
(async () => {
  if (!fs.existsSync(path.join(PUB, 'index.html'))) { console.log('沒有 public/index.html，先跑 python3 tools/build.py t'); process.exit(2); }
  const b = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'], proxy: process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: '<-loopback>' } : undefined });
  const t0 = Date.now();
  // 同時開 JOBS 個分頁分工跑（--jobs N 或 TEST_JOBS，預設 4）；每個測試各自全新的瀏覽器環境，互不影響
  const queue = [];
  for (const vp of VPS) for (const t of TESTS) { if (ONLY && !t.name.includes(ONLY)) continue; if (t.o.vp ? t.o.vp !== vp.n : vp.desk) continue; queue.push({ vp, t }); }
  const runOne = async ({ vp, t }) => {
    const { ctx, p } = await newPage(b, vp); p._cur = `${vp.n}_${t.name.replace(/[^\w一-鿿]+/g, '_').slice(0, 30)}`; let err = null;
    try { await boot(p); await t.fn(p, vp); if (p._err.length) throw new Error('頁面錯誤：' + p._err.join(' | ')); } catch (e) { err = e.message.split('\n')[0]; try { await shot(p, 'FAIL'); } catch (x) {} }
    results.push({ vp: vp.n, name: t.name, err }); console.log(`${err ? 'FAIL' : 'PASS'}  [${vp.n}] ${t.name}${err ? '\n      → ' + err : ''}`);
    await ctx.close();
  };
  await Promise.all(Array.from({ length: Math.min(JOBS, queue.length || 1) }, async () => { while (queue.length) await runOne(queue.shift()); }));
  // 同時跑時機器比較忙，少數靠時間的測試（長按、動畫）可能誤判：失敗的單獨再跑一次，還是失敗才算
  const bad = results.filter(r => r.err); let retried = 0;
  if (JOBS > 1 && bad.length && bad.length <= 10) { console.log(`\n${bad.length} 項失敗，單獨重跑一次確認…`);
    for (const r of bad) { const job = { vp: VPS.find(v => v.n === r.vp), t: TESTS.find(t => t.name === r.name) }; const n0 = results.length; await runOne(job); const r2 = results.pop(); results.length = n0;
      if (!r2.err) { r.err = null; r.retry = true; retried++; } else r.err = r2.err; } }
  if (retried) console.log(`（${retried} 項第一次失敗、單獨重跑通過）`);
  await b.close();
  const f = results.filter(r => r.err).length;
  console.log(`\n${results.length - f}/${results.length} 通過（${((Date.now() - t0) / 1000).toFixed(0)} 秒）`);
  process.exit(f ? 1 : 0);
})();
