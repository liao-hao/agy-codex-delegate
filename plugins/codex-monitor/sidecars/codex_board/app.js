(() => {
  const ACTIVE_POLL_MS = 1200;
  const IDLE_POLL_MS = 3000;
  const HIDDEN_POLL_MS = 15000;

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const getConvId = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  const state = {
    scope: 'auto', // auto | conv | all
    tab: 'timeline',
    filter: 'all',
    selectedRunId: '',
    lastRenderedRunId: '',
    lastStepCount: -1,
    userPinnedRun: false,
    etag: '',
    data: null,
    stick: false,
    openDetails: new Set(),
    closedDetails: new Set(),
    toastTimer: null,
    pollTimer: null,
  };

  // --- Theme detection (mirrors host --background luminance) ---
  function syncThemeAttr() {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
    if (!bg) return;
    let r = 255, g = 255, b = 255;
    const hex = bg.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h.split('').map((c) => c + c).join('');
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
    } else {
      const rgb = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
      if (rgb) {
        r = Number(rgb[1]);
        g = Number(rgb[2]);
        b = Number(rgb[3]);
      } else {
        return;
      }
    }
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }

  window.addEventListener('message', (ev) => {
    if (ev.data?.type === 'theme-change') {
      requestAnimationFrame(syncThemeAttr);
    }
  });
  syncThemeAttr();

  // --- Helpers ---
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), 1800);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制 ${label}`);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(`已复制 ${label}`);
    }
  }

  function formatDuration(sec) {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '-';
    if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}m ${String(s).padStart(2, '0')}s`;
  }

  function formatElapsedSince(isoStr) {
    if (!isoStr) return '';
    const ms = Date.now() - Date.parse(isoStr);
    if (!Number.isFinite(ms) || ms < 0) return '0s';
    return formatDuration(ms / 1000);
  }

  function formatShortTime(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return isoStr;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.toDateString() === now.toDateString()) return hm;
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  }

  function formatUsageShort(u) {
    if (!u || typeof u.input_tokens !== 'number') return '';
    const k = (n) => (n >= 1000000 ? `${(n / 1000000).toFixed(2)}M` : (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n)));
    const pct = u.input_tokens > 0 && typeof u.cached_input_tokens === 'number'
      ? ` · ${((u.cached_input_tokens / u.input_tokens) * 100).toFixed(0)}% cache`
      : '';
    const out = typeof u.output_tokens === 'number' ? ` / out ${k(u.output_tokens)}` : '';
    return `in ${k(u.input_tokens)}${pct}${out}`;
  }

  function statusLabel(st) {
    switch (st) {
      case 'running': return '执行中';
      case 'ok': return '完成';
      case 'error': return '出错';
      case 'interrupted': return '已中断';
      case 'stale': return '已停止';
      default: return st || '未知';
    }
  }

  function statusTagClass(st) {
    if (st === 'running') return 'running';
    if (st === 'ok') return 'ok';
    if (st === 'error') return 'error';
    return 'warn';
  }

  // --- Safe lightweight Markdown renderer ---
  function renderInlineMd(raw) {
    let s = esc(raw);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return s;
  }

  function renderMarkdown(md) {
    if (!md || !md.trim()) return '<p style="color:var(--cx-fg-muted)">暂无最终报告（任务可能仍在执行中）。</p>';
    const lines = md.replace(/\r\n/g, '\n').split('\n');
    const html = [];
    let inCode = false;
    let codeBuf = [];
    let listType = null;
    let tableRows = [];

    const closeList = () => {
      if (listType) {
        html.push(listType === 'ol' ? '</ol>' : '</ul>');
        listType = null;
      }
    };

    const flushTable = () => {
      if (!tableRows.length) return;
      const parseRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const rows = tableRows.map(parseRow);
      if (rows.length >= 2 && rows[1].every((c) => /^:?-{2,}:?$/.test(c))) {
        html.push('<table><thead><tr>' + rows[0].map((c) => `<th>${renderInlineMd(c)}</th>`).join('') + '</tr></thead><tbody>');
        for (const r of rows.slice(2)) {
          html.push('<tr>' + r.map((c) => `<td>${renderInlineMd(c)}</td>`).join('') + '</tr>');
        }
        html.push('</tbody></table>');
      } else {
        for (const raw of tableRows) html.push(`<p>${renderInlineMd(raw)}</p>`);
      }
      tableRows = [];
    };

    for (const line of lines) {
      if (line.trim().startsWith('```')) {
        closeList();
        flushTable();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          html.push(`<pre><code>${esc(codeBuf.join('\n'))}</code></pre>`);
          inCode = false;
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }

      if (/^\s*\|.*\|\s*$/.test(line)) {
        closeList();
        tableRows.push(line);
        continue;
      } else if (tableRows.length) {
        flushTable();
      }

      const trimmed = line.trim();
      if (!trimmed) {
        closeList();
        continue;
      }

      const heading = trimmed.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        closeList();
        const lvl = heading[1].length;
        html.push(`<h${lvl}>${renderInlineMd(heading[2])}</h${lvl}>`);
        continue;
      }

      if (/^---+$/.test(trimmed)) {
        closeList();
        html.push('<hr style="border:0;border-top:1px solid var(--cx-border);margin:10px 0">');
        continue;
      }

      const bq = trimmed.match(/^>\s?(.*)$/);
      if (bq) {
        closeList();
        html.push(`<blockquote>${renderInlineMd(bq[1])}</blockquote>`);
        continue;
      }

      const ul = line.match(/^\s*[-*]\s+(.*)$/);
      if (ul) {
        if (listType !== 'ul') { closeList(); html.push('<ul>'); listType = 'ul'; }
        html.push(`<li>${renderInlineMd(ul[1])}</li>`);
        continue;
      }

      const ol = line.match(/^\s*\d+\.\s+(.*)$/);
      if (ol) {
        if (listType !== 'ol') { closeList(); html.push('<ol>'); listType = 'ol'; }
        html.push(`<li>${renderInlineMd(ol[1])}</li>`);
        continue;
      }

      closeList();
      html.push(`<p>${renderInlineMd(trimmed)}</p>`);
    }

    if (inCode) html.push(`<pre><code>${esc(codeBuf.join('\n'))}</code></pre>`);
    closeList();
    flushTable();
    return html.join('');
  }

  // --- Render functions ---
  const post = async (path, data) => {
    const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
    const res = await (window.sidecar?.fetch ? window.sidecar.fetch(path, options) : fetch(path, options));
    if (!res.ok || !(await res.json()).ok) throw new Error('request refused');
  };
  let armed = '', until = 0, timer;
  const stopping = new Set();
  function stopButton(run) {
    if (run?.status !== 'running') return '';
    const id = run.runId;
    return `<button type="button" class="stop-run" data-stop="${esc(id)}" ${stopping.has(id) ? 'disabled' : ''}>${stopping.has(id) ? '终止中' : armed === id && Date.now() < until ? '确认终止' : '终止'}</button>`;
  }
  function paintStops() {
    document.querySelectorAll('[data-stop]').forEach(btn => {
      btn.disabled = stopping.has(btn.dataset.stop);
      btn.textContent = btn.disabled ? '终止中' : armed === btn.dataset.stop ? '确认终止' : '终止';
    });
  }
  async function requestStop(id) {
    if (stopping.has(id)) return;
    clearTimeout(timer);
    if (armed !== id || Date.now() >= until) {
      armed = id;
      until = Date.now() + 3000;
      timer = setTimeout(() => { armed = ''; paintStops(); }, 3000);
      paintStops();
      return;
    }
    armed = '';
    stopping.add(id);
    paintStops();
    try {
      await post('/api/cancel', { runId: id });
      showToast('已发送终止信号');
    } catch {
      showToast('未能终止，请核对任务状态和权限');
    } finally {
      stopping.delete(id);
      await fetchState(true);
      paintStops();
    }
  }
  function healthTag(h) {
    return h?.health_hint ? `<span class="tag warn health" title="建议先整理交接摘要，再用 new 新开会话">${esc(h.health_hint)}</span>` : '';
  }
  function renderQuota({ quota: q = {}, today: t = {} }) {
    const count = n => Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n || 0);
    const account = [q.provider, q.model, q.effort, q.account, q.windows?.length || q.account ? q.plan : null].filter(Boolean);
    $('provider').textContent = account.join(' · ') || 'Codex';
    $('today').textContent = `今日 ${t.runs || 0} 次 · 输入 ${count(t.input)} · 缓存 ${t.cachePct || 0}% · 输出 ${count(t.output)}`;
    const windows = (q.windows || []).map(w => {
      const name = w.minutes % 1440 === 0 ? w.minutes / 1440 + 'd' : w.minutes % 60 === 0 ? w.minutes / 60 + 'h' : w.minutes + 'm';
      const reset = w.reset ? ' · ' + formatShortTime(new Date(w.reset * 1000).toISOString()) + ' 重置' : '';
      return `<div class="quota-window"><span>${esc(name)} 已用 ${esc(w.used)}%</span><progress value="${Number(w.used)}" max="100"></progress><span>${esc(reset)}</span></div>`;
    });
    $('limits').innerHTML = windows.length && q.source === 'rollout'
      ? `<div>最近会话快照 · ${esc(formatShortTime(q.asOf))}${q.provider !== 'openai' ? ' · 非代理池总额' : ''}</div>` + windows.join('') : windows.join('');
  }

  const modelSelect = $('delegate-model');
  const effortSelect = $('delegate-effort');
  const customForm = $('custom-model');
  const modelName = $('model-name');
  let saving = false;

  function renderDefaults() {
    const { delegateConfig: cfg, catalog } = state.data || {};
    if (!cfg || !catalog || saving || !customForm.classList.contains('hidden')) return;
    if ([modelSelect, effortSelect].includes(document.activeElement)) return;
    $('delegate-defaults').classList.remove('hidden');
    const follow = value => new Option(`跟随全局 (${value || '默认'})`, '');
    modelSelect.replaceChildren(follow(cfg.codexModel), ...catalog.models.map(m => new Option(m.slug, m.slug)),
      new Option('自定义…', '__custom__'));
    modelSelect.value = cfg.model || '';
    const selected = catalog.models.find(m => m.slug === (cfg.model || cfg.effectiveModel));
    const levels = selected?.efforts.length ? selected.efforts : catalog.efforts;
    effortSelect.replaceChildren(follow(cfg.codexEffort), ...levels.map(level => new Option(level, level)));
    if (cfg.effort && !levels.includes(cfg.effort)) {
      const label = cfg.effortSource === 'model-default' ? `${cfg.effort} → ${cfg.effectiveEffort || '默认'}` : cfg.effort;
      effortSelect.add(new Option(label, cfg.effort));
    }
    effortSelect.value = cfg.effort || '';
    modelSelect.title = `生效模型 ${cfg.effectiveModel || '默认'} · ${cfg.modelSource}`;
    effortSelect.title = `生效档位 ${cfg.effectiveEffort || '默认'} · ${cfg.effortSource}`;
  }

  function toggleCustom(open) {
    customForm.classList.toggle('hidden', !open);
    modelSelect.disabled = effortSelect.disabled = open || saving;
    if (open) {
      modelName.value = '';
      modelName.focus();
    } else {
      renderDefaults();
    }
  }

  async function saveDefaults(model) {
    saving = true;
    modelSelect.disabled = effortSelect.disabled = true;
    try {
      await post('/api/config', { model, effort: effortSelect.value });
      customForm.classList.add('hidden');
      showToast('委派默认已更新');
      await fetchState(true);
    } catch {
      showToast('保存失败，请检查模型名和档位');
    } finally {
      saving = false;
      modelSelect.disabled = effortSelect.disabled = !customForm.classList.contains('hidden');
      renderDefaults();
    }
  }

  modelSelect.onchange = () => modelSelect.value === '__custom__' ? toggleCustom(true) : saveDefaults(modelSelect.value);
  effortSelect.onchange = () => saveDefaults(modelSelect.value);
  modelSelect.onblur = effortSelect.onblur = () => requestAnimationFrame(renderDefaults);
  customForm.onsubmit = event => {
    event.preventDefault();
    if (!saving && modelName.value.trim()) saveDefaults(modelName.value.trim());
  };
  $('cancel-model').onclick = () => toggleCustom(false);

  function modelLabel(model, effort) {
    return [model, effort].filter(Boolean).join(' · ');
  }

  function modelTag(model, effort, source, effortSource) {
    if (!model) return '';
    const label = modelLabel(model, effort);
    const title = source ? `${label}（模型 ${source}，档位 ${effortSource}）` : label;
    return `<span class="tag model-tag" title="${esc(title)}">${esc(label)}</span>`;
  }

  function renderHeader(data) {
    const pill = $('live-pill');
    const liveText = $('live-text');
    const runningNow = data.activeCount > 0;
    pill.classList.toggle('running', runningNow);
    pill.classList.toggle('idle', !runningNow);
    if (runningNow) {
      liveText.textContent = data.activeCount > 1 ? `执行中 (${data.activeCount})` : '执行中';
    } else {
      liveText.textContent = '空闲';
    }

    $('scope-conv').classList.toggle('active', data.scope === 'conv');
    $('scope-all').classList.toggle('active', data.scope === 'all');
    $('scope-conv-count').textContent = data.convRunsCount ? ` ${data.convRunsCount}` : '';
    $('scope-all-count').textContent = data.totalRunsCount ? ` ${data.totalRunsCount}` : '';

    // Run selector strip
    const strip = $('run-strip');
    const runs = data.runs || [];
    if (runs.length <= 1) {
      strip.classList.add('hidden');
      strip.innerHTML = '';
    } else {
      strip.classList.remove('hidden');
      strip.innerHTML = runs.slice(0, 12).map((r) => {
        const active = r.runId === data.selectedRunId;
        const label = r.title || r.summary || r.cwdName || r.runId;
        const slotPrefix = r.slot && r.slot !== 'main' ? `[${r.slot}] ` : '';
        const model = r.model ? ' · ' + modelLabel(r.model, r.effort) : '';
        return `<button type="button" class="run-chip${active ? ' active' : ''}" data-run-id="${esc(r.runId)}" title="${esc(label)} (${esc(r.cwd)})${esc(model)}">
          <span class="status-dot ${esc(r.status)}"></span>
          <span class="run-chip-label">${esc(slotPrefix + label)}</span>
        </button>`;
      }).join('');
    }

    $('count-timeline').textContent = data.detail ? String(data.detail.stepCount || 0) : '';
    $('count-sessions').textContent = String((data.threads || []).length || '');
  }

  function renderSummaryBar(detail) {
    const bar = $('summary-bar');
    if (!detail) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    const title = detail.title || detail.summary || `${detail.cwdName || 'Codex'} · ${detail.runId}`;
    const durStr = detail.status === 'running'
      ? formatElapsedSince(detail.startedAt)
      : formatDuration(detail.durationS);
    const usageStr = formatUsageShort(detail.usage);
    const shortTid = detail.threadId ? detail.threadId.slice(0, 8) : '';

    const activityHtml = detail.status === 'running'
      ? `<div class="activity-banner"><span class="spinner" aria-hidden="true"></span><span title="${esc(detail.lastActivity)}">${esc(detail.lastActivity || '正在启动 Codex…')}</span></div>`
      : '';

    bar.innerHTML = `
      <div class="summary-row-1">
        <div class="summary-title" title="${esc(title)}">${esc(title)}</div>
        ${stopButton(detail)}
        <span class="tag ${statusTagClass(detail.status)}" id="summary-status-tag">${statusLabel(detail.status)} · <span id="elapsed-clock" data-started="${esc(detail.startedAt)}" data-running="${detail.status === 'running' ? '1' : '0'}">${esc(durStr)}</span></span>
      </div>
      <div class="summary-meta">
        ${modelTag(detail.model, detail.effort, detail.modelSource, detail.effortSource)}
        ${healthTag(detail.health)}
        <span class="tag">${esc(detail.sandbox)}</span>
        ${detail.slot && detail.slot !== 'main' ? `<span class="tag">slot:${esc(detail.slot)}</span>` : ''}
        ${detail.cwdName ? `<span class="tag" title="${esc(detail.cwd)}">${esc(detail.cwdName)}</span>` : ''}
        ${usageStr ? `<span class="tag">${esc(usageStr)}</span>` : ''}
        ${shortTid ? `<button type="button" class="copy-btn" data-copy="codex resume ${esc(detail.threadId)}" data-copy-label="resume 命令" title="复制终端接管命令: codex resume ${esc(detail.threadId)}">UUID ${esc(shortTid)} · 复制 resume</button>` : ''}
        ${shortTid ? `<button type="button" class="copy-btn" data-copy="open &quot;codex://threads/${esc(detail.threadId)}&quot;" data-copy-label="Desktop 打开命令" title="复制 Codex Desktop 打开命令">Desktop 链接</button>` : ''}
      </div>
      ${activityHtml}
    `;
  }

  // --- Monochrome inline SVG icons (matching Codex Desktop quiet style) ---
  const ICONS = {
    terminal: '<svg class="row-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="2"/><path d="M5 7l2 1.5L5 10"/><path d="M8.5 10H11"/></svg>',
    search: '<svg class="row-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.2" cy="7.2" r="4.2"/><path d="M10.5 10.5L13.5 13.5"/></svg>',
    read: '<svg class="row-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.5h5.5L12.5 5.5v8h-8.5z"/><path d="M9.5 2.5v3h3"/><path d="M6 8.5h4M6 11h3"/></svg>',
    file: '<svg class="row-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.8l2 2L6 12H4v-2l7.2-7.2z"/></svg>',
    mcp: '<svg class="row-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2L4.5 8.5h4L7 14l4.5-6.5h-4L9 2z"/></svg>',
    error: '<svg class="row-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.5M8 10.8h.01"/></svg>',
    chevron: '<svg class="chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4l4 4-4 4"/></svg>',
  };

  function formatDurationMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return formatDuration(ms / 1000);
  }

  function clientClassifyItem(item) {
    if (item.shortLabel && item.displayKind && item.category) {
      return {
        displayKind: item.displayKind,
        category: item.category,
        shortLabel: item.shortLabel,
      };
    }
    if (item.kind === 'command_execution') {
      const raw = String(item.command || '');
      const oneLine = raw
        .replace(/\/Library\/Developer\/CommandLineTools\/Library\/Frameworks\/Python3\.framework\/Versions\/[\d.]+\/bin\/python3\b/g, 'python3')
        .replace(/\/(?:opt\/homebrew|usr\/local|usr)\/bin\/(python3|node|rg|git|ssh|curl|jq|sqlite3)\b/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
      if (typeof item.exitCode === 'number' && item.exitCode !== 0) {
        return { displayKind: 'error_cmd', category: 'cmd', shortLabel: `命令执行失败（${oneLine}）` };
      }
      const unquoted = raw.replace(/'[^']*'|"[^"]*"/g, '');
      if (!/&&|\|\||;|\||\n/.test(unquoted)) {
        const readM = oneLine.match(/^(?:cat|nl|head|tail)\s+(?:-[A-Za-z0-9]+\s+)*([^\s-][^\s]*)$/)
          || oneLine.match(/^sed\s+-n\s+(?:'[^']*'|"[^"]*"|\S+)\s+([^\s-][^\s]*)$/);
        if (readM) {
          const target = readM[1].replace(/^['"]|['"]$/g, '');
          const name = target.split('/').filter(Boolean).pop() || target;
          return { displayKind: 'read', category: 'read', shortLabel: `已读取 ${name}` };
        }
        const rgM = oneLine.match(/^(?:rg|grep)\s+(?:-[A-Za-z0-9]+(?:\s+\d+)?\s+)*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^\s-]+)(?:\s+([^\s-][^\s]*))?$/);
        if (rgM) {
          const pat = rgM[1].replace(/^['"]|['"]$/g, '');
          const tgt = rgM[2] ? rgM[2].replace(/^['"]|['"]$/g, '') : '';
          const name = tgt && tgt !== '.' ? (tgt.split('/').filter(Boolean).pop() || tgt) : '';
          return { displayKind: 'search', category: 'search', shortLabel: name ? `已在 ${name} 中搜索“${pat}”` : `搜索“${pat}”` };
        }
      }
      return { displayKind: 'command', category: 'cmd', shortLabel: oneLine };
    }
    if (item.kind === 'file_change') {
      const names = (item.changes || []).map((c) => c.name || c.path).filter(Boolean);
      return { displayKind: 'file_change', category: 'file', shortLabel: names.length ? `已修改 ${names.join(', ')}` : '已修改文件' };
    }
    if (item.kind === 'web_search') {
      const desc = item.query || item.url || item.actionType || '联网检索';
      return { displayKind: 'web_search', category: 'search', shortLabel: item.query ? `联网检索：${item.query}` : desc };
    }
    if (item.kind === 'mcp_tool_call') {
      return { displayKind: 'mcp_tool_call', category: 'mcp', shortLabel: `调用工具 ${item.server}.${item.tool}` };
    }
    if (item.kind === 'error') {
      return { displayKind: 'error', category: 'error', shortLabel: item.message || '执行异常' };
    }
    return { displayKind: 'command', category: 'cmd', shortLabel: String(item.text || item.raw || item.kind) };
  }

  function iconFor(displayKind) {
    if (displayKind === 'read') return ICONS.read;
    if (displayKind === 'search' || displayKind === 'web_search') return ICONS.search;
    if (displayKind === 'file_change') return ICONS.file;
    if (displayKind === 'mcp_tool_call') return ICONS.mcp;
    if (displayKind === 'error') return ICONS.error;
    return ICONS.terminal;
  }

  function renderStepRow(item, runId) {
    const key = `row:${runId}:${item.id}`;
    const isOpen = state.openDetails.has(key);
    const meta = clientClassifyItem(item);
    const running = item.status === 'in_progress';
    const isErr = item.kind === 'error'
      || (item.kind === 'command_execution' && typeof item.exitCode === 'number' && item.exitCode !== 0)
      || (item.kind === 'mcp_tool_call' && Boolean(item.error));
    const isMono = meta.displayKind === 'command';

    const durStr = typeof item.durationMs === 'number' ? formatDurationMs(item.durationMs) : '';

    let statusHtml = '';
    if (running) {
      statusHtml = '<span class="row-status run"><span class="spinner" style="width:9px;height:9px;border-width:1.5px"></span></span>';
    } else if (item.kind === 'command_execution' && typeof item.exitCode === 'number') {
      statusHtml = item.exitCode === 0
        ? '<span class="row-status ok">✓ 0</span>'
        : `<span class="row-status err">✗ ${esc(item.exitCode)}</span>`;
    } else if (item.kind === 'web_search' && item.resultCount) {
      statusHtml = `<span class="row-dur">${item.resultCount} 条</span>`;
    } else if (isErr) {
      statusHtml = '<span class="row-status err">失败</span>';
    }

    // Expanded detail body
    let bodyHtml = '';
    if (item.kind === 'command_execution') {
      const cmdText = item.command || '';
      const hasOut = Boolean(item.output && item.output.trim());
      const outLines = hasOut ? item.output.split('\n').length : 0;
      const outTitle = item.outputTruncated
        ? `输出（${outLines} 行，已截断，原 ${item.outputTotalChars} 字符）`
        : `输出（${outLines} 行）`;
      bodyHtml = `
        <div>
          <div class="row-section-label"><span>完整命令</span><button type="button" class="copy-btn" data-copy="${esc(cmdText)}" data-copy-label="命令">复制</button></div>
          <pre class="code-out">${esc(cmdText)}</pre>
        </div>
        ${hasOut ? `<div>
          <div class="row-section-label"><span>${outTitle}</span></div>
          <pre class="code-out">${esc(item.output)}</pre>
        </div>` : '<div style="font-size:11px;color:var(--cx-fg-muted)">（无输出）</div>'}
      `;
    } else if (item.kind === 'file_change') {
      const rows = (item.changes || []).map((c) => `
        <div class="file-row">
          <span class="file-kind ${esc(c.kind)}">${esc(c.kind)}</span>
          <span>${esc(c.path || c.name)}</span>
        </div>
      `).join('');
      bodyHtml = `<div class="file-list">${rows || '<span style="color:var(--cx-fg-muted)">无文件明细</span>'}</div>`;
    } else if (item.kind === 'web_search') {
      const lines = [];
      if (item.query) lines.push(`query: ${item.query}`);
      if (item.url) lines.push(`url: ${item.url}`);
      if (item.actionType) lines.push(`action: ${item.actionType}`);
      if (item.resultCount) lines.push(`results: ${item.resultCount}`);
      bodyHtml = `<pre class="code-out">${esc(lines.join('\n') || 'web_search')}</pre>`;
    } else if (item.kind === 'mcp_tool_call') {
      const parts = [];
      if (item.arguments) parts.push(`[arguments]\n${item.arguments}`);
      if (item.result) parts.push(`[result]\n${item.result}`);
      if (item.error) parts.push(`[error]\n${item.error}`);
      bodyHtml = `<pre class="code-out">${esc(parts.join('\n\n') || `${item.server}.${item.tool}`)}</pre>`;
    } else {
      bodyHtml = `<pre class="code-out">${esc(item.message || item.text || item.raw || '')}</pre>`;
    }

    const cls = ['step-row'];
    if (isErr) cls.push('is-error');
    if (running) cls.push('is-running');

    return `<details class="${cls.join(' ')}" data-detail-key="${esc(key)}"${isOpen ? ' open' : ''}>
      <summary title="${esc(meta.shortLabel)}">
        ${iconFor(meta.displayKind)}
        <span class="row-text${isMono ? ' mono' : ''}">${esc(meta.shortLabel)}</span>
        <span class="row-right">
          ${durStr ? `<span class="row-dur">${esc(durStr)}</span>` : ''}
          ${statusHtml}
          ${ICONS.chevron}
        </span>
      </summary>
      <div class="row-body">${bodyHtml}</div>
    </details>`;
  }

  function groupTimelineItems(items) {
    const blocks = [];
    let buf = [];
    let groupIdx = 0;

    const flushBuf = () => {
      if (!buf.length) return;
      blocks.push({ type: 'group', groupIdx: ++groupIdx, items: buf });
      buf = [];
    };

    for (const item of items) {
      if (item.kind === 'agent_message') {
        flushBuf();
        blocks.push({ type: 'message', item });
      } else {
        buf.push(item);
      }
    }
    flushBuf();
    return blocks;
  }

  function describeGroup(items) {
    const counts = { read: 0, search: 0, file: 0, cmd: 0, mcp: 0, fail: 0, running: 0 };
    let minStart = null;
    let maxEnd = null;
    let hasTiming = false;

    for (const it of items) {
      const m = clientClassifyItem(it);
      if (m.category === 'read') counts.read++;
      else if (m.category === 'search') counts.search++;
      else if (m.category === 'file') counts.file++;
      else if (m.category === 'mcp') counts.mcp++;
      else counts.cmd++;

      if (it.status === 'in_progress') counts.running++;
      if (
        it.kind === 'error'
        || (it.kind === 'command_execution' && typeof it.exitCode === 'number' && it.exitCode !== 0)
        || (it.kind === 'mcp_tool_call' && Boolean(it.error))
      ) {
        counts.fail++;
      }

      if (typeof it.startMs === 'number') {
        if (minStart === null || it.startMs < minStart) minStart = it.startMs;
        const endVal = typeof it.endMs === 'number' ? it.endMs : (it.status === 'in_progress' ? Date.now() : null);
        if (endVal !== null && (maxEnd === null || endVal > maxEnd)) maxEnd = endVal;
        if (endVal !== null) hasTiming = true;
      }
    }

    const parts = [];
    if (counts.read) parts.push(`读取 ${counts.read} 个文件`);
    if (counts.search) parts.push(`搜索 ${counts.search} 次`);
    if (counts.file) parts.push(`修改 ${counts.file} 个文件`);
    if (counts.cmd) parts.push(`运行 ${counts.cmd} 条命令`);
    if (counts.mcp) parts.push(`调用 ${counts.mcp} 次工具`);

    const verbPrefix = counts.running > 0 ? '正在执行：' : '已';
    const desc = parts.length ? `${verbPrefix}${parts.join('、')}` : `执行 ${items.length} 步`;
    const durationStr = hasTiming && minStart !== null && maxEnd !== null
      ? formatDurationMs(Math.max(0, maxEnd - minStart))
      : '';

    return {
      desc,
      total: items.length,
      durationStr,
      failCount: counts.fail,
      hasRunning: counts.running > 0,
      primaryIcon: counts.read && !counts.cmd ? ICONS.read : (counts.search && !counts.cmd ? ICONS.search : ICONS.terminal),
    };
  }

  function renderStepGroup(group, runId) {
    // A single standalone step renders directly as 1 crisp collapsible line (no double fold).
    if (group.items.length === 1) {
      return renderStepRow(group.items[0], runId);
    }

    const key = `grp:${runId}:${group.items[0].id}`;
    const info = describeGroup(group.items);
    const isOpen = info.hasRunning
      ? !state.closedDetails.has(key)
      : state.openDetails.has(key);

    const leadIcon = info.hasRunning
      ? '<span class="spinner" style="width:11px;height:11px;border-width:1.5px"></span>'
      : info.primaryIcon;

    const metaParts = [`共 ${info.total} 步`];
    if (info.durationStr) metaParts.push(`用时 ${info.durationStr}`);

    const innerHtml = group.items.map((it) => renderStepRow(it, runId)).join('');

    return `<details class="step-group" data-detail-key="${esc(key)}" data-group-key="${esc(key)}"${isOpen ? ' open' : ''}>
      <summary>
        ${leadIcon}
        <span class="group-label">${esc(info.desc)}</span>
        <span class="group-meta">(${esc(metaParts.join(' · '))})</span>
        ${info.failCount ? `<span class="group-fail">· ${info.failCount} 失败</span>` : ''}
        ${ICONS.chevron}
      </summary>
      <div class="group-list">${innerHtml}</div>
    </details>`;
  }

  function updateToggleAllButton() {
    const btn = $('toggle-all-groups');
    const groups = document.querySelectorAll('#timeline-feed details.step-group');
    if (!groups.length) {
      btn.classList.add('hidden');
      return;
    }
    btn.classList.remove('hidden');
    const anyClosed = Array.from(groups).some((g) => !g.open);
    btn.textContent = anyClosed ? '展开全部' : '折叠全部';
  }

  function updateJumpButton() {
    const btn = $('jump-latest');
    if (state.tab !== 'timeline' || !state.data?.detail) {
      btn.classList.add('hidden');
      return;
    }
    const docH = document.documentElement.scrollHeight;
    const canScroll = docH > window.innerHeight + 80;
    const nearBottom = (window.innerHeight + window.scrollY) >= (docH - 56);
    btn.classList.toggle('hidden', !canScroll || nearBottom);
  }

  function renderTimeline(detail) {
    const toolbar = $('timeline-toolbar');
    const feed = $('timeline-feed');
    if (!detail) {
      toolbar.classList.add('hidden');
      feed.innerHTML = '';
      $('jump-latest').classList.add('hidden');
      $('toggle-all-groups').classList.add('hidden');
      return;
    }
    toolbar.classList.remove('hidden');

    const runChanged = detail.runId !== state.lastRenderedRunId;
    const allItems = detail.items || [];
    const stepCountChanged = allItems.length !== state.lastStepCount;

    if (runChanged) {
      state.stick = detail.status === 'running';
      $('follow-checkbox').checked = state.stick;
    }

    const filtered = state.filter === 'all'
      ? allItems
      : allItems.filter((it) => it.kind === state.filter);

    if (!filtered.length) {
      feed.innerHTML = `<div style="text-align:center;padding:24px;color:var(--cx-fg-muted);font-size:12px">
        ${detail.status === 'running' ? 'Codex 已启动，等待首条执行事件…' : '当前过滤条件下没有步骤。'}
      </div>`;
    } else if (state.filter === 'all') {
      const blocks = groupTimelineItems(filtered);
      let html = blocks.map((b) => {
        if (b.type === 'message') {
          return `<div class="agent-prose">${renderMarkdown(b.item.text)}</div>`;
        }
        return renderStepGroup(b, detail.runId);
      }).join('');
      if (detail.errors && detail.errors.length) {
        html += detail.errors.map((e) => `<details class="step-row is-error"><summary>${ICONS.error}<span class="row-text">${esc(e)}</span><span class="row-right"><span class="row-status err">异常</span>${ICONS.chevron}</span></summary><div class="row-body"><pre class="code-out">${esc(e)}</pre></div></details>`).join('');
      }
      feed.innerHTML = html;
    } else {
      let html = filtered.map((it) => {
        if (it.kind === 'agent_message') {
          return `<div class="agent-prose">${renderMarkdown(it.text)}</div>`;
        }
        return renderStepRow(it, detail.runId);
      }).join('');
      feed.innerHTML = html;
    }

    state.lastRenderedRunId = detail.runId;
    state.lastStepCount = allItems.length;
    updateToggleAllButton();

    if (runChanged) {
      requestAnimationFrame(() => {
        if (state.stick) {
          window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' });
        } else {
          window.scrollTo({ top: 0, behavior: 'auto' });
        }
        updateJumpButton();
      });
    } else if (state.stick && stepCountChanged && detail.status === 'running') {
      requestAnimationFrame(() => {
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' });
        updateJumpButton();
      });
    } else {
      requestAnimationFrame(updateJumpButton);
    }
  }

  function renderReport(detail) {
    const box = $('report-body');
    if (!detail) {
      box.innerHTML = '';
      return;
    }
    const promptKey = `${detail.runId}:prompt`;
    const stderrKey = `${detail.runId}:stderr`;
    const promptOpen = state.openDetails.has(promptKey);
    const stderrOpen = state.openDetails.has(stderrKey);

    let html = `<div class="md-card">${renderMarkdown(detail.report)}</div>`;
    if (detail.prompt) {
      html += `<div class="step-card">
        <details class="step-details" style="border-top:0" data-detail-key="${esc(promptKey)}"${promptOpen ? ' open' : ''}>
          <summary><span>查看发给 Codex 的任务提示词 (prompt.md)</span><span>展开/收起</span></summary>
          <pre class="code-out">${esc(detail.prompt)}</pre>
        </details>
      </div>`;
    }
    if (detail.stderrTail) {
      html += `<div class="step-card">
        <details class="step-details" style="border-top:0" data-detail-key="${esc(stderrKey)}"${stderrOpen ? ' open' : ''}>
          <summary><span>查看 stderr 日志尾部</span><span>展开/收起</span></summary>
          <pre class="code-out">${esc(detail.stderrTail)}</pre>
        </details>
      </div>`;
    }
    box.innerHTML = html;
  }

  function renderSessions(data) {
    const box = $('sessions-body');
    const threads = data.threads || [];
    const runs = data.runs || [];

    const parts = [];
    parts.push(`<div class="section-heading">已绑定的 Codex 会话线程 (${threads.length})</div>`);
    if (!threads.length) {
      parts.push('<div style="color:var(--cx-fg-muted);font-size:12px">暂无已记录的 Codex 会话。</div>');
    } else {
      for (const t of threads) {
        const label = t.title || t.summary || t.cwdName || t.threadId;
        const usageStr = formatUsageShort(t.lastUsage);
        parts.push(`<div class="session-card">
          <div class="session-top">
            <span class="session-title" title="${esc(label)}">${esc(label)}</span>
            ${stopButton(runs.find(r => r.runId === t.lastRunId))}
            ${t.boundToCurrent ? `<span class="tag ok">当前对话 · ${esc(t.boundSlots.join(','))}</span>` : `<span class="tag">${esc(formatShortTime(t.updatedAt))}</span>`}
          </div>
          <div class="summary-meta">
            ${modelTag(t.lastModel, t.lastEffort)}
            <span class="tag">${esc(t.cwdName || t.cwd)}</span>
            ${healthTag(t.health)}
            <span class="tag">turns:${t.turns}</span>
            <span class="tag">${esc(t.lastSandbox)}</span>
            ${usageStr ? `<span class="tag">${esc(usageStr)}</span>` : ''}
          </div>
          <div class="session-actions">
            <button type="button" class="copy-btn" data-copy="codex resume ${esc(t.threadId)}" data-copy-label="codex resume 命令">复制 codex resume</button>
            <button type="button" class="copy-btn" data-copy="open &quot;codex://threads/${esc(t.threadId)}&quot;" data-copy-label="Desktop 打开命令">复制 Desktop 打开命令</button>
            ${t.lastRunId ? `<button type="button" class="copy-btn" data-select-run="${esc(t.lastRunId)}">查看最近执行过程</button>` : ''}
          </div>
        </div>`);
      }
    }

    parts.push(`<div class="section-heading" style="margin-top:6px">运行历史 (${runs.length})</div>`);
    for (const r of runs) {
      const label = r.title || r.summary || r.runId;
      const sel = r.runId === data.selectedRunId;
      parts.push(`<div class="session-card clickable${sel ? ' selected' : ''}" data-select-run="${esc(r.runId)}">
        <div class="session-top">
          <span class="session-title"><span class="status-dot ${esc(r.status)}" style="display:inline-block;margin-right:6px"></span>${esc(label)}</span>
          ${stopButton(r)}
          <span class="tag ${statusTagClass(r.status)}">${statusLabel(r.status)} · ${esc(r.status === 'running' ? formatElapsedSince(r.startedAt) : formatDuration(r.durationS))}</span>
        </div>
        <div class="summary-meta">
          ${modelTag(r.model, r.effort, r.modelSource, r.effortSource)}
          <span class="tag">${esc(formatShortTime(r.startedAt))}</span>
          <span class="tag">${esc(r.cwdName || r.cwd)}</span>
          <span class="tag">${esc(r.sandbox)}</span>
          ${r.slot !== 'main' ? `<span class="tag">slot:${esc(r.slot)}</span>` : ''}
        </div>
      </div>`);
    }

    box.innerHTML = parts.join('');
  }

  function renderAll(data) {
    renderHeader(data);
    renderQuota(data);
    renderDefaults();
    const hasDetail = Boolean(data.detail);
    const emptyEl = $('empty-state');

    if (!hasDetail && state.tab !== 'sessions') {
      renderSummaryBar(null);
      emptyEl.classList.remove('hidden');
      $('panel-timeline').classList.remove('active');
      $('panel-report').classList.remove('active');
      $('panel-sessions').classList.remove('active');

      const switchBtn = $('empty-switch-all');
      if (data.scope === 'conv' && data.totalRunsCount > 0) {
        $('empty-title').textContent = '当前对话还没有 Codex 委派任务';
        $('empty-desc').textContent = `在左侧聊天说「让 codex 排查一下」就会自动开始实况转播；本机已有 ${data.totalRunsCount} 条其他对话记录。`;
        switchBtn.classList.remove('hidden');
      } else {
        $('empty-title').textContent = '暂无 Codex 委派记录';
        $('empty-desc').textContent = '在左侧聊天里通过 codex-delegate 发起一次排查或讨论，这里会实时展示完整执行过程。';
        switchBtn.classList.add('hidden');
      }
      renderSessions(data);
      return;
    }

    emptyEl.classList.add('hidden');
    for (const t of ['timeline', 'report', 'sessions']) {
      $(`panel-${t}`).classList.toggle('active', state.tab === t);
    }
    renderSummaryBar(data.detail);
    renderTimeline(data.detail);
    renderReport(data.detail);
    renderSessions(data);
  }

  // --- Polling ---
  async function fetchState(force = false) {
    const q = new URLSearchParams();
    const conv = getConvId();
    if (conv) q.set('conversationId', conv);
    q.set('scope', state.scope);
    if (state.userPinnedRun && state.selectedRunId) q.set('runId', state.selectedRunId);
    if (!force && state.etag) q.set('etag', state.etag);

    try {
      const res = await fetch(`/api/state?${q.toString()}`, { cache: 'no-store' });
      if (!res.ok) { scheduleNext(false); return; }
      const payload = await res.json();
      if (payload.unchanged) {
        scheduleNext(payload.activeCount > 0);
        return;
      }
      state.etag = payload.etag || '';
      state.data = payload;
      if (!state.userPinnedRun) {
        state.selectedRunId = payload.selectedRunId || '';
      }
      renderAll(payload);
      scheduleNext(payload.activeCount > 0);
    } catch {
      scheduleNext(false);
    }
  }

  function scheduleNext(isActive) {
    clearTimeout(state.pollTimer);
    const delay = document.hidden ? HIDDEN_POLL_MS : (isActive ? ACTIVE_POLL_MS : IDLE_POLL_MS);
    state.pollTimer = setTimeout(() => fetchState(false), delay);
  }

  // Live 1s elapsed timer tick for active run
  setInterval(() => {
    const el = $('elapsed-clock');
    if (el && el.dataset.running === '1' && el.dataset.started) {
      el.textContent = formatElapsedSince(el.dataset.started);
    }
  }, 1000);

  // --- Interactions ---
  document.addEventListener('click', (e) => {
    const scopeBtn = e.target.closest('.scope-btn');
    if (scopeBtn) {
      state.scope = scopeBtn.dataset.scope;
      state.userPinnedRun = false;
      state.selectedRunId = '';
      state.etag = '';
      fetchState(true);
      return;
    }

    if (e.target.id === 'empty-switch-all') {
      state.scope = 'all';
      state.userPinnedRun = false;
      state.selectedRunId = '';
      state.etag = '';
      fetchState(true);
      return;
    }

    const tabBtn = e.target.closest('.tab');
    if (tabBtn) {
      state.tab = tabBtn.dataset.tab;
      document.querySelectorAll('.tab').forEach((b) => {
        const on = b.dataset.tab === state.tab;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      if (state.data) renderAll(state.data);
      window.scrollTo({ top: 0, behavior: 'auto' });
      updateJumpButton();
      return;
    }

    const chip = e.target.closest('.chip');
    if (chip) {
      state.filter = chip.dataset.filter;
      document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c.dataset.filter === state.filter));
      if (state.data?.detail) renderTimeline(state.data.detail);
      return;
    }

    const runChip = e.target.closest('.run-chip');
    if (runChip) {
      state.selectedRunId = runChip.dataset.runId;
      state.userPinnedRun = true;
      state.etag = '';
      fetchState(true);
      return;
    }

    const stop = e.target.closest('[data-stop]');
    if (stop) { requestStop(stop.dataset.stop); return; }
    if (e.target.closest('#refresh-quota')) {
      post('/api/refresh', {}).then(() => fetchState(true)).catch(() => showToast('刷新失败'));
      return;
    }
    const copyBtn = e.target.closest('[data-copy]');
    if (copyBtn) {
      e.stopPropagation();
      copyText(copyBtn.dataset.copy, copyBtn.dataset.copyLabel || '内容');
      return;
    }

    const selRun = e.target.closest('[data-select-run]');
    if (selRun) {
      state.selectedRunId = selRun.dataset.selectRun;
      state.userPinnedRun = true;
      state.tab = 'timeline';
      document.querySelectorAll('.tab').forEach((b) => {
        const on = b.dataset.tab === 'timeline';
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      state.etag = '';
      fetchState(true);
      return;
    }

    if (e.target.id === 'toggle-all-groups') {
      const groups = Array.from(document.querySelectorAll('#timeline-feed details.step-group'));
      const openAll = groups.some((g) => !g.open);
      for (const g of groups) {
        const key = g.dataset.groupKey;
        g.open = openAll;
        if (key) {
          if (openAll) {
            state.openDetails.add(key);
            state.closedDetails.delete(key);
          } else {
            state.openDetails.delete(key);
            state.closedDetails.add(key);
          }
        }
      }
      updateToggleAllButton();
      updateJumpButton();
      return;
    }

    if (e.target.id === 'jump-latest') {
      state.stick = true;
      $('follow-checkbox').checked = true;
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
      $('jump-latest').classList.add('hidden');
    }
  });

  // Persist open/closed state of <details> across live refreshes
  document.addEventListener('toggle', (e) => {
    const det = e.target;
    if (det && det.matches && det.matches('details[data-detail-key]')) {
      const key = det.dataset.detailKey;
      if (det.open) {
        state.openDetails.add(key);
        state.closedDetails.delete(key);
      } else {
        state.openDetails.delete(key);
        state.closedDetails.add(key);
      }
      if (det.classList.contains('step-group')) {
        updateToggleAllButton();
      }
      updateJumpButton();
    }
  }, true);

  $('follow-checkbox').addEventListener('change', (e) => {
    state.stick = e.target.checked;
    if (state.stick) {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
      $('jump-latest').classList.add('hidden');
    }
  });

  window.addEventListener('scroll', () => {
    const docH = document.documentElement.scrollHeight;
    const nearBottom = (window.innerHeight + window.scrollY) >= (docH - 56);
    if (!nearBottom && state.stick) {
      state.stick = false;
      $('follow-checkbox').checked = false;
    }
    updateJumpButton();
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) fetchState(false);
  });

  fetchState(true);
})();
