let tabId = null;
let state = null;
let popupConfig = null;
let editingRuleIndex = -1;
let saveTimer = null;
let actionBusy = false;
let statePollTimer = null;

const $ = (id) => document.getElementById(id);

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

async function autoResolveAndLoad(parsed) {
  const loadingText = `已识别《${parsed.name}》第 ${parsed.episode} 集，正在装填…`;
  setMessage(loadingText, "loading");
  setFlowStage("collect", loadingText);
  if (!(await requireContentScript())) {
    setFlowStage("idle", "无法注入弹幕层");
    return false;
  }
  const res = await chrome.runtime.sendMessage({
    type: "AUTO_RESOLVE",
    titles: [parsed.name],
    episodeHint: parsed.episode,
    videoKey: `popup::${parsed.name}::${parsed.episode}`
  });
  if (!res || !res.ok || !(res.comments || []).length) {
    throw new Error((res && res.reason) || "未能按该集装填弹幕");
  }
  await sendToAllFrames({
    type: "CONTENT_LOAD_DANMU",
    comments: res.comments,
    episode: res.episode,
    anime: res.anime || parsed.name
  });
  clearResults();
  $("episode").textContent = res.episode || "-";
  $("count").textContent = String(res.comments.length);
  await refreshState();
  setMessage(
    `已装填《${res.anime || parsed.name}》第 ${res.episode} 集 · ${res.comments.length} 条弹幕`,
    "success"
  );
  return true;
}

function setTag(el, text, ok) {
  el.innerHTML = "";
  const tag = document.createElement("span");
  const variant = ok === true ? "ok" : ok === false ? "no" : "";
  tag.className = `tag ${variant}`.trim();
  tag.textContent = text;
  el.appendChild(tag);
}

const FLOW_STAGE = {
  idle: { done: 0, active: -1 },
  collect: { done: 0, active: 0 },
  resolved: { done: 1, active: 1 },
  loaded: { done: 3, active: -1 }
};

function setFlowStage(stage, detail) {
  const flow = $("flow");
  if (!flow) return;
  const map = FLOW_STAGE[stage] || FLOW_STAGE.idle;
  flow.dataset.stage = stage;
  for (let i = 1; i <= 3; i++) {
    const step = $(`flowStep${i}`);
    if (!step) continue;
    step.classList.toggle("flow__step--done", i - 1 < map.done);
    step.classList.toggle("flow__step--active", i - 1 === map.active);
  }
  const detailEl = $("flowDetail");
  if (detailEl) detailEl.textContent = detail || "";
}

document.addEventListener("DOMContentLoaded", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id || null;

  $("searchBtn").addEventListener("click", doSearch);
  $("keyword").addEventListener("keydown", (e) => {
    if (e.key === "Enter") doSearch();
  });
  $("danmuToggle").addEventListener("change", setDanmuEnabled);
  $("exportLink").addEventListener("click", exportAss);
  $("autoMatchBtn").addEventListener("click", autoMatch);
  $("addCurrentSite").addEventListener("click", addCurrentSite);
  bindSettings();

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "DANMU_KEYWORD_MATCHED") {
      if (state && msg.url !== state.url) return;
      if (!$("keyword").value) $("keyword").value = msg.keyword;
      setMessage(`已识别弹幕关键字：${msg.keyword}`, "success");
      return;
    }
    if (msg.type === "DANMU_WIZARD_STATE") {
      if (state && msg.url !== state.url) return;
      if (typeof msg.loaded === "number" && msg.loaded > 0) {
        $("count").textContent = String(msg.loaded);
        if (msg.episode) $("episode").textContent = msg.episode;
        const pushedTitle = msg.anime || msg.keyword || "";
        if (pushedTitle) $("title").textContent = pushedTitle;
        const keyword = $("keyword").value.trim();
        if (!keyword) $("keyword").value = pushedTitle;
        syncPanelState();
      }
      refreshState();
    }
  });

  window.addEventListener("pagehide", () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = 0;
      commitNow();
    }
    if (statePollTimer) {
      clearInterval(statePollTimer);
      statePollTimer = null;
    }
  });

  await Promise.all([refreshState(), loadConfig(), loadDanmuToggle()]);
  statePollTimer = setInterval(syncLoadedState, 1600);
});

async function refreshState() {
  setMessage("");
  try {
    const resps = (await sendToAllFrames({ type: "CONTENT_GET_STATE" })).filter(
      (r) => r && r.ok
    );
    if (!resps.length) throw new Error("内容脚本无响应");
    // 播放器可能位于 iframe：合并各帧状态，取装填条数最多的那一帧作为主状态
    let res = resps[0];
    for (const r of resps) {
      if ((r.loaded || 0) > (res.loaded || 0)) res = r;
    }
    const firstOf = (key) => resps.map((r) => r[key]).find(Boolean) || "";
    res.title = res.title || firstOf("title");
    res.matchedKeyword = res.matchedKeyword || firstOf("matchedKeyword");
    res.lastResolvedAnime = res.lastResolvedAnime || firstOf("lastResolvedAnime");
    res.episode = res.episode || firstOf("episode");
    res.rule = res.rule || firstOf("rule");
    res.autoMatched = res.autoMatched || resps.some((r) => r.autoMatched);
    state = res;
    if (typeof res.enabled === "boolean") $("danmuToggle").checked = res.enabled;
    $("exportLink").disabled = !(res.loaded > 0);
    setTag($("ruleName"), res.rule || "未命中清单", !!res.rule);
    const manualKeyword = ($("keyword").value || "").trim();
    const displayTitle =
      res.matchedKeyword || res.lastResolvedAnime || manualKeyword || "-";
    $("title").textContent = displayTitle;
    $("episode").textContent = res.episode || "-";
    const ws = formatWizardState(res);
    $("wizardState").textContent = ws === "-" ? "" : ws;
    $("count").textContent = String(res.loaded || 0);
    const loaded = res.loaded || 0;
    if (loaded > 0) {
      setFlowStage("loaded", res.autoMatched ? "自动匹配完成" : "已装填");
    } else if ($("flow") && $("flow").dataset.stage === "loaded") {
      setFlowStage("idle", "等待匹配");
    }
    syncPanelState();
    const { config } = await chrome.runtime.sendMessage({ type: "GET_CONFIG" });
    const rule = (config.rules || []).find((r) => r.name === res.rule);
    const keyword = res.matchedKeyword || (res.matchState === "done" ? res.title : "");
    if (rule?.autoFill !== false && keyword && !$("keyword").value) {
      $("keyword").value = keyword;
    }
  } catch (e) {
    state = null;
    $("exportLink").disabled = true;
    setTag($("ruleName"), "未命中清单", false);
    $("title").textContent = "-";
    $("episode").textContent = "-";
    $("wizardState").textContent = "";
    $("count").textContent = "0";
    setMessage("当前网址不在清单中，仍可手动搜索；加载弹幕时会向当前页注入弹幕层。", "error");
    syncPanelState();
  }
}

function formatWizardState(res) {
  const names = { keyword: "选关键词", anime: "选作品", episode: "选剧集", done: "完成" };
  if (res.matchState === "done" && !res.wizardBusy) return "完成";
  if (!res.wizardStep) return "-";
  const step = names[res.wizardStep] || res.wizardStep;
  const prefix = res.wizardBusy ? "进行中 · " : res.wizardError ? "需处理 · " : "";
  return `${prefix}${step}${res.wizardStatus ? `：${res.wizardStatus}` : ""}`;
}

async function doSearch() {
  const keyword = $("keyword").value.trim();
  if (!keyword) {
    setMessage("请先输入搜索关键字", "error");
    setFlowStage("idle", "等待输入关键词");
    return;
  }
  const parsed = parseStructuredKeyword(keyword);
  if (parsed) {
    try {
      await autoResolveAndLoad(parsed);
    } catch (e) {
      setMessage(`按第 ${parsed.episode} 集装填失败：${e.message || e}`, "error");
      setFlowStage("idle", "按该集装填失败，可重试或手动选择");
    }
    return;
  }
  setMessage("正在搜索作品…", "loading");
  setFlowStage("collect", "正在搜索作品…");
  clearResults();
  try {
    const res = await chrome.runtime.sendMessage({
      type: "API_SEARCH_ANIME",
      keyword
    });
    if (!res || !res.ok) throw new Error(res?.error || "搜索失败");
    renderGroup("选择作品", res.items, (item) => item.animeTitle || item.title || item.name, loadEpisodes);
    setMessage(`找到 ${res.items.length} 个作品`);
    setFlowStage(res.items.length ? "resolved" : "idle",
      res.items.length ? `找到 ${res.items.length} 个作品，请选择` : "没有找到作品，请换个关键词");
  } catch (e) {
    setMessage(e.message || String(e), "error");
    setFlowStage("idle", "搜索失败，请重试");
  }
}

async function loadEpisodes(anime) {
  const animeName = anime.animeTitle || anime.title || anime.name || "";
  setMessage(`正在获取《${animeName}》剧集…`, "loading");
  setFlowStage("collect", `正在获取《${animeName}》剧集…`);
  clearResults();
  try {
    const res = await chrome.runtime.sendMessage({
      type: "API_SEARCH_EPISODES",
      anime: animeName,
      animeId: anime.animeId,
      animeTitle: animeName
    });
    if (!res || !res.ok) throw new Error(res?.error || "获取剧集失败");
    renderGroup(
      `选择剧集 · ${animeName}`,
      res.items,
      (item) => item.episodeTitle || item.title || item.name,
      loadComments
    );
    setMessage(`找到 ${res.items.length} 集`);
    setFlowStage(res.items.length ? "resolved" : "idle",
      res.items.length ? `找到 ${res.items.length} 集，请选择` : "该剧集暂无可装填内容");
  } catch (e) {
    setMessage(e.message || String(e), "error");
    setFlowStage("idle", "剧集获取失败，请重试");
  }
}

async function autoMatch() {
  if (actionBusy) return;
  actionBusy = true;
  const btn = $("autoMatchBtn");
  // 先给反馈，再干活：按钮切成 spinner，状态卡右侧立刻显示进度
  setBusy(btn, true);
  setWizardHint("匹配中…");
  setMessage("正在读取页面标题…", "loading");
  try {
    if (!(await requireContentScript())) {
      setWizardHint("");
      return;
    }
    try {
      let frames = [];
      try {
        frames = (await chrome.webNavigation.getAllFrames({ tabId })) || [];
      } catch (e) {}
      if (!frames.length) frames = [{ frameId: 0 }];
      const results = await Promise.all(
        frames.map((frame) =>
          chrome.tabs
            .sendMessage(tabId, { type: "CONTENT_AUTO_MATCH" }, { frameId: frame.frameId })
            .catch(() => null)
        )
      );
      const candidates = [];
      const seen = new Set();
      for (const res of results) {
        for (const text of res?.candidates || []) {
          if (seen.has(text)) continue;
          seen.add(text);
          candidates.push(text);
        }
      }

      for (let i = 0; i < candidates.length; i++) {
        const parsed = parseStructuredKeyword(candidates[i]);
        if (!parsed) continue;
        setWizardHint(`装填中… ${i + 1}/${candidates.length}`);
        try {
          if (await autoResolveAndLoad(parsed)) return;
        } catch (e) {
          console.info("[danmu] 结构化候选装填失败", e && e.message ? e.message : String(e));
        }
      }

      const list = $("keywordOptions");
      list.innerHTML = "";
      candidates.forEach((text) => {
        const option = document.createElement("option");
        option.value = text;
        list.appendChild(option);
      });
      if (!candidates.length) {
        setMessage("未能按规则定位到标题，请手动输入关键词后点「搜索」。", "error");
        setWizardHint("");
        return;
      }
      $("keyword").value = candidates[0];
      await refreshState();
      setMessage(`已找到 ${candidates.length} 个候选关键词，可下拉选择；点「搜索」加载弹幕。`, "success");
    } catch (e) {
      setMessage(`自动匹配失败：${e.message || String(e)}`, "error");
      setWizardHint("");
    }
  } finally {
    setBusy(btn, false);
    actionBusy = false;
    if (($("wizardState").textContent || "").trim() === "匹配中…") setWizardHint("");
  }
}

/* 按钮忙碌态：禁用并显示 spinner */
function setBusy(btn, busy) {
  if (!btn) return;
  btn.classList.toggle("is-busy", busy);
  btn.disabled = busy;
}

/* 状态卡右下角的临时进度提示，任何真实状态刷新都会把它覆盖掉 */
function setWizardHint(text) {
  $("wizardState").textContent = text || "";
}

async function ensureContentScript() {
  if (!tabId) return { ok: false, reason: "no-tab" };
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: ["https://*/*", "http://*/*"] });
  } catch (e) {}
  if (!granted) return { ok: false, reason: "permission" };

  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content.js"]
    });
  } catch (e) {}
  // 轮询代替固定等待：脚本本来就在页面时，第一次就能通，省掉近 1 秒空转
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, i === 0 ? 150 : 100));
    try {
      await chrome.tabs.sendMessage(tabId, { type: "CONTENT_PING" });
      return { ok: true };
    } catch (e) {}
  }
  return { ok: false, reason: "inject" };
}

async function requireContentScript() {
  const result = await ensureContentScript();
  if (result.ok) return true;
  setMessage(
    result.reason === "permission"
      ? "需要允许访问所有站点，才能把弹幕注入播放器 iframe。"
      : "当前页面无法注入弹幕层，请换到普通视频网页。",
    "error"
  );
  return false;
}

/* 向标签页内所有帧（含播放器 iframe）广播一条消息，返回各帧响应 */
async function sendToAllFrames(message) {
  let frames = [];
  try {
    frames = (await chrome.webNavigation.getAllFrames({ tabId })) || [];
  } catch (e) {}
  if (!frames.length) frames = [{ frameId: 0 }];
  return Promise.all(
    frames.map((frame) =>
      chrome.tabs.sendMessage(tabId, message, { frameId: frame.frameId }).catch(() => null)
    )
  );
}

async function loadComments(episode) {
  setMessage("正在准备弹幕层…", "loading");
  setFlowStage("collect", "正在准备弹幕层…");
  if (!(await requireContentScript())) {
    setFlowStage("idle", "无法注入弹幕层");
    return;
  }
  setMessage("正在获取弹幕…", "loading");
  setFlowStage("collect", "正在获取弹幕…");
  const target = { id: episode.episodeId || episode.commentId || episode.id, url: episode.url };
  try {
    const res = await chrome.runtime.sendMessage({ type: "API_GET_COMMENTS", ...target });
    if (!res || !res.ok) throw new Error(res?.error || "获取弹幕失败");
    const episodeLabel = episode.episodeTitle || episode.title || "";
    const sends = await sendToAllFrames({
      type: "CONTENT_LOAD_DANMU",
      comments: res.comments,
      episode: episodeLabel,
      anime: episode.animeTitle || ""
    });
    const send = sends.find((r) => r && r.ok) || null;
    if (!send || !send.ok) throw new Error("弹幕层未就绪，请重试");
    setMessage("", "");
    setFlowStage("loaded", `已装填 · ${episodeLabel}`);
    state = state || {};
    state.loaded = res.comments.length;
    $("count").textContent = String(res.comments.length);
    $("episode").textContent = episodeLabel || "-";
    const manualKeyword = ($("keyword").value || "").trim();
    const resolvedTitle = episode.animeTitle || manualKeyword || "";
    if (resolvedTitle) $("title").textContent = resolvedTitle;
    syncPanelState();
  } catch (e) {
    setMessage(e.message || String(e), "error");
    setFlowStage("idle", "弹幕加载失败，请重试");
  }
}

async function clearDanmu() {
  if (!(await requireContentScript())) return;
  try {
    await sendToAllFrames({ type: "CONTENT_CLEAR_DANMU" });
    $("count").textContent = "0";
    $("episode").textContent = "-";
    setFlowStage("idle", "已清空");
  } catch (e) {
    setFlowStage("idle", "清除失败，请重试");
  }
}

/* 弹幕总开关：持久化到 storage，并通知当前页即时生效 */
async function setDanmuEnabled() {
  const enabled = $("danmuToggle").checked;
  try {
    await chrome.storage.local.set({ danmuEnabled: enabled });
  } catch (e) {}
  if (!(await requireContentScript())) {
    setFlowStage("idle", enabled ? "已开启，刷新页面后生效" : "已关闭，刷新页面后生效");
    return;
  }
  try {
    await sendToAllFrames({ type: "CONTENT_SET_ENABLED", enabled });
    await refreshState();
    setMessage(enabled ? "弹幕已开启" : "弹幕已关闭", enabled ? "success" : "");
  } catch (e) {
    setMessage("当前页面无法响应，请刷新后重试", "error");
  }
}

async function loadDanmuToggle() {
  try {
    const { danmuEnabled = true } = await chrome.storage.local.get("danmuEnabled");
    $("danmuToggle").checked = danmuEnabled !== false;
  } catch (e) {
    $("danmuToggle").checked = true;
  }
}

async function exportAss() {
  if (typeof buildAssDanmu !== "function") {
    setMessage("导出模块未加载，请重新打开扩展后重试", "error");
    return;
  }

  let res;
  try {
    const resps = (await sendToAllFrames({ type: "CONTENT_EXPORT_DANMU" })).filter(
      (r) => r && r.ok
    );
    res = resps.find((r) => (r.comments || []).length) || resps[0] || null;
  } catch (e) {
    res = null;
  }
  if (!res || !res.ok) {
    setMessage("请先在当前页面装填弹幕，再导出 ASS 文件", "error");
    return;
  }

  const comments = res.comments || [];
  if (!comments.length) {
    setMessage("当前没有可导出的弹幕，请先装填弹幕", "error");
    return;
  }

  let style = popupConfig && popupConfig.style;
  try {
    const configRes = await chrome.runtime.sendMessage({ type: "GET_CONFIG" });
    if (configRes && configRes.ok) style = configRes.config.style;
  } catch (e) {}

  const ass = buildAssDanmu({
    comments,
    style,
    title: res.title,
    episode: res.episode
  });
  downloadText(ass, assFileName(res.title, res.episode));
  setMessage(`已导出 ${comments.length} 条弹幕为 ASS 文件`, "success");
}

function downloadText(text, filename) {
  const blob = new Blob(["\uFEFF", text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function assFileName(title, episode) {
  const clean = (value) => String(value || "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  const parts = ["弹幕", clean(title) || "danmu", clean(episode)].filter(Boolean);
  return `${parts.join("_")}.ass`;
}

async function addCurrentSite() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || !/^https?:\/\//.test(tab.url)) {
    setMessage("当前页面不是普通网页，无法生成网址规则。", "error");
    return;
  }
  let host;
  try {
    host = new URL(tab.url).host.replace(/:\d+$/, "");
  } catch (e) {
    setMessage("无法解析当前网址。", "error");
    return;
  }
  if (!host) {
    setMessage("无法解析当前网址。", "error");
    return;
  }

  switchTab("settings");
  openRuleEditor(-1);
  $("ruleNameField").value = host;
  $("rulePatternsField").value = `*://${host}/*`;
  $("ruleSelectorsField").value = [
    "h1",
    "h2",
    "[class*='title']",
    "[class*='name']",
    "meta[property='og:title']",
    "meta[name='title']"
  ].join("\n");
  setConfigStatus("已带入当前网站规则，确认后点「保存规则」。", "ok");
}

function renderGroup(title, items, getText, onClick) {
  const box = $("results");
  clearResults();
  const label = document.createElement("div");
  label.className = "group-title";
  label.textContent = `${title}（${items.length}）`;
  box.appendChild(label);
  for (const item of items) {
    const btn = document.createElement("button");
    btn.className = "result-item";
    btn.textContent = getText(item) || "(无标题)";
    btn.addEventListener("click", () => onClick(item));
    box.appendChild(btn);
  }
  syncPanelState();
}

function clearResults() {
  $("results").innerHTML = "";
  syncPanelState();
}

function setMessage(text, type = "") {
  const el = $("message");
  el.textContent = text || "";
  el.className = type;
}

/* 空态 / 结果态：未装填弹幕且无可选结果时进入空态 */
function syncPanelState() {
  const panel = $("panelDanmu");
  if (!panel) return;
  const loaded = Number($("count").textContent) || 0;
  const hasResults = $("results").children.length > 0;
  panel.classList.toggle("is-empty", loaded === 0 && !hasResults);
}

/* 轻量轮询：只在内容帧已装填弹幕时回填卡片，不覆盖当前提示与流程状态 */
async function syncLoadedState() {
  try {
    const resps = (await sendToAllFrames({ type: "CONTENT_GET_STATE" })).filter(
      (r) => r && r.ok
    );
    if (!resps.length) return;
    let res = resps[0];
    for (const r of resps) {
      if ((r.loaded || 0) > (res.loaded || 0)) res = r;
    }
    if (!(res.loaded > 0)) return;
    $("count").textContent = String(res.loaded);
    if (res.episode) $("episode").textContent = res.episode;
    const title = res.matchedKeyword || res.lastResolvedAnime || "";
    if (title) $("title").textContent = title;
    syncPanelState();
  } catch (e) {}
}

function bindSettings() {
  $("openSettings").addEventListener("click", () => switchTab("settings"));
  $("backToDanmu").addEventListener("click", () => switchTab("danmu"));

  for (const id of ["setCacheTTL", "setFontSize", "setSpeed", "setMaxLines", "setMaxCount"]) {
    $(id).addEventListener("input", () => {
      updatePreview();
      scheduleSave();
    });
  }
  $("setOpacity").addEventListener("input", () => {
    $("opacityValue").textContent = $("setOpacity").value;
    updatePreview();
    scheduleSave();
  });
  $("setRegion").addEventListener("input", () => {
    $("regionValue").textContent = `${Math.round(Number($("setRegion").value) * 100)}%`;
    updatePreview();
    scheduleSave();
  });
  $("setColor").addEventListener("input", () => {
    $("setColorText").value = $("setColor").value;
    updatePreview();
    scheduleSave();
  });
  $("setColorText").addEventListener("input", updatePreview);
  $("setColorText").addEventListener("change", commitNow);
  $("setApiBase").addEventListener("change", commitNow);

  $("addRuleInline").addEventListener("click", () => openRuleEditor(-1));
  $("cancelRule").addEventListener("click", closeRuleEditor);
  $("saveRuleInline").addEventListener("click", saveRuleInline);
  $("resetConfig").addEventListener("click", resetConfig);
}

function switchTab(name) {
  const settings = name === "settings";
  $("panelDanmu").hidden = settings;
  $("panelSettings").hidden = !settings;
  $("openSettings").hidden = settings;
  $("addCurrentSite").hidden = settings;
  $("backToDanmu").hidden = !settings;
  if (settings) {
    renderRuleList();
    updatePreview();
  }
}

async function loadConfig() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_CONFIG" });
    if (!res || !res.ok) throw new Error(res?.error || "读取配置失败");
    popupConfig = res.config;
    if (!Array.isArray(popupConfig.rules)) popupConfig.rules = [];
    fillConfigFields();
    renderRuleList();
  } catch (e) {
    setConfigStatus(e.message || String(e), "err");
  }
}

function fillConfigFields() {
  const c = popupConfig || {};
  const s = c.style || {};
  $("setApiBase").value = c.apiBase || "";
  $("setCacheTTL").value = c.cacheTTL ?? 300000;
  $("setFontSize").value = s.fontSize ?? 25;
  const color = normalizeColor(s.color) || "#ffffff";
  $("setColor").value = color;
  $("setColorText").value = s.color || "#ffffff";
  $("setOpacity").value = s.opacity ?? 0.9;
  $("opacityValue").textContent = String(s.opacity ?? 0.9);
  $("setRegion").value = s.region ?? 1;
  $("regionValue").textContent = `${Math.round(Number(s.region ?? 1) * 100)}%`;
  $("setSpeed").value = s.speed ?? 8;
  $("setMaxLines").value = s.maxLines ?? 8;
  $("setMaxCount").value = s.maxCount ?? 30;
  updatePreview();
}

function updatePreview() {
  const track = $("previewTrack");
  track.style.setProperty("--pv-size", `${clamp(Number($("setFontSize").value), 12, 60)}px`);
  track.style.setProperty("--pv-color", normalizeColor($("setColorText").value.trim()) || "#ffffff");
  track.style.setProperty("--pv-opacity", String(clamp(Number($("setOpacity").value), 0.1, 1)));
  track.style.setProperty("--pv-speed", `${clamp(Number($("setSpeed").value), 3, 30)}s`);
}

function clamp(value, min, max) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
}

function normalizeColor(value) {
  const s = String(value || "").trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  return null;
}

function collectConfig() {
  const c = popupConfig || {};
  const s = c.style || {};
  return {
    ...c,
    apiBase: $("setApiBase").value.trim().replace(/\/+$/, ""),
    cacheTTL: clamp(Number($("setCacheTTL").value), 0, 86400000),
    rules: (c.rules || []).map((r) => ({ ...r })),
    style: {
      ...s,
      fontSize: clamp(Number($("setFontSize").value), 12, 60),
      color: normalizeColor($("setColorText").value.trim()) || "#ffffff",
      opacity: clamp(Number($("setOpacity").value), 0.1, 1),
      region: clamp(Number($("setRegion").value), 0.15, 1),
      speed: clamp(Number($("setSpeed").value), 3, 30),
      maxLines: clamp(Number($("setMaxLines").value), 1, 30),
      maxCount: clamp(Number($("setMaxCount").value), 1, 400)
    }
  };
}

function validateConfig(cfg) {
  if (!cfg.apiBase || !/^https?:\/\//.test(cfg.apiBase)) {
    throw new Error("请填写有效的 API 地址（http 或 https）");
  }
  const ids = new Set();
  for (const rule of cfg.rules) {
    if (!rule.name) throw new Error("存在未命名的规则");
    if (!rule.id || ids.has(rule.id)) throw new Error(`规则 ID 重复或为空：${rule.id || "(空)"}`);
    ids.add(rule.id);
    if (!Array.isArray(rule.patterns) || !rule.patterns.length) {
      throw new Error(`规则「${rule.name}」没有网址模式`);
    }
    for (const pattern of rule.patterns) {
      if (!validPattern(pattern)) throw new Error(`无效的网址模式：${pattern}`);
    }
  }
}

function validPattern(pattern) {
  return /^(\*|https?):\/\/[^/]+\/.*$/.test(pattern);
}

function lines(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function scheduleSave() {
  clearTimeout(saveTimer);
  setConfigStatus("待保存…");
  saveTimer = setTimeout(() => {
    saveTimer = 0;
    saveConfig("已保存并即时生效");
  }, 400);
}

function commitNow(message = "已保存并即时生效") {
  clearTimeout(saveTimer);
  saveTimer = 0;
  return saveConfig(message);
}

async function saveConfig(message) {
  return commitConfig(collectConfig(), message);
}

async function commitConfig(cfg, message) {
  try {
    validateConfig(cfg);
    const origins = collectOrigins(cfg);
    if (origins.length) {
      const granted = await chrome.permissions.request({ origins }).catch(() => false);
      if (!granted) throw new Error("未授予站点权限，规则无法生效");
    }
    const res = await chrome.runtime.sendMessage({ type: "SAVE_CONFIG", config: cfg });
    if (!res || !res.ok) throw new Error(res?.error || "保存失败");
    popupConfig = cfg;
    fillConfigFields();
    setConfigStatus(message || "已保存并即时生效", "ok");
    return true;
  } catch (e) {
    setConfigStatus(e.message || String(e), "err");
    return false;
  }
}

function collectOrigins(cfg) {
  const origins = new Set();
  try {
    origins.add(new URL(cfg.apiBase).origin + "/*");
  } catch (e) {}
  for (const rule of cfg.rules || []) {
    for (const pattern of rule.patterns || []) {
      const origin = originFromPattern(pattern);
      if (origin) origins.add(origin);
    }
  }
  return [...origins];
}

function originFromPattern(pattern) {
  const m = String(pattern).match(/^(\*|https?):\/\/(\*|\*\.[^/]+|[^/]+)(\/.*)?$/);
  if (!m) return null;
  const scheme = m[1] === "*" ? "https" : m[1];
  const host = m[2];
  if (host === "*") return `${scheme}://*/*`;
  if (host.startsWith("*.")) return `${scheme}://${host.slice(2)}/*`;
  return `${scheme}://${host}/*`;
}

function renderRuleList() {
  const box = $("ruleList");
  box.innerHTML = "";
  const rules = popupConfig?.rules || [];
  if (!rules.length) {
    const empty = document.createElement("div");
    empty.className = "rule-empty";
    empty.textContent = "还没有站点规则。点「+ 新增规则」开始。";
    box.appendChild(empty);
    return;
  }
  rules.forEach((rule, index) => {
    const card = document.createElement("div");
    card.className = "rule-card";
    const head = document.createElement("div");
    head.className = "rule-head";

    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = rule.enabled !== false;
    toggle.title = "启用规则";
    toggle.addEventListener("change", async () => {
      const next = collectConfig();
      next.rules[index].enabled = toggle.checked;
      await commitConfig(next, "规则已更新，已打开页面同步生效");
    });

    const main = document.createElement("div");
    main.className = "rule-main";
    const title = document.createElement("span");
    title.className = "rule-title";
    title.textContent = rule.name || "(未命名)";
    const pattern = document.createElement("span");
    pattern.className = "rule-pattern";
    pattern.textContent = (rule.patterns || [])[0] || "—";
    pattern.title = (rule.patterns || []).join("\n");
    main.append(title, pattern);

    const edit = document.createElement("button");
    edit.className = "link";
    edit.textContent = "编辑";
    edit.addEventListener("click", () => openRuleEditor(index));

    const del = document.createElement("button");
    del.className = "link danger";
    del.textContent = "删除";
    del.addEventListener("click", async () => {
      if (!confirm(`删除规则「${rule.name || rule.id}」？`)) return;
      const next = collectConfig();
      next.rules.splice(index, 1);
      if (await commitConfig(next, "规则已删除并即时生效")) {
        if (editingRuleIndex === index) closeRuleEditor();
        else if (editingRuleIndex > index) editingRuleIndex -= 1;
        renderRuleList();
      }
    });

    head.append(toggle, main, edit, del);
    card.appendChild(head);
    box.appendChild(card);
  });
}

function openRuleEditor(index) {
  if (!popupConfig) return;
  editingRuleIndex = index;
  const rule = index >= 0
    ? popupConfig.rules[index]
    : { id: "", name: "", patterns: [], titleSelectors: [], enabled: true, autoFill: true, autoLoad: true };
  $("ruleNameField").value = rule.name || "";
  $("ruleIdField").value = rule.id || "";
  $("rulePatternsField").value = (rule.patterns || []).join("\n");
  $("ruleSelectorsField").value = (rule.titleSelectors || []).join("\n");
  $("ruleEnabledField").checked = rule.enabled !== false;
  $("ruleAutoFillField").checked = rule.autoFill !== false;
  $("ruleAutoLoadField").checked = !!rule.autoLoad;
  $("ruleEditor").hidden = false;
  $("ruleNameField").focus();
  $("ruleEditor").scrollIntoView({ block: "nearest" });
}

function closeRuleEditor() {
  $("ruleEditor").hidden = true;
  editingRuleIndex = -1;
}

async function saveRuleInline() {
  const name = $("ruleNameField").value.trim();
  if (!name) {
    setConfigStatus("请填写规则名称", "err");
    return;
  }
  const patterns = lines($("rulePatternsField").value);
  if (!patterns.length) {
    setConfigStatus("至少填写一条网址模式", "err");
    return;
  }
  for (const pattern of patterns) {
    if (!validPattern(pattern)) {
      setConfigStatus(`无效的网址模式：${pattern}`, "err");
      return;
    }
  }
  let id = $("ruleIdField").value.trim() || slugify(name);
  const exists = (popupConfig.rules || []).some((r, i) => i !== editingRuleIndex && r.id === id);
  if (exists) {
    setConfigStatus(`规则 ID 已存在：${id}`, "err");
    return;
  }
  const rule = {
    id,
    name,
    patterns,
    titleSelectors: lines($("ruleSelectorsField").value),
    enabled: $("ruleEnabledField").checked,
    autoFill: $("ruleAutoFillField").checked,
    autoLoad: $("ruleAutoLoadField").checked
  };
  const next = collectConfig();
  if (editingRuleIndex >= 0) next.rules[editingRuleIndex] = rule;
  else next.rules.push(rule);
  if (await commitConfig(next, "规则已保存并即时生效")) {
    const wasEditing = editingRuleIndex >= 0;
    closeRuleEditor();
    renderRuleList();
    if (wasEditing) setConfigStatus("规则已更新并即时生效", "ok");
  }
}

function slugify(name) {
  const base = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || `rule-${Date.now().toString(36)}`;
}

async function resetConfig() {
  if (!confirm("恢复默认配置？当前自定义设置将被覆盖。")) return;
  clearTimeout(saveTimer);
  try {
    const res = await chrome.runtime.sendMessage({ type: "RESET_CONFIG" });
    if (!res || !res.ok) throw new Error(res?.error || "恢复失败");
    popupConfig = res.config;
    if (!Array.isArray(popupConfig.rules)) popupConfig.rules = [];
    closeRuleEditor();
    fillConfigFields();
    renderRuleList();
    setConfigStatus("已恢复默认并即时生效", "ok");
  } catch (e) {
    setConfigStatus(e.message || String(e), "err");
  }
}

function setConfigStatus(text, type = "") {
  const el = $("configStatus");
  el.textContent = text || "";
  el.className = type || "";
}
