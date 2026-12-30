import { runLocalOcr } from '../lib/ocr-engine.js';
import { extractPdfKnowledge } from '../lib/pdf-knowledge.js';
import { stripReasoningTags } from '../lib/chat-response.js';

const DEFAULT_TASKS = [
  {
    id: 'preset-summarize',
    title: 'Ringkas & Ambil Tautan',
    prompt:
      'Ringkas halaman yang sedang dibuka dan ambil lima tautan terpenting. Akhiri dengan ringkasan Markdown yang rapi.'
  },
  {
    id: 'preset-search',
    title: 'Cari di Situs Ini',
    prompt:
      'Temukan kolom pencarian di halaman ini, cari "dokumentasi API", tunggu hasilnya, lalu rangkum informasi yang muncul.'
  }
];

// State
let chatHistory = [];
let selectedTabIds = []; // Empty means active tab
let savedTasks = [];
let isAutomating = false;
let localAutomationCancelled = false;

// DOM Elements
const navButtons = document.querySelectorAll('.nav-btn');
const tabPanels = document.querySelectorAll('.tab-panel');
const activeModelBadge = document.getElementById('activeModelBadge');

// Chat elements
const includeTabContext = document.getElementById('includeTabContext');
const selectTabsBtn = document.getElementById('selectTabsBtn');
const refreshContextBtn = document.getElementById('refreshContextBtn');
const clearChatBtn = document.getElementById('clearChatBtn');
const tabPickerDrawer = document.getElementById('tabPickerDrawer');
const closeTabPickerBtn = document.getElementById('closeTabPickerBtn');
const tabPickerList = document.getElementById('tabPickerList');
const knowledgePreviewDrawer = document.getElementById('knowledgePreviewDrawer');
const closeKnowledgePreviewBtn = document.getElementById('closeKnowledgePreviewBtn');
const knowledgePreviewMeta = document.getElementById('knowledgePreviewMeta');
const knowledgePreviewText = document.getElementById('knowledgePreviewText');
const chatMessages = document.getElementById('chatMessages');
const chatEmptyState = document.getElementById('chatEmptyState');
const chatContextNotice = document.getElementById('chatContextNotice');
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const chatSendBtn = document.getElementById('chatSendBtn');
const chatAutomateBtn = document.getElementById('chatAutomateBtn');

// Automate elements
const autoGoalInput = document.getElementById('autoGoalInput');
const autoStatusBadge = document.getElementById('autoStatusBadge');
const runAutoBtn = document.getElementById('runAutoBtn');
const stopAutoBtn = document.getElementById('stopAutoBtn');
const saveGoalAsTaskBtn = document.getElementById('saveGoalAsTaskBtn');
const clearAutoLogBtn = document.getElementById('clearAutoLogBtn');
const autoLog = document.getElementById('autoLog');
const clearAutomationMemoryBtn = document.getElementById('clearAutomationMemoryBtn');
const automationMemoryStatus = document.getElementById('automationMemoryStatus');

// Tasks elements
const newTaskBtn = document.getElementById('newTaskBtn');
const taskForm = document.getElementById('taskForm');
const editingTaskId = document.getElementById('editingTaskId');
const taskTitleInput = document.getElementById('taskTitleInput');
const taskPromptInput = document.getElementById('taskPromptInput');
const cancelTaskBtn = document.getElementById('cancelTaskBtn');
const tasksList = document.getElementById('tasksList');

// Settings elements
const settingsForm = document.getElementById('settingsForm');
const baseUrlInput = document.getElementById('baseUrlInput');
const apiKeyInput = document.getElementById('apiKeyInput');
const toggleKeyBtn = document.getElementById('toggleKeyBtn');
const modelInput = document.getElementById('modelInput');
const modelsDatalist = document.getElementById('modelsDatalist');
const fetchModelsBtn = document.getElementById('fetchModelsBtn');
const temperatureInput = document.getElementById('temperatureInput');
const maxTokensInput = document.getElementById('maxTokensInput');
const maxStepsInput = document.getElementById('maxStepsInput');
const toolModeSelect = document.getElementById('toolModeSelect');
const systemPromptInput = document.getElementById('systemPromptInput');
const testConnBtn = document.getElementById('testConnBtn');
const settingsStatus = document.getElementById('settingsStatus');
const connectionDiagCard = document.getElementById('connectionDiagCard');
const diagStatusBadge = document.getElementById('diagStatusBadge');
const diagTableBody = document.getElementById('diagTableBody');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sendBg(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!res || res.ok === false) {
        reject(new Error(res?.error || 'Permintaan gagal.'));
        return;
      }
      resolve(res);
    });
  });
}

function setChatContextNotice(message = '', variant = 'warning', details = '') {
  chatContextNotice.textContent = message;
  chatContextNotice.title = details;
  chatContextNotice.classList.toggle('hidden', !message);
  chatContextNotice.classList.toggle('warning', Boolean(message) && variant === 'warning');
  chatContextNotice.classList.toggle('error', Boolean(message) && variant === 'error');
  chatContextNotice.classList.toggle('info', Boolean(message) && variant === 'info');
}

async function extractLocalOcrContext(tabIds, onProgress = () => {}) {
  try {
    const { images: tabImages } = await sendBg({
      type: 'EXTRACT_TAB_IMAGES',
      tabIds,
      maxImagesPerTab: 4
    });
    const images = tabImages.flatMap((tab) =>
      (tab.images || []).map((image) => ({ ...image, title: tab.title }))
    ).slice(0, 8);
    const sections = [];
    let recognized = 0;
    const errors = tabImages
      .filter((tab) => tab.error)
      .map((tab) => `${tab.title || `Tab ${tab.tabId}`}: ${tab.error}`);

    for (let index = 0; index < images.length; index++) {
      const image = images[index];
      onProgress(`Membaca gambar halaman (${index + 1}/${images.length})...`);
      try {
        const response = await fetch(image.src);
        if (!response.ok) throw new Error(`Gagal memuat gambar (HTTP ${response.status}).`);
        const contentLength = Number(response.headers.get('content-length'));
        if (contentLength > 10 * 1024 * 1024) {
          throw new Error('Ukuran gambar melebihi batas OCR 10 MB.');
        }
        const blob = await response.blob();
        if (!blob.type.startsWith('image/')) throw new Error('URL tersebut tidak menghasilkan gambar.');
        if (blob.size > 10 * 1024 * 1024) throw new Error('Ukuran gambar melebihi batas OCR 10 MB.');

        const result = await runLocalOcr(blob, {
          onProgress: (progress) =>
            onProgress(`Membaca teks gambar ${progress}% · ${index + 1}/${images.length}...`)
        });
        if (!result.text) continue;
        const label = image.label ? ` (${image.label})` : '';
        sections.push(`Tab "${image.title}"${label}:\n${result.text.slice(0, 3000)}`);
        recognized++;
      } catch (err) {
        const label = image.label || 'Image';
        errors.push(`${label}: ${err?.message || String(err)}`);
      }
    }

    return {
      context: sections.join('\n\n').slice(0, 12000),
      errors,
      attempted: images.length,
      recognized
    };
  } catch (err) {
    return {
      context: '',
      errors: [`Gagal mengambil gambar halaman: ${err?.message || String(err)}`],
      attempted: 0
    };
  }
}

async function extractLocalPdfContext(tabIds, onProgress = () => {}) {
  const { pdfs } = await sendBg({ type: 'GET_TAB_PDFS', tabIds });
  const sections = [];
  const errors = [];

  for (const pdf of pdfs) {
    const isLocalFile = pdf.url.startsWith('file:');
    try {
      onProgress(`Membaca PDF secara lokal: ${pdf.title}...`);
      const response = await fetch(pdf.url, {
        credentials: isLocalFile ? 'omit' : 'include'
      });
      if (!response.ok && !isLocalFile) {
        throw new Error(`Gagal memuat PDF (HTTP ${response.status}).`);
      }

      const contentLength = Number(response.headers.get('content-length'));
      if (contentLength > 30 * 1024 * 1024) {
        throw new Error('Ukuran PDF melebihi batas pemrosesan lokal 30 MB.');
      }

      const maxPdfBytes = 30 * 1024 * 1024;
      const blob = response.body?.getReader
        ? await readResponseBlob(response, maxPdfBytes)
        : await response.blob();
      if (blob.size > maxPdfBytes) throw new Error('Ukuran PDF melebihi batas pemrosesan lokal 30 MB.');
      const signature = new TextDecoder().decode((await blob.slice(0, 5).arrayBuffer()));
      if (!blob.type.includes('pdf') && signature !== '%PDF-') {
        throw new Error('Alamat tab tersebut tidak menghasilkan dokumen PDF.');
      }

      const result = await extractPdfKnowledge(blob, {
        maxPages: 30,
        maxChars: 14000,
        onProgress
      });
      const details =
        `(${result.processedPages}/${result.pageCount} pages processed` +
        `${result.ocrPages ? `, ${result.ocrPages} scanned pages OCR'd locally` : ''})`;
      sections.push(
        `=== PDF: ${pdf.title} === ${details}\n${result.text || '(No text found in this PDF.)'}`
      );
    } catch (err) {
      const detail = err?.message || String(err);
      errors.push(
        isLocalFile
          ? `${pdf.title}: PDF lokal tidak dapat dibaca. Buka chrome://extensions, pilih ekstensi ini, lalu aktifkan "Izinkan akses ke URL file" jika akses file belum diizinkan. Detail: ${detail}`
          : `${pdf.title}: ${detail}`
      );
    }
  }

  return { context: sections.join('\n\n').slice(0, 20000), errors, count: pdfs.length };
}

async function readResponseBlob(response, maxBytes) {
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error('Ukuran PDF melebihi batas pemrosesan lokal 30 MB.');
      }
      chunks.push(value);
    }
    return new Blob(chunks, { type: response.headers.get('content-type') || 'application/pdf' });
  } finally {
    reader.releaseLock();
  }
}

function switchTab(tabName) {
  navButtons.forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  tabPanels.forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
}

navButtons.forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

activeModelBadge.addEventListener('click', () => switchTab('settings'));

// ---------------------------------------------------------------------------
// Safe Rich Markdown + Table Renderer (DOM-based, no innerHTML)
// ---------------------------------------------------------------------------

function createLinkElement(url, label) {
  const a = document.createElement('a');
  a.className = 'inline-link';
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.title = url;
  a.textContent = `${label || url} ↗`;
  return a;
}

function appendInlineFormatted(parent, text) {
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()]+[^\s<>().,;!?])/g;
  const parts = String(text).split(tokenRegex);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      const code = document.createElement('code');
      code.textContent = part.slice(1, -1);
      parent.appendChild(code);
    } else if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      const strong = document.createElement('strong');
      strong.textContent = part.slice(2, -2);
      parent.appendChild(strong);
    } else if (part.startsWith('[') && part.includes('](') && part.endsWith(')')) {
      const match = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (match) {
        parent.appendChild(createLinkElement(match[2], match[1]));
      } else {
        parent.appendChild(document.createTextNode(part));
      }
    } else if (/^https?:\/\//.test(part)) {
      parent.appendChild(createLinkElement(part, part));
    } else {
      parent.appendChild(document.createTextNode(part));
    }
  }
}

function isTableRow(line) {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.includes('|');
}

function isTableSeparator(line) {
  return /^\|[\s:|-]+\|$/.test(line.trim());
}

function parseTableCells(line) {
  return line
    .trim()
    .slice(1, -1)
    .split('|')
    .map((c) => c.trim());
}

function renderFormattedContent(container, text) {
  container.innerHTML = '';
  container.classList.add('rich-content');
  const lines = String(text || '').split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim() || 'code';
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing ```
      const codeText = codeLines.join('\n');

      const wrap = document.createElement('div');
      wrap.className = 'code-block-wrap';
      const head = document.createElement('div');
      head.className = 'code-block-head';
      const langSpan = document.createElement('span');
      langSpan.textContent = lang;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-copy-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(codeText).then(() => {
          copyBtn.textContent = 'Copied';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
        }).catch(() => {});
      });
      head.append(langSpan, copyBtn);

      const pre = document.createElement('pre');
      pre.className = 'msg-code';
      pre.textContent = codeText;
      wrap.append(head, pre);
      container.appendChild(wrap);
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      const hr = document.createElement('hr');
      hr.className = 'msg-hr';
      container.appendChild(hr);
      i++;
      continue;
    }

    // Markdown table
    if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableCells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) {
        rows.push(parseTableCells(lines[i]));
        i++;
      }

      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const table = document.createElement('table');
      table.className = 'data-table';

      const thead = document.createElement('thead');
      const headTr = document.createElement('tr');
      headers.forEach((h) => {
        const th = document.createElement('th');
        appendInlineFormatted(th, h);
        headTr.appendChild(th);
      });
      thead.appendChild(headTr);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      rows.forEach((row) => {
        const tr = document.createElement('tr');
        headers.forEach((_, idx) => {
          const td = document.createElement('td');
          appendInlineFormatted(td, row[idx] ?? '');
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      wrap.appendChild(table);
      container.appendChild(wrap);
      continue;
    }

    // Headings (H1, H2, H3)
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const h = document.createElement('div');
      h.className = `msg-h${level}`;
      appendInlineFormatted(h, headingMatch[2]);
      container.appendChild(h);
      i++;
      continue;
    }

    // Ordered list (1. 2. ...)
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol');
      ol.className = 'msg-ol';
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInlineFormatted(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
        ol.appendChild(li);
        i++;
      }
      container.appendChild(ol);
      continue;
    }

    // Bullet list (- or *, including indented sub-items)
    if (/^\s*[-*]\s+/.test(line)) {
      const ul = document.createElement('ul');
      ul.className = 'msg-ul';
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const isSub = /^\s{2,}[-*]\s+/.test(lines[i]);
        const li = document.createElement('li');
        if (isSub) li.className = 'msg-li-sub';
        appendInlineFormatted(li, lines[i].replace(/^\s*[-*]\s+/, ''));
        ul.appendChild(li);
        i++;
      }
      container.appendChild(ul);
      continue;
    }

    // Empty line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Paragraph
    const p = document.createElement('div');
    p.className = 'msg-p';
    appendInlineFormatted(p, line);
    container.appendChild(p);
    i++;
  }
}

// ---------------------------------------------------------------------------
// Chat & Tab Knowledge
// ---------------------------------------------------------------------------

function appendChatMessage(role, text) {
  if (chatEmptyState) chatEmptyState.classList.add('hidden');
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  if (role === 'assistant') {
    renderFormattedContent(div, text);
  } else {
    div.textContent = text;
  }
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return div;
}

function createProcessingBubble() {
  const bubble = document.createElement('div');
  bubble.className = 'msg assistant processing-message';
  bubble.setAttribute('role', 'status');
  bubble.setAttribute('aria-live', 'polite');

  const visual = document.createElement('div');
  visual.className = 'processing-visual';
  visual.setAttribute('aria-hidden', 'true');
  const orbit = document.createElement('div');
  orbit.className = 'processing-orbit';
  for (let index = 0; index < 3; index++) {
    const particle = document.createElement('span');
    particle.className = `processing-particle particle-${index + 1}`;
    orbit.appendChild(particle);
  }
  const core = document.createElement('span');
  core.className = 'processing-core';
  visual.append(orbit, core);

  const copy = document.createElement('div');
  copy.className = 'processing-copy';
  const title = document.createElement('strong');
  title.className = 'processing-title';
  title.textContent = 'Sedang memproses';
  const detail = document.createElement('span');
  detail.className = 'processing-detail';
  detail.textContent = 'Menyiapkan jawaban terbaik untuk Anda';
  copy.append(title, detail);

  const dots = document.createElement('span');
  dots.className = 'processing-dots';
  dots.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < 3; index++) {
    dots.appendChild(document.createElement('span'));
  }
  bubble.append(visual, copy, dots);
  chatMessages.appendChild(bubble);
  chatMessages.scrollTop = chatMessages.scrollHeight;

  let active = true;
  return {
    element: bubble,
    setStage(stage, description) {
      title.textContent = stage;
      detail.textContent = description;
    },
    complete(text) {
      if (!active) return;
      active = false;
      bubble.classList.remove('processing-message');
      bubble.removeAttribute('role');
      bubble.removeAttribute('aria-live');
      renderFormattedContent(bubble, text);
    },
    remove() {
      if (!active) return;
      active = false;
      bubble.remove();
    }
  };
}

function addChatHistoryMessage(role, content) {
  chatHistory.push({ role, content });
  if (chatHistory.length > 16) chatHistory.splice(0, chatHistory.length - 16);
}

function getRecentChatContext(history = chatHistory, maxMessages = 8, maxChars = 1200) {
  return history
    .slice(-maxMessages)
    .filter((message) => ['user', 'assistant'].includes(message.role))
    .map((message) => ({
      role: message.role,
      content: String(message.content || '').slice(0, maxChars)
    }));
}

function updateSelectedTabsLabel() {
  selectTabsBtn.textContent =
    selectedTabIds.length > 0 ? `Tab (${selectedTabIds.length})` : 'Tab (Aktif)';
}

selectTabsBtn.addEventListener('click', async () => {
  if (!tabPickerDrawer.classList.contains('hidden')) {
    tabPickerDrawer.classList.add('hidden');
    return;
  }
  knowledgePreviewDrawer.classList.add('hidden');
  tabPickerList.innerHTML = '<div class="hint">Memuat tab yang terbuka...</div>';
  tabPickerDrawer.classList.remove('hidden');

  try {
    const { tabs } = await sendBg({ type: 'GET_OPEN_TABS' });
    tabPickerList.innerHTML = '';
    tabs.forEach((t) => {
      const label = document.createElement('label');
      label.className = 'tab-picker-item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.disabled = t.restricted;
      cb.checked = selectedTabIds.includes(t.id);
      cb.addEventListener('change', () => {
        if (cb.checked) {
          if (!selectedTabIds.includes(t.id)) selectedTabIds.push(t.id);
        } else {
          selectedTabIds = selectedTabIds.filter((id) => id !== t.id);
        }
        updateSelectedTabsLabel();
      });

      const span = document.createElement('span');
      span.textContent = `${t.active ? '★ ' : ''}${t.title}${t.restricted ? ' (dibatasi)' : ''}`;
      span.title = t.url;

      label.appendChild(cb);
      label.appendChild(span);
      tabPickerList.appendChild(label);
    });
  } catch (err) {
    tabPickerList.textContent = `Gagal memuat tab: ${err.message}`;
  }
});

closeTabPickerBtn.addEventListener('click', () => {
  tabPickerDrawer.classList.add('hidden');
});

refreshContextBtn.addEventListener('click', async () => {
  if (!knowledgePreviewDrawer.classList.contains('hidden')) {
    knowledgePreviewDrawer.classList.add('hidden');
    return;
  }
  tabPickerDrawer.classList.add('hidden');
  knowledgePreviewMeta.textContent = 'Sedang membaca konteks tab...';
  knowledgePreviewText.textContent = '';
  knowledgePreviewDrawer.classList.remove('hidden');

  try {
    const [{ knowledge }, pdfs, ocr] = await Promise.all([
      sendBg({
        type: 'EXTRACT_TAB_KNOWLEDGE',
        tabIds: selectedTabIds,
        maxChars: 8000
      }),
      extractLocalPdfContext(selectedTabIds),
      extractLocalOcrContext(selectedTabIds)
    ]);
    const errors = [...pdfs.errors, ...ocr.errors];
    knowledgePreviewMeta.textContent = `Selesai · ${knowledge.length + pdfs.context.length + ocr.context.length} karakter`;
    knowledgePreviewText.textContent = [
      knowledge,
      pdfs.context && `Teks dari PDF:\n${pdfs.context}`,
      ocr.context && `Teks dari gambar:\n${ocr.context}`,
      errors.length && `Catatan pembacaan:\n${errors.join('\n')}`
    ].filter(Boolean).join('\n\n');
  } catch (err) {
    knowledgePreviewMeta.textContent = 'Gagal membaca konteks';
    knowledgePreviewText.textContent = err.message;
  }
});

closeKnowledgePreviewBtn.addEventListener('click', () => {
  knowledgePreviewDrawer.classList.add('hidden');
});

clearChatBtn.addEventListener('click', () => {
  chatHistory = [];
  setChatContextNotice('');
  chatMessages.innerHTML = '';
  if (chatEmptyState) {
    chatEmptyState.classList.remove('hidden');
    chatMessages.appendChild(chatEmptyState);
  }
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    chatInput.value = chip.dataset.prompt || '';
    chatForm.requestSubmit();
  });
});

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    chatForm.requestSubmit();
  }
});

chatForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (chatSendBtn.disabled) return;
  const prompt = chatInput.value.trim();
  if (!prompt) return;

  chatInput.value = '';
  chatSendBtn.disabled = true;
  chatAutomateBtn.disabled = true;
  setChatContextNotice('');
  appendChatMessage('user', prompt);
  addChatHistoryMessage('user', prompt);

  const processingBubble = createProcessingBubble();

  try {
    const chatContext = getRecentChatContext();
    let routingWarning = '';
    let routingError = '';
    try {
      processingBubble.setStage('Memahami permintaan', 'Menentukan cara terbaik untuk membantu...');
      setChatContextNotice('Sedang menentukan jalur yang paling tepat...', 'info');
      const { route } = await sendBg({
        type: 'CLASSIFY_CHAT_INTENT',
        history: chatContext
      });
      if (route === 'automation') {
        // Build a quick plan first, then show inline confirmation
        processingBubble.setStage('Menyusun rencana', 'Menganalisis halaman dan menyiapkan langkah...');
        const [ocr, pdfs] = await Promise.all([
          extractLocalOcrContext(selectedTabIds).catch(() => ({ context: '', errors: [] })),
          extractLocalPdfContext(selectedTabIds).catch(() => ({ context: '', errors: [] }))
        ]);
        let plan = null;
        try {
          const planResult = await sendBg({
            type: 'BUILD_AUTOMATION_PLAN',
            goal: prompt,
            ocrContext: ocr.context.slice(0, 1500),
            pdfContext: pdfs.context.slice(0, 1500),
            chatContext
          });
          plan = planResult.plan;
        } catch { /* plan is optional */ }

        processingBubble.remove();
        showAutomationConfirmation(prompt, plan, chatContext, ocr, pdfs);
        return;
      }
    } catch (err) {
      routingWarning =
        'Deteksi otomatis tidak tersedia. Permintaan dijawab lewat chat; gunakan tombol otomatisasi untuk menjalankan tindakan browser.';
      routingError = err?.message || String(err);
    }

    const includeContext = includeTabContext.checked;
    processingBubble.setStage('Membaca konteks', 'Menyiapkan informasi dari tab yang dipilih...');
    const [ocr, pdfs] = includeContext
      ? await Promise.all([
          extractLocalOcrContext(selectedTabIds, (status) => {
            processingBubble.setStage('Membaca gambar', status);
            setChatContextNotice('Sedang membaca teks pada gambar...', 'info');
          }),
          extractLocalPdfContext(selectedTabIds, () => {
            processingBubble.setStage('Membaca dokumen', 'Mengambil informasi dari PDF yang dipilih...');
            setChatContextNotice('Sedang membaca dokumen PDF...', 'info');
          })
        ])
      : [
          { context: '', errors: [], attempted: 0, recognized: 0 },
          { context: '', errors: [], count: 0 }
        ];
    const extractionErrors = [...ocr.errors, ...pdfs.errors];
    setChatContextNotice(
      extractionErrors.length
        ? 'Sebagian isi tab atau PDF tidak dapat dibaca. Jawaban mungkin belum mencakup semua informasi.'
        : routingWarning,
      extractionErrors.length ? 'warning' : 'info',
      routingError
    );
    processingBubble.setStage('Merangkai jawaban', 'Memilih informasi yang paling relevan...');
    const { reply } = await sendBg({
      type: 'CHAT_WITH_TABS',
      history: getRecentChatContext(),
      includeTabContext: includeContext,
      tabIds: selectedTabIds,
      maxChars: 8000,
      ocrContext: ocr.context.slice(0, 5000),
      pdfContext: pdfs.context.slice(0, 8000)
    });
    const text = stripReasoningTags(reply.content) || 'Tidak ada balasan.';
    processingBubble.complete(text);
    addChatHistoryMessage('assistant', text);
  } catch (err) {
    processingBubble.remove();
    setChatContextNotice(
      'Maaf, jawaban belum bisa dibuat. Periksa koneksi dan pengaturan API, lalu coba lagi.',
      'error',
      err?.message || String(err)
    );
    if (chatHistory[chatHistory.length - 1]?.role === 'user') chatHistory.pop();
  } finally {
    chatSendBtn.disabled = isAutomating;
    chatAutomateBtn.disabled = isAutomating;
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }
});

// ---------------------------------------------------------------------------
// Inline Automation Confirmation (from Chat routing)
// ---------------------------------------------------------------------------

function showAutomationConfirmation(prompt, plan, chatContext, ocr, pdfs) {
  const card = document.createElement('div');
  card.className = 'msg assistant automation-confirm-card';

  // Header
  const header = document.createElement('div');
  header.className = 'automation-confirm-header';
  const icon = document.createElement('span');
  icon.className = 'automation-confirm-icon';
  icon.textContent = '⚡';
  const headerText = document.createElement('div');
  const headerTitle = document.createElement('strong');
  headerTitle.textContent = 'Ini terdeteksi sebagai tugas otomatisasi';
  const headerSub = document.createElement('span');
  headerSub.className = 'automation-confirm-sub';
  headerSub.textContent = 'Apakah ingin menjalankan otomatisasi atau cukup dijawab via chat?';
  headerText.append(headerTitle, document.createElement('br'), headerSub);
  header.append(icon, headerText);
  card.appendChild(header);

  // Plan preview (if available)
  if (plan) {
    const planBlock = document.createElement('div');
    planBlock.className = 'automation-confirm-plan';

    if (plan.goal_summary) {
      const goalLine = document.createElement('div');
      goalLine.className = 'plan-goal';
      goalLine.textContent = plan.goal_summary;
      planBlock.appendChild(goalLine);
    }

    // Sources list
    if (Array.isArray(plan.sources) && plan.sources.length) {
      const srcLabel = document.createElement('div');
      srcLabel.className = 'plan-sources-label';
      srcLabel.textContent = `${plan.sources.length} sumber yang akan dikunjungi:`;
      planBlock.appendChild(srcLabel);

      const srcList = document.createElement('ol');
      srcList.className = 'plan-sources';
      plan.sources.forEach((s) => {
        const li = document.createElement('li');
        try {
          const host = new URL(s.url).hostname.replace(/^www\./, '');
          li.textContent = `${host} — ${s.reason}`;
        } catch {
          li.textContent = s.url;
        }
        srcList.appendChild(li);
      });
      planBlock.appendChild(srcList);
    }

    if (Array.isArray(plan.phases) && plan.phases.length) {
      const phaseList = document.createElement('ol');
      phaseList.className = 'plan-phases';
      plan.phases.forEach((p) => {
        const li = document.createElement('li');
        const phaseName = document.createElement('strong');
        phaseName.textContent = p.phase;
        const phaseIntent = document.createTextNode(` — ${p.intent}`);
        li.append(phaseName, phaseIntent);
        if (Array.isArray(p.key_actions) && p.key_actions.length) {
          const actions = document.createElement('ul');
          actions.className = 'plan-actions';
          p.key_actions.forEach((a) => {
            const ai = document.createElement('li');
            ai.textContent = a;
            actions.appendChild(ai);
          });
          li.appendChild(actions);
        }
        phaseList.appendChild(li);
      });
      planBlock.appendChild(phaseList);
    }

    if (plan.stop_condition) {
      const stopLine = document.createElement('div');
      stopLine.className = 'plan-stop';
      stopLine.textContent = `✓ Selesai bila: ${plan.stop_condition}`;
      planBlock.appendChild(stopLine);
    }

    card.appendChild(planBlock);
  }

  // Action buttons
  const actions = document.createElement('div');
  actions.className = 'automation-confirm-actions';

  const runBtn = document.createElement('button');
  runBtn.className = 'btn-primary btn-sm';
  runBtn.textContent = '⚡ Jalankan Otomatisasi';
  runBtn.addEventListener('click', () => {
    card.remove();
    autoGoalInput.value = prompt;
    switchTab('automate');
    startAutomation(prompt, { chatContext, plan, ocr, pdfs });
  });

  const chatBtn = document.createElement('button');
  chatBtn.className = 'btn-secondary btn-sm';
  chatBtn.textContent = '💬 Jawab via Chat Saja';
  chatBtn.addEventListener('click', async () => {
    card.remove();
    const bubble = createProcessingBubble();
    chatSendBtn.disabled = true;
    chatAutomateBtn.disabled = true;
    try {
      const includeContext = includeTabContext.checked;
      const [ocrFresh, pdfsFresh] = includeContext
        ? [ocr, pdfs]
        : [{ context: '', errors: [] }, { context: '', errors: [] }];
      bubble.setStage('Merangkai jawaban', 'Memilih informasi yang paling relevan...');
      const { reply } = await sendBg({
        type: 'CHAT_WITH_TABS',
        history: getRecentChatContext(),
        includeTabContext: includeContext,
        tabIds: selectedTabIds,
        maxChars: 8000,
        ocrContext: ocrFresh.context.slice(0, 5000),
        pdfContext: pdfsFresh.context.slice(0, 8000)
      });
      const text = stripReasoningTags(reply.content) || 'Tidak ada balasan.';
      bubble.complete(text);
      addChatHistoryMessage('assistant', text);
    } catch (err) {
      bubble.remove();
      setChatContextNotice('Gagal mendapatkan jawaban. Coba lagi.', 'error', err?.message || String(err));
      if (chatHistory[chatHistory.length - 1]?.role === 'user') chatHistory.pop();
    } finally {
      chatSendBtn.disabled = isAutomating;
      chatAutomateBtn.disabled = isAutomating;
      chatMessages.scrollTop = chatMessages.scrollHeight;
    }
  });

  actions.append(runBtn, chatBtn);
  card.appendChild(actions);

  chatMessages.appendChild(card);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

chatAutomateBtn.addEventListener('click', async () => {
  const prompt = chatInput.value.trim();
  if (!prompt || isAutomating) return;

  chatInput.value = '';
  chatSendBtn.disabled = true;
  chatAutomateBtn.disabled = true;
  appendChatMessage('user', prompt);
  addChatHistoryMessage('user', prompt);

  const chatContext = getRecentChatContext();

  // Build a quick plan preview first
  const bubble = createProcessingBubble();
  bubble.setStage('Menyusun rencana', 'Menganalisis tujuan dan halaman...');
  let plan = null;
  let preOcr = null;
  let prePdfs = null;
  try {
    [preOcr, prePdfs] = await Promise.all([
      extractLocalOcrContext(selectedTabIds).catch(() => ({ context: '', errors: [] })),
      extractLocalPdfContext(selectedTabIds).catch(() => ({ context: '', errors: [] }))
    ]);
    const planResult = await sendBg({
      type: 'BUILD_AUTOMATION_PLAN',
      goal: prompt,
      ocrContext: preOcr.context.slice(0, 1500),
      pdfContext: prePdfs.context.slice(0, 1500),
      chatContext
    });
    plan = planResult.plan;
  } catch { /* plan optional */ }

  bubble.remove();
  chatSendBtn.disabled = isAutomating;
  chatAutomateBtn.disabled = isAutomating;

  autoGoalInput.value = prompt;
  switchTab('automate');
  startAutomation(prompt, { chatContext, plan, ocr: preOcr, pdfs: prePdfs });
});

// ---------------------------------------------------------------------------
// Browser Automation
// ---------------------------------------------------------------------------

function setAutoStatusBadge(text, cls) {
  autoStatusBadge.textContent = text;
  autoStatusBadge.className = `badge ${cls}`;
}

function appendAutoLog(title, body, badgeText = 'STEP', badgeCls = 'badge-info', variant = '') {
  const empty = autoLog.querySelector('.empty-inline');
  if (empty) empty.remove();

  const item = document.createElement('div');
  item.className = `log-item ${variant}`.trim();

  const head = document.createElement('div');
  head.className = 'log-item-head';

  const t = document.createElement('div');
  t.className = 'log-item-title';
  t.textContent = title;

  const badge = document.createElement('span');
  badge.className = `badge ${badgeCls}`;
  badge.textContent = badgeText;

  head.append(t, badge);

  const b = document.createElement('div');
  if (variant === 'completed') {
    b.className = 'rich-content';
    renderFormattedContent(b, body);
  } else {
    b.className = 'log-item-body';
    b.textContent = body;
  }

  item.append(head, b);
  autoLog.appendChild(item);
  while (autoLog.children.length > 250) autoLog.firstElementChild.remove();
  autoLog.scrollTop = autoLog.scrollHeight;
  return item;
}

function formatAutomationArguments(args) {
  const compact = {};
  Object.entries(args || {}).forEach(([key, value]) => {
    compact[key] =
      typeof value === 'string' && value.length > 240
        ? `${value.slice(0, 240)}… (${value.length} characters)`
        : value;
  });
  const text = JSON.stringify(compact, null, 2);
  return text.length > 700 ? `${text.slice(0, 700)}…` : text;
}

function setAutomationRunning(running) {
  isAutomating = running;
  runAutoBtn.disabled = running;
  runAutoBtn.textContent = running ? 'Sedang berjalan...' : 'Mulai Otomatisasi';
  chatSendBtn.disabled = running;
  chatAutomateBtn.disabled = running;
  stopAutoBtn.classList.toggle('hidden', !running);
  clearAutomationMemoryBtn.disabled = running;
  if (running) {
    setAutoStatusBadge('Berjalan', 'badge-running');
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== 'AUTOMATION_EVENT') return;

  if (msg.status === 'planning') {
    appendAutoLog('Menyusun rencana', 'Menganalisis tujuan dan struktur halaman...', 'PLAN', 'badge-running');
    setAutoStatusBadge('Merencanakan', 'badge-running');
  } else if (msg.status === 'plan_ready') {
    const plan = msg.plan;
    if (!plan) return;
    const sourceText = Array.isArray(plan.sources) && plan.sources.length
      ? `Sumber (${plan.sources.length}):\n${plan.sources.map((s, i) => `${i + 1}. ${s.url}`).join('\n')}\n\n`
      : '';
    const phaseText = Array.isArray(plan.phases)
      ? plan.phases.map((p, i) => `${i + 1}. ${p.phase}: ${p.intent}`).join('\n')
      : '';
    const stopText = plan.stop_condition ? `\nSelesai bila: ${plan.stop_condition}` : '';
    appendAutoLog(
      'Rencana siap',
      [plan.goal_summary, sourceText + phaseText, stopText].filter(Boolean).join('\n\n'),
      'RENCANA',
      'badge-ok'
    );
  } else if (msg.status === 'plan_failed') {
    appendAutoLog('Rencana gagal dibuat', msg.message || 'Eksekusi tetap dilanjutkan tanpa rencana awal.', 'PERINGATAN', 'badge-err');
  } else if (msg.status === 'started') {
    const plan = msg.plan;
    const phaseCount = Array.isArray(plan?.phases) ? plan.phases.length : null;
    const detail = phaseCount
      ? `Tujuan: ${msg.goal}\n${phaseCount} fase direncanakan`
      : `Tujuan: ${msg.goal}`;
    appendAutoLog('Otomatisasi dimulai', detail, 'MULAI', 'badge-running');
  } else if (msg.status === 'thinking') {
    setAutoStatusBadge(`Langkah ${msg.step}`, 'badge-running');
  } else if (msg.status === 'acting') {
    appendAutoLog(
      `Langkah ${msg.step} · ${msg.tool}`,
      formatAutomationArguments(msg.arguments),
      'AKSI',
      'badge-running'
    );
  } else if (msg.status === 'observed') {
    const preview = JSON.stringify(msg.result || {});
    appendAutoLog(
      `Langkah ${msg.step} · ${msg.tool}`,
      preview.length > 400 ? `${preview.slice(0, 400)}…` : preview,
      'HASIL',
      'badge-info'
    );
  } else if (msg.status === 'completed') {
    const summary = msg.summary || 'Tugas selesai.';
    appendAutoLog('Selesai', summary, 'BERHASIL', 'badge-ok', 'completed');
    appendChatMessage('assistant', `**Hasil otomatisasi**\n\n${summary}`);
    addChatHistoryMessage('assistant', summary);
    setAutoStatusBadge('Selesai', 'badge-ok');
    setAutomationRunning(false);
  } else if (msg.status === 'limit_reached') {
    const summary = msg.summary || 'Otomatisasi berhenti pada batas langkah yang ditentukan.';
    appendAutoLog('Batas langkah tercapai', summary, 'BELUM SELESAI', 'badge-info');
    appendChatMessage('assistant', `**Otomatisasi belum selesai**\n\n${summary}`);
    addChatHistoryMessage('assistant', summary);
    setAutoStatusBadge('Batas tercapai', 'badge-info');
    setAutomationRunning(false);
  } else if (msg.status === 'loop_evaluating') {
    const summary = msg.summary || 'Pengulangan terdeteksi; progres sedang dievaluasi.';
    appendAutoLog('Evaluasi progres', summary, 'EVALUASI', 'badge-info');
    setAutoStatusBadge(`Evaluasi · langkah ${msg.step}`, 'badge-info');
  } else if (msg.status === 'stopped') {
    const message = msg.message || 'Dihentikan oleh pengguna.';
    appendAutoLog('Dihentikan', message, 'DIHENTIKAN', 'badge-err', 'stopped');
    appendChatMessage('assistant', `Otomatisasi dihentikan: ${message}`);
    addChatHistoryMessage('assistant', `Otomatisasi dihentikan: ${message}`);
    setAutoStatusBadge('Dihentikan', 'badge-err');
    setAutomationRunning(false);
  } else if (msg.status === 'document_created') {
    const item = appendAutoLog(
      'Dokumen siap',
      `${msg.filename} · ${msg.content.length} karakter`,
      'BERKAS',
      'badge-ok'
    );
    const downloadBtn = document.createElement('button');
    downloadBtn.className = 'btn-secondary btn-xs';
    downloadBtn.textContent = 'Unduh';
    downloadBtn.addEventListener('click', () => {
      const blob = new Blob([msg.content], { type: `${msg.mimeType};charset=utf-8` });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = msg.filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    item.appendChild(downloadBtn);
  } else if (msg.status === 'memory_error') {
    appendAutoLog('Peringatan memori', msg.message, 'PERINGATAN', 'badge-err');
  }
});

async function startAutomation(goalText, { chatContext = getRecentChatContext(), plan = null, ocr: preOcr = null, pdfs: prePdfs = null } = {}) {
  const goal = (goalText || '').trim();
  if (!goal || isAutomating) return;

  setAutomationRunning(true);
  localAutomationCancelled = false;
  autoLog.innerHTML = '';

  try {
    let ocr, pdfs;

    if (preOcr && prePdfs) {
      // Already extracted during plan preview — reuse
      ocr = preOcr;
      pdfs = prePdfs;
      if (ocr.recognized) {
        appendAutoLog('OCR lokal', 'Teks pada gambar berhasil dibaca (dari pratinjau).', 'SELESAI', 'badge-ok');
      }
    } else {
      appendAutoLog('OCR lokal', 'Memeriksa gambar yang terlihat pada halaman...', 'OCR', 'badge-running');
      [ocr, pdfs] = await Promise.all([
        extractLocalOcrContext(selectedTabIds),
        extractLocalPdfContext(selectedTabIds, (status) => {
          appendAutoLog('Pembacaan PDF', 'Membaca isi dokumen PDF...', 'PDF', 'badge-running');
        }).catch((err) => ({
          context: '',
          errors: [`Gagal mengambil dokumen PDF: ${err?.message || String(err)}`],
          count: 0
        }))
      ]);
    }

    if (localAutomationCancelled) return;
    const extractionErrors = [...ocr.errors, ...pdfs.errors];
    if (extractionErrors.length) {
      appendAutoLog(
        'Sebagian konteks tidak terbaca',
        `Otomatisasi tetap berjalan dengan informasi yang tersedia.\n${extractionErrors.join('\n')}`,
        'CATATAN',
        'badge-err'
      );
    } else if (ocr.recognized) {
      appendAutoLog('OCR lokal', 'Teks pada gambar berhasil dibaca.', 'SELESAI', 'badge-ok');
    }
    await sendBg({
      type: 'RUN_AUTOMATION',
      goal,
      tabIds: selectedTabIds,
      ocrContext: ocr.context.slice(0, 5000),
      pdfContext: pdfs.context.slice(0, 8000),
      chatContext,
      plan
    });
  } catch (err) {
    appendAutoLog('Terjadi kesalahan', err.message, 'ERROR', 'badge-err', 'error');
    const summary = `Otomatisasi gagal: ${err.message}`;
    appendChatMessage('assistant', summary);
    addChatHistoryMessage('assistant', summary.slice(0, 1200));
    setAutoStatusBadge('Gagal', 'badge-err');
  } finally {
    setAutomationRunning(false);
    updateAutomationMemoryStatus().catch((err) => {
      automationMemoryStatus.textContent = `Memori otomatisasi gagal dimuat: ${err.message}`;
    });
  }
}

runAutoBtn.addEventListener('click', () => startAutomation(autoGoalInput.value));

stopAutoBtn.addEventListener('click', async () => {
  localAutomationCancelled = true;
  try {
    await sendBg({ type: 'STOP_AUTOMATION' });
  } catch (err) {
    appendAutoLog('Peringatan', `Layanan otomatisasi tidak menerima permintaan berhenti: ${err.message}`, 'PERINGATAN', 'badge-err');
  }
  setAutomationRunning(false);
  setAutoStatusBadge('Dihentikan', 'badge-err');
});

clearAutoLogBtn.addEventListener('click', () => {
  autoLog.innerHTML = '<div class="empty-inline">Log dibersihkan. Siap menjalankan tugas.</div>';
  setAutoStatusBadge('Siap', 'badge-idle');
});

async function updateAutomationMemoryStatus() {
  const { count } = await sendBg({ type: 'GET_AUTOMATION_MEMORY' });
  automationMemoryStatus.textContent = count
    ? `${count} memori tersedia untuk tujuan dan situs yang sesuai. Hanya tujuan dan ringkasan singkat yang disimpan; isi lengkap halaman dan kunci API tidak disertakan.`
    : 'Belum ada memori. Tujuan dan ringkasan singkat akan disimpan di perangkat ini untuk membantu tugas serupa di situs yang sama; isi lengkap halaman dan kunci API tidak disimpan.';
}

clearAutomationMemoryBtn.addEventListener('click', async () => {
  clearAutomationMemoryBtn.disabled = true;
  try {
    await sendBg({ type: 'CLEAR_AUTOMATION_MEMORY' });
    await updateAutomationMemoryStatus();
  } catch (err) {
    automationMemoryStatus.textContent = `Memori otomatisasi gagal dihapus: ${err.message}`;
  } finally {
    clearAutomationMemoryBtn.disabled = false;
  }
});

saveGoalAsTaskBtn.addEventListener('click', async () => {
  const goal = autoGoalInput.value.trim();
  if (!goal) return;
  const title = goal.length > 36 ? `${goal.slice(0, 36)}…` : goal;
  savedTasks.unshift({
    id: `task_${Date.now()}`,
    title,
    prompt: goal
  });
  await persistTasks();
  renderTasks();
  switchTab('tasks');
});

// ---------------------------------------------------------------------------
// Saved Tasks (Task Automation)
// ---------------------------------------------------------------------------

async function loadTasks() {
  const data = await chrome.storage.local.get('savedTasks');
  savedTasks = Array.isArray(data.savedTasks) && data.savedTasks.length > 0
    ? data.savedTasks
    : [...DEFAULT_TASKS];
  renderTasks();
}

async function persistTasks() {
  await chrome.storage.local.set({ savedTasks });
}

function renderTasks() {
  tasksList.innerHTML = '';
  if (savedTasks.length === 0) {
    tasksList.innerHTML = '<div class="empty-inline">Belum ada tugas tersimpan. Pilih “+ Tugas Baru” untuk membuat tugas.</div>';
    return;
  }

  savedTasks.forEach((task) => {
    const card = document.createElement('div');
    card.className = 'card';

    const header = document.createElement('div');
    header.className = 'card-header';
    const title = document.createElement('span');
    title.className = 'card-title';
    title.textContent = task.title;
    const badge = document.createElement('span');
    badge.className = 'badge badge-info';
    badge.textContent = 'TUGAS';
    header.append(title, badge);

    const body = document.createElement('div');
    body.className = 'card-body';

    const prompt = document.createElement('div');
    prompt.className = 'task-card-prompt';
    prompt.textContent = task.prompt;

    const actions = document.createElement('div');
    actions.className = 'task-card-actions';

    const runBtn = document.createElement('button');
    runBtn.className = 'btn-primary btn-xs';
    runBtn.textContent = 'Jalankan';
    runBtn.addEventListener('click', () => {
      autoGoalInput.value = task.prompt;
      switchTab('automate');
      startAutomation(task.prompt);
    });

    const editBtn = document.createElement('button');
    editBtn.className = 'btn-ghost btn-xs';
    editBtn.textContent = 'Ubah';
    editBtn.addEventListener('click', () => {
      editingTaskId.value = task.id;
      taskTitleInput.value = task.title;
      taskPromptInput.value = task.prompt;
      taskForm.classList.remove('hidden');
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'btn-ghost btn-xs';
    delBtn.textContent = 'Hapus';
    delBtn.addEventListener('click', async () => {
      savedTasks = savedTasks.filter((t) => t.id !== task.id);
      await persistTasks();
      renderTasks();
    });

    actions.append(runBtn, editBtn, delBtn);
    body.append(prompt, actions);
    card.append(header, body);
    tasksList.appendChild(card);
  });
}

newTaskBtn.addEventListener('click', () => {
  editingTaskId.value = '';
  taskTitleInput.value = '';
  taskPromptInput.value = '';
  taskForm.classList.remove('hidden');
});

cancelTaskBtn.addEventListener('click', () => {
  taskForm.classList.add('hidden');
});

taskForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = taskTitleInput.value.trim();
  const prompt = taskPromptInput.value.trim();
  if (!title || !prompt) return;

  const editId = editingTaskId.value;
  if (editId) {
    savedTasks = savedTasks.map((t) => (t.id === editId ? { ...t, title, prompt } : t));
  } else {
    savedTasks.unshift({ id: `task_${Date.now()}`, title, prompt });
  }
  await persistTasks();
  renderTasks();
  taskForm.classList.add('hidden');
});

// ---------------------------------------------------------------------------
// Custom OpenAI API & Model Settings
// ---------------------------------------------------------------------------

function showSettingsStatus(message, isOk = true) {
  settingsStatus.textContent = message;
  settingsStatus.className = `status-banner ${isOk ? 'ok' : 'err'}`;
  settingsStatus.classList.remove('hidden');
}

function renderConnectionDiagnostics(ok, rows) {
  connectionDiagCard.classList.remove('hidden');
  diagStatusBadge.textContent = ok ? 'TERHUBUNG' : 'GAGAL';
  diagStatusBadge.className = `badge ${ok ? 'badge-ok' : 'badge-err'}`;
  diagTableBody.innerHTML = '';

  rows.forEach(([key, value]) => {
    const tr = document.createElement('tr');
    const tdKey = document.createElement('td');
    tdKey.className = 'key-col';
    tdKey.textContent = key;
    const tdVal = document.createElement('td');
    tdVal.textContent = value;
    tr.append(tdKey, tdVal);
    diagTableBody.appendChild(tr);
  });
}

function readSettingsForm() {
  return {
    baseUrl: baseUrlInput.value.trim(),
    apiKey: apiKeyInput.value.trim(),
    model: modelInput.value.trim(),
    temperature: parseFloat(temperatureInput.value) || 0.3,
    maxTokens: parseInt(maxTokensInput.value, 10) || 2048,
    maxSteps: Math.min(Math.max(parseInt(maxStepsInput.value, 10) || 60, 1), 300),
    toolMode: toolModeSelect.value,
    systemPrompt: systemPromptInput.value.trim()
  };
}

async function loadSettings() {
  const { settings } = await sendBg({ type: 'GET_SETTINGS' });
  baseUrlInput.value = settings.baseUrl || '';
  apiKeyInput.value = settings.apiKey || '';
  modelInput.value = settings.model || '';
  temperatureInput.value = settings.temperature ?? 0.3;
  maxTokensInput.value = settings.maxTokens ?? 2048;
  maxStepsInput.value = Math.min(Math.max(Number(settings.maxSteps) || 60, 1), 300);
  toolModeSelect.value = settings.toolMode || 'native';
  systemPromptInput.value = settings.systemPrompt || '';
  activeModelBadge.textContent = settings.model || 'custom-model';
}

document.querySelectorAll('.pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    baseUrlInput.value = pill.dataset.url || '';
    modelInput.value = pill.dataset.model || '';
    showSettingsStatus(`Preset ${pill.textContent} diterapkan. Simpan pengaturan untuk menggunakannya.`);
  });
});

toggleKeyBtn.addEventListener('click', () => {
  const isPwd = apiKeyInput.type === 'password';
  apiKeyInput.type = isPwd ? 'text' : 'password';
  toggleKeyBtn.textContent = isPwd ? 'Sembunyikan' : 'Tampilkan';
});

fetchModelsBtn.addEventListener('click', async () => {
  fetchModelsBtn.disabled = true;
  fetchModelsBtn.textContent = 'Memuat...';
  try {
    const { models } = await sendBg({
      type: 'FETCH_MODELS',
      baseUrl: baseUrlInput.value.trim(),
      apiKey: apiKeyInput.value.trim()
    });
    modelsDatalist.innerHTML = '';
    models.forEach((m) => {
      const opt = document.createElement('option');
      opt.value = m;
      modelsDatalist.appendChild(opt);
    });
    showSettingsStatus(`${models.length} model ditemukan. Pilih model dari kolom Nama Model.`);
  } catch (err) {
    showSettingsStatus(`Model gagal dimuat: ${err.message}`, false);
  } finally {
    fetchModelsBtn.disabled = false;
    fetchModelsBtn.textContent = 'Muat';
  }
});

settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const { settings } = await sendBg({
      type: 'SAVE_SETTINGS',
      settings: readSettingsForm()
    });
    activeModelBadge.textContent = settings.model || 'custom-model';
    showSettingsStatus('Pengaturan berhasil disimpan.');
  } catch (err) {
    showSettingsStatus(`Pengaturan gagal disimpan: ${err.message}`, false);
  }
});

testConnBtn.addEventListener('click', async () => {
  testConnBtn.disabled = true;
  const current = readSettingsForm();
  showSettingsStatus('Sedang menguji koneksi...');
  connectionDiagCard.classList.add('hidden');
  try {
    const { result } = await sendBg({
      type: 'TEST_CONNECTION',
      settings: current
    });
    showSettingsStatus('Koneksi berhasil diuji.', true);
    renderConnectionDiagnostics(true, [
      ['Alamat API', current.baseUrl],
      ['Model', current.model],
      ['Waktu respons', `${result.latencyMs} ms`],
      ['Balasan', result.reply]
    ]);
  } catch (err) {
    showSettingsStatus(`Koneksi gagal: ${err.message}`, false);
    renderConnectionDiagnostics(false, [
      ['Alamat API', current.baseUrl],
      ['Model', current.model],
      ['Kesalahan', err.message]
    ]);
  } finally {
    testConnBtn.disabled = false;
  }
});

// Initialize
loadSettings().catch(() => {});
loadTasks().catch(() => {});
updateAutomationMemoryStatus().catch((err) => {
  automationMemoryStatus.textContent = `Memori otomatisasi gagal dimuat: ${err.message}`;
});
