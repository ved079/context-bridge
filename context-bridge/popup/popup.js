/**
 * Context Bridge — Popup Controller (v5)
 * Opens → detects the platform → captures automatically → one-click copy.
 */

(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const el = {
    versionPill: $("versionPill"),
    platformIcon: $("platformIcon"),
    chatTitle: $("chatTitle"),
    chatMeta: $("chatMeta"),
    stateBadge: $("stateBadge"),
    loadingBox: $("loadingBox"),
    loadingText: $("loadingText"),
    noticeBox: $("noticeBox"),
    noticeMsg: $("noticeMsg"),
    btnRetry: $("btnRetry"),
    readyBox: $("readyBox"),
    statMessages: $("statMessages"),
    statImages: $("statImages"),
    statTokens: $("statTokens"),
    btnCopy: $("btnCopy"),
    copyLabel: $("copyLabel"),
    btnMd: $("btnMd"),
    btnJson: $("btnJson"),
    btnPreview: $("btnPreview"),
    previewBox: $("previewBox")
  };

  const PLATFORMS = {
    claude: { name: "Claude", letter: "C", target: "content-claude" },
    chatgpt: { name: "ChatGPT", letter: "G", target: "content-chatgpt" }
  };

  let platform = null;
  let tabId = null;
  let captureData = null;
  let copyText = "";

  try { el.versionPill.textContent = "v" + chrome.runtime.getManifest().version; } catch (e) {}

  /* ── Helpers ──────────────────────────────────────────────── */

  function sanitizeFilename(str) {
    return (str || "untitled").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 50).replace(/^-|-$/g, "");
  }

  // Embedded images are huge base64 strings: useless (and costly) when pasted
  // into another AI, so the copied text names them instead.
  function stripEmbeddedImages(text) {
    return text.replace(/!\[([^\]]*)\]\((?:data:[^)]+|https?:[^)]+)\)/g, (_, alt) => `[${alt || "Image"}]`);
  }

  function countImages(data) {
    let n = 0;
    for (const m of data.messages || []) {
      n += ((m.content || "").match(/!\[[^\]]*\]\(|🖼️/g) || []).length;
    }
    return n;
  }

  function formatCount(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return String(n);
  }

  function show(section) {
    el.loadingBox.classList.toggle("show", section === "loading");
    el.noticeBox.classList.toggle("show", section === "notice" || section === "info");
    el.noticeBox.classList.toggle("info", section === "info");
    el.readyBox.classList.toggle("hidden", section !== "ready");
  }

  function setCard(title, meta, state, stateText) {
    el.chatTitle.textContent = title;
    el.chatMeta.textContent = meta;
    el.stateBadge.className = "state " + (state || "");
    el.stateBadge.textContent = stateText || "";
  }

  function notice(message, { retry = true, info = false } = {}) {
    el.noticeMsg.textContent = message;
    el.btnRetry.classList.toggle("hidden", !retry);
    show(info ? "info" : "notice");
  }

  function toast(message, type = "info") {
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = message;
    t.style.background = type === "error" ? "#ef4444" : type === "success" ? "#10b981" : "#6366f1";
    document.body.appendChild(t);
    setTimeout(() => { t.style.opacity = "0"; setTimeout(() => t.remove(), 300); }, 2200);
  }

  /* ── Messaging ────────────────────────────────────────────── */

  function sendToContentScript(action) {
    return new Promise((resolve) => {
      try {
        chrome.tabs.sendMessage(tabId, { target: PLATFORMS[platform].target, action }, (response) => {
          void chrome.runtime.lastError;
          resolve(response || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  /* ── Flow ─────────────────────────────────────────────────── */

  async function start() {
    captureData = null;
    el.previewBox.classList.add("hidden");
    el.btnPreview.classList.remove("active");

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = (tab && tab.url) || "";
    tabId = tab && tab.id;

    platform = url.includes("claude.ai") ? "claude"
      : (url.includes("chatgpt.com") || url.includes("chat.openai.com")) ? "chatgpt"
      : null;

    el.platformIcon.className = "platform-icon " + (platform || "");
    el.platformIcon.textContent = platform ? PLATFORMS[platform].letter : "·";

    if (!platform) {
      setCard("No supported chat open", "Open a Claude or ChatGPT conversation", "", "");
      notice("Context Bridge works on claude.ai and chatgpt.com.\nOpen a conversation there, then click the icon again.", { retry: false, info: true });
      return;
    }

    const hasConversation = /\/(c|chat)\/[0-9a-f-]{8,}/i.test(new URL(url).pathname);
    if (!hasConversation) {
      setCard("New chat", PLATFORMS[platform].name, "", "");
      notice("Open an existing conversation to capture it.", { retry: false, info: true });
      return;
    }

    await capture();
  }

  async function capture() {
    const name = PLATFORMS[platform].name;
    setCard("Capturing…", name, "", "");
    el.loadingText.textContent = `Capturing from ${name}…`;
    show("loading");

    let response = await sendToContentScript("scrape");
    if (!response) {
      notice(`Couldn't reach the ${name} page.\nRefresh the tab (F5), then try again.`);
      setCard("Not connected", name, "error", "● Refresh tab");
      return;
    }
    if (!response.ok) {
      notice(response.error || "Capture failed.");
      setCard("Capture failed", name, "error", "● Error");
      return;
    }

    captureData = response.data;
    if (!captureData.platform) captureData.platform = platform;

    const msgs = (captureData.messages || []).length;
    if (msgs === 0) {
      notice("No messages found in this conversation.\nScroll through the chat so it fully loads, then try again.");
      setCard(captureData.title || "Untitled", name, "error", "● Empty");
      return;
    }

    copyText = stripEmbeddedImages(MarkdownGenerator.generateCompact(captureData));

    el.statMessages.textContent = formatCount(msgs);
    el.statImages.textContent = formatCount(countImages(captureData));
    el.statTokens.textContent = "~" + formatCount(Math.ceil(copyText.length / 4));

    setCard(captureData.title || "Untitled conversation", `${name} · captured just now`, "ready", "● Ready");
    show("ready");
  }

  /* ── Actions ──────────────────────────────────────────────── */

  async function copyForAI() {
    if (!copyText) return;
    try {
      await navigator.clipboard.writeText(copyText);
      el.btnCopy.classList.add("done");
      el.copyLabel.textContent = "✓ Copied — paste it into any AI";
      setTimeout(() => {
        el.btnCopy.classList.remove("done");
        el.copyLabel.textContent = "📋 Copy for another AI";
      }, 2000);
    } catch (e) {
      toast("Copy failed: " + e.message, "error");
    }
  }

  function download(format) {
    if (!captureData) return;
    const base = `${platform}-${sanitizeFilename(captureData.title)}`;
    const [content, filename, mime] = format === "json"
      ? [MarkdownGenerator.generateJSON(captureData), base + ".json", "application/json"]
      : [MarkdownGenerator.generate(captureData), base + ".md", "text/markdown"];

    const blobUrl = URL.createObjectURL(new Blob([content], { type: mime + ";charset=utf-8" }));
    chrome.downloads.download({ url: blobUrl, filename, saveAs: true }, (id) => {
      if (id) toast("Download started", "success");
      else toast("Download failed: " + (chrome.runtime.lastError?.message || "unknown"), "error");
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    });
  }

  function togglePreview() {
    const open = el.previewBox.classList.toggle("hidden") === false;
    el.btnPreview.classList.toggle("active", open);
    if (open) {
      el.previewBox.textContent = copyText.length > 6000
        ? copyText.slice(0, 6000) + "\n\n… (preview truncated — the copy includes everything)"
        : copyText;
    }
  }

  el.btnCopy.addEventListener("click", copyForAI);
  el.btnMd.addEventListener("click", () => download("md"));
  el.btnJson.addEventListener("click", () => download("json"));
  el.btnPreview.addEventListener("click", togglePreview);
  el.btnRetry.addEventListener("click", () => (platform ? capture() : start()));

  start().catch((e) => notice("Something went wrong: " + e.message));
})();
