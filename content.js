(() => {
  if (window.__tabPilotInjected) return;
  window.__tabPilotInjected = true;

  const ATTR_ID = 'data-tabpilot-id';

  function isElementVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function highlightElement(el) {
    const prevOutline = el.style.outline;
    const prevOffset = el.style.outlineOffset;
    el.style.outline = '2px solid #06b6d4';
    el.style.outlineOffset = '2px';
    setTimeout(() => {
      el.style.outline = prevOutline;
      el.style.outlineOffset = prevOffset;
    }, 900);
  }

  function cleanText(str, maxLen = 120) {
    const normalized = (str || '').replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLen) return normalized;
    return `${normalized.slice(0, maxLen)}…`;
  }

  // -------------------------------------------------------------------------
  // Knowledge Extraction
  // -------------------------------------------------------------------------

  function extractKnowledge(maxChars = 10000) {
    const title = document.title || '';
    const url = window.location.href;
    const description =
      document.querySelector('meta[name="description"]')?.getAttribute('content') || '';
    const selection = window.getSelection()?.toString()?.trim() || '';

    const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
      .filter((el) => isElementVisible(el))
      .map((el) => cleanText(el.innerText, 120))
      .filter(Boolean)
      .slice(0, 30);

    const root =
      document.querySelector('main') ||
      document.querySelector('article') ||
      document.body;

    let rawText = root ? root.innerText || '' : '';
    rawText = rawText
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();

    const truncated = rawText.length > maxChars;
    const text = truncated ? `${rawText.slice(0, maxChars)}\n\n[...truncated]` : rawText;

    // Tell the AI whether the page has more content below the current viewport
    const scrollY = Math.round(window.scrollY);
    const totalHeight = document.documentElement.scrollHeight;
    const viewportHeight = window.innerHeight;
    const hasMoreContent = (scrollY + viewportHeight) < (totalHeight - 50);

    return {
      title,
      url,
      description,
      selection,
      headings,
      text,
      totalChars: rawText.length,
      truncated,
      scrollY,
      scrollHeight: totalHeight,
      viewportHeight,
      hasMoreContent
    };
  }

  function extractTable(maxRows = 30, maxChars = 5000) {
    const rowLimit = Math.min(Math.max(Number(maxRows) || 30, 1), 100);
    const charLimit = Math.min(Math.max(Number(maxChars) || 5000, 500), 10000);
    const tables = Array.from(document.querySelectorAll('table'))
      .filter((table) => isElementVisible(table))
      .slice(0, 5);

    const rows = [];
    for (const table of tables) {
      let tableRowCount = 0;
      for (const tr of table.querySelectorAll('tr')) {
        if (tableRowCount >= rowLimit) break;
        const cells = Array.from(tr.querySelectorAll('th, td'))
          .map((cell) => cleanText(cell.innerText, 500))
          .filter((value) => value);
        if (cells.length) rows.push(cells);
        tableRowCount++;
      }
    }

    if (rows.length) {
      const text = rows.map((row) => row.join('\t')).join('\n');
      return {
        title: document.title,
        url: window.location.href,
        format: 'tsv',
        text: text.length > charLimit ? `${text.slice(0, charLimit)}\n[...truncated]` : text,
        rowCount: rows.length,
        truncated: text.length > charLimit
      };
    }

    const knowledge = extractKnowledge(charLimit);
    return {
      title: knowledge.title,
      url: knowledge.url,
      format: 'text',
      text: knowledge.text,
      rowCount: 0,
      truncated: knowledge.truncated,
      note: 'No visible HTML table found; returned readable page text instead.'
    };
  }

  function extractVisibleImages(maxImages = 4) {
    const limit = Math.min(Math.max(Number(maxImages) || 4, 1), 8);
    const seen = new Set();
    const images = [];

    for (const image of document.querySelectorAll('img')) {
      if (!isElementVisible(image)) continue;
      const rect = image.getBoundingClientRect();
      if (
        rect.bottom <= 0 ||
        rect.top >= window.innerHeight ||
        rect.right <= 0 ||
        rect.left >= window.innerWidth
      ) {
        continue;
      }
      const source = image.currentSrc || image.src;
      if (!source) continue;

      let url;
      try {
        url = new URL(source, window.location.href);
      } catch {
        continue;
      }
      if (!['http:', 'https:'].includes(url.protocol) || seen.has(url.href)) continue;
      seen.add(url.href);

      images.push({
        src: url.href,
        label: cleanText(image.alt || image.title || '', 120),
        width: image.naturalWidth || image.width,
        height: image.naturalHeight || image.height
      });
      if (images.length >= limit) break;
    }

    return { title: document.title, url: window.location.href, images };
  }

  // -------------------------------------------------------------------------
  // Interactive DOM State & Element Indexing
  // -------------------------------------------------------------------------

  function getPageState() {
    document.querySelectorAll(`[${ATTR_ID}]`).forEach((el) => el.removeAttribute(ATTR_ID));

    const selector = [
      'a[href]',
      'button',
      'input:not([type="hidden"])',
      'textarea',
      'select',
      '[role="button"]',
      '[role="link"]',
      '[role="textbox"]',
      '[role="option"]',
      '[role="menuitem"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="combobox"]',
      '[role="searchbox"]',
      '[role="tab"]',
      '[role="switch"]',
      '[contenteditable="true"]',
      '[contenteditable="plaintext-only"]'
    ].join(',');

    const candidates = Array.from(document.querySelectorAll(selector)).filter((el) => {
      if (!isElementVisible(el)) return false;
      if (el.disabled) return false;
      const rect = el.getBoundingClientRect();
      return rect.width >= 4 && rect.height >= 4;
    });
    candidates.sort((a, b) => interactivePriority(b) - interactivePriority(a));

    const elements = [];
    let counter = 1;
    const MAX_ELEMENTS = 120;

    for (const el of candidates) {
      if (counter > MAX_ELEMENTS) break;
      const id = counter++;
      el.setAttribute(ATTR_ID, String(id));

      const tag = el.tagName.toLowerCase();
      const entry = { id, tag };

      if (el.type) entry.type = el.type;

      // Report checked state for checkboxes and radios — critical for form filling
      if (el.type === 'checkbox' || el.type === 'radio' ||
          el.getAttribute('role') === 'checkbox' || el.getAttribute('role') === 'radio') {
        entry.checked = el.type === 'checkbox' || el.type === 'radio'
          ? el.checked
          : el.getAttribute('aria-checked') === 'true';
      }

      const labelText = cleanText(getInteractiveLabel(el), 80);
      if (labelText) entry.text = labelText;

      if (el.placeholder) entry.placeholder = cleanText(el.placeholder, 60);
      if ('value' in el && el.value && tag !== 'button') {
        entry.value = el.type === 'password' ? '***' : cleanText(String(el.value), 60);
      }
      if (tag === 'a' && el.href) entry.href = cleanText(el.href, 100);
      if (tag === 'select') {
        entry.options = Array.from(el.options)
          .slice(0, 15)
          .map((o) => ({ text: cleanText(o.text || o.value, 40), selected: o.selected }));
      }

      // Mark required fields
      if (el.required || el.getAttribute('aria-required') === 'true') {
        entry.required = true;
      }

      // Report validation state
      if (el.validity && !el.validity.valid && el.value) {
        entry.invalid = true;
        entry.validationMessage = el.validationMessage ? cleanText(el.validationMessage, 80) : undefined;
      }

      elements.push(entry);
    }

    const scrollY = Math.round(window.scrollY);
    const scrollHeight = document.documentElement.scrollHeight;
    const viewportHeight = window.innerHeight;
    return {
      title: document.title,
      url: window.location.href,
      scrollY,
      scrollHeight,
      viewportHeight,
      hasMoreContent: (scrollY + viewportHeight) < (scrollHeight - 50),
      elementCount: elements.length,
      elements
    };
  }

  // -------------------------------------------------------------------------
  // DOM Actions
  // -------------------------------------------------------------------------

  function findById(id) {
    const el = document.querySelector(`[${ATTR_ID}="${id}"]`);
    if (!el) {
      throw new Error(`Element [${id}] not found. Call get_page_state to refresh element IDs.`);
    }
    return el;
  }

  function getInteractiveLabel(el) {
    const labelledBy = (el.getAttribute('aria-labelledby') || '')
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.innerText || '')
      .join(' ');
    const labels = el.labels ? Array.from(el.labels).map((label) => label.innerText || '').join(' ') : '';
    const buttonValue =
      el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type)
        ? el.value
        : '';
    return cleanText(
      [
        el.innerText,
        el.getAttribute('aria-label'),
        labelledBy,
        el.getAttribute('title'),
        el.getAttribute('placeholder'),
        labels,
        buttonValue
      ]
        .filter(Boolean)
        .join(' '),
      200
    );
  }

  function interactivePriority(el) {
    const label = getInteractiveLabel(el).toLowerCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    const type = (el.type || '').toLowerCase();
    let priority = 0;

    // Submit / action buttons
    if (/apply|lamar|kirim lamaran/.test(label)) priority += 100;
    else if (/submit|send application|send|kirim/.test(label)) priority += 80;
    else if (type === 'submit') priority += 70;
    else if (/register|daftar|sign.?up/.test(label)) priority += 65;
    else if (/login|masuk|sign.?in/.test(label)) priority += 65;
    else if (/confirm|konfirmasi|checkout|bayar|pay/.test(label)) priority += 65;
    else if (/continue|next|berikutnya|selanjutnya|lanjut/.test(label)) priority += 50;
    else if (/save|simpan|update|perbarui/.test(label)) priority += 40;
    else if (/finish|selesai|done/.test(label)) priority += 35;

    // Form inputs should be accessible before generic links
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') priority += 10;
    if (role === 'textbox' || role === 'combobox') priority += 10;

    const rect = el.getBoundingClientRect();
    if (rect.top < window.innerHeight && rect.bottom > 0) priority += 5;
    return priority;
  }

  function clickElement(id) {
    const el = findById(id);
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    highlightElement(el);
    el.focus?.();

    // Dispatch full pointer + mouse event chain that modern web apps expect.
    // Many SPA submit buttons and custom components listen on pointerdown/mousedown, not click.
    const rect = el.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    const eventInit = { bubbles: true, cancelable: true, clientX: cx, clientY: cy };

    el.dispatchEvent(new PointerEvent('pointerover', eventInit));
    el.dispatchEvent(new MouseEvent('mouseover', eventInit));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...eventInit, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...eventInit, bubbles: false }));
    el.dispatchEvent(new PointerEvent('pointermove', eventInit));
    el.dispatchEvent(new MouseEvent('mousemove', eventInit));
    el.dispatchEvent(new PointerEvent('pointerdown', eventInit));
    el.dispatchEvent(new MouseEvent('mousedown', eventInit));
    el.dispatchEvent(new PointerEvent('pointerup', eventInit));
    el.dispatchEvent(new MouseEvent('mouseup', eventInit));
    el.click();

    return {
      ok: true,
      clickedId: id,
      tag: el.tagName.toLowerCase(),
      text: cleanText(el.innerText || el.getAttribute('aria-label') || '', 60)
    };
  }

  function setNativeValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLInputElement
          ? HTMLInputElement.prototype
          : null;
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
    if (setter) {
      setter.call(el, value);
    } else if ('value' in el) {
      el.value = value;
    } else if (el.isContentEditable) {
      el.textContent = value;
    }
  }

  function typeText(id, text, clearFirst = true, pressEnter = false) {
    const el = findById(id);
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    highlightElement(el);
    el.focus();
    el.dispatchEvent(new Event('focus', { bubbles: true }));

    const nextValue = clearFirst ? text : `${el.value || el.textContent || ''}${text}`;

    // For contenteditable, execCommand works better on some editors; fallback to direct set.
    const isEditable = el.isContentEditable;
    if (isEditable && clearFirst) {
      try {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        selection?.removeAllRanges();
        selection?.addRange(range);
        document.execCommand('insertText', false, text);
      } catch {
        setNativeValue(el, nextValue);
      }
    } else {
      // Dispatch beforeinput so frameworks that use it (masked inputs, validators) fire first
      try {
        el.dispatchEvent(new InputEvent('beforeinput', {
          bubbles: true, cancelable: true,
          inputType: clearFirst ? 'insertReplacementText' : 'insertText',
          data: text
        }));
      } catch { /* older browsers may not support InputEvent constructor */ }

      setNativeValue(el, nextValue);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }

    el.dispatchEvent(new Event('change', { bubbles: true }));

    if (pressEnter) {
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
      );
      el.dispatchEvent(
        new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
      );
      el.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
      );
      if (el.form && typeof el.form.requestSubmit === 'function') {
        try {
          el.form.requestSubmit();
        } catch {
          // Ignore if form submission is blocked or handled via JS
        }
      }
    }

    // Note: do not auto-blur here; blur can dismiss autocomplete dropdowns that the agent needs to see/click.
    // Validation on blur will run when the agent clicks another element or submits.

    return {
      ok: true,
      typedId: id,
      valueLength: nextValue.length,
      pressEnter,
      currentValue: (el.value ?? el.textContent ?? '').slice(0, 120)
    };
  }

  function selectOption(id, value) {
    const el = findById(id);
    if (el.tagName.toLowerCase() !== 'select') {
      throw new Error(`Element [${id}] is <${el.tagName.toLowerCase()}>, not a <select>.`);
    }
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    highlightElement(el);

    const target = String(value).toLowerCase();
    const match = Array.from(el.options).find(
      (opt) =>
        opt.value.toLowerCase() === target || opt.text.trim().toLowerCase() === target
    );

    if (!match) {
      throw new Error(`Option "${value}" not found in select [${id}].`);
    }

    el.value = match.value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, selectedId: id, value: match.value, text: match.text };
  }

  function scrollPage(direction = 'down', amount = 600) {
    const px = Number(amount) || 600;
    if (direction === 'top') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (direction === 'bottom') {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
    } else if (direction === 'up') {
      window.scrollBy({ top: -px, behavior: 'smooth' });
    } else {
      window.scrollBy({ top: px, behavior: 'smooth' });
    }
    const scrollY = Math.round(window.scrollY);
    const totalHeight = document.documentElement.scrollHeight;
    const viewportHeight = window.innerHeight;
    const hasMoreContent = (scrollY + viewportHeight) < (totalHeight - 50);
    return {
      ok: true,
      direction,
      scrollY,
      scrollHeight: totalHeight,
      hasMoreContent
    };
  }

  // -------------------------------------------------------------------------
  // Message Listener
  // -------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    try {
      switch (msg?.type) {
        case 'PING':
          sendResponse({ ok: true });
          break;
        case 'EXTRACT_KNOWLEDGE':
          sendResponse(extractKnowledge(msg.maxChars || 10000));
          break;
        case 'EXTRACT_VISIBLE_IMAGES':
          sendResponse(extractVisibleImages(msg.maxImages));
          break;
        case 'EXTRACT_TABLE':
          sendResponse(extractTable(msg.maxRows, msg.maxChars));
          break;
        case 'GET_PAGE_STATE':
          sendResponse(getPageState());
          break;
        case 'CLICK_ELEMENT':
          sendResponse(clickElement(msg.id));
          break;
        case 'TYPE_TEXT':
          sendResponse(typeText(msg.id, msg.text, msg.clearFirst, msg.pressEnter));
          break;
        case 'SELECT_OPTION':
          sendResponse(selectOption(msg.id, msg.value));
          break;
        case 'SCROLL_PAGE':
          sendResponse(scrollPage(msg.direction, msg.amount));
          break;
        default:
          sendResponse({ error: `Unknown content message: ${msg?.type}` });
      }
    } catch (err) {
      sendResponse({ error: err?.message || String(err) });
    }
    return false;
  });
})();
