/* SPDX-License-Identifier: AGPL-3.0-only */
'use strict';

const setupWeaveCharts = ({ reduced, RAD }) => {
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

  function tick(dt, T, ptr) {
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
  }

  return { select: setActiveAstroModule, tick };
};
