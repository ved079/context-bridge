/**
 * Context Bridge — ChatGPT Scraper (v4.0.4)
 * 
 * STRATEGY CHANGE: ChatGPT's internal API (/backend-api/conversations/{id})
 * consistently returns 404 across all fetch contexts (content script, background SW,
 * page-context scripting). The API endpoint has either changed or been restricted.
 * 
 * NEW APPROACH: DOM-based extraction. We read messages directly from the page DOM
 * using ChatGPT's data attributes. This works regardless of API changes because
 * we capture what the user can actually see on screen.
 * 
 * ChatGPT message DOM structure (current):
 *   div[data-message-author-role="user"]       → User messages
 *   div[data-message-author-role="assistant"]  → Assistant messages
 *   Inside each: .markdown.prose or text content elements
 *   Code blocks: pre > code elements with language class
 *   Images: img elements within message containers
 *
 * Fallback: If DOM scraping fails, tries background API fetch as last resort.
 */

(() => {
  "use strict";

  /* ── DOM-based Conversation Extraction ───────────────────── */

  function scrapeFromDOM() {
    console.log("[CB] ChatGPT: Starting DOM-based extraction...");

    // Get the conversation title from the page
    const title = getConversationTitle();

    // Find all message containers
    const messageElements = Array.from(document.querySelectorAll(
      '[data-message-author-role="user"], [data-message-author-role="assistant"]'
    )).filter(el => !el.closest("nav, aside, [role='navigation']"));

    if (messageElements.length === 0) {
      // Try alternative selectors (older ChatGPT versions)
      console.log("[CB] ChatGPT: Standard selector found 0 messages, trying alternatives...");
      return scrapeFromDOMFallback(title);
    }

    console.log(`[CB] ChatGPT DOM: Found ${messageElements.length} message elements`);

    const messages = [];

    for (const el of messageElements) {
      const role = el.getAttribute("data-message-author-role");
      if (role !== "user" && role !== "assistant") continue;

      const content = extractMessageContent(el);
      if (!content || !content.trim()) continue;

      messages.push({
        role: role,
        content: content.trim(),
        timestamp: null // DOM doesn't provide reliable timestamps
      });
    }

    console.log(`[CB] ChatGPT DOM: Extracted ${messages.length} messages`);

    if (messages.length === 0) {
      return scrapeFromDOMFallback(title);
    }

    return {
      title: title || "ChatGPT Conversation",
      model: "ChatGPT",
      messages,
      platform: "chatgpt",
      method: "dom",
      exportTimestamp: new Date().toISOString()
    };
  }

  /* ── Extract text content from a message element ────────── */

  function extractMessageContent(messageEl) {
    // Strategy 1: Find .markdown content area
    const markdownEl = messageEl.querySelector(".markdown.prose") ||
                       messageEl.querySelector(".markdown") ||
                       messageEl.querySelector('[data-message-content-role="text"]');

    if (markdownEl) {
      return extractMarkdownContent(markdownEl);
    }

    // Strategy 2: Find the main content child (usually the second or third child)
    // ChatGPT structure: avatar div → content div → actions div
    const children = messageEl.children;
    for (const child of children) {
      // Look for the content container (not avatar, not action buttons)
      const tag = child.tagName.toLowerCase();
      const role = child.getAttribute("data-message-content-role");
      if (role === "text" || role === "markdown") {
        return extractMarkdownContent(child);
      }
      // Skip avatar (small icon container) and action bar
      if (tag === "button" || tag === "svg" || tag === "form") continue;
      // The content div is usually the largest text container
      const textLen = (child.innerText || "").length;
      if (textLen > 20) {
        return extractMarkdownContent(child);
      }
    }

    // Strategy 3: Use innerText as last resort
    const text = messageEl.innerText;
    return text || "";
  }

  /* ── Extract content preserving code blocks ─────────────── */

  function extractMarkdownContent(container) {
    let result = "";
    const children = container.children;

    if (children.length === 0) {
      return container.innerText || container.textContent || "";
    }

    for (const child of children) {
      const tag = child.tagName.toLowerCase();

      // Code blocks
      if (tag === "pre") {
        const codeEl = child.querySelector("code");
        const lang = codeEl ? detectLanguageFromClasses(codeEl.className) : "";
        const code = codeEl ? codeEl.textContent : child.textContent;
        result += "```" + lang + "\n" + code.trim() + "\n```\n\n";
      }
      // Inline code
      else if (tag === "code") {
        result += "`" + child.textContent + "`";
      }
      // Paragraphs and text blocks
      else if (tag === "p" || tag === "div" || tag === "span" || tag === "li") {
        // Check if this contains nested code blocks we should handle separately
        const nestedPre = child.querySelectorAll("pre");
        if (nestedPre.length > 0) {
          result += extractMarkdownContent(child);
        } else {
          const text = child.innerText || child.textContent || "";
          if (text.trim()) {
            result += text.trim() + "\n\n";
          }
        }
      }
      // Lists
      else if (tag === "ul" || tag === "ol") {
        const items = child.querySelectorAll("li");
        items.forEach(li => {
          const text = li.innerText || li.textContent || "";
          result += "- " + text.trim() + "\n";
        });
        result += "\n";
      }
      // Headings
      else if (tag === "h1" || tag === "h2" || tag === "h3") {
        const level = parseInt(tag[1]);
        const text = child.innerText || child.textContent || "";
        result += "#".repeat(level) + " " + text.trim() + "\n\n";
      }
      // Tables
      else if (tag === "table") {
        result += extractTable(child);
      }
      // Links — just get the text
      else if (tag === "a") {
        result += child.textContent || "";
      }
      // Everything else
      else {
        const text = child.innerText || child.textContent || "";
        if (text.trim()) {
          result += text.trim() + "\n\n";
        }
      }
    }

    return result.trim();
  }

  /* ── Extract table as markdown ───────────────────────────── */

  function extractTable(tableEl) {
    const rows = tableEl.querySelectorAll("tr");
    if (rows.length === 0) return "";

    let md = "";
    rows.forEach((row, i) => {
      const cells = row.querySelectorAll("th, td");
      const rowText = Array.from(cells).map(c => (c.innerText || c.textContent || "").trim()).join(" | ");
      md += "| " + rowText + " |\n";
      if (i === 0) {
        md += "| " + Array.from(cells).map(() => "---").join(" | ") + " |\n";
      }
    });
    return md + "\n";
  }

  /* ── Detect language from code element classes ───────────── */

  function detectLanguageFromClasses(className) {
    if (!className) return "";
    const match = className.match(/(?:language-|lang-|highlight-)(\w+)/);
    return match ? match[1] : "";
  }

  /* ── Get conversation title ─────────────────────────────── */

  function getConversationTitle() {
    // Method 1: Page title (usually "conversation title | ChatGPT")
    const pageTitle = document.title || "";
    const titleMatch = pageTitle.match(/^(.+?)(?:\s*[|–—]\s*ChatGPT|\s*[|–—]\s*OpenAI|$)/);
    if (titleMatch && titleMatch[1].trim()) {
      return titleMatch[1].trim();
    }

    // Method 2: Look for title in DOM
    const titleEl = document.querySelector('nav a.active, [data-testid="conversation-title"]') ||
                    document.querySelector('.font-semibold.text-lg') ||
                    document.querySelector('h1');
    if (titleEl) {
      const text = titleEl.innerText || titleEl.textContent || "";
      if (text.trim() && text.trim() !== "New chat") return text.trim();
    }

    return null;
  }

  /* ── Fallback: Alternative DOM selectors ─────────────────── */

  function scrapeFromDOMFallback(title) {
    console.log("[CB] ChatGPT DOM: Trying fallback selectors...");

    // Fallback 1: Look for message containers by common ChatGPT classes
    const altSelectors = [
      ".text-base",           // Common message wrapper
      ".conversation-turn",   // Newer ChatGPT wrapper
      "[class*='message']",   // Any class containing 'message'
      ".agent-turn",          // Agent conversation turns
    ];

    // Only search inside the chat area — never the sidebar/nav (chat history,
    // "New chat", "Library", etc. would otherwise be captured as messages).
    const chatRoot = document.querySelector("main") || document.querySelector('[role="main"]');
    if (!chatRoot) {
      return { title: title || "ChatGPT Conversation", model: "ChatGPT", messages: [],
        platform: "chatgpt", method: "dom-failed", exportTimestamp: new Date().toISOString(),
        error: "Could not find the ChatGPT chat area on the page." };
    }

    for (const selector of altSelectors) {
      const elements = Array.from(chatRoot.querySelectorAll(selector))
        .filter(el => !el.closest("nav, aside, header, [role='navigation']"));
      if (elements.length === 0) continue;

      console.log(`[CB] ChatGPT DOM: Fallback selector "${selector}" found ${elements.length} elements`);

      const messages = [];
      for (const el of elements) {
        // Try to determine role from context
        const isUser = el.querySelector('[data-message-author-role="user"]') ||
                       el.querySelector(".avatar")?.closest("[class*='flex']")?.querySelector(".text-sm") ||
                       el.querySelector(".font-user");

        const content = el.innerText || el.textContent || "";
        if (!content.trim() || content.trim().length < 2) continue;

        // Skip action buttons and UI elements
        if (content.trim().length < 5) continue;
        if (["Copy", "Share", "Regenerate", "Edit", "Like", "Dislike"].includes(content.trim())) continue;

        messages.push({
          role: isUser ? "user" : "assistant",
          content: content.trim(),
          timestamp: null
        });
      }

      if (messages.length >= 2) {
        console.log(`[CB] ChatGPT DOM: Fallback extracted ${messages.length} messages`);
        return {
          title: title || "ChatGPT Conversation",
          model: "ChatGPT",
          messages,
          platform: "chatgpt",
          method: "dom-fallback",
          exportTimestamp: new Date().toISOString()
        };
      }
    }

    // Fallback 2: Try the main chat area and extract all text
    const mainArea = chatRoot;

    if (mainArea) {
      const text = mainArea.innerText || "";
      if (text.trim().length > 50) {
        console.log("[CB] ChatGPT DOM: Using main area text extraction as last resort");
        return {
          title: title || "ChatGPT Conversation",
          model: "ChatGPT",
          messages: [{
            role: "assistant",
            content: text.trim(),
            timestamp: null
          }],
          platform: "chatgpt",
          method: "dom-text",
          exportTimestamp: new Date().toISOString()
        };
      }
    }

    return {
      title: title || "ChatGPT Conversation",
      model: "ChatGPT",
      messages: [],
      platform: "chatgpt",
      method: "dom-failed",
      exportTimestamp: new Date().toISOString(),
      error: "Could not extract messages from ChatGPT page DOM. Make sure the conversation is fully loaded and messages are visible on screen."
    };
  }

  /* ── API-based Fallback (last resort) ────────────────────── */

  async function fetchFromAPIDirect(convId) {
    // ChatGPT's backend-api needs an Authorization: Bearer token. Without it
    // the endpoint answers 404, which is why earlier versions gave up on it.
    const headers = await apiHeaders();

    const resp = await fetch(`/backend-api/conversation/${convId}`, { credentials: "include", headers });
    if (!resp.ok) throw new Error(`backend-api returned ${resp.status}`);
    return resp.json();
  }

  async function fetchFromAPI() {
    const convId = CBCommon.getConversationId();
    if (!convId) {
      throw new Error("No conversation found. Please open a ChatGPT chat first.");
    }

    try {
      return await fetchFromAPIDirect(convId);
    } catch (e) {
      console.log("[CB] ChatGPT: direct API fetch failed, trying background:", e.message);
    }

    console.log(`[CB] ChatGPT: Trying API fallback for ${convId}`);

    // Delegate to background service worker
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        { target: "background", action: "fetchChatgpt", convId: convId },
        (response) => {
          void chrome.runtime.lastError;
          if (chrome.runtime.lastError) {
            reject(new Error("Background communication failed: " + chrome.runtime.lastError.message));
            return;
          }
          if (!response) {
            reject(new Error("No response from background."));
            return;
          }
          if (response.ok) {
            resolve(response.data);
          } else {
            reject(new Error(response.error || "API fetch failed"));
          }
        }
      );
    });
  }

  /* ── Rich API parser (active branch, images, attachments, reasoning) ── */

  let cachedToken = null;
  async function getAccessToken() {
    if (cachedToken) return cachedToken;
    const r = await fetch("/api/auth/session", { credentials: "include" });
    if (!r.ok) throw new Error(`auth/session returned ${r.status}`);
    const j = await r.json();
    if (!j || !j.accessToken) throw new Error("No ChatGPT access token — are you logged in?");
    cachedToken = j.accessToken;
    return cachedToken;
  }

  async function apiHeaders() {
    const h = { "Accept": "application/json", "Authorization": `Bearer ${await getAccessToken()}` };
    const did = (document.cookie.match(/(?:^|;\s*)oai-did=([^;]+)/) || [])[1];
    if (did) h["oai-device-id"] = decodeURIComponent(did);
    return h;
  }

  function fileIdFromPointer(ptr) {
    return (ptr || "").replace(/^[a-z-]+:\/\//i, "");
  }

  // Resolve a file id to a short-lived signed URL
  async function getDownloadUrl(fileId, convId) {
    const headers = await apiHeaders();
    const candidates = [
      `/backend-api/files/download/${fileId}?conversation_id=${encodeURIComponent(convId || "")}&inline=false`,
      `/backend-api/files/${fileId}/download`
    ];
    for (const url of candidates) {
      try {
        const r = await fetch(url, { credentials: "include", headers });
        if (!r.ok) continue;
        const j = await r.json();
        if (j && j.download_url) return j.download_url;
      } catch (e) { /* try next */ }
    }
    return null;
  }

  // Download an image and re-encode it as a compact data URI (max 1280px),
  // so the exported Markdown stays self-contained after signed URLs expire.
  async function imageToDataUri(url) {
    const sameOrigin = url.startsWith("/") || url.startsWith(location.origin);
    const r = await fetch(url, sameOrigin ? { credentials: "include", headers: await apiHeaders() } : {});
    if (!r.ok) throw new Error(`image fetch ${r.status}`);
    const blob = await r.blob();
    const bmp = await createImageBitmap(blob);
    const MAX = 1280;
    const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
    const out = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    return await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = rej;
      fr.readAsDataURL(out);
    });
  }

  async function renderImage(part, convId, label) {
    const fileId = fileIdFromPointer(part.asset_pointer);
    const dims = part.width && part.height ? ` · ${part.width}×${part.height}` : "";
    const alt = label || "Image";
    try {
      const url = await getDownloadUrl(fileId, convId);
      if (url) {
        try {
          return `![${alt}](${await imageToDataUri(url)})`;
        } catch (e) {
          return `![${alt}](${url})\n*(link expires — open soon to save it)*`;
        }
      }
    } catch (e) { /* fall through */ }
    return `🖼️ **${alt}**${dims} *(could not be downloaded)*`;
  }

  // Strip ChatGPT's private-use citation markers and UI pseudo-tags
  function cleanText(text, msg) {
    let t = text;
    const refs = msg.metadata?.content_references || [];
    // Replace longest matches first so nested markers resolve correctly
    for (const ref of [...refs].sort((a, b) => (b.matched_text || "").length - (a.matched_text || "").length)) {
      if (!ref.matched_text) continue;
      let rep = "";
      if (ref.type === "grouped_webpages" && ref.items?.length) {
        rep = " " + ref.items.map(i => `[${i.attribution || i.title || "source"}](${i.url})`).join(" ");
      } else if (ref.safe_urls?.length && ref.type !== "sources_footnote") {
        rep = ` [source](${ref.safe_urls[0]})`;
      } else if (typeof ref.alt === "string") {
        rep = ref.alt;
      }
      t = t.split(ref.matched_text).join(rep);
    }
    t = t.replace(/\ue200[^\ue201]*\ue201/g, "");          // leftover citation markers
    t = t.replace(/[\ue200-\ue2ff]/g, "");
    t = t.replace(/[ \t]+( \[)/g, "$1");                    // no double space before inserted links
    t = t.replace(/<badge\b[^>]*>([\s\S]*?)<\/badge>/gi, "**[$1]**");
    return t.trim();
  }

  async function parseActiveBranch(apiData) {
    const mapping = apiData.mapping;
    const convId = apiData.conversation_id || apiData.id || CBCommon.getConversationId();
    const chain = [];
    let id = apiData.current_node;
    const seen = new Set();
    while (id && mapping[id] && !seen.has(id)) {
      seen.add(id);
      chain.push(mapping[id]);
      id = mapping[id].parent;
    }
    chain.reverse();

    const out = [];
    for (const node of chain) {
      const msg = node.message;
      if (!msg || !msg.content) continue;
      const author = msg.author?.role;
      if (author === "system") continue;
      if (msg.metadata?.is_visually_hidden_from_conversation) continue;

      const ct = msg.content.content_type;
      const role = author === "user" ? "user" : "assistant";
      const entry = { role, content: "", timestamp: msg.create_time ? new Date(msg.create_time * 1000).toISOString() : null };
      const pieces = [];

      // Reasoning ("thinking") from o-series / GPT-5 thinking models
      if (ct === "thoughts") {
        const th = (msg.content.thoughts || []).map(x => (x.summary ? `**${x.summary}**\n` : "") + (x.content || "")).join("\n\n").trim();
        if (th) out.push({ role: "assistant", content: "", thinking: th, timestamp: entry.timestamp });
        continue;
      }
      if (ct === "reasoning_recap") continue;

      // Tool messages only matter when they carry an image (image generation)
      if (author === "tool") {
        const imgs = (msg.content.parts || []).filter(p => p && p.content_type === "image_asset_pointer");
        if (!imgs.length) continue;
        for (const p of imgs) pieces.push(await renderImage(p, convId, "Generated image"));
        out.push({ ...entry, role: "assistant", content: pieces.join("\n\n") });
        continue;
      }

      if (ct === "code" && msg.content.text) {
        // Assistant-written tool input (e.g. python) — show as a tool call
        entry.tools = [{ name: msg.recipient || "code", input: msg.content.text }];
      } else if (ct === "text" || ct === "multimodal_text") {
        for (const part of msg.content.parts || []) {
          if (typeof part === "string") {
            if (part.trim()) pieces.push(cleanText(part, msg));
          } else if (part && part.content_type === "image_asset_pointer") {
            pieces.push(await renderImage(part, convId, role === "user" ? "Uploaded image" : "Image"));
          } else if (part && part.text) {
            pieces.push(cleanText(part.text, msg));
          }
        }
      } else {
        continue;
      }

      // Non-image attachments (PDFs, docs, etc.)
      const atts = (msg.metadata?.attachments || []).filter(a => !(a.mime_type || "").startsWith("image/"));
      for (const a of atts) {
        const size = a.size ? ` · ${(a.size / 1024).toFixed(1)} KB` : "";
        pieces.unshift(`📎 **${a.name || "Attachment"}**${a.mime_type ? ` (${a.mime_type})` : ""}${size}`);
      }

      entry.content = pieces.filter(Boolean).join("\n\n").trim();
      if (entry.content || entry.tools) out.push(entry);
    }

    // Merge consecutive assistant pieces (thinking → generated image → text) into one turn
    const merged = [];
    for (const m of out) {
      const prev = merged[merged.length - 1];
      if (prev && prev.role === "assistant" && m.role === "assistant") {
        if (m.thinking) prev.thinking = [prev.thinking, m.thinking].filter(Boolean).join("\n\n");
        if (m.content) prev.content = [prev.content, m.content].filter(Boolean).join("\n\n");
        if (m.tools) prev.tools = [...(prev.tools || []), ...m.tools];
        if (m.timestamp) prev.timestamp = m.timestamp;
      } else {
        merged.push({ ...m });
      }
    }
    return merged.filter(m => m.content || m.thinking || m.tools);
  }

  // Find the active leaf when the API omits current_node: start at the root
  // and keep following the newest (last) child.
  function findActiveLeaf(mapping) {
    const ids = Object.keys(mapping);
    let id = ids.find(k => !mapping[k].parent || !mapping[mapping[k].parent]) || ids[0];
    const seen = new Set();
    while (id && mapping[id] && !seen.has(id)) {
      seen.add(id);
      const kids = (mapping[id].children || []).filter(c => mapping[c]);
      if (!kids.length) return id;
      id = kids[kids.length - 1];
    }
    return id;
  }

  async function parseAPIResponse(apiData) {
    console.log("[CB] ChatGPT API keys:", Object.keys(apiData || {}).join(", "));
    if (apiData && apiData.mapping && !(apiData.current_node && apiData.mapping[apiData.current_node])) {
      apiData = { ...apiData, current_node: findActiveLeaf(apiData.mapping) };
    }
    if (apiData.current_node && apiData.mapping && apiData.mapping[apiData.current_node]) {
      return {
        title: apiData.title || "Untitled Conversation",
        model: apiData.default_model_slug || apiData.model_slug || "ChatGPT",
        messages: await parseActiveBranch(apiData),
        rawNodeCount: Object.keys(apiData.mapping).length,
        platform: "chatgpt",
        method: "api",
        exportTimestamp: new Date().toISOString()
      };
    }
    return parseAPIResponseLegacy(apiData);
  }

  function parseAPIResponseLegacy(apiData) {
    const title = apiData.title || apiData.name || "Untitled Conversation";
    const model = apiData.model || apiData.current_model || apiData.model_slug || "ChatGPT";
    const mapping = apiData.mapping || {};

    const messages = [];
    const rootIds = Object.keys(mapping).filter(id => {
      const parent = mapping[id].parent;
      return parent === null || parent === "" || parent === undefined;
    });

    if (rootIds.length === 0) return { title, model, messages, platform: "chatgpt", method: "api" };

    function traverseTree(nodeId) {
      const node = mapping[nodeId];
      if (!node || !node.message) return;

      const msg = node.message;
      const role = msg.author?.role || "unknown";
      if (role === "system" || role === "tool" || role === "hidden") return;
      if (!msg.content) return;

      const parts = msg.content.parts || [];
      let textContent = "";

      if (typeof msg.content === "string") {
        textContent = msg.content;
      } else if (Array.isArray(parts)) {
        textContent = parts
          .filter(p => typeof p === "string")
          .join("\n\n");
      }

      if (textContent.trim()) {
        messages.push({
          role: role === "user" ? "user" : "assistant",
          content: textContent.trim(),
          timestamp: msg.create_time ? new Date(msg.create_time * 1000).toISOString() : null
        });
      }

      if (node.children && node.children.length > 0) {
        traverseTree(node.children[node.children.length - 1]);
      }
    }

    traverseTree(rootIds[0]);

    return {
      title,
      model,
      messages,
      rawNodeCount: Object.keys(mapping).length,
      platform: "chatgpt",
      method: "api",
      exportTimestamp: new Date().toISOString()
    };
  }

  /* ── Main Capture Flow ───────────────────────────────────── */
  // DOM first (reliable), API second (may fail with 404)

  async function captureConversation() {
    // Try the API first: it returns the full conversation (not only what is rendered)
    try {
      const apiData = await fetchFromAPI();
      const parsed = await parseAPIResponse(apiData);
      if (parsed.messages.length > 0) {
        console.log(`[CB] ChatGPT: API capture succeeded — ${parsed.messages.length} messages`);
        return parsed;
      }
    } catch (apiErr) {
      console.log("[CB] ChatGPT: API capture failed, falling back to DOM:", apiErr.message);
    }

    const domResult = scrapeFromDOM();

    if (domResult.messages && domResult.messages.length >= 2) {
      console.log(`[CB] ChatGPT: DOM extraction succeeded — ${domResult.messages.length} messages`);
      return domResult;
    }


    // If DOM found at least something, return it (even if just 1 message)
    if (domResult.messages && domResult.messages.length > 0) {
      return domResult;
    }

    // Both methods failed
    if (domResult.error) {
      throw new Error(domResult.error);
    }
    throw new Error(
      "Could not extract ChatGPT conversation. " +
      "Please make sure: (1) You're on chatgpt.com with a conversation open, " +
      "(2) Messages are visible and fully loaded on screen, " +
      "(3) Try scrolling down to load all messages first."
    );
  }

  /* ── Message Listener (from popup) ──────────────────────── */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.target !== "content-chatgpt") return;

    switch (msg.action) {
      case "ping":
        sendResponse({ alive: true, platform: "chatgpt" });
        return false;

      case "detect":
        sendResponse({
          platform: "chatgpt",
          hasConversation: CBCommon.isChatPage(),
          conversationId: CBCommon.getConversationId(),
          url: window.location.href
        });
        return false;

      case "scrape":
        captureConversation()
          .then(data => {
            sendResponse({ ok: true, data: data });
          })
          .catch(err => {
            sendResponse({ ok: false, error: err.message });
          });
        return true;

      default:
        return false;
    }
  });

  console.log("[Context Bridge v5.1] ChatGPT scraper loaded (API-first, images + cleanup).");
})();
