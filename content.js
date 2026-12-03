(() => {
  if (window.__danmuOverlayInjected__) return;
  window.__danmuOverlayInjected__ = true;

  const OVERLAY_ID = "__danmu_overlay__";
  const STYLE_ID = "__danmu_style__";
  const MATCH_BTN_ID = "__danmu_match_btn__";
  const MATCH_CARD_ID = "__danmu_match_card__";
  const TOAST_ID = "__danmu_toast__";
  const PICKER_ID = "__danmu_picker__";

  let config = null;
  let rule = null;
  let video = null;
  let overlay = null;
  let matchBtn = null;
  let matchCard = null;
  let toast = null;
  let matchedKeyword = "";
  let matchState = "idle";
  let wizard = {
    step: "keyword",
    status: "",
    busy: false,
    error: false,
    keyword: "",
    animes: [],
    episodes: [],
    anime: null
  };
  let wizardCandidates = [];
  let wizardOpen = false;
  let comments = [];
  let currentEpisode = "";
  let autoMatched = false;
  let emitted = 0;
  let lastTime = 0;
  let autoTried = false;
  let autoAttemptKey = "";
  let autoNoticeShown = false;
  let retryContext = { keyword: "", episodeHint: null };
  let picker = {
    open: false,
    step: "anime",
    title: "",
    keyword: "",
    animes: [],
    episodes: [],
    anime: null,
    busy: false,
    error: false,
    message: "",
    episodeHint: null
  };
  let pickerCard = null;
  let observer = null;
  let styleInjected = false;
  let videoReady = false;
  let loopStarted = false;
  let bindingsInstalled = false;
  let lastFullscreenEl = null;

  // 换集监测：记录已装填弹幕时的“地址+视频源”签名，变化即视为换集并自动重新装填
  let observedSignature = "";
  let loadedSignature = "";
  let loadedSrc = "";
  let loadedDuration = 0;
  let observedEpisodeNo = null;
  let lastLoadedPath = location.pathname;
  let episodeWatchdog = 0;
  let episodeReloadTimer = 0;
  let autoLoading = false;
  let autoLoadQueued = false;
  let watchTickTimer = 0;
  let lastEpCheckAt = 0;
  let switchStartedAt = 0;
  let endedPending = false;
  let lastResolvedAnime = "";
  const boundVideos = new WeakSet();

  const active = [];
  let laneCursor = 0;
  let topLaneCursor = 0;
  let bottomLaneCursor = 0;
  let overlayHomeParent = null;
  let lastVideoRect = null;
  let rectObserver = null;
  let settleTimer = 0;
  let danmuEnabled = true;

  init();

  async function init() {
    const res = await chrome.runtime.sendMessage({ type: "GET_CONFIG" });
    if (!res || !res.ok) return;
    config = res.config;
    rule = findRule(getPageUrl(), config.rules) || manualRule();

    // 弹幕总开关（与配置解耦，不受「保存设置」影响）
    try {
      const { danmuEnabled: flag = true } = await chrome.storage.local.get("danmuEnabled");
      danmuEnabled = flag !== false;
    } catch (e) {
      danmuEnabled = true;
    }
    // 其他标签页切换开关时同步
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes.danmuEnabled) {
          const next = changes.danmuEnabled.newValue !== false;
          if (next !== danmuEnabled) applyEnabled(next);
        }
      });
    } catch (e) {}

    injectStyle();
    watchVideo();
    installGlobalListeners();

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg.type === "CONTENT_PING") {
        sendResponse({ ok: true });
      } else if (msg.type === "CONTENT_GET_STATE") {
        sendResponse({
          ok: true,
          title: getTitle(),
          matchedKeyword,
          lastResolvedAnime,
          matchState,
          wizardStep: wizard.step,
          wizardStatus: wizard.status,
          wizardBusy: wizard.busy,
          wizardError: wizard.error,
          hasVideo: !!video,
          rule: rule ? rule.name : "",
          loaded: comments.length,
          enabled: danmuEnabled,
          episode: currentEpisode,
          autoMatched,
          url: location.href
        });
      } else if (msg.type === "CONTENT_MATCH_KEYWORD") {
        sendResponse({
          ok: true,
          candidates: collectCandidates(),
          episodeHint: detectActiveEpisode()
        });
      } else if (msg.type === "CONTENT_AUTO_MATCH") {
        refreshVideo();
        const candidates = collectCandidates();
        if (candidates.length) matchedKeyword = candidates[0];
        sendResponse({ ok: true, candidates });
      } else if (msg.type === "CONTENT_OPEN_WIZARD") {
        refreshVideo();
        openMatchCard();
        sendResponse({ ok: true });
      } else if (msg.type === "CONTENT_SHOW_BUTTON") {
        if (matchState === "done") {
          matchState = "idle";
          matchedKeyword = "";
        }
        mountMatchBtn();
        sendResponse({ ok: true });
      } else if (msg.type === "CONTENT_LOAD_DANMU") {
        autoMatched = false;
        loadComments(msg.comments || []);
        currentEpisode = msg.episode || "";
        if (msg.anime) {
          matchedKeyword = msg.anime;
          lastResolvedAnime = msg.anime;
        }
        notifyWizardState();
        sendResponse({ ok: true, count: comments.length });
      } else if (msg.type === "CONTENT_CLEAR_DANMU") {
        clearDanmu();
        sendResponse({ ok: true });
      } else if (msg.type === "CONTENT_SET_ENABLED") {
        applyEnabled(msg.enabled !== false);
        sendResponse({ ok: true, enabled: danmuEnabled });
      } else if (msg.type === "CONTENT_EXPORT_DANMU") {
        sendResponse({
          ok: true,
          comments: comments.slice().sort((a, b) => a.time - b.time),
          episode: currentEpisode,
          title: matchedKeyword || lastResolvedAnime || getTitle(),
          url: location.href
        });
      } else if (msg.type === "CONTENT_SET_STYLE") {
        config.style = { ...config.style, ...msg.style };
        applyStyle();
        refreshActiveStyle();
        relayoutActive();
        sendResponse({ ok: true });
      } else if (msg.type === "CONTENT_SET_RULES") {
        config.rules = Array.isArray(msg.rules) ? msg.rules : [];
        rule = findRule(getPageUrl(), config.rules) || manualRule();
        sendResponse({ ok: true, rule: rule.name });
      } else {
        sendResponse({ ok: false, error: "未知内容脚本消息" });
      }
      return true;
    });
  }

  function getPageUrl() {
    try {
      if (window.top !== window) {
        const topHref = window.top.location.href;
        if (topHref) return topHref;
      }
    } catch (e) {}
    return location.href;
  }

  function manualRule() {
    return {
      id: "manual",
      name: "手动模式",
      patterns: [],
      enabled: true,
      autoFill: false,
      autoLoad: false,
      titleSelectors: [
        "h1",
        "h2",
        "[class*='title']",
        "[class*='name']",
        "meta[property='og:title']",
        "meta[name='title']"
      ]
    };
  }

  function findRule(url, rules = []) {
    return (
      rules.find((r) => r.enabled && (r.patterns || []).some((p) => matchPattern(p, url))) || null
    );
  }

  function matchPattern(pattern, url) {
    const escaped = String(pattern)
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(url);
  }

  const KEYWORD_SELECTORS = [
    "h1", "h2", "h3", "h4", "h5",
    "[class*='title']", "[class*='name']", "[class*='video-title']",
    "[class*='film-name']", "[class*='movie-name']", "[class*='anime-title']",
    "[class*='drama-title']", "[class*='file-name']", "[class*='filename']",
    "[class*='file_name']",
    "[id*='title']", "[id*='name']",
    "[data-title]", "[data-name]", "figcaption"
  ];
  const NOISE =
    /^(首页|播放|登录|注册|搜索|导航|更多|全部|详情|视频|电影|电视剧|综艺|动漫|选集|剧集|下一集|上一集|正片|预告|花絮|完结|更新至.*集|第\d+集|收银台|充值|开通会员|会员|投屏|下载|客户端|扫码|二维码|广告|推广|客服|反馈|帮助|关于我们|隐私|协议|立即购买|付费|免费|分享|收藏|评论|倍速|清晰度|画质|全屏|字幕|设置|个人中心|我的|player\s*version\b.*|video\s*(volume|time|duration|speed|quality|rate)\s*:?.*|play\s*speed\s*:?.*|video\s*player\b.*|video\s*url\b.*|play\s*url\b.*|player\s*url\b.*|video\s*source\b.*|full\s*screen\b.*|loading\b.*|buffering\b.*|版本.*|v?\d+(\.\d+){1,4})$/i;

  // 形如 S01E29 的集数标记：出现在文件名里，说明这条候选就是当前播放内容
  const FILE_EPISODE = /(?:^|[\s._\-\[\]()])S\d{1,2}[\s._-]*E\d{1,4}(?:[\s._\-\[\]()]|$)/i;

  function collectCandidates() {
    const found = [];
    const seen = new Set();

    const add = (value, score) => {
      const s = cleanTitle(value);
      if (!s || s.length < 2 || s.length > 120 || NOISE.test(s)) return;
      const existing = found.find((f) => f.text === s);
      if (existing) {
        if (score > existing.score) existing.score = score;
        return;
      }
      seen.add(s);
      found.push({ text: s, score: score || 0 });
    };

    const readNode = (el, score) => {
      if (!el || el.nodeType !== 1) return;
      if (el.tagName === "META") return add(el.getAttribute("content"), score);
      add(el.textContent, score);
      add(el.getAttribute("title"), score - 1);
      add(el.getAttribute("aria-label"), score - 1);
      add(el.getAttribute("data-title"), score);
      add(el.getAttribute("data-name"), score);
      if (el.tagName === "IMG") add(el.getAttribute("alt"), score - 2);
    };

    const scanSelector = (root, score, selectors, step = 0) => {
      selectors.forEach((sel, i) => {
        let nodes;
        try {
          nodes = root.querySelectorAll(sel);
        } catch (e) {
          return;
        }
        const s = score - i * step;
        nodes.forEach((el, ni) => readNode(el, s - Math.min(ni, 6)));
      });
    };

    const siteSelectors = rule?.titleSelectors || [];

    // 第 1 优先级：站点规则里配置的标题选择器，按配置顺序给分，作为核心搜索规则
    scanSelector(document, 300, siteSelectors, 10);

    // 第 2 优先级：语义标题始终优先于播放器周边的控件文案
    scanSelector(document, 280, ["h1", "h2", "h3"], 6);

    // 第 3 层：以 video 为起点，逐层向上扫描兄弟节点与祖先（辅助定位播放器附近标题）
    if (video) {
      let node = video;
      for (let depth = 0; depth < 6 && node; depth++) {
        const parent = node.parentElement;
        if (!parent) break;
        const proximity = 110 - depth * 10;
        for (const sibling of parent.children) {
          if (sibling === node || sibling === video) continue;
          if (sibling.contains(video)) continue;
          if (isKeywordElement(sibling)) readNode(sibling, proximity + 2);
          scanSelector(sibling, proximity, siteSelectors.length ? siteSelectors : KEYWORD_SELECTORS, 4);
        }
        if (isKeywordElement(parent)) readNode(parent, proximity - 4);
        node = parent;
      }
    }

    // 第 3 层：通用标题选择器（兜底，防止规则与周边都没命中）
    scanSelector(document, 60, KEYWORD_SELECTORS, 2);

    // 第 4 层：开放图协议与页面标题（最后兜底，确保不会全部未命中）
    for (const sel of [
      "meta[property='og:title']",
      "meta[name='twitter:title']",
      "meta[itemprop='name']"
    ]) {
      try {
        readNode(document.querySelector(sel), 20);
      } catch (e) {}
    }
    add(document.title, 16);

    // 带 SxxExx 的文件名（雪中悍刀行 S01E29.mkv）比泛标题更精确，直接置顶：
    // 它既标明作品也标明集数，而 h1 / og:title 往往只是作品页的综合标题
    return found
      .map((c) => ({
        ...c,
        score: c.score + (c.text.length <= 80 && FILE_EPISODE.test(c.text) ? 800 : 0)
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 12)
      .map((c) => c.text);
  }

  function isKeywordElement(el) {
    if (!el || el.nodeType !== 1 || el === video) return false;
    if (el.tagName === "META") return false;
    if (/^H[1-5]$/.test(el.tagName)) return true;
    try {
      return el.matches(KEYWORD_SELECTORS.join(","));
    } catch (e) {
      return false;
    }
  }

  function getTitle() {
    const list = collectCandidates();
    if (list.length) {
      const first = list[0];
      // 短词只在确实被更长候选包含时才替换，避免把「繁花」「狂飙」这类真片名换掉
      if (first.length <= 4 && !/\d/.test(first)) {
        const better = list.find((t) => t.length > first.length && t.includes(first));
        if (better) return better;
      }
      return first;
    }
    // 页面结构没提供可用标题时，退到已识别的关键字 / 当前集名
    const fallback = cleanTitle(matchedKeyword) || cleanTitle(currentEpisode);
    if (fallback) return fallback;
    const docTitle = cleanTitle(document.title);
    return docTitle && !NOISE.test(docTitle) ? docTitle : "";
  }

  // 标题清洗用的词表：类型标签、站点名、宣传后缀
  const TITLE_TYPE =
    "国产剧|电视剧|电影|综艺|动漫|动画|纪录片|美剧|韩剧|日剧|港剧|台剧|泰剧|短剧|国漫|日漫|伦理片|动作片|喜剧片";
  const TITLE_SITE =
    "腾讯视频|爱奇艺|优酷|芒果TV|哔哩哔哩|bilibili|夸克网盘|夸克|西瓜视频|抖音|搜狐视频|咪咕视频|PP视频|新浪视频";
  const TITLE_TAIL =
    "在线观看|在线播放|免费观看|免费在线观看|高清完整版|高清正版|完整版|全集在线观看|全集|高清版|超清版|高清|超清|蓝光|1080P|4K|HD|电视剧|电影|综艺|动漫|纪录片";

  /**
   * 把页面标题洗成可搜索的片名。
   * 例：`雪中悍刀行(2021)【国产剧】 from tencent` → `雪中悍刀行`
   *     `庆余年 第二季_哔哩哔哩_bilibili` → `庆余年 第二季`
   */
  function cleanTitle(value) {
    let s = String(value || "").replace(/\s+/g, " ").trim();
    // 文件名形式的标题先去掉扩展名：雪中悍刀行 S01E29.mkv → 雪中悍刀行 S01E29
    s = s.replace(/\.(mp4|mkv|avi|rmvb|rm|mov|webm|flv|ts|m4v|wmv|mpeg|mpg)$/i, "");
    s = s.replace(/\s*[-|—_]\s*(洛雪TV|影视推荐).*$/i, "");
    // 抓取来源尾巴：「xxx from tencent」
    s = s.replace(/\s+from\s+[A-Za-z0-9.&_-]+(?:\s+[A-Za-z0-9.&_-]+){0,2}\s*$/i, "");
    // 年份、类型标签、站点名、宣传词经常层层叠在一起，循环剥到不再变化
    for (let i = 0; i < 6; i++) {
      const next = s
        .replace(/[（(]\s*(?:19|20)\d{2}\s*[)）]/g, " ")
        .replace(new RegExp(`^\\s*[【\\[（(]\\s*(?:${TITLE_TYPE})\\s*[】\\]）)]\\s*`, "i"), "")
        .replace(new RegExp(`\\s*[【\\[（(]\\s*(?:${TITLE_TYPE})\\s*[】\\]）)]`, "i"), "")
        .replace(new RegExp(`[\\s_\\-—|]+(?:${TITLE_SITE})\\s*$`, "i"), "")
        .replace(new RegExp(`\\s*[-|—_]?\\s*(?:${TITLE_TAIL})\\s*$`, "i"), "")
        .replace(/\s+/g, " ")
        .trim();
      if (next === s) break;
      s = next;
    }
    return s;
  }

  function openMatchCard() {
    matchState = "matching";
    wizardOpen = true;
    wizardCandidates = collectCandidates();
    wizard = {
      step: "keyword",
      status: wizardCandidates.length
        ? `已从视频周边定位到 ${wizardCandidates.length} 个候选标题，请选择。`
        : "未从视频周边定位到标题，请手动输入。",
      busy: false,
      error: false,
      keyword: "",
      episodeHint: null,
      animes: [],
      episodes: [],
      anime: null
    };
    renderWizard(wizardCandidates);
    hideMatchBtn();
    notifyWizardState();
  }

  function setWizard(patch) {
    wizard = { ...wizard, ...patch };
    notifyWizardState();
    if (!wizardOpen) return;
    renderWizard(wizardCandidates);
  }

  function notifyWizardState() {
    try {
      chrome.runtime
        .sendMessage({
          type: "DANMU_WIZARD_STATE",
          step: wizard.step,
          status: wizard.status,
          busy: wizard.busy,
          error: wizard.error,
          loaded: comments.length,
          keyword: matchedKeyword,
          anime: lastResolvedAnime || matchedKeyword,
          episode: currentEpisode,
          autoMatched,
          url: location.href
        })
        .catch(() => {});
    } catch (e) {}
  }

  async function chooseKeyword(text) {
    const keyword = cleanTitle(text);
    if (!keyword) return;
    const parsed = parseStructuredKeyword(keyword);
    const searchKeyword = parsed ? parsed.name : keyword;
    if (parsed) {
      matchedKeyword = parsed.name;
      notifyKeyword(parsed.name);
    } else {
      matchedKeyword = keyword;
      notifyKeyword(keyword);
    }
    autoTried = false;
    setWizard({
      step: "anime",
      status: parsed
        ? `已识别《${parsed.name}》第 ${parsed.episode} 集，正在搜索作品…`
        : `正在搜索《${keyword}》的作品…`,
      busy: true,
      error: false,
      keyword: searchKeyword,
      episodeHint: parsed ? parsed.episode : null,
      animes: [],
      episodes: [],
      anime: null
    });
    try {
      const res = await chrome.runtime.sendMessage({
        type: "API_SEARCH_ANIME",
        keyword: searchKeyword
      });
      if (!res || !res.ok) throw new Error(res?.error || "作品搜索失败");
      const animes = res.items || [];
      if (!animes.length) {
        setWizard({
          step: "keyword",
          status: `没有找到与「${keyword}」匹配的作品，请换一个关键词重试。`,
          busy: false,
          error: true,
          animes: []
        });
        return;
      }
      setWizard({
        status: `找到 ${animes.length} 个作品，请选择目标作品。`,
        busy: false,
        animes
      });
    } catch (e) {
      setWizard({
        step: "keyword",
        status: `搜索失败：${e.message || e}`,
        busy: false,
        error: true
      });
    }
  }

  async function chooseAnime(anime) {
    const name =
      anime.animeTitle || anime.title || anime.name || anime.anime || wizard.keyword || "";
    setWizard({
      step: "episode",
      status: `正在获取《${name}》的剧集…`,
      busy: true,
      error: false,
      anime,
      episodes: []
    });
    try {
      const res = await chrome.runtime.sendMessage({
        type: "API_SEARCH_EPISODES",
        anime: name,
        animeId: anime.animeId,
        animeTitle: name
      });
      if (!res || !res.ok) throw new Error(res?.error || "剧集获取失败");
      const episodes = res.items || [];
      if (!episodes.length) {
        setWizard({
          step: "anime",
          status: `《${name}》没有可加载的剧集，请换一个作品。`,
          busy: false,
          error: true,
          episodes: []
        });
        return;
      }
      setWizard({
        status: `找到 ${episodes.length} 集，请选择要装填的剧集。`,
        busy: false,
        episodes
      });
    } catch (e) {
      setWizard({
        step: "anime",
        status: `剧集获取失败：${e.message || e}`,
        busy: false,
        error: true
      });
    }
  }

  async function chooseEpisode(episode) {
    const label = episode.episodeTitle || episode.title || episode.name || "该集";
    setWizard({
      status: `正在获取《${label}》的弹幕…`,
      busy: true,
      error: false
    });
    try {
      const target = {
        id: episode.episodeId || episode.commentId || episode.cid || episode.id,
        url: episode.url || episode.videoUrl || episode.playUrl
      };
      const res = await chrome.runtime.sendMessage({ type: "API_GET_COMMENTS", ...target });
      if (!res || !res.ok) throw new Error(res?.error || "弹幕获取失败");
      const loaded = (res.comments || []).length;
      if (!loaded) {
        setWizard({
          status: `《${label}》暂时没有弹幕，可换一集或手动搜索。`,
          busy: false,
          error: true
        });
        return;
      }
      loadComments(res.comments);
      currentEpisode = label;
      matchState = "done";
      autoMatched = false;
      {
        const animeName =
          (wizard.anime &&
            (wizard.anime.animeTitle || wizard.anime.title || wizard.anime.name || wizard.anime.anime)) ||
          "";
        if (animeName) {
          matchedKeyword = animeName;
          lastResolvedAnime = animeName;
        }
      }
      setWizard({
        status: `已装填 ${loaded} 条弹幕 · ${label}`,
        busy: false,
        error: false
      });
      showToast(`已装填 ${loaded} 条弹幕`, { stage: "loaded" });
    } catch (e) {
      setWizard({
        status: `弹幕获取失败：${e.message || e}`,
        busy: false,
        error: true
      });
    }
  }

  function backWizard() {
    if (wizard.step === "episode") {
      setWizard({ step: "anime", status: "请重新选择作品。", busy: false, error: false });
    } else if (wizard.step === "anime") {
      setWizard({
        step: "keyword",
        status: `关键词：${wizard.keyword || "未选择"}，请确认或重新选择。`,
        busy: false,
        error: false
      });
    }
  }

  function closeMatchCard(restore = true) {
    wizardOpen = false;
    if (matchCard) matchCard.style.display = "none";
    if (restore) {
      if (matchState === "matching") matchState = "idle";
      wizard.busy = false;
      mountMatchBtn();
    }
  }

  function notifyKeyword(keyword) {
    try {
      chrome.runtime
        .sendMessage({ type: "DANMU_KEYWORD_MATCHED", keyword, url: location.href })
        .catch(() => {});
    } catch (e) {}
  }

  function installGlobalListeners() {
    if (bindingsInstalled) return;
    bindingsInstalled = true;
    window.addEventListener("resize", () => {
      updateOverlayRect(true);
      updateMatchBtnRect();
      updateMatchCardRect();
      updatePickerRect();
    });
    window.addEventListener("scroll", () => {
      updateOverlayRect();
      updateMatchBtnRect();
      updateMatchCardRect();
      updatePickerRect();
    }, true);
    document.addEventListener("fullscreenchange", () => {
      mountOverlay();
      mountMatchBtn();
      const parent = document.fullscreenElement || document.documentElement;
      if (matchCard && matchCard.parentElement !== parent) parent.appendChild(matchCard);
      if (pickerCard && pickerCard.parentElement !== parent) parent.appendChild(pickerCard);
      updateMatchCardRect();
      updatePickerRect();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && picker.open) {
        e.stopPropagation();
        closePicker();
        return;
      }
      if (e.key === "Escape" && wizardOpen) {
        e.stopPropagation();
        closeMatchCard(true);
      }
    }, true);
    document.addEventListener("play", (e) => {
      // 页面切到另一个 video 元素（换集重建播放器时常见），立刻接管
      const el = e.target;
      if (el && el.tagName === "VIDEO" && el !== video && el.isConnected) {
        video = el;
        onVideoReady();
      }
    }, true);
    document.addEventListener("pointerdown", (e) => {
      if (picker.open) {
        if (pickerCard && pickerCard.contains(e.target)) return;
        closePicker();
        return;
      }
      if (!wizardOpen) return;
      if (matchCard && matchCard.contains(e.target)) return;
      if (matchBtn && matchBtn.contains(e.target)) return;
      closeMatchCard(true);
    }, true);
  }

  function mountMatchBtn() {
    // 取词按钮已由弹窗「自动匹配」取代，网页内不再显示。
    return;
    if (!rule) return;
    if (!matchBtn) {
      matchBtn = document.createElement("button");
      matchBtn.id = MATCH_BTN_ID;
      matchBtn.type = "button";
      matchBtn.setAttribute("aria-label", "取词：选择弹幕搜索关键字");
      matchBtn.style.cssText = [
        "position:fixed",
        "z-index:2147483647",
        "height:26px",
        "padding:0 10px 0 9px",
        "display:inline-flex",
        "align-items:center",
        "gap:7px",
        "border:1px solid #dce5c8",
        "border-left:3px solid #5d8a3a",
        "border-radius:9px",
        "background:#fdfdf6",
        "color:#3b4a2f",
        "font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace",
        "letter-spacing:.1em",
        "cursor:pointer",
        "pointer-events:auto",
        "box-shadow:0 4px 14px rgba(44,58,36,.18)",
        "opacity:1",
        "display:inline-flex",
        "visibility:visible"
      ].join(";");
      matchBtn.textContent = "▸ 取词";
      matchBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        onMatchBtnClick();
      });
    }
    if (matchState === "done") return;
    const parent = document.fullscreenElement || document.documentElement;
    if (matchBtn.parentElement !== parent) parent.appendChild(matchBtn);
    matchBtn.style.opacity = "1";
    matchBtn.style.display = "inline-flex";
    matchBtn.style.visibility = "visible";
    setMatchBtnState(matchState);
    updateMatchBtnRect();
  }

  function onMatchBtnClick() {
    if (wizardOpen) {
      closeMatchCard(true);
      return;
    }
    refreshVideo();
    if (!video) {
      showToast("未找到视频，请播放后再点「取词」");
      return;
    }
    openMatchCard();
  }

  function refreshVideo() {
    const found = findVideo();
    if (!found) return;
    if (found !== video || !videoReady) {
      video = found;
      onVideoReady();
    }
  }

  function updateMatchBtnRect() {
    if (!matchBtn || matchState === "done") return;
    const r = video && video.getBoundingClientRect();
    const anchorRight = r && r.width ? r.right : window.innerWidth;
    const anchorTop = r && r.height ? r.top : 0;
    matchBtn.style.left = `${Math.max(8, anchorRight - 92)}px`;
    matchBtn.style.top = `${anchorTop + 10}px`;
    updateMatchCardRect();
  }

  function updateMatchCardRect() {
    if (!matchCard || matchCard.style.display === "none") return;
    const r = video && video.getBoundingClientRect();
    const anchorRight = r && r.width ? r.right : window.innerWidth;
    const anchorTop = r && r.height ? r.top : 0;
    const width = Math.min(320, window.innerWidth - 24);
    matchCard.style.width = `${width}px`;
    matchCard.style.left = `${Math.max(12, anchorRight - width - 10)}px`;
    matchCard.style.top = `${anchorTop + 44}px`;
  }

  function setMatchBtnState(state) {
    if (!matchBtn) return;
    matchBtn.title = state === "matching" ? "正在取词…" : "点击选择弹幕搜索关键字";
  }

  function renderWizard(candidates) {
    if (!matchCard) {
      matchCard = document.createElement("div");
      matchCard.id = MATCH_CARD_ID;
      matchCard.style.cssText = [
        "position:fixed",
        "z-index:2147483647",
        "display:none",
        "background:#fdfdf6",
        "color:#3b4a2f",
        "border:1px solid #dce5c8",
        "border-radius:12px",
        "box-shadow:0 18px 48px rgba(44,58,36,.22)",
        "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif",
        "pointer-events:auto",
        "overflow:hidden"
      ].join(";");
      matchCard.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 13px 10px;border-bottom:1px solid #dce5c8;background:linear-gradient(180deg,#f6f9e9,transparent)">
          <span style="font:600 10px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.14em;color:#5d8a3a">幕伴 / 自动装填</span>
          <button class="dmc-close" aria-label="关闭" style="display:grid;place-items:center;width:22px;height:22px;border:0;border-radius:50%;background:transparent;color:#8b9c76;font:16px/1 sans-serif;cursor:pointer;padding:0">×</button>
        </div>
        <div class="dmc-steps" style="display:flex;gap:0;padding:10px 13px 0"></div>
        <div class="dmc-status" style="margin:9px 13px 2px;padding:8px 10px;background:#f1f6e4;border:1px solid #c9d9a8;border-radius:9px;font:11px/1.5 ui-monospace,Menlo,monospace;color:#456c2b"><span class="dmc-spin" hidden></span><span class="dmc-status-text"></span></div>
        <div class="dmc-list" style="padding:6px 7px;max-height:216px;overflow:auto"></div>
        <div class="dmc-foot" style="display:flex;gap:6px;padding:10px 13px;border-top:1px solid #dce5c8;background:rgba(246,249,233,.7)">
          <input class="dmc-input" placeholder="或手动输入标题" style="flex:1;min-width:0;background:#fffef8;border:1px solid #dce5c8;border-radius:8px;color:#3b4a2f;padding:7px 9px;font:12px sans-serif;outline:none" />
          <button class="dmc-use" style="border:1px solid #d79a20;border-radius:999px;background:linear-gradient(180deg,#f2c25a,#e8ad35);color:#4a3a12;padding:6px 12px;font:600 11px ui-monospace,Menlo,monospace;cursor:pointer">使用</button>
        </div>
      `;
      matchCard.querySelector(".dmc-close").addEventListener("click", (e) => {
        e.stopPropagation();
        closeMatchCard(true);
      });
      matchCard.querySelector(".dmc-use").addEventListener("click", (e) => {
        e.stopPropagation();
        chooseKeyword(matchCard.querySelector(".dmc-input").value);
      });
      matchCard.querySelector(".dmc-input").addEventListener("keydown", (e) => {
        if (e.key === "Enter") chooseKeyword(e.target.value);
        e.stopPropagation();
      });
      const parent = document.fullscreenElement || document.documentElement;
      parent.appendChild(matchCard);
    }

    renderWizardSteps();
    renderWizardStatus();
    renderWizardList(candidates);
    matchCard.style.display = "block";
    updateMatchCardRect();
  }

  function renderWizardSteps() {
    const box = matchCard.querySelector(".dmc-steps");
    box.innerHTML = "";
    const steps = [
      ["keyword", "关键词"],
      ["anime", "作品"],
      ["episode", "剧集"]
    ];
    const order = ["keyword", "anime", "episode"];
    const activeIdx = order.indexOf(wizard.step);
    steps.forEach(([key, label], i) => {
      if (i) {
        const sep = document.createElement("span");
        sep.style.cssText = "flex:1;height:1px;background:#dce5c8;align-self:center;margin:0 6px";
        box.appendChild(sep);
      }
      const node = document.createElement("span");
      const active = i === activeIdx;
      const done = i < activeIdx;
      node.textContent = `${done ? "✓" : i + 1} ${label}`;
      node.style.cssText = [
        "font:10px/1 ui-monospace,Menlo,monospace",
        "letter-spacing:.06em",
        "white-space:nowrap",
        `color:${active ? "#5d8a3a" : done ? "#8fae63" : "#9aa98a"}`
      ].join(";");
      box.appendChild(node);
    });
  }

  function renderWizardStatus() {
    const el = matchCard.querySelector(".dmc-status");
    const textEl = el.querySelector(".dmc-status-text");
    const spin = el.querySelector(".dmc-spin");
    textEl.textContent = wizard.status || "准备就绪";
    spin.hidden = !wizard.busy;
    const palette = wizard.error
      ? { bg: "#fbe9dd", border: "#e4c3ad", text: "#a15534" }
      : wizard.busy
        ? { bg: "#fbf1d8", border: "#ecd39a", text: "#8a6412" }
        : { bg: "#e9f3d7", border: "#b7d08e", text: "#456c2b" };
    el.style.background = palette.bg;
    el.style.borderColor = palette.border;
    el.style.color = palette.text;
    el.style.fontWeight = wizard.busy || wizard.error ? "600" : "400";
    textEl.textContent = `${wizard.error ? "! " : ""}${textEl.textContent}`;
  }

  function renderWizardList(candidates) {
    const list = matchCard.querySelector(".dmc-list");
    const foot = matchCard.querySelector(".dmc-foot");
    list.innerHTML = "";

    if (wizard.step === "keyword") {
      foot.style.display = "flex";
      const items = candidates || [];
      if (!items.length) {
        list.appendChild(emptyRow("未定位到标题候选，请在下方手动输入。"));
      }
      items.forEach((text, i) => {
        list.appendChild(makeRow(text, i === 0, () => chooseKeyword(text)));
      });
      if (retryContext.keyword || retryContext.episodeHint != null) {
        const hint = retryContext.episodeHint;
        list.appendChild(
          makeRow(`⚡ 按当前集快速重试${hint != null ? `（第 ${hint} 集）` : ""}`, false, () =>
            quickRetry(
              matchCard.querySelector(".dmc-input").value ||
                wizard.keyword ||
                retryContext.keyword
            )
          )
        );
      }
      return;
    }

    if (wizard.step === "anime") {
      foot.style.display = "none";
      if (wizard.busy) {
        list.appendChild(emptyRow("正在搜索作品…"));
        return;
      }
      wizard.animes.forEach((anime, i) => {
        const text = anime.animeTitle || anime.title || anime.name || anime.anime || "(未命名作品)";
        const meta = anime.animeId ? `#${anime.animeId}` : "";
        list.appendChild(makeRow(text, false, () => chooseAnime(anime), meta));
      });
      list.appendChild(makeRow("‹ 返回重新选择关键词", false, backWizard));
      return;
    }

    if (wizard.step === "episode") {
      foot.style.display = "none";
      if (wizard.busy) {
        list.appendChild(emptyRow("正在获取剧集与弹幕…"));
        return;
      }
      wizard.episodes.forEach((ep, i) => {
        const text = ep.episodeTitle || ep.title || ep.name || `第 ${i + 1} 集`;
        const recommended =
          wizard.episodeHint != null && extractEpisodeNo(text, true) === wizard.episodeHint;
        list.appendChild(
          makeRow(text, recommended || (wizard.episodeHint == null && i === 0), () => chooseEpisode(ep), recommended ? "当前" : "")
        );
      });
      list.appendChild(makeRow("‹ 返回重新选择作品", false, backWizard));
    }
  }

  function makeRow(text, highlight, onClick, meta) {
    const item = document.createElement("button");
    const baseBg = highlight ? "#fbf1d8" : "transparent";
    const baseBorder = highlight ? "#e0c07a" : "transparent";
    item.style.cssText = [
      "display:flex",
      "justify-content:space-between",
      "align-items:center",
      "gap:8px",
      "width:calc(100% - 14px)",
      "margin:2px 7px",
      "text-align:left",
      "border:1px solid",
      baseBorder,
      "border-radius:8px",
      "background:" + baseBg,
      "color:#3b4a2f",
      "padding:8px 10px",
      "font:12px/1.4 sans-serif",
      "cursor:pointer"
    ].join(";");
    const label = document.createElement("span");
    label.textContent = text;
    label.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
    item.appendChild(label);
    if (meta) {
      const tag = document.createElement("span");
      tag.textContent = meta;
      tag.style.cssText = "font:9px ui-monospace,Menlo,monospace;color:#8b9c76;flex-shrink:0";
      item.appendChild(tag);
    }
    item.title = text;
    item.addEventListener("mouseenter", () => {
      item.style.background = "#eaf2d9";
      item.style.borderColor = "#b7d08e";
    });
    item.addEventListener("mouseleave", () => {
      item.style.background = baseBg;
      item.style.borderColor = baseBorder;
    });
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return item;
  }

  function emptyRow(text) {
    const el = document.createElement("div");
    el.style.cssText = "padding:12px 8px;font-size:12px;color:#8b9c76";
    el.textContent = text;
    return el;
  }

  function hideMatchBtn() {
    if (matchBtn) matchBtn.style.display = "none";
  }

  function showToast(text, options = {}) {
    if (!toast) {
      toast = document.createElement("div");
      toast.id = TOAST_ID;
    }
    const parent = document.fullscreenElement || document.documentElement;
    if (toast.parentElement !== parent) parent.appendChild(toast);

    toast.textContent = "";
    const body = document.createElement("span");
    body.className = "dmc-toast-body";
    const mark = document.createElement("span");
    mark.className = "dmc-toast-mark";
    mark.dataset.stage = options.stage || "info";
    const label = document.createElement("span");
    label.className = "dmc-toast-label";
    label.textContent = text;
    body.append(mark, label);
    toast.appendChild(body);
    toast.dataset.stage = options.stage || "info";
    let action = toast.querySelector("button");
    if (options.actionText && typeof options.onAction === "function") {
      if (!action) {
        action = document.createElement("button");
        action.className = "dmc-toast-action";
        action.addEventListener("click", (e) => {
          e.stopPropagation();
          toast.classList.remove("show");
          options.onAction();
        });
        toast.appendChild(action);
      }
      action.textContent = ` ${options.actionText}`;
    } else if (action) {
      action.remove();
    }
    toast.classList.add("show");
    clearTimeout(showToast.timer);
    showToast.timer = 0;
    if (!options.persistent) {
      const duration = options.duration || (options.actionText ? 8000 : 2600);
      showToast.timer = setTimeout(() => toast.classList.remove("show"), duration);
    }
  }

  function hideToast() {
    if (!toast) return;
    clearTimeout(showToast.timer);
    toast.classList.remove("show");
  }

  function createPickerCard() {
    if (pickerCard) return pickerCard;
    pickerCard = document.createElement("div");
    pickerCard.id = PICKER_ID;
    pickerCard.innerHTML = `
      <div class="dmp-head">
        <span class="dmp-eyebrow">幕伴 / 选择</span>
        <button class="dmp-close" type="button" aria-label="取消选择">×</button>
      </div>
      <div class="dmp-match">
        <div class="dmp-label">当前视频 · 已匹配标题</div>
        <div class="dmp-title"></div>
      </div>
      <div class="dmp-steps"><span class="dmp-step"></span><span class="dmp-step"></span></div>
      <div class="dmp-step-labels"><span>01 弹幕作品</span><span>02 目标集数</span></div>
      <div class="dmp-search">
        <input type="text" placeholder="输入作品名重新搜索" />
        <button type="button">搜索</button>
      </div>
      <div class="dmp-list"></div>
      <div class="dmp-foot">
        <span class="dmp-status"><span class="dmp-spin" hidden></span><span class="dmp-status-text"></span></span>
        <button class="dmp-back" type="button" hidden>返回</button>
        <button class="dmp-cancel" type="button">取消</button>
      </div>
    `;
    pickerCard.querySelector(".dmp-close").addEventListener("click", (e) => {
      e.stopPropagation();
      closePicker();
    });
    pickerCard.querySelector(".dmp-cancel").addEventListener("click", (e) => {
      e.stopPropagation();
      closePicker();
    });
    pickerCard.querySelector(".dmp-back").addEventListener("click", (e) => {
      e.stopPropagation();
      backPicker();
    });
    pickerCard.querySelector(".dmp-search button").addEventListener("click", (e) => {
      e.stopPropagation();
      pickerSearch(pickerCard.querySelector(".dmp-search input").value);
    });
    pickerCard.querySelector(".dmp-search input").addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") pickerSearch(e.target.value);
    });
    const parent = document.fullscreenElement || document.documentElement;
    parent.appendChild(pickerCard);
    return pickerCard;
  }

  function openPicker(info = {}) {
    const animes = Array.isArray(info.animes) ? info.animes : [];
    createPickerCard();
    picker = {
      open: true,
      step: "anime",
      title: info.title || "当前视频",
      keyword: info.keyword || info.title || "",
      animes,
      episodes: [],
      anime: null,
      busy: false,
      error: !animes.length,
      message: animes.length
        ? `找到 ${animes.length} 部作品，选择弹幕来源。`
        : "没有匹配到弹幕作品，输入作品名搜索或取消。",
      episodeHint: info.episodeHint ?? null
    };
    pickerCard.querySelector(".dmp-search input").value = picker.keyword;
    renderPicker();
    updatePickerRect();
    hideToast();
  }

  function closePicker() {
    picker.open = false;
    picker.busy = false;
    if (pickerCard) pickerCard.style.display = "none";
  }

  function setPicker(patch) {
    picker = { ...picker, ...patch };
    if (picker.open) renderPicker();
  }

  function renderPicker() {
    if (!pickerCard || !picker.open) return;
    pickerCard.style.display = "block";
    pickerCard.querySelector(".dmp-title").textContent = picker.title;
    const steps = pickerCard.querySelectorAll(".dmp-step");
    steps[0].className = `dmp-step ${picker.step === "anime" ? "active" : "done"}`;
    steps[1].className = `dmp-step ${picker.step === "episode" ? "active" : ""}`;
    const labels = pickerCard.querySelectorAll(".dmp-step-labels span");
    labels[0].className = picker.step === "anime" ? "active" : "";
    labels[1].className = picker.step === "episode" ? "active" : "";
    pickerCard.querySelector(".dmp-search").style.display =
      picker.step === "anime" ? "flex" : "none";
    pickerCard.querySelector(".dmp-back").hidden = picker.step !== "episode";
    const status = pickerCard.querySelector(".dmp-status");
    const statusText = status.querySelector(".dmp-status-text");
    const statusSpin = status.querySelector(".dmp-spin");
    statusText.textContent = `${picker.busy ? "" : picker.error ? "! " : "· "}${picker.message}`;
    statusSpin.hidden = !picker.busy;
    status.className = `dmp-status ${picker.busy ? "busy" : picker.error ? "error" : ""}`;

    const list = pickerCard.querySelector(".dmp-list");
    list.innerHTML = "";
    if (picker.step === "anime") {
      if (picker.busy) {
        list.appendChild(pickerRow("正在搜索作品…", false));
        return;
      }
      if (!picker.animes.length) {
        const empty = document.createElement("div");
        empty.className = `dmp-empty${picker.error ? " error" : ""}`;
        empty.textContent = picker.message || "没有找到弹幕作品，试试换个关键词。";
        list.appendChild(empty);
        return;
      }
      picker.animes.forEach((anime, i) => {
        const name = anime.animeTitle || anime.title || anime.name || anime.anime || "未命名作品";
        const meta = anime.animeId ? `#${anime.animeId}` : "";
        list.appendChild(pickerRow(name, i === 0, () => pickerChooseAnime(anime), meta));
      });
      return;
    }

    if (picker.busy) {
      list.appendChild(pickerRow("正在获取剧集…", false));
      return;
    }
    if (!picker.episodes.length) {
      const empty = document.createElement("div");
      empty.className = `dmp-empty${picker.error ? " error" : ""}`;
      empty.textContent = picker.message || "该作品暂无可加载的剧集，请返回换一部作品。";
      list.appendChild(empty);
      return;
    }
    picker.episodes.forEach((ep, i) => {
      const label = ep.episodeTitle || ep.title || ep.name || `第 ${i + 1} 集`;
      const recommended =
        picker.episodeHint != null && extractEpisodeNo(label) === picker.episodeHint;
      list.appendChild(
        pickerRow(label, recommended, () => pickerChooseEpisode(ep), recommended ? "当前" : "")
      );
    });
  }

  function pickerRow(text, highlight, onClick, meta) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = `dmp-row${highlight ? " recommended" : ""}`;
    const main = document.createElement("span");
    main.className = "dmp-main";
    main.textContent = text;
    item.appendChild(main);
    if (meta) {
      const tag = document.createElement("span");
      tag.className = "dmp-meta";
      tag.textContent = meta;
      item.appendChild(tag);
    }
    item.title = text;
    if (onClick) {
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick();
      });
    }
    return item;
  }

  function updatePickerRect() {
    if (!pickerCard) return;
    const r = video && video.getBoundingClientRect();
    const width = Math.min(360, window.innerWidth - 24);
    pickerCard.style.width = `${width}px`;
    pickerCard.style.left = `${Math.max(
      12,
      (r && r.width ? r.right : window.innerWidth) - width - 10
    )}px`;
    pickerCard.style.top = `${(r && r.height ? r.top : 0) + 44}px`;
  }

  async function pickerSearch(keyword) {
    const kw = cleanTitle(keyword);
    if (!kw) return;
    const parsed = parseStructuredKeyword(kw);
    const searchKw = parsed ? parsed.name : kw;
    setPicker({
      keyword: searchKw,
      episodeHint: parsed ? parsed.episode : picker.episodeHint,
      busy: true,
      error: false,
      message: parsed ? `已识别第 ${parsed.episode} 集，正在搜索《${searchKw}》…` : `正在搜索《${kw}》…`,
      animes: [],
      episodes: []
    });
    try {
      const res = await chrome.runtime.sendMessage({ type: "API_SEARCH_ANIME", keyword: searchKw });
      if (!res || !res.ok) throw new Error(res?.error || "作品搜索失败");
      const animes = res.items || [];
      if (!animes.length) {
        setPicker({
          step: "anime",
          busy: false,
          error: true,
          animes: [],
          message: `没有找到与「${kw}」匹配的作品，换个关键词试试。`
        });
        return;
      }
      setPicker({
        step: "anime",
        busy: false,
        error: false,
        animes,
        message: `找到 ${animes.length} 部作品，选择弹幕来源。`
      });
    } catch (e) {
      setPicker({ busy: false, error: true, message: `搜索失败：${e.message || e}` });
    }
  }

  async function pickerChooseAnime(anime) {
    const name =
      anime.animeTitle || anime.title || anime.name || anime.anime || picker.keyword || "";
    setPicker({
      step: "episode",
      anime,
      episodes: [],
      busy: true,
      error: false,
      message: `正在获取《${name}》的剧集…`
    });
    try {
      const res = await chrome.runtime.sendMessage({
        type: "API_SEARCH_EPISODES",
        anime: name,
        animeId: anime.animeId,
        animeTitle: name
      });
      if (!res || !res.ok) throw new Error(res?.error || "剧集获取失败");
      const episodes = res.items || [];
      if (!episodes.length) {
        setPicker({
          step: "anime",
          busy: false,
          error: true,
          episodes: [],
          message: `《${name}》暂无可加载的剧集，换一部作品试试。`
        });
        return;
      }
      setPicker({
        step: "episode",
        busy: false,
        error: false,
        episodes,
        message: `找到 ${episodes.length} 集，选择目标集数。`
      });
    } catch (e) {
      setPicker({
        step: "anime",
        busy: false,
        error: true,
        message: `剧集获取失败：${e.message || e}`
      });
    }
  }

  async function pickerChooseEpisode(episode) {
    const label = episode.episodeTitle || episode.title || episode.name || "该集";
    setPicker({ busy: true, error: false, message: `正在获取《${label}》的弹幕…` });
    try {
      const target = {
        id: episode.episodeId || episode.commentId || episode.cid || episode.id,
        url: episode.url || episode.videoUrl || episode.playUrl
      };
      const res = await chrome.runtime.sendMessage({ type: "API_GET_COMMENTS", ...target });
      if (!res || !res.ok) throw new Error(res?.error || "弹幕获取失败");
      const loaded = res.comments || [];
      if (!loaded.length) {
        setPicker({
          busy: false,
          error: true,
          message: `《${label}》暂无弹幕，换一集试试。`
        });
        return;
      }
      const animeName = picker.anime
        ? picker.anime.animeTitle || picker.anime.title || picker.anime.name || ""
        : "";
      applyResolved({ comments: loaded, episode: label, anime: animeName }, false);
      closePicker();
      showToast(`已装填 ${loaded.length} 条弹幕 · ${label}`, { duration: 3000, stage: "loaded" });
    } catch (e) {
      setPicker({ busy: false, error: true, message: `弹幕获取失败：${e.message || e}` });
    }
  }

  function backPicker() {
    if (picker.step !== "episode" || picker.busy) return;
    setPicker({
      step: "anime",
      episodes: [],
      busy: false,
      error: false,
      message: "换一部作品，或重新搜索关键词。"
    });
  }

  function findVideo(root = document) {
    // 页面上可能有多个 video（预览图、广告、隐藏残留），挑“真正正在播放/最接近播放”的那个
    let best = null;
    let bestScore = -1;
    const consider = (el) => {
      if (!el || el.nodeType !== 1) return;
      const score = scoreVideo(el);
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    };
    const scan = (node) => {
      node.querySelectorAll("video").forEach(consider);
      for (const el of node.querySelectorAll("*")) {
        if (el.shadowRoot) scan(el.shadowRoot);
      }
    };
    scan(root);
    if (root === document) {
      for (const iframe of document.querySelectorAll("iframe")) {
        try {
          const doc = iframe.contentDocument;
          if (!doc) continue;
          scan(doc);
        } catch (e) {}
      }
    }
    return best;
  }

  function scoreVideo(el) {
    let score = 0;
    try {
      if (!el.paused && !el.ended) score += 100;
      if (el.currentTime > 1) score += 50;
      if (el.readyState > 0) score += 10;
      const r = el.getBoundingClientRect();
      score += Math.min(40, (r.width * r.height) / 20000);
    } catch (e) {}
    return score;
  }

  function watchVideo() {
    video = findVideo();
    if (video) onVideoReady();

    observer = new MutationObserver(() => {
      // 播放器可能整块重建（换集时常见），旧 video 已脱离文档时重新定位
      if (!video || !video.isConnected) {
        const found = findVideo();
        if (found && found !== video) {
          video = found;
          onVideoReady();
        }
      }
    });
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true
    });

    const poll = setInterval(() => {
      if (video) {
        clearInterval(poll);
        return;
      }
      const found = findVideo();
      if (found) {
        video = found;
        clearInterval(poll);
        onVideoReady();
      }
    }, 400);
  }

  function onVideoReady() {
    if (videoReady) clearDanmu();
    videoReady = true;
    if (!overlayHomeParent) overlayHomeParent = document.body || document.documentElement;
    mountOverlay();
    setupRectObserver();
    bindVideoEvents();

    observedSignature = getSourceSignature();

    lastTime = video.currentTime || 0;
    if (!loopStarted) {
      loopStarted = true;
      loop();
    }
    startEpisodeWatchdog();
    tryAutoLoad();
  }

  function bindVideoEvents() {
    if (!video || boundVideos.has(video)) return;
    boundVideos.add(video);
    video.addEventListener("seeked", resetDanmu);
    video.addEventListener("emptied", onVideoEmptied);
    // MSE/hls.js 换集常不改 src，只发这些事件；借机复查是否换集
    for (const type of ["loadstart", "loadedmetadata", "durationchange", "ended"]) {
      video.addEventListener(type, scheduleWatchTick);
    }
    video.addEventListener("ended", () => {
      endedPending = true;
    });
    video.addEventListener("play", () => {
      scheduleWatchTick();
    });
  }

  function scheduleWatchTick() {
    if (watchTickTimer) return;
    watchTickTimer = setTimeout(() => {
      watchTickTimer = 0;
      try {
        episodeWatchTick();
      } catch (e) {}
    }, 250);
  }

  function onVideoEmptied() {
    // 换集/换源时先 emptied：立刻清屏，避免用上一集弹幕继续播放；
    // 保留 currentEpisode 与 loadedSignature，供换集判定使用。
    clearActive();
    comments = [];
    emitted = 0;
    laneCursor = 0;
    topLaneCursor = 0;
    bottomLaneCursor = 0;
    autoMatched = false;
  }

  function currentVideoSrc() {
    return video && video.isConnected ? video.currentSrc || video.src || "" : "";
  }

  function getSourceSignature() {
    return `${location.href}::${currentVideoSrc()}`;
  }

  function rememberLoadedSource() {
    observedSignature = getSourceSignature();
    loadedSignature = observedSignature;
    loadedSrc = currentVideoSrc();
    lastLoadedPath = location.pathname;
    loadedDuration = videoDuration();
    observedEpisodeNo = detectActiveEpisode();
    endedPending = false;
  }

  function videoDuration() {
    const d = video && Number.isFinite(video.duration) ? video.duration : 0;
    return d > 0 ? d : 0;
  }

  let idleTicks = 0;

  function startEpisodeWatchdog() {
    if (episodeWatchdog) return;
    episodeWatchdog = setInterval(() => {
      try {
        episodeWatchTick();
      } catch (e) {}
    }, 700);
  }

  function episodeWatchTick() {
    if (!video || !video.isConnected) {
      // 播放器可能被整块替换，低频兜底再找一次（正常由 MutationObserver / play 事件负责）
      if (++idleTicks % 5 !== 0) return;
      const found = findVideo();
      if (found && found !== video) {
        video = found;
        onVideoReady();
      }
      return;
    }
    idleTicks = 0;
    const sig = getSourceSignature();
    if (!observedSignature) {
      observedSignature = sig;
      return;
    }
    if (sig !== observedSignature) {
      observedSignature = sig;
      handleSourceChanged();
      return;
    }
    checkDurationShift();
    checkEpisodeLabelChange();
  }

  function checkDurationShift() {
    // 部分播放器换集时复用同一个 blob 源（hls.js/MSE），URL 与 src 都不变，
    // 只能通过总时长突变判断片源已切换。
    if (!loadedSignature || !video || video.readyState < 1) return;
    const d = videoDuration();
    if (!d) return;
    if (!loadedDuration) {
      loadedDuration = d;
      return;
    }
    const diff = Math.abs(d - loadedDuration);
    if (diff < 3 && diff / loadedDuration < 0.02) return;
    loadedDuration = d;
    handleSourceChanged();
  }

  function checkEpisodeLabelChange() {
    // 页面“当前集”标识变化是换集的强信号（夸克网盘等站点换集不改 src）
    const now = Date.now();
    if (now - lastEpCheckAt < 2000) return;
    lastEpCheckAt = now;
    const ep = detectActiveEpisode();
    if (ep == null) return;
    if (observedEpisodeNo != null && ep !== observedEpisodeNo) {
      observedEpisodeNo = ep;
      handleSourceChanged();
      return;
    }
    observedEpisodeNo = ep;
  }

  function handleSourceChanged() {
    // 视频位于 iframe 内时，由 iframe 内的内容脚本负责换集装填，避免重复提示
    if (!video || (video.ownerDocument && video.ownerDocument !== document)) return;
    const autoEnabled = !!(rule && rule.autoLoad);
    if (location.pathname !== lastLoadedPath) {
      // SPA 内跳转了页面：规则要重新判定；标题与已匹配作品不符时说明换了片
      lastLoadedPath = location.pathname;
      rule = findRule(getPageUrl(), config.rules) || manualRule();
      const known = matchedKeyword || lastResolvedAnime || "";
      if (known && !isSameShow(getTitle(), known)) {
        matchState = "idle";
        matchedKeyword = "";
        lastResolvedAnime = "";
      }
    }
    if (!loadedSignature) {
      // 尚未成功装填过弹幕，当作首次装填再试一次
      if (autoEnabled) {
        tryAutoLoad();
      } else if (matchedKeyword || lastResolvedAnime) {
        autoResolveNextEpisode(null);
      }
      return;
    }
    const srcNow = currentVideoSrc();
    if (loadedSrc && !srcNow) {
      // 旧源被临时摘除，等新源挂上再判定
      return;
    }
    if (!loadedSrc && srcNow) {
      // 装填时播放器还没有源，本次只是源就绪，不算换集
      rememberLoadedSource();
      return;
    }
    handleEpisodeSwitch(extractEpisodeNo(currentEpisode, true), autoEnabled);
  }

  function handleEpisodeSwitch(prevEpisodeNo, autoEnabled) {
    const now = Date.now();
    // 多个换集信号（src/时长/集数标识/ended 续播）可能同时触发，做一次防抖
    if (now - switchStartedAt < 2500) return;
    switchStartedAt = now;
    clearActive();
    comments = [];
    currentEpisode = "";
    autoMatched = false;
    emitted = 0;
    laneCursor = 0;
    topLaneCursor = 0;
    bottomLaneCursor = 0;
    loadedSignature = "";
    loadedSrc = "";
    notifyWizardState();

    const knownAnime = matchedKeyword || lastResolvedAnime || "";
    if (autoEnabled || knownAnime) {
      showToast("检测到剧集切换，正在获取新弹幕…", { persistent: true, stage: "collect" });
      scheduleEpisodeReload(prevEpisodeNo, 0);
      return;
    }

    matchState = "idle";
    const title = getTitle();
    showToast("检测到剧集切换，点此重新匹配弹幕", {
      actionText: "重新匹配",
      onAction: () => openPicker({ title, keyword: title, animes: [], episodeHint: prevEpisodeNo })
    });
  }

  function isSameShow(pageTitle, keyword) {
    const a = String(pageTitle || "").replace(/\s+/g, "");
    const b = String(keyword || "").replace(/\s+/g, "");
    if (!a || !b) return false;
    if (a.includes(b) || b.includes(a)) return true;
    const chars = new Set(a);
    const set = new Set(b);
    let hit = 0;
    for (const ch of set) if (chars.has(ch)) hit++;
    return hit / set.size >= 0.5;
  }

  function scheduleEpisodeReload(prevEpisodeNo, attempt) {
    clearTimeout(episodeReloadTimer);
    const delay = attempt ? 600 : 500;
    episodeReloadTimer = setTimeout(async () => {
      if (!video || !video.isConnected) return;
      // 等页面把新一集的 DOM 标识渲染完成再装填，避免拉回上一集的弹幕
      const ep = detectActiveEpisode();
      const stale = prevEpisodeNo != null && ep != null && ep === prevEpisodeNo;
      if (stale && attempt < 5) {
        scheduleEpisodeReload(prevEpisodeNo, attempt + 1);
        return;
      }
      autoAttemptKey = "";
      autoNoticeShown = false;
      // 显式带上目标集数：DOM 已指向新的一集就用它；
      // DOM 没更新（或仍停留在旧集）时，按“上一集 + 1”推断自动连播的目标集
      const hint =
        ep != null && ep !== prevEpisodeNo
          ? ep
          : prevEpisodeNo != null
            ? prevEpisodeNo + 1
            : ep;

      if (rule && rule.autoLoad) {
        tryAutoLoad(0, hint);
        return;
      }

      // 手动模式：基于上次匹配到的作品，直接按新集续取
      const ok = await autoResolveNextEpisode(hint);
      if (!ok) {
        matchState = "idle";
        const title = getTitle();
        showToast("检测到剧集切换，点此重新匹配弹幕", {
          actionText: "重新匹配",
          onAction: () => openPicker({ title, keyword: title, animes: [], episodeHint: hint })
        });
      }
    }, delay);
  }

  async function autoResolveNextEpisode(hint) {
    const anime = matchedKeyword || lastResolvedAnime || "";
    if (!anime) return false;
    try {
      const res = await chrome.runtime.sendMessage({
        type: "AUTO_RESOLVE",
        titles: [anime],
        episodeHint: hint,
        videoKey: `${getVideoKey()}::next::${anime}::${hint}`
      });
      // hint 存在时要求确实按集命中，避免误装回第一集
      if (res && res.ok && (res.comments || []).length && (hint == null || res.episodeFromHint)) {
        hideToast();
        applyResolved(res, true);
        const label = res.episode || (hint != null ? `第 ${hint} 集` : anime);
        showToast(`已自动切换到 ${label}，装填 ${res.comments.length} 条弹幕`, {
          duration: 3000,
          stage: "loaded"
        });
        return true;
      }
    } catch (e) {
      console.info("[danmu] 换集自动装填失败", e && e.message ? e.message : String(e));
    }
    return false;
  }

  function setupRectObserver() {
    if (rectObserver) {
      try { rectObserver.disconnect(); } catch (e) {}
      rectObserver = null;
    }
    if (typeof ResizeObserver === "undefined" || !video) return;
    rectObserver = new ResizeObserver(() => updateOverlayRect(true));
    rectObserver.observe(video);
  }

  function getVideoKey() {
    const src = video && (video.currentSrc || video.src || "");
    return `${location.href}::${src}`;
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

  function extractEpisodeNo(text, allowBareNumber = false) {
    const s = String(text || "").trim();
    let m = s.match(/第\s*0*(\d+)\s*[集话]/);
    if (!m) m = s.match(/[SE]0*\d+E0*(\d+)/i);
    if (!m) m = s.match(/EP\s*0*(\d+)/i);
    if (!m) m = s.match(/#0*(\d+)/);
    if (!m && allowBareNumber) m = s.match(/^0*(\d{1,3})$/);
    return m ? parseInt(m[1], 10) : null;
  }

  function detectActiveEpisode() {
    const selectors = [
      "a.active", "a[class*='active' i]", "a.current", "a[class*='current' i]",
      "a[aria-current]", "a[class*='selected' i]", "a.on", "a[class*='playing' i]",
      "li.active a", "li.current a", ".active > a", ".current > a", "[aria-current] > a",
      // 剧集列表常用非 <a> 元素（夸克网盘等）
      "[class*='episode' i][class*='active' i]", "[class*='episode' i][class*='current' i]",
      "[class*='ep-item' i][class*='active' i]", "[class*='ep-item' i][class*='current' i]",
      "[class*='play-item' i][class*='active' i]", "[class*='play-item' i][class*='current' i]",
      "[role='option'][aria-selected='true']", "[aria-checked='true']"
    ];
    for (const sel of selectors) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch (e) {
        continue;
      }
      for (const el of Array.from(nodes).slice(0, 30)) {
        const text = (el.textContent || "").trim();
        const no = extractEpisodeNo(text, true);
        if (no != null) return no;
        for (const attr of ["title", "data-episode", "data-ep", "data-num", "href"]) {
          const no2 = extractEpisodeNo(el.getAttribute(attr) || "", true);
          if (no2 != null) return no2;
        }
      }
    }
    return null;
  }

  function findEpisodeHint(titles) {
    const active = detectActiveEpisode();
    if (active != null) return active;
    const sources = [...(titles || []), document.title];
    try {
      const nodes = document.querySelectorAll(
        "[class*='episode' i],[id*='episode' i],[class*='ep-num' i],[id*='ep-num' i],h2,h3,h4,h5"
      );
      for (const el of Array.from(nodes).slice(0, 40)) {
        const text = (el.textContent || "").trim();
        if (text && text.length <= 40) sources.push(text);
      }
    } catch (e) {}
    for (const source of sources) {
      const no = extractEpisodeNo(source);
      if (no != null) return no;
    }
    const urlEp = location.href.match(/[?&#/]ep(?:isode)?[=/]0*(\d+)/i);
    return urlEp ? parseInt(urlEp[1], 10) : null;
  }

  async function collectAutoInfoAcrossFrames() {
    try {
      const res = await chrome.runtime.sendMessage({ type: "AUTO_COLLECT_TITLES" });
      if (res && res.ok && Array.isArray(res.titles)) {
        return { titles: res.titles, episodeHint: res.episodeHint ?? null };
      }
    } catch (e) {}
    return { titles: collectCandidates(), episodeHint: detectActiveEpisode() };
  }

  async function tryAutoLoad(retry = 0, hint = null) {
    if (autoLoading) {
      // 上一次自动装填还在进行中（常见于刚换集），稍后补一次，避免新集被漏掉
      if (!autoLoadQueued) {
        autoLoadQueued = true;
        setTimeout(() => {
          autoLoadQueued = false;
          tryAutoLoad(retry, hint);
        }, 1000);
      }
      return;
    }
    if (!rule || !rule.autoLoad || !video) return;
    if (video.ownerDocument && video.ownerDocument !== document) return;
    const key = getVideoKey();
    if (autoAttemptKey === key) return;
    autoLoading = true;
    try {
      await runAutoLoad(retry, key, hint);
    } finally {
      autoLoading = false;
    }
  }

  async function runAutoLoad(retry, key, hint) {
    const autoInfo = await collectAutoInfoAcrossFrames();
    let candidates = autoInfo.titles;
    if (matchedKeyword && !candidates.includes(matchedKeyword)) {
      candidates.unshift(matchedKeyword);
    }
    if (!candidates.length && retry < 6) {
      setTimeout(() => tryAutoLoad(retry + 1, hint), 700);
      return;
    }
    autoAttemptKey = key;
    autoNoticeShown = false;
    candidates = candidates.slice(0, 3);
    const episodeHint =
      hint != null ? hint : autoInfo.episodeHint != null ? autoInfo.episodeHint : findEpisodeHint(candidates);

    for (const title of candidates) {
      const parsed = parseStructuredKeyword(title);
      if (!parsed) continue;
      try {
        const res = await chrome.runtime.sendMessage({
          type: "AUTO_RESOLVE",
          titles: [parsed.name],
          episodeHint: parsed.episode,
          videoKey: `${key}::structured::${parsed.name}::${parsed.episode}`
        });
        if (res && res.ok && res.episodeFromHint && (res.comments || []).length) {
          hideToast();
          showToast(`已按《${parsed.name}》第 ${parsed.episode} 集装填 ${res.comments.length} 条弹幕`, {
            stage: "loaded"
          });
          applyResolved(res, true);
          return;
        }
      } catch (e) {
        console.info("[danmu] 结构化标题装填失败", e && e.message ? e.message : String(e));
      }
    }

    console.info("[danmu] 标题匹配候选", {
      titles: candidates,
      episodeHint,
      activeEpisode: autoInfo.episodeHint
    });
    showToast(`正在匹配《${candidates[0] || "当前视频"}》的弹幕…`, {
      persistent: true,
      stage: "collect"
    });

    let matched = null;
    for (const title of candidates) {
      try {
        const res = await chrome.runtime.sendMessage({
          type: "API_SEARCH_ANIME",
          keyword: title
        });
        if (res && res.ok && (res.items || []).length) {
          matched = { title, animes: res.items };
          break;
        }
      } catch (e) {
        console.info("[danmu] 作品搜索失败", e && e.message ? e.message : String(e));
      }
    }

    if (!matched) {
      console.info("[danmu] 标题匹配失败", { titles: candidates });
      showToast(`没有找到《${candidates[0] || "当前视频"}》的弹幕，点此手动选择`, {
        actionText: "手动选择",
        onAction: () =>
          openPicker({
            title: candidates[0] || "当前视频",
            keyword: candidates[0] || "",
            animes: [],
            episodeHint
          })
      });
      return;
    }

    console.info("[danmu] 标题匹配成功", {
      title: matched.title,
      count: matched.animes.length,
      episodeHint
    });

    if (episodeHint != null) {
      showToast(`已确定《${matched.title}》第 ${episodeHint} 集，正在装填弹幕…`, {
        persistent: true,
        stage: "resolved"
      });
      let res = null;
      try {
        res = await chrome.runtime.sendMessage({
          type: "AUTO_RESOLVE",
          titles: [matched.title],
          episodeHint,
          videoKey: `${key}::auto::${episodeHint}`
        });
      } catch (e) {
        console.info("[danmu] 按集自动装填失败", e && e.message ? e.message : String(e));
      }
      if (res && res.ok && res.episodeFromHint && (res.comments || []).length) {
        hideToast();
        showToast(`已按第 ${episodeHint} 集自动装填 ${res.comments.length} 条弹幕`, {
          duration: 2600,
          stage: "loaded"
        });
        applyResolved(res, true);
        return;
      }
      console.info("[danmu] 按集自动装填未命中，改为手动选择", {
        reason: res && res.reason,
        tried: res && res.tried,
        episodeHint
      });
    }

    openPicker({
      title: matched.title,
      keyword: matched.title,
      animes: matched.animes,
      episodeHint
    });
  }

  function applyResolved(res, auto = false) {
    loadComments(res.comments || []);
    currentEpisode = res.episode || "";
    matchState = "done";
    autoMatched = auto;
    if (res.anime) {
      matchedKeyword = res.anime;
      lastResolvedAnime = res.anime;
    }
    notifyWizardState();
  }

  function notifyAutoFailure(res, candidates, episodeHint) {
    autoNoticeShown = true;
    retryContext = { keyword: candidates[0] || matchedKeyword || "", episodeHint };
    console.info("[danmu] 自动装填未命中", {
      titles: candidates,
      reason: (res && res.reason) || "unknown",
      tried: (res && res.tried) || 0,
      episodeHint
    });
    showToast("自动装填未命中，可改词后按当前集重试", {
      actionText: "改词重试",
      onAction: openRetryCard
    });
  }

  function openRetryCard() {
    openMatchCard();
    const input = matchCard && matchCard.querySelector(".dmc-input");
    if (input) input.value = retryContext.keyword || "";
    const hint = retryContext.episodeHint;
    setWizard({
      status: `「${retryContext.keyword || "当前标题"}」未命中，可改词后按当前集${
        hint != null ? `（第 ${hint} 集）` : ""
      }快速重试。`,
      keyword: retryContext.keyword || ""
    });
  }

  async function quickRetry(keyword) {
    const kw = cleanTitle(keyword);
    if (!kw) return;
    const parsed = parseStructuredKeyword(kw);
    const searchKw = parsed ? parsed.name : kw;
    const episodeHint = parsed ? parsed.episode : retryContext.episodeHint;
    matchedKeyword = searchKw;
    notifyKeyword(searchKw);
    setWizard({
      step: "keyword",
      status: `正在按第 ${episodeHint ?? "当前"} 集重试《${searchKw}》…`,
      busy: true,
      error: false,
      keyword: searchKw,
      episodeHint
    });
    console.info("[danmu] 改词重试关键词", { keyword: searchKw, episodeHint });
    try {
      const res = await chrome.runtime.sendMessage({
        type: "AUTO_RESOLVE",
        titles: [searchKw],
        episodeHint,
        videoKey: `${getVideoKey()}::retry::${searchKw}::${episodeHint}`
      });
      if (res && res.ok && (res.comments || []).length) {
        applyResolved(res, true);
        closeMatchCard(true);
        return;
      }
      setWizard({
        status: `仍未能按「${kw}」装填弹幕，可继续在下方选择作品与剧集。`,
        busy: false,
        error: true
      });
    } catch (e) {
      setWizard({ status: `重试失败：${e.message || e}`, busy: false, error: true });
    }
  }

  function injectStyle() {
    if (styleInjected || document.getElementById(STYLE_ID)) return;
    styleInjected = true;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${OVERLAY_ID} {
        position: absolute;
        z-index: 2147483647;
        pointer-events: none;
        overflow: hidden;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
      }
      #${OVERLAY_ID}[popover] {
        margin: 0;
        inset: auto;
        border: 0;
        padding: 0;
        background: transparent;
      }
      #${OVERLAY_ID} .dm {
        position: absolute;
        left: 0;
        top: 0;
        white-space: nowrap;
        will-change: transform;
        text-shadow: 1px 1px 2px #000, -1px -1px 2px #000, 0 0 3px #000;
        line-height: 1.3;
        transform: translate3d(-99999px, 0, 0);
      }
      #${MATCH_BTN_ID}:hover { border-color: #7fa64c; color: #456c2b; }
      #${MATCH_CARD_ID} input:focus { border-color: #5d8a3a !important; box-shadow: 0 0 0 3px rgba(93,138,58,.12); }
      #${MATCH_CARD_ID} .dmc-list::-webkit-scrollbar { width: 6px; }
      #${MATCH_CARD_ID} .dmc-list::-webkit-scrollbar-thumb { background: #c3d3a6; border-radius: 3px; }
      #${TOAST_ID} {
        position: fixed;
        z-index: 2147483647;
        left: 50%;
        top: 22px;
        transform: translateX(-50%) translateY(-8px);
        max-width: min(520px, 84vw);
        padding: 10px 14px;
        border: 1px solid #e6e9ee;
        border-radius: 12px;
        background: #ffffff;
        color: #1f2329;
        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
        letter-spacing: 0;
        box-shadow: 0 4px 16px rgba(16,24,40,0.12), 0 1px 2px rgba(16,24,40,0.06);
        opacity: 0;
        pointer-events: none;
        transition: opacity 180ms ease, transform 180ms ease;
      }
      #${TOAST_ID}.show { opacity: 1; transform: translateX(-50%) translateY(0); }
      #${TOAST_ID} .dmc-toast-action {
        margin-left: 10px;
        padding: 4px 11px;
        border: 1px solid #4f6bf5;
        border-radius: 8px;
        background: #eef1fe;
        color: #3b55d8;
        font: 600 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
        cursor: pointer;
        pointer-events: auto;
      }
      #${TOAST_ID} .dmc-toast-action:hover { background: #e0e7ff; border-color: #3b55d8; }
      #${TOAST_ID}:not(.show) .dmc-toast-action { pointer-events: none; }
      #${TOAST_ID} .dmc-toast-body { display: inline-flex; align-items: center; gap: 9px; }
      #${TOAST_ID} .dmc-toast-mark {
        flex: none; width: 20px; height: 20px; display: grid; place-items: center;
        border-radius: 50%; background: #4f6bf5; color: #fff;
        font: 700 13px/1 sans-serif;
      }
      #${TOAST_ID} .dmc-toast-mark::before { content: "·"; }
      #${TOAST_ID}[data-stage="collect"] .dmc-toast-mark {
        box-sizing: border-box; background: transparent;
        border: 2px solid #f0d9a8; border-top-color: #d97706;
        animation: dmc-spin .8s linear infinite;
      }
      #${TOAST_ID}[data-stage="collect"] .dmc-toast-mark::before { content: ""; }
      #${TOAST_ID}[data-stage="resolved"] .dmc-toast-mark { background: #4f6bf5; }
      #${TOAST_ID}[data-stage="resolved"] .dmc-toast-mark::before { content: "✓"; }
      #${TOAST_ID}[data-stage="loaded"] .dmc-toast-mark { background: #16a34a; }
      #${TOAST_ID}[data-stage="loaded"] .dmc-toast-mark::before { content: "✓"; }
      #${MATCH_CARD_ID} .dmc-spin, #${PICKER_ID} .dmp-spin {
        display: inline-block; width: 9px; height: 9px; margin-right: 6px;
        vertical-align: -1px; border: 1.5px solid #c3d3a6; border-top-color: #5d8a3a;
        border-radius: 50%; animation: dmc-spin .7s linear infinite;
      }
      #${MATCH_CARD_ID} .dmc-spin[hidden], #${PICKER_ID} .dmp-spin[hidden] { display: none; }
      @keyframes dmc-spin { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) {
        #${TOAST_ID} .dmc-toast-mark[data-stage="collect"],
        #${MATCH_CARD_ID} .dmc-spin, #${PICKER_ID} .dmp-spin { animation: none !important; }
      }

      #${PICKER_ID} {
        position: fixed;
        z-index: 2147483647;
        display: none;
        width: 360px;
        max-width: calc(100vw - 24px);
        background: #fdfdf6;
        color: #3b4a2f;
        border: 1px solid #dce5c8;
        border-top: 3px solid #5d8a3a;
        border-radius: 12px;
        box-shadow: 0 18px 48px rgba(44,58,36,0.22);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
        pointer-events: auto;
        overflow: hidden;
      }
      #${PICKER_ID} .dmp-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 13px 14px 10px;
        background: linear-gradient(180deg, #f6f9e9, transparent);
      }
      #${PICKER_ID} .dmp-eyebrow {
        font: 600 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        letter-spacing: 0.16em;
        color: #5d8a3a;
      }
      #${PICKER_ID} .dmp-close {
        display: grid;
        place-items: center;
        width: 22px;
        height: 22px;
        border: 0;
        border-radius: 50%;
        background: transparent;
        color: #8b9c76;
        font: 16px/1 sans-serif;
        cursor: pointer;
        padding: 0;
      }
      #${PICKER_ID} .dmp-close:hover { background: #eaf2d9; color: #456c2b; }
      #${PICKER_ID} .dmp-match { padding: 0 14px 12px; }
      #${PICKER_ID} .dmp-label {
        font: 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        letter-spacing: 0.1em;
        color: #8b9c76;
      }
      #${PICKER_ID} .dmp-title {
        margin-top: 5px;
        font-size: 13px;
        font-weight: 600;
        line-height: 1.4;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: #456c2b;
      }
      #${PICKER_ID} .dmp-steps { display: flex; gap: 6px; padding: 0 14px 8px; }
      #${PICKER_ID} .dmp-step {
        flex: 1;
        height: 4px;
        border-radius: 999px;
        background: #dce5c8;
      }
      #${PICKER_ID} .dmp-step.active { background: #5d8a3a; }
      #${PICKER_ID} .dmp-step.done { background: #8fae63; }
      #${PICKER_ID} .dmp-step-labels {
        display: flex;
        gap: 6px;
        padding: 0 14px 10px;
        font: 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        letter-spacing: 0.08em;
      }
      #${PICKER_ID} .dmp-step-labels span { flex: 1; color: #8b9c76; }
      #${PICKER_ID} .dmp-step-labels span.active { color: #5d8a3a; }
      #${PICKER_ID} .dmp-search { display: flex; gap: 6px; padding: 0 14px 10px; }
      #${PICKER_ID} .dmp-search input {
        flex: 1;
        min-width: 0;
        background: #fffef8;
        border: 1px solid #dce5c8;
        border-radius: 8px;
        color: #3b4a2f;
        padding: 7px 9px;
        font-family: inherit;
        font-size: 12px;
        outline: none;
      }
      #${PICKER_ID} .dmp-search input:focus { border-color: #5d8a3a; box-shadow: 0 0 0 3px rgba(93,138,58,.12); }
      #${PICKER_ID} .dmp-search button {
        border: 1px solid #d79a20;
        border-radius: 999px;
        background: linear-gradient(180deg, #f2c25a, #e8ad35);
        color: #4a3a12;
        padding: 0 14px;
        font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        cursor: pointer;
      }
      #${PICKER_ID} .dmp-list {
        max-height: 260px;
        overflow: auto;
        border-top: 1px solid #dce5c8;
      }
      #${PICKER_ID} .dmp-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 10px;
        width: 100%;
        text-align: left;
        border: 1px solid transparent;
        border-radius: 8px;
        background: transparent;
        color: #3b4a2f;
        padding: 10px 14px;
        margin: 2px 7px;
        width: calc(100% - 14px);
        font-family: inherit;
        font-size: 12px;
        line-height: 1.4;
        cursor: pointer;
      }
      #${PICKER_ID} .dmp-row:hover { background: #eaf2d9; border-color: #b7d08e; }
      #${PICKER_ID} .dmp-row.recommended { border-color: #e0c07a; background: #fbf1d8; }
      #${PICKER_ID} .dmp-main { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #${PICKER_ID} .dmp-meta {
        font: 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        color: #8b9c76;
        flex-shrink: 0;
      }
      #${PICKER_ID} .dmp-empty {
        padding: 22px 14px;
        text-align: center;
        font-size: 12px;
        line-height: 1.6;
        color: #8b9c76;
      }
      #${PICKER_ID} .dmp-empty.error { color: #b4653f; }
      #${PICKER_ID} .dmp-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 14px;
        border-top: 1px solid #dce5c8;
        background: rgba(246,249,233,0.7);
      }
      #${PICKER_ID} .dmp-status {
        flex: 1;
        font: 10px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
        color: #456c2b;
        padding: 6px 9px;
        background: #e9f3d7;
        border: 1px solid #b7d08e;
        border-radius: 8px;
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #${PICKER_ID} .dmp-status.error { background: #fbe9dd; border-color: #e4c3ad; color: #a15534; }
      #${PICKER_ID} .dmp-status.busy { background: #fbf1d8; border-color: #ecd39a; color: #8a6412; }
      #${PICKER_ID} .dmp-back, #${PICKER_ID} .dmp-cancel {
        border: 1px solid #dce5c8;
        border-radius: 8px;
        background: var(--panel, #fdfdf6);
        color: #6f7f5e;
        padding: 5px 11px;
        font-family: inherit;
        font-size: 11px;
        cursor: pointer;
      }
      #${PICKER_ID} .dmp-back:hover, #${PICKER_ID} .dmp-cancel:hover {
        color: #456c2b;
        border-color: #b7d08e;
        background: #eaf2d9;
      }
    `;
    document.head.appendChild(style);
  }

  function canHoldOverlay(el) {
    return (
      el &&
      !/^(VIDEO|AUDIO|IMG|CANVAS|INPUT|TEXTAREA|SELECT|IFRAME|EMBED|OBJECT)$/.test(el.nodeName)
    );
  }

  function refreshPopover() {
    if (!overlay) return;
    if (!overlay.hasAttribute("popover")) overlay.setAttribute("popover", "manual");
    try {
      if (overlay.matches(":popover-open")) overlay.hidePopover();
    } catch (e) {}
    if (!danmuEnabled) return;
    try {
      if (!overlay.matches(":popover-open")) overlay.showPopover();
    } catch (e) {}
  }

  function mountOverlay() {
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = OVERLAY_ID;
      overlayHomeParent = overlayHomeParent || document.body || document.documentElement;
      applyStyle();
      overlay.style.display = danmuEnabled ? "" : "none";
      overlay.style.visibility = danmuEnabled ? "visible" : "hidden";
    }
    if (!overlayHomeParent || !overlayHomeParent.isConnected) {
      overlayHomeParent = document.body || document.documentElement;
    }
    const fs = document.fullscreenElement || null;
    lastFullscreenEl = fs;

    // 全屏元素可承载子节点时挂进去，避免 popover 在全屏后变 inert；
    // 裸 video / iframe 全屏无法承载内容，保持在 top layer 覆盖视频。
    if (fs && canHoldOverlay(fs)) {
      if (overlay.parentElement !== fs) fs.appendChild(overlay);
    } else if (overlay.parentElement !== overlayHomeParent) {
      overlayHomeParent.appendChild(overlay);
    }
    refreshPopover();
    updateOverlayRect(true);
    scheduleOverlaySettle();
  }

  function scheduleOverlaySettle() {
    clearTimeout(settleTimer);
    requestAnimationFrame(() => updateOverlayRect(true));
    settleTimer = setTimeout(() => {
      updateOverlayRect(true);
      relayoutActive();
    }, 120);
  }

  function applyStyle() {
    if (!overlay || !config || !config.style) return;
    const s = config.style;
    overlay.style.opacity = String(s.opacity ?? 0.9);
    overlay.style.fontSize = `${s.fontSize || 25}px`;
    overlay.style.color = s.color || "#ffffff";
  }

  function refreshActiveStyle() {
    if (!active.length || !config || !config.style) return;
    const s = config.style;
    const duration = Math.max(3, Number(s.speed) || 8);
    const baseSize = Number(s.fontSize) || 25;
    const baseColor = s.color || "#ffffff";
    for (const d of active) {
      d.el.style.color = baseColor;
      d.el.style.fontSize = `${baseSize}px`;
      d.duration = duration;
      d.width = d.el.offsetWidth || 0;
      d.height = d.el.offsetHeight || Math.ceil(baseSize * 1.3);
      d.laneHeight = d.height + 6;
    }
  }

  function getVideoContentRect() {
    if (!video) return null;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const cw = video.clientWidth;
    const ch = video.clientHeight;
    if (!vw || !vh || !cw || !ch) return null;
    const fit = (getComputedStyle(video).objectFit || "fill").toLowerCase();
    if (fit !== "contain") return null; // fill / cover 无黑边，覆盖整个元素
    const scale = Math.min(cw / vw, ch / vh);
    const width = vw * scale;
    const height = vh * scale;
    return { offsetX: (cw - width) / 2, offsetY: (ch - height) / 2, width, height };
  }

  function updateOverlayRect(force = false) {
    if (!overlay || !video) return;
    const r = video.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const prev = lastVideoRect;

    // object-fit: contain 会在 video 元素内留黑边，弹幕只覆盖实际画面区域
    const content = getVideoContentRect();
    let left = r.left;
    let top = r.top;
    let width = r.width;
    let height = r.height;
    if (content && video.clientWidth && video.clientHeight) {
      const sx = r.width / video.clientWidth;
      const sy = r.height / video.clientHeight;
      left = r.left + content.offsetX * sx;
      top = r.top + content.offsetY * sy;
      width = content.width * sx;
      height = content.height * sy;
    }

    const moved =
      !prev ||
      Math.abs(prev.left - left) > 0.5 ||
      Math.abs(prev.top - top) > 0.5 ||
      Math.abs(prev.width - width) > 0.5 ||
      Math.abs(prev.height - height) > 0.5;
    if (!force && !moved) return;
    const resized =
      !prev ||
      Math.abs(prev.width - width) > 1 ||
      Math.abs(prev.height - height) > 1;

    overlay.style.left = `${left}px`;
    overlay.style.top = `${top}px`;
    overlay.style.width = `${width}px`;
    overlay.style.height = `${height}px`;

    lastVideoRect = { left, top, width, height };
    if (resized) relayoutActive();
  }

  function getSafeArea() {
    const w = overlay.clientWidth || (lastVideoRect ? lastVideoRect.width : 0);
    const h = overlay.clientHeight || (lastVideoRect ? lastVideoRect.height : 0);
    const s = config && config.style ? config.style : {};
    const top = Math.max(0, Number(s.marginTop ?? 2));
    const raw = s.marginBottom;
    let bottom;
    if (raw != null && raw !== "") {
      bottom =
        typeof raw === "string" && raw.trim().endsWith("%")
          ? (h * parseFloat(raw)) / 100
          : Number(raw);
    } else {
      bottom = Math.min(80, Math.max(44, Math.round(h * 0.09)));
    }
    if (!Number.isFinite(bottom) || bottom < 0) bottom = 0;
    const region = Number(s.region);
    const fullH = Math.max(1, h - top - bottom);
    const renderH =
      region > 0 && region < 1
        ? Math.max(1, Math.min(fullH, Math.round(h * region)))
        : fullH;
    return { w, h, top, bottom, renderH };
  }

  function loadComments(list) {
    clearDanmu();
    comments = (list || [])
      .slice()
      .sort((a, b) => a.time - b.time);
    lastTime = video ? video.currentTime || 0 : 0;
    const duration = Math.max(3, Number(config.style.speed) || 8);
    emitted = lowerBound(comments, lastTime - duration);
    // 记录本次装填对应的视频源，后续源变化即视为换集
    rememberLoadedSource();
  }

  function clearActive() {
    for (const d of active) d.el.remove();
    active.length = 0;
  }

  function clearDanmu() {
    clearActive();
    comments = [];
    currentEpisode = "";
    autoMatched = false;
    emitted = 0;
    laneCursor = 0;
    topLaneCursor = 0;
    bottomLaneCursor = 0;
    loadedSignature = "";
    loadedSrc = "";
  }

  /* 弹幕总开关：关闭即清屏并停止生成，开启从当前位置继续，不补播关闭期间的弹幕 */
  function applyEnabled(on) {
    danmuEnabled = on !== false;
    if (!overlay) return;
    if (!danmuEnabled) {
      clearActive();
      overlay.style.display = "none";
      overlay.style.visibility = "hidden";
      try { if (overlay.matches(":popover-open")) overlay.hidePopover(); } catch (e) {}
      return;
    }
    overlay.style.display = "";
    overlay.style.visibility = "visible";
    refreshPopover();
    const t = video ? video.currentTime || 0 : 0;
    lastTime = t;
    emitted = lowerBound(comments, t);
    laneCursor = 0;
    topLaneCursor = 0;
    bottomLaneCursor = 0;
  }

  function resetDanmu() {
    clearActive();
    laneCursor = 0;
    topLaneCursor = 0;
    bottomLaneCursor = 0;
    const t = video ? video.currentTime || 0 : 0;
    const duration = Math.max(3, Number(config && config.style ? config.style.speed : 0) || 8);
    emitted = lowerBound(comments, t - duration);
    lastTime = t;
  }

  function lowerBound(arr, t) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].time < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function loop() {
    requestAnimationFrame(loop);
    if (!video || !overlay) return;
    updateOverlayRect();
    updateMatchBtnRect();
    const wantDisplay = danmuEnabled ? "" : "none";
    const wantVisibility = danmuEnabled ? "visible" : "hidden";
    if (overlay.style.display !== wantDisplay) overlay.style.display = wantDisplay;
    if (overlay.style.visibility !== wantVisibility) overlay.style.visibility = wantVisibility;
    if (!danmuEnabled) {
      try { if (overlay.matches(":popover-open")) overlay.hidePopover(); } catch (e) {}
    }
    const fsEl = document.fullscreenElement || null;
    if (fsEl !== lastFullscreenEl) mountOverlay();
    checkAutoNext();
    if (!danmuEnabled) return;
    if (!comments.length || video.ended) return;

    const t = video.currentTime || 0;
    if (t < lastTime - 0.5) resetDanmu();
    lastTime = t;

    const duration = Math.max(3, Number(config.style.speed) || 8);
    while (emitted < comments.length && comments[emitted].time <= t) {
      const c = comments[emitted];
      // 历史弹幕按原始时间直接跳过，避免一次性生成几千条 DOM 拖死主线程。
      if (t - c.time < duration) spawn(c, t);
      emitted++;
    }
    if (!video.paused) updateActive(t);
  }

  function checkAutoNext() {
    // 自动连播下一集：ended 之后又从接近 0 的位置继续播放，即使 src 不变也视为换集
    if (!endedPending) return;
    if (video.ended) return;
    const t = video.currentTime || 0;
    if (t >= 4) {
      endedPending = false;
      return;
    }
    if (t > 0.2) {
      endedPending = false;
      handleSourceChanged();
    }
  }

  function updateActive(t) {
    if (!active.length) return;
    const area = getSafeArea();
    for (let i = active.length - 1; i >= 0; i--) {
      const d = active[i];
      const p = (t - d.bornTime) / d.duration;
      if (p >= 1) {
        d.el.remove();
        active.splice(i, 1);
        continue;
      }
      positionDanmu(d, Math.max(0, p), area);
    }
  }

  function positionDanmu(d, p, area) {
    let x;
    let y;
    if (d.kind === "roll") {
      x = area.w - p * (area.w + d.width);
      y = area.top + d.lane * d.laneHeight;
    } else if (d.kind === "top") {
      x = (area.w - d.width) / 2;
      y = area.top + d.lane * d.laneHeight;
    } else {
      x = (area.w - d.width) / 2;
      y = area.h - area.bottom - (d.lane + 1) * d.laneHeight;
    }
    d.el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }

  function relayoutActive() {
    if (!active.length) return;
    const area = getSafeArea();
    const t = video ? video.currentTime || 0 : 0;
    const maxLines = Number((config && config.style && config.style.maxLines) || 8);
    for (const d of active) {
      const laneHeight = d.height + 6;
      const maxLanes = Math.max(
        1,
        Math.min(maxLines, Math.max(1, Math.floor(area.renderH / laneHeight)))
      );
      d.laneHeight = laneHeight;
      d.lane = d.lane % maxLanes;
      positionDanmu(d, Math.max(0, Math.min(1, (t - d.bornTime) / d.duration)), area);
    }
  }

  function pickRollLane(now, area, maxLanes) {
    // 每条轨道记录最后一条滚动弹幕，避免同轨道前后追尾叠加
    const lastByLane = new Array(maxLanes).fill(null);
    for (const d of active) {
      if (d.kind !== "roll" || d.lane >= maxLanes) continue;
      const prev = lastByLane[d.lane];
      if (!prev || d.bornTime > prev.bornTime) lastByLane[d.lane] = d;
    }
    // 第一轮：优先完全空闲的轨道，让弹幕纵向分散
    for (let i = 0; i < maxLanes; i++) {
      if (!lastByLane[i]) return i;
    }
    // 第二轮：轨道都被占用时，从轮询起点找可接续轨道，避免总堆在同一条
    for (let k = 0; k < maxLanes; k++) {
      const i = (laneCursor + k) % maxLanes;
      const last = lastByLane[i];
      const p = (now - last.bornTime) / last.duration;
      const rightEdge = area.w - p * (area.w + last.width) + last.width;
      if (rightEdge <= area.w) {
        laneCursor = (i + 1) % maxLanes;
        return i;
      }
    }
    return -1; // 所有轨道都忙，丢弃本条
  }

  function spawn(comment, now) {
    if (!danmuEnabled) return;
    const maxCount = Number((config && config.style && config.style.maxCount) || 30);
    if (!overlay || active.length >= maxCount) return;
    const el = document.createElement("div");
    const mode = Number(comment.mode) || 1;
    const kind =
      mode === 4 || comment.mode === "bottom"
        ? "bottom"
        : mode === 5 || comment.mode === "top"
          ? "top"
          : "roll";
    el.className = `dm ${kind}`;
    el.textContent = comment.text || "";
    const style = config.style || {};
    el.style.color = style.color || comment.color || "#ffffff";
    const fontSize = Number(style.fontSize) || Number(comment.fontSize) || 25;
    el.style.fontSize = `${fontSize}px`;
    overlay.appendChild(el);

    const area = getSafeArea();
    const width = el.offsetWidth || 0;
    const height = el.offsetHeight || Math.ceil(fontSize * 1.3);
    const laneHeight = height + 6;
    const maxLanes = Math.max(
      1,
      Math.min(Number(style.maxLines) || 8, Math.max(1, Math.floor(area.renderH / laneHeight)))
    );
    let lane = 0;
    if (kind === "roll") {
      lane = pickRollLane(now, area, maxLanes);
      if (lane < 0) {
        el.remove();
        return;
      }
    } else if (kind === "top") {
      lane = topLaneCursor++ % maxLanes;
    } else {
      lane = bottomLaneCursor++ % maxLanes;
    }

    let born = Number.isFinite(Number(comment.time)) ? Number(comment.time) : now;
    // 同一时刻密集弹幕加随机抖动，让它们在水平方向错开，避免右边缘对齐、挤成一列
    if (kind === "roll") born -= Math.random() * 1.2;
    const d = {
      el,
      kind,
      bornTime: born,
      duration: Math.max(3, Number(style.speed) || 8),
      lane,
      width,
      height,
      laneHeight
    };
    active.push(d);
    positionDanmu(d, Math.max(0, Math.min(1, (now - born) / d.duration)), area);
  }
})();
