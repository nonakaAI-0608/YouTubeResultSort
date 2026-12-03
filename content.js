/* YouTube 検索結果ソート - content script
 * キーワード検索（/results）とハッシュタグ（/hashtag/...）の結果を
 * YouTube の内部 API（youtubei/v1）から取得し、再生数・投稿日時・高評価数で並べ替えて表示する。
 */
(() => {
  'use strict';
  if (window.__ytsLoaded) return;
  window.__ytsLoaded = true;

  // Firefox では wrappedJSObject 経由でページ側の ytcfg を読む
  const PAGE = window.wrappedJSObject || window;
  const API = 'https://www.youtube.com/youtubei/v1/';
  const ext = typeof browser !== 'undefined' ? browser : null;

  const SORTS = [
    { id: 'views_desc', label: '再生数が多い順' },
    { id: 'views_asc', label: '再生数が少ない順' },
    { id: 'date_desc', label: '投稿日時が新しい順' },
    { id: 'date_asc', label: '投稿日時が古い順' },
    { id: 'likes_desc', label: '高評価が多い順' },
    { id: 'likes_asc', label: '高評価が少ない順' },
    { id: 'length_desc', label: '再生時間が長い順' },
    { id: 'length_asc', label: '再生時間が短い順' },
    { id: 'relevance', label: 'YouTube の並び（関連度）' },
  ];
  const MAX_CHOICES = [50, 100, 200, 300, 500, 1000];
  const PRESETS = [
    { id: '', label: '期間を選ぶ…' },
    { id: '1h', label: '1時間以内', ms: 3600e3 },
    { id: '24h', label: '24時間以内', ms: 86400e3 },
    { id: '7d', label: '1週間以内', ms: 7 * 86400e3 },
    { id: '30d', label: '1か月以内', ms: 30 * 86400e3 },
    { id: '365d', label: '1年以内', ms: 365 * 86400e3 },
  ];

  const state = {
    settings: { sort: 'views_desc', max: 200, likes: false, shorts: true, newTab: true },
    items: [],            // 取得済みの動画（取得順）
    ids: new Set(),
    details: new Map(),   // videoId -> { views, pubTime, channel, ... } （ページ遷移しても使い回す）
    likes: new Map(),     // videoId -> number | null
    sources: null,        // 結果の取得元の並び（検索・ハッシュタグ・期間指定の検索など）
    srcIndex: 0,          // 次に使う取得元
    token: null,          // いま読んでいる取得元の次ページ（continuation）
    endpoint: null,       // 'search' | 'browse'
    loadedUrl: null,
    range: { from: null, to: null },  // 投稿日時の範囲（ms）。null は指定なし
    fetchedRange: '',                 // 取得に使った範囲（検索し直しが要るかの判定用）
    runId: 0,
    busy: false,
    open: false,
    ui: null,
  };

  // ---------- 設定の保存 ----------
  async function loadSettings() {
    try {
      if (!ext) return;
      const s = await ext.storage.local.get('settings');
      if (s && s.settings) Object.assign(state.settings, s.settings);
    } catch (e) { /* 無視 */ }
  }
  function saveSettings() {
    try { if (ext) ext.storage.local.set({ settings: state.settings }); } catch (e) { /* 無視 */ }
  }

  // ---------- 対象ページ判定 ----------
  function isTargetPage() {
    return location.pathname === '/results' || location.pathname.startsWith('/hashtag/');
  }
  function pageLabel() {
    const u = new URL(location.href);
    if (u.pathname === '/results') return '「' + (u.searchParams.get('search_query') || '') + '」の検索結果';
    const tag = decodeURIComponent(u.pathname.split('/')[2] || '');
    return '#' + tag + (u.pathname.endsWith('/shorts') ? '（ショート）' : '');
  }

  // ---------- InnerTube API ----------
  function cfg(key) {
    try {
      const c = PAGE.ytcfg;
      if (c && typeof c.get === 'function') {
        const v = c.get(key);
        if (v != null) return JSON.parse(JSON.stringify(v));
      }
    } catch (e) { /* 次へ */ }
    try {
      const v = PAGE.ytcfg.data_[key];
      if (v != null) return JSON.parse(JSON.stringify(v));
    } catch (e) { /* 次へ */ }
    return undefined;
  }
  function context() {
    const ctx = cfg('INNERTUBE_CONTEXT');
    if (ctx && ctx.client) return ctx;
    return {
      client: {
        clientName: 'WEB',
        clientVersion: cfg('INNERTUBE_CLIENT_VERSION') || '2.20261202.00.00',
        hl: cfg('HL') || 'ja',
        gl: cfg('GL') || 'JP',
      },
    };
  }

  async function ytPost(path, body) {
    const ctx = body.context;
    const init = {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-Youtube-Client-Name': '1',
        'X-Youtube-Client-Version': (ctx && ctx.client && ctx.client.clientVersion) || '',
      },
      body: JSON.stringify(body),
    };
    const url = API + path + '?prettyPrint=false';
    let res = null;
    // Firefox: content.fetch はページと同じ扱いで送信される（Cookie などが YouTube 本体と同じになる）
    if (typeof content !== 'undefined' && content && typeof content.fetch === 'function' && typeof cloneInto === 'function') {
      try { res = await content.fetch(url, cloneInto(init, window)); } catch (e) { res = null; }
    }
    if (!res) res = await fetch(url, init);
    if (!res.ok) throw new Error('HTTP ' + res.status + ' (' + path + ')');
    return JSON.parse(await res.text());
  }

  // ---------- 投稿日時の範囲 ----------
  function rangeKey() { return (state.range.from || '') + '-' + (state.range.to || ''); }
  function hasRange() { return state.range.from != null || state.range.to != null; }
  function ymd(t) {
    const d = new Date(t);
    const pad = x => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  // YouTube 検索の after: / before: 演算子で期間を絞る（日単位なので前後 1 日広げ、細かい絞り込みは表示側で行う）
  function withRange(q) {
    if (state.range.from != null) q += ' after:' + ymd(state.range.from - 86400e3);
    if (state.range.to != null) q += ' before:' + ymd(state.range.to + 86400e3);
    return q;
  }
  // 「〇〇以内」の期間なら YouTube 検索フィルタの「アップロード日」を使う（after: 演算子より多く見つかる）
  const UPLOAD_FILTERS = [
    [3600e3, 'EgIIAQ%3D%3D'],          // 1 時間以内
    [86400e3, 'EgIIAg%3D%3D'],         // 今日
    [7 * 86400e3, 'EgIIAw%3D%3D'],     // 今週
    [31 * 86400e3, 'EgIIBA%3D%3D'],    // 今月
    [366 * 86400e3, 'EgIIBQ%3D%3D'],   // 今年
  ];
  function uploadFilter() {
    const { from, to } = state.range;
    const now = Date.now();
    if (from == null || (to != null && to < now - 86400e3)) return null;
    const hit = UPLOAD_FILTERS.find(([ms]) => now - from <= ms);
    return hit ? hit[1] : null;
  }
  // 1 つの検索語から、期間に応じた取得元を作る
  function searchSources(q, sp) {
    if (!hasRange()) return [{ kind: 'search', query: q, params: sp }];
    const list = [];
    const f = !sp && uploadFilter();
    if (f) list.push({ kind: 'search', query: q, params: f });
    list.push({ kind: 'search', query: withRange(q), params: sp });
    return list;
  }
  function buildSources() {
    const u = new URL(location.href);
    if (u.pathname === '/results') {
      return searchSources(u.searchParams.get('search_query') || '', u.searchParams.get('sp'));
    }
    // ハッシュタグページは続きが無い（約25件で終わる）ので、「#タグ」のキーワード検索で補う
    const tag = decodeURIComponent(u.pathname.split('/')[2] || '');
    return [{ kind: 'hashtag', url: u.href }, ...(tag ? searchSources('#' + tag, null) : [])];
  }
  function exhausted() {
    return !state.token && state.sources != null && state.srcIndex >= state.sources.length;
  }

  function inRange(t) {
    if (!hasRange()) return true;
    if (t == null) return false;
    if (state.range.from != null && t < state.range.from) return false;
    if (state.range.to != null && t > state.range.to) return false;
    return true;
  }

  // ---------- 文字列の解析 ----------
  function textOf(t) {
    if (!t) return '';
    if (typeof t === 'string') return t;
    if (t.simpleText) return t.simpleText;
    if (t.content) return t.content;
    if (Array.isArray(t.runs)) return t.runs.map(r => r.text).join('');
    return '';
  }

  // "6,080,067回視聴" / "608万" / "1.4万回視聴" / "1.2M views" → 数値
  function parseCount(s) {
    if (!s) return null;
    s = String(s).replace(/\s+/g, '');
    if (/視聴回数なし|^Noviews|回視聴なし/i.test(s)) return 0;
    const m = s.match(/([\d.,]+)(億|万|千|[KMB])?/i);
    if (!m) return null;
    const unit = m[2] ? m[2].toUpperCase() : '';
    if (!unit) {
      const n = Number(m[1].replace(/[.,]/g, ''));
      return Number.isFinite(n) ? n : null;
    }
    const base = Number(m[1].replace(/,/g, ''));
    if (!Number.isFinite(base)) return null;
    const mul = { '億': 1e8, '万': 1e4, '千': 1e3, K: 1e3, M: 1e6, B: 1e9 }[unit] || 1;
    return Math.round(base * mul);
  }
  // "2:30" / "1:02:03" → 秒
  function parseLength(s) {
    const m = String(s || '').match(/^(?:(\d+):)?(\d+):(\d{2})$/);
    if (!m) return null;
    return (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]);
  }
  function isApproxCount(s) {
    return /[億万千KMB]/i.test(String(s || ''));
  }

  // "3 週間前" / "2 hours ago" / "配信済み: 1 日前" → おおよその投稿時刻（ms）
  const UNIT_MS = [
    [/秒|second/i, 1000],
    [/分|minute/i, 60e3],
    [/時間|hour/i, 3600e3],
    [/日|day/i, 86400e3],
    [/週|week/i, 7 * 86400e3],
    [/か月|ヶ月|カ月|ヵ月|month/i, 30.44 * 86400e3],
    [/年|year/i, 365.25 * 86400e3],
  ];
  function parseRelative(s) {
    if (!s) return null;
    const m = String(s).match(/(\d+)\s*(秒|分|時間|日|週間|週|か月|ヶ月|カ月|ヵ月|年|seconds?|minutes?|hours?|days?|weeks?|months?|years?)/i);
    if (!m) return null;
    for (const [re, ms] of UNIT_MS) {
      if (re.test(m[2])) return Date.now() - Number(m[1]) * ms;
    }
    return null;
  }

  // ---------- レスポンスから動画と continuation を拾う ----------
  function collect(resp) {
    const found = [];
    const tokens = [];
    (function walk(o) {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { for (const x of o) walk(x); return; }
      if (o.videoRenderer) { const it = fromVideoRenderer(o.videoRenderer); if (it) found.push(it); return; }
      if (o.reelItemRenderer) { const it = fromReelItem(o.reelItemRenderer); if (it) found.push(it); return; }
      if (o.shortsLockupViewModel) { const it = fromShortsLockup(o.shortsLockupViewModel); if (it) found.push(it); return; }
      if (o.lockupViewModel) { const it = fromLockup(o.lockupViewModel); if (it) found.push(it); return; }
      if (o.continuationItemRenderer) {
        const ep = o.continuationItemRenderer.continuationEndpoint || {};
        const cmd = ep.continuationCommand || (ep.commandExecutorCommand && (ep.commandExecutorCommand.commands || []).map(c => c.continuationCommand).find(Boolean));
        if (cmd && cmd.token) tokens.push(cmd.token);
        return;
      }
      for (const k in o) walk(o[k]);
    })(resp);
    return { found, token: tokens.length ? tokens[tokens.length - 1] : null };
  }

  function baseItem(id) {
    return {
      id, title: '', channel: '', channelUrl: '', short: false, live: false, upcoming: false,
      views: null, viewsApprox: true, pubText: '', pubTime: null, pubExact: false, length: '', order: 0,
    };
  }

  function fromVideoRenderer(v) {
    if (!v.videoId) return null;
    const it = baseItem(v.videoId);
    it.title = textOf(v.title);
    const owner = (v.ownerText || v.longBylineText || v.shortBylineText || {}).runs || [];
    if (owner[0]) {
      it.channel = owner[0].text || '';
      try { it.channelUrl = owner[0].navigationEndpoint.commandMetadata.webCommandMetadata.url || ''; } catch (e) { /* 無視 */ }
    }
    const vt = textOf(v.viewCountText);
    it.live = (v.badges || []).some(b => b.metadataBadgeRenderer && /LIVE/.test(b.metadataBadgeRenderer.style || '')) || /視聴中|watching/i.test(vt);
    it.upcoming = !!v.upcomingEventData;
    if (!it.live) {
      it.views = parseCount(vt);
      it.viewsApprox = isApproxCount(vt);
    }
    it.pubText = textOf(v.publishedTimeText);
    it.pubTime = parseRelative(it.pubText);
    it.length = textOf(v.lengthText);
    return it;
  }

  function fromReelItem(r) {
    if (!r.videoId) return null;
    const it = baseItem(r.videoId);
    it.short = true;
    it.title = textOf(r.headline);
    const vt = textOf(r.viewCountText);
    it.views = parseCount(vt);
    it.viewsApprox = isApproxCount(vt);
    return it;
  }

  function fromShortsLockup(s) {
    let id = '';
    try { id = s.onTap.innertubeCommand.reelWatchEndpoint.videoId; } catch (e) { /* 無視 */ }
    if (!id && s.entityId) id = String(s.entityId).replace(/^shorts-shelf-item-/, '');
    if (!id) return null;
    const it = baseItem(id);
    it.short = true;
    const om = s.overlayMetadata || {};
    it.title = textOf(om.primaryText) || String(s.accessibilityText || '').split(',')[0];
    const vt = textOf(om.secondaryText);
    it.views = parseCount(vt);
    it.viewsApprox = isApproxCount(vt);
    return it;
  }

  function fromLockup(l) {
    if (!/VIDEO/.test(l.contentType || '') || !l.contentId) return null;
    const it = baseItem(l.contentId);
    const md = (l.metadata && l.metadata.lockupMetadataViewModel) || {};
    it.title = textOf(md.title);
    let rows = [];
    try { rows = md.metadata.contentMetadataViewModel.metadataRows || []; } catch (e) { /* 無視 */ }
    const parts = [];
    rows.forEach(r => (r.metadataParts || []).forEach(p => parts.push(textOf(p.text))));
    for (const p of parts) {
      if (/視聴|views?|watching/i.test(p)) {
        if (/視聴中|watching/i.test(p)) it.live = true;
        else { it.views = parseCount(p); it.viewsApprox = isApproxCount(p); }
      } else if (/前|ago/i.test(p) && parseRelative(p) != null) {
        it.pubText = p; it.pubTime = parseRelative(p);
      } else if (!it.channel && p) {
        it.channel = p;
      }
    }
    return it;
  }

  // ---------- 動画ごとの詳細 ----------
  // player: 正確な投稿日時・再生数（軽い）
  async function fetchPlayerDetail(id, ctx) {
    const r = await ytPost('player', { context: ctx, videoId: id });
    const vd = r.videoDetails || {};
    const mf = (r.microformat && r.microformat.playerMicroformatRenderer) || {};
    const lb = mf.liveBroadcastDetails || {};
    const d = {
      views: vd.viewCount != null && vd.viewCount !== '' ? Number(vd.viewCount) : null,
      pubTime: null,
      channel: vd.author || mf.ownerChannelName || '',
      channelUrl: mf.ownerProfileUrl ? mf.ownerProfileUrl.replace(/^https?:\/\/www\.youtube\.com/, '') : (vd.channelId ? '/channel/' + vd.channelId : ''),
      title: vd.title || '',
      lengthSec: vd.lengthSeconds ? Number(vd.lengthSeconds) : null,
      live: !!vd.isLive,
      upcoming: !!vd.isUpcoming,
    };
    const ds = lb.startTimestamp || mf.publishDate || mf.uploadDate;
    if (ds) {
      const t = Date.parse(ds);
      if (Number.isFinite(t)) d.pubTime = t;
    }
    return d;
  }

  // next: 高評価数（重い：1件あたり数百KB）
  async function fetchLikes(id, ctx) {
    const r = await ytPost('next', { context: ctx, videoId: id });
    let n = null;
    let found = false;
    (function walk(o) {
      if (found || !o || typeof o !== 'object') return;
      if (Array.isArray(o)) { for (const x of o) walk(x); return; }
      if (o.likeCountIfIndifferentNumber != null) {
        const v = Number(o.likeCountIfIndifferentNumber);
        if (Number.isFinite(v)) { n = v; found = true; return; }
      }
      if (o.iconName === 'LIKE' && (o.accessibilityText || o.title)) {
        const acc = String(o.accessibilityText || '');
        const digits = acc.replace(/[^\d]/g, '');
        if (digits) { n = Number(digits); found = true; return; }
        const t = parseCount(o.title);
        if (t != null) { n = t; found = true; return; }
      }
      for (const k in o) walk(o[k]);
    })(r);
    return n;
  }

  // ---------- 取得処理 ----------
  function stale(runId) { return runId !== state.runId; }

  async function pool(list, n, fn, runId) {
    let i = 0;
    const worker = async () => {
      while (i < list.length && !stale(runId)) {
        const x = list[i++];
        try { await fn(x); } catch (e) { /* 1件の失敗は無視して続ける */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, worker));
  }

  function addItems(found) {
    for (const it of found) {
      if (state.ids.has(it.id)) continue;
      state.ids.add(it.id);
      it.order = state.items.length;
      state.items.push(it);
    }
  }

  function resetForPage() {
    state.runId++;
    state.fetchedRange = rangeKey();
    state.items = [];
    state.ids = new Set();
    state.sources = null;
    state.srcIndex = 0;
    state.token = null;
    state.endpoint = null;
    state.loadedUrl = location.href;
  }

  // 取得件数に達するまで結果を読み、続けて詳細を読む
  async function run({ fresh }) {
    if (fresh) resetForPage();
    const runId = ++state.runId;
    state.busy = true;
    updateControls();
    const ctx = context();
    const max = state.settings.max;
    try {
      // 1) 結果一覧（取得元を順に読み、件数に達するか尽きるまで続ける）
      if (!state.sources) state.sources = buildSources();
      let guard = 0, empty = 0;
      while (state.items.length < max && guard++ < 300) {
        setStatus('検索結果を取得中… ' + state.items.length + ' / ' + max + ' 件');
        const before = state.items.length;
        let resp, nextSrc = false;
        if (state.token) {
          resp = await ytPost(state.endpoint, { context: ctx, continuation: state.token });
        } else {
          const src = state.sources[state.srcIndex];
          if (!src) break;
          nextSrc = true;
          empty = 0;
          if (src.kind === 'hashtag') {
            const rr = await ytPost('navigation/resolve_url', { context: ctx, url: src.url });
            const be = rr && rr.endpoint && rr.endpoint.browseEndpoint;
            if (!be) throw new Error('ハッシュタグページの情報を取得できませんでした');
            if (stale(runId)) return;
            state.endpoint = 'browse';
            resp = await ytPost('browse', { context: ctx, browseId: be.browseId, params: be.params });
          } else {
            state.endpoint = 'search';
            const body = { context: ctx, query: src.query };
            if (src.params) body.params = src.params;
            resp = await ytPost('search', body);
          }
        }
        if (stale(runId)) return;
        if (nextSrc) state.srcIndex++;  // 読み終えてから進める（中止しても次回同じ取得元から再開できる）
        const c = collect(resp);
        addItems(c.found);
        state.token = c.token;
        scheduleRender();
        // 新しい動画が出ないページが続いたら、この取得元は打ち切る
        empty = state.items.length === before ? empty + 1 : 0;
        if (empty >= 3) state.token = null;
      }

      // 2) 正確な投稿日時・再生数
      const target = state.items.slice(0, max);
      const needDetail = target.filter(it => !state.details.has(it.id));
      let done = 0;
      const total1 = needDetail.length;
      if (total1) setStatus('投稿日時・再生数を取得中… 0 / ' + total1);
      await pool(needDetail, 8, async it => {
        const d = await fetchPlayerDetail(it.id, ctx);
        state.details.set(it.id, d);
        done++;
        if (!stale(runId)) { setStatus('投稿日時・再生数を取得中… ' + done + ' / ' + total1); scheduleRender(); }
      }, runId);
      if (stale(runId)) return;

      // 3) 高評価数（必要なときだけ）
      if (needLikes()) await runLikes(runId, ctx);
      if (stale(runId)) return;

      finishStatus();
    } catch (e) {
      if (!stale(runId)) setStatus('エラー: ' + (e && e.message ? e.message : e), true);
    } finally {
      if (!stale(runId)) {
        state.busy = false;
        updateControls();
        render();
      }
    }
  }

  function needLikes() {
    return state.settings.likes || state.settings.sort.startsWith('likes');
  }

  async function runLikes(runId, ctx) {
    const list = state.items.slice(0, state.settings.max).filter(it => !state.likes.has(it.id));
    let done = 0;
    const total = list.length;
    if (!total) return;
    setStatus('高評価数を取得中… 0 / ' + total);
    await pool(list, 4, async it => {
      let n = null;
      try { n = await fetchLikes(it.id, ctx || context()); } catch (e) { n = null; }
      state.likes.set(it.id, n);
      done++;
      if (!stale(runId)) { setStatus('高評価数を取得中… ' + done + ' / ' + total); scheduleRender(); }
    }, runId);
  }

  // 並び順の変更などで高評価だけ追加で取りに行く
  async function ensureLikes() {
    if (state.busy || !needLikes()) return;
    const runId = ++state.runId;
    state.busy = true;
    updateControls();
    try {
      await runLikes(runId, context());
      if (!stale(runId)) finishStatus();
    } finally {
      if (!stale(runId)) { state.busy = false; updateControls(); render(); }
    }
  }

  function finishStatus() {
    const shown = visibleItems().length;
    let msg = shown + ' 件を表示中';
    if (hasRange()) msg += '（取得した ' + Math.min(state.items.length, state.settings.max) + ' 件のうち期間内）';
    if (exhausted() && state.items.length < state.settings.max) msg += '（これ以上の結果はありません）';
    setStatus(msg);
  }

  // ---------- 表示用の値 ----------
  function merged(it) {
    const d = state.details.get(it.id);
    const o = {
      id: it.id, title: it.title, channel: it.channel, channelUrl: it.channelUrl, short: it.short,
      live: it.live, upcoming: it.upcoming, length: it.length, order: it.order,
      views: it.views, viewsApprox: it.viewsApprox, pubTime: it.pubTime, pubExact: false, pubText: it.pubText,
      likes: state.likes.has(it.id) ? state.likes.get(it.id) : undefined,
      lengthSec: parseLength(it.length),
    };
    if (d) {
      if (d.views != null && !Number.isNaN(d.views)) { o.views = d.views; o.viewsApprox = false; }
      if (d.pubTime != null) { o.pubTime = d.pubTime; o.pubExact = true; }
      if (!o.channel) o.channel = d.channel;
      if (!o.channelUrl) o.channelUrl = d.channelUrl;
      if (!o.title) o.title = d.title;
      if (d.lengthSec) { o.lengthSec = d.lengthSec; if (!o.length) o.length = fmtLength(d.lengthSec); }
      if (d.live) o.live = true;
      if (d.upcoming) o.upcoming = true;
    }
    if (o.live || o.upcoming) o.lengthSec = null;  // 配信中・公開予定は長さが決まっていない
    return o;
  }

  function visibleItems() {
    let list = state.items.slice(0, state.settings.max).map(merged);
    if (!state.settings.shorts) list = list.filter(x => !x.short);
    if (hasRange()) list = list.filter(x => inRange(x.pubTime));
    return list;
  }

  function sortItems(list) {
    const s = state.settings.sort;
    if (s === 'relevance') return list.sort((a, b) => a.order - b.order);
    const key = { views: 'views', date: 'pubTime', likes: 'likes', length: 'lengthSec' }[s.split('_')[0]];
    const dir = s.endsWith('_asc') ? 1 : -1;
    return list.sort((a, b) => {
      const av = a[key], bv = b[key];
      const an = av == null || Number.isNaN(av), bn = bv == null || Number.isNaN(bv);
      if (an && bn) return a.order - b.order;
      if (an) return 1;   // 値が無いものは常に末尾
      if (bn) return -1;
      if (av !== bv) return (av - bv) * dir;
      return a.order - b.order;
    });
  }

  function toLocalInput(t) {
    const d = new Date(t);
    const pad = x => String(x).padStart(2, '0');
    return ymd(t) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function fmtNum(n) { return n == null || Number.isNaN(n) ? '—' : n.toLocaleString('ja-JP'); }
  function fmtLength(sec) {
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const pad = x => String(x).padStart(2, '0');
    return h ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s);
  }
  function fmtDate(t, exact) {
    if (t == null) return '—';
    const d = new Date(t);
    const pad = x => String(x).padStart(2, '0');
    const ymd = d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate());
    return exact ? ymd + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) : ymd;
  }

  // ---------- UI ----------
  function el(tag, props, children) {
    const e = document.createElement(tag);
    if (props) {
      for (const k in props) {
        const v = props[k];
        if (v == null) continue;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else e.setAttribute(k, v);
      }
    }
    if (children) for (const c of children) if (c != null) e.append(c);
    return e;
  }

  function buildUI() {
    if (state.ui) return state.ui;
    const fab = el('button', { id: 'yts-fab', type: 'button', title: '再生数・投稿日時・高評価数で並べ替え', onclick: openOverlay }, [
      el('span', { class: 'yts-fab-icon', text: '⇅' }), el('span', { text: '並べ替え' }),
    ]);

    const sortSel = el('select', { class: 'yts-sort', title: '並び順' });
    SORTS.forEach(s => sortSel.append(el('option', { value: s.id, text: s.label })));
    sortSel.addEventListener('change', () => {
      state.settings.sort = sortSel.value; saveSettings();
      render();
      if (needLikes()) ensureLikes();
    });

    const maxSel = el('select', { class: 'yts-max', title: '取得する件数' });
    MAX_CHOICES.forEach(n => maxSel.append(el('option', { value: String(n), text: n + ' 件' })));
    maxSel.addEventListener('change', () => {
      state.settings.max = Number(maxSel.value); saveSettings();
      render();
      run({ fresh: false });
    });

    const chk = (key, label, onchange) => {
      const input = el('input', { type: 'checkbox' });
      input.addEventListener('change', () => { state.settings[key] = input.checked; saveSettings(); onchange && onchange(); });
      return { input, node: el('label', { class: 'yts-chk' }, [input, el('span', { text: label })]) };
    };
    const likesChk = chk('likes', '高評価数も取得（時間がかかります）', () => { render(); if (needLikes()) ensureLikes(); });
    const shortsChk = chk('shorts', 'ショート動画を含める', () => { render(); finishStatusIfIdle(); });
    const newTabChk = chk('newTab', '新しいタブで開く', () => render());

    const reloadBtn = el('button', { type: 'button', class: 'yts-btn', text: '再取得', onclick: () => {
      state.details.clear(); state.likes.clear(); run({ fresh: true });
    } });
    const stopBtn = el('button', { type: 'button', class: 'yts-btn', text: '中止', onclick: () => {
      state.runId++; state.busy = false; updateControls(); finishStatus(); render();
    } });
    const closeBtn = el('button', { type: 'button', class: 'yts-close', title: '閉じる (Esc)', text: '×', onclick: closeOverlay });

    // 投稿日時の範囲
    const fromIn = el('input', { type: 'datetime-local', class: 'yts-dt', title: 'この日時以降' });
    const toIn = el('input', { type: 'datetime-local', class: 'yts-dt', title: 'この日時以前' });
    const presetSel = el('select', { class: 'yts-preset', title: 'よく使う期間' });
    PRESETS.forEach(p => presetSel.append(el('option', { value: p.id, text: p.label })));
    presetSel.addEventListener('change', () => {
      const p = PRESETS.find(x => x.id === presetSel.value);
      if (p && p.ms) { fromIn.value = toLocalInput(Date.now() - p.ms); toIn.value = ''; applyRange(); }
      presetSel.value = '';
    });
    const applyRange = () => {
      const f = fromIn.value ? Date.parse(fromIn.value) : NaN;
      const t = toIn.value ? Date.parse(toIn.value) : NaN;
      state.range.from = Number.isFinite(f) ? f : null;
      // 終了は分の終わりまで含める
      state.range.to = Number.isFinite(t) ? t + 59999 : null;
      if (state.range.from != null && state.range.to != null && state.range.from > state.range.to) {
        setStatus('開始が終了より後になっています', true);
        return;
      }
      if (state.fetchedRange !== rangeKey()) {
        // 期間に合わせて YouTube 側の検索から取り直す（取得済みの詳細は使い回す）
        run({ fresh: true });
      } else {
        render(); finishStatusIfIdle();
      }
    };
    const applyBtn = el('button', { type: 'button', class: 'yts-btn', text: '適用', onclick: applyRange });
    const clearBtn = el('button', { type: 'button', class: 'yts-btn', text: 'クリア', onclick: () => {
      fromIn.value = ''; toIn.value = ''; applyRange();
    } });
    [fromIn, toIn].forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') applyRange(); }));

    const titleEl = el('div', { class: 'yts-title' });
    const status = el('div', { class: 'yts-status' });
    const list = el('div', { class: 'yts-list' });

    const overlay = el('div', { id: 'yts-overlay', hidden: '' }, [
      el('div', { class: 'yts-panel' }, [
        el('div', { class: 'yts-header' }, [
          el('div', { class: 'yts-row' }, [titleEl, closeBtn]),
          el('div', { class: 'yts-row yts-controls' }, [
            el('label', { class: 'yts-field' }, [el('span', { text: '並び順' }), sortSel]),
            el('label', { class: 'yts-field' }, [el('span', { text: '取得件数' }), maxSel]),
            likesChk.node, shortsChk.node, newTabChk.node,
            el('span', { class: 'yts-spacer' }), stopBtn, reloadBtn,
          ]),
          el('div', { class: 'yts-row yts-controls' }, [
            el('span', { class: 'yts-field' }, [el('span', { text: '投稿日時' }), fromIn, el('span', { text: '〜' }), toIn]),
            applyBtn, clearBtn, el('label', { class: 'yts-field' }, [presetSel]),
          ]),
          status,
        ]),
        list,
      ]),
    ]);
    overlay.addEventListener('click', e => { if (e.target === overlay) closeOverlay(); });

    document.documentElement.append(fab, overlay);
    state.ui = { fab, overlay, sortSel, maxSel, fromIn, toIn, likesChk: likesChk.input, shortsChk: shortsChk.input, newTabChk: newTabChk.input, reloadBtn, stopBtn, titleEl, status, list };
    return state.ui;
  }

  function finishStatusIfIdle() { if (!state.busy) finishStatus(); }

  function syncControls() {
    const ui = state.ui;
    ui.sortSel.value = state.settings.sort;
    if (!MAX_CHOICES.includes(state.settings.max)) state.settings.max = 200;
    ui.maxSel.value = String(state.settings.max);
    ui.likesChk.checked = !!state.settings.likes;
    ui.shortsChk.checked = !!state.settings.shorts;
    ui.newTabChk.checked = !!state.settings.newTab;
  }
  function updateControls() {
    if (!state.ui) return;
    state.ui.stopBtn.hidden = !state.busy;
    state.ui.overlay.classList.toggle('yts-busy', state.busy);
  }
  function setStatus(msg, isError) {
    if (!state.ui) return;
    state.ui.status.textContent = msg;
    state.ui.status.classList.toggle('yts-error', !!isError);
  }

  let renderTimer = 0;
  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => { renderTimer = 0; render(); }, 400);
  }

  function render() {
    if (!state.ui || !state.open) return;
    const ui = state.ui;
    const list = sortItems(visibleItems());
    const sortKey = state.settings.sort.split('_')[0];
    const showLikes = needLikes();
    const target = state.settings.newTab ? '_blank' : null;
    const frag = document.createDocumentFragment();
    list.forEach((x, i) => {
      const url = x.short ? '/shorts/' + x.id : '/watch?v=' + x.id;
      const badges = [];
      if (x.short) badges.push(el('span', { class: 'yts-badge', text: 'ショート' }));
      if (x.live) badges.push(el('span', { class: 'yts-badge yts-live', text: 'ライブ' }));
      if (x.upcoming) badges.push(el('span', { class: 'yts-badge', text: '公開予定' }));

      const viewsTxt = x.views == null ? '—' : (x.viewsApprox ? '約' : '') + fmtNum(x.views);
      const dateTxt = x.pubTime == null ? (x.pubText || '—') : (x.pubExact ? fmtDate(x.pubTime, true) : x.pubText || '約' + fmtDate(x.pubTime));
      let likesTxt = '';
      if (showLikes || x.likes !== undefined) {
        likesTxt = x.likes === undefined ? (state.busy ? '取得中…' : '—') : x.likes === null ? '非公開' : fmtNum(x.likes);
      }
      const stat = (key, label, value) => el('span', { class: 'yts-stat' + (sortKey === key ? ' yts-active' : '') }, [
        el('span', { class: 'yts-stat-label', text: label }), el('span', { class: 'yts-stat-val', text: value }),
      ]);

      frag.append(el('div', { class: 'yts-item' }, [
        el('div', { class: 'yts-rank', text: String(i + 1) }),
        el('a', { class: 'yts-thumb' + (x.short ? ' yts-thumb-short' : ''), href: url, target, rel: target ? 'noopener' : null }, [
          el('img', { src: 'https://i.ytimg.com/vi/' + x.id + '/mqdefault.jpg', loading: 'lazy', alt: '' }),
          x.length ? el('span', { class: 'yts-len', text: x.length }) : null,
        ]),
        el('div', { class: 'yts-meta' }, [
          el('a', { class: 'yts-vtitle', href: url, target, rel: target ? 'noopener' : null, title: x.title, text: x.title || x.id }),
          el('div', { class: 'yts-ch' }, [
            x.channelUrl ? el('a', { href: x.channelUrl, target, rel: target ? 'noopener' : null, text: x.channel }) : el('span', { text: x.channel || '' }),
            ...badges,
          ]),
          el('div', { class: 'yts-stats' }, [
            stat('views', '再生', viewsTxt),
            stat('date', '投稿', dateTxt),
            likesTxt ? stat('likes', '高評価', likesTxt) : null,
            stat('length', '長さ', x.lengthSec != null ? fmtLength(x.lengthSec) : (x.live ? 'ライブ' : '—')),
          ]),
        ]),
      ]));
    });
    ui.list.replaceChildren(frag);
    if (!list.length && !state.busy) ui.list.append(el('div', { class: 'yts-empty', text: '動画が見つかりませんでした。' }));
  }

  function openOverlay() {
    buildUI();
    syncControls();
    state.open = true;
    state.ui.overlay.hidden = false;
    document.documentElement.classList.add('yts-lock');
    state.ui.titleEl.textContent = pageLabel();
    if (state.loadedUrl !== location.href || state.fetchedRange !== rangeKey()) {
      state.ui.list.replaceChildren();
      run({ fresh: true });
    } else {
      render();
      if (!state.busy) {
        if (needLikes()) ensureLikes(); else finishStatus();
      }
    }
  }

  function closeOverlay() {
    if (!state.ui) return;
    state.open = false;
    state.ui.overlay.hidden = true;
    document.documentElement.classList.remove('yts-lock');
  }

  function onNavigate() {
    const ui = buildUI();
    ui.fab.hidden = !isTargetPage();
    if (state.loadedUrl && state.loadedUrl !== location.href) {
      // 別の検索に移ったら取得を止める（結果は開いたときに取り直す）
      state.runId++;
      state.busy = false;
      updateControls();
      if (state.open) closeOverlay();
    }
  }

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && state.open) { e.stopPropagation(); closeOverlay(); }
  }, true);
  document.addEventListener('yt-navigate-finish', onNavigate);
  window.addEventListener('popstate', () => setTimeout(onNavigate, 0));

  loadSettings().then(onNavigate);
})();
