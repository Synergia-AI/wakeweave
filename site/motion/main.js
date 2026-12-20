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

  const COLORS = ['#0E38D6', '#6F8CE6', '#F6F7F3', '#151922'];

  // Classic deferred scripts also work when the site is opened from disk.
  const syncScaledStages = setupWeavePage({ reduced, mulberry, TAU });
  const day = setupWeaveDay({ reduced, finePointer, TAU, RAD, clamp, lerp, mulberry, COLORS });
  const charts = setupWeaveCharts({ reduced, RAD });

  if (reduced) {
    charts.select(1);
    day.select(2);
    window.addEventListener('resize', syncScaledStages);
    return;
  }

  const hero = setupWeaveHero({ RAD, TAU, clamp, lerp, mulberry, COLORS });
  const heroEl = hero.element;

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

    day.tick(dt, T, ptr);
    charts.tick(dt, T, ptr);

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

    hero.tick(dt, T, ptr, scrollY, scrollAccum);
  }

  function layoutAll() {
    syncScaledStages();
    hero.layout();
    day.layout();
  }

  layoutAll();
  onScroll();
  highlightNamingRow(0);
  day.select(2);
  charts.select(1);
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
