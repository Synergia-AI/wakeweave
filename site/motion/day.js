/* SPDX-License-Identifier: AGPL-3.0-only */
'use strict';

const setupWeaveDay = ({ reduced, finePointer, TAU, RAD, clamp, lerp, mulberry, COLORS }) => {
  /* ── 4. `[01*] 它的一天` 纯正 F2 跨浪双刃长指针 ＋ 流光彗星 ＋ 指针划浪粒子 ── */
  const wakeStage = document.querySelector('[data-wake-stage]');
  const wakePointer = document.querySelector('[data-wake-pointer]');
  const wakeMobilePointer = document.querySelector('[data-wake-mobile-pointer]');
  const wakeMobileTicks = document.querySelector('[data-wake-mobile-ticks]');
  const wakeDialTicks = document.querySelector('[data-wake-dial-ticks]');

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

  if (reduced) return { select: setActiveWakeStrip };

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

  let nextBinTick = 0.6;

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

  function tick(dt, T, ptr) {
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
  }

  return { select: setActiveWakeStrip, layout: layoutWakeCanvas, tick };
};
