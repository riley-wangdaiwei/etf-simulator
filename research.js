// research.js — Stock Research tab UI, state, storage, and charts.
//
// All formulas live in research-calc.js (window.ResearchCalc); this
// file only renders, binds inputs, persists to localStorage, and draws
// charts. Nothing is fetched — the user enters every number by hand.
// The only external request is the Chart.js CDN script tag.
//
// Rendering strategy (keeps typing smooth):
//   * Structural changes (switch company/mode, add/remove rows or
//     years, import) re-render the research view, preserving scroll.
//   * Value edits update state, auto-save, and refresh only the
//     computed containers + charts, so the field being typed in is
//     never rebuilt and focus is never lost.
(function () {
  'use strict';
  var C = window.ResearchCalc;
  if (!C) return; // calc module failed to load; leave ETF view alone

  var STORAGE_KEY = 'stock-research-v1';
  var MAX_YEARS = 16;
  var GREYS = ['#ffffff', '#bbbbbb', '#888888', '#666666', '#444444', '#dddddd', '#999999', '#555555'];
  var COMPANY_COLORS = ['#ffffff', '#999999', '#555555'];
  var SOURCE_TYPES = ['10-K', '10-Q', '8-K', 'Investor Presentation', 'Earnings Call',
    'External Report', 'Ads/Reviews', 'Other'];

  // Statement line items: key (storage + calc) and display label.
  var INCOME_ROWS = [
    ['revenue', 'Revenue'], ['costOfRevenue', 'Cost of Revenue'],
    ['grossProfit', 'Gross Profit'], ['rd', 'R&D'], ['sm', 'Sales & Marketing'],
    ['ga', 'G&A'], ['operatingIncome', 'Operating Income'],
    ['interestExpense', 'Interest Expense'], ['pretaxIncome', 'Pre-tax Income'],
    ['incomeTax', 'Income Tax'], ['netIncome', 'Net Income'],
    ['sbc', 'Stock-Based Compensation'], ['dilutedShares', 'Diluted Shares Outstanding']
  ];
  var BALANCE_ROWS = [
    ['cash', 'Cash & Equivalents'], ['stInvestments', 'Short-term Investments'],
    ['currentAssets', 'Current Assets'], ['totalAssets', 'Total Assets'],
    ['currentLiabilities', 'Current Liabilities'], ['totalDebt', 'Total Debt'],
    ['totalLiabilities', 'Total Liabilities'], ['equity', 'Shareholders’ Equity']
  ];
  var CASHFLOW_ROWS = [
    ['ocf', 'Operating Cash Flow'], ['capex', 'Capital Expenditures'],
    ['repurchases', 'Share Repurchases'], ['dividends', 'Dividends Paid'],
    ['acquisitions', 'Acquisitions']
  ];
  var STATEMENTS = [
    { id: 'income', title: 'Income Statement', rows: INCOME_ROWS },
    { id: 'balance', title: 'Balance Sheet', rows: BALANCE_ROWS },
    { id: 'cashflow', title: 'Cash Flow Statement', rows: CASHFLOW_ROWS }
  ];

  // ------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  var uidCounter = 0;
  function uid() {
    uidCounter++;
    return 'c' + Date.now().toString(36) + uidCounter.toString(36) +
      Math.floor(Math.random() * 1e6).toString(36);
  }
  function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function str(x) { return typeof x === 'string' ? x : ''; }
  function blankArray(n) { var a = []; for (var i = 0; i < n; i++) a.push(null); return a; }

  // Path binding: "financials.income.revenue.3" into an object.
  function getPath(obj, path) {
    var parts = path.split('.'), cur = obj;
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }
  function setPath(obj, path, value) {
    var parts = path.split('.'), cur = obj;
    for (var i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] === null || cur[parts[i]] === undefined) {
        cur[parts[i]] = /^\d+$/.test(parts[i + 1]) ? [] : {};
      }
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
  }

  // Parse a typed number: blanks and junk become null (missing).
  function parseInputNumber(s) {
    if (s === null || s === undefined) return null;
    var cleaned = String(s).replace(/,/g, '').trim();
    if (cleaned === '' || cleaned === '-' || cleaned === '.') return null;
    var n = Number(cleaned);
    return isFinite(n) ? n : null;
  }
  // Display value for a number input (raw, editable — no commas).
  function inputVal(v) { return C.num(v) === null ? '' : String(C.num(v)); }

  // ------------------------------------------------------------------
  // Company shape: creation + defensive normalization.
  // ensureCompanyShape fills every missing field with defaults and
  // pads/truncates every year-aligned array to years.length, so the
  // rest of the code (and imported JSON) can assume the full shape.
  // ------------------------------------------------------------------
  function defaultYears() {
    var end = new Date().getFullYear() - 1;
    return [end - 4, end - 3, end - 2, end - 1, end];
  }
  function newCompany(ticker, name) {
    return ensureCompanyShape({ id: uid(), ticker: ticker, name: name, years: defaultYears() });
  }

  function ensureSeries(obj, key, n) {
    if (!Array.isArray(obj[key])) obj[key] = [];
    var a = obj[key].slice(0, n);
    while (a.length < n) a.push(null);
    obj[key] = a.map(function (v) { return C.num(v); });
    return obj[key];
  }

  function ensureCompanyShape(raw) {
    var co = isObj(raw) ? raw : {};
    co.id = typeof co.id === 'string' && co.id ? co.id : uid();
    co.ticker = str(co.ticker) || 'TICKER';
    co.name = str(co.name) || 'New company';
    co.units = ['thousands', 'millions', 'billions'].indexOf(co.units) >= 0 ? co.units : 'millions';
    if (!Array.isArray(co.years) || !co.years.length) co.years = defaultYears();
    co.years = co.years.map(function (y) { return Math.round(Number(y)) || new Date().getFullYear(); })
      .slice(0, MAX_YEARS);
    var n = co.years.length;

    co.knowing = isObj(co.knowing) ? co.knowing : {};
    var k = co.knowing;
    k.segments = Array.isArray(k.segments) ? k.segments : [];
    k.segments.forEach(function (r) { r.name = str(r.name); ensureSeries(r, 'values', n); });
    k.segmentsNotes = str(k.segmentsNotes);
    k.revChars = isObj(k.revChars) ? k.revChars : {};
    ensureSeries(k.revChars, 'recurring', n);
    ensureSeries(k.revChars, 'services', n);
    k.revChars.notes = str(k.revChars.notes);
    k.geography = Array.isArray(k.geography) ? k.geography : [];
    k.geography.forEach(function (r) { r.name = str(r.name); ensureSeries(r, 'values', n); });
    k.geographyNotes = str(k.geographyNotes);
    k.stakeholders = isObj(k.stakeholders) ? k.stakeholders : {};
    var sh = k.stakeholders;
    sh.insiderPct = C.num(sh.insiderPct);
    sh.dualClass = sh.dualClass === 'yes' ? 'yes' : (sh.dualClass === 'no' ? 'no' : '');
    sh.founderVotingPct = C.num(sh.founderVotingPct);
    sh.topHolders = str(sh.topHolders);
    sh.numCustomers = str(sh.numCustomers);
    sh.notes = str(sh.notes);
    k.kpis = isObj(k.kpis) ? k.kpis : {};
    if (!Array.isArray(k.kpis.periods) || !k.kpis.periods.length) {
      k.kpis.periods = co.years.slice(-3).map(String);
    }
    k.kpis.periods = k.kpis.periods.map(str);
    k.kpis.rows = Array.isArray(k.kpis.rows) ? k.kpis.rows : [];
    k.kpis.rows.forEach(function (r) {
      r.name = str(r.name);
      ensureSeries(r, 'values', k.kpis.periods.length);
    });
    k.kpiNotes = str(k.kpiNotes);

    co.sources = Array.isArray(co.sources) ? co.sources : [];
    co.sources.forEach(function (s) {
      s.id = typeof s.id === 'string' && s.id ? s.id : uid();
      s.type = SOURCE_TYPES.indexOf(s.type) >= 0 ? s.type : 'Other';
      s.title = str(s.title); s.date = str(s.date);
      s.url = str(s.url); s.note = str(s.note);
    });
    co.sourcesNotes = str(co.sourcesNotes);

    co.financials = isObj(co.financials) ? co.financials : {};
    var f = co.financials;
    STATEMENTS.forEach(function (stmt) {
      f[stmt.id] = isObj(f[stmt.id]) ? f[stmt.id] : {};
      stmt.rows.forEach(function (row) { ensureSeries(f[stmt.id], row[0], n); });
    });
    f.customRows = isObj(f.customRows) ? f.customRows : {};
    f.customValues = isObj(f.customValues) ? f.customValues : {};
    STATEMENTS.forEach(function (stmt) {
      f.customRows[stmt.id] = Array.isArray(f.customRows[stmt.id]) ? f.customRows[stmt.id] : [];
      f.customRows[stmt.id].forEach(function (r) {
        r.key = typeof r.key === 'string' && r.key ? r.key : uid();
        r.label = str(r.label);
        ensureSeries(f.customValues, r.key, n);
      });
    });
    f.market = isObj(f.market) ? f.market : {};
    f.market.sharePrice = C.num(f.market.sharePrice);
    f.market.priceDate = str(f.market.priceDate);
    f.nonGaap = isObj(f.nonGaap) ? f.nonGaap : {};
    ensureSeries(f.nonGaap, 'opIncome', n);
    ensureSeries(f.nonGaap, 'netIncome', n);
    f.nonGaap.addBacks = Array.isArray(f.nonGaap.addBacks) ? f.nonGaap.addBacks : [];
    f.nonGaap.addBacks.forEach(function (r) { r.name = str(r.name); ensureSeries(r, 'values', n); });
    f.quarterly = isObj(f.quarterly) ? f.quarterly : {};
    if (!Array.isArray(f.quarterly.periods) || !f.quarterly.periods.length) {
      f.quarterly.periods = ['2025Q1', '2025Q2', '2025Q3', '2025Q4'];
    }
    f.quarterly.periods = f.quarterly.periods.map(str);
    ['revenue', 'netIncome', 'ocf', 'capex'].forEach(function (key) {
      ensureSeries(f.quarterly, key, f.quarterly.periods.length);
    });
    f.notes = isObj(f.notes) ? f.notes : {};
    ['income', 'balance', 'cashflow', 'market', 'nonGaap', 'quarterly'].forEach(function (key) {
      f.notes[key] = str(f.notes[key]);
    });

    co.analysisNotes = str(co.analysisNotes);
    co.redFlags = isObj(co.redFlags) ? co.redFlags : {};
    var rf = co.redFlags;
    rf.relatedParty = isObj(rf.relatedParty) ? rf.relatedParty : {};
    rf.relatedParty.found = !!rf.relatedParty.found;
    rf.relatedParty.notes = str(rf.relatedParty.notes);
    rf.comp = isObj(rf.comp) ? rf.comp : {};
    rf.comp.ceoPay = C.num(rf.comp.ceoPay);
    rf.comp.pctStock = C.num(rf.comp.pctStock);
    rf.comp.notes = str(rf.comp.notes);
    rf.conflicts = isObj(rf.conflicts) ? rf.conflicts : {};
    rf.conflicts.found = !!rf.conflicts.found;
    rf.conflicts.notes = str(rf.conflicts.notes);
    rf.shenanigansNotes = str(rf.shenanigansNotes);

    co.swot = isObj(co.swot) ? co.swot : {};
    ['strengths', 'weaknesses', 'opportunities', 'threats'].forEach(function (q) {
      co.swot[q] = Array.isArray(co.swot[q]) ? co.swot[q].map(str) : [];
    });
    co.swot.notes = isObj(co.swot.notes) ? co.swot.notes : {};
    ['strengths', 'weaknesses', 'opportunities', 'threats'].forEach(function (q) {
      co.swot.notes[q] = str(co.swot.notes[q]);
    });

    co.strategy = isObj(co.strategy) ? co.strategy : {};
    co.strategy.priorities = Array.isArray(co.strategy.priorities)
      ? co.strategy.priorities.map(str) : [];
    co.strategy.prioritiesNotes = str(co.strategy.prioritiesNotes);
    co.strategy.investingNotes = str(co.strategy.investingNotes);

    co.thesis = isObj(co.thesis) ? co.thesis : {};
    co.thesis.sentence = str(co.thesis.sentence);
    co.thesis.buyDate = str(co.thesis.buyDate);
    co.thesis.reviewDate = str(co.thesis.reviewDate);
    co.thesis.sellTriggers = str(co.thesis.sellTriggers);
    co.thesis.notes = str(co.thesis.notes);
    return co;
  }

  // Every array aligned to company.years — used when inserting or
  // removing a year column so all sections stay in sync.
  function yearAlignedArrays(co) {
    var out = [];
    co.knowing.segments.forEach(function (r) { out.push(r.values); });
    co.knowing.geography.forEach(function (r) { out.push(r.values); });
    out.push(co.knowing.revChars.recurring, co.knowing.revChars.services);
    STATEMENTS.forEach(function (stmt) {
      stmt.rows.forEach(function (row) { out.push(co.financials[stmt.id][row[0]]); });
      co.financials.customRows[stmt.id].forEach(function (r) {
        out.push(co.financials.customValues[r.key]);
      });
    });
    out.push(co.financials.nonGaap.opIncome, co.financials.nonGaap.netIncome);
    co.financials.nonGaap.addBacks.forEach(function (r) { out.push(r.values); });
    return out;
  }

  // Assemble the `fin` object research-calc.js expects.
  function finOf(co) {
    return {
      years: co.years,
      income: co.financials.income,
      balance: co.financials.balance,
      cashflow: co.financials.cashflow,
      nonGaap: co.financials.nonGaap,
      market: co.financials.market,
      units: co.units,
      ceoPay: co.redFlags.comp.ceoPay
    };
  }

  // ------------------------------------------------------------------
  // State + persistence (localStorage only; auto-save on change)
  // ------------------------------------------------------------------
  function defaultState() {
    return {
      version: 1, companies: [], activeCompanyId: null, compareIds: [],
      mode: 'research', compareNotes: '',
      thresholds: Object.assign({}, C.DEFAULT_THRESHOLDS),
      indexTo100: false, savedAt: null
    };
  }
  var state = defaultState();
  // Import-merge UI state (not persisted): a single-company import
  // whose ticker matches an existing company waits here for the
  // merge / add-as-new choice; importNotice is the one-line summary
  // shown after an import until dismissed.
  var pendingImport = null; // { existingId, imported }
  var importNotice = '';
  function loadState() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (!isObj(parsed)) return;
      state = Object.assign(defaultState(), parsed);
      state.companies = (Array.isArray(parsed.companies) ? parsed.companies : [])
        .map(ensureCompanyShape);
      state.thresholds = Object.assign({}, C.DEFAULT_THRESHOLDS,
        isObj(parsed.thresholds) ? parsed.thresholds : {});
      var ids = state.companies.map(function (c) { return c.id; });
      if (ids.indexOf(state.activeCompanyId) < 0) {
        state.activeCompanyId = ids.length ? ids[0] : null;
      }
      state.compareIds = (Array.isArray(parsed.compareIds) ? parsed.compareIds : [])
        .filter(function (id) { return ids.indexOf(id) >= 0; }).slice(0, 3);
      if (state.mode !== 'compare') state.mode = 'research';
    } catch (e) {
      state = defaultState(); // corrupt storage: start clean, never crash
    }
  }
  var saveTimer = null;
  function save(immediate) {
    var write = function () {
      state.savedAt = new Date().toISOString();
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        var el = $('sr-saved');
        if (el) el.textContent = 'Saved ' + timeLabel(state.savedAt);
      } catch (e) {
        var el2 = $('sr-saved');
        if (el2) el2.textContent = 'Could not save (storage full or blocked)';
      }
    };
    if (immediate) { write(); return; }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(write, 250);
  }
  function timeLabel(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function activeCompany() {
    return state.companies.filter(function (c) { return c.id === state.activeCompanyId; })[0] || null;
  }
  function companyById(id) {
    return state.companies.filter(function (c) { return c.id === id; })[0] || null;
  }
  function compareCompanies() {
    return state.compareIds.map(companyById).filter(Boolean);
  }

  // ------------------------------------------------------------------
  // View switching: ETF view <-> Stock Research view, hash-routed.
  // '#research' opens research; anything else is the ETF view exactly
  // as before. Sidebar anchors preventDefault so they never clobber
  // the hash.
  // ------------------------------------------------------------------
  var researchRendered = false;
  function showView(which) {
    var etf = $('view-etf'), research = $('view-research');
    var navEtf = $('nav-etf'), navResearch = $('nav-research');
    if (!etf || !research) return;
    var isResearch = which === 'research';
    etf.hidden = isResearch;
    research.hidden = !isResearch;
    document.body.classList.toggle('research-active', isResearch);
    if (navEtf) navEtf.classList.toggle('on', !isResearch);
    if (navResearch) navResearch.classList.toggle('on', isResearch);
    if (isResearch) {
      if (!researchRendered) { renderResearch(); researchRendered = true; }
      else drawCharts(); // canvases need a visible size
    }
    // Let the ETF charts re-measure after being hidden/shown.
    window.dispatchEvent(new Event('resize'));
  }
  function routeFromHash() {
    showView(window.location.hash === '#research' ? 'research' : 'etf');
  }

  // ------------------------------------------------------------------
  // Shared HTML builders
  // ------------------------------------------------------------------
  function hint(text) { return '<p class="sr-hint">' + esc(text) + '</p>'; }
  function notesBox(path, value, label) {
    return '<label class="sr-notes-label">' + esc(label || 'Notes') + '</label>' +
      '<textarea data-path="' + path + '" data-type="text" rows="2">' + esc(value) + '</textarea>';
  }
  function numInput(path, value, extra) {
    return '<input type="text" inputmode="decimal" data-path="' + path +
      '" data-type="number" value="' + esc(inputVal(value)) + '"' + (extra || '') + '>';
  }
  function textInput(path, value, cls) {
    return '<input type="text" data-path="' + path + '" data-type="text" value="' +
      esc(value) + '"' + (cls ? ' class="' + cls + '"' : '') + '>';
  }
  function infoBtn(metricKey, companyId, yearIdx) {
    return '<button type="button" class="sr-info" data-action="info" data-metric="' +
      metricKey + '" data-company="' + companyId + '" data-year="' + yearIdx +
      '" title="Formula and inputs">ⓘ</button>';
  }
  function lightHtml(status) {
    return '<span class="sr-light ' + (status || 'grey') + '"></span>';
  }
  function yearHeaders(co, removable) {
    return co.years.map(function (y, i) {
      return '<th class="sr-num">' + y + (removable
        ? ' <button type="button" class="sr-mini" data-action="del-year" data-index="' + i +
          '" title="Remove year ' + y + '">×</button>' : '') + '</th>';
    }).join('');
  }
  // Editable grid row: label + one number input per year.
  function gridRow(label, pathPrefix, values, opts) {
    opts = opts || {};
    var cells = values.map(function (v, i) {
      var extra = '';
      if (opts.placeholders && opts.placeholders[i] !== null && opts.placeholders[i] !== undefined) {
        extra = ' placeholder="' + esc(C.fmtNum(opts.placeholders[i])) + '"';
      }
      var tdCls = opts.autoCells && opts.autoCells[i] ? ' class="sr-auto"' : '';
      return '<td' + tdCls + '>' + numInput(pathPrefix + '.' + i, v, extra) + '</td>';
    }).join('');
    return '<tr><td>' + esc(label) + (opts.suffix || '') + '</td>' + cells + '</tr>';
  }

  // ------------------------------------------------------------------
  // Top bar + layout
  // ------------------------------------------------------------------
  function renderTopbar() {
    var co = activeCompany();
    var chips = state.companies.map(function (c) {
      var inCompare = state.compareIds.indexOf(c.id) >= 0;
      return '<span class="sr-company-chip' + (co && c.id === co.id ? ' active' : '') + '">' +
        '<button type="button" class="sr-chip-name" data-action="select-company" data-id="' + c.id + '">' +
        esc(c.ticker) + ' — ' + esc(c.name) + '</button>' +
        '<label title="Include in comparison (pick 2 or 3)">' +
        '<input type="checkbox" data-action-change="toggle-compare" data-id="' + c.id + '"' +
        (inCompare ? ' checked' : '') + '> compare</label></span>';
    }).join('');
    var overdue = state.companies.filter(function (c) {
      return c.thesis.reviewDate && c.thesis.reviewDate < todayStr();
    });
    return '<div class="sr-topbar">' +
      '<div class="sr-topbar-row"><span class="label">Companies</span>' +
      '<span class="sr-company-list">' + (chips || '<span class="sr-note">No companies yet — add one, or load the sample data.</span>') + '</span></div>' +
      '<div class="sr-topbar-row">' +
      '<button type="button" class="sr-btn" data-action="new-company">+ New company</button>' +
      (co ? '<span class="sr-field"><span class="label">Ticker</span>' +
        textInput('ticker', co.ticker) + '</span>' +
        '<span class="sr-field"><span class="label">Name</span>' +
        textInput('name', co.name) + '</span>' +
        '<button type="button" class="sr-btn" data-action="delete-company">Delete company</button>' : '') +
      '</div>' +
      '<div class="sr-topbar-row sr-mode-row"><span class="label">Mode</span>' +
      '<button type="button" class="sr-btn' + (state.mode === 'research' ? ' on' : '') +
      '" data-action="mode" data-mode="research">Research</button>' +
      '<button type="button" class="sr-btn' + (state.mode === 'compare' ? ' on' : '') +
      '" data-action="mode" data-mode="compare">Compare (' + state.compareIds.length + ' selected)</button>' +
      '<span class="sr-saved" id="sr-saved">' +
      (state.savedAt ? 'Saved ' + timeLabel(state.savedAt) : 'Auto-saves to this browser') + '</span>' +
      '</div>' +
      '<div class="sr-topbar-row"><span class="label">Data</span>' +
      '<button type="button" class="sr-btn" data-action="load-sample">Load sample data</button>' +
      '<button type="button" class="sr-btn" data-action="export-one"' + (co ? '' : ' disabled') + '>Export this company (JSON)</button>' +
      '<button type="button" class="sr-btn" data-action="export-all"' + (state.companies.length ? '' : ' disabled') + '>Export all (JSON)</button>' +
      '<button type="button" class="sr-btn" data-action="import">Import JSON</button>' +
      '<input type="file" id="sr-import-file" accept=".json,application/json" hidden>' +
      '<span class="sr-note">Everything is stored only in this browser (localStorage). Export to back up or move devices.</span>' +
      '</div>' +
      (overdue.length
        ? '<p class="sr-banner">Review date passed for: ' +
          overdue.map(function (c) { return esc(c.ticker) + ' (' + esc(c.thesis.reviewDate) + ')'; }).join(', ') +
          ' — time to re-check the thesis.</p>' : '') +
      (importNotice
        ? '<p class="sr-banner">' + esc(importNotice) +
          ' <button type="button" class="sr-btn sr-btn-small" data-action="dismiss-notice">Dismiss</button></p>'
        : '') +
      '</div>';
  }
  function todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
      '-' + String(d.getDate()).padStart(2, '0');
  }

  var RESEARCH_SECTIONS = [
    ['knowing', '1. Knowing the Company'], ['sources', '2. Sources'],
    ['financials', '3. Financials'], ['analysis', '4. Analysis'],
    ['redflags', '5. Red Flags'], ['swot', '6. SWOT'],
    ['strategy', '7. Strategy'], ['thesis', '8. Thesis']
  ];
  var COMPARE_SECTIONS = [
    ['cmp-metrics', 'Metrics'], ['cmp-charts', 'Charts'], ['cmp-radar', 'Radar'],
    ['cmp-redflags', 'Red Flags'], ['cmp-text', 'SWOT & Thesis'], ['cmp-notes', 'Comparison Notes']
  ];
  function renderSidebar() {
    var items = state.mode === 'compare' ? COMPARE_SECTIONS : RESEARCH_SECTIONS;
    return '<nav class="sr-sidebar">' + items.map(function (s) {
      return '<a href="#" data-scroll="sr-sec-' + s[0] + '">' + esc(s[1]) + '</a>';
    }).join('') + '</nav>';
  }

  function renderResearch(keepScroll) {
    var root = $('view-research');
    if (!root) return;
    var y = keepScroll ? window.scrollY : null;
    destroyAllCharts();
    var co = activeCompany();
    var body;
    if (state.mode === 'compare') body = renderCompare();
    else if (!co) {
      body = '<p class="sr-note">Create a company above, or load the sample data to see how the page works. ' +
        'You find and enter all data by hand — the app only does the math, the comparisons, and keeps your notes.</p>';
    } else body = renderCompany(co);
    root.innerHTML = renderTopbar() +
      '<div class="sr-layout">' + renderSidebar() +
      '<div class="sr-content">' + body + '</div></div>' +
      (pendingImport ? renderImportModal() : '');
    growAllTextareas();
    drawCharts();
    if (y !== null) window.scrollTo(0, y);
  }

  function renderCompany(co) {
    return sectionKnowing(co) + sectionSources(co) + sectionFinancials(co) +
      sectionAnalysis(co) + sectionRedFlags(co) + sectionSwot(co) +
      sectionStrategy(co) + sectionThesis(co);
  }
  function sectionShell(id, title, inner) {
    return '<section class="sr-section" id="sr-sec-' + id + '"><h2>' + esc(title) + '</h2>' + inner + '</section>';
  }
  function subShell(title, hintText, inner) {
    return '<div class="sr-sub"><h3>' + esc(title) + '</h3>' +
      (hintText ? hint(hintText) : '') + inner + '</div>';
  }

  // ------------------------------------------------------------------
  // 1. Knowing the Company
  // ------------------------------------------------------------------
  function mixTableInput(co, rows, pathPrefix, namePlaceholder, addAction, delAction) {
    var head = '<tr><th>Name</th>' + yearHeaders(co, false) + '<th></th></tr>';
    var body = rows.map(function (r, ri) {
      return '<tr><td>' + textInput(pathPrefix + '.' + ri + '.name', r.name, 'sr-row-name') + '</td>' +
        r.values.map(function (v, i) {
          return '<td>' + numInput(pathPrefix + '.' + ri + '.values.' + i, v) + '</td>';
        }).join('') +
        '<td><button type="button" class="sr-mini" data-action="' + delAction +
        '" data-index="' + ri + '" title="Remove row">×</button></td></tr>';
    }).join('');
    return '<div class="sr-table-wrap"><table><thead>' + head + '</thead><tbody>' + body +
      '</tbody></table></div>' +
      '<button type="button" class="sr-btn" data-action="' + addAction + '">+ Add row</button>' +
      (rows.length ? '' : '<span class="sr-note"> e.g. ' + esc(namePlaceholder) + '</span>');
  }
  // Computed % mix + growth table for segments / geography.
  function mixComputedHtml(co, rows) {
    if (!rows.length) return '<p class="sr-note">Add rows above to see the mix.</p>';
    var mix = C.mixShares(rows, co.years.length);
    var head = '<tr><th>% of total (growth)</th>' + yearHeaders(co, false) + '</tr>';
    var body = rows.map(function (r, ri) {
      var growth = C.growthSeries(r.values);
      return '<tr><td>' + esc(r.name || '(unnamed)') + '</td>' + co.years.map(function (_, i) {
        var share = mix.shares[ri][i];
        return '<td class="sr-num sr-computed">' + C.fmtPct(share) +
          (growth[i] !== null ? ' <span class="sr-note">(' + C.fmtPctSigned(growth[i]) + ')</span>' : '') +
          '</td>';
      }).join('') + '</tr>';
    }).join('');
    var totals = '<tr><td>Total</td>' + mix.totals.map(function (t) {
      return '<td class="sr-num sr-computed">' + C.fmtNum(t) + '</td>';
    }).join('') + '</tr>';
    return '<div class="sr-table-wrap"><table><thead>' + head + '</thead><tbody>' +
      body + totals + '</tbody></table></div>';
  }

  function sectionKnowing(co) {
    var k = co.knowing;
    var segments = subShell('Segments',
      '10-K/10-Q → Notes to financial statements → Segment information',
      mixTableInput(co, k.segments, 'knowing.segments', 'Cloud / Advertising / Other',
        'add-segment', 'del-segment') +
      '<div id="sr-segments-computed">' + mixComputedHtml(co, k.segments) + '</div>' +
      '<canvas class="sr-chart" id="sr-chart-segments"></canvas>' +
      notesBox('knowing.segmentsNotes', k.segmentsNotes));

    var revChars = subShell('Revenue Characteristics',
      '10-K Item 1 (Business) and Item 7 (MD&A)',
      '<div class="sr-table-wrap"><table><thead><tr><th></th>' + yearHeaders(co, false) +
      '</tr></thead><tbody>' +
      gridRow('Subscription / recurring revenue', 'knowing.revChars.recurring', k.revChars.recurring) +
      gridRow('Services / other revenue', 'knowing.revChars.services', k.revChars.services) +
      '</tbody></table></div>' +
      '<div id="sr-revchars-computed">' + revCharsComputedHtml(co) + '</div>' +
      '<p class="sr-note">Notes on pricing model, contract length, customer concentration:</p>' +
      notesBox('knowing.revChars.notes', k.revChars.notes));

    var geography = subShell('Geography',
      '10-K notes → Revenue by geographic area',
      mixTableInput(co, k.geography, 'knowing.geography', 'United States / EMEA / APAC',
        'add-region', 'del-region') +
      '<div id="sr-geography-computed">' + mixComputedHtml(co, k.geography) + '</div>' +
      '<div class="sr-chart-row"><div><canvas class="sr-chart" id="sr-chart-geo-donut"></canvas>' +
      '<p class="sr-note">Latest year mix</p></div>' +
      '<div><canvas class="sr-chart" id="sr-chart-geo-stack"></canvas>' +
      '<p class="sr-note">Mix over time</p></div></div>' +
      notesBox('knowing.geographyNotes', k.geographyNotes));

    var sh = k.stakeholders;
    var stakeholders = subShell('Stakeholder Characteristics',
      'DEF 14A (proxy statement) → Security ownership; 10-K cover page',
      '<span class="sr-field"><span class="label">Insider ownership (%)</span>' +
      numInput('knowing.stakeholders.insiderPct', sh.insiderPct) + '</span>' +
      '<span class="sr-field"><span class="label">Dual-class shares</span>' +
      '<select data-path="knowing.stakeholders.dualClass" data-type="text">' +
      '<option value=""' + (sh.dualClass === '' ? ' selected' : '') + '>—</option>' +
      '<option value="no"' + (sh.dualClass === 'no' ? ' selected' : '') + '>No</option>' +
      '<option value="yes"' + (sh.dualClass === 'yes' ? ' selected' : '') + '>Yes</option>' +
      '</select></span>' +
      '<span class="sr-field"><span class="label">Founder voting power (%)</span>' +
      numInput('knowing.stakeholders.founderVotingPct', sh.founderVotingPct) + '</span>' +
      '<span class="sr-field"><span class="label">Number of customers</span>' +
      textInput('knowing.stakeholders.numCustomers', sh.numCustomers) + '</span>' +
      '<span class="sr-field"><span class="label">Top institutional holders</span>' +
      textInput('knowing.stakeholders.topHolders', sh.topHolders) + '</span>' +
      notesBox('knowing.stakeholders.notes', sh.notes));

    var kpis = subShell('KPIs',
      'Earnings press release (8-K Exhibit 99.1), investor presentation',
      kpiTableHtml(co) +
      '<div id="sr-kpi-computed">' + kpiComputedHtml(co) + '</div>' +
      k.kpis.rows.map(function (r, ri) {
        return '<p class="sr-note">' + esc(r.name || 'KPI ' + (ri + 1)) + '</p>' +
          '<canvas class="sr-chart sr-chart-small" id="sr-chart-kpi-' + ri + '"></canvas>';
      }).join('') +
      notesBox('knowing.kpiNotes', k.kpiNotes));

    return sectionShell('knowing', '1. Knowing the Company',
      segments + revChars + geography + stakeholders + kpis);
  }
  function revCharsComputedHtml(co) {
    var pct = C.recurringPctSeries(co.knowing.revChars.recurring,
      co.knowing.revChars.services, co.financials.income.revenue);
    return '<div class="sr-table-wrap"><table><thead><tr><th>Recurring % of revenue</th>' +
      yearHeaders(co, false) + '</tr></thead><tbody><tr><td></td>' +
      pct.map(function (v) { return '<td class="sr-num sr-computed">' + C.fmtPct(v) + '</td>'; }).join('') +
      '</tr></tbody></table></div>';
  }
  function kpiTableHtml(co) {
    var periods = co.knowing.kpis.periods;
    var head = '<tr><th>KPI</th>' + periods.map(function (p, i) {
      return '<th>' + textInput('knowing.kpis.periods.' + i, p) +
        ' <button type="button" class="sr-mini" data-action="del-kpi-period" data-index="' + i +
        '" title="Remove period">×</button></th>';
    }).join('') + '<th></th></tr>';
    var body = co.knowing.kpis.rows.map(function (r, ri) {
      return '<tr><td>' + textInput('knowing.kpis.rows.' + ri + '.name', r.name, 'sr-row-name') + '</td>' +
        r.values.map(function (v, i) {
          return '<td>' + numInput('knowing.kpis.rows.' + ri + '.values.' + i, v) + '</td>';
        }).join('') +
        '<td><button type="button" class="sr-mini" data-action="del-kpi" data-index="' + ri +
        '" title="Remove KPI">×</button></td></tr>';
    }).join('');
    return '<div class="sr-table-wrap"><table><thead>' + head + '</thead><tbody>' + body +
      '</tbody></table></div>' +
      '<button type="button" class="sr-btn" data-action="add-kpi">+ Add KPI</button>' +
      '<button type="button" class="sr-btn" data-action="add-kpi-period">+ Add period</button>' +
      '<span class="sr-note">Period labels are editable — use years (2025) or quarters (2025Q1). ' +
      'Quarterly labels get year-over-year growth (vs the same quarter last year).</span>';
  }
  function kpiComputedHtml(co) {
    var rows = co.knowing.kpis.rows, periods = co.knowing.kpis.periods;
    if (!rows.length) return '';
    var head = '<tr><th>YoY growth</th>' + periods.map(function (p) {
      return '<th class="sr-num">' + esc(p) + '</th>';
    }).join('') + '</tr>';
    var body = rows.map(function (r) {
      var g = C.kpiGrowth(periods, r.values);
      return '<tr><td>' + esc(r.name || '(unnamed)') + '</td>' + g.map(function (v) {
        return '<td class="sr-num sr-computed">' + C.fmtPctSigned(v) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    return '<div class="sr-table-wrap"><table><thead>' + head + '</thead><tbody>' + body +
      '</tbody></table></div>';
  }

  // ------------------------------------------------------------------
  // 2. Sources
  // ------------------------------------------------------------------
  var sourcesSort = null; // null | 'asc' | 'desc' (display only)
  function sectionSources(co) {
    var order = co.sources.map(function (_, i) { return i; });
    if (sourcesSort) {
      order.sort(function (a, b) {
        var da = co.sources[a].date || '', db = co.sources[b].date || '';
        return sourcesSort === 'asc' ? (da < db ? -1 : 1) : (da > db ? -1 : 1);
      });
    }
    var rows = order.map(function (si) {
      var s = co.sources[si];
      var p = 'sources.' + si;
      return '<tr><td><select data-path="' + p + '.type" data-type="text">' +
        SOURCE_TYPES.map(function (t) {
          return '<option' + (s.type === t ? ' selected' : '') + '>' + t + '</option>';
        }).join('') + '</select></td>' +
        '<td>' + textInput(p + '.title', s.title, 'sr-row-name') + '</td>' +
        '<td><input type="date" data-path="' + p + '.date" data-type="text" value="' + esc(s.date) + '"></td>' +
        '<td>' + textInput(p + '.url', s.url) +
        (s.url ? ' <a href="' + esc(s.url) + '" target="_blank" rel="noopener">open</a>' : '') + '</td>' +
        '<td>' + textInput(p + '.note', s.note) + '</td>' +
        '<td><button type="button" class="sr-mini" data-action="del-source" data-index="' + si +
        '" title="Remove source">×</button></td></tr>';
    }).join('');
    return sectionShell('sources', '2. Sources',
      subShell('Source log', 'Everything you read for this company, in one place.',
        '<div class="sr-table-wrap"><table><thead><tr><th>Type</th><th>Title</th>' +
        '<th class="sr-sortable" data-action="sort-sources" title="Sort by date">Date ' +
        (sourcesSort === 'asc' ? '↑' : sourcesSort === 'desc' ? '↓' : '↕') + '</th>' +
        '<th>URL</th><th>Note</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<button type="button" class="sr-btn" data-action="add-source">+ Add source</button>' +
        notesBox('sourcesNotes', co.sourcesNotes)));
  }

  // ------------------------------------------------------------------
  // 3. Financials
  // ------------------------------------------------------------------
  function statementHtml(co, stmt) {
    var f = co.financials;
    var gp = stmt.id === 'income' ? C.grossProfitSeries(f.income) : null;
    var rows = stmt.rows.map(function (row) {
      var opts = {};
      if (row[0] === 'grossProfit' && gp) {
        opts.placeholders = gp.values.map(function (v, i) { return gp.auto[i] ? v : null; });
        opts.autoCells = gp.auto;
        opts.suffix = ' <span class="sr-note">(blank = Revenue − Cost of Revenue)</span>';
      }
      return gridRow(row[1], 'financials.' + stmt.id + '.' + row[0], f[stmt.id][row[0]], opts);
    }).join('');
    var custom = f.customRows[stmt.id].map(function (r, ri) {
      return '<tr><td>' + textInput('financials.customRows.' + stmt.id + '.' + ri + '.label',
        r.label, 'sr-row-name') +
        ' <button type="button" class="sr-mini" data-action="del-custom-row" data-stmt="' + stmt.id +
        '" data-index="' + ri + '" title="Remove line item">×</button></td>' +
        f.customValues[r.key].map(function (v, i) {
          return '<td>' + numInput('financials.customValues.' + r.key + '.' + i, v) + '</td>';
        }).join('') + '</tr>';
    }).join('');
    return subShell(stmt.title, null,
      '<div class="sr-table-wrap"><table><thead><tr><th>USD ' + esc(co.units) + '</th>' +
      yearHeaders(co, true) + '</tr></thead><tbody>' + rows + custom + '</tbody></table></div>' +
      '<button type="button" class="sr-btn" data-action="add-custom-row" data-stmt="' + stmt.id +
      '">+ Add line item</button>' +
      notesBox('financials.notes.' + stmt.id, f.notes[stmt.id]));
  }

  function sectionFinancials(co) {
    var f = co.financials;
    var toolbar = '<div class="sr-topbar-row">' +
      '<span class="sr-field"><span class="label">Units</span>' +
      '<select data-path="units" data-type="text" data-structural="1">' +
      ['thousands', 'millions', 'billions'].map(function (u) {
        return '<option' + (co.units === u ? ' selected' : '') + '>' + u + '</option>';
      }).join('') + '</select></span>' +
      '<button type="button" class="sr-btn" data-action="add-year-before">+ Earlier year</button>' +
      '<button type="button" class="sr-btn" data-action="add-year-after">+ Later year</button>' +
      '<span class="sr-note">' + co.years.length + ' of ' + MAX_YEARS + ' years. ' +
      'Cash-flow outflows (CapEx, repurchases, dividends, acquisitions) are entered as positive amounts. ' +
      'Diluted shares in the same units as the financials.</span></div>';

    var market = subShell('Market data (manual)', 'Share price you look up yourself — nothing is fetched.',
      '<span class="sr-field"><span class="label">Share price (USD)</span>' +
      numInput('financials.market.sharePrice', f.market.sharePrice) + '</span>' +
      '<span class="sr-field"><span class="label">Price date</span>' +
      '<input type="date" data-path="financials.market.priceDate" data-type="text" value="' +
      esc(f.market.priceDate) + '"></span>' +
      '<div id="sr-market-computed">' + marketComputedHtml(co) + '</div>' +
      notesBox('financials.notes.market', f.notes.market));

    var addBackRows = f.nonGaap.addBacks.map(function (r, ri) {
      return '<tr><td>' + textInput('financials.nonGaap.addBacks.' + ri + '.name', r.name, 'sr-row-name') +
        ' <button type="button" class="sr-mini" data-action="del-addback" data-index="' + ri +
        '" title="Remove add-back">×</button></td>' +
        r.values.map(function (v, i) {
          return '<td>' + numInput('financials.nonGaap.addBacks.' + ri + '.values.' + i, v) + '</td>';
        }).join('') + '</tr>';
    }).join('');
    var nonGaap = subShell('Non-GAAP', null,
      '<div class="sr-table-wrap"><table><thead><tr><th>USD ' + esc(co.units) + '</th>' +
      yearHeaders(co, false) + '</tr></thead><tbody>' +
      gridRow('Non-GAAP Operating Income', 'financials.nonGaap.opIncome', f.nonGaap.opIncome) +
      gridRow('Non-GAAP Net Income', 'financials.nonGaap.netIncome', f.nonGaap.netIncome) +
      '</tbody></table></div>' +
      '<p class="sr-note">Add-backs (what is added back to GAAP income):</p>' +
      '<div class="sr-table-wrap"><table><thead><tr><th>Add-back</th>' + yearHeaders(co, false) +
      '</tr></thead><tbody>' + addBackRows + '</tbody></table></div>' +
      '<button type="button" class="sr-btn" data-action="add-addback">+ Add add-back</button>' +
      '<div id="sr-addbacks-computed">' + addBacksComputedHtml(co) + '</div>' +
      notesBox('financials.notes.nonGaap', f.notes.nonGaap));

    var q = f.quarterly;
    var qHead = '<tr><th></th>' + q.periods.map(function (p, i) {
      return '<th>' + textInput('financials.quarterly.periods.' + i, p) +
        ' <button type="button" class="sr-mini" data-action="del-quarter" data-index="' + i +
        '" title="Remove quarter">×</button></th>';
    }).join('') + '</tr>';
    var quarterly = subShell('Quarterly (for TTM)', 'Optional. Latest 4 quarters are summed into TTM below.',
      '<div class="sr-table-wrap"><table><thead>' + qHead + '</thead><tbody>' +
      gridRow('Revenue', 'financials.quarterly.revenue', q.revenue) +
      gridRow('Net Income', 'financials.quarterly.netIncome', q.netIncome) +
      gridRow('Operating Cash Flow', 'financials.quarterly.ocf', q.ocf) +
      gridRow('Capital Expenditures', 'financials.quarterly.capex', q.capex) +
      '</tbody></table></div>' +
      '<button type="button" class="sr-btn" data-action="add-quarter">+ Add quarter</button>' +
      '<div id="sr-ttm-computed">' + ttmComputedHtml(co) + '</div>' +
      notesBox('financials.notes.quarterly', f.notes.quarterly));

    return sectionShell('financials', '3. Financials',
      hint('10-K/10-Q Item 8 financial statements; Non-GAAP from 8-K Exhibit 99.1 reconciliation') +
      toolbar +
      STATEMENTS.map(function (stmt) { return statementHtml(co, stmt); }).join('') +
      market + nonGaap + quarterly);
  }
  function marketComputedHtml(co) {
    var fin = finOf(co), i = C.latestIndex(fin);
    var mc = C.metricByKey('marketCap').compute(fin, i);
    return '<p>Market Cap = Price × Diluted Shares (' + co.years[i] + '): <strong>' +
      C.fmtDollars(mc.value) + '</strong>' + infoBtn('marketCap', co.id, i) + '</p>';
  }
  function addBacksComputedHtml(co) {
    var rows = co.financials.nonGaap.addBacks;
    if (!rows.length) return '';
    var totals = co.years.map(function (_, i) {
      var sum = 0, any = false;
      rows.forEach(function (r) {
        var v = C.at(r.values, i);
        if (v !== null) { sum += v; any = true; }
      });
      return any ? sum : null;
    });
    return '<div class="sr-table-wrap"><table><thead><tr><th>Total add-backs</th>' +
      yearHeaders(co, false) + '</tr></thead><tbody><tr><td></td>' +
      totals.map(function (t) { return '<td class="sr-num sr-computed">' + C.fmtNum(t) + '</td>'; }).join('') +
      '</tr></tbody></table></div>';
  }
  function ttmComputedHtml(co) {
    var t = C.ttm(co.financials.quarterly);
    function cell(label, v) {
      return '<span class="sr-field"><span class="label">' + label + '</span>' +
        '<strong>' + C.fmtNum(v) + '</strong></span>';
    }
    return '<p class="sr-note">TTM (latest 4 quarters, USD ' + esc(co.units) + '):</p>' +
      cell('Revenue', t.revenue) + cell('Net Income', t.netIncome) +
      cell('Operating Cash Flow', t.ocf) + cell('CapEx', t.capex) +
      cell('Free Cash Flow', t.fcf);
  }

  // ------------------------------------------------------------------
  // 4. Analysis (read-only, auto-calculated)
  // ------------------------------------------------------------------
  function metricCell(co, metric, result, yearIdx) {
    var text = C.fmtMetric(metric, result.value);
    if (result.status === 'nm') {
      text = '<span title="Not meaningful: CAGR cannot be computed from a zero or negative start/end value.">n/m</span>';
    }
    if (result.fallback) text += ' <span class="sr-note">(FCF/Revenue)</span>';
    return '<td class="sr-num sr-computed">' + text + infoBtn(metric.key, co.id, yearIdx) + '</td>';
  }
  function analysisComputedHtml(co) {
    var fin = finOf(co), li = C.latestIndex(fin);
    var all = C.computeAll(fin, li);
    var html = '';

    // CAGR table: rows = series, columns = 5 / 10 / 15 years.
    var cagrRows = [
      ['Revenue', 'revCagr'], ['Gross Profit', 'gpCagr'],
      ['Operating Income', 'opCagr'], ['Net Income', 'niCagr'],
      ['Operating Cash Flow', 'ocfCagr'], ['Free Cash Flow', 'fcfCagr']
    ];
    html += '<h3>CAGR</h3><p class="sr-note">Compound annual growth rate: (End / Start)^(1/N) − 1, ' +
      'ending at the latest year (' + co.years[li] + '). “n/m” = not meaningful (start or end ≤ 0); ' +
      '“—” = not enough years entered.</p>' +
      '<div class="sr-table-wrap"><table><thead><tr><th></th><th class="sr-num">5 years</th>' +
      '<th class="sr-num">10 years</th><th class="sr-num">15 years</th></tr></thead><tbody>' +
      cagrRows.map(function (r) {
        return '<tr><td>' + r[0] + '</td>' + [5, 10, 15].map(function (n) {
          var m = C.metricByKey(r[1] + n);
          return metricCell(co, m, all[m.key], li);
        }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>';

    // Common-size tables with monochrome shading.
    // Common-size cell styling (her call 2026-12-16): positive values
    // get white shading scaled by size; negative values get red text
    // and no shading, so a big loss no longer looks brighter than a
    // small profit.
    function shade(v) {
      if (v === null) return '';
      if (v < 0) return ' style="color:#e5534b"';
      var a = Math.min(0.38, v * 0.55);
      return ' style="background:rgba(255,255,255,' + a.toFixed(3) + ')"';
    }
    function commonSizeTable(title, rows, denominator, customStmt) {
      var allRows = rows.slice();
      co.financials.customRows[customStmt].forEach(function (r) {
        allRows.push([r.key, r.label || '(custom)', true]);
      });
      var body = allRows.map(function (row) {
        var values = row[2] ? co.financials.customValues[row[0]]
          : co.financials[customStmt][row[0]];
        if (row[0] === 'grossProfit') values = C.grossProfitSeries(fin.income).values;
        var pct = C.commonSizeSeries(values, denominator);
        return '<tr><td>' + esc(row[1]) + '</td>' + pct.map(function (v) {
          return '<td class="sr-num sr-computed"' + shade(v) + '>' + C.fmtPct(v) + '</td>';
        }).join('') + '</tr>';
      }).join('');
      return '<h3>' + title + '</h3><div class="sr-table-wrap"><table><thead><tr><th></th>' +
        yearHeaders(co, false) + '</tr></thead><tbody>' + body + '</tbody></table></div>';
    }
    html += '<p class="sr-note">Common-size: each line as % of the denominator. ' +
      'Darker shading = larger share.</p>' +
      // Diluted shares is a share count, not a money line — "% of
      // revenue" for it is meaningless, so it stays out of this table.
      commonSizeTable('Income statement (% of revenue)',
        INCOME_ROWS.filter(function (r) { return r[0] !== 'dilutedShares'; }),
        fin.income.revenue, 'income') +
      commonSizeTable('Balance sheet (% of total assets)', BALANCE_ROWS, fin.balance.totalAssets, 'balance');

    // Margins history + ratios history (click a number for formula/inputs).
    function historyTable(title, metricKeys) {
      var body = metricKeys.map(function (key) {
        var m = C.metricByKey(key);
        return '<tr><td>' + esc(m.label) + infoBtn(key, co.id, li) + '</td>' +
          co.years.map(function (_, i) {
            var r = m.compute(fin, i);
            return '<td class="sr-num sr-computed" data-action="info" data-metric="' + key +
              '" data-company="' + co.id + '" data-year="' + i +
              '" title="Click for formula and inputs" style="cursor:pointer">' +
              C.fmtMetric(m, r.value) + (r.fallback ? ' *' : '') + '</td>';
          }).join('') + '</tr>';
      }).join('');
      return '<h3>' + title + '</h3><div class="sr-table-wrap"><table><thead><tr><th></th>' +
        yearHeaders(co, false) + '</tr></thead><tbody>' + body + '</tbody></table></div>';
    }
    html += historyTable('Margins', ['grossMargin', 'operatingMargin', 'netMargin',
      'fcfMargin', 'nonGaapOperatingMargin']) +
      '<p class="sr-note">* FCF Conversion falls back to FCF / Revenue when Net Income ≤ 0.</p>' +
      historyTable('Returns', ['roe', 'roa', 'roic']) +
      historyTable('Debt', ['debtEquity', 'netDebt', 'currentRatio', 'interestCoverage']) +
      historyTable('Efficiency', ['assetTurnover', 'rdPct', 'smPct']) +
      historyTable('Cash', ['fcf', 'fcfConversion']);

    // Valuation: latest year only (share price is a point-in-time input).
    var valKeys = ['marketCap', 'ps', 'pe', 'pfcf', 'ev', 'evSales'];
    html += '<h3>Valuation (latest year, ' + co.years[li] + ')</h3>' +
      '<div class="sr-table-wrap"><table><tbody>' + valKeys.map(function (key) {
        var m = C.metricByKey(key);
        return '<tr><td>' + esc(m.label) + '</td>' + metricCell(co, m, all[key], li) + '</tr>';
      }).join('') + '</tbody></table></div>' +
      '<p class="sr-note">Click any number (or its ⓘ) for the formula and the exact inputs used.</p>';
    return html;
  }
  function sectionAnalysis(co) {
    return sectionShell('analysis', '4. Analysis',
      hint('All auto-calculated from Section 3 — read-only. Blank inputs show as “—”.') +
      '<div id="sr-analysis-computed">' + analysisComputedHtml(co) + '</div>' +
      '<p class="sr-note">Expense mix (% of revenue)</p>' +
      '<canvas class="sr-chart" id="sr-chart-expense-mix"></canvas>' +
      '<p class="sr-note">Margins over years</p>' +
      '<canvas class="sr-chart" id="sr-chart-margins"></canvas>' +
      notesBox('analysisNotes', co.analysisNotes));
  }

  // ------------------------------------------------------------------
  // 5. Red Flags
  // ------------------------------------------------------------------
  function redFlagChecks(co) {
    var fin = finOf(co), li = C.latestIndex(fin);
    var all = C.computeAll(fin, li);
    var th = state.thresholds;
    var ocf = C.ocfVsNiCheck(fin, li);
    return [
      { label: 'Related-party transactions found', status: C.checkboxLight(co.redFlags.relatedParty.found),
        valueText: co.redFlags.relatedParty.found ? 'found in filings' : 'not found' },
      { label: 'Conflicts of interest found', status: C.checkboxLight(co.redFlags.conflicts.found),
        valueText: co.redFlags.conflicts.found ? 'found' : 'not found' },
      { label: 'Adjusted gap (Non-GAAP − GAAP, % of revenue)',
        status: C.traffic(all.adjGap.value, th.adjGapYellow, th.adjGapRed),
        valueText: C.fmtPct(all.adjGap.value), metric: 'adjGap' },
      { label: 'Stock-Based Compensation / Revenue',
        status: C.traffic(all.sbcPct.value, th.sbcYellow, th.sbcRed),
        valueText: C.fmtPct(all.sbcPct.value), metric: 'sbcPct' },
      { label: 'Share dilution (YoY)',
        status: C.traffic(all.dilution.value, th.dilutionYellow, th.dilutionRed),
        valueText: C.fmtPct(all.dilution.value), metric: 'dilution' },
      { label: 'Operating Cash Flow vs Net Income',
        status: ocf.status,
        valueText: 'NI ' + C.fmtPctSigned(ocf.niGrowth) + ' YoY, OCF ' + C.fmtPctSigned(ocf.ocfGrowth) + ' YoY' }
    ];
  }
  function redFlagsComputedHtml(co) {
    var li = C.latestIndex(finOf(co));
    return redFlagChecks(co).map(function (chk) {
      return '<p class="sr-check">' + lightHtml(chk.status) + esc(chk.label) +
        ': <span class="sr-check-value">' + esc(chk.valueText) + '</span>' +
        (chk.metric ? infoBtn(chk.metric, co.id, li) : '') + '</p>';
    }).join('') +
      '<p class="sr-note">Grey light = not enough data entered yet.</p>';
  }
  function sectionRedFlags(co) {
    var rf = co.redFlags, th = state.thresholds;
    function thresholdInput(key, label) {
      return '<span class="sr-field"><span class="label">' + label + '</span>' +
        '<input type="text" inputmode="decimal" data-scope="state" data-path="thresholds.' + key +
        '" data-type="pct" value="' + (th[key] * 100) + '"> %</span>';
    }
    return sectionShell('redflags', '5. Red Flags',
      subShell('Related-Party Transactions', '10-K notes → Related party transactions; DEF 14A',
        '<label><input type="checkbox" data-path="redFlags.relatedParty.found" data-type="checkbox"' +
        (rf.relatedParty.found ? ' checked' : '') + '> Found in filings</label>' +
        notesBox('redFlags.relatedParty.notes', rf.relatedParty.notes)) +
      subShell('Management Compensation', 'DEF 14A → Summary Compensation Table',
        '<span class="sr-field"><span class="label">CEO total pay (USD)</span>' +
        numInput('redFlags.comp.ceoPay', rf.comp.ceoPay) + '</span>' +
        '<span class="sr-field"><span class="label">% in stock</span>' +
        numInput('redFlags.comp.pctStock', rf.comp.pctStock) + '</span>' +
        '<div id="sr-comp-computed">' + compComputedHtml(co) + '</div>' +
        notesBox('redFlags.comp.notes', rf.comp.notes)) +
      subShell('Conflicts of Interest', 'DEF 14A; 10-K risk factors',
        '<label><input type="checkbox" data-path="redFlags.conflicts.found" data-type="checkbox"' +
        (rf.conflicts.found ? ' checked' : '') + '> Found</label>' +
        notesBox('redFlags.conflicts.notes', rf.conflicts.notes)) +
      subShell('Accounting Shenanigans',
        'What is added back in adjusted (Non-GAAP) income — 8-K Exhibit 99.1 reconciliation',
        '<div id="sr-redflags-computed">' + redFlagsComputedHtml(co) + '</div>' +
        '<p class="sr-note">Add-backs, latest year (USD ' + esc(co.units) + ')</p>' +
        '<canvas class="sr-chart" id="sr-chart-addbacks"></canvas>' +
        notesBox('redFlags.shenanigansNotes', rf.shenanigansNotes)) +
      '<div class="sr-settings"><h3>Thresholds</h3>' +
      '<p class="sr-note">Yellow above the first number, red above the second. Applies to every company.</p>' +
      thresholdInput('adjGapYellow', 'Adjusted gap — yellow') +
      thresholdInput('adjGapRed', 'Adjusted gap — red') +
      thresholdInput('sbcYellow', 'SBC / Revenue — yellow') +
      thresholdInput('sbcRed', 'SBC / Revenue — red') +
      thresholdInput('dilutionYellow', 'Dilution — yellow') +
      thresholdInput('dilutionRed', 'Dilution — red') +
      '</div>');
  }
  function compComputedHtml(co) {
    var fin = finOf(co), li = C.latestIndex(fin);
    var r = C.metricByKey('ceoPayRatio').compute(fin, li);
    return '<p>CEO pay / Net Income (' + co.years[li] + '): <strong>' + C.fmtPct(r.value) +
      '</strong>' + infoBtn('ceoPayRatio', co.id, li) + '</p>';
  }

  // ------------------------------------------------------------------
  // 6. SWOT
  // ------------------------------------------------------------------
  function bulletList(path, items, addAction) {
    return '<ul class="sr-bullets">' + items.map(function (item, i) {
      return '<li>' + textInput(path + '.' + i, item) +
        '<button type="button" class="sr-mini" data-action="del-bullet" data-path="' + path +
        '" data-index="' + i + '" title="Remove">×</button></li>';
    }).join('') + '</ul>' +
      '<button type="button" class="sr-btn" data-action="' + addAction + '" data-path="' + path +
      '">+ Add</button>';
  }
  function sectionSwot(co) {
    var quads = [
      ['strengths', 'Strengths'], ['weaknesses', 'Weaknesses'],
      ['opportunities', 'Opportunities'], ['threats', 'Threats']
    ];
    return sectionShell('swot', '6. SWOT',
      hint('Note-taking framework — your words, no formulas.') +
      '<div class="sr-swot-grid">' + quads.map(function (q) {
        return '<div class="sr-swot-cell"><h3>' + q[1] + '</h3>' +
          bulletList('swot.' + q[0], co.swot[q[0]], 'add-bullet') +
          notesBox('swot.notes.' + q[0], co.swot.notes[q[0]]) + '</div>';
      }).join('') + '</div>');
  }

  // ------------------------------------------------------------------
  // 7. Strategy
  // ------------------------------------------------------------------
  function sectionStrategy(co) {
    return sectionShell('strategy', '7. Strategy',
      subShell('Strategic Priorities', 'Investor presentation, CEO letter, earnings call',
        bulletList('strategy.priorities', co.strategy.priorities, 'add-bullet') +
        notesBox('strategy.prioritiesNotes', co.strategy.prioritiesNotes)) +
      subShell('Where It Is Investing', 'Auto-charted from R&D, CapEx, and Acquisitions in Section 3.',
        '<p class="sr-note">Dollars (USD ' + esc(co.units) + ')</p>' +
        '<canvas class="sr-chart" id="sr-chart-investing-usd"></canvas>' +
        '<p class="sr-note">% of revenue</p>' +
        '<canvas class="sr-chart" id="sr-chart-investing-pct"></canvas>' +
        notesBox('strategy.investingNotes', co.strategy.investingNotes)));
  }

  // ------------------------------------------------------------------
  // 8. Thesis
  // ------------------------------------------------------------------
  function sectionThesis(co) {
    var t = co.thesis;
    var overdue = t.reviewDate && t.reviewDate < todayStr();
    return sectionShell('thesis', '8. Thesis',
      (overdue ? '<p class="sr-banner">Review date (' + esc(t.reviewDate) +
        ') has passed — re-check this thesis.</p>' : '') +
      '<label class="sr-notes-label">One-sentence investment thesis</label>' +
      '<textarea data-path="thesis.sentence" data-type="text" rows="2">' + esc(t.sentence) + '</textarea>' +
      '<div class="sr-topbar-row">' +
      '<span class="sr-field"><span class="label">Buy date</span>' +
      '<input type="date" data-path="thesis.buyDate" data-type="text" value="' + esc(t.buyDate) + '"></span>' +
      '<span class="sr-field"><span class="label">Review date</span>' +
      '<input type="date" data-path="thesis.reviewDate" data-type="text" value="' + esc(t.reviewDate) + '"></span>' +
      '</div>' +
      '<label class="sr-notes-label">What would make me sell</label>' +
      '<textarea data-path="thesis.sellTriggers" data-type="text" rows="2">' + esc(t.sellTriggers) + '</textarea>' +
      notesBox('thesis.notes', t.notes));
  }

  // ------------------------------------------------------------------
  // Charts (Chart.js, monochrome). Every chart is rebuilt from state;
  // instances are tracked by canvas id and destroyed before reuse.
  // If the CDN failed to load, charts are skipped silently and the
  // tables still carry all the numbers.
  // ------------------------------------------------------------------
  var charts = {};
  function destroyAllCharts() {
    Object.keys(charts).forEach(function (id) {
      try { charts[id].destroy(); } catch (e) { /* already gone */ }
    });
    charts = {};
  }
  function makeChart(id, config) {
    var canvas = $(id);
    if (!canvas || typeof window.Chart === 'undefined') return;
    if (charts[id]) { try { charts[id].destroy(); } catch (e) { /* ignore */ } }
    // Chart.js (responsive + maintainAspectRatio:false) sizes the
    // canvas to its parent. A bare canvas in a plain section div
    // makes the parent grow with the canvas — a feedback loop that
    // stretches the chart many screens tall. Wrap every canvas in a
    // fixed-height relative container so it has a stable box to fill.
    if (!canvas.parentNode.classList.contains('sr-chart-wrap')) {
      var wrap = document.createElement('div');
      wrap.className = 'sr-chart-wrap' +
        (canvas.classList.contains('sr-chart-tall') ? ' sr-chart-wrap-tall' : '') +
        (canvas.classList.contains('sr-chart-small') ? ' sr-chart-wrap-small' : '');
      canvas.parentNode.insertBefore(wrap, canvas);
      wrap.appendChild(canvas);
    }
    config.options = config.options || {};
    config.options.responsive = true;
    config.options.maintainAspectRatio = false;
    config.options.plugins = config.options.plugins || {};
    config.options.plugins.legend = Object.assign(
      { labels: { color: '#aaa', boxWidth: 12 } }, config.options.plugins.legend || {});
    charts[id] = new window.Chart(canvas, config);
  }
  function axisOpts(pctAxis) {
    var tick = { color: '#888' };
    if (pctAxis) tick.callback = function (v) { return v + '%'; };
    return {
      x: { ticks: { color: '#888' }, grid: { color: '#222' } },
      y: { ticks: tick, grid: { color: '#222' } }
    };
  }
  function stackedMixDatasets(rows, nYears) {
    var mix = C.mixShares(rows, nYears);
    return rows.map(function (r, ri) {
      return {
        label: r.name || '(unnamed)',
        data: mix.shares[ri].map(function (v) { return v === null ? null : v * 100; }),
        backgroundColor: GREYS[ri % GREYS.length], borderColor: '#000', borderWidth: 1
      };
    });
  }
  function drawResearchCharts(co) {
    var fin = finOf(co);
    makeChart('sr-chart-segments', {
      type: 'bar',
      data: { labels: co.years, datasets: stackedMixDatasets(co.knowing.segments, co.years.length) },
      options: { scales: Object.assign(axisOpts(true), {}), plugins: {} }
    });
    if (charts['sr-chart-segments']) {
      charts['sr-chart-segments'].options.scales.x.stacked = true;
      charts['sr-chart-segments'].options.scales.y.stacked = true;
      charts['sr-chart-segments'].options.scales.y.max = 100;
      charts['sr-chart-segments'].update();
    }
    // Geography donut: latest year with any entered region value.
    var geoMix = C.mixShares(co.knowing.geography, co.years.length);
    var geoIdx = co.years.length - 1;
    while (geoIdx > 0 && geoMix.totals[geoIdx] === null) geoIdx--;
    makeChart('sr-chart-geo-donut', {
      type: 'doughnut',
      data: {
        labels: co.knowing.geography.map(function (r) { return r.name || '(unnamed)'; }),
        datasets: [{
          data: co.knowing.geography.map(function (r) { return C.at(r.values, geoIdx); }),
          backgroundColor: GREYS, borderColor: '#000', borderWidth: 1
        }]
      },
      options: {}
    });
    makeChart('sr-chart-geo-stack', {
      type: 'bar',
      data: { labels: co.years, datasets: stackedMixDatasets(co.knowing.geography, co.years.length) },
      options: { scales: { x: { stacked: true, ticks: { color: '#888' }, grid: { color: '#222' } },
        y: { stacked: true, max: 100, ticks: { color: '#888', callback: function (v) { return v + '%'; } },
          grid: { color: '#222' } } } }
    });
    co.knowing.kpis.rows.forEach(function (r, ri) {
      makeChart('sr-chart-kpi-' + ri, {
        type: 'line',
        data: { labels: co.knowing.kpis.periods, datasets: [{
          label: r.name || 'KPI', data: r.values, borderColor: '#fff',
          backgroundColor: '#fff', spanGaps: true, tension: 0.1
        }] },
        options: { scales: axisOpts(false), plugins: { legend: { display: false } } }
      });
    });
    // Expense mix: COGS / R&D / S&M / G&A as % of revenue, stacked.
    var expenseRows = [['costOfRevenue', 'Cost of Revenue'], ['rd', 'R&D'],
      ['sm', 'Sales & Marketing'], ['ga', 'G&A']];
    makeChart('sr-chart-expense-mix', {
      type: 'bar',
      data: { labels: co.years, datasets: expenseRows.map(function (row, ri) {
        return {
          label: row[1],
          data: C.commonSizeSeries(fin.income[row[0]], fin.income.revenue)
            .map(function (v) { return v === null ? null : v * 100; }),
          backgroundColor: GREYS[ri % GREYS.length], borderColor: '#000', borderWidth: 1
        };
      }) },
      options: { scales: { x: { stacked: true, ticks: { color: '#888' }, grid: { color: '#222' } },
        y: { stacked: true, ticks: { color: '#888', callback: function (v) { return v + '%'; } },
          grid: { color: '#222' } } } }
    });
    var m = C.marginSeries(fin);
    var marginLines = [['gross', 'Gross'], ['operating', 'Operating'], ['net', 'Net'],
      ['fcf', 'FCF'], ['nonGaapOperating', 'Non-GAAP operating']];
    makeChart('sr-chart-margins', {
      type: 'line',
      data: { labels: co.years, datasets: marginLines.map(function (line, li) {
        return {
          label: line[1],
          data: m[line[0]].map(function (v) { return v === null ? null : v * 100; }),
          borderColor: GREYS[li % GREYS.length], backgroundColor: GREYS[li % GREYS.length],
          borderDash: li >= 3 ? [6, 4] : [], spanGaps: true, tension: 0.1
        };
      }) },
      options: { scales: axisOpts(true) }
    });
    // Add-backs bar, latest year.
    var li = C.latestIndex(fin);
    makeChart('sr-chart-addbacks', {
      type: 'bar',
      data: {
        labels: co.financials.nonGaap.addBacks.map(function (r) { return r.name || '(unnamed)'; }),
        datasets: [{
          label: 'Add-backs ' + co.years[li],
          data: co.financials.nonGaap.addBacks.map(function (r) { return C.at(r.values, li); }),
          backgroundColor: '#bbb', borderColor: '#bbb'
        }]
      },
      options: { indexAxis: 'y', scales: axisOpts(false), plugins: { legend: { display: false } } }
    });
    // Strategy investing: dollars and % of revenue.
    var investRows = [
      { label: 'R&D', values: fin.income.rd },
      { label: 'CapEx', values: fin.cashflow.capex },
      { label: 'Acquisitions', values: fin.cashflow.acquisitions }
    ];
    makeChart('sr-chart-investing-usd', {
      type: 'bar',
      data: { labels: co.years, datasets: investRows.map(function (row, ri) {
        return { label: row.label, data: row.values,
          backgroundColor: GREYS[ri % GREYS.length], borderColor: '#000', borderWidth: 1 };
      }) },
      options: { scales: axisOpts(false) }
    });
    makeChart('sr-chart-investing-pct', {
      type: 'bar',
      data: { labels: co.years, datasets: investRows.map(function (row, ri) {
        return { label: row.label,
          data: C.commonSizeSeries(row.values, fin.income.revenue)
            .map(function (v) { return v === null ? null : v * 100; }),
          backgroundColor: GREYS[ri % GREYS.length], borderColor: '#000', borderWidth: 1 };
      }) },
      options: { scales: axisOpts(true) }
    });
  }

  // ------------------------------------------------------------------
  // Compare mode
  // ------------------------------------------------------------------
  function compareMetricValues(companies) {
    // Returns { companyId: { metricKey: result } } at each company's
    // latest year, plus radar component values.
    var out = {};
    companies.forEach(function (co) {
      var fin = finOf(co), li = C.latestIndex(fin);
      out[co.id] = { all: C.computeAll(fin, li), latestIdx: li, fin: fin };
    });
    return out;
  }
  function renderCompare() {
    var companies = compareCompanies();
    if (companies.length < 2) {
      return '<p class="sr-note">Pick 2 or 3 companies with the “compare” checkboxes above to see them side by side.</p>';
    }
    var vals = compareMetricValues(companies);
    var head = '<tr><th>Metric</th>' + companies.map(function (co) {
      return '<th class="sr-num">' + esc(co.ticker) + '<br><span class="sr-note">' +
        esc(co.name) + '</span></th>';
    }).join('') + '</tr>';

    var groups = [];
    C.METRICS.forEach(function (m) {
      if (groups.indexOf(m.group) < 0) groups.push(m.group);
    });
    var rows = groups.map(function (group) {
      var groupRows = C.METRICS.filter(function (m) { return m.group === group; })
        .map(function (m) {
          var cells = companies.map(function (co) {
            return { co: co, result: vals[co.id].all[m.key] };
          });
          // Highlight the better value(s): best per the metric's
          // direction; no highlight when direction is null, when fewer
          // than two values exist, or when all values tie.
          var present = cells.map(function (c) { return c.result.value; })
            .filter(function (v) { return v !== null; });
          var best = null;
          if (m.better && present.length >= 2) {
            var candidate = m.better === 'high'
              ? Math.max.apply(null, present) : Math.min.apply(null, present);
            if (!present.every(function (v) { return v === candidate; })) best = candidate;
          }
          return '<tr><td>' + esc(m.label) + '</td>' + cells.map(function (c) {
            var text = C.fmtMetric(m, c.result.value);
            if (c.result.status === 'nm') text = 'n/m';
            if (c.result.fallback) text += ' *';
            var cls = 'sr-num sr-computed' +
              (best !== null && c.result.value === best ? ' sr-better' : '');
            return '<td class="' + cls + '">' + text +
              infoBtn(m.key, c.co.id, vals[c.co.id].latestIdx) + '</td>';
          }).join('') + '</tr>';
        }).join('');
      return '<tr><td colspan="' + (companies.length + 1) + '"><strong>' + esc(group) +
        '</strong></td></tr>' + groupRows;
    }).join('');

    var metrics = sectionShell('cmp-metrics', 'Metrics (latest year each)',
      '<p class="sr-note">Green = better value for that metric (direction defined per metric in ' +
      'research-calc.js). * FCF Conversion falls back to FCF / Revenue when Net Income ≤ 0.</p>' +
      '<div class="sr-table-wrap"><table><thead>' + head + '</thead><tbody>' + rows +
      '</tbody></table></div>');

    var chartsHtml = sectionShell('cmp-charts', 'Charts',
      '<p class="sr-note">Latest-year margins (%)</p><canvas class="sr-chart" id="sr-cmp-margins"></canvas>' +
      '<p class="sr-note">CAGRs (%)</p><canvas class="sr-chart" id="sr-cmp-cagrs"></canvas>' +
      '<p class="sr-note">Returns &amp; cash conversion (%)</p><canvas class="sr-chart" id="sr-cmp-returns"></canvas>' +
      '<p class="sr-note">Ratios (x)</p><canvas class="sr-chart" id="sr-cmp-ratios"></canvas>' +
      '<p class="sr-note">Valuation multiples (x)</p><canvas class="sr-chart" id="sr-cmp-valuation"></canvas>' +
      '<label><input type="checkbox" data-action-change="index-toggle"' +
      (state.indexTo100 ? ' checked' : '') +
      '> Index revenue &amp; FCF to 100 at the first common year</label>' +
      '<p class="sr-note">Revenue over time</p><canvas class="sr-chart" id="sr-cmp-revenue"></canvas>' +
      '<p class="sr-note">Operating margin over time (%)</p><canvas class="sr-chart" id="sr-cmp-margin-lines"></canvas>' +
      '<p class="sr-note">Free cash flow over time</p><canvas class="sr-chart" id="sr-cmp-fcf-lines"></canvas>');

    var radar = sectionShell('cmp-radar', 'Radar',
      '<p class="sr-note" title="Each axis averages its components, scaled 0–100 relative to the ' +
      'companies compared (best = 100, worst = 0, tie = 50). Growth = revenue CAGR (longest of ' +
      '15/10/5y) + YoY revenue growth. Profitability = operating margin + ROE. Balance Sheet = ' +
      'Debt/Equity (lower better) + current ratio. Cash Generation = FCF margin + FCF conversion. ' +
      'Valuation = P/S (lower better). Missing components are excluded; an axis with no data is blank.">' +
      'Relative scores within this comparison only — hover for how each axis is scored.</p>' +
      '<canvas class="sr-chart sr-chart-tall" id="sr-cmp-radar"></canvas>' +
      '<div id="sr-radar-note">' + radarNoteHtml(companies, vals) + '</div>');

    var flagRows = companies.length ? redFlagChecks(companies[0]).map(function (chk, ri) {
      return '<tr><td>' + esc(chk.label) + '</td>' + companies.map(function (co) {
        var c = redFlagChecks(co)[ri];
        return '<td>' + lightHtml(c.status) + esc(c.valueText) + '</td>';
      }).join('') + '</tr>';
    }).join('') : '';
    var flags = sectionShell('cmp-redflags', 'Red Flags',
      '<div class="sr-table-wrap"><table><thead>' + head + '</thead><tbody>' + flagRows +
      '</tbody></table></div>');

    function bulletsHtml(items) {
      var filled = items.filter(function (s) { return s.trim(); });
      return filled.length
        ? '<ul>' + filled.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ul>'
        : '<p class="sr-note">—</p>';
    }
    var textCols = companies.map(function (co) {
      return '<div><h3>' + esc(co.ticker) + ' — ' + esc(co.name) + '</h3>' +
        '<p><strong>Thesis:</strong> ' + esc(co.thesis.sentence || '—') + '</p>' +
        '<p><strong>Buy:</strong> ' + esc(co.thesis.buyDate || '—') +
        ' · <strong>Review:</strong> ' + esc(co.thesis.reviewDate || '—') + '</p>' +
        '<p><strong>Would sell if:</strong> ' + esc(co.thesis.sellTriggers || '—') + '</p>' +
        '<p><strong>Strengths</strong></p>' + bulletsHtml(co.swot.strengths) +
        '<p><strong>Weaknesses</strong></p>' + bulletsHtml(co.swot.weaknesses) +
        '<p><strong>Opportunities</strong></p>' + bulletsHtml(co.swot.opportunities) +
        '<p><strong>Threats</strong></p>' + bulletsHtml(co.swot.threats) +
        '</div>';
    }).join('');
    var text = sectionShell('cmp-text', 'SWOT & Thesis',
      '<div class="sr-compare-text">' + textCols + '</div>');

    var notes = sectionShell('cmp-notes', 'Comparison Notes',
      '<textarea data-scope="state" data-path="compareNotes" data-type="text" rows="3">' +
      esc(state.compareNotes) + '</textarea>');

    return metrics + chartsHtml + radar + flags + text + notes;
  }
  function radarInputs(companies, vals) {
    return companies.map(function (co) {
      var all = vals[co.id].all, fin = vals[co.id].fin;
      return {
        revCagr: C.longestCagr(fin.income.revenue, fin.years).value,
        revGrowthYoY: all.revGrowthYoY.value,
        operatingMargin: all.operatingMargin.value,
        roe: all.roe.value,
        debtEquity: all.debtEquity.value,
        currentRatio: all.currentRatio.value,
        fcfMargin: all.fcfMargin.value,
        fcfConversion: all.fcfConversion.value,
        ps: all.ps.value
      };
    });
  }
  function radarNoteHtml(companies, vals) {
    var scores = C.radarScores(radarInputs(companies, vals));
    var missing = [];
    companies.forEach(function (co, ci) {
      C.RADAR_AXES.forEach(function (axis) {
        if (scores[ci][axis.key] === null) missing.push(co.ticker + ' ' + axis.label);
      });
    });
    return missing.length
      ? '<p class="sr-note">No data for: ' + esc(missing.join(', ')) + ' (axis left blank).</p>'
      : '';
  }
  function groupedBar(id, companies, vals, metricKeys, pct) {
    makeChart(id, {
      type: 'bar',
      data: {
        labels: metricKeys.map(function (k) { return C.metricByKey(k).label; }),
        datasets: companies.map(function (co, ci) {
          return {
            label: co.ticker,
            data: metricKeys.map(function (k) {
              var v = vals[co.id].all[k].value;
              return v === null ? null : (pct ? v * 100 : v);
            }),
            backgroundColor: COMPANY_COLORS[ci % COMPANY_COLORS.length],
            borderColor: COMPANY_COLORS[ci % COMPANY_COLORS.length]
          };
        })
      },
      options: { scales: axisOpts(pct) }
    });
  }
  function drawCompareCharts() {
    var companies = compareCompanies();
    if (companies.length < 2) return;
    var vals = compareMetricValues(companies);
    groupedBar('sr-cmp-margins', companies, vals,
      ['grossMargin', 'operatingMargin', 'netMargin', 'fcfMargin', 'nonGaapOperatingMargin'], true);
    groupedBar('sr-cmp-cagrs', companies, vals,
      ['revCagr5', 'revCagr10', 'revCagr15', 'niCagr5', 'fcfCagr5'], true);
    groupedBar('sr-cmp-returns', companies, vals,
      ['roe', 'roa', 'roic', 'fcfConversion'], true);
    groupedBar('sr-cmp-ratios', companies, vals,
      ['debtEquity', 'currentRatio', 'interestCoverage', 'assetTurnover'], false);
    groupedBar('sr-cmp-valuation', companies, vals,
      ['ps', 'pe', 'pfcf', 'evSales'], false);

    // Time series aligned on the union of fiscal years.
    var allYears = [];
    companies.forEach(function (co) {
      co.years.forEach(function (y) { if (allYears.indexOf(y) < 0) allYears.push(y); });
    });
    allYears.sort(function (a, b) { return a - b; });
    function aligned(co, series) {
      return allYears.map(function (y) {
        var i = co.years.indexOf(y);
        return i < 0 ? null : C.at(series, i);
      });
    }
    function lineChart(id, pickSeries, pct) {
      var seriesList = companies.map(function (co) { return aligned(co, pickSeries(co)); });
      if (state.indexTo100 && !pct) {
        // Base = first year where every company has a value; fall back
        // to each series' own first value when there is no common year.
        var baseIdx = -1;
        for (var i = 0; i < allYears.length; i++) {
          if (seriesList.every(function (s) { return s[i] !== null && s[i] !== 0; })) {
            baseIdx = i; break;
          }
        }
        seriesList = seriesList.map(function (s) {
          if (baseIdx >= 0) return C.indexSeries(s, baseIdx);
          var first = s.findIndex(function (v) { return v !== null && v !== 0; });
          return first < 0 ? s : C.indexSeries(s, first);
        });
      }
      makeChart(id, {
        type: 'line',
        data: { labels: allYears, datasets: companies.map(function (co, ci) {
          return {
            label: co.ticker,
            data: seriesList[ci].map(function (v) {
              return v === null ? null : (pct ? v * 100 : v);
            }),
            borderColor: COMPANY_COLORS[ci % COMPANY_COLORS.length],
            backgroundColor: COMPANY_COLORS[ci % COMPANY_COLORS.length],
            borderDash: ci === 2 ? [6, 4] : [], spanGaps: true, tension: 0.1
          };
        }) },
        options: { scales: axisOpts(pct) }
      });
    }
    lineChart('sr-cmp-revenue', function (co) { return co.financials.income.revenue; }, false);
    lineChart('sr-cmp-margin-lines', function (co) {
      return C.marginSeries(finOf(co)).operating;
    }, true);
    lineChart('sr-cmp-fcf-lines', function (co) {
      return C.fcfSeries(co.financials.cashflow);
    }, false);

    var scores = C.radarScores(radarInputs(companies, vals));
    makeChart('sr-cmp-radar', {
      type: 'radar',
      data: {
        labels: C.RADAR_AXES.map(function (a) { return a.label; }),
        datasets: companies.map(function (co, ci) {
          return {
            label: co.ticker,
            data: C.RADAR_AXES.map(function (a) { return scores[ci][a.key]; }),
            borderColor: COMPANY_COLORS[ci % COMPANY_COLORS.length],
            backgroundColor: 'rgba(255,255,255,' + (ci === 0 ? 0.14 : ci === 1 ? 0.08 : 0.04) + ')',
            spanGaps: false
          };
        })
      },
      options: {
        scales: { r: {
          min: 0, max: 100,
          ticks: { color: '#888', backdropColor: 'transparent', stepSize: 25 },
          grid: { color: '#333' }, angleLines: { color: '#333' },
          pointLabels: { color: '#aaa' }
        } }
      }
    });
  }
  function drawCharts() {
    var root = $('view-research');
    if (!root || root.hidden) return;
    if (state.mode === 'compare') { drawCompareCharts(); return; }
    var co = activeCompany();
    if (co) drawResearchCharts(co);
  }

  // ------------------------------------------------------------------
  // Computed refresh after a value edit: update computed containers
  // in place (inputs and notes textareas are never rebuilt), then
  // redraw charts (debounced).
  // ------------------------------------------------------------------
  var chartTimer = null;
  function refreshComputed() {
    if (state.mode !== 'research') return;
    var co = activeCompany();
    if (!co) return;
    function setHtml(id, html) { var el = $(id); if (el) el.innerHTML = html; }
    setHtml('sr-segments-computed', mixComputedHtml(co, co.knowing.segments));
    setHtml('sr-geography-computed', mixComputedHtml(co, co.knowing.geography));
    setHtml('sr-revchars-computed', revCharsComputedHtml(co));
    setHtml('sr-kpi-computed', kpiComputedHtml(co));
    setHtml('sr-market-computed', marketComputedHtml(co));
    setHtml('sr-addbacks-computed', addBacksComputedHtml(co));
    setHtml('sr-ttm-computed', ttmComputedHtml(co));
    setHtml('sr-analysis-computed', analysisComputedHtml(co));
    setHtml('sr-redflags-computed', redFlagsComputedHtml(co));
    setHtml('sr-comp-computed', compComputedHtml(co));
    // Gross-profit auto placeholders track Revenue − COGS live.
    var gp = C.grossProfitSeries(co.financials.income);
    co.years.forEach(function (_, i) {
      var input = document.querySelector(
        '#view-research input[data-path="financials.income.grossProfit.' + i + '"]');
      if (input && document.activeElement !== input) {
        input.placeholder = gp.auto[i] ? C.fmtNum(gp.values[i]) : '';
        if (input.parentNode) input.parentNode.classList.toggle('sr-auto', !!gp.auto[i]);
      }
    });
    clearTimeout(chartTimer);
    chartTimer = setTimeout(drawCharts, 150);
  }

  // ------------------------------------------------------------------
  // Info popover: formula + actual inputs for one calculated number.
  // ------------------------------------------------------------------
  function showInfo(btn) {
    var metric = C.metricByKey(btn.getAttribute('data-metric'));
    var co = companyById(btn.getAttribute('data-company'));
    var yearIdx = Number(btn.getAttribute('data-year'));
    if (!metric || !co) return;
    var fin = finOf(co);
    var r = metric.compute(fin, yearIdx);
    var pop = $('sr-popover');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'sr-popover';
      pop.className = 'sr-popover';
      document.body.appendChild(pop);
    }
    function fmtInput(inp) {
      if (C.num(inp.value) === null) return '— (blank)';
      if (inp.kind === 'pct') return C.fmtPct(inp.value);
      if (inp.kind === 'dollars') return C.fmtDollars(inp.value);
      if (inp.kind === 'x') return C.fmtX(inp.value);
      return C.fmtNum(inp.value);
    }
    pop.innerHTML = '<div class="sr-pop-formula">' + esc(metric.label) + ' = ' +
      esc(C.fmtMetric(metric, r.value)) + (r.status === 'nm' ? ' (n/m)' : '') + '</div>' +
      '<div>' + esc(metric.formula) + '</div>' +
      '<table>' + (r.inputs || []).map(function (inp) {
        return '<tr><td>' + esc(inp.label) + '</td><td class="sr-num">' +
          esc(fmtInput(inp)) + '</td></tr>';
      }).join('') + '</table>' +
      (r.note ? '<p class="sr-pop-note">' + esc(r.note) + '</p>' : '') +
      '<p class="sr-pop-note">' + esc(co.ticker) + ' · ' +
      esc(String(co.years[yearIdx] || '')) + ' · USD ' + esc(co.units) + '</p>';
    pop.hidden = false;
    var rect = btn.getBoundingClientRect();
    pop.style.left = Math.min(rect.left, window.innerWidth - 380) + 'px';
    pop.style.top = Math.min(rect.bottom + 6, window.innerHeight - 240) + 'px';
  }
  function hideInfo() {
    var pop = $('sr-popover');
    if (pop) pop.hidden = true;
  }

  // ------------------------------------------------------------------
  // Export / Import
  // ------------------------------------------------------------------
  function downloadJson(filename, obj) {
    var blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function exportOne() {
    var co = activeCompany();
    if (!co) return;
    downloadJson('stock-research-' + co.ticker.toLowerCase() + '.json',
      { type: 'stock-research-company', version: 1, company: co });
  }
  function exportAll() {
    downloadJson('stock-research-all.json', {
      type: 'stock-research-all', version: 1,
      companies: state.companies, thresholds: state.thresholds,
      compareNotes: state.compareNotes
    });
  }
  function importJson(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var parsed;
      try { parsed = JSON.parse(String(reader.result)); }
      catch (e) { window.alert('Import failed: that file is not valid JSON.'); return; }
      if (!isObj(parsed)) { window.alert('Import failed: unexpected file shape.'); return; }
      if (Array.isArray(parsed.companies)) {
        if (!window.confirm('Replace ALL current Stock Research data with the ' +
          parsed.companies.length + ' companies in this file?')) return;
        state.companies = parsed.companies.map(ensureCompanyShape);
        if (isObj(parsed.thresholds)) {
          state.thresholds = Object.assign({}, C.DEFAULT_THRESHOLDS, parsed.thresholds);
        }
        state.compareNotes = str(parsed.compareNotes);
        state.activeCompanyId = state.companies.length ? state.companies[0].id : null;
        state.compareIds = state.companies.slice(0, 2).map(function (c) { return c.id; });
        save(true); renderResearch();
        return;
      }
      var single = isObj(parsed.company) ? parsed.company
        : (parsed.ticker && parsed.years ? parsed : null);
      if (!single) {
        window.alert('Import failed: no company or companies found in that file.');
        return;
      }
      var co = ensureCompanyShape(single);
      // If a company with this ticker already exists, ask whether to
      // merge into it instead of creating a duplicate.
      var existing = null;
      state.companies.forEach(function (c) {
        if (!existing && c.ticker.toLowerCase() === co.ticker.toLowerCase()) existing = c;
      });
      if (existing) {
        pendingImport = { existingId: existing.id, imported: co };
        renderResearch(true);
        return;
      }
      co.id = uid(); // never collide with an existing company
      state.companies.push(co);
      state.activeCompanyId = co.id;
      state.mode = 'research';
      importNotice = 'Imported ' + co.ticker + ' as a new company.';
      save(true); renderResearch();
    };
    reader.readAsText(file);
  }

  function renderImportModal() {
    var existing = null;
    state.companies.forEach(function (c) {
      if (c.id === pendingImport.existingId) existing = c;
    });
    var imp = pendingImport.imported;
    if (!existing) { pendingImport = null; return ''; }
    var unitsNote = imp.units !== existing.units
      ? '<p class="sr-note">The file is in ' + esc(imp.units) + '; values will be ' +
        'converted to this company’s units (' + esc(existing.units) + ') automatically.</p>'
      : '';
    return '<div class="sr-modal-overlay"><div class="sr-modal" role="dialog" aria-modal="true">' +
      '<h3>Import ' + esc(imp.ticker) + ' — ' + esc(imp.name) + '</h3>' +
      '<p>A company with ticker <strong>' + esc(existing.ticker) + '</strong> (' +
      esc(existing.name) + ') already exists. Merge the imported data into it, ' +
      'or add it as a separate company?</p>' + unitsNote +
      '<div class="sr-modal-actions">' +
      '<button type="button" class="sr-btn" data-action="import-merge-fill">' +
      'Merge into existing — fill blanks only</button>' +
      '<span class="sr-note">Your existing values are kept. Where both sides have a ' +
      'different value, yours stays and the conflict is reported.</span>' +
      '<button type="button" class="sr-btn" data-action="import-merge-overwrite">' +
      'Merge into existing — imported values overwrite</button>' +
      '<span class="sr-note">Imported values replace yours where they differ. ' +
      'Notes are still appended, never replaced, in both merge modes.</span>' +
      '<button type="button" class="sr-btn" data-action="import-add-new">' +
      'Add as a new company</button>' +
      '<button type="button" class="sr-btn" data-action="import-cancel">Cancel</button>' +
      '</div></div></div>';
  }

  function importSummaryText(ticker, report, overwrite) {
    var parts = ['Merged import into ' + ticker + ': ' + report.filled +
      ' value(s) filled'];
    if (report.overwritten) parts.push(report.overwritten + ' overwritten');
    if (report.conflictCount) {
      parts.push(report.conflictCount + ' conflict(s) kept your existing value' +
        (report.conflicts.length
          ? ' (e.g. ' + report.conflicts[0].path +
            (report.conflicts[0].year ? ' ' + report.conflicts[0].year : '') +
            ': yours ' + report.conflicts[0].existing +
            ', imported ' + report.conflicts[0].imported + ')'
          : ''));
    }
    if (report.sourcesAdded) parts.push(report.sourcesAdded + ' source(s) added');
    if (report.rowsAdded) parts.push(report.rowsAdded + ' new row(s) added');
    if (report.yearsAdded.length) {
      parts.push('years added: ' + report.yearsAdded.join(', '));
    }
    if (report.droppedYears.length) {
      parts.push('oldest year(s) dropped to stay within 16: ' +
        report.droppedYears.join(', '));
    }
    return parts.join('; ') + '.';
  }

  function applyPendingImport(mode) {
    if (!pendingImport) return;
    var imp = pendingImport.imported;
    var existing = null, existingIdx = -1;
    state.companies.forEach(function (c, i) {
      if (c.id === pendingImport.existingId) { existing = c; existingIdx = i; }
    });
    pendingImport = null;
    if (!existing || mode === 'cancel') { renderResearch(true); return; }
    if (mode === 'add-new') {
      imp.id = uid();
      state.companies.push(imp);
      state.activeCompanyId = imp.id;
      state.mode = 'research';
      importNotice = 'Imported ' + imp.ticker + ' as a new company.';
    } else {
      var result = C.mergeCompany(existing, imp, mode === 'overwrite');
      result.company.id = existing.id;
      state.companies[existingIdx] = ensureCompanyShape(result.company);
      state.activeCompanyId = existing.id;
      state.mode = 'research';
      importNotice = importSummaryText(existing.ticker, result.report,
        mode === 'overwrite');
    }
    save(true); renderResearch();
  }

  // ------------------------------------------------------------------
  // Sample data: two clearly-fake companies with 12 years of plausible
  // numbers so every chart and Compare mode render meaningfully.
  // CLDX = high-growth SaaS (heavy SBC, non-GAAP gap, dual-class).
  // HRDW = mature industrial (dividends, buybacks, more debt).
  // ------------------------------------------------------------------
  function sampleCompanies() {
    var years = [2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025];
    var cldx = ensureCompanyShape({
      id: uid(), ticker: 'CLDX', name: 'Cloudworks (sample)', units: 'millions', years: years,
      knowing: {
        segments: [
          { name: 'Subscriptions', values: [150, 222, 322, 460, 645, 890, 1195, 1575, 2055, 2625, 3245, 3960] },
          { name: 'Services', values: [30, 38, 48, 60, 75, 90, 105, 125, 145, 175, 205, 240] }
        ],
        segmentsNotes: 'Sample note: subscriptions are 94% of revenue and still gaining share.',
        revChars: {
          recurring: [150, 222, 322, 460, 645, 890, 1195, 1575, 2055, 2625, 3245, 3960],
          services: [30, 38, 48, 60, 75, 90, 105, 125, 145, 175, 205, 240],
          notes: 'Sample: annual contracts, billed upfront; top 10 customers ~18% of revenue.'
        },
        geography: [
          { name: 'United States', values: [120, 170, 240, 335, 460, 620, 815, 1060, 1365, 1725, 2110, 2550] },
          { name: 'EMEA', values: [40, 60, 88, 124, 172, 238, 320, 422, 552, 710, 885, 1090] },
          { name: 'APAC', values: [14, 21, 30, 43, 62, 86, 117, 155, 203, 262, 330, 405] },
          { name: 'Other', values: [6, 9, 12, 18, 26, 36, 48, 63, 80, 103, 125, 155] }
        ],
        geographyNotes: 'Sample: EMEA growing fastest off a smaller base.',
        stakeholders: {
          insiderPct: 6.5, dualClass: 'yes', founderVotingPct: 38,
          topHolders: 'Sample Capital 9.1%, Index Fund A 7.4%, Index Fund B 6.8%',
          numCustomers: '12,400',
          notes: 'Sample: founder controls 38% of votes via Class B shares.'
        },
        kpis: {
          periods: ['2023', '2024', '2025'],
          rows: [
            { name: 'ARR (USD millions)', values: [2950, 3620, 4380] },
            { name: 'Net Retention Rate (%)', values: [112, 110, 108] },
            { name: 'RPO (USD millions)', values: [2100, 2650, 3300] },
            { name: 'Customers > $100K', values: [1850, 2240, 2680] }
          ]
        },
        kpiNotes: 'Sample: NRR drifting down as the base matures — watch it.'
      },
      sources: [
        { type: '10-K', title: 'FY2025 10-K (sample)', date: '2026-02-20', url: 'https://example.com/cldx-10k', note: 'Segment + geography tables' },
        { type: '10-Q', title: 'Q2 FY2026 10-Q (sample)', date: '2026-09-05', url: 'https://example.com/cldx-10q', note: '' },
        { type: '8-K', title: 'Q4 earnings release Ex 99.1 (sample)', date: '2026-02-18', url: 'https://example.com/cldx-8k', note: 'Non-GAAP reconciliation' },
        { type: 'DEF 14A', title: '2026 proxy (sample)', date: '2026-04-10', url: 'https://example.com/cldx-proxy', note: 'CEO pay, dual class' },
        { type: 'Earnings Call', title: 'Q4 call transcript (sample)', date: '2026-02-18', url: '', note: 'AI product commentary' },
        { type: 'Investor Presentation', title: 'Investor day deck (sample)', date: '2025-11-12', url: 'https://example.com/cldx-deck', note: 'ARR bridge' }
      ],
      sourcesNotes: 'Sample sources — replace with real filings.',
      financials: {
        income: {
          revenue: [180, 260, 370, 520, 720, 980, 1300, 1700, 2200, 2800, 3450, 4200],
          costOfRevenue: [45, 62, 85, 115, 155, 205, 265, 340, 435, 545, 660, 790],
          grossProfit: [null, null, null, null, null, null, null, null, null, null, null, null],
          rd: [48, 66, 92, 126, 170, 228, 300, 385, 495, 615, 740, 880],
          sm: [75, 105, 145, 195, 265, 350, 450, 570, 720, 880, 1040, 1200],
          ga: [26, 34, 45, 58, 74, 95, 120, 145, 175, 205, 240, 275],
          operatingIncome: [-14, -7, 3, 26, 56, 102, 165, 260, 375, 555, 770, 1055],
          interestExpense: [2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7],
          pretaxIncome: [-16, -9, 0, 23, 52, 98, 160, 255, 369, 549, 763, 1048],
          incomeTax: [0, 0, 0, 2, 6, 12, 24, 45, 74, 115, 160, 220],
          netIncome: [-16, -9, 0, 21, 46, 86, 136, 210, 295, 434, 603, 828],
          sbc: [30, 44, 62, 85, 115, 150, 195, 240, 290, 340, 385, 430],
          dilutedShares: [205, 214, 224, 234, 244, 254, 264, 273, 281, 288, 294, 301]
        },
        balance: {
          cash: [150, 190, 240, 320, 430, 580, 760, 980, 1250, 1600, 2050, 2600],
          stInvestments: [0, 20, 40, 60, 90, 130, 180, 240, 320, 420, 540, 680],
          currentAssets: [260, 340, 450, 600, 800, 1070, 1400, 1800, 2300, 2950, 3750, 4750],
          totalAssets: [520, 680, 900, 1200, 1600, 2100, 2700, 3450, 4350, 5500, 6900, 8600],
          currentLiabilities: [140, 190, 260, 350, 470, 620, 800, 1020, 1290, 1600, 1960, 2380],
          totalDebt: [30, 30, 60, 60, 90, 90, 120, 120, 150, 150, 180, 180],
          totalLiabilities: [230, 310, 430, 580, 770, 1000, 1290, 1640, 2070, 2560, 3130, 3800],
          equity: [290, 370, 470, 620, 830, 1100, 1410, 1810, 2280, 2940, 3770, 4800]
        },
        cashflow: {
          ocf: [5, 18, 40, 75, 125, 195, 290, 420, 580, 780, 1020, 1320],
          capex: [18, 26, 36, 48, 62, 80, 102, 128, 158, 192, 230, 272],
          repurchases: [0, 0, 0, 0, 0, 0, 40, 80, 140, 220, 330, 470],
          dividends: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
          acquisitions: [0, 25, 0, 60, 0, 120, 0, 0, 240, 0, 0, 380]
        },
        market: { sharePrice: 148.5, priceDate: '2026-12-10' },
        nonGaap: {
          opIncome: [20, 43, 73, 123, 187, 274, 388, 534, 709, 947, 1215, 1555],
          netIncome: [18, 41, 70, 118, 180, 264, 372, 510, 680, 905, 1160, 1480],
          addBacks: [
            { name: 'Stock-Based Compensation', values: [30, 44, 62, 85, 115, 150, 195, 240, 290, 340, 385, 430] },
            { name: 'Amortization of intangibles', values: [4, 6, 8, 12, 16, 22, 28, 34, 44, 52, 60, 70] },
            { name: 'Restructuring', values: [0, 0, 5, 0, 8, 0, 0, 15, 0, 0, 20, 0] }
          ]
        },
        quarterly: {
          periods: ['2024Q3', '2024Q4', '2025Q1', '2025Q2', '2025Q3', '2025Q4', '2026Q1', '2026Q2'],
          revenue: [820, 880, 940, 1010, 1080, 1150, 1220, 1300],
          netIncome: [140, 155, 170, 190, 205, 225, 245, 265],
          ocf: [230, 250, 270, 300, 325, 350, 380, 410],
          capex: [52, 56, 60, 64, 68, 72, 76, 80]
        },
        notes: { income: 'Sample: gross profit left blank on purpose — it auto-fills as Revenue − Cost of Revenue.' }
      },
      analysisNotes: 'Sample: margins expanding while growth decelerates — classic SaaS maturation.',
      redFlags: {
        relatedParty: { found: true, notes: 'Sample: HQ leased from a founder-family entity; rent disclosed in 10-K notes.' },
        comp: { ceoPay: 28500000, pctStock: 92, notes: 'Sample: mostly RSUs with a large one-time grant in 2024.' },
        conflicts: { found: false, notes: '' },
        shenanigansNotes: 'Sample: SBC is the story — watch dilution vs buybacks.'
      },
      swot: {
        strengths: ['94% recurring revenue', 'Net cash balance sheet', 'Expanding operating margin'],
        weaknesses: ['Heavy SBC / dilution', 'Dual-class, founder control', 'NRR drifting down'],
        opportunities: ['AI add-on modules', 'EMEA expansion', 'Platform consolidation M&A'],
        threats: ['Hyperscaler competition', 'Seat-based pricing pressure', 'Valuation leaves no room for misses'],
        notes: { strengths: 'Sample notes.', weaknesses: '', opportunities: '', threats: '' }
      },
      strategy: {
        priorities: ['Land-and-expand in enterprise', 'AI features in every tier', 'International build-out'],
        prioritiesNotes: 'Sample: from investor day deck.',
        investingNotes: 'Sample: R&D steady ~21% of revenue; capex rising with data centers.'
      },
      thesis: {
        sentence: 'Sample thesis: durable 20%+ grower whose SBC burden fades as scale compounds.',
        buyDate: '2024-03-01', reviewDate: '2026-09-15',
        sellTriggers: 'NRR below 100%, or SBC/revenue rising again for two years.',
        notes: 'Sample thesis — review date is in the past on purpose to show the banner.'
      }
    });

    var hrdw = ensureCompanyShape({
      id: uid(), ticker: 'HRDW', name: 'Hardline Industries (sample)', units: 'millions', years: years,
      knowing: {
        segments: [
          { name: 'Equipment', values: [5200, 5350, 5250, 5450, 5680, 5830, 5550, 6100, 6420, 6640, 6860, 7120] },
          { name: 'Aftermarket & Services', values: [3000, 3100, 3050, 3150, 3270, 3370, 3250, 3500, 3680, 3810, 3940, 4080] }
        ],
        segmentsNotes: 'Sample: aftermarket is the steadier, higher-margin half of the story.',
        revChars: {
          recurring: [2400, 2500, 2470, 2560, 2670, 2760, 2680, 2900, 3060, 3180, 3300, 3430],
          services: [5800, 5950, 5830, 6040, 6280, 6440, 6120, 6700, 7040, 7270, 7500, 7770],
          notes: 'Sample: service contracts renew at ~90%; equipment is cyclical.'
        },
        geography: [
          { name: 'North America', values: [4600, 4720, 4620, 4780, 4980, 5120, 4880, 5320, 5580, 5760, 5940, 6150] },
          { name: 'Europe', values: [2300, 2380, 2350, 2440, 2540, 2610, 2500, 2730, 2880, 2980, 3080, 3200] },
          { name: 'Asia-Pacific', values: [1300, 1350, 1330, 1380, 1430, 1470, 1420, 1550, 1640, 1710, 1780, 1850] }
        ],
        geographyNotes: 'Sample: balanced footprint, no single-region dependence.',
        stakeholders: {
          insiderPct: 1.2, dualClass: 'no', founderVotingPct: null,
          topHolders: 'Index Fund A 8.2%, Index Fund B 6.9%, Value Partners 4.1%',
          numCustomers: '38,000 distributors & OEMs',
          notes: 'Sample: widely held, one share one vote.'
        },
        kpis: {
          periods: ['2023', '2024', '2025'],
          rows: [
            { name: 'Backlog (USD millions)', values: [4100, 4350, 4700] },
            { name: 'Book-to-bill (x)', values: [1.04, 1.06, 1.08] },
            { name: 'Aftermarket attach rate (%)', values: [38, 40, 42] }
          ]
        },
        kpiNotes: 'Sample: backlog cover is ~5 months of revenue.'
      },
      sources: [
        { type: '10-K', title: 'FY2025 10-K (sample)', date: '2026-02-12', url: 'https://example.com/hrdw-10k', note: '' },
        { type: '8-K', title: 'Q4 earnings release (sample)', date: '2026-02-10', url: 'https://example.com/hrdw-8k', note: 'Small non-GAAP gap' },
        { type: 'DEF 14A', title: '2026 proxy (sample)', date: '2026-03-28', url: 'https://example.com/hrdw-proxy', note: 'Pay vs performance' },
        { type: 'External Report', title: 'Industry outlook (sample)', date: '2026-01-15', url: '', note: 'Capex cycle' },
        { type: 'Earnings Call', title: 'Q4 call (sample)', date: '2026-02-10', url: '', note: 'Buyback pace' }
      ],
      sourcesNotes: '',
      financials: {
        income: {
          revenue: [8200, 8450, 8300, 8600, 8950, 9200, 8800, 9600, 10100, 10450, 10800, 11200],
          costOfRevenue: [5580, 5750, 5660, 5850, 6080, 6250, 6020, 6500, 6820, 7030, 7240, 7480],
          grossProfit: [2620, 2700, 2640, 2750, 2870, 2950, 2780, 3100, 3280, 3420, 3560, 3720],
          rd: [290, 300, 295, 305, 320, 330, 315, 340, 360, 375, 390, 405],
          sm: [740, 760, 745, 775, 805, 830, 795, 865, 910, 940, 970, 1005],
          ga: [500, 515, 505, 520, 540, 555, 530, 575, 605, 625, 645, 670],
          operatingIncome: [1090, 1125, 1095, 1150, 1205, 1235, 1140, 1320, 1405, 1480, 1555, 1640],
          interestExpense: [180, 175, 170, 165, 160, 155, 150, 145, 140, 135, 130, 125],
          pretaxIncome: [920, 960, 935, 995, 1055, 1090, 1000, 1185, 1275, 1355, 1435, 1525],
          incomeTax: [220, 230, 225, 240, 255, 265, 240, 285, 305, 325, 345, 365],
          netIncome: [700, 730, 710, 755, 800, 825, 760, 900, 970, 1030, 1090, 1160],
          sbc: [25, 26, 25, 27, 28, 29, 27, 30, 32, 34, 36, 38],
          dilutedShares: [420, 415, 410, 404, 398, 392, 388, 380, 372, 364, 356, 348]
        },
        balance: {
          cash: [600, 650, 700, 780, 860, 950, 900, 1050, 1180, 1320, 1480, 1650],
          stInvestments: [0, 0, 50, 50, 100, 100, 50, 100, 150, 150, 200, 200],
          currentAssets: [2900, 3000, 3050, 3200, 3400, 3600, 3500, 3850, 4100, 4350, 4650, 4950],
          totalAssets: [9800, 10100, 10250, 10600, 11000, 11400, 11200, 11900, 12500, 13100, 13800, 14500],
          currentLiabilities: [1700, 1750, 1780, 1850, 1920, 1980, 1950, 2080, 2180, 2280, 2400, 2520],
          totalDebt: [3400, 3350, 3300, 3250, 3200, 3150, 3200, 3100, 3000, 2900, 2800, 2700],
          totalLiabilities: [5600, 5700, 5750, 5900, 6050, 6200, 6150, 6400, 6600, 6800, 7050, 7300],
          equity: [4200, 4400, 4500, 4700, 4950, 5200, 5050, 5500, 5900, 6300, 6750, 7200]
        },
        cashflow: {
          ocf: [1050, 1100, 1080, 1150, 1220, 1260, 1150, 1350, 1440, 1520, 1600, 1700],
          capex: [420, 440, 430, 460, 490, 510, 470, 540, 580, 610, 640, 680],
          repurchases: [200, 220, 180, 260, 300, 320, 150, 380, 450, 520, 580, 640],
          dividends: [240, 250, 250, 265, 280, 295, 295, 315, 335, 355, 375, 400],
          acquisitions: [0, 300, 0, 0, 450, 0, 0, 600, 0, 0, 750, 0]
        },
        market: { sharePrice: 72.4, priceDate: '2026-12-10' },
        nonGaap: {
          opIncome: [1115, 1151, 1120, 1177, 1233, 1264, 1167, 1350, 1437, 1514, 1591, 1678],
          netIncome: [718, 749, 728, 775, 820, 846, 780, 922, 992, 1054, 1116, 1188],
          addBacks: [
            { name: 'Restructuring charges', values: [15, 18, 20, 22, 24, 26, 30, 28, 30, 32, 34, 36] },
            { name: 'Amortization of intangibles', values: [10, 8, 5, 5, 4, 3, 2, 2, 2, 2, 2, 2] }
          ]
        },
        quarterly: {
          periods: ['2024Q3', '2024Q4', '2025Q1', '2025Q2', '2025Q3', '2025Q4', '2026Q1', '2026Q2'],
          revenue: [2650, 2720, 2780, 2850, 2920, 2980, 3050, 3120],
          netIncome: [265, 275, 285, 295, 305, 312, 320, 330],
          ocf: [380, 400, 420, 440, 455, 470, 490, 510],
          capex: [155, 162, 168, 175, 182, 188, 195, 202]
        },
        notes: {}
      },
      analysisNotes: 'Sample: slow grower, strong cash conversion, steady buybacks.',
      redFlags: {
        relatedParty: { found: false, notes: '' },
        comp: { ceoPay: 9800000, pctStock: 68, notes: 'Sample: pay tied to ROIC and TSR.' },
        conflicts: { found: false, notes: '' },
        shenanigansNotes: 'Sample: tiny non-GAAP gap — clean accounting.'
      },
      swot: {
        strengths: ['Aftermarket recurring base', 'Consistent FCF conversion', 'Disciplined buybacks'],
        weaknesses: ['Cyclical equipment demand', 'Low R&D intensity', 'Pension obligations'],
        opportunities: ['Electrification of product line', 'Bolt-on acquisitions', 'Service attach-rate gains'],
        threats: ['Commodity input costs', 'Customer capex downturn', 'Tariffs on imported components'],
        notes: { strengths: '', weaknesses: '', opportunities: '', threats: '' }
      },
      strategy: {
        priorities: ['Grow aftermarket mix to 40%', 'Electrify core platforms', 'Return 70% of FCF to shareholders'],
        prioritiesNotes: 'Sample: capital allocation framework from investor day.',
        investingNotes: 'Sample: capex ~6% of revenue, mostly automation.'
      },
      thesis: {
        sentence: 'Sample thesis: boring compounder — aftermarket mix shift lifts margins through the cycle.',
        buyDate: '2023-05-15', reviewDate: '2027-06-01',
        sellTriggers: 'Debt/EBITDA above 3x, or aftermarket growth below GDP for two years.',
        notes: ''
      }
    });
    return [cldx, hrdw];
  }

  // ------------------------------------------------------------------
  // Events
  // ------------------------------------------------------------------
  function growTextarea(ta) {
    ta.style.height = 'auto';
    ta.style.height = Math.max(44, ta.scrollHeight + 2) + 'px';
  }
  function growAllTextareas() {
    document.querySelectorAll('#view-research textarea').forEach(growTextarea);
  }

  function handleBind(target) {
    var path = target.getAttribute('data-path');
    if (!path) return false;
    var type = target.getAttribute('data-type');
    var scope = target.getAttribute('data-scope');
    var obj = scope === 'state' ? state : activeCompany();
    if (!obj) return false;
    var value;
    if (type === 'number') value = parseInputNumber(target.value);
    else if (type === 'pct') {
      var n = parseInputNumber(target.value);
      value = n === null ? 0 : n / 100;
    } else if (type === 'checkbox') value = target.checked;
    else value = target.value;
    setPath(obj, path, value);
    save();
    if (path === 'ticker' || path === 'name') {
      var chip = document.querySelector(
        '#view-research [data-action="select-company"][data-id="' + state.activeCompanyId + '"]');
      var co = activeCompany();
      if (chip && co) chip.textContent = co.ticker + ' — ' + co.name;
    }
    if (target.getAttribute('data-structural')) { renderResearch(true); return true; }
    refreshComputed();
    return true;
  }

  function structural(mutator) {
    var co = activeCompany();
    if (co) mutator(co);
    save(true);
    renderResearch(true);
  }

  function handleAction(btn) {
    var action = btn.getAttribute('data-action');
    var idx = Number(btn.getAttribute('data-index'));
    switch (action) {
      case 'info': showInfo(btn); return;
      case 'select-company':
        state.activeCompanyId = btn.getAttribute('data-id');
        save(true); renderResearch(); return;
      case 'mode':
        state.mode = btn.getAttribute('data-mode');
        save(true); renderResearch(); return;
      case 'new-company': {
        var co = newCompany('TICKER', 'New company');
        state.companies.push(co);
        state.activeCompanyId = co.id;
        state.mode = 'research';
        save(true); renderResearch(); return;
      }
      case 'delete-company': {
        var cur = activeCompany();
        if (!cur) return;
        if (!window.confirm('Delete ' + cur.ticker + ' — ' + cur.name +
          ' and all its research data? This cannot be undone.')) return;
        state.companies = state.companies.filter(function (c) { return c.id !== cur.id; });
        state.compareIds = state.compareIds.filter(function (id) { return id !== cur.id; });
        state.activeCompanyId = state.companies.length ? state.companies[0].id : null;
        save(true); renderResearch(); return;
      }
      case 'load-sample': {
        if (state.companies.length &&
            !window.confirm('Add the two sample companies? Your existing data is kept.')) return;
        var samples = sampleCompanies();
        state.companies = state.companies.concat(samples);
        state.activeCompanyId = samples[0].id;
        state.compareIds = samples.map(function (c) { return c.id; });
        state.mode = 'research';
        save(true); renderResearch(); return;
      }
      case 'export-one': exportOne(); return;
      case 'export-all': exportAll(); return;
      case 'import-merge-fill': applyPendingImport('fill'); return;
      case 'import-merge-overwrite': applyPendingImport('overwrite'); return;
      case 'import-add-new': applyPendingImport('add-new'); return;
      case 'import-cancel': applyPendingImport('cancel'); return;
      case 'dismiss-notice': importNotice = ''; renderResearch(true); return;
      case 'import': {
        var fileInput = $('sr-import-file');
        if (fileInput) fileInput.click();
        return;
      }
      case 'sort-sources':
        sourcesSort = sourcesSort === 'asc' ? 'desc' : 'asc';
        renderResearch(true); return;
      case 'add-segment':
        structural(function (c) {
          c.knowing.segments.push({ name: '', values: blankArray(c.years.length) });
        }); return;
      case 'del-segment':
        structural(function (c) { c.knowing.segments.splice(idx, 1); }); return;
      case 'add-region':
        structural(function (c) {
          c.knowing.geography.push({ name: '', values: blankArray(c.years.length) });
        }); return;
      case 'del-region':
        structural(function (c) { c.knowing.geography.splice(idx, 1); }); return;
      case 'add-kpi':
        structural(function (c) {
          c.knowing.kpis.rows.push({ name: '', values: blankArray(c.knowing.kpis.periods.length) });
        }); return;
      case 'del-kpi':
        structural(function (c) { c.knowing.kpis.rows.splice(idx, 1); }); return;
      case 'add-kpi-period':
        structural(function (c) {
          c.knowing.kpis.periods.push('');
          c.knowing.kpis.rows.forEach(function (r) { r.values.push(null); });
        }); return;
      case 'del-kpi-period':
        structural(function (c) {
          if (c.knowing.kpis.periods.length <= 1) return;
          c.knowing.kpis.periods.splice(idx, 1);
          c.knowing.kpis.rows.forEach(function (r) { r.values.splice(idx, 1); });
        }); return;
      case 'add-source':
        structural(function (c) {
          c.sources.push({ id: uid(), type: '10-K', title: '', date: '', url: '', note: '' });
        }); return;
      case 'del-source':
        structural(function (c) { c.sources.splice(idx, 1); }); return;
      case 'add-year-before':
      case 'add-year-after': {
        var cur2 = activeCompany();
        if (!cur2) return;
        if (cur2.years.length >= MAX_YEARS) {
          window.alert('Maximum ' + MAX_YEARS + ' years (enough for a 15-year CAGR).');
          return;
        }
        var before = action === 'add-year-before';
        var newYear = before ? Math.min.apply(null, cur2.years) - 1
          : Math.max.apply(null, cur2.years) + 1;
        var atIdx = before ? 0 : cur2.years.length;
        cur2.years.splice(atIdx, 0, newYear);
        yearAlignedArrays(cur2).forEach(function (a) { a.splice(atIdx, 0, null); });
        save(true); renderResearch(true); return;
      }
      case 'del-year': {
        var cur3 = activeCompany();
        if (!cur3 || cur3.years.length <= 1) return;
        if (!window.confirm('Remove year ' + cur3.years[idx] +
          ' and all data entered for it?')) return;
        cur3.years.splice(idx, 1);
        yearAlignedArrays(cur3).forEach(function (a) { a.splice(idx, 1); });
        save(true); renderResearch(true); return;
      }
      case 'add-custom-row': {
        var stmt = btn.getAttribute('data-stmt');
        structural(function (c) {
          var key = uid();
          c.financials.customRows[stmt].push({ key: key, label: 'New line item' });
          c.financials.customValues[key] = blankArray(c.years.length);
        }); return;
      }
      case 'del-custom-row': {
        var stmt2 = btn.getAttribute('data-stmt');
        structural(function (c) {
          var removed = c.financials.customRows[stmt2].splice(idx, 1)[0];
          if (removed) delete c.financials.customValues[removed.key];
        }); return;
      }
      case 'add-addback':
        structural(function (c) {
          c.financials.nonGaap.addBacks.push({ name: '', values: blankArray(c.years.length) });
        }); return;
      case 'del-addback':
        structural(function (c) { c.financials.nonGaap.addBacks.splice(idx, 1); }); return;
      case 'add-quarter':
        structural(function (c) {
          var q = c.financials.quarterly;
          q.periods.push('');
          ['revenue', 'netIncome', 'ocf', 'capex'].forEach(function (key) { q[key].push(null); });
        }); return;
      case 'del-quarter':
        structural(function (c) {
          var q = c.financials.quarterly;
          if (q.periods.length <= 1) return;
          q.periods.splice(idx, 1);
          ['revenue', 'netIncome', 'ocf', 'capex'].forEach(function (key) { q[key].splice(idx, 1); });
        }); return;
      case 'add-bullet': {
        var path = btn.getAttribute('data-path');
        structural(function (c) { getPath(c, path).push(''); }); return;
      }
      case 'del-bullet': {
        var path2 = btn.getAttribute('data-path');
        structural(function (c) { getPath(c, path2).splice(idx, 1); }); return;
      }
    }
  }

  function init() {
    if (typeof window.Chart !== 'undefined') {
      window.Chart.defaults.color = '#aaa';
      window.Chart.defaults.font.family =
        '-apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';
    }
    loadState();
    var navEtf = $('nav-etf'), navResearch = $('nav-research');
    if (navEtf) navEtf.addEventListener('click', function () {
      if (window.location.hash) {
        history.pushState(null, '', window.location.pathname + window.location.search);
      }
      showView('etf');
    });
    if (navResearch) navResearch.addEventListener('click', function () {
      window.location.hash = 'research'; // hashchange routes; also call directly
      showView('research');
    });
    window.addEventListener('hashchange', routeFromHash);

    var root = $('view-research');
    if (root) {
      root.addEventListener('input', function (e) {
        var t = e.target;
        if (t.tagName === 'TEXTAREA') growTextarea(t);
        if (t.getAttribute('data-path') &&
            t.type !== 'checkbox' && t.tagName !== 'SELECT') handleBind(t);
      });
      root.addEventListener('change', function (e) {
        var t = e.target;
        var changeAction = t.getAttribute('data-action-change');
        if (changeAction === 'toggle-compare') {
          var id = t.getAttribute('data-id');
          if (t.checked) {
            if (state.compareIds.length >= 3) {
              t.checked = false;
              window.alert('Compare holds at most 3 companies — uncheck one first.');
              return;
            }
            state.compareIds.push(id);
          } else {
            state.compareIds = state.compareIds.filter(function (x) { return x !== id; });
          }
          save(true); renderResearch(true); return;
        }
        if (changeAction === 'index-toggle') {
          state.indexTo100 = t.checked;
          save(true); drawCharts(); return;
        }
        if (t.id === 'sr-import-file') {
          if (t.files && t.files[0]) importJson(t.files[0]);
          t.value = '';
          return;
        }
        if (t.getAttribute('data-path')) handleBind(t);
      });
      root.addEventListener('click', function (e) {
        var scrollLink = e.target.closest('[data-scroll]');
        if (scrollLink) {
          e.preventDefault();
          var target = $(scrollLink.getAttribute('data-scroll'));
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
        var btn = e.target.closest('[data-action]');
        if (btn) {
          if (btn.getAttribute('data-action') !== 'info') hideInfo();
          handleAction(btn);
        }
      });
    }
    document.addEventListener('click', function (e) {
      var pop = $('sr-popover');
      if (pop && !pop.hidden && !pop.contains(e.target) &&
          !e.target.closest('[data-action="info"]')) hideInfo();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') hideInfo();
    });
    routeFromHash();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
