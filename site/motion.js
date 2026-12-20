/* SPDX-License-Identifier: AGPL-3.0-only */
/* WakeWeave 原创航海物理动效引擎（纯净原创 · 护内存按需休眠）
 * 五大原生模块：
 *   1. 全屏程序化版画纸面微噪点 + 克制测绘准星落点涟漪
 *   2. 首屏「活体海面与尾流场」：2,600 颗随涌浪起伏、紧束潮汐带的海沫粒子（光标犁过激起 V 形船尾水痕）+ 沿航迹破界反色飞燕 + 4 圈差速星轨
 *   3. `[01*] 它的一天` 纯正 F2 空气感舞台：
 *      - 72 刻度天文大圆盘 + 内虚线环双向差速阻尼 + 三层浅色半透明多边形折面视差
 *      - 跨浪蓝白双刃超长罗盘长指针（二阶弹簧转向四时刻 & 支持亲手拨动，针刃扫过海面实时拨开海沫飞溅！）
 *      - 沿航迹奔流的电光蓝信号流光彗星 + 950 颗真实向右上流淌的按需休眠动态洋流粒子
 *      - 垂直二进制电报丝线微闪 + 铜版三桅白帆船顺航向滑行 + 12:00 自主二连心跳脉冲
 *   4. N 路暗房第二幕可按住拖拽的清瘦精密长针表盘（双环正负差速拖尾 + 二阶弹簧吸附 + 4 块蓝晒碎片景深浮沉）
 *   5. 严格按视口可见性互斥休眠：任何时刻最多 1 张画布运行，护住 8GB Mac 流畅度
 */
(() => {
  'use strict';

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const finePointer = window.matchMedia('(pointer: fine)').matches;
  const TAU = Math.PI * 2;
  const RAD = Math.PI / 180;
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const mulberry = (seed) => {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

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

  /* ── 4. `[01*] 它的一天` 纯正 F2 跨浪双刃长指针 ＋ 流光彗星 ＋ 指针划浪粒子 ── */
  const wakeStage = document.querySelector('[data-wake-stage]');
  const wakePointer = document.querySelector('[data-wake-pointer]');
  const wakeMobilePointer = document.querySelector('[data-wake-mobile-pointer]');
  const wakeMobileTicks = document.querySelector('[data-wake-mobile-ticks]');
  const wakeDialTicks = document.querySelector('[data-wake-dial-ticks]');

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

  // M2 窄屏大刻度圆盘注入 60 根精致刻度线（半径 76..84，与 390×700 正圆罗盘严丝合缝）
  if (wakeMobileTicks) {
    const NS = 'http://www.w3.org/2000/svg';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 60; i++) {
      const rad = (i * 6 - 90) * RAD;
      const major = i % 5 === 0;
      const r1 = major ? 76 : 79.5;
      const r2 = 84;
      const ln = document.createElementNS(NS, 'line');
      ln.setAttribute('x1', (Math.cos(rad) * r1).toFixed(1));
      ln.setAttribute('y1', (Math.sin(rad) * r1).toFixed(1));
      ln.setAttribute('x2', (Math.cos(rad) * r2).toFixed(1));
      ln.setAttribute('y2', (Math.sin(rad) * r2).toFixed(1));
      ln.setAttribute('stroke', major ? 'rgba(14,56,214,0.48)' : 'rgba(15,18,24,0.24)');
      ln.setAttribute('stroke-width', major ? '1' : '0.65');
      frag.appendChild(ln);
    }
    wakeMobileTicks.appendChild(frag);
  }
  const wakeDialInner = document.querySelector('[data-wake-dial-inner]');
  const wakeComet = document.querySelector('[data-wake-comet]');
  const wakeFacetsFar = document.querySelector('.wake-facets--far');
  const wakeFacetsMid = document.querySelector('.wake-facets--mid');
  const wakeFacetsNear = document.querySelector('.wake-facets--near');
  const wakeBinaryNodes = Array.from(document.querySelectorAll('[data-wake-binary] text'));
  const wakeShipWrap = document.querySelector('.wake-stage__ship-wrap');
  const wakeStrips = Array.from(document.querySelectorAll('[data-wake-idx]'));
  const wakeLeaders = Array.from(document.querySelectorAll('[data-wake-leader]'));
  const wakeNodes = Array.from(document.querySelectorAll('[data-wake-node]'));
  const wakeCv = document.querySelector('.wake-stage__particles');
  const wakeCtx = wakeCv ? wakeCv.getContext('2d') : null;

  // 4 个港口对应纤细长指针最佳斜切角（避开所有色条文字） & 航迹坐标（对应 viewBox 1140×680）
  const WAKE_STOPS = [-56, -14, -22, 36];
  const WAKE_PORT_POS = [
    { x: 166, y: 524 },
    { x: 414, y: 418 },
    { x: 646, y: 318 },
    { x: 962, y: 184 },
  ];
  // 极克制地沿航迹共线呼吸进退，绝不脱离蓝白航迹线与船艏箭矢
  const WAKE_SHIP_SHIFT = [[-7, 3], [-3, 1.3], [0, 0], [5, -2.2]];
  const wakeSpring = {
    deg: -22, vel: 0, tgt: -22,
    dialCur: 0, innerCur: 0,
    dragging: false, lastAng: 0,
    cometX: 646, cometY: 318, cometTgtX: 646, cometTgtY: 318,
    activeIdx: 2,
  };

  function setActiveWakeStrip(idx) {
    wakeSpring.activeIdx = idx;
    wakeStrips.forEach((el, i) => {
      const on = i === idx;
      el.classList.toggle('is-active', on);
      el.setAttribute('aria-pressed', String(on));
    });
    wakeLeaders.forEach((el) => {
      el.classList.toggle('is-active', Number(el.dataset.wakeLeader) === idx);
    });
    wakeNodes.forEach((el) => {
      el.classList.toggle('is-active', Number(el.dataset.wakeNode) === idx);
    });
    wakeSpring.tgt = WAKE_STOPS[idx] ?? -22;
    const pt = WAKE_PORT_POS[idx] || WAKE_PORT_POS[2];
    wakeSpring.cometTgtX = pt.x;
    wakeSpring.cometTgtY = pt.y;
    if (wakeShipWrap && WAKE_SHIP_SHIFT[idx]) {
      const [sx, sy] = WAKE_SHIP_SHIFT[idx];
      wakeShipWrap.style.transform = `translate3d(${sx}px, ${sy}px, 0)`;
    }
    if (reduced) {
      if (wakePointer) wakePointer.setAttribute('transform', `translate(520, 366) rotate(${wakeSpring.tgt})`);
      if (wakeMobilePointer) wakeMobilePointer.setAttribute('transform', `translate(242, 260) rotate(${wakeSpring.tgt})`);
      if (wakeComet) wakeComet.setAttribute('transform', `translate(${pt.x}, ${pt.y})`);
    }
  }

  wakeStrips.forEach((strip, idx) => {
    strip.addEventListener('click', (ev) => {
      ev.stopPropagation();
      setActiveWakeStrip(idx);
    });
    strip.addEventListener('mouseenter', () => {
      if (finePointer && !wakeSpring.dragging) setActiveWakeStrip(idx);
    });
    strip.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        setActiveWakeStrip(idx);
      }
    });
  });

  /* ── 6A. [02*] 架构总览 · 忠于原图画貌的活体交互航海蓝图（古典大罗盘 ＋ 流向/节点高亮） */
  const archStage = document.querySelector('[data-arch-stage]');
  const archCompassImg = archStage ? archStage.querySelector('[data-arch-compass]') : null;
  const archNodes = archStage ? Array.from(archStage.querySelectorAll('[data-arch-node]')) : [];
  const archEdges = archStage ? Array.from(archStage.querySelectorAll('[data-arch-edge]')) : [];
  const archFilters = archStage ? Array.from(archStage.querySelectorAll('[data-arch-filter]')) : [];
  const archReadout = archStage ? archStage.querySelector('[data-arch-readout]') : null;
  const archDefaultReadout = archReadout ? archReadout.textContent : '';
  let archVisible = false;

  if (archStage) {
    archStage.classList.add('is-offscreen');
    if ('IntersectionObserver' in window) {
      new IntersectionObserver((entries) => {
        archVisible = entries[0]?.isIntersecting ?? false;
        archStage.classList.toggle('is-offscreen', !archVisible);
      }, { rootMargin: '120px 0px' }).observe(archStage);
    } else {
      archVisible = true;
      archStage.classList.remove('is-offscreen');
    }

    const applyArchFilter = (flow) => {
      archFilters.forEach((btn) => {
        const on = btn.dataset.archFilter === flow;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-pressed', String(on));
      });
      archNodes.forEach((n) => n.classList.remove('is-selected', 'is-lit'));
      archEdges.forEach((e) => e.classList.remove('is-lit'));

      if (flow === 'all') {
        archStage.classList.remove('has-focus');
        if (archReadout) archReadout.textContent = archDefaultReadout;
        return;
      }
      archStage.classList.add('has-focus');
      archNodes.forEach((n) => {
        const flows = (n.dataset.archFlows || '').split(',');
        if (flows.includes(flow)) n.classList.add('is-lit');
      });
      archEdges.forEach((e) => {
        if (e.dataset.archEdge === flow) e.classList.add('is-lit');
      });
      if (archReadout) {
        const isEn = document.body.dataset.lang === 'en';
        const labels = isEn
          ? {
              runtime: 'Runtime & message flow: Telegram / Terminal / Heartbeat → Engine turn → Routing & review → replaceable Backends.',
              control: 'Settings & control flow: Browser → Web console → live routes, setup and persona pushed into Engine turn.',
              memory: 'WakeWeft continuity loop: Engine turn commits to History → Workers fold into Cards → Context compiler (+ optional external service) returns memory.',
            }
          : {
              runtime: '运行与消息流：Telegram / 终端 / 心跳 → 引擎回合 → 线路与检查（自动无感重抽与备用切换）→ 可替换执行后端。',
              control: '配置与控制流：浏览器进入网页控制台 → 将线路策略、安装配置与人格包下发至引擎回合。',
              memory: '纬忆连续性闭环：引擎回合提交入历史 → 后台整理折叠成卡片 → 上下文编译（可选召回自备记忆服务）送回下一轮。',
            };
        archReadout.textContent = labels[flow] || archDefaultReadout;
      }
    };

    const focusArchNode = (nodeEl) => {
      const id = nodeEl.dataset.archNode;
      if (nodeEl.classList.contains('is-selected')) {
        applyArchFilter('all');
        return;
      }
      archFilters.forEach((btn) => {
        btn.classList.remove('is-active');
        btn.setAttribute('aria-pressed', 'false');
      });
      archStage.classList.add('has-focus');
      const connected = new Set([id]);
      archEdges.forEach((edge) => {
        const pair = (edge.dataset.archNodes || '').split(',');
        const hit = pair.includes(id);
        edge.classList.toggle('is-lit', hit);
        if (hit) pair.forEach((p) => connected.add(p));
      });
      archNodes.forEach((n) => {
        const isSel = n === nodeEl;
        n.classList.toggle('is-selected', isSel);
        n.classList.toggle('is-lit', connected.has(n.dataset.archNode));
      });
      if (archReadout && nodeEl.dataset.archDesc) {
        archReadout.textContent = nodeEl.dataset.archDesc;
      }
    };

    archFilters.forEach((btn) => {
      btn.addEventListener('click', () => applyArchFilter(btn.dataset.archFilter));
    });
    archNodes.forEach((node) => {
      node.addEventListener('click', () => focusArchNode(node));
    });
  }

  /* ── 6B. [03*] 它能做什么 · G3 暗房裂隙径向星盘蓝图（144 刻度＋360° 拖拽吸附） */
  const astroStage = document.querySelector('[data-astro-stage]');
  const astroOuterTicks = astroStage ? astroStage.querySelector('[data-astro-outer-ticks]') : null;
  const astroInnerRing = astroStage ? astroStage.querySelector('[data-astro-inner-ring]') : null;
  const astroPointer = astroStage ? astroStage.querySelector('[data-astro-pointer]') : null;
  const astroArc = astroStage ? astroStage.querySelector('[data-astro-arc]') : null;
  const astroReadout = astroStage ? astroStage.querySelector('[data-astro-readout]') : null;
  const astroCoreHit = astroStage ? astroStage.querySelector('[data-astro-core-hit]') : null;
  const astroItems = astroStage ? Array.from(astroStage.querySelectorAll('[data-astro-idx]')) : [];
  const astroLeaders = astroStage ? Array.from(astroStage.querySelectorAll('[data-astro-leader]')) : [];
  const astroFacetFar = astroStage ? astroStage.querySelector('[data-astro-facet="far"]') : null;
  const astroFacetMid = astroStage ? astroStage.querySelector('[data-astro-facet="mid"]') : null;
  const astroFacetNear = astroStage ? astroStage.querySelector('[data-astro-facet="near"]') : null;
  const astroBinaryNodes = astroStage ? Array.from(astroStage.querySelectorAll('[data-astro-binary] span')) : [];

  const ASTRO_MODULES = [
    { idx: 0, angle: 180, label: 'AZIMUTH 180° · B-01 WAKEWEFT.FOLD' },
    { idx: 1, angle: 38, label: 'AZIMUTH 038° · B-02 CRON.HEARTBEAT' },
    { idx: 2, angle: 88, label: 'AZIMUTH 088° · B-03 ROUTE.FALLBACK' },
    { idx: 3, angle: 142, label: 'AZIMUTH 142° · B-04 POLICY.RETRY(AUTO_CLEAN)' },
    { idx: 4, angle: 224, label: 'AZIMUTH 224° · B-05 CONSOLE.SETUP' },
    { idx: 5, angle: 312, label: 'AZIMUTH 312° · B-06 BACKEND.POOL' },
  ];

  const astroSpring = { deg: 38, tgt: 38, vel: 0, dragging: false, activeIdx: 1 };
  let astroVisible = false;
  let nextAstroBinTick = 0;

  if (astroOuterTicks) {
    const NS = 'http://www.w3.org/2000/svg';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 144; i++) {
      const deg = i * 2.5;
      const rad = (deg - 90) * RAD;
      const isMajor = i % 6 === 0;
      const isMid = !isMajor && i % 2 === 0;
      const rOut = 206;
      const rIn = isMajor ? 193 : isMid ? 198 : 201.5;
      const ln = document.createElementNS(NS, 'line');
      ln.setAttribute('x1', (Math.cos(rad) * rIn).toFixed(2));
      ln.setAttribute('y1', (Math.sin(rad) * rIn).toFixed(2));
      ln.setAttribute('x2', (Math.cos(rad) * rOut).toFixed(2));
      ln.setAttribute('y2', (Math.sin(rad) * rOut).toFixed(2));
      ln.setAttribute('stroke-width', isMajor ? '1.15' : '0.65');
      frag.appendChild(ln);
    }
    astroOuterTicks.appendChild(frag);
  }

  function normAngle360(a) {
    return ((a % 360) + 360) % 360;
  }

  function shortestAngleDelta(target, current) {
    return ((target - current + 540) % 360) - 180;
  }

  function setActiveAstroModule(idx, snapPointer = true) {
    if (!astroStage) return;
    const mod = ASTRO_MODULES[idx] || ASTRO_MODULES[1];
    astroSpring.activeIdx = mod.idx;
    if (reduced) {
      for (const dial of [astroPointer,astroArc]) {
        dial?.setAttribute('transform', 'translate(570, 310) rotate(' + mod.angle + ')');
      }
    }
    if (snapPointer) {
      astroSpring.tgt = astroSpring.deg + shortestAngleDelta(mod.angle, astroSpring.deg);
    }
    astroStage.classList.toggle('is-core-focus', mod.idx === 0);
    astroItems.forEach((el) => {
      const on = Number(el.dataset.astroIdx) === mod.idx;
      el.classList.toggle('is-active', on);
      el.setAttribute('aria-current', on ? 'true' : 'false');
    });
    astroLeaders.forEach((el) => {
      el.classList.toggle('is-active', Number(el.dataset.astroLeader) === mod.idx);
    });
    if (astroReadout) {
      astroReadout.textContent = mod.label;
    }
  }

  function nearestAstroModule(deg) {
    const a = normAngle360(deg);
    let best = ASTRO_MODULES[1];
    let bestDist = Infinity;
    for (const m of ASTRO_MODULES) {
      const d = Math.abs(shortestAngleDelta(m.angle, a));
      if (d < bestDist) {
        bestDist = d;
        best = m;
      }
    }
    return best;
  }

  if (astroStage) {
    astroStage.classList.add('is-offscreen');
    if ('IntersectionObserver' in window) {
      const astroObs = new IntersectionObserver((entries) => {
        for (const en of entries) {
          astroVisible = en.isIntersecting;
          astroStage.classList.toggle('is-offscreen', !astroVisible);
        }
      }, { rootMargin: '140px 0px' });
      astroObs.observe(astroStage);
    } else {
      astroVisible = true;
      astroStage.classList.remove('is-offscreen');
    }

    astroItems.forEach((el) => {
      const idx = Number(el.dataset.astroIdx);
      el.addEventListener('click', (e) => {
        if (e.target.closest('a')) return;
        setActiveAstroModule(idx, true);
      });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target.closest('a')) return;
          e.preventDefault();
          setActiveAstroModule(idx, true);
        }
      });
    });

    if (astroCoreHit) {
      astroCoreHit.addEventListener('click', () => {
        if (!astroStage.dataset.justDragged) setActiveAstroModule(0, true);
      });
      astroCoreHit.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          setActiveAstroModule(0, true);
        }
      });
    }

    const getAstroCenter = () => {
      if (astroCoreHit) {
        const cr = astroCoreHit.getBoundingClientRect();
        return { cx: cr.left + cr.width * 0.5, cy: cr.top + cr.height * 0.5 };
      }
      const r = astroStage.getBoundingClientRect();
      return { cx: r.left + r.width * 0.5, cy: r.top + r.height * 0.3924 };
    };

    let dragMoved = false;
    astroStage.addEventListener('pointerdown', (e) => {
      if (e.target.closest('a, .astro-callout, .astro-core-card')) return;
      const { cx, cy } = getAstroCenter();
      const stageScale = parseFloat(astroStage.dataset.stageScale || '1') || 1;
      const dist = Math.hypot(e.clientX - cx, e.clientY - cy);
      if (dist > 250 * stageScale) return;
      astroSpring.dragging = true;
      dragMoved = false;
      astroStage.classList.add('is-dragging');
      try { astroStage.setPointerCapture(e.pointerId); } catch (_) {}
      const ang = normAngle360((Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI + 90);
      astroSpring.deg += shortestAngleDelta(ang, astroSpring.deg);
      astroSpring.tgt = astroSpring.deg;
      astroSpring.vel = 0;
    });

    astroStage.addEventListener('pointermove', (e) => {
      if (!astroSpring.dragging) return;
      dragMoved = true;
      const { cx, cy } = getAstroCenter();
      const ang = normAngle360((Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI + 90);
      const delta = shortestAngleDelta(ang, astroSpring.deg);
      astroSpring.vel = delta * 14;
      astroSpring.deg += delta;
      astroSpring.tgt = astroSpring.deg;
      const liveDeg = Math.round(normAngle360(astroSpring.deg)).toString().padStart(3, '0');
      if (astroReadout) astroReadout.textContent = `AZIMUTH ${liveDeg}° · MANUAL SWEEP`;
    });

    const endAstroDrag = () => {
      if (!astroSpring.dragging) return;
      astroSpring.dragging = false;
      astroStage.classList.remove('is-dragging');
      if (dragMoved) {
        astroStage.dataset.justDragged = '1';
        setTimeout(() => { delete astroStage.dataset.justDragged; }, 60);
        const snap = nearestAstroModule(astroSpring.deg);
        setActiveAstroModule(snap.idx, true);
      } else {
        setActiveAstroModule(0, true);
      }
    };
    astroStage.addEventListener('pointerup', endAstroDrag);
    astroStage.addEventListener('pointercancel', endAstroDrag);
  }

  if (reduced) {
    setActiveAstroModule(1);
    setActiveWakeStrip(2);
    window.addEventListener('resize', syncScaledStages);
    return;
  }

  // 支持按住 F2 舞台中央圆盘亲手拨动超长双刃指针划浪
  if (wakeStage) {
    const wakePivot = () => {
      const r = wakeStage.getBoundingClientRect();
      return { cx: r.left + r.width * (520 / 1140), cy: r.top + r.height * (366 / 680) };
    };
    const wakeAngleAt = (x, y) => {
      const { cx, cy } = wakePivot();
      return (Math.atan2(y - cy, x - cx) * 180) / Math.PI;
    };

    wakeStage.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (ev.target?.closest?.('[data-wake-idx]')) return;
      if (window.innerWidth <= 767) return;
      wakeSpring.dragging = true;
      wakeSpring.vel = 0;
      wakeSpring.lastAng = wakeAngleAt(ev.clientX, ev.clientY);
      wakeStage.classList.add('is-dragging');
      try { wakeStage.setPointerCapture(ev.pointerId); } catch {}
    });

    wakeStage.addEventListener('pointermove', (ev) => {
      if (!wakeSpring.dragging) return;
      const a = wakeAngleAt(ev.clientX, ev.clientY);
      let da = a - wakeSpring.lastAng;
      if (da > 180) da -= 360;
      if (da < -180) da += 360;
      wakeSpring.deg = clamp(wakeSpring.deg + da, -78, 78);
      wakeSpring.tgt = wakeSpring.deg;
      wakeSpring.vel = da * 18;
      wakeSpring.lastAng = a;
    });

    const endWakeDrag = () => {
      if (!wakeSpring.dragging) return;
      wakeSpring.dragging = false;
      wakeStage.classList.remove('is-dragging');
      const proj = wakeSpring.deg + clamp(wakeSpring.vel * 0.08, -16, 16);
      let bestIdx = 2;
      let bestD = Infinity;
      WAKE_STOPS.forEach((s, i) => {
        const d = Math.abs(proj - s);
        if (d < bestD) { bestD = d; bestIdx = i; }
      });
      setActiveWakeStrip(bestIdx);
    };
    wakeStage.addEventListener('pointerup', endWakeDrag);
    wakeStage.addEventListener('pointercancel', endWakeDrag);
  }

  // `[01*]` 按需休眠动态洋流粒子场（桌面 950 颗斜贯浪带 / 手机 580 颗贴合 S 形竖浪，视口缩放实时重布，光标与长指针双刃扫浪飞溅！）
  const WMAX = 950;
  let activeWCount = 0;
  let wakeIsMob = false;
  const wx = new Float32Array(WMAX);
  const wy = new Float32Array(WMAX);
  const wt = new Float32Array(WMAX);
  const wband = new Float32Array(WMAX);
  const wspd = new Float32Array(WMAX);
  const wvx = new Float32Array(WMAX);
  const wvy = new Float32Array(WMAX);
  const wsz = new Float32Array(WMAX);
  const wcol = new Uint8Array(WMAX);
  const wph = new Float32Array(WMAX);
  let wakeW = 0;
  let wakeH = 0;
  let wakeDpr = 1;
  let wakeVisible = false;
  const wakePtr = { x: -999, y: -999, on: false };

  function cubicPt(p0, p1, p2, p3, u) {
    const m = 1 - u;
    return m * m * m * p0 + 3 * m * m * u * p1 + 3 * m * u * u * p2 + u * u * u * p3;
  }

  function wakeHomePos(t, band, W, H, isMob) {
    if (isMob) {
      // 1:1 沿着手机端 M2 竖排 S 形深蓝浪心（390x700 坐标系三段贝塞尔）从左上蜿蜒流向右下俯冲帆船
      let x, y;
      if (t < 1 / 3) {
        const s = t * 3;
        x = cubicPt(44, 118, 212, 198, s);
        y = cubicPt(108, 144, 184, 282, s);
      } else if (t < 2 / 3) {
        const s = (t - 1 / 3) * 3;
        x = cubicPt(198, 186, 146, 166, s);
        y = cubicPt(282, 364, 402, 456, s);
      } else {
        const s = (t - 2 / 3) * 3;
        x = cubicPt(166, 188, 256, 322, s);
        y = cubicPt(456, 518, 544, 580, s);
      }
      const spreadX = (38 - t * 14) * 1.45;
      const spreadY = (20 - t * 6) * 1.25;
      const fx = clamp(x + band * spreadX, 12, 378) * (W / 390);
      const fy = clamp(y + band * spreadY, 76, 616) * (H / 700);
      return [fx, fy];
    }
    const u = lerp(0.055, 0.72, t);
    const baseV = lerp(0.842, 0.405, t) - Math.sin(t * Math.PI) * 0.042;
    const widthFactor = 0.095 - t * 0.056;
    const v = clamp(baseV + band * widthFactor * 1.9, 0.16, 0.94);
    return [u * W, v * H];
  }

  function layoutWakeCanvas() {
    if (!wakeStage || !wakeCv) return;
    wakeIsMob = window.innerWidth < 768;
    activeWCount = wakeIsMob ? 580 : WMAX;
    wakeW = Math.max(320, Math.round(wakeStage.offsetWidth || (wakeIsMob ? 390 : 1140)));
    wakeH = Math.max(360, Math.round(wakeStage.offsetHeight || (wakeIsMob ? 700 : 680)));
    wakeDpr = Math.min(2, window.devicePixelRatio || 1);
    wakeCv.width = Math.round(wakeW * wakeDpr);
    wakeCv.height = Math.round(wakeH * wakeDpr);

    const rect = wakeStage.getBoundingClientRect();
    wakeVisible = rect.bottom >= -80 && rect.top <= window.innerHeight + 80;
    wakeStage.classList.toggle('is-offscreen', !wakeVisible);

    const rn = mulberry(20261220);
    for (let i = 0; i < activeWCount; i++) {
      wt[i] = rn();
      wband[i] = rn() - 0.48;
      wspd[i] = (wakeIsMob ? 0.018 : 0.014) + rn() * 0.022;
      const [hx, hy] = wakeHomePos(wt[i], wband[i], wakeW, wakeH, wakeIsMob);
      wx[i] = hx;
      wy[i] = hy;
      wvx[i] = wvy[i] = 0;
      wsz[i] = (wakeIsMob ? 1.05 : 0.75) + Math.pow(rn(), 1.95) * (wakeIsMob ? 1.85 : 2.0);
      const c = rn();
      wcol[i] = c < 0.40 ? 0 : c < 0.66 ? 1 : c < 0.93 ? 2 : 3;
      wph[i] = rn() * TAU;
    }
  }

  if (wakeStage && 'IntersectionObserver' in window) {
    wakeStage.classList.add('is-offscreen');
    new IntersectionObserver((entries) => {
      wakeVisible = entries[0]?.isIntersecting ?? false;
      wakeStage.classList.toggle('is-offscreen', !wakeVisible);
    }, { rootMargin: '80px' }).observe(wakeStage);
  }

  if (wakeStage) {
    wakeStage.addEventListener('pointermove', (ev) => {
      const r = wakeStage.getBoundingClientRect();
      wakePtr.x = (ev.clientX - r.left) * (wakeW / (r.width || 1));
      wakePtr.y = (ev.clientY - r.top) * (wakeH / (r.height || 1));
      wakePtr.on = true;
    }, { passive: true });
    wakeStage.addEventListener('pointerleave', () => { wakePtr.on = false; });
    wakeStage.addEventListener('pointerup', () => { wakePtr.on = false; });
  }

  /* ── 5. 首屏「活体海面与尾流场」＋ 沿航迹破界反色飞燕 ────────────────── */
  const heroEl = document.querySelector('.hero');
  const heroCv = document.querySelector('.hero__canvas');
  const heroCtx = heroCv ? heroCv.getContext('2d') : null;

  function tideBoundY(u) {
    return 0.57 - 0.14 * Math.sin(u * 4.5) - 0.92 * Math.pow(Math.max(0, u - 0.15), 1.62);
  }
  function mobTideBoundPx(u, plateW) {
    const vFrac = 1.06 - 0.14 * Math.sin(u * 4.0) - 1.65 * Math.pow(Math.max(0, u - 0.14), 1.95);
    return clamp(vFrac, 0, 1.18) * plateW;
  }
  function inDarkTide(u, v) {
    if (heroIsMob) {
      const plateW = Math.min(heroW || 390, 460);
      const x = u * (heroW || 390);
      const y = v * (heroH || 844);
      const mu = x / plateW;
      return mu < 0.92 && y < mobTideBoundPx(mu, plateW);
    }
    return u < 0.57 && v < tideBoundY(u);
  }
  function traceDarkTidePath(ctx, W, H) {
    ctx.beginPath();
    ctx.moveTo(0, 0);
    if (heroIsMob) {
      const plateW = Math.min(W, 460);
      ctx.lineTo(plateW * 0.92, 0);
      for (let u = 0.92; u >= 0; u -= 0.03) {
        ctx.lineTo(u * plateW, clamp(mobTideBoundPx(u, plateW), 0, H));
      }
    } else {
      ctx.lineTo(W * 0.57, 0);
      for (let u = 0.57; u >= 0; u -= 0.025) {
        ctx.lineTo(u * W, clamp(tideBoundY(u), 0, 1) * H);
      }
    }
    ctx.closePath();
  }

  const PMAX = 2600;
  let activePCount = 0;
  let heroIsMob = false;
  const px = new Float32Array(PMAX);
  const py = new Float32Array(PMAX);
  const rx = new Float32Array(PMAX);
  const ry = new Float32Array(PMAX);
  const vx = new Float32Array(PMAX);
  const vy = new Float32Array(PMAX);
  const ps = new Float32Array(PMAX);
  const pc = new Uint8Array(PMAX);
  const pph = new Float32Array(PMAX);
  const pamp = new Float32Array(PMAX);

  const orbitRings = [
    { rFrac: 0.22, a0: -32, a1: 68, kind: 'solid', mul: 0.6, drift: 0.8, lam: 9, cur: 0, al: 0.24, tag: 'N 37°' },
    { rFrac: 0.275, a0: 18, a1: 112, kind: 'dots', mul: -0.4, drift: -0.6, lam: 6.5, cur: 0, al: 0.3, tag: '08:30' },
    { rFrac: 0.33, a0: -14, a1: 86, kind: 'dash', mul: 1.15, drift: 0.5, lam: 4.8, cur: 0, al: 0.22, tag: '12°' },
    { rFrac: 0.38, a0: 36, a1: 122, kind: 'ticks', mul: -0.72, drift: -0.4, lam: 3.6, cur: 0, al: 0.26, tag: '37°' },
  ];

  const wakeBirds = [
    { u0: 0.06, v0: 0.19, u1: 0.59, v1: 0.53, speed: 0.044, phase: 0.05, sc: 0.23, arc: -24 },
    { u0: 0.04, v0: 0.27, u1: 0.62, v1: 0.58, speed: 0.039, phase: 0.23, sc: 0.27, arc: 16 },
    { u0: 0.10, v0: 0.16, u1: 0.56, v1: 0.48, speed: 0.049, phase: 0.41, sc: 0.20, arc: -10 },
    { u0: 0.13, v0: 0.24, u1: 0.63, v1: 0.56, speed: 0.036, phase: 0.59, sc: 0.29, arc: 26 },
    { u0: 0.08, v0: 0.31, u1: 0.60, v1: 0.61, speed: 0.043, phase: 0.76, sc: 0.24, arc: -28 },
    { u0: 0.15, v0: 0.21, u1: 0.58, v1: 0.51, speed: 0.046, phase: 0.90, sc: 0.22, arc: 12 },
  ];

  function drawFlappingSwallow(ctx, x, y, sc, ang, flapPhase, col) {
    const p = ((flapPhase % 1) + 1) % 1;
    const flap = p < 0.40
      ? Math.cos((p / 0.40) * Math.PI)
      : -Math.cos(((p - 0.40) / 0.60) * Math.PI);
    const tipY = -flap * 44;
    const midY = -flap * 22;
    const tailWag = Math.sin(p * TAU) * 3.2;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(ang);
    ctx.scale(sc, sc);
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(37, 0);
    ctx.quadraticCurveTo(18, -7, -6, -4);
    ctx.lineTo(-44, -14 + tailWag);
    ctx.lineTo(-22, 0);
    ctx.lineTo(-42, 15 + tailWag);
    ctx.quadraticCurveTo(-8, 6, 16, 6);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(11, -2);
    ctx.quadraticCurveTo(-4, midY - 11, -29, tipY);
    ctx.quadraticCurveTo(-14, midY + 8, -10, 3);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha *= 0.84;
    ctx.beginPath();
    ctx.moveTo(13, -3);
    ctx.quadraticCurveTo(4, midY * 0.78 - 14, -14, tipY * 0.84 - 6);
    ctx.quadraticCurveTo(-4, midY * 0.6 + 2, -4, 0);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  let heroW = 0;
  let heroH = 0;
  let heroDpr = 1;

  function layoutHeroCanvas() {
    if (!heroEl || !heroCv) return;
    const rect = heroEl.getBoundingClientRect();
    heroW = Math.max(320, Math.round(rect.width));
    heroH = Math.max(460, Math.round(rect.height));
    heroDpr = Math.min(2, window.devicePixelRatio || 1);
    heroCv.width = Math.round(heroW * heroDpr);
    heroCv.height = Math.round(heroH * heroDpr);

    heroIsMob = heroW < 768;
    activePCount = heroIsMob ? 1350 : PMAX;
    const plateW = Math.min(heroW, 460);

    const rn = mulberry(91218);
    for (let i = 0; i < activePCount; i++) {
      let x, y;
      if (heroIsMob) {
        if (i < activePCount * 0.62) {
          // 沿 M1 蓝黑狂澜主潮与右侧浪锋飞沫分布（刚性锁定在 plateW 坐标系内，650px 不漂移）
          const u = Math.pow(rn(), 0.88) * 0.88;
          const edgeY = mobTideBoundPx(u, plateW);
          const spread = (rn() - 0.54) * (0.34 + 0.24 * rn()) * plateW;
          x = u * plateW;
          y = clamp(edgeY + spread, plateW * 0.04, Math.min(heroH * 0.72, plateW * 1.24));
        } else if (i < activePCount * 0.86) {
          // 沿 M1 斜向航迹线 (0, 0.364*plateW) -> (0.933*plateW, 0.990*plateW) 形成灵动水痕微粒带
          const t = rn();
          x = lerp(0.02, 0.92, t) * plateW + (rn() - 0.5) * plateW * 0.10;
          y = lerp(0.36, 0.99, t) * plateW + (rn() - 0.5) * plateW * 0.11;
        } else {
          // 环绕白帆船底浪花 (0.44*plateW, 0.64*plateW) 荡漾
          const ang = rn() * TAU;
          const rad = (0.04 + rn() * 0.18) * plateW;
          x = clamp(0.44 * plateW + Math.cos(ang) * rad * 1.35, 8, plateW * 0.95);
          y = clamp(0.64 * plateW + Math.sin(ang) * rad * 0.68, 24, heroH * 0.68);
        }
        rx[i] = px[i] = x;
        ry[i] = py[i] = y;
        ps[i] = 1.05 + Math.pow(rn(), 1.9) * 2.15;
        const roll = rn();
        const dark = inDarkTide(x / heroW, y / heroH);
        pc[i] = dark ? (roll < 0.72 ? 2 : 1) : (roll < 0.64 ? 0 : roll < 0.88 ? 1 : 3);
      } else {
        let u, v;
        if (i < activePCount * 0.72) {
          u = Math.pow(rn(), 0.9) * 0.56;
          const edgeV = tideBoundY(u);
          const spread = (rn() - 0.52) * (0.16 + 0.11 * rn());
          v = clamp(edgeV + spread, 0.02, 0.74);
        } else if (i < activePCount * 0.90) {
          const t = rn();
          u = lerp(0.10, 0.44, t) + (rn() - 0.5) * 0.055;
          v = lerp(0.32, 0.44, t) + (rn() - 0.5) * 0.06;
        } else {
          const t = rn();
          u = lerp(0.14, 0.56, t) + (rn() - 0.5) * 0.04;
          v = lerp(0.24, 0.54, t) + (rn() - 0.5) * 0.045;
        }
        rx[i] = px[i] = u * heroW;
        ry[i] = py[i] = v * heroH;
        ps[i] = 0.65 + Math.pow(rn(), 2.15) * 2.25;
        const roll = rn();
        const dark = inDarkTide(u, v);
        pc[i] = dark ? (roll < 0.68 ? 2 : 1) : (roll < 0.60 ? 0 : roll < 0.86 ? 1 : 3);
      }
      vx[i] = vy[i] = 0;
      pph[i] = rn() * TAU;
      pamp[i] = 2.6 + rn() * 4.4;
    }
  }

  /* ── 6. 滚动标尺 + 罗盘磁针弹簧 + N 路清瘦表盘拖拽 ───────────────────── */
  const rulerNeedle = document.querySelector('.edge-ruler__needle');
  const rulerReadout = document.querySelector('.edge-ruler__readout');
  const heroTide = document.querySelector('.hero__tide-wrap');
  const heroChart = document.querySelector('.hero__chart');
  const heroShip = document.querySelector('.hero__ship-wrap');
  const heroFlock = document.querySelector('.hero__flock');
  const compassEl = document.querySelector('.hero__compass');
  const compassNeedle = document.querySelector('.compass-needle');

  const slitsStage = document.querySelector('[data-dial-stage]');
  const slitsNeedle = document.querySelector('.slits-needle');
  const slitsOuterRing = document.querySelector('.slits-ring-outer');
  const slitsInnerRing = document.querySelector('.slits-ring-inner');
  const slitsShards = Array.from(document.querySelectorAll('.slits-stage .shard'));
  const namingRows = Array.from(document.querySelectorAll('.name-table tbody tr'));

  const sectionCoords = Array.from(document.querySelectorAll('[data-coord]')).map((el) => ({
    el,
    coord: el.dataset.coord,
  }));

  const ptr = {
    x: -999, y: -999,
    heroX: -999, heroY: -999,
    heroVx: 0, heroVy: 0,
    onHero: false,
    nx: 0, ny: 0, tnx: 0, tny: 0,
  };
  const compassSpring = { deg: 0, vel: 0, tgt: 0 };
  const dialSpring = { deg: 0, vel: 0, tgt: 0, dragging: false, lastAng: 0, userMoved: false, outerCur: 0, innerCur: 0 };
  const DIAL_STOPS = [-14, 0, 14];

  let scrollY = window.scrollY;
  let scrollAccum = 0;

  function highlightNamingRow(deg) {
    if (!namingRows.length) return;
    let best = 0;
    let bestD = Infinity;
    DIAL_STOPS.forEach((s, i) => {
      const d = Math.abs(deg - s);
      if (d < bestD) { bestD = d; best = i; }
    });
    namingRows.forEach((tr, i) => tr.classList.toggle('is-dial-active', i === best));
  }

  if (slitsStage) {
    const dialCenter = () => {
      const r = slitsStage.getBoundingClientRect();
      return { cx: r.left + r.width * 0.22, cy: r.top + r.height * 0.27 };
    };
    const angleAt = (clientX, clientY) => {
      const { cx, cy } = dialCenter();
      return (Math.atan2(clientY - cy, clientX - cx) * 180) / Math.PI;
    };

    slitsStage.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      dialSpring.dragging = true;
      dialSpring.userMoved = true;
      dialSpring.vel = 0;
      dialSpring.lastAng = angleAt(ev.clientX, ev.clientY);
      slitsStage.classList.add('is-dragging');
      try { slitsStage.setPointerCapture(ev.pointerId); } catch {}
    });

    slitsStage.addEventListener('pointermove', (ev) => {
      if (!dialSpring.dragging) return;
      const a = angleAt(ev.clientX, ev.clientY);
      let da = a - dialSpring.lastAng;
      if (da > 180) da -= 360;
      if (da < -180) da += 360;
      dialSpring.deg = clamp(dialSpring.deg + da, -36, 36);
      dialSpring.tgt = dialSpring.deg;
      dialSpring.vel = da * 18;
      dialSpring.lastAng = a;
      highlightNamingRow(dialSpring.deg);
    });

    const endDrag = () => {
      if (!dialSpring.dragging) return;
      dialSpring.dragging = false;
      slitsStage.classList.remove('is-dragging');
      const projected = dialSpring.deg + clamp(dialSpring.vel * 0.08, -14, 14);
      let snap = DIAL_STOPS[0];
      let best = Infinity;
      for (const s of DIAL_STOPS) {
        const d = Math.abs(projected - s);
        if (d < best) { best = d; snap = s; }
      }
      dialSpring.tgt = snap;
      highlightNamingRow(snap);
    };
    slitsStage.addEventListener('pointerup', endDrag);
    slitsStage.addEventListener('pointercancel', endDrag);
  }

  function onScroll() {
    const prevY = scrollY;
    scrollY = window.scrollY;
    scrollAccum += (scrollY - prevY) * 0.045;

    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const ratio = clamp(scrollY / maxScroll, 0, 1);

    if (rulerNeedle) {
      rulerNeedle.style.transform = `translateY(${(ratio * 218).toFixed(1)}px)`;
    }
    if (rulerReadout && sectionCoords.length) {
      let current = sectionCoords[0].coord;
      const pivot = scrollY + window.innerHeight * 0.35;
      for (const item of sectionCoords) {
        if (item.el.offsetTop <= pivot) current = item.coord;
      }
      rulerReadout.textContent = current;
    }

    if (slitsStage && !dialSpring.dragging && !dialSpring.userMoved) {
      const rect = slitsStage.getBoundingClientRect();
      const progress = clamp((window.innerHeight - rect.top) / (window.innerHeight + rect.height), 0, 1);
      dialSpring.tgt = -14 + progress * 28;
      highlightNamingRow(dialSpring.tgt);
    }
  }

  function onPointerMove(e) {
    ptr.x = e.clientX;
    ptr.y = e.clientY;
    ptr.tnx = (e.clientX / window.innerWidth - 0.5) * 2;
    ptr.tny = (e.clientY / window.innerHeight - 0.5) * 2;

    if (heroEl) {
      const hr = heroEl.getBoundingClientRect();
      const nx = e.clientX - hr.left;
      const ny = e.clientY - hr.top;
      if (ptr.onHero) {
        ptr.heroVx = clamp(nx - ptr.heroX, -42, 42);
        ptr.heroVy = clamp(ny - ptr.heroY, -42, 42);
      }
      ptr.heroX = nx;
      ptr.heroY = ny;
      ptr.onHero = nx >= 0 && nx <= hr.width && ny >= 0 && ny <= hr.height;
    }

    if (compassEl) {
      const rect = compassEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const rad = Math.atan2(e.clientY - cy, e.clientX - cx);
      const deg = (rad * 180) / Math.PI + 90;
      compassSpring.tgt = clamp(((deg + 540) % 360 - 180) * 0.34, -34, 34);
    }
  }

  window.addEventListener('pointerleave', () => { ptr.onHero = false; });
  window.addEventListener('mouseleave', () => { ptr.onHero = false; });
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('pointermove', onPointerMove, { passive: true });

  /* ── 7. 统一 60fps 物理主循环（视口互斥休眠，护住 8GB 内存） ──────────── */
  let rafId = 0;
  let lastMs = performance.now();
  const t0 = lastMs / 1000;
  const COLORS = ['#0E38D6', '#6F8CE6', '#F6F7F3', '#151922'];
  let nextBinTick = 0.6;

  function renderHeroCanvas(dt, T) {
    if (!heroCtx || !heroW || scrollY > heroH * 1.15) return;
    heroCtx.setTransform(heroDpr, 0, 0, heroDpr, 0, 0);
    heroCtx.clearRect(0, 0, heroW, heroH);

    ptr.heroVx *= Math.exp(-dt * 7);
    ptr.heroVy *= Math.exp(-dt * 7);

    const isMobHero = heroW < 768;
    const ox = heroW * 0.35;
    const oy = heroH * 0.39;
    const drive = ptr.nx * 16 + scrollAccum;
    const minDim = Math.min(heroW, heroH);

    heroCtx.lineCap = 'butt';
    if (!isMobHero) for (const q of orbitRings) {
      const targetAngle = drive * q.mul;
      q.cur += (targetAngle - q.cur) * (1 - Math.exp(-dt * q.lam));
      const ph = q.cur + T * q.drift;
      const rad = minDim * q.rFrac;
      const a0 = (q.a0 + ph) * RAD;
      const a1 = (q.a1 + ph) * RAD;

      heroCtx.save();
      heroCtx.globalAlpha = q.al;
      heroCtx.strokeStyle = '#1E232E';
      heroCtx.fillStyle = '#0E38D6';
      heroCtx.lineWidth = 0.65;

      if (q.kind === 'solid') {
        heroCtx.beginPath();
        heroCtx.arc(ox, oy, rad, a0, a1);
        heroCtx.stroke();
      } else if (q.kind === 'dash') {
        heroCtx.setLineDash([8, 6]);
        heroCtx.beginPath();
        heroCtx.arc(ox, oy, rad, a0, a1);
        heroCtx.stroke();
        heroCtx.setLineDash([]);
      } else if (q.kind === 'dots') {
        heroCtx.beginPath();
        for (let a = q.a0; a <= q.a1; a += 4) {
          const t = (a + ph) * RAD;
          heroCtx.rect(ox + Math.cos(t) * rad - 0.7, oy + Math.sin(t) * rad - 0.7, 1.4, 1.4);
        }
        heroCtx.fill();
      } else if (q.kind === 'ticks') {
        heroCtx.beginPath();
        heroCtx.arc(ox, oy, rad, a0, a1);
        for (let a = q.a0; a <= q.a1; a += 4) {
          const t = (a + ph) * RAD;
          const len = a % 20 === 0 ? 8 : 3.5;
          heroCtx.moveTo(ox + Math.cos(t) * rad, oy + Math.sin(t) * rad);
          heroCtx.lineTo(ox + Math.cos(t) * (rad - len), oy + Math.sin(t) * (rad - len));
        }
        heroCtx.stroke();
      }

      const endX = ox + Math.cos(a1) * rad;
      const endY = oy + Math.sin(a1) * rad;
      heroCtx.globalAlpha = q.al + 0.24;
      heroCtx.beginPath();
      heroCtx.arc(endX, endY, 2, 0, TAU);
      heroCtx.fill();
      heroCtx.font = '10px ui-monospace, Menlo, monospace';
      heroCtx.fillStyle = inDarkTide(endX / heroW, endY / heroH) ? 'rgba(246,247,243,0.72)' : '#4A5260';
      heroCtx.fillText(q.tag, endX + 6, endY + 3);
      heroCtx.restore();
    }

    const R_PUSH = 92;
    const R_PUSH2 = R_PUSH * R_PUSH;
    const damp = Math.exp(-dt * 5.8);

    for (let c = 0; c < 4; c++) {
      heroCtx.fillStyle = COLORS[c];
      heroCtx.globalAlpha = c === 2 ? 0.82 : c === 1 ? 0.70 : 0.86;
      heroCtx.beginPath();
      for (let i = 0; i < activePCount; i++) {
        if (pc[i] !== c) continue;
        const wave = Math.sin(rx[i] * 0.012 - T * 1.35 + pph[i]) * pamp[i];
        const swell = Math.cos(ry[i] * 0.015 + T * 0.85 + pph[i] * 0.6) * (pamp[i] * 0.72);
        const homeX = rx[i] + swell;
        const homeY = ry[i] + wave;

        let ax = (homeX - px[i]) * 16;
        let ay = (homeY - py[i]) * 16;

        if (ptr.onHero) {
          const dx = px[i] - ptr.heroX;
          const dy = py[i] - ptr.heroY;
          const d2 = dx * dx + dy * dy;
          if (d2 < R_PUSH2 && d2 > 0.25) {
            const d = Math.sqrt(d2);
            const falloff = 1 - d / R_PUSH;
            const nx = dx / d;
            const ny = dy / d;
            const push = falloff * 3200;
            ax += nx * push + ptr.heroVx * falloff * 115 - ny * falloff * 420;
            ay += ny * push + ptr.heroVy * falloff * 115 + nx * falloff * 420;
          }
        }

        vx[i] = (vx[i] + ax * dt) * damp;
        vy[i] = (vy[i] + ay * dt) * damp;
        px[i] += vx[i] * dt;
        py[i] += vy[i] * dt;

        const sz = ps[i];
        heroCtx.rect(px[i] - sz * 0.5, py[i] - sz * 0.5, sz, sz);
      }
      heroCtx.fill();
    }
    heroCtx.globalAlpha = 1;

    const birdsNow = [];
    const plateW = Math.min(heroW, 460);
    for (let i = 0; i < wakeBirds.length; i++) {
      const b = wakeBirds[i];
      const prog = (b.phase + T * b.speed) % 1;
      const fade = Math.min(1, prog / 0.12) * Math.min(1, (1 - prog) / 0.15);
      if (fade <= 0.02) continue;

      const x0 = isMobHero ? (b.u0 * 0.9) * plateW : b.u0 * heroW;
      const y0 = isMobHero ? (0.31 + (b.v0 - 0.16) * 0.9) * plateW : b.v0 * heroH;
      const x1 = isMobHero ? (0.76 + (b.u1 - 0.56) * 1.4) * plateW : b.u1 * heroW;
      const y1 = isMobHero ? (0.86 + (b.v1 - 0.48) * 1.1) * plateW : b.v1 * heroH;
      const dx = x1 - x0, dy = y1 - y0;
      const dist = Math.hypot(dx, dy) || 1;
      const arc = Math.sin(prog * Math.PI) * b.arc * (isMobHero ? 0.65 : 1);
      const x = x0 + dx * prog - (dy / dist) * arc;
      const y = y0 + dy * prog + (dx / dist) * arc;
      const ang = Math.atan2(dy, dx) + Math.cos(prog * Math.PI) * (b.arc / dist) * 0.45;
      birdsNow.push({
        x, y, ang, fade,
        sc: b.sc * (isMobHero ? 0.68 : 1),
        flap: T * 2.65 + i * 0.37,
        inkOnLight: i % 3 === 1,
      });
    }

    heroCtx.save();
    traceDarkTidePath(heroCtx, heroW, heroH);
    heroCtx.clip();
    for (const bp of birdsNow) {
      heroCtx.globalAlpha = bp.fade * 0.94;
      drawFlappingSwallow(heroCtx, bp.x, bp.y, bp.sc, bp.ang, bp.flap, '#F6F7F3');
    }
    heroCtx.restore();

    heroCtx.save();
    heroCtx.beginPath();
    heroCtx.rect(0, 0, heroW, heroH);
    if (isMobHero) {
      heroCtx.moveTo(0, 0);
      for (let u = 0; u <= 0.92; u += 0.03) {
        heroCtx.lineTo(u * plateW, clamp(mobTideBoundPx(u, plateW), 0, heroH));
      }
      heroCtx.lineTo(plateW * 0.92, 0);
    } else {
      heroCtx.moveTo(0, 0);
      for (let u = 0; u <= 0.57; u += 0.025) {
        heroCtx.lineTo(u * heroW, clamp(tideBoundY(u), 0, 1) * heroH);
      }
      heroCtx.lineTo(heroW * 0.57, 0);
    }
    heroCtx.closePath();
    heroCtx.clip('evenodd');
    for (const bp of birdsNow) {
      heroCtx.globalAlpha = bp.fade * 0.92;
      drawFlappingSwallow(heroCtx, bp.x, bp.y, bp.sc, bp.ang, bp.flap, bp.inkOnLight ? '#131720' : '#0E38D6');
    }
    heroCtx.restore();
    heroCtx.globalAlpha = 1;
  }

  function renderWakeParticles(dt, T) {
    if (!wakeCtx || !wakeVisible || !wakeW || activeWCount === 0) return;
    wakeCtx.setTransform(wakeDpr, 0, 0, wakeDpr, 0, 0);
    wakeCtx.clearRect(0, 0, wakeW, wakeH);

    // 指针划浪扰动点：当长指针带着速度扫过蓝黑海面时，指针两刃会真实把海沫微粒划开溅起！
    const pivotX = wakeIsMob ? wakeW * (242 / 390) : wakeW * (520 / 1140);
    const pivotY = wakeIsMob ? wakeH * (260 / 700) : wakeH * (366 / 680);
    const needleRad = (wakeSpring.deg - 90) * RAD;
    const needleSpeed = Math.abs(wakeSpring.vel);
    const tip1X = pivotX + Math.cos(needleRad) * (wakeH * 0.16);
    const tip1Y = pivotY + Math.sin(needleRad) * (wakeH * 0.16);
    const tip2X = pivotX - Math.cos(needleRad) * (wakeH * 0.15);
    const tip2Y = pivotY - Math.sin(needleRad) * (wakeH * 0.15);
    const needleStir = needleSpeed > 8;

    const R_PUSH = wakeIsMob ? 64 : 82;
    const R_PUSH2 = R_PUSH * R_PUSH;
    const damp = Math.exp(-dt * 5.6);

    for (let c = 0; c < 4; c++) {
      wakeCtx.fillStyle = COLORS[c];
      wakeCtx.globalAlpha = c === 2 ? 0.86 : c === 1 ? 0.68 : 0.84;
      wakeCtx.beginPath();
      for (let i = 0; i < activeWCount; i++) {
        if (wcol[i] !== c) continue;
        // 粒子真实顺着海浪方向漂流循环（桌面斜贯向右上，手机顺 S 形竖浪向下）
        wt[i] += wspd[i] * dt;
        if (wt[i] > 1) {
          wt[i] -= 1;
          const [nx0, ny0] = wakeHomePos(wt[i], wband[i], wakeW, wakeH, wakeIsMob);
          wx[i] = nx0;
          wy[i] = ny0;
          wvx[i] = wvy[i] = 0;
        }
        const [bx, by] = wakeHomePos(wt[i], wband[i], wakeW, wakeH, wakeIsMob);
        const hx = bx + Math.cos(T * 1.1 + wph[i]) * 2.8;
        const hy = by + Math.sin(bx * 0.016 - T * 1.65 + wph[i]) * 3.4;

        let ax = (hx - wx[i]) * 18;
        let ay = (hy - wy[i]) * 18;

        if (wakePtr.on) {
          const dx = wx[i] - wakePtr.x;
          const dy = wy[i] - wakePtr.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < R_PUSH2 && d2 > 0.25) {
            const d = Math.sqrt(d2);
            const f = (1 - d / R_PUSH) * 3000;
            ax += (dx / d) * f;
            ay += (dy / d) * f;
          }
        }

        if (needleStir) {
          const boost = Math.min(2600, needleSpeed * 28);
          for (let k = 0; k < 2; k++) {
            const dx = wx[i] - (k === 0 ? tip1X : tip2X);
            const dy = wy[i] - (k === 0 ? tip1Y : tip2Y);
            const d2 = dx * dx + dy * dy;
            if (d2 < 3600 && d2 > 0.25) {
              const d = Math.sqrt(d2);
              const f = (1 - d / 60) * boost;
              ax += (dx / d) * f;
              ay += (dy / d) * f;
            }
          }
        }

        wvx[i] = (wvx[i] + ax * dt) * damp;
        wvy[i] = (wvy[i] + ay * dt) * damp;
        wx[i] += wvx[i] * dt;
        wy[i] += wvy[i] * dt;
        const s = wsz[i];
        wakeCtx.rect(wx[i] - s * 0.5, wy[i] - s * 0.5, s, s);
      }
      wakeCtx.fill();
    }
    wakeCtx.globalAlpha = 1;
  }

  function loop(ms) {
    rafId = requestAnimationFrame(loop);
    const dt = clamp((ms - lastMs) / 1000, 0.001, 0.04);
    lastMs = ms;
    const T = ms / 1000 - t0;

    ptr.nx += (ptr.tnx - ptr.nx) * (1 - Math.exp(-dt * 6));
    ptr.ny += (ptr.tny - ptr.ny) * (1 - Math.exp(-dt * 6));

    const heroFade = clamp(scrollY / Math.max(480, window.innerHeight), 0, 1);
    if (heroTide) {
      heroTide.style.transform = `translate3d(${(-heroFade * 42 + ptr.nx * -9).toFixed(1)}px, ${(-heroFade * 28 + ptr.ny * -6).toFixed(1)}px, 0)`;
    }
    if (heroChart) {
      heroChart.style.transform = `translate3d(${(ptr.nx * 5).toFixed(1)}px, ${(scrollY * 0.07 + ptr.ny * 4).toFixed(1)}px, 0)`;
    }
    if (heroShip) {
      heroShip.style.transform = `translate3d(${(-heroFade * 22 + ptr.nx * 11).toFixed(1)}px, ${(-heroFade * 16 + ptr.ny * 7).toFixed(1)}px, 0)`;
    }
    if (heroFlock) {
      heroFlock.style.transform = `translate3d(${(heroFade * 36 + ptr.nx * 16).toFixed(1)}px, ${(heroFade * 18 + ptr.ny * 11).toFixed(1)}px, 0)`;
    }

    compassSpring.vel += (-110 * (compassSpring.deg - compassSpring.tgt) - 13 * compassSpring.vel) * dt;
    compassSpring.deg += compassSpring.vel * dt;
    if (compassNeedle) {
      compassNeedle.style.transform = `rotate(${compassSpring.deg.toFixed(2)}deg)`;
    }

    // `[01*]` F2 五层加强物理动效（仅视口可见时运行）
    if (wakeVisible) {
      if (!wakeSpring.dragging) {
        wakeSpring.vel += (-96 * (wakeSpring.deg - wakeSpring.tgt) - 10.8 * wakeSpring.vel) * dt;
        wakeSpring.deg += wakeSpring.vel * dt;
      }
      wakeSpring.dialCur += (-wakeSpring.deg * 0.45 - wakeSpring.dialCur) * (1 - Math.exp(-dt * 5.2));
      wakeSpring.innerCur += (wakeSpring.deg * 0.72 - wakeSpring.innerCur) * (1 - Math.exp(-dt * 3.8));
      wakeSpring.cometX += (wakeSpring.cometTgtX - wakeSpring.cometX) * (1 - Math.exp(-dt * 7.5));
      wakeSpring.cometY += (wakeSpring.cometTgtY - wakeSpring.cometY) * (1 - Math.exp(-dt * 7.5));

      if (wakePointer) {
        wakePointer.setAttribute('transform', `translate(520, 366) rotate(${wakeSpring.deg.toFixed(2)})`);
      }
      if (wakeMobilePointer) {
        wakeMobilePointer.setAttribute('transform', `translate(242, 260) rotate(${wakeSpring.deg.toFixed(2)})`);
      }
      if (wakeDialTicks) {
        wakeDialTicks.style.transform = `rotate(${(wakeSpring.dialCur + T * 0.85).toFixed(2)}deg)`;
      }
      if (wakeDialInner) {
        wakeDialInner.style.transform = `rotate(${(wakeSpring.innerCur - T * 1.15).toFixed(2)}deg)`;
      }
      if (wakeComet) {
        wakeComet.setAttribute('transform', `translate(${wakeSpring.cometX.toFixed(1)}, ${wakeSpring.cometY.toFixed(1)})`);
      }
      // 三层浅色透明多边形折面景深视差
      if (wakeFacetsFar) {
        wakeFacetsFar.style.transform = `translate3d(${(ptr.nx * 3.5).toFixed(1)}px, ${(ptr.ny * 2.5).toFixed(1)}px, 0)`;
      }
      if (wakeFacetsMid) {
        wakeFacetsMid.style.transform = `translate3d(${(ptr.nx * 8.5).toFixed(1)}px, ${(ptr.ny * 5.5).toFixed(1)}px, 0)`;
      }
      if (wakeFacetsNear) {
        wakeFacetsNear.style.transform = `translate3d(${(ptr.nx * -6).toFixed(1)}px, ${(ptr.ny * -4).toFixed(1)}px, 0)`;
      }
      // 垂直二进制电报丝线极低频轻闪
      if (wakeBinaryNodes.length && T > nextBinTick) {
        nextBinTick = T + 0.55;
        const pick = wakeBinaryNodes[Math.floor(Math.random() * wakeBinaryNodes.length)];
        const len = pick.textContent.replace(/\s/g, '').length || 3;
        let bits = '';
        for (let b = 0; b < len; b++) bits += (Math.random() > 0.5 ? '1' : '0') + (b < len - 1 ? ' ' : '');
        pick.textContent = bits;
      }
      renderWakeParticles(dt, T);
    }

    // `[02*]` 架构蓝图古典金蓝大罗盘极轻盈呼吸微偏（仅视口可见时运行）
    if (archVisible && archCompassImg) {
      const sway = Math.sin(T * 0.55) * 3.2;
      archCompassImg.style.transform = `translate(-50%, -50%) rotate(${sway.toFixed(2)}deg)`;
    }

    // `[03*]` G3 暗房裂隙径向星盘（仅视口可见时运行）
    if (astroVisible) {
      if (!astroSpring.dragging) {
        astroSpring.vel += (-104 * (astroSpring.deg - astroSpring.tgt) - 11.5 * astroSpring.vel) * dt;
        astroSpring.deg += astroSpring.vel * dt;
      }
      if (astroPointer) {
        astroPointer.setAttribute('transform', `translate(570, 310) rotate(${astroSpring.deg.toFixed(2)})`);
      }
      if (astroArc) {
        astroArc.setAttribute('transform', `translate(570, 310) rotate(${astroSpring.deg.toFixed(2)})`);
      }
      if (astroOuterTicks) {
        const outerDeg = (T * 2.4 + astroSpring.deg * 0.14) % 360;
        astroOuterTicks.setAttribute('transform', `translate(570, 310) rotate(${outerDeg.toFixed(2)})`);
      }
      if (astroInnerRing) {
        const innerDeg = (-T * 3.6 - astroSpring.deg * 0.22) % 360;
        astroInnerRing.setAttribute('transform', `translate(570, 310) rotate(${innerDeg.toFixed(2)})`);
      }
      if (astroFacetFar) {
        astroFacetFar.style.transform = `translate3d(${(ptr.nx * 4).toFixed(1)}px, ${(ptr.ny * 3).toFixed(1)}px, 0)`;
      }
      if (astroFacetMid) {
        astroFacetMid.style.transform = `translate3d(${(ptr.nx * -7).toFixed(1)}px, ${(ptr.ny * -4.5).toFixed(1)}px, 0)`;
      }
      if (astroFacetNear) {
        astroFacetNear.style.transform = `translate3d(${(ptr.nx * 6).toFixed(1)}px, ${(ptr.ny * 4).toFixed(1)}px, 0)`;
      }
      if (astroBinaryNodes.length && T > nextAstroBinTick) {
        nextAstroBinTick = T + 0.72;
        const pick = astroBinaryNodes[Math.floor(Math.random() * astroBinaryNodes.length)];
        const len = pick.textContent.replace(/\s/g, '').length || 3;
        let bits = '';
        for (let b = 0; b < len; b++) bits += (Math.random() > 0.5 ? '1' : '0') + (b < len - 1 ? ' ' : '');
        pick.textContent = bits;
      }
    }

    // N 路第二幕清瘦长针表盘
    if (!dialSpring.dragging) {
      dialSpring.vel += (-135 * (dialSpring.deg - dialSpring.tgt) - 15 * dialSpring.vel) * dt;
      dialSpring.deg += dialSpring.vel * dt;
    }
    dialSpring.outerCur += (dialSpring.deg * 1.45 - dialSpring.outerCur) * (1 - Math.exp(-dt * 7.5));
    dialSpring.innerCur += (-dialSpring.deg * 0.85 - dialSpring.innerCur) * (1 - Math.exp(-dt * 5.2));

    if (slitsNeedle) {
      slitsNeedle.style.transform = `rotate(${dialSpring.deg.toFixed(2)}deg)`;
    }
    if (slitsOuterRing) {
      slitsOuterRing.style.transform = `rotate(${(dialSpring.outerCur + T * 1.4).toFixed(2)}deg)`;
    }
    if (slitsInnerRing) {
      slitsInnerRing.style.transform = `rotate(${(dialSpring.innerCur - T * 0.9).toFixed(2)}deg)`;
    }
    slitsShards.forEach((el, idx) => {
      const sign = idx % 2 === 0 ? 1 : -1;
      const floatY = Math.sin(T * 0.65 + idx * 1.4) * 5.5;
      const shiftX = dialSpring.deg * 0.34 * sign;
      const shiftY = dialSpring.deg * 0.2 * (idx < 2 ? -1 : 1) + floatY;
      el.style.setProperty('--sx', `${shiftX.toFixed(1)}px`);
      el.style.setProperty('--sy', `${shiftY.toFixed(1)}px`);
    });

    renderHeroCanvas(dt, T);
  }

  function layoutAll() {
    syncScaledStages();
    layoutHeroCanvas();
    layoutWakeCanvas();
  }

  layoutAll();
  onScroll();
  highlightNamingRow(0);
  setActiveWakeStrip(2);
  setActiveAstroModule(1);
  rafId = requestAnimationFrame(loop);

  let rzTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(rzTimer);
    rzTimer = setTimeout(layoutAll, 140);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    } else if (!rafId) {
      lastMs = performance.now();
      rafId = requestAnimationFrame(loop);
    }
  });
})();
