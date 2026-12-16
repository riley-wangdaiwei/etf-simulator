// research-calc.js — every formula used by the Stock Research tab.
//
// This module is deliberately separate from the UI (research.js) so each
// formula can be read and checked in one place. All functions are pure:
// plain data in, plain data out, no DOM, no fetching. The app never
// fetches anything — every number here is computed from values the user
// typed in by hand.
//
// Conventions (important when checking the math):
//   * Money values are in the units the user selected for the company
//     (thousands / millions / billions), exactly as entered. Only two
//     places convert to plain dollars, using UNITS_MULTIPLIER:
//     market cap (share price x diluted shares) and CEO pay ratio
//     (CEO pay is entered in dollars).
//   * Diluted shares are entered in the same units as the financials
//     (e.g. millions of shares when financials are in millions).
//   * Cash-flow outflows (CapEx, share repurchases, dividends paid,
//     acquisitions) are entered as POSITIVE amounts. Free cash flow is
//     therefore Operating Cash Flow - CapEx, never plus.
//   * Ratios are returned as fractions: 0.25 means 25%. Metrics whose
//     unit is 'x' are multiples (12.3 means 12.3x).
//   * A result that cannot be computed (missing input, division by
//     zero, non-positive denominator where that makes no sense) is
//     null — never NaN, never Infinity. The UI shows null as "—".
//   * Blank means missing, never zero — with ONE documented exception:
//     blank Short-term Investments counts as 0 in Net Debt and EV
//     (most companies that have none leave it blank). The inputs list
//     shown by the info icon says so explicitly.
//   * "Average" balance-sheet values (for ROE / ROA / Asset Turnover)
//     are the mean of the current and prior year. If there is no prior
//     year, the current year alone is used and the inputs list labels
//     it "(no prior year)".
//   * Year columns are assumed to be consecutive fiscal years in
//     ascending order. CAGR matches by year label (end year minus N),
//     so a skipped year shows "—" instead of silently using the wrong
//     start point.
//
// The `fin` object passed to metric computations has this shape
// (assembled by research.js from the stored company):
//   {
//     years:    [2014, 2015, ...],                 // fiscal years, ascending
//     income:   { revenue: [...], costOfRevenue: [...], grossProfit: [...],
//                 rd: [...], sm: [...], ga: [...], operatingIncome: [...],
//                 interestExpense: [...], pretaxIncome: [...],
//                 incomeTax: [...], netIncome: [...], sbc: [...],
//                 dilutedShares: [...] },
//     balance:  { cash: [...], stInvestments: [...], currentAssets: [...],
//                 totalAssets: [...], currentLiabilities: [...],
//                 totalDebt: [...], totalLiabilities: [...], equity: [...] },
//     cashflow: { ocf: [...], capex: [...], repurchases: [...],
//                 dividends: [...], acquisitions: [...] },
//     nonGaap:  { opIncome: [...], netIncome: [...] },
//     market:   { sharePrice: number|null },
//     units:    'thousands' | 'millions' | 'billions',
//     ceoPay:   number|null   // CEO total pay in plain dollars
//   }
// Every [...] array is aligned to `years` by index; entries are numbers
// or null (blank).
(function () {
  'use strict';

  // ------------------------------------------------------------------
  // Small numeric helpers
  // ------------------------------------------------------------------

  // Coerce an entered/stored value to a finite number, or null.
  // Accepts numbers and numeric strings; '', null, undefined, NaN and
  // Infinity all become null. This is the single gate that keeps NaN
  // and Infinity out of every result.
  function num(x) {
    if (x === null || x === undefined || x === '') return null;
    var n = typeof x === 'number' ? x : Number(x);
    return isFinite(n) ? n : null;
  }
  function isNum(x) { return num(x) !== null; }

  // Safe division: null if either side is missing or denominator is 0.
  function div(a, b) {
    a = num(a); b = num(b);
    if (a === null || b === null || b === 0) return null;
    var r = a / b;
    return isFinite(r) ? r : null;
  }

  // Growth rate from prev to cur: (cur - prev) / |prev|.
  // |prev| keeps the sign meaningful when prev is negative (e.g. net
  // income improving from -100 to -50 is +50%, not -50%). Returns null
  // if either value is missing or prev is 0 (growth from zero is not
  // a meaningful percentage).
  function pctChange(cur, prev) {
    cur = num(cur); prev = num(prev);
    if (cur === null || prev === null || prev === 0) return null;
    var r = (cur - prev) / Math.abs(prev);
    return isFinite(r) ? r : null;
  }

  // Year-over-year growth for each position of a series.
  // growthSeries([100, 110, 99]) -> [null, 0.10, -0.10]
  function growthSeries(values) {
    return (values || []).map(function (v, i) {
      return i === 0 ? null : pctChange(v, values[i - 1]);
    });
  }

  // Value at index i of a series, or null when out of range / blank.
  function at(series, i) {
    if (!series || i < 0 || i >= series.length) return null;
    return num(series[i]);
  }

  // Mean of current and prior year for balance-sheet averages.
  // Returns { value, usedPrior } — value is null only when the current
  // year itself is missing.
  function avgWithPrior(series, i) {
    var cur = at(series, i);
    if (cur === null) return { value: null, usedPrior: false };
    var prev = at(series, i - 1);
    if (prev === null) return { value: cur, usedPrior: false };
    return { value: (cur + prev) / 2, usedPrior: true };
  }

  var UNITS_MULTIPLIER = { thousands: 1e3, millions: 1e6, billions: 1e9 };
  function unitsMultiplier(units) {
    return UNITS_MULTIPLIER[units] || 1e6;
  }

  // ------------------------------------------------------------------
  // Mix tables (segments, geography): each row's share of the year's
  // total. rows = [{ name, values: [...] }, ...].
  // Returns { totals: [...], shares: [[...], ...] } where shares[r][i]
  // is row r's fraction of year i's total (null when the row value is
  // blank or the total is 0 / has no entered values). The total is the
  // sum of the entered rows only — blanks are not treated as zero
  // revenue, they simply do not contribute.
  // ------------------------------------------------------------------
  function mixShares(rows, nYears) {
    rows = rows || [];
    var totals = [];
    for (var i = 0; i < nYears; i++) {
      var sum = 0, any = false;
      rows.forEach(function (r) {
        var v = at(r.values, i);
        if (v !== null) { sum += v; any = true; }
      });
      totals.push(any ? sum : null);
    }
    var shares = rows.map(function (r) {
      var out = [];
      for (var i = 0; i < nYears; i++) out.push(div(at(r.values, i), totals[i]));
      return out;
    });
    return { totals: totals, shares: shares };
  }

  // Recurring revenue as % of total revenue, per year.
  // Denominator is the income-statement Revenue when entered; if that
  // is blank, falls back to recurring + services/other for that year.
  function recurringPctSeries(recurring, services, revenue) {
    var n = Math.max((recurring || []).length, (services || []).length, (revenue || []).length);
    var out = [];
    for (var i = 0; i < n; i++) {
      var rec = at(recurring, i);
      var denom = at(revenue, i);
      if (denom === null) {
        var svc = at(services, i);
        denom = (rec === null && svc === null) ? null : (rec || 0) + (svc || 0);
      }
      out.push(div(rec, denom));
    }
    return out;
  }

  // KPI growth: annual periods compare with the previous column;
  // quarterly period labels (containing Q1..Q4) compare with the same
  // quarter a year earlier (4 columns back) when available, otherwise
  // with the previous column.
  function kpiGrowth(periods, values) {
    periods = periods || []; values = values || [];
    return values.map(function (v, i) {
      var label = String(periods[i] || '');
      if (/Q[1-4]/i.test(label) && i >= 4) return pctChange(v, values[i - 4]);
      return i === 0 ? null : pctChange(v, values[i - 1]);
    });
  }

  // ------------------------------------------------------------------
  // Derived statement series
  // ------------------------------------------------------------------

  // Gross Profit per year. An entered value always wins; when blank,
  // Gross Profit = Revenue - Cost of Revenue (both must be entered).
  // Returns { values: [...], auto: [true/false, ...] } so the UI can
  // show computed cells distinctly and never overwrite an entry.
  function grossProfitSeries(income) {
    var rev = (income && income.revenue) || [];
    var cogs = (income && income.costOfRevenue) || [];
    var entered = (income && income.grossProfit) || [];
    var n = Math.max(rev.length, cogs.length, entered.length);
    var values = [], auto = [];
    for (var i = 0; i < n; i++) {
      var e = at(entered, i);
      if (e !== null) { values.push(e); auto.push(false); continue; }
      var r = at(rev, i), c = at(cogs, i);
      if (r !== null && c !== null) { values.push(r - c); auto.push(true); }
      else { values.push(null); auto.push(false); }
    }
    return { values: values, auto: auto };
  }

  // Free Cash Flow = Operating Cash Flow - Capital Expenditures.
  // CapEx is entered as a positive outflow amount (see header notes).
  function fcfSeries(cashflow) {
    var ocf = (cashflow && cashflow.ocf) || [];
    var capex = (cashflow && cashflow.capex) || [];
    var n = Math.max(ocf.length, capex.length);
    var out = [];
    for (var i = 0; i < n; i++) {
      var o = at(ocf, i), c = at(capex, i);
      out.push(o === null || c === null ? null : o - c);
    }
    return out;
  }

  // Margins per year, each as a fraction of Revenue:
  //   gross     = Gross Profit / Revenue        (gross profit as above)
  //   operating = Operating Income / Revenue
  //   net       = Net Income / Revenue
  //   fcf       = Free Cash Flow / Revenue
  //   nonGaapOperating = Non-GAAP Operating Income / Revenue
  function marginSeries(fin) {
    var rev = fin.income.revenue || [];
    var gp = grossProfitSeries(fin.income).values;
    var fcf = fcfSeries(fin.cashflow);
    function overRevenue(series) {
      return rev.map(function (_, i) { return div(at(series, i), at(rev, i)); });
    }
    return {
      gross: overRevenue(gp),
      operating: overRevenue(fin.income.operatingIncome),
      net: overRevenue(fin.income.netIncome),
      fcf: overRevenue(fcf),
      nonGaapOperating: overRevenue(fin.nonGaap && fin.nonGaap.opIncome)
    };
  }

  // Common-size: one line item as % of a denominator series
  // (income lines over Revenue; balance-sheet lines over Total Assets).
  function commonSizeSeries(values, denominator) {
    var n = Math.max((values || []).length, (denominator || []).length);
    var out = [];
    for (var i = 0; i < n; i++) out.push(div(at(values, i), at(denominator, i)));
    return out;
  }

  // ------------------------------------------------------------------
  // CAGR — compound annual growth rate: (End / Start)^(1/N) - 1.
  // Returns { value, status } where status is:
  //   'ok'      — value is the CAGR fraction
  //   'nm'      — not meaningful: start or end <= 0 (a growth rate
  //               from/to a loss or zero cannot be interpreted)
  //   'missing' — start or end not entered / year not present
  // ------------------------------------------------------------------
  function cagr(endValue, startValue, n) {
    var end = num(endValue), start = num(startValue);
    if (end === null || start === null || !(n > 0)) return { value: null, status: 'missing' };
    if (start <= 0 || end <= 0) return { value: null, status: 'nm' };
    var r = Math.pow(end / start, 1 / n) - 1;
    return isFinite(r) ? { value: r, status: 'ok' } : { value: null, status: 'nm' };
  }

  // CAGR of a series over the last N years, matched by year label:
  // end = latest year column, start = the column labelled endYear - N.
  // If that start year has no column, status is 'missing' (UI: "—").
  function cagrForSeries(values, years, n) {
    years = years || [];
    if (!years.length) return { value: null, status: 'missing' };
    var endIdx = years.length - 1;
    var endYear = years[endIdx];
    var startIdx = years.indexOf(endYear - n);
    var base = {
      startYear: endYear - n, endYear: endYear,
      startValue: startIdx >= 0 ? at(values, startIdx) : null,
      endValue: at(values, endIdx)
    };
    if (startIdx < 0) { base.value = null; base.status = 'missing'; return base; }
    var r = cagr(base.endValue, base.startValue, n);
    base.value = r.value; base.status = r.status;
    return base;
  }

  // Longest available revenue CAGR among 15 / 10 / 5 years (radar
  // "Growth" axis). Returns { value, years } or { value: null }.
  function longestCagr(values, years) {
    var spans = [15, 10, 5];
    for (var k = 0; k < spans.length; k++) {
      var r = cagrForSeries(values, years, spans[k]);
      if (r.status === 'ok') return { value: r.value, years: spans[k] };
    }
    return { value: null, years: null };
  }

  // ------------------------------------------------------------------
  // Tax rate for ROIC: Income Tax / Pre-tax Income, clamped to
  // 0%..40%. Defaults to 21% when it cannot be computed (pre-tax
  // income missing or <= 0, or tax missing). `source` records which
  // case applied so the info popover can say so.
  // ------------------------------------------------------------------
  function taxRate(income, i) {
    var pretax = at(income && income.pretaxIncome, i);
    var tax = at(income && income.incomeTax, i);
    if (pretax === null || pretax <= 0 || tax === null) {
      return { rate: 0.21, source: 'default' };
    }
    var raw = tax / pretax;
    if (raw < 0) return { rate: 0, source: 'clamped', raw: raw };
    if (raw > 0.40) return { rate: 0.40, source: 'clamped', raw: raw };
    return { rate: raw, source: 'actual', raw: raw };
  }

  // Index of the "latest year" used for headline metrics: the last
  // column with Revenue entered; if none, the last column. (So adding
  // a blank future year does not blank out every ratio.)
  function latestIndex(fin) {
    var rev = (fin.income && fin.income.revenue) || [];
    for (var i = rev.length - 1; i >= 0; i--) {
      if (at(rev, i) !== null) return i;
    }
    return Math.max(0, (fin.years || []).length - 1);
  }

  // ------------------------------------------------------------------
  // Metric registry — every headline number on the Analysis, Red
  // Flags, and Compare screens is defined once here.
  //
  // Each metric: {
  //   key, label, group,
  //   unit: 'pct' | 'x' | 'money' | 'dollars',
  //   better: 'high' | 'low' | null   (null = neither; no highlight
  //                                    in Compare mode),
  //   formula: human-readable definition,
  //   compute(fin, i) -> { value, inputs: [{label, value, kind}],
  //                        note? , status? }
  // }
  // `inputs` lists the actual numbers used, for the info popover.
  // kind is 'money' (entered units), 'pct', 'x', 'dollars', or 'plain'.
  // i is the year index; CAGR and valuation metrics ignore i and use
  // the latest year (see latestIndex).
  // ------------------------------------------------------------------
  function inp(label, value, kind) { return { label: label, value: value, kind: kind || 'money' }; }

  function cagrMetric(key, label, pick, n) {
    return {
      key: key, label: label + ' CAGR (' + n + 'y)', group: 'CAGR',
      unit: 'pct', better: 'high',
      formula: '(' + label + ' latest / ' + label + ' ' + n + ' years earlier)^(1/' + n + ') − 1',
      compute: function (fin) {
        var r = cagrForSeries(pick(fin), fin.years, n);
        return {
          value: r.value, status: r.status,
          inputs: [
            inp(label + ' ' + r.endYear, r.endValue),
            inp(label + ' ' + r.startYear, r.startValue)
          ],
          note: r.status === 'nm'
            ? 'n/m: CAGR is not meaningful when the start or end value is zero or negative.'
            : (r.status === 'missing' ? 'Not enough years entered for a ' + n + '-year CAGR.' : null)
        };
      }
    };
  }

  var METRICS = [
    // ---- Growth ----------------------------------------------------
    {
      key: 'revGrowthYoY', label: 'Revenue growth (YoY, latest)', group: 'Growth',
      unit: 'pct', better: 'high',
      formula: 'Revenue(latest) / Revenue(prior year) − 1',
      compute: function (fin, i) {
        var rev = fin.income.revenue;
        return {
          value: pctChange(at(rev, i), at(rev, i - 1)),
          inputs: [inp('Revenue (latest)', at(rev, i)), inp('Revenue (prior year)', at(rev, i - 1))]
        };
      }
    },
    cagrMetric('revCagr5', 'Revenue', function (f) { return f.income.revenue; }, 5),
    cagrMetric('revCagr10', 'Revenue', function (f) { return f.income.revenue; }, 10),
    cagrMetric('revCagr15', 'Revenue', function (f) { return f.income.revenue; }, 15),
    cagrMetric('gpCagr5', 'Gross Profit', function (f) { return grossProfitSeries(f.income).values; }, 5),
    cagrMetric('gpCagr10', 'Gross Profit', function (f) { return grossProfitSeries(f.income).values; }, 10),
    cagrMetric('gpCagr15', 'Gross Profit', function (f) { return grossProfitSeries(f.income).values; }, 15),
    cagrMetric('opCagr5', 'Operating Income', function (f) { return f.income.operatingIncome; }, 5),
    cagrMetric('opCagr10', 'Operating Income', function (f) { return f.income.operatingIncome; }, 10),
    cagrMetric('opCagr15', 'Operating Income', function (f) { return f.income.operatingIncome; }, 15),
    cagrMetric('niCagr5', 'Net Income', function (f) { return f.income.netIncome; }, 5),
    cagrMetric('niCagr10', 'Net Income', function (f) { return f.income.netIncome; }, 10),
    cagrMetric('niCagr15', 'Net Income', function (f) { return f.income.netIncome; }, 15),
    cagrMetric('ocfCagr5', 'Operating Cash Flow', function (f) { return f.cashflow.ocf; }, 5),
    cagrMetric('ocfCagr10', 'Operating Cash Flow', function (f) { return f.cashflow.ocf; }, 10),
    cagrMetric('ocfCagr15', 'Operating Cash Flow', function (f) { return f.cashflow.ocf; }, 15),
    cagrMetric('fcfCagr5', 'Free Cash Flow', function (f) { return fcfSeries(f.cashflow); }, 5),
    cagrMetric('fcfCagr10', 'Free Cash Flow', function (f) { return fcfSeries(f.cashflow); }, 10),
    cagrMetric('fcfCagr15', 'Free Cash Flow', function (f) { return fcfSeries(f.cashflow); }, 15),

    // ---- Margins ---------------------------------------------------
    {
      key: 'grossMargin', label: 'Gross margin', group: 'Margins',
      unit: 'pct', better: 'high', formula: 'Gross Profit / Revenue',
      compute: function (fin, i) {
        var gp = at(grossProfitSeries(fin.income).values, i);
        return { value: div(gp, at(fin.income.revenue, i)),
          inputs: [inp('Gross Profit', gp), inp('Revenue', at(fin.income.revenue, i))] };
      }
    },
    {
      key: 'operatingMargin', label: 'Operating margin', group: 'Margins',
      unit: 'pct', better: 'high', formula: 'Operating Income / Revenue',
      compute: function (fin, i) {
        return { value: div(at(fin.income.operatingIncome, i), at(fin.income.revenue, i)),
          inputs: [inp('Operating Income', at(fin.income.operatingIncome, i)), inp('Revenue', at(fin.income.revenue, i))] };
      }
    },
    {
      key: 'netMargin', label: 'Net margin', group: 'Margins',
      unit: 'pct', better: 'high', formula: 'Net Income / Revenue',
      compute: function (fin, i) {
        return { value: div(at(fin.income.netIncome, i), at(fin.income.revenue, i)),
          inputs: [inp('Net Income', at(fin.income.netIncome, i)), inp('Revenue', at(fin.income.revenue, i))] };
      }
    },
    {
      key: 'fcfMargin', label: 'FCF margin', group: 'Margins',
      unit: 'pct', better: 'high', formula: 'Free Cash Flow / Revenue',
      compute: function (fin, i) {
        var fcf = at(fcfSeries(fin.cashflow), i);
        return { value: div(fcf, at(fin.income.revenue, i)),
          inputs: [inp('Free Cash Flow', fcf), inp('Revenue', at(fin.income.revenue, i))] };
      }
    },
    {
      key: 'nonGaapOperatingMargin', label: 'Non-GAAP operating margin', group: 'Margins',
      unit: 'pct', better: 'high', formula: 'Non-GAAP Operating Income / Revenue',
      compute: function (fin, i) {
        var ng = at(fin.nonGaap && fin.nonGaap.opIncome, i);
        return { value: div(ng, at(fin.income.revenue, i)),
          inputs: [inp('Non-GAAP Operating Income', ng), inp('Revenue', at(fin.income.revenue, i))] };
      }
    },

    // ---- Returns ---------------------------------------------------
    {
      key: 'roe', label: 'ROE', group: 'Returns',
      unit: 'pct', better: 'high',
      formula: 'Net Income / average Shareholders’ Equity',
      compute: function (fin, i) {
        var avg = avgWithPrior(fin.balance.equity, i);
        return { value: div(at(fin.income.netIncome, i), avg.value),
          inputs: [inp('Net Income', at(fin.income.netIncome, i)),
                   inp('Average Equity' + (avg.usedPrior ? '' : ' (no prior year)'), avg.value)] };
      }
    },
    {
      key: 'roa', label: 'ROA', group: 'Returns',
      unit: 'pct', better: 'high',
      formula: 'Net Income / average Total Assets',
      compute: function (fin, i) {
        var avg = avgWithPrior(fin.balance.totalAssets, i);
        return { value: div(at(fin.income.netIncome, i), avg.value),
          inputs: [inp('Net Income', at(fin.income.netIncome, i)),
                   inp('Average Total Assets' + (avg.usedPrior ? '' : ' (no prior year)'), avg.value)] };
      }
    },
    {
      key: 'roic', label: 'ROIC', group: 'Returns',
      unit: 'pct', better: 'high',
      formula: 'Operating Income × (1 − tax rate) / (Total Debt + Equity − Cash)',
      compute: function (fin, i) {
        var op = at(fin.income.operatingIncome, i);
        var debt = at(fin.balance.totalDebt, i);
        var equity = at(fin.balance.equity, i);
        var cash = at(fin.balance.cash, i);
        var t = taxRate(fin.income, i);
        var invested = (debt === null || equity === null || cash === null)
          ? null : debt + equity - cash;
        // Invested capital <= 0 (net-cash company with small equity)
        // makes ROIC meaningless rather than huge — show null.
        var value = (op === null || invested === null || invested <= 0)
          ? null : (op * (1 - t.rate)) / invested;
        return {
          value: value,
          inputs: [inp('Operating Income', op),
                   inp('Tax rate (' + t.source + ')', t.rate, 'pct'),
                   inp('Total Debt', debt), inp('Equity', equity), inp('Cash', cash),
                   inp('Invested capital (Debt + Equity − Cash)', invested)],
          note: invested !== null && invested <= 0
            ? 'Invested capital is zero or negative (net cash exceeds debt + equity), so ROIC is not meaningful.'
            : null
        };
      }
    },

    // ---- Debt ------------------------------------------------------
    {
      key: 'debtEquity', label: 'Debt / Equity', group: 'Debt',
      unit: 'x', better: 'low', formula: 'Total Debt / Shareholders’ Equity',
      compute: function (fin, i) {
        var equity = at(fin.balance.equity, i);
        return {
          // Negative equity would flip the sign and look "low" — null.
          value: equity !== null && equity > 0 ? div(at(fin.balance.totalDebt, i), equity) : null,
          inputs: [inp('Total Debt', at(fin.balance.totalDebt, i)), inp('Equity', equity)],
          note: equity !== null && equity <= 0 ? 'Equity is zero or negative, so Debt/Equity is not meaningful.' : null
        };
      }
    },
    {
      key: 'netDebt', label: 'Net Debt', group: 'Debt',
      unit: 'money', better: 'low',
      formula: 'Total Debt − Cash − Short-term Investments (negative = net cash)',
      compute: function (fin, i) {
        var debt = at(fin.balance.totalDebt, i);
        var cash = at(fin.balance.cash, i);
        var sti = at(fin.balance.stInvestments, i);
        var stiUsed = sti === null ? 0 : sti; // blank ST investments = 0 (documented)
        return {
          value: debt === null || cash === null ? null : debt - cash - stiUsed,
          inputs: [inp('Total Debt', debt), inp('Cash', cash),
                   inp('Short-term Investments' + (sti === null ? ' (blank = 0)' : ''), stiUsed)]
        };
      }
    },
    {
      key: 'currentRatio', label: 'Current Ratio', group: 'Debt',
      unit: 'x', better: 'high', formula: 'Current Assets / Current Liabilities',
      compute: function (fin, i) {
        return { value: div(at(fin.balance.currentAssets, i), at(fin.balance.currentLiabilities, i)),
          inputs: [inp('Current Assets', at(fin.balance.currentAssets, i)),
                   inp('Current Liabilities', at(fin.balance.currentLiabilities, i))] };
      }
    },
    {
      key: 'interestCoverage', label: 'Interest Coverage', group: 'Debt',
      unit: 'x', better: 'high', formula: 'Operating Income / Interest Expense',
      compute: function (fin, i) {
        var interest = at(fin.income.interestExpense, i);
        return {
          value: interest !== null && interest > 0
            ? div(at(fin.income.operatingIncome, i), interest) : null,
          inputs: [inp('Operating Income', at(fin.income.operatingIncome, i)),
                   inp('Interest Expense', interest)],
          note: interest === 0 ? 'No interest expense entered — coverage is not applicable.' : null
        };
      }
    },

    // ---- Efficiency ------------------------------------------------
    {
      key: 'assetTurnover', label: 'Asset Turnover', group: 'Efficiency',
      unit: 'x', better: 'high', formula: 'Revenue / average Total Assets',
      compute: function (fin, i) {
        var avg = avgWithPrior(fin.balance.totalAssets, i);
        return { value: div(at(fin.income.revenue, i), avg.value),
          inputs: [inp('Revenue', at(fin.income.revenue, i)),
                   inp('Average Total Assets' + (avg.usedPrior ? '' : ' (no prior year)'), avg.value)] };
      }
    },
    {
      // R&D intensity is neither good nor bad by itself (a research
      // heavy model vs an under-investing one), so better = null and
      // Compare mode does not highlight it.
      key: 'rdPct', label: 'R&D % of revenue', group: 'Efficiency',
      unit: 'pct', better: null, formula: 'R&D / Revenue',
      compute: function (fin, i) {
        return { value: div(at(fin.income.rd, i), at(fin.income.revenue, i)),
          inputs: [inp('R&D', at(fin.income.rd, i)), inp('Revenue', at(fin.income.revenue, i))] };
      }
    },
    {
      key: 'smPct', label: 'S&M % of revenue', group: 'Efficiency',
      unit: 'pct', better: null, formula: 'Sales & Marketing / Revenue',
      compute: function (fin, i) {
        return { value: div(at(fin.income.sm, i), at(fin.income.revenue, i)),
          inputs: [inp('Sales & Marketing', at(fin.income.sm, i)), inp('Revenue', at(fin.income.revenue, i))] };
      }
    },

    // ---- Cash ------------------------------------------------------
    {
      key: 'fcf', label: 'Free Cash Flow', group: 'Cash',
      unit: 'money', better: 'high',
      formula: 'Operating Cash Flow − Capital Expenditures',
      compute: function (fin, i) {
        return { value: at(fcfSeries(fin.cashflow), i),
          inputs: [inp('Operating Cash Flow', at(fin.cashflow.ocf, i)),
                   inp('Capital Expenditures', at(fin.cashflow.capex, i))] };
      }
    },
    {
      key: 'fcfConversion', label: 'FCF Conversion', group: 'Cash',
      unit: 'pct', better: 'high',
      formula: 'Free Cash Flow / Net Income (if Net Income ≤ 0: FCF / Revenue, labelled)',
      compute: function (fin, i) {
        var fcf = at(fcfSeries(fin.cashflow), i);
        var ni = at(fin.income.netIncome, i);
        var rev = at(fin.income.revenue, i);
        if (fcf === null || ni === null) {
          return { value: null, inputs: [inp('Free Cash Flow', fcf), inp('Net Income', ni)] };
        }
        if (ni > 0) {
          return { value: fcf / ni, fallback: false,
            inputs: [inp('Free Cash Flow', fcf), inp('Net Income', ni)] };
        }
        // Net Income <= 0: conversion against earnings is meaningless,
        // so fall back to FCF / Revenue and flag it for the label.
        return { value: div(fcf, rev), fallback: true,
          inputs: [inp('Free Cash Flow', fcf), inp('Net Income', ni), inp('Revenue', rev)],
          note: 'Net Income is zero or negative, so this shows FCF / Revenue instead of FCF / Net Income.' };
      }
    },

    // ---- Valuation (latest year; share price entered by hand) ------
    {
      key: 'marketCap', label: 'Market Cap', group: 'Valuation',
      unit: 'dollars', better: null,
      formula: 'Share Price × Diluted Shares (latest year)',
      compute: function (fin) {
        var i = latestIndex(fin);
        var price = num(fin.market && fin.market.sharePrice);
        var shares = at(fin.income.dilutedShares, i);
        var mult = unitsMultiplier(fin.units);
        return {
          value: price === null || shares === null ? null : price * shares * mult,
          inputs: [inp('Share Price', price, 'dollars'),
                   inp('Diluted Shares (' + fin.years[i] + ', in ' + fin.units + ')', shares, 'plain')]
        };
      }
    },
    {
      key: 'ps', label: 'P/S', group: 'Valuation',
      unit: 'x', better: 'low', formula: 'Market Cap / Revenue (latest year)',
      compute: function (fin) { return valuationRatio(fin, 'revenue', 'Revenue'); }
    },
    {
      key: 'pe', label: 'P/E', group: 'Valuation',
      unit: 'x', better: 'low', formula: 'Market Cap / Net Income (latest year)',
      compute: function (fin) { return valuationRatio(fin, 'netIncome', 'Net Income'); }
    },
    {
      key: 'pfcf', label: 'P/FCF', group: 'Valuation',
      unit: 'x', better: 'low', formula: 'Market Cap / Free Cash Flow (latest year)',
      compute: function (fin) { return valuationRatio(fin, 'fcf', 'Free Cash Flow'); }
    },
    {
      key: 'ev', label: 'Enterprise Value (EV)', group: 'Valuation',
      unit: 'dollars', better: null,
      formula: 'Market Cap + Total Debt − Cash − Short-term Investments',
      compute: function (fin) {
        var i = latestIndex(fin);
        var mc = metricByKey('marketCap').compute(fin, i).value;
        var mult = unitsMultiplier(fin.units);
        var debt = at(fin.balance.totalDebt, i);
        var cash = at(fin.balance.cash, i);
        var sti = at(fin.balance.stInvestments, i);
        var stiUsed = sti === null ? 0 : sti;
        var value = (mc === null || debt === null || cash === null)
          ? null : mc + (debt - cash - stiUsed) * mult;
        return {
          value: value,
          inputs: [inp('Market Cap', mc, 'dollars'), inp('Total Debt', debt),
                   inp('Cash', cash),
                   inp('Short-term Investments' + (sti === null ? ' (blank = 0)' : ''), stiUsed)]
        };
      }
    },
    {
      key: 'evSales', label: 'EV / Sales', group: 'Valuation',
      unit: 'x', better: 'low', formula: 'Enterprise Value / Revenue (latest year)',
      compute: function (fin) {
        var i = latestIndex(fin);
        var ev = metricByKey('ev').compute(fin, i).value;
        var rev = at(fin.income.revenue, i);
        var revDollars = rev === null ? null : rev * unitsMultiplier(fin.units);
        return {
          value: revDollars !== null && revDollars > 0 ? div(ev, revDollars) : null,
          inputs: [inp('Enterprise Value', ev, 'dollars'), inp('Revenue', rev)]
        };
      }
    },

    // ---- Red-flag quantities (thresholds applied separately) ------
    {
      key: 'adjGap', label: 'Adjusted gap', group: 'Red flags',
      unit: 'pct', better: 'low',
      formula: '(Non-GAAP Operating Income − GAAP Operating Income) / Revenue',
      compute: function (fin, i) {
        var ng = at(fin.nonGaap && fin.nonGaap.opIncome, i);
        var gaap = at(fin.income.operatingIncome, i);
        var rev = at(fin.income.revenue, i);
        return {
          value: ng === null || gaap === null ? null : div(ng - gaap, rev),
          inputs: [inp('Non-GAAP Operating Income', ng), inp('GAAP Operating Income', gaap),
                   inp('Revenue', rev)]
        };
      }
    },
    {
      key: 'sbcPct', label: 'SBC / Revenue', group: 'Red flags',
      unit: 'pct', better: 'low',
      formula: 'Stock-Based Compensation / Revenue',
      compute: function (fin, i) {
        return { value: div(at(fin.income.sbc, i), at(fin.income.revenue, i)),
          inputs: [inp('Stock-Based Compensation', at(fin.income.sbc, i)),
                   inp('Revenue', at(fin.income.revenue, i))] };
      }
    },
    {
      key: 'dilution', label: 'Share dilution (YoY)', group: 'Red flags',
      unit: 'pct', better: 'low',
      formula: 'Diluted Shares / Diluted Shares (prior year) − 1',
      compute: function (fin, i) {
        var shares = fin.income.dilutedShares;
        return { value: pctChange(at(shares, i), at(shares, i - 1)),
          inputs: [inp('Diluted Shares (latest)', at(shares, i), 'plain'),
                   inp('Diluted Shares (prior year)', at(shares, i - 1), 'plain')] };
      }
    },
    {
      key: 'ceoPayRatio', label: 'CEO pay / Net Income', group: 'Red flags',
      unit: 'pct', better: 'low',
      formula: 'CEO total pay (dollars) / Net Income (converted to dollars)',
      compute: function (fin, i) {
        var pay = num(fin.ceoPay);
        var ni = at(fin.income.netIncome, i);
        var niDollars = ni === null ? null : ni * unitsMultiplier(fin.units);
        return {
          value: pay === null || niDollars === null || niDollars <= 0 ? null : pay / niDollars,
          inputs: [inp('CEO total pay', pay, 'dollars'), inp('Net Income', ni)],
          note: ni !== null && ni <= 0 ? 'Net Income is zero or negative, so the ratio is not meaningful.' : null
        };
      }
    }
  ];

  // Shared helper for P/S, P/E, P/FCF: Market Cap over a latest-year
  // denominator converted to dollars. A non-positive denominator
  // (loss-making P/E, negative FCF) yields null, not a negative
  // multiple that would look "cheap".
  function valuationRatio(fin, which, label) {
    var i = latestIndex(fin);
    var mc = metricByKey('marketCap').compute(fin, i).value;
    var denomUnits = which === 'fcf'
      ? at(fcfSeries(fin.cashflow), i)
      : at(fin.income[which], i);
    var denomDollars = denomUnits === null ? null : denomUnits * unitsMultiplier(fin.units);
    return {
      value: denomDollars !== null && denomDollars > 0 ? div(mc, denomDollars) : null,
      inputs: [inp('Market Cap', mc, 'dollars'), inp(label + ' (latest year)', denomUnits)],
      note: denomUnits !== null && denomUnits <= 0
        ? label + ' is zero or negative, so the multiple is not meaningful.' : null
    };
  }

  var METRIC_MAP = {};
  METRICS.forEach(function (m) { METRIC_MAP[m.key] = m; });
  function metricByKey(key) { return METRIC_MAP[key] || null; }

  // Compute every metric for one year index.
  // Returns { metricKey: { value, inputs, note, status, fallback } }.
  function computeAll(fin, i) {
    var out = {};
    METRICS.forEach(function (m) { out[m.key] = m.compute(fin, i); });
    return out;
  }

  // ------------------------------------------------------------------
  // Red-flag traffic lights.
  // traffic(value, yellowAbove, redAbove): thresholds are fractions
  // (0.10 = 10%). Strictly greater than the threshold trips the light,
  // matching "yellow > 10%, red > 20%". Missing value -> null (the UI
  // shows a grey "no data" light).
  // ------------------------------------------------------------------
  function traffic(value, yellowAbove, redAbove) {
    var v = num(value);
    if (v === null) return null;
    if (v > redAbove) return 'red';
    if (v > yellowAbove) return 'yellow';
    return 'green';
  }

  // Default thresholds (fractions). The settings panel edits these as
  // percentages; storage keeps fractions.
  var DEFAULT_THRESHOLDS = {
    adjGapYellow: 0.10, adjGapRed: 0.20,
    sbcYellow: 0.10, sbcRed: 0.20,
    dilutionYellow: 0.02, dilutionRed: 0.05
  };

  // Operating Cash Flow vs Net Income check (latest year):
  //   red    — Net Income grew YoY but Operating Cash Flow fell YoY
  //            (earnings up, cash down: classic accrual warning)
  //   yellow — Operating Cash Flow fell YoY (without NI growing)
  //   green  — otherwise
  //   null   — not enough data
  function ocfVsNiCheck(fin, i) {
    var niGrowth = pctChange(at(fin.income.netIncome, i), at(fin.income.netIncome, i - 1));
    var ocfGrowth = pctChange(at(fin.cashflow.ocf, i), at(fin.cashflow.ocf, i - 1));
    var status = null;
    if (niGrowth !== null && ocfGrowth !== null) {
      if (niGrowth > 0 && ocfGrowth < 0) status = 'red';
      else if (ocfGrowth < 0) status = 'yellow';
      else status = 'green';
    }
    return { status: status, niGrowth: niGrowth, ocfGrowth: ocfGrowth };
  }

  // Manual checkboxes (related-party transactions, conflicts of
  // interest): found in filings -> yellow (worth a closer look, not
  // automatically damning); not found -> green. Documented choice.
  function checkboxLight(found) { return found ? 'yellow' : 'green'; }

  // ------------------------------------------------------------------
  // Quarterly TTM (trailing twelve months): sum of the latest 4
  // quarters. If any of the latest 4 is blank the result is null —
  // a partial sum would understate the year.
  // quarterly = { periods: [...], revenue: [...], netIncome: [...],
  //               ocf: [...], capex: [...] }
  // ------------------------------------------------------------------
  function ttm(quarterly) {
    function sum4(series) {
      if (!series || series.length < 4) return null;
      var total = 0;
      for (var k = series.length - 4; k < series.length; k++) {
        var v = at(series, k);
        if (v === null) return null;
        total += v;
      }
      return total;
    }
    var ocf = sum4(quarterly && quarterly.ocf);
    var capex = sum4(quarterly && quarterly.capex);
    return {
      revenue: sum4(quarterly && quarterly.revenue),
      netIncome: sum4(quarterly && quarterly.netIncome),
      ocf: ocf,
      capex: capex,
      fcf: ocf === null || capex === null ? null : ocf - capex
    };
  }

  // ------------------------------------------------------------------
  // Index a series to 100 at a base position (for compare line
  // charts). Values before/after scale proportionally; blanks stay
  // blank. A missing or zero base yields all nulls.
  // ------------------------------------------------------------------
  function indexSeries(values, baseIdx) {
    values = values || [];
    var base = at(values, baseIdx || 0);
    return values.map(function (v) {
      var n = num(v);
      return n === null || base === null || base === 0 ? null : (n / base) * 100;
    });
  }

  // ------------------------------------------------------------------
  // Radar scoring for Compare mode. Five axes, each the average of
  // component scores scaled 0..100 RELATIVE to the companies being
  // compared (best = 100, worst = 0). This is a relative picture of
  // this small set, not an absolute grade.
  //
  //   Growth            = revenue CAGR (longest of 15/10/5 available)
  //                       + latest YoY revenue growth
  //   Profitability     = operating margin + ROE
  //   Balance Sheet     = Debt/Equity (lower better) + current ratio
  //   Cash Generation   = FCF margin + FCF conversion
  //   Valuation         = P/S (lower better)
  //
  // Missing-data rules: a missing component is excluded from that
  // company's axis average; if every component is missing the axis is
  // null. When only one company has a component, or all values tie,
  // present companies score 50 for that component (no relative signal).
  //
  // Input: array of per-company objects with the component values:
  //   { revCagr, revGrowthYoY, operatingMargin, roe, debtEquity,
  //     currentRatio, fcfMargin, fcfConversion, ps }
  // Output: array of { growth, profitability, balanceSheet,
  //                     cashGeneration, valuation } (0..100 or null).
  // ------------------------------------------------------------------
  var RADAR_AXES = [
    { key: 'growth', label: 'Growth',
      components: [{ key: 'revCagr', better: 'high' }, { key: 'revGrowthYoY', better: 'high' }] },
    { key: 'profitability', label: 'Profitability',
      components: [{ key: 'operatingMargin', better: 'high' }, { key: 'roe', better: 'high' }] },
    { key: 'balanceSheet', label: 'Balance Sheet',
      components: [{ key: 'debtEquity', better: 'low' }, { key: 'currentRatio', better: 'high' }] },
    { key: 'cashGeneration', label: 'Cash Generation',
      components: [{ key: 'fcfMargin', better: 'high' }, { key: 'fcfConversion', better: 'high' }] },
    { key: 'valuation', label: 'Valuation',
      components: [{ key: 'ps', better: 'low' }] }
  ];

  function radarScores(companies) {
    companies = companies || [];
    // Score one component across companies: array of 0..100 / null.
    function componentScores(key, better) {
      var vals = companies.map(function (c) { return num(c && c[key]); });
      var present = vals.filter(function (v) { return v !== null; });
      if (!present.length) return vals.map(function () { return null; });
      var min = Math.min.apply(null, present);
      var max = Math.max.apply(null, present);
      return vals.map(function (v) {
        if (v === null) return null;
        if (present.length === 1 || max === min) return 50;
        var t = (v - min) / (max - min);      // 0 = lowest, 1 = highest
        return (better === 'low' ? 1 - t : t) * 100;
      });
    }
    var out = companies.map(function () { return {}; });
    RADAR_AXES.forEach(function (axis) {
      var perComponent = axis.components.map(function (comp) {
        return componentScores(comp.key, comp.better);
      });
      companies.forEach(function (_, ci) {
        var scores = perComponent
          .map(function (arr) { return arr[ci]; })
          .filter(function (s) { return s !== null; });
        out[ci][axis.key] = scores.length
          ? scores.reduce(function (a, b) { return a + b; }, 0) / scores.length
          : null;
      });
    });
    return out;
  }

  // ------------------------------------------------------------------
  // Formatters. Every one returns '—' for null / NaN / Infinity, so
  // the UI can never print those words.
  // ------------------------------------------------------------------
  function fmtPct(v, digits) {
    var n = num(v);
    if (n === null) return '—';
    return (n * 100).toFixed(digits === undefined ? 1 : digits) + '%';
  }
  function fmtPctSigned(v, digits) {
    var n = num(v);
    if (n === null) return '—';
    return (n > 0 ? '+' : '') + fmtPct(n, digits);
  }
  function fmtX(v, digits) {
    var n = num(v);
    if (n === null) return '—';
    return n.toFixed(digits === undefined ? 2 : digits) + 'x';
  }
  // Entered-units money: thousands separators, no suffix (the section
  // header states the units). Trailing zeros trimmed.
  function fmtNum(v) {
    var n = num(v);
    if (n === null) return '—';
    var s = Math.abs(n) >= 1000 || Number.isInteger(n)
      ? n.toLocaleString('en-US', { maximumFractionDigits: 0 })
      : n.toLocaleString('en-US', { maximumFractionDigits: 2 });
    return s;
  }
  // Plain dollars, compact: $1.23B / $456M / $78.9K / $12.
  function fmtDollars(v) {
    var n = num(v);
    if (n === null) return '—';
    var sign = n < 0 ? '-' : '';
    var a = Math.abs(n);
    if (a >= 1e12) return sign + '$' + (a / 1e12).toFixed(2) + 'T';
    if (a >= 1e9) return sign + '$' + (a / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return sign + '$' + (a / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return sign + '$' + (a / 1e3).toFixed(1) + 'K';
    return sign + '$' + a.toFixed(2);
  }
  // Format a metric value according to its registry unit.
  function fmtMetric(metric, value) {
    if (num(value) === null) return '—';
    switch (metric && metric.unit) {
      case 'pct': return fmtPct(value);
      case 'x': return fmtX(value);
      case 'dollars': return fmtDollars(value);
      case 'money': return fmtNum(value);
      default: return fmtNum(value);
    }
  }

  // ------------------------------------------------------------------
  // Merge an imported company into an existing one (same ticker).
  //
  // Why: importing a single-company JSON used to always create a NEW
  // company, so data prepared elsewhere (e.g. financials extracted
  // from 10-Ks) landed in a duplicate instead of the company the user
  // had already set up with notes. mergeCompany folds the imported
  // company into the existing one:
  //
  //   * Years: union of both year lists (sorted, capped at 16 keeping
  //     the most recent; dropped years are reported). Every
  //     year-aligned array is realigned to the union.
  //   * Units: imported money values are converted into the EXISTING
  //     company's units (thousands/millions/billions are exact powers
  //     of 1000), so importing a thousands file into a millions
  //     company cannot silently corrupt magnitudes. KPI values are
  //     NOT converted (they are not necessarily money).
  //   * Values: imported fills blanks. Where both sides have a value
  //     and they differ, `overwrite` decides: false keeps the
  //     existing value and records a conflict; true takes the
  //     imported value. Equal values (within float tolerance after
  //     unit conversion) are not conflicts.
  //   * Row tables (segments, geography, KPI rows, add-backs, custom
  //     statement rows) merge by name/label, case-insensitive; new
  //     rows are appended.
  //   * Sources append, de-duplicated by URL + title.
  //   * Notes are NEVER overwritten in either mode: imported note
  //     text is appended to existing text (unless already contained),
  //     because the existing notes are the user's own writing.
  //   * Bullet lists (SWOT, priorities) union, de-duplicated.
  //   * Ticker, name, units, and id stay the existing company's.
  //
  // Inputs must already be full-shape companies (research.js runs
  // ensureCompanyShape on both). Neither input is mutated.
  // Returns { company, report } where report counts what happened:
  // { filled, overwritten, conflicts: [{path, year, existing,
  //   imported}], conflictCount, sourcesAdded, rowsAdded,
  //   yearsAdded: [], droppedYears: [] }.
  // ------------------------------------------------------------------
  function mergeCompany(existing, imported, overwrite) {
    var co = JSON.parse(JSON.stringify(existing));
    var imp = JSON.parse(JSON.stringify(imported));
    var report = { filled: 0, overwritten: 0, conflicts: [], conflictCount: 0,
      sourcesAdded: 0, rowsAdded: 0, yearsAdded: [], droppedYears: [] };
    var scale = unitsMultiplier(imp.units) / unitsMultiplier(co.units);

    // --- years: union, cap 16 (keep most recent) ---
    var yearSet = {};
    co.years.concat(imp.years).forEach(function (y) { yearSet[y] = true; });
    var years = Object.keys(yearSet).map(Number).sort(function (a, b) { return a - b; });
    if (years.length > 16) {
      report.droppedYears = years.slice(0, years.length - 16);
      years = years.slice(years.length - 16);
    }
    report.yearsAdded = years.filter(function (y) { return co.years.indexOf(y) < 0; });
    var oldYears = co.years, impYears = imp.years;
    co.years = years;

    function realign(values, fromYears) {
      var byYear = {};
      (values || []).forEach(function (v, i) { byYear[fromYears[i]] = num(v); });
      return years.map(function (y) {
        return Object.prototype.hasOwnProperty.call(byYear, y) ? byYear[y] : null;
      });
    }
    function sameVal(a, b) {
      return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
    }
    // Merge one year-aligned series. `money` applies unit conversion
    // to the imported side. Returns the merged aligned array.
    function mergeSeries(curValues, impValues, path, money) {
      var cur = realign(curValues, oldYears);
      var inc = realign(impValues, impYears).map(function (v) {
        return v === null ? null : (money ? v * scale : v);
      });
      return cur.map(function (cv, i) {
        var iv = inc[i];
        if (iv === null) return cv;
        if (cv === null) { report.filled++; return iv; }
        if (sameVal(cv, iv)) return cv;
        if (overwrite) { report.overwritten++; return iv; }
        report.conflictCount++;
        if (report.conflicts.length < 50) {
          report.conflicts.push({ path: path, year: years[i], existing: cv, imported: iv });
        }
        return cv;
      });
    }
    // Row tables matched by name: segments, geography, add-backs.
    function mergeRows(curRows, impRows, path, money) {
      var byName = {};
      curRows.forEach(function (r) {
        r.values = realign(r.values, oldYears);
        byName[String(r.name || '').trim().toLowerCase()] = r;
      });
      (impRows || []).forEach(function (r) {
        var key = String(r.name || '').trim().toLowerCase();
        if (key && byName[key]) {
          byName[key].values = mergeSeries(byName[key].values, r.values,
            path + ' "' + r.name + '"', money);
        } else {
          var added = { name: r.name, values: mergeSeries([], r.values,
            path + ' "' + r.name + '"', money) };
          curRows.push(added);
          if (key) byName[key] = added;
          report.rowsAdded++;
        }
      });
      return curRows;
    }
    function mergeNote(cur, inc) {
      cur = typeof cur === 'string' ? cur : '';
      inc = typeof inc === 'string' ? inc : '';
      if (!inc.trim()) return cur;
      if (!cur.trim()) { report.filled++; return inc; }
      if (cur.indexOf(inc.trim()) >= 0) return cur;
      report.filled++;
      return cur + '\n\n' + inc;
    }
    function mergeScalar(cur, inc, path) {
      var curBlank = cur === null || cur === undefined || cur === '';
      var incBlank = inc === null || inc === undefined || inc === '';
      if (incBlank) return cur;
      if (curBlank) { report.filled++; return inc; }
      if (cur === inc) return cur;
      if (overwrite) { report.overwritten++; return inc; }
      report.conflictCount++;
      if (report.conflicts.length < 50) {
        report.conflicts.push({ path: path, year: null, existing: cur, imported: inc });
      }
      return cur;
    }
    function mergeBullets(cur, inc) {
      var seen = {};
      var out = [];
      (cur || []).concat(inc || []).forEach(function (b) {
        var s = String(b || '').trim();
        if (s && !seen[s]) { seen[s] = true; out.push(s); }
      });
      if (out.length > (cur || []).length) report.filled += out.length - (cur || []).length;
      return out;
    }

    // --- Knowing the Company ---
    var k = co.knowing, ik = imp.knowing;
    k.segments = mergeRows(k.segments, ik.segments, 'Segments', true);
    k.segmentsNotes = mergeNote(k.segmentsNotes, ik.segmentsNotes);
    k.revChars.recurring = mergeSeries(k.revChars.recurring, ik.revChars.recurring,
      'Recurring revenue', true);
    k.revChars.services = mergeSeries(k.revChars.services, ik.revChars.services,
      'Services/other revenue', true);
    k.revChars.notes = mergeNote(k.revChars.notes, ik.revChars.notes);
    k.geography = mergeRows(k.geography, ik.geography, 'Geography', true);
    k.geographyNotes = mergeNote(k.geographyNotes, ik.geographyNotes);
    ['insiderPct', 'dualClass', 'founderVotingPct', 'topHolders', 'numCustomers']
      .forEach(function (f) {
        k.stakeholders[f] = mergeScalar(k.stakeholders[f], ik.stakeholders[f],
          'Stakeholders.' + f);
      });
    k.stakeholders.notes = mergeNote(k.stakeholders.notes, ik.stakeholders.notes);
    // KPIs: periods union (existing order first), rows by name, no scaling.
    var periods = k.kpis.periods.slice();
    ik.kpis.periods.forEach(function (p) { if (periods.indexOf(p) < 0) periods.push(p); });
    function realignPeriods(values, fromPeriods) {
      var byP = {};
      (values || []).forEach(function (v, i) { byP[fromPeriods[i]] = num(v); });
      return periods.map(function (p) {
        return Object.prototype.hasOwnProperty.call(byP, p) ? byP[p] : null;
      });
    }
    var kpiByName = {};
    k.kpis.rows.forEach(function (r) {
      r.values = realignPeriods(r.values, k.kpis.periods);
      kpiByName[String(r.name || '').trim().toLowerCase()] = r;
    });
    ik.kpis.rows.forEach(function (r) {
      var key = String(r.name || '').trim().toLowerCase();
      var inc = realignPeriods(r.values, ik.kpis.periods);
      if (key && kpiByName[key]) {
        var cur = kpiByName[key].values;
        kpiByName[key].values = cur.map(function (cv, i) {
          var iv = inc[i];
          if (iv === null) return cv;
          if (cv === null) { report.filled++; return iv; }
          if (sameVal(cv, iv)) return cv;
          if (overwrite) { report.overwritten++; return iv; }
          report.conflictCount++;
          if (report.conflicts.length < 50) {
            report.conflicts.push({ path: 'KPI "' + r.name + '"', year: periods[i],
              existing: cv, imported: iv });
          }
          return cv;
        });
      } else {
        var addedKpi = { name: r.name, values: inc };
        inc.forEach(function (v) { if (v !== null) report.filled++; });
        k.kpis.rows.push(addedKpi);
        if (key) kpiByName[key] = addedKpi;
        report.rowsAdded++;
      }
    });
    k.kpis.periods = periods;
    k.kpiNotes = mergeNote(k.kpiNotes, ik.kpiNotes);

    // --- Sources: append, dedupe by URL + title ---
    var srcSeen = {};
    co.sources.forEach(function (s) { srcSeen[(s.url || '') + '|' + (s.title || '')] = true; });
    imp.sources.forEach(function (s) {
      var key = (s.url || '') + '|' + (s.title || '');
      if (!srcSeen[key]) { co.sources.push(s); srcSeen[key] = true; report.sourcesAdded++; }
    });
    co.sourcesNotes = mergeNote(co.sourcesNotes, imp.sourcesNotes);

    // --- Financials ---
    var f = co.financials, impF = imp.financials;
    ['income', 'balance', 'cashflow'].forEach(function (stmt) {
      var keys = {};
      Object.keys(f[stmt]).concat(Object.keys(impF[stmt]))
        .forEach(function (key) { keys[key] = true; });
      Object.keys(keys).forEach(function (key) {
        f[stmt][key] = mergeSeries(f[stmt][key] || [], impF[stmt][key] || [],
          stmt + '.' + key, true);
      });
      // Custom rows matched by label; values live in customValues by key.
      var byLabel = {};
      f.customRows[stmt].forEach(function (r) {
        f.customValues[r.key] = realign(f.customValues[r.key] || [], oldYears);
        byLabel[String(r.label || '').trim().toLowerCase()] = r;
      });
      impF.customRows[stmt].forEach(function (r) {
        var labelKey = String(r.label || '').trim().toLowerCase();
        if (labelKey && byLabel[labelKey]) {
          var target = byLabel[labelKey];
          f.customValues[target.key] = mergeSeries(f.customValues[target.key],
            impF.customValues[r.key] || [], stmt + ' custom "' + r.label + '"', true);
        } else {
          var newKey = r.key;
          while (f.customValues[newKey]) newKey = newKey + '-imp';
          f.customRows[stmt].push({ key: newKey, label: r.label });
          f.customValues[newKey] = mergeSeries([], impF.customValues[r.key] || [],
            stmt + ' custom "' + r.label + '"', true);
          report.rowsAdded++;
        }
      });
    });
    f.market.sharePrice = mergeScalar(f.market.sharePrice, impF.market.sharePrice,
      'Share price');
    f.market.priceDate = mergeScalar(f.market.priceDate, impF.market.priceDate,
      'Share price date');
    f.nonGaap.opIncome = mergeSeries(f.nonGaap.opIncome, impF.nonGaap.opIncome,
      'Non-GAAP operating income', true);
    f.nonGaap.netIncome = mergeSeries(f.nonGaap.netIncome, impF.nonGaap.netIncome,
      'Non-GAAP net income', true);
    f.nonGaap.addBacks = mergeRows(f.nonGaap.addBacks, impF.nonGaap.addBacks,
      'Add-back', true);
    // Quarterly: periods union, money lines scaled.
    var qPeriods = f.quarterly.periods.slice();
    impF.quarterly.periods.forEach(function (p) {
      if (qPeriods.indexOf(p) < 0) qPeriods.push(p);
    });
    ['revenue', 'netIncome', 'ocf', 'capex'].forEach(function (key) {
      var curByP = {}, incByP = {};
      (f.quarterly[key] || []).forEach(function (v, i) {
        curByP[f.quarterly.periods[i]] = num(v);
      });
      (impF.quarterly[key] || []).forEach(function (v, i) {
        var nv = num(v);
        incByP[impF.quarterly.periods[i]] = nv === null ? null : nv * scale;
      });
      f.quarterly[key] = qPeriods.map(function (p) {
        var cv = Object.prototype.hasOwnProperty.call(curByP, p) ? curByP[p] : null;
        var iv = Object.prototype.hasOwnProperty.call(incByP, p) ? incByP[p] : null;
        if (iv === null) return cv;
        if (cv === null) { report.filled++; return iv; }
        if (sameVal(cv, iv)) return cv;
        if (overwrite) { report.overwritten++; return iv; }
        report.conflictCount++;
        if (report.conflicts.length < 50) {
          report.conflicts.push({ path: 'Quarterly ' + key, year: p,
            existing: cv, imported: iv });
        }
        return cv;
      });
    });
    f.quarterly.periods = qPeriods;
    ['income', 'balance', 'cashflow', 'market', 'nonGaap', 'quarterly']
      .forEach(function (key) { f.notes[key] = mergeNote(f.notes[key], impF.notes[key]); });

    // --- Analysis / Red Flags / SWOT / Strategy / Thesis ---
    co.analysisNotes = mergeNote(co.analysisNotes, imp.analysisNotes);
    var rf = co.redFlags, irf = imp.redFlags;
    ['relatedParty', 'conflicts'].forEach(function (key) {
      if (overwrite) rf[key].found = !!irf[key].found;
      else if (!rf[key].found && irf[key].found) { rf[key].found = true; report.filled++; }
      rf[key].notes = mergeNote(rf[key].notes, irf[key].notes);
    });
    rf.comp.ceoPay = mergeScalar(rf.comp.ceoPay, irf.comp.ceoPay, 'CEO pay');
    rf.comp.pctStock = mergeScalar(rf.comp.pctStock, irf.comp.pctStock, 'CEO % in stock');
    rf.comp.notes = mergeNote(rf.comp.notes, irf.comp.notes);
    rf.shenanigansNotes = mergeNote(rf.shenanigansNotes, irf.shenanigansNotes);
    ['strengths', 'weaknesses', 'opportunities', 'threats'].forEach(function (q) {
      co.swot[q] = mergeBullets(co.swot[q], imp.swot[q]);
      co.swot.notes[q] = mergeNote(co.swot.notes[q], imp.swot.notes[q]);
    });
    co.strategy.priorities = mergeBullets(co.strategy.priorities, imp.strategy.priorities);
    co.strategy.prioritiesNotes = mergeNote(co.strategy.prioritiesNotes,
      imp.strategy.prioritiesNotes);
    co.strategy.investingNotes = mergeNote(co.strategy.investingNotes,
      imp.strategy.investingNotes);
    ['sentence', 'buyDate', 'reviewDate', 'sellTriggers'].forEach(function (field) {
      co.thesis[field] = mergeScalar(co.thesis[field], imp.thesis[field],
        'Thesis.' + field);
    });
    co.thesis.notes = mergeNote(co.thesis.notes, imp.thesis.notes);

    return { company: co, report: report };
  }

  var ResearchCalc = {
    num: num, isNum: isNum, div: div, pctChange: pctChange,
    growthSeries: growthSeries, at: at, avgWithPrior: avgWithPrior,
    UNITS_MULTIPLIER: UNITS_MULTIPLIER, unitsMultiplier: unitsMultiplier,
    mixShares: mixShares, recurringPctSeries: recurringPctSeries,
    kpiGrowth: kpiGrowth,
    grossProfitSeries: grossProfitSeries, fcfSeries: fcfSeries,
    marginSeries: marginSeries, commonSizeSeries: commonSizeSeries,
    cagr: cagr, cagrForSeries: cagrForSeries, longestCagr: longestCagr,
    taxRate: taxRate, latestIndex: latestIndex,
    METRICS: METRICS, metricByKey: metricByKey, computeAll: computeAll,
    traffic: traffic, DEFAULT_THRESHOLDS: DEFAULT_THRESHOLDS,
    ocfVsNiCheck: ocfVsNiCheck, checkboxLight: checkboxLight,
    ttm: ttm, indexSeries: indexSeries,
    RADAR_AXES: RADAR_AXES, radarScores: radarScores,
    mergeCompany: mergeCompany,
    fmtPct: fmtPct, fmtPctSigned: fmtPctSigned, fmtX: fmtX,
    fmtNum: fmtNum, fmtDollars: fmtDollars, fmtMetric: fmtMetric
  };

  if (typeof window !== 'undefined') window.ResearchCalc = ResearchCalc;
  if (typeof module !== 'undefined' && module.exports) module.exports = ResearchCalc;
})();
