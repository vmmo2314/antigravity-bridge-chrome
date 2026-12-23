(() => {
  if (window.__agyBridgeLoaded) return;
  window.__agyBridgeLoaded = true;

  const refs = new Map();
  let overlayHost = null;
  let shadow = null;
  let badgeEl = null;
  let badgeLabelEl = null;
  let shutterEl = null;
  let cursorEl = null;
  let highlightEl = null;
  let rippleLayer = null;
  let overlayActive = false;
  let highlightTimer = null;
  let flashTimer = null;

  function ensureOverlay() {
    if (overlayHost && document.documentElement.contains(overlayHost)) return;
    overlayHost = document.createElement("div");
    overlayHost.id = "__agy-bridge-overlay";
    overlayHost.style.cssText =
      "position:fixed;inset:0;pointer-events:none;z-index:2147483647;display:none;";
    shadow = overlayHost.attachShadow({ mode: "closed" });

    shadow.innerHTML = `
      <style>
        .border {
          position: fixed;
          inset: 0;
          border: 2.5px solid rgba(99, 102, 241, 0.78);
          box-shadow: inset 0 0 22px rgba(99, 102, 241, 0.22);
          pointer-events: none;
          box-sizing: border-box;
        }
        .badge {
          position: fixed;
          bottom: 12px;
          left: 50%;
          transform: translateX(-50%);
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 5px 10px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.92);
          color: #f8fafc;
          font: 600 12px/1 system-ui, -apple-system, Segoe UI, sans-serif;
          box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
          border: 1px solid rgba(129, 140, 248, 0.45);
          pointer-events: auto;
          user-select: none;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #818cf8;
          box-shadow: 0 0 8px #818cf8;
          animation: pulse 1.6s infinite ease-in-out;
        }
        @keyframes pulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.45; transform: scale(0.82); }
        }
        .stop {
          background: rgba(239, 68, 68, 0.2);
          color: #fca5a5;
          border: 1px solid rgba(239, 68, 68, 0.45);
          border-radius: 999px;
          padding: 3px 8px;
          font: 600 11px/1 system-ui, sans-serif;
          cursor: pointer;
        }
        .stop:hover {
          background: rgba(239, 68, 68, 0.38);
          color: #ffffff;
        }
        .cursor {
          position: fixed;
          top: 0;
          left: 0;
          pointer-events: none;
          transform: translate3d(-100px, -100px, 0);
          transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease;
          opacity: 0;
          filter: drop-shadow(0 3px 6px rgba(0, 0, 0, 0.4));
        }
        .cursor.visible { opacity: 1; }
        .cursor-tag {
          position: absolute;
          left: 16px;
          top: 16px;
          background: #4f46e5;
          color: #ffffff;
          font: 600 10px/1 system-ui, sans-serif;
          padding: 3px 6px;
          border-radius: 6px;
          white-space: nowrap;
        }
        .highlight {
          position: fixed;
          border: 2px solid #6366f1;
          background: rgba(99, 102, 241, 0.14);
          border-radius: 6px;
          pointer-events: none;
          opacity: 0;
          transition: opacity 200ms ease;
          box-sizing: border-box;
        }
        .ripple {
          position: fixed;
          width: 28px;
          height: 28px;
          margin-left: -14px;
          margin-top: -14px;
          border-radius: 50%;
          border: 2.5px solid #818cf8;
          pointer-events: none;
          animation: rippleAnim 420ms ease-out forwards;
        }
        @keyframes rippleAnim {
          0% { transform: scale(0.35); opacity: 0.95; }
          100% { transform: scale(1.9); opacity: 0; }
        }
        .shutter {
          position: fixed;
          inset: 0;
          pointer-events: none;
          opacity: 0;
          background: radial-gradient(circle at center, rgba(255, 255, 255, 0.22) 0%, rgba(99, 102, 241, 0.28) 100%);
          box-shadow: inset 0 0 0 4px rgba(129, 140, 248, 0.95), inset 0 0 42px rgba(99, 102, 241, 0.55);
          box-sizing: border-box;
        }
        .shutter.flash {
          animation: shutterAnim 380ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
        }
        @keyframes shutterAnim {
          0% { opacity: 0.95; }
          40% { opacity: 0.55; }
          100% { opacity: 0; }
        }
        .badge.captured {
          border-color: rgba(52, 211, 153, 0.75);
        }
        .badge.captured .dot {
          background: #34d399;
          box-shadow: 0 0 10px #34d399;
        }
      </style>
      <div class="border"></div>
      <div class="shutter"></div>
      <div class="badge">
        <span class="dot"></span>
        <span class="badge-label">Antigravity</span>
        <button class="stop" type="button">Stop</button>
      </div>
      <div class="highlight"></div>
      <div class="ripples"></div>
      <div class="cursor">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
          <path d="M4 2.5L19.5 11.2L12.6 13.1L9.6 20L4 2.5Z" fill="#4F46E5" stroke="#FFFFFF" stroke-width="1.8" stroke-linejoin="round"/>
        </svg>
        <div class="cursor-tag">AGY</div>
      </div>
    `;

    badgeEl = shadow.querySelector(".badge");
    badgeLabelEl = shadow.querySelector(".badge-label");
    shutterEl = shadow.querySelector(".shutter");
    cursorEl = shadow.querySelector(".cursor");
    highlightEl = shadow.querySelector(".highlight");
    rippleLayer = shadow.querySelector(".ripples");

    shadow.querySelector(".stop").addEventListener("click", (e) => {
      e.stopPropagation();
      setOverlayActive(false);
      chrome.runtime.sendMessage({ type: "AGY_USER_STOP" });
    });

    document.documentElement.appendChild(overlayHost);
  }

  function setOverlayActive(active) {
    overlayActive = Boolean(active);
    if (overlayActive) {
      ensureOverlay();
      overlayHost.style.display = "block";
    } else if (overlayHost) {
      overlayHost.style.display = "none";
      if (cursorEl) cursorEl.classList.remove("visible");
    }
  }

  function flashScreenshot() {
    ensureOverlay();
    const wasActive = overlayActive;
    if (!wasActive) {
      overlayHost.style.display = "block";
    }
    if (shutterEl) {
      shutterEl.classList.remove("flash");
      void shutterEl.offsetWidth;
      shutterEl.classList.add("flash");
    }
    if (badgeEl && badgeLabelEl) {
      badgeEl.classList.add("captured");
      badgeLabelEl.textContent = "Captura tomada";
    }
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      if (badgeEl && badgeLabelEl) {
        badgeEl.classList.remove("captured");
        badgeLabelEl.textContent = "Antigravity";
      }
      if (!overlayActive && overlayHost) {
        overlayHost.style.display = "none";
      }
    }, 950);
  }

  function moveCursor(x, y, rect, ripple) {
    ensureOverlay();
    if (!overlayActive) setOverlayActive(true);
    cursorEl.classList.add("visible");
    cursorEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;

    if (rect && rect.width > 0 && rect.height > 0) {
      highlightEl.style.left = `${Math.round(rect.x)}px`;
      highlightEl.style.top = `${Math.round(rect.y)}px`;
      highlightEl.style.width = `${Math.round(rect.width)}px`;
      highlightEl.style.height = `${Math.round(rect.height)}px`;
      highlightEl.style.opacity = "1";
      if (highlightTimer) clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => {
        highlightEl.style.opacity = "0";
      }, 650);
    }

    if (ripple) {
      const r = document.createElement("div");
      r.className = "ripple";
      r.style.left = `${Math.round(x)}px`;
      r.style.top = `${Math.round(y)}px`;
      rippleLayer.appendChild(r);
      setTimeout(() => r.remove(), 450);
    }
  }

  const INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "TEXTAREA", "SELECT", "SUMMARY", "OPTION"]);
  const INTERACTIVE_ROLES = new Set([
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "option",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "tab",
    "checkbox",
    "radio",
    "switch",
    "slider",
    "spinbutton",
    "treeitem",
  ]);

  function cleanText(str, maxLen = 80) {
    const s = String(str || "").replace(/\s+/g, " ").trim();
    return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
  }

  function isVisible(el, viewportOnly) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id === "__agy-bridge-overlay") return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.hidden) return false;

    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;

    if (viewportOnly) {
      if (
        rect.bottom < 0 ||
        rect.top > window.innerHeight ||
        rect.right < 0 ||
        rect.left > window.innerWidth
      ) {
        return false;
      }
    }
    return true;
  }

  function getLabel(el) {
    const aria = el.getAttribute("aria-label");
    if (aria) return cleanText(aria);

    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText || "")
        .join(" ");
      if (parts.trim()) return cleanText(parts);
    }

    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl && lbl.innerText) return cleanText(lbl.innerText);
    }

    const parentLabel = el.closest("label");
    if (parentLabel && parentLabel.innerText) {
      return cleanText(parentLabel.innerText);
    }

    const title = el.getAttribute("title");
    if (title) return cleanText(title);

    const alt = el.getAttribute("alt") || el.querySelector?.("img[alt]")?.getAttribute("alt");
    if (alt) return cleanText(alt);

    if (el.tagName === "INPUT" && (el.type === "submit" || el.type === "button") && el.value) {
      return cleanText(el.value);
    }

    const text = el.innerText || el.textContent || "";
    if (text.trim()) return cleanText(text);

    return cleanText(el.getAttribute("placeholder") || el.getAttribute("name") || "");
  }

  function isInteractive(el) {
    const tag = el.tagName;
    if (tag === "INPUT" && (el.type || "").toLowerCase() === "hidden") return false;
    if (tag === "A" && !el.hasAttribute("href") && !el.getAttribute("role")) return false;
    if (INTERACTIVE_TAGS.has(tag)) return true;

    const role = (el.getAttribute("role") || "").toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;

    if (el.isContentEditable && !el.parentElement?.isContentEditable) return true;

    const tabIndex = el.getAttribute("tabindex");
    if (tabIndex !== null && tabIndex !== "-1") return true;

    if (typeof el.onclick === "function" || el.hasAttribute("onclick")) return true;

    const style = window.getComputedStyle(el);
    if (style.cursor === "pointer") {
      if (el.parentElement?.closest("a,button,input,select,textarea,[role='button'],[role='link'],[role='menuitem'],[role='tab']")) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < window.innerWidth * 0.9 && rect.height < 220) {
        if (!el.querySelector("a,button,input,select,textarea,[role='button'],[role='link']")) {
          if (getLabel(el).length > 0) return true;
        }
      }
    }
    return false;
  }

  function formatElement(refId, el) {
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute("role") || "").toLowerCase();
    let kind = role || tag;
    if (tag === "input") kind = `input:${(el.type || "text").toLowerCase()}`;
    else if (el.isContentEditable && !role) kind = "editable";

    const parts = [`${refId} [${kind}]`];
    const label = getLabel(el);
    if (label) parts.push(`"${label}"`);

    const placeholder = el.getAttribute("placeholder");
    if (placeholder && cleanText(placeholder) !== label) {
      parts.push(`ph="${cleanText(placeholder, 40)}"`);
    }

    if (tag === "input" || tag === "textarea") {
      const type = (el.type || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        parts.push(el.checked ? "checked" : "unchecked");
      } else if (type !== "password" && type !== "submit" && type !== "button") {
        if (el.value) parts.push(`val="${cleanText(el.value, 50)}"`);
      } else if (type === "password" && el.value) {
        parts.push("val=***");
      }
    } else if (tag === "select") {
      const selOpt = el.options[el.selectedIndex];
      if (selOpt) parts.push(`val="${cleanText(selOpt.text || selOpt.value, 40)}"`);
    } else if (el.isContentEditable) {
      const txt = cleanText(el.innerText, 50);
      if (txt && txt !== label) parts.push(`val="${txt}"`);
    }

    if (tag === "a") {
      const href = el.getAttribute("href") || "";
      if (href && !href.startsWith("javascript:") && href !== "#") {
        parts.push(`-> ${cleanText(href, 60)}`);
      }
    }

    if (el.disabled || el.getAttribute("aria-disabled") === "true") parts.push("disabled");
    const expanded = el.getAttribute("aria-expanded");
    if (expanded === "true" || expanded === "false") parts.push(`expanded=${expanded}`);
    const selected = el.getAttribute("aria-selected");
    if (selected === "true") parts.push("selected");

    return parts.join(" ");
  }

  function collectElements(root, out, viewportOnly) {
    const stack = [root];
    const seen = new Set();

    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || seen.has(node)) continue;
      seen.add(node);

      if (node.nodeType === 1) {
        if (node.id === "__agy-bridge-overlay") continue;
        if (node.getAttribute("aria-hidden") === "true" || node.hidden) continue;

        if (isInteractive(node) && isVisible(node, viewportOnly)) {
          out.push(node);
        }
        if (node.shadowRoot) {
          stack.push(node.shadowRoot);
        }
      }

      const children = node.children;
      if (children) {
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push(children[i]);
        }
      }
    }
  }

  function readPage({ mode = "interactive", query = "", selector = "", viewportOnly = true, maxChars = 6000 }) {
    const root = selector ? document.querySelector(selector) : document.body || document.documentElement;
    if (!root) return { text: `Selector not found: ${selector}` };

    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const header = `URL: ${location.href} | Title: ${cleanText(document.title, 70)} | Viewport: ${window.innerWidth}x${window.innerHeight} | Scroll: ${Math.round(window.scrollY)}/${Math.round(maxScroll)}`;

    if (mode === "focused") {
      const el = document.activeElement;
      if (!el || el === document.body) {
        return { text: `${header}\nFocused: none (body)` };
      }
      return { text: `${header}\nFocused: ${formatElement("focused", el)}` };
    }

    if (mode === "text") {
      const raw = (root.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
      const budget = Math.max(200, maxChars - header.length - 40);
      const body = raw.length > budget ? raw.slice(0, budget) + `\n... (truncated, total ${raw.length} chars)` : raw;
      return { text: `${header}\n\n${body}` };
    }

    refs.clear();
    const found = [];
    collectElements(root, found, viewportOnly);

    const q = query.trim().toLowerCase();
    const lines = [];
    let count = 0;
    let charCount = header.length + 2;
    let omitted = 0;

    for (const el of found) {
      const refId = `r${count + 1}`;
      const line = formatElement(refId, el);
      if (q && !line.toLowerCase().includes(q)) continue;

      count++;
      refs.set(refId, el);

      if (charCount + line.length + 1 <= maxChars) {
        lines.push(line);
        charCount += line.length + 1;
      } else {
        omitted++;
      }
    }

    const parts = [header];
    if (lines.length === 0) {
      parts.push(
        q
          ? `No interactive elements matched query="${query}" (viewportOnly=${viewportOnly}).`
          : `No interactive elements found (viewportOnly=${viewportOnly}).`
      );
    } else {
      parts.push(lines.join("\n"));
      if (omitted > 0) {
        parts.push(`(+${omitted} more elements omitted by maxChars=${maxChars}; use query="..." or scroll)`);
      }
    }
    return { text: parts.join("\n") };
  }

  function resolveRef(refId) {
    const el = refs.get(refId);
    if (!el || !el.isConnected) {
      return { ok: false, error: `Ref '${refId}' is stale or detached. Call chrome_read again.` };
    }
    let rect = el.getBoundingClientRect();
    if (
      rect.bottom < 0 ||
      rect.top > window.innerHeight ||
      rect.right < 0 ||
      rect.left > window.innerWidth
    ) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      rect = el.getBoundingClientRect();
    }
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    return {
      ok: true,
      x,
      y,
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      label: `[${el.tagName.toLowerCase()} "${getLabel(el)}"]`,
    };
  }

  function selectOption(refId, text) {
    const el = refs.get(refId);
    if (!el || !el.isConnected || el.tagName !== "SELECT") {
      return { ok: false, error: `Ref '${refId}' is not a valid <select> element.` };
    }
    const needle = String(text).toLowerCase();
    let match = null;
    for (const opt of el.options) {
      if (opt.value === text || opt.text.trim() === text) {
        match = opt;
        break;
      }
    }
    if (!match) {
      for (const opt of el.options) {
        if (opt.value.toLowerCase().includes(needle) || opt.text.toLowerCase().includes(needle)) {
          match = opt;
          break;
        }
      }
    }
    if (!match) {
      const avail = [...el.options].map((o) => o.text.trim()).slice(0, 12).join(", ");
      return { ok: false, error: `Option "${text}" not found. Available: ${avail}` };
    }
    el.value = match.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, selected: match.text.trim() || match.value };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === "AGY_PING") {
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "AGY_OVERLAY_SET") {
      setOverlayActive(msg.active);
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "AGY_OVERLAY_HIDE_TEMP") {
      if (overlayHost && overlayActive) {
        overlayHost.style.display = msg.hide ? "none" : "block";
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "AGY_BADGE_PASSTHROUGH") {
      if (badgeEl) {
        badgeEl.style.pointerEvents = msg.passthrough ? "none" : "auto";
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "AGY_SCREENSHOT_FLASH") {
      flashScreenshot();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "AGY_CURSOR_MOVE") {
      moveCursor(msg.x, msg.y, msg.rect, msg.ripple);
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "AGY_READ_PAGE") {
      sendResponse(readPage(msg));
      return;
    }
    if (msg.type === "AGY_RESOLVE_REF") {
      sendResponse(resolveRef(msg.ref));
      return;
    }
    if (msg.type === "AGY_SELECT_OPTION") {
      sendResponse(selectOption(msg.ref, msg.text));
      return;
    }
  });
})();
