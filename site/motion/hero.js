/* SPDX-License-Identifier: AGPL-3.0-only */
'use strict';

const setupWeaveHero = ({ RAD, TAU, clamp, lerp, mulberry, COLORS }) => {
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

  function renderHeroCanvas(dt, T, ptr, scrollY, scrollAccum) {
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

  return { element: heroEl, layout: layoutHeroCanvas, tick: renderHeroCanvas };
};
