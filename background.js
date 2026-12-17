const DEFAULT_CONFIG = {
  apiBase: "https://danmu-api-93060.app.workbuddy.host?sharecode=4ZIBWTWGZ4",
  rules: [
    {
      id: "lxyy",
      name: "洛雪TV",
      patterns: ["*://tv.lxyy.club/*"],
      enabled: true,
      autoFill: true,
      autoLoad: true,
      titleSelectors: [
        "h1",
        "h2",
        "[class*='title']",
        "[class*='name']",
        "meta[property='og:title']",
        "meta[name='title']"
      ]
    }
  ],
  style: {
    fontSize: 25,
    color: "#ffffff",
    opacity: 0.9,
    speed: 8,
    maxLines: 15,
    region: 1,
    maxCount: 30
  },
  skip: {
    enabled: true,
    intro: 90,
    outro: 90,
    auto: true
  },
  cacheTTL: 300000
};

const cache = new Map();

chrome.runtime.onInstalled.addListener(async () => {
  const { config } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  await chrome.storage.sync.set({ config });
  await migrateApiConfig();
  await ensureDefaultRule();
  await migrateMaxLines();
  await migrateSkipConfig();
  safeSync();
});

chrome.runtime.onStartup.addListener(async () => {
  await migrateApiConfig();
  await ensureDefaultRule();
  await migrateMaxLines();
  await migrateSkipConfig();
  safeSync();
});

async function migrateApiConfig() {
  const { config } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  if (!config || !("shareCode" in config)) return;
  if (config.shareCode && config.apiBase) {
    try {
      const u = new URL(config.apiBase);
      if (!u.searchParams.has("sharecode")) {
        u.searchParams.set("sharecode", config.shareCode);
        config.apiBase = u.toString();
      }
    } catch (e) {}
  }
  delete config.shareCode;
  await chrome.storage.sync.set({ config });
}

async function ensureDefaultRule() {
  const { config } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  if (!config) return;
  let changed = false;
  if (!Array.isArray(config.rules)) {
    config.rules = JSON.parse(JSON.stringify(DEFAULT_CONFIG.rules));
    changed = true;
  }
  if (!config.defaultRuleMigrated) {
    if (!config.rules.some((r) => r.id === "lxyy")) {
      config.rules.unshift(JSON.parse(JSON.stringify(DEFAULT_CONFIG.rules[0])));
    }
    changed = true;
    config.defaultRuleMigrated = true;
  }
  if (changed) await chrome.storage.sync.set({ config });
}

async function migrateMaxLines() {
  const { config } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  if (!config || !config.style || config.maxLinesMigrated) return;
  if (config.style.maxLines === 8) {
    config.style.maxLines = 15;
    config.maxLinesMigrated = true;
    await chrome.storage.sync.set({ config });
    await broadcastConfig(config);
  }
}

async function migrateSkipConfig() {
  const { config } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  if (!config) return;
  if (config.skip && typeof config.skip === "object") return;
  config.skip = { ...DEFAULT_CONFIG.skip };
  await chrome.storage.sync.set({ config });
}

function withDefaults(config) {
  const src = config || {};
  return {
    ...DEFAULT_CONFIG,
    ...src,
    style: { ...DEFAULT_CONFIG.style, ...(src.style || {}) },
    skip: { ...DEFAULT_CONFIG.skip, ...(src.skip || {}) },
    rules: Array.isArray(src.rules) ? src.rules : JSON.parse(JSON.stringify(DEFAULT_CONFIG.rules))
  };
}

function safeSync() {
  syncContentScripts().catch((e) => console.warn("[danmu] 内容脚本同步失败", e));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
  return true;
});

async function handleMessage(msg, sender) {
  switch (msg.type) {
    case "GET_CONFIG": {
      const { config } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
      return { ok: true, config: withDefaults(config) };
    }
    case "SAVE_CONFIG": {
      if (!msg.config || !Array.isArray(msg.config.rules)) throw new Error("配置格式不正确");
      // 样式与片头片尾只在视频页控制条里修改，弹窗保存时始终沿用存储值，
      // 否则弹窗打开期间的旧快照会把页面上的即时调整覆盖掉
      const { config: stored } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
      const config = withDefaults({
        ...msg.config,
        style: (stored && stored.style) || DEFAULT_CONFIG.style,
        skip: (stored && stored.skip) || DEFAULT_CONFIG.skip
      });
      await chrome.storage.sync.set({ config });
      cache.clear();
      await syncContentScripts();
      await broadcastConfig(config);
      return { ok: true, config };
    }
    case "SAVE_STYLE": {
      if (!msg.style || typeof msg.style !== "object") throw new Error("样式格式不正确");
      const { config: stored } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
      const config = withDefaults({
        ...(stored || {}),
        style: { ...((stored && stored.style) || {}), ...msg.style }
      });
      await chrome.storage.sync.set({ config });
      await broadcastConfig(config);
      return { ok: true, style: config.style };
    }
    case "RESET_CONFIG": {
      await chrome.storage.sync.set({ config: DEFAULT_CONFIG });
      cache.clear();
      await syncContentScripts().catch(() => {});
      await broadcastConfig(DEFAULT_CONFIG);
      return { ok: true, config: DEFAULT_CONFIG };
    }
    case "API_SEARCH_ANIME":
      return { ok: true, items: await searchAnime(msg.keyword) };
    case "API_SEARCH_EPISODES":
      return {
        ok: true,
        items: await searchEpisodes(msg.anime, {
          animeId: msg.animeId,
          animeTitle: msg.animeTitle
        })
      };
    case "API_GET_COMMENTS":
      return { ok: true, comments: await getComments(msg) };
    case "AUTO_RESOLVE":
      return resolveAutoDanmu(msg, sender);
    case "AUTO_COLLECT_TITLES":
      return collectTitlesFromFrames(sender.tab && sender.tab.id);
    case "DANMU_KEYWORD_MATCHED":
    case "DANMU_WIZARD_STATE":
      return { ok: true };
    default:
      return { ok: false, error: `未知消息: ${msg.type}` };
  }
}

function buildApiUrl(base, path) {
  const u = new URL(base);
  const [p, query] = String(path).split("?");
  const suffix = p.startsWith("/") ? p : `/${p}`;
  u.pathname = `${u.pathname.replace(/\/+$/, "")}${suffix}` || "/";
  if (query) {
    for (const [k, v] of new URLSearchParams(query)) u.searchParams.set(k, v);
  }
  return u.toString();
}

async function api(path, options = {}) {
  const { config } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  if (!config.apiBase || /example\.com/.test(config.apiBase)) {
    throw new Error("请先在插件弹窗「设置」中填写弹幕 API 地址");
  }
  let url;
  try {
    url = buildApiUrl(config.apiBase, path);
  } catch (e) {
    throw new Error("弹幕 API 地址格式不正确");
  }
  const method = options.method || "GET";
  const key = `${method}:${url}`;
  const now = Date.now();
  if (method === "GET" && cache.has(key)) {
    const hit = cache.get(key);
    if (now - hit.t < (config.cacheTTL || 300000)) return hit.v;
    cache.delete(key);
  }
  const res = await fetch(url, {
    method,
    headers: { Accept: "application/json", ...(options.headers || {}) },
    body: options.body
  });
  if (!res.ok) throw new Error(`弹幕 API 返回 ${res.status}`);
  const data = await res.json();
  if (method === "GET") cache.set(key, { t: now, v: data });
  return data;
}

/* 上游 /search/anime 是严格检索：关键词里混进站点名、画质、集数等噪声就直接 0 条。
   这里按「由干净到宽松」生成候选词逐个试，命中即停。 */
function animeSearchCandidates(keyword) {
  const out = [];
  const push = (v) => {
    const s = String(v || "").replace(/\s+/g, " ").trim();
    if (s && s.length <= 60 && !out.includes(s)) out.push(s);
  };
  const raw = String(keyword || "").trim();
  if (!raw) return out;
  push(cleanAnimeKeyword(raw));
  const unquoted = raw.replace(/[《》「」『』“”"']/g, " ").replace(/\s+/g, " ").trim();
  push(cleanAnimeKeyword(unquoted));
  const noNoise = unquoted.replace(
    /(在线观看|免费观看|高清版?|超清|蓝光|完整版|未删减版?|国语版?|粤语版?|中字版?|更新至第?\s*[\d一二三四五六七八九十百零〇两]+\s*[集话]|共\s*[\d一二三四五六七八九十百零〇两]+\s*[集话]|全\s*[\d一二三四五六七八九十百零〇两]+\s*[集话]|第\s*[\d一二三四五六七八九十百零〇两]+\s*[集话季])/g,
    " "
  );
  push(cleanAnimeKeyword(noNoise));
  // 形如「洛雪TV - 凡人修仙传」：按分隔符切开，名字长的更可能是剧名
  noNoise
    .split(/[-–—|｜/\\·]+/)
    .map((p) => cleanAnimeKeyword(p))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .forEach(push);
  push(raw);
  return out.slice(0, 6);
}

async function searchAnime(keyword) {
  for (const kw of animeSearchCandidates(keyword)) {
    const data = await api(`/api/v2/search/anime?keyword=${encodeURIComponent(kw)}`);
    const items = extractItems(data);
    if (items.length) return items;
  }
  return [];
}

async function searchEpisodes(anime, filter = {}) {
  const keyword = cleanAnimeKeyword(anime);
  if (!keyword) return [];
  const data = await api(`/api/v2/search/episodes?anime=${encodeURIComponent(keyword)}`);
  const animes = extractItems(data);

  let targetAnimes = animes;
  if (filter.animeId) {
    const byId = animes.filter((a) => String(a.animeId) === String(filter.animeId));
    if (byId.length) targetAnimes = byId;
  }
  if (targetAnimes === animes && filter.animeTitle) {
    const key = cleanAnimeKeyword(filter.animeTitle);
    const exact = animes.filter((a) => cleanAnimeKeyword(a.animeTitle) === key);
    if (exact.length) {
      targetAnimes = exact;
    } else {
      const loose = animes.filter((a) => cleanAnimeKeyword(a.animeTitle).includes(key));
      if (loose.length) targetAnimes = loose;
    }
  }

  const episodes = [];
  for (const a of targetAnimes) {
    const list = Array.isArray(a.episodes) ? a.episodes : [];
    for (const e of list) {
      episodes.push({
        ...e,
        animeTitle: a.animeTitle || a.title || a.name || "",
        animeId: a.animeId
      });
    }
  }
  return episodes;
}

function cleanAnimeKeyword(title) {
  return String(title || "")
    .replace(/【[^】]*】/g, "")
    .replace(/\s*from\s+\w+\s*$/i, "")
    .replace(/\(\d{4}\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const VIDEO_EXT = /\.(mp4|mkv|avi|rmvb|rm|mov|webm|flv|ts|m4v|wmv|mpeg|mpg)$/i;

function parseStructuredKeyword(text) {
  let s = String(text || "").trim();
  if (!s) return null;
  s = s.replace(VIDEO_EXT, "").trim();
  if (!s) return null;

  let m = s.match(/^(.*?)[\s._-]*S(\d{1,2})[\s._-]*E(\d{1,4})(?:[\s._-].*)?$/i);
  if (m && m[1].trim()) {
    return { name: m[1].trim(), season: parseInt(m[2], 10), episode: parseInt(m[3], 10) };
  }
  m = s.match(/^(.*?)[\s._-]*第\s*0*(\d+)\s*[集话](?:[\s._-].*)?$/);
  if (m && m[1].trim()) {
    return { name: m[1].trim(), episode: parseInt(m[2], 10) };
  }
  m = s.match(/^(.*?)[\s._-]*EP\s*0*(\d{1,4})(?:[\s._-].*)?$/i);
  if (m && m[1].trim()) {
    return { name: m[1].trim(), episode: parseInt(m[2], 10) };
  }
  m = s.match(/^(.*?)[\s]*[|@#]\s*0*(\d{1,4})$/);
  if (m && m[1].trim()) {
    return { name: m[1].trim(), episode: parseInt(m[2], 10) };
  }
  return null;
}

async function getComments(target = {}) {
  const path = target.id
    ? `/api/v2/comment/${encodeURIComponent(target.id)}?format=json`
    : `/api/v2/comment?url=${encodeURIComponent(target.url || "")}&format=json`;
  const data = await api(path);
  return parseComments(data);
}

const AUTO_MAX_TITLES = 3;
const autoResolveInFlight = new Map();

async function resolveAutoDanmu(msg = {}, sender = {}) {
  const rawTitles = Array.isArray(msg.titles) ? msg.titles : [msg.keyword || msg.title];
  const titles = [];
  for (const item of rawTitles) {
    const title = String(item || "").trim();
    if (title && !titles.includes(title)) titles.push(title);
    if (titles.length >= AUTO_MAX_TITLES) break;
  }
  if (!titles.length) return { ok: false, reason: "no-title", tried: 0 };

  const tabId = sender.tab && sender.tab.id;
  const dedupeKey = tabId != null ? `${tabId}::${msg.videoKey || titles.join("|")}` : "";
  if (dedupeKey && autoResolveInFlight.has(dedupeKey)) {
    return autoResolveInFlight.get(dedupeKey);
  }

  const task = (async () => {
    let lastReason = "no-anime";
    let lastKeyword = "";
    let tried = 0;
    for (const title of titles) {
      tried++;
      try {
        const res = await resolveByTitle(title, msg.episodeHint);
        if (res.ok) return { ...res, title, tried };
        lastReason = res.reason;
        lastKeyword = res.keyword || lastKeyword;
      } catch (err) {
        lastReason = "error";
        console.info("[danmu] 自动匹配候选失败", err && err.message ? err.message : String(err));
      }
    }
    return { ok: false, reason: lastReason, keyword: lastKeyword, tried };
  })();

  if (dedupeKey) {
    if (autoResolveInFlight.size > 50) autoResolveInFlight.clear();
    autoResolveInFlight.set(dedupeKey, task);
    const cleanup = () => autoResolveInFlight.delete(dedupeKey);
    task.then(cleanup, cleanup);
  }
  return task;
}

async function resolveByTitle(title, episodeHint) {
  const parsed = parseStructuredKeyword(title);
  const searchTitle = parsed ? parsed.name : title;
  const hint = parsed && parsed.episode != null ? parsed.episode : episodeHint;
  const animes = await searchAnime(searchTitle);
  if (!animes.length) return { ok: false, reason: "no-anime", keyword: searchTitle };

  const wanted = normalizeEpisodeHint(hint, searchTitle);
  const ordered = rankAnimeCandidates(animes, searchTitle, wanted);

  // 第一轮：优先找「确实有这一集」的作品，避免同名不同版本（国产剧/国漫/解说版）选错
  let spare = null;
  let lastReason = "no-episode";
  for (const anime of ordered) {
    const animeName = itemTitle(anime);
    const episodes = await searchEpisodes(animeName, { animeId: anime.animeId, animeTitle: animeName });
    if (!episodes.length) continue;
    if (!spare) spare = { anime, animeName, episodes };
    if (wanted == null) break;
    const hit = episodes.find(
      (e) => extractEpisodeNo(e.episodeTitle || e.title || e.name, true) === wanted
    );
    if (!hit) continue;
    const res = await buildResolved(hit, anime, animeName, wanted, true, episodes);
    if (res.ok) return res;
    lastReason = res.reason || lastReason;
  }

  // 第二轮：没有作品能对上集数，退回首选作品的同序号剧集（不标成「按集命中」）
  if (!spare) return { ok: false, reason: lastReason, keyword: searchTitle };
  const base = spare;
  let episode = null;
  if (wanted != null && wanted >= 1 && wanted <= base.episodes.length) {
    episode = base.episodes[wanted - 1];
  }
  if (!episode) episode = base.episodes[0];
  console.info("[danmu] 未找到完全对应的集数，退回同序号剧集", {
    wanted,
    total: base.episodes.length,
    selected: episode.episodeTitle || episode.title || episode.name || ""
  });
  return buildResolved(episode, base.anime, base.animeName, wanted, false, base.episodes);
}

// 同名不同版本（国产剧 / 国漫 / 解说版）打分排序：标题吻合优先，集数覆盖目标集优先
function rankAnimeCandidates(animes, searchTitle, wanted) {
  const key = cleanAnimeKeyword(searchTitle);
  const score = (a) => {
    const name = cleanAnimeKeyword(itemTitle(a));
    let s = 0;
    if (name === key) s += 100;
    else if (name.includes(key) || key.includes(name)) s += 40;
    if (/解说|预告|花絮|片段|混剪|剪辑/.test(name)) s -= 80;
    const count = Number(a.episodeCount) || 0;
    if (wanted != null && count) s += wanted <= count ? 20 : -30;
    return s;
  };
  return animes.slice().sort((a, b) => score(b) - score(a)).slice(0, 3);
}

async function buildResolved(episode, anime, animeName, wanted, episodeFromHint, episodes) {
  const target = commentTarget(episode);
  if (!target.id && !target.url) return { ok: false, reason: "no-comment-target" };
  const comments = await getComments(target);
  const episodeLabel = episode.episodeTitle || episode.title || episode.name || "";
  if (!comments.length) return { ok: false, reason: "no-comments", episode: episodeLabel };
  if (episodeFromHint) {
    console.info("[danmu] 集数匹配", {
      wanted,
      total: episodes.length,
      selected: episodeLabel
    });
  }
  return {
    ok: true,
    comments,
    anime: animeName,
    // 稳定身份：animeId 跨站点一致，episodeId 用于按集记住片头片尾
    animeId: anime.animeId != null ? String(anime.animeId) : "",
    episode: episodeLabel,
    episodeId: target.id != null ? String(target.id) : "",
    episodeNo: extractEpisodeNo(episodeLabel, true),
    count: comments.length,
    episodeFromHint
  };
}

function normalizeEpisodeHint(hint, title) {
  if (typeof hint === "number" && Number.isFinite(hint)) return hint;
  if (hint != null) {
    const fromHint = extractEpisodeNo(hint);
    if (fromHint != null) return fromHint;
  }
  return extractEpisodeNo(title);
}

function extractItems(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const key of ["animes", "data", "results", "list", "items"]) {
    if (Array.isArray(data[key])) return data[key];
  }
  return [];
}

function parseComments(data) {
  let arr = extractItems(data);
  if (!arr.length && data && Array.isArray(data.comments)) arr = data.comments;
  return arr.map(normalizeComment).filter((c) => c.text && Number.isFinite(c.time));
}

function normalizeComment(item) {
  if (item && typeof item === "object" && item.p && item.m) {
    const parts = String(item.p).split(",");
    return {
      time: parseFloat(parts[0] ?? item.t ?? 0),
      mode: parseInt(parts[1], 10) || 1,
      color: colorFromDec(parseInt(parts[2], 10)),
      text: String(item.m),
      fontSize: undefined
    };
  }
  if (Array.isArray(item)) {
    return {
      time: parseFloat(item[0]),
      mode: parseInt(item[1], 10) || 1,
      fontSize: parseFloat(item[2]) || undefined,
      color: colorFromDec(parseInt(item[3], 10)),
      text: String(item[4] ?? "")
    };
  }
  const rawTime = item.time ?? item.t ?? item.begin ?? item.P ?? item.second ?? 0;
  const rawMode = item.mode ?? item.type ?? item.position ?? 1;
  const rawColor = item.color ?? item.fontColor ?? item.font_color;
  return {
    time: parseFloat(rawTime),
    mode: typeof rawMode === "string" ? modeFromString(rawMode) : Number(rawMode) || 1,
    fontSize: parseFloat(item.fontSize ?? item.size ?? item.fontsize) || undefined,
    color: typeof rawColor === "number" ? colorFromDec(rawColor) : rawColor || "#ffffff",
    text: String(item.text ?? item.content ?? item.comment ?? "")
  };
}

function modeFromString(s) {
  const v = String(s).toLowerCase();
  if (v.includes("bottom")) return 4;
  if (v.includes("top")) return 5;
  return 1;
}

function colorFromDec(n) {
  if (!Number.isFinite(n)) return "#ffffff";
  const v = Math.max(0, Math.min(0xffffff, n));
  return `#${v.toString(16).padStart(6, "0")}`;
}

function itemTitle(item) {
  return item?.animeTitle || item?.title || item?.name || item?.anime || "";
}

function commentTarget(item) {
  const id = item?.episodeId ?? item?.commentId ?? item?.cid ?? item?.id;
  const url = item?.url ?? item?.videoUrl ?? item?.playUrl;
  return { id: id || undefined, url: url || undefined };
}

function extractEpisodeNo(text, allowLooseNumber = false) {
  const s = String(text || "");
  let m = s.match(/第\s*0*(\d+)\s*[集话]/);
  if (!m) m = s.match(/[SE]0*\d+E0*(\d+)/i);
  if (!m) m = s.match(/EP\s*0*(\d+)/i);
  if (!m) m = s.match(/#0*(\d+)/);
  if (!m && allowLooseNumber) m = s.match(/(?:^|[^\d])0*(\d{1,3})(?:[^\d]|$)/);
  return m ? parseInt(m[1], 10) : null;
}

async function collectTitlesFromFrames(tabId) {
  if (tabId == null) return { ok: true, titles: [], episodeHint: null };
  let frames = [{ frameId: 0 }];
  try {
    const all = await chrome.webNavigation.getAllFrames({ tabId });
    if (all && all.length) frames = all;
    frames.sort((a, b) => a.frameId - b.frameId);
  } catch (e) {}
  const results = await Promise.all(
    frames.map((frame) =>
      chrome.tabs
        .sendMessage(tabId, { type: "CONTENT_MATCH_KEYWORD" }, { frameId: frame.frameId })
        .then((res) => (res && res.ok ? res : null))
        .catch(() => null)
    )
  );
  const titles = [];
  const seen = new Set();
  let episodeHint = null;
  for (const res of results) {
    if (!res) continue;
    if (episodeHint == null && res.episodeHint != null) episodeHint = res.episodeHint;
    for (const title of res.candidates || []) {
      if (title && !seen.has(title)) {
        seen.add(title);
        titles.push(title);
      }
    }
  }
  return { ok: true, titles, episodeHint };
}

async function broadcastConfig(config) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (e) {
    return;
  }
  const messages = [
    { type: "CONTENT_SET_STYLE", style: config.style || {} },
    { type: "CONTENT_SET_SKIP", skip: config.skip || {} },
    { type: "CONTENT_SET_RULES", rules: config.rules || [] }
  ];
  await Promise.all(
    tabs.map(async (tab) => {
      let frames = [{ frameId: 0 }];
      try {
        const all = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
        if (all && all.length) frames = all;
      } catch (e) {}
      await Promise.all(
        frames.flatMap((frame) =>
          messages.map((message) =>
            chrome.tabs.sendMessage(tab.id, message, { frameId: frame.frameId }).catch(() => {})
          )
        )
      );
    })
  );
}

async function syncContentScripts() {
  const { config } = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  let existing = [];
  try {
    existing = await chrome.scripting.getRegisteredContentScripts();
  } catch (e) {
    existing = [];
  }
  const oldIds = existing.filter((s) => s.id.startsWith("danmu-")).map((s) => s.id);
  if (oldIds.length) await chrome.scripting.unregisterContentScripts({ ids: oldIds });

  const scripts = [];
  for (const rule of config.rules || []) {
    if (!rule.enabled || !Array.isArray(rule.patterns) || !rule.patterns.length) continue;
    scripts.push({
      id: `danmu-${rule.id}`,
      matches: rule.patterns,
      js: ["content.js"],
      runAt: "document_idle",
      allFrames: true
    });
  }
  if (scripts.length) await chrome.scripting.registerContentScripts(scripts);
}
