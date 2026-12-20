/* SPDX-License-Identifier: AGPL-3.0-only */
'use strict';

const setupWeavePage = ({ reduced, mulberry, TAU }) => {
  /* ── 1. 程序化版画纸面微噪点 ────────────────────────────────────────── */
  const grainEl = document.querySelector('.paper-grain');
  if (grainEl) {
    const S = 180;
    const gc = document.createElement('canvas');
    gc.width = gc.height = S;
    const gx = gc.getContext('2d');
    const img = gx.createImageData(S, S);
    const rn = mulberry(20261219);
    for (let i = 0; i < img.data.length; i += 4) {
      const r = rn();
      if (r < 0.56) continue;
      const dark = r < 0.84;
      img.data[i] = dark ? 28 : 14;
      img.data[i + 1] = dark ? 32 : 56;
      img.data[i + 2] = dark ? 40 : 180;
      img.data[i + 3] = Math.round((r - 0.56) * (dark ? 44 : 26));
    }
    gx.putImageData(img, 0, 0);
    grainEl.style.backgroundImage = `url(${gc.toDataURL()})`;
  }

  /* ── 2. 滚入显现 & 代码一键复制 ─────────────────────────────────────── */
  const reveals = document.querySelectorAll('[data-reveal]');
  if (!reduced && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          io.unobserve(entry.target);
        }
      }
    }, { threshold: 0.08 });
    reveals.forEach((el) => io.observe(el));
  } else {
    reveals.forEach((el) => el.classList.add('is-visible'));
  }

  document.querySelectorAll('[data-copy-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const code = btn.parentElement?.querySelector('code')?.textContent ?? '';
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        const orig = btn.textContent;
        btn.textContent = btn.dataset.copiedLabel || 'Copied';
        setTimeout(() => { btn.textContent = orig; }, 1600);
      } catch {
        // 静默降级
      }
    });
  });

  /* ── 2B. 中等宽度（768px–1140px 分屏浏览器/窄桌面）等比舞台缩放 ─────────
   * 保留桌面端完整的 F2 斜向航迹、铜版海浪架构蓝图、G3 同心星盘构图，
   * 绝不降级为堆叠列表；仅在 <= 767px 才交由专属 9:16 手机端海报接管。 */
  const SCALED_STAGES = [
    { sel: '[data-wake-stage]', baseW: 1140, baseH: 680, mobW: 390, mobH: 700, mobMaxW: 460 },
    { sel: '[data-arch-stage]', baseW: 1140, baseH: 690, mobW: 390, mobH: 746, mobMaxW: 460 },
    { sel: '[data-astro-stage]', baseW: 1140, baseH: 790 },
  ];

  function clearStageScale(el) {
    el.style.width = '';
    el.style.height = '';
    el.style.minHeight = '';
    el.style.transformOrigin = '';
    el.style.transform = '';
    el.style.marginBottom = '';
    el.style.marginLeft = '';
    el.dataset.stageScale = '1';
  }

  function syncScaledStages() {
    const vw = window.innerWidth;
    for (const cfg of SCALED_STAGES) {
      const el = document.querySelector(cfg.sel);
      if (!el || !el.parentElement) continue;
      const parent = el.parentElement;
      const cs = getComputedStyle(parent);
      const availW = parent.clientWidth - parseFloat(cs.paddingLeft || '0') - parseFloat(cs.paddingRight || '0');

      if (vw < 768) {
        if (cfg.mobW && cfg.mobH && availW > 0) {
          const targetW = Math.min(availW, cfg.mobMaxW || availW);
          const s = targetW / cfg.mobW;
          const offsetX = Math.max(0, (availW - targetW) * 0.5);
          el.style.width = `${cfg.mobW}px`;
          el.style.height = `${cfg.mobH}px`;
          el.style.minHeight = `${cfg.mobH}px`;
          el.style.transformOrigin = 'top left';
          el.style.transform = `scale(${s.toFixed(5)})`;
          el.style.marginBottom = `${-(cfg.mobH * (1 - s)).toFixed(2)}px`;
          el.style.marginLeft = offsetX > 0.5 ? `${offsetX.toFixed(1)}px` : '';
          el.dataset.stageScale = s.toFixed(5);
        } else {
          clearStageScale(el);
        }
        continue;
      }

      if (availW > 0 && availW < cfg.baseW - 1) {
        const s = availW / cfg.baseW;
        el.style.width = `${cfg.baseW}px`;
        el.style.height = `${cfg.baseH}px`;
        el.style.minHeight = `${cfg.baseH}px`;
        el.style.transformOrigin = 'top left';
        el.style.transform = `scale(${s.toFixed(5)})`;
        el.style.marginBottom = `${-(cfg.baseH * (1 - s)).toFixed(2)}px`;
        el.style.marginLeft = '';
        el.dataset.stageScale = s.toFixed(5);
      } else {
        clearStageScale(el);
      }
    }
  }
  syncScaledStages();

  /* ── 3. 全局克制测绘准星落点涟漪 & F2 大分度圆盘 72 刻度注入 ─────────── */
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const mkSvg = (tag, attrs) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    return el;
  };

  const wakeTicksMount = document.querySelector('[data-wake-dial-ticks]');
  if (wakeTicksMount) {
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * TAU;
      const major = i % 6 === 0;
      const r1 = 246;
      const r2 = major ? 231 : 239;
      wakeTicksMount.appendChild(mkSvg('line', {
        x1: (Math.cos(a) * r1).toFixed(1),
        y1: (Math.sin(a) * r1).toFixed(1),
        x2: (Math.cos(a) * r2).toFixed(1),
        y2: (Math.sin(a) * r2).toFixed(1),
        stroke: major ? 'rgba(14,56,214,0.44)' : 'rgba(15,18,24,0.22)',
        'stroke-width': major ? 1.15 : 0.7,
      }));
    }
  }

  function spawnTapReticle(x, y, onDark) {
    const strokeCol = onDark ? '#F6F7F3' : '#1E232E';
    const dotCol = onDark ? '#F6F7F3' : '#0E38D6';
    const svg = mkSvg('svg', { class: 'ww-tap', viewBox: '0 0 60 60' });
    svg.style.transform = `translate3d(${x}px, ${y}px, 0)`;

    if (!reduced) {
      const ring = mkSvg('g', { class: 'ww-ring' });
      ring.appendChild(mkSvg('circle', { cx: 30, cy: 30, r: 17.5, fill: 'none', stroke: strokeCol, 'stroke-width': 0.65 }));
      ring.appendChild(mkSvg('circle', { cx: 30, cy: 30, r: 23, fill: 'none', stroke: '#0E38D6', 'stroke-width': 0.55, 'stroke-dasharray': '1.6 3.8' }));
      const ticks = mkSvg('g', { class: 'ww-ticks' });
      [0, 90, 180, 270].forEach((deg) => {
        ticks.appendChild(mkSvg('line', {
          x1: 30, y1: 3, x2: 30, y2: 9.5,
          stroke: strokeCol, 'stroke-width': 0.7,
          transform: `rotate(${deg + 14} 30 30)`,
        }));
      });
      svg.appendChild(ring);
      svg.appendChild(ticks);
    }
    svg.appendChild(mkSvg('circle', { class: 'ww-dot', cx: 30, cy: 30, r: 2.5, fill: dotCol }));
    document.body.appendChild(svg);
    setTimeout(() => svg.remove(), 650);
  }

  let lastTapMs = 0;
  window.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    const now = performance.now();
    if (now - lastTapMs < 55) return;
    lastTapMs = now;
    const onDark = Boolean(ev.target?.closest?.('.dedication, pre, .slits-stage__plate'));
    spawnTapReticle(ev.clientX, ev.clientY, onDark);
  }, { capture: true, passive: true });

  // M1 窄屏极简双线菜单抽屉交互
  const topbarEl = document.querySelector('[data-topbar]');
  const menuToggleBtn = document.querySelector('[data-menu-toggle]');
  if (topbarEl && menuToggleBtn) {
    const closeMenu = () => {
      topbarEl.classList.remove('is-open');
      menuToggleBtn.setAttribute('aria-expanded', 'false');
    };
    menuToggleBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const open = topbarEl.classList.toggle('is-open');
      menuToggleBtn.setAttribute('aria-expanded', String(open));
    });
    topbarEl.querySelectorAll('.topbar__nav a').forEach((link) => {
      link.addEventListener('click', closeMenu);
    });
    document.addEventListener('click', (ev) => {
      if (topbarEl.classList.contains('is-open') && !topbarEl.contains(ev.target)) {
        closeMenu();
      }
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') closeMenu();
    });
  }

  return syncScaledStages;
};
