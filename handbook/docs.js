// Shared behaviour of every docs page. Page-specific toys live in a <script> at the end of their page.
// Each feature runs in its own try block, so one broken element does not stop the others.
(() => {
  const root = document.documentElement;
  const thisScript = document.currentScript;
  // Fixed interface words. Translate them here for a handbook in another language.
  const LABELS = {
    theme: '◐ Theme', play: '▶ Play', pause: '❚❚ Pause', restart: 'Restart',
    prev: 'Previous step', next: 'Next step',
  };
  const guard = (name, fn) => { try { fn(); } catch (e) { console.error(`docs.js: ${name}:`, e); } };

  // ---- Theme toggle (preference stored per viewer; the page works without storage) ----
  guard('theme', () => {
    try { const t = localStorage.getItem('docs-theme'); if (t) root.dataset.theme = t; } catch (e) {}
    const btn = document.getElementById('themeToggle');
    if (btn) btn.textContent = LABELS.theme;
    btn?.addEventListener('click', () => {
      const dark = root.dataset.theme ? root.dataset.theme === 'dark'
        : matchMedia('(prefers-color-scheme: dark)').matches;
      root.dataset.theme = dark ? 'light' : 'dark';
      try { localStorage.setItem('docs-theme', root.dataset.theme); } catch (e) {}
    });
  });

  // ---- Shared arrowheads for every svg.diagram (#arrow, #arrow-accent), injected once ----
  guard('arrows', () => {
    if (document.getElementById('arrow')) return;
    const holder = document.createElement('div');
    holder.innerHTML = '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>' +
      '<marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrowhead"/></marker>' +
      '<marker id="arrow-accent" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrowhead accent"/></marker>' +
      '</defs></svg>';
    document.body.prepend(holder.firstChild);
  });

  // ---- Site navigation: build_nav.py marks the current page; this is the fallback ----
  guard('nav', () => {
    if (document.querySelector('nav.site a[aria-current]')) return;
    const here = location.pathname.split('/').pop() || 'index.html';
    document.querySelectorAll('nav.site a').forEach(a => {
      if ((a.getAttribute('href') || '').split('#')[0] === here) a.setAttribute('aria-current', 'page');
    });
  });

  // ---- Height of the sticky site navigation as --nav-h, so the page menu and anchors stay below it ----
  guard('navheight', () => {
    const nav = document.querySelector('nav.site');
    if (!nav) return;
    const set = () => root.style.setProperty('--nav-h', nav.offsetHeight + 'px');
    set();
    if (window.ResizeObserver) new ResizeObserver(set).observe(nav); else addEventListener('resize', set);
  });

  // ---- Page table of contents from section > h2 (categories as the top level when present) ----
  guard('toc', () => {
    const toc = document.getElementById('toc');
    if (!toc) return;
    const sections = [...document.querySelectorAll('main section[id]')];
    const link = (id, text) => { const a = document.createElement('a'); a.href = '#' + id; a.textContent = text; return a; };
    const item = s => { const h = s.querySelector('h2'); if (!h) return null; const li = document.createElement('li'); li.append(link(s.id, h.textContent)); return li; };
    const cats = [...document.querySelectorAll('main .category[id]')];
    if (cats.length) {
      cats.forEach(c => {
        const li = document.createElement('li'); li.className = 'toc-cat';
        const num = c.querySelector('.cat-num')?.textContent ?? '', title = c.querySelector('.cat-title')?.textContent ?? c.id;
        li.append(link(c.id, num ? `${num}. ${title}` : title));
        const sub = document.createElement('ol');
        c.querySelectorAll('section[id]').forEach(s => { const x = item(s); if (x) sub.appendChild(x); });
        li.appendChild(sub); toc.appendChild(li);
      });
    } else sections.forEach(s => { const x = item(s); if (x) toc.appendChild(x); });
    const links = [...toc.querySelectorAll('a')];
    const spy = new IntersectionObserver(entries => entries.forEach(e => {
      if (e.isIntersecting) links.forEach(a => a.classList.toggle('active', a.getAttribute('href') === '#' + e.target.id));
    }), { rootMargin: '-30% 0px -60% 0px' });
    sections.forEach(s => spy.observe(s));
  });

  // ---- Source refs → the file, in the local checkout or as a permalink ----
  // <meta name="docs-repo-root" content="../../">: path from the page to the repo root (local files, no line jump).
  // <meta name="docs-repo-url" content="https://host/owner/repo/blob/<sha or branch>/">: permalinks;
  //   line ranges become #L120-L145. With both metas, a page opened as a local file (file:) links into
  //   the checkout and a page served over HTTP (a hosted site, or the docs served by the app) uses the URL.
  // <meta name="docs-repo-sha" content="<sha>">: shown in the tooltip.
  guard('refs', () => {
    const meta = n => document.querySelector(`meta[name="${n}"]`)?.content;
    const repoRoot = meta('docs-repo-root'), repoUrl = meta('docs-repo-url'), sha = meta('docs-repo-sha');
    if (repoRoot === undefined && !repoUrl) return;
    const useUrl = !!repoUrl && (repoRoot === undefined || location.protocol !== 'file:');
    document.querySelectorAll('a.ref[data-ref]').forEach(a => {
      const [path, lines] = a.dataset.ref.split(':');
      const [lo, hi] = (lines || '').split('-');
      a.href = useUrl ? repoUrl + path + (lo ? `#L${lo}${hi ? `-L${hi}` : ''}` : '') : repoRoot + path;
      a.title = lines ? `${path}, lines ${lines}${sha ? ` (as of ${sha})` : ''}` : path;
      a.target = '_blank'; a.rel = 'noopener';
    });
  });

  // ---- Stepper (dimming applies only once .ready is set, so no-JS and print show everything) ----
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.querySelectorAll('.stepper').forEach(fig => guard('stepper', () => {
    const caps = [...fig.querySelectorAll('.captions li')];
    const n = caps.length; if (!n) return;
    let i = 1, timer = null;
    const ctr = document.createElement('div');
    ctr.className = 'controls';
    ctr.innerHTML = `<button type="button" data-a="reset" aria-label="${LABELS.restart}">⟲</button>` +
      `<button type="button" data-a="prev" aria-label="${LABELS.prev}">◀</button>` +
      `<button type="button" data-a="play">${LABELS.play}</button>` +
      `<button type="button" data-a="next" aria-label="${LABELS.next}">▶|</button>` +
      '<div class="progress"><span></span></div><span class="muted step-count" style="font-size:.85rem"></span>';
    fig.appendChild(ctr);
    const bar = ctr.querySelector('.progress span'), count = ctr.lastElementChild, playBtn = ctr.querySelector('[data-a=play]');
    const render = () => {
      fig.querySelectorAll('[data-step]').forEach(el => {
        const k = +el.dataset.step;
        el.classList.toggle('on', k <= i);
        el.classList.toggle('current', k === i);
      });
      fig.querySelectorAll('[data-only-step]').forEach(el => el.classList.toggle('current', +el.dataset.onlyStep === i));
      caps.forEach((li, k) => li.classList.toggle('current', k + 1 === i));
      bar.style.width = (i / n * 100) + '%';
      count.textContent = `${i} / ${n}`;
    };
    const stop = () => { clearInterval(timer); timer = null; playBtn.textContent = LABELS.play; };
    const play = () => {
      if (i >= n) i = 1, render();
      playBtn.textContent = LABELS.pause;
      timer = setInterval(() => { if (i < n) { i++; render(); } else stop(); }, 2200);
    };
    ctr.addEventListener('click', e => {
      const a = e.target.closest('button')?.dataset.a; if (!a) return;
      if (a === 'play') return timer ? stop() : play();
      stop();
      if (a === 'next' && i < n) i++;
      if (a === 'prev' && i > 1) i--;
      if (a === 'reset') i = 1;
      render();
    });
    fig.tabIndex = 0;
    fig.addEventListener('keydown', e => {
      if (e.key === 'ArrowRight' && i < n) { stop(); i++; render(); }
      if (e.key === 'ArrowLeft' && i > 1) { stop(); i--; render(); }
    });
    if ('autoplay' in fig.dataset && !reduce) {
      new IntersectionObserver((es, o) => { if (es[0].isIntersecting) { play(); o.disconnect(); } }, { threshold: .6 }).observe(fig);
    }
    fig.classList.add('ready');
    render();
  }));

  // ---- Shared helpers for page toys ----
  const SUP = { '-': '⁻', 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };
  // Round to `sig` significant digits. Use it on a slider value before the model uses it, so shown = computed.
  const snap = (v, sig = 3) => (v === 0 || !Number.isFinite(v)) ? v : +v.toPrecision(sig);
  // Scientific notation for readers: 1.16 × 10³. Plain fixed notation for 0.01 <= |v| < 10⁴, and "0" for zero.
  const sci = (v, sig = 3) => {
    if (!Number.isFinite(v)) return '—';
    if (v === 0) return '0';
    const a = Math.abs(v);
    if (a >= 0.01 && a < 1e4) return String(snap(v, sig));
    const [m, e] = v.toExponential(sig - 1).split('e');
    return `${m} × 10${String(+e).split('').map(c => SUP[c]).join('')}`;
  };
  window.docs = {
    $: id => document.getElementById(id),
    LABELS,
    // Fixed decimals; a non-zero value that would print as all zeros ("0.0000") falls back to sci().
    fmt: (v, d = 3) => {
      if (!Number.isFinite(v)) return '—';
      const s = v.toFixed(d);
      return (v !== 0 && /^-?0\.?0*$/.test(s)) ? sci(v) : s;
    },
    sci, snap,
    // Pixel-snap a coordinate for a 1 px line, so it does not flicker between two pixels.
    px: x => Math.round(x) + 0.5,
    clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v)),
    bind: (ids, fn) => { ids.forEach(id => document.getElementById(id)?.addEventListener('input', fn)); fn(); },
    // Legend inside a toy SVG: one row per series, a line sample in the series' own stroke, width and dash, then its name.
    // items: [{ label, stroke, dash, width, marker }]; marker: 'circle' | 'circle-open' | 'square' draws a point sample.
    // Returns SVG markup; place it in an empty corner of the plot (x, y = top-left of the legend box).
    legend: (items, x, y, { dy = 16, len = 22 } = {}) => {
      const rows = items.map((it, k) => {
        const yy = y + 8 + k * dy, w = it.width ?? 2, st = it.stroke ?? 'var(--fg)';
        const line = it.marker && !it.line ? '' : `<line x1="${x}" x2="${x + len}" y1="${yy}" y2="${yy}" stroke="${st}" stroke-width="${w}"${it.dash ? ` stroke-dasharray="${it.dash}"` : ''}/>`;
        const mk = !it.marker ? '' : it.marker === 'square'
          ? `<rect x="${x + len / 2 - 3.5}" y="${yy - 3.5}" width="7" height="7" fill="${st}"/>`
          : `<circle cx="${x + len / 2}" cy="${yy}" r="3.5" fill="${it.marker === 'circle-open' ? 'var(--surface)' : st}" stroke="${st}" stroke-width="1.5"/>`;
        return line + mk + `<text class="legend" x="${x + len + 6}" y="${yy + 4}">${it.label}</text>`;
      }).join('');
      return `<g class="legend">${rows}</g>`;
    },
    // An example of a shared numeric helper: the error function (Abramowitz–Stegun 7.1.26, |err| < 1.5e-7).
    erf: x => {
      const s = Math.sign(x); x = Math.abs(x);
      const t = 1 / (1 + 0.3275911 * x);
      return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x));
    },
  };

  // ---- Short names: the first API, CSV … in each section links to the glossary, with a hover tip ----
  // glossary.js (written by build_glossary.py from glossary.html, loaded by a script tag that build_nav.py
  // adds before docs.js) sets window.docsGlossary. The page text spells a short name out once per page;
  // the mark is per section. Skipped on the glossary page and inside links, code, maths, figures, toys,
  // headings, summaries and table headers. Plurals ("APIs") are marked too. Touch: a tap opens the entry.
  const SKIP = 'a, code, pre, kbd, samp, math, svg, script, style, h1, h2, h3, h4, h5, h6, button, label, select, ' +
    'textarea, nav, summary, th, .toy, .readout, .crumbs, .did, .badge, .audience, dl.glossary, figure.toy-fig, .term-tip';
  function markTerms() {
    const terms = window.docsGlossary, main = document.querySelector('main');
    if (!Array.isArray(terms) || !terms.length || !main || document.querySelector('dl.glossary')) return;
    const byForm = new Map();
    terms.forEach(t => t.forms.forEach(f => byForm.set(f, t)));
    const esc = f => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const forms = [...byForm.keys()].sort((a, b) => b.length - a.length).map(esc).join('|');
    let re;
    try { re = new RegExp(`(?<![\\w&-])(${forms})(s?)(?![\\w&]|-\\w)`, 'g'); }
    catch (e) { return; } // very old browsers without lookbehind: no marks
    const seen = new WeakMap(); // scope → Set of glossary ids already marked there
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT, {
      acceptNode: n => (!n.nodeValue.trim() || n.parentElement.closest(SKIP)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const nodes = []; for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
    const tip = document.createElement('div');
    tip.className = 'term-tip'; tip.id = 'docs-term-tip'; tip.setAttribute('role', 'tooltip'); tip.hidden = true;
    document.body.append(tip);
    nodes.forEach(node => {
      const scope = node.parentElement.closest('section, header') || main;
      if (!seen.has(scope)) seen.set(scope, new Set());
      const done = seen.get(scope), text = node.nodeValue;
      let last = 0, frag = null, m;
      re.lastIndex = 0;
      while ((m = re.exec(text))) {
        const t = byForm.get(m[1]);
        if (done.has(t.id)) continue;
        done.add(t.id);
        frag = frag || document.createDocumentFragment();
        frag.append(text.slice(last, m.index));
        const a = document.createElement('a');
        a.className = 'term'; a.href = `glossary.html#${t.id}`; a.dataset.tip = t.tip; a.textContent = m[1] + m[2];
        a.setAttribute('aria-describedby', tip.id);
        frag.append(a);
        last = m.index + m[0].length;
      }
      if (frag) { frag.append(text.slice(last)); node.replaceWith(frag); }
    });
    const show = a => {
      tip.textContent = a.dataset.tip; tip.hidden = false;
      const r = a.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
      const x = Math.max(8, Math.min(r.left, innerWidth - w - 8));
      const y = r.bottom + 6 + h > innerHeight ? r.top - h - 6 : r.bottom + 6;
      tip.style.left = `${x}px`; tip.style.top = `${y}px`;
    };
    const hide = () => { tip.hidden = true; };
    main.querySelectorAll('a.term').forEach(a => {
      a.addEventListener('mouseenter', () => show(a)); a.addEventListener('mouseleave', hide);
      a.addEventListener('focus', () => show(a)); a.addEventListener('blur', hide);
    });
    addEventListener('scroll', hide, { passive: true });
  }
  guard('glossary', () => {
    if (window.docsGlossary) markTerms();
    else if (thisScript) { // fallback when the page has no glossary.js script tag
      const g = document.createElement('script');
      g.src = new URL('glossary.js', thisScript.src).href;
      g.onload = () => guard('glossary', markTerms); // a site without glossary.js simply has no marks
      document.head.append(g);
    }
  });
})();
