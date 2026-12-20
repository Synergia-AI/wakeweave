/* SPDX-License-Identifier: AGPL-3.0-only */
(() => {
  'use strict';
  const hero = document.querySelector('#intro');
  const stage = hero.querySelector('.hero__stage');
  const chart = stage.querySelector('.hero__chart');
  const ship = hero.querySelector('.hero__ship');
  const sea = hero.querySelector('.flow');
  const foam = hero.querySelector('.sea-foam');
  const water = sea.getContext('2d');
  const ink = foam.getContext('2d');
  const deck = document.createElement('canvas');
  const ripple = deck.getContext('2d');
  const seaMask = document.createElement('canvas');
  const phaseRate = .60;
  const excursion = .85;
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const mobile = matchMedia('(max-width: 767px)');
  let picture, width, height, plate, points, ratio, active = false;
  let request = 0, previous = 0, time = 0;
  const cursor = { x: -999, y: -999 };
  const TAU = Math.PI * 2;

  // The phone print contains both the sea and the chart. Only redraw inside
  // the ink, leaving room for the largest wave to sample without lifting land.
  function prepareSeaMask(small) {
    seaMask.width = deck.width;
    seaMask.height = deck.height;
    const mask = seaMask.getContext('2d');
    const [w, h] = small ? [780, 1388] : [1344, 756];
    const edge = small
      ? 'M 605 0 C 566 126 441 192 459 353 S 641 556 426 668 C 310 672 278 565 144 613 L 0 668'
      : 'M 747 0 C 635 73 581 139 664 258 S 587 494 383 382 Q 248 290 0 450';
    const outline = new Path2D(edge + ' L -100 750 L -100 -100 L 800 -100 Z');
    mask.scale(seaMask.width/w, seaMask.height/h);
    // Feather inward once at layout, not on every frame. No pixel reads:
    // this also works when the preview is opened from disk.
    mask.globalCompositeOperation = 'lighter';
    mask.globalAlpha = 1/32;
    for (let i = 0; i < 32; i++) {
      mask.fill(outline);
      mask.translate(-w * .0014, -h * .001);
    }
  }

  // Sample the printed sea twice along perpendicular directions.
  function flow(t) {
    if (!picture.complete || !picture.naturalWidth) return;
    const w = deck.width, h = deck.height;
    const step = Math.max(2, Math.round(w / 300));
    const move = (mobile.matches ? .021 : .014) * excursion;
    const pad = move * 1.36;
    ripple.clearRect(0, 0, w, h);
    water.clearRect(0, 0, w, h);
    const sx = picture.naturalWidth / w, sy = picture.naturalHeight / h;
    for (let x = 0; x < w; x += step) {
      const u = x / w;
      const heave = Math.sin(u * 10 - 1.12 * t) + .32 * Math.sin(u * 25 - 1.73 * t);
      const dy = h * move * heave;
      ripple.drawImage(picture, x*sx, 0, step*sx, picture.naturalHeight,
        x, dy - pad*h, step, h*(1+2*pad));
    }
    for (let y = 0; y < h; y += step) {
      const v = y / h;
      const swell = Math.sin(v * 11 + 1.05*t) + .35 * Math.sin(v * 20 - 1.57*t);
      const dx = w * move * swell;
      water.drawImage(deck, 0, y, w, step, dx - pad*w, y, w*(1+2*pad), step);
    }
    water.globalCompositeOperation = 'destination-in';
    water.drawImage(seaMask, 0, 0);
    water.globalCompositeOperation = 'source-over';
    stage.classList.add('is-liquid');
  }

  function size() {
    const small = mobile.matches;
    if (small) chart.style.removeProperty('--chart-offset');
    picture = stage.querySelector(small ? '.hero__mobile-plate' : '.hero__tide');
    width = stage.clientWidth;
    height = stage.clientHeight;
    plate = Math.min(width, 460);
    ratio = Math.min(devicePixelRatio, 2);
    foam.width = Math.ceil(width * ratio);
    foam.height = Math.ceil(height * ratio);
    ink.setTransform(ratio, 0, 0, ratio, 0, 0);
    // Cap the texture work at the asset resolution; mobile crops below the sea.
    const scale = Math.min(ratio, picture.naturalWidth / sea.clientWidth || 1);
    sea.width = deck.width = Math.round(sea.clientWidth * scale);
    sea.height = deck.height = Math.round(sea.clientHeight * scale);
    prepareSeaMask(small);
    let seed = 4429;
    const rand = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
    points = Array.from({length: small ? 1350 : 2600}, () => ({
      u: rand(), lane: rand(), drift: rand()-.5, offset: rand()*TAU,
      speed: .018 + .027*rand(), radius: .5 + rand()**3 * (small ? 1.48 : 1.95),
      dx: 0, dy: 0,
    }));
    previous = 0;
  }

  // The exclusion zone tracks the actual moving sails, not a fixed screen point.
  function drawFoam(time, dt) {
    const t = time * .75;
    const rect = ship.getBoundingClientRect();
    const box = stage.getBoundingClientRect();
    const cx = rect.left + rect.width*.5 - box.left;
    const cy = rect.top + rect.height*.5 - box.top;
    const a = rect.width*.53 + 3, b = rect.height*.56 + 3;
    const small = mobile.matches;
    const w = small ? plate : width, h = small ? sea.clientHeight / 1.78 : height;
    ink.clearRect(0,0,width,height);
    ink.save();
    ink.beginPath();
    ink.rect(0,0,width,height);
    ink.ellipse(cx,cy,a,b,0,0,TAU);
    ink.clip('evenodd');
    sky(time);
    ink.restore();
    const bands = ['#f6f7f3','#0e38d6','#111520'];
    for (const p of points) {
      const u = (p.u + t*p.speed) % 1;
      const arch = Math.sin(u * 9 - t * 1.25 + p.offset * .22);
      const wave = Math.sin(u * 15 + t * 1.7 + p.offset);
      let x, y, tone;
      if (p.lane < .68) {
        // Sweep round the lower curl and the rising blue lip.
        const v = u * 1.46;
        x = Math.min(v, .9 + .06*Math.sin(v*5)) * (small ? .84 : .60);
        y = (small ? .94 : .59) - .085*Math.sin(v*6.2) - Math.pow(Math.max(0,v-.76),1.05)*1.46;
        const spread = (p.drift * Math.abs(p.drift)) * .8 * excursion;
        x += .014*arch + spread * Math.min(1,v);
        y += .019*arch + spread * Math.max(0,1.24-v);
        tone = p.drift < -.12 ? 0 : p.offset < 4.7 ? 1 : 2;
      } else {
        x = u*(small ? .79 : .55);
        y = (small ? .73 : .46) - .068*Math.sin(u*5.8) + .018*arch + .29*p.drift*excursion;
        tone = p.offset < 5.4 ? 0 : 1;
      }
      x = w*x + 2*wave;
      y = h*y + 2*arch;
      const mx = x-cursor.x, my = y-cursor.y;
      const impact = Math.max(0,1-Math.hypot(mx,my)/80);
      p.dx += ((mx-my*.5)*impact*2-p.dx)*Math.min(1,dt*8);
      p.dy += ((my+mx*.5)*impact*2-p.dy)*Math.min(1,dt*8);
      x += p.dx;
      y += p.dy;
      // Split the current above and below the hull. Particles fade at the
      // split and rejoin behind it, including when a finger pushes them back.
      const nx = (x-cx)/a;
      const ny = (y-cy)/b;
      const bend = Math.max(0, 1 - nx*nx/2.25);
      y += Math.sign(ny)*b*bend*Math.max(0,1.07 + .27*Math.abs(p.drift) + .09*wave - .85*Math.abs(ny));
      const distance = nx*nx + ((y-cy)/b)**2;
      if (distance < 1.04) continue;
      ink.fillStyle = bands[tone];
      ink.globalAlpha = (.40+.22*wave) * Math.min(1, (distance-1.04)*4, u*12, (1-u)*12);
      ink.fillRect(x,y,p.radius,p.radius);
    }
    ink.globalAlpha = 1;
  }

  const orbitRings = [
    { rFrac: 0.22, a0: -32, a1: 68, kind: 'solid', al: 0.24, tag: 'N 37°' },
    { rFrac: 0.275, a0: 18, a1: 112, kind: 'dots', al: 0.3, tag: '08:30' },
    { rFrac: 0.33, a0: -14, a1: 86, kind: 'dash', al: 0.22, tag: '12°' },
    { rFrac: 0.38, a0: 36, a1: 122, kind: 'ticks', al: 0.26, tag: '37°' },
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

  const RAD = Math.PI / 180;
  function inDarkTide(x,y) {
    return x < .54 && y < .57 - Math.max(0,x-.42)*2;
  }
  function sky(T) {
    const heroW = width, heroH = height, heroCtx = ink;
    const isMobHero = heroW < 768;
    const ox = heroW * 0.35;
    const oy = heroH * 0.39;
    const minDim = Math.min(heroW, heroH);

    heroCtx.lineCap = 'butt';
    if (!isMobHero) for (const q of orbitRings) {
      const rad = minDim * q.rFrac;
      const a0 = q.a0 * RAD;
      const a1 = q.a1 * RAD;

      heroCtx.save();
      heroCtx.globalAlpha = q.al * .54;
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
          const t = a * RAD;
          heroCtx.rect(ox + Math.cos(t) * rad - 0.7, oy + Math.sin(t) * rad - 0.7, 1.4, 1.4);
        }
        heroCtx.fill();
      } else if (q.kind === 'ticks') {
        heroCtx.beginPath();
        heroCtx.arc(ox, oy, rad, a0, a1);
        for (let a = q.a0; a <= q.a1; a += 4) {
          const t = a * RAD;
          const len = a % 20 === 0 ? 8 : 3.5;
          heroCtx.moveTo(ox + Math.cos(t) * rad, oy + Math.sin(t) * rad);
          heroCtx.lineTo(ox + Math.cos(t) * (rad - len), oy + Math.sin(t) * (rad - len));
        }
        heroCtx.stroke();
      }

      const endX = ox + Math.cos(a1) * rad;
      const endY = oy + Math.sin(a1) * rad;
      heroCtx.globalAlpha = q.al + 0.1;
      heroCtx.beginPath();
      heroCtx.arc(endX, endY, 2, 0, TAU);
      heroCtx.fill();
      heroCtx.font = '10px ui-monospace, Menlo, monospace';
      heroCtx.fillStyle = inDarkTide(endX / heroW, endY / heroH) ? 'rgba(246,247,243,0.72)' : '#4A5260';
      heroCtx.fillText(q.tag, endX + 6, endY + 3);
      heroCtx.restore();
    }


    for (const bird of wakeBirds) {
      const u = (bird.phase + T * bird.speed) % 1;
      const reach = isMobHero ? plate : width;
      const x = u * reach * (isMobHero ? .91 : .63);
      const heightScale = isMobHero ? sea.clientHeight / 1.78 : height;
      const y = (isMobHero ? .28 + u*.72 : bird.v0 + (bird.v1-bird.v0)*u) * heightScale
        + Math.sin(u*TAU)*bird.arc;
      const dark = isMobHero ? x < .67*plate && y < .79*plate : inDarkTide(x/width,y/height);
      ink.globalAlpha = Math.min(.8, u*5, (1-u)*5);
      drawFlappingSwallow(ink,x,y,bird.sc*(isMobHero ? .61 : .83),.46+.1*Math.cos(u*TAU),
        T*2.4 + bird.phase, dark ? '#f6f7f3' : '#0e38d6');
    }
    ink.globalAlpha = 1;
  }

  function frame(now) {
    request = 0;
    if (!active || document.hidden || still.matches) return;
    const dt = Math.min(.08, (now-previous)/1000);
    if (dt >= .031) {
      previous = now;
      time += dt;
      flow(time * phaseRate);
      drawFoam(time, dt);
    }
    request = requestAnimationFrame(frame);
  }
  function sync() {
    cancelAnimationFrame(request);
    if (still.matches) {
      stage.classList.remove('is-liquid');
      ink.clearRect(0,0,width,height);
      water.clearRect(0,0,sea.width,sea.height);
    } else if (active && !document.hidden) request = requestAnimationFrame(frame);
  }
  hero.addEventListener('pointermove', e=>{
    const r = stage.getBoundingClientRect();
    cursor.x = e.clientX-r.left;
    cursor.y = e.clientY-r.top;
    // A rigid sheet follows the mouse only. Never feed this offset to the water.
    if (e.pointerType === 'mouse' && !mobile.matches && !still.matches) {
      const x = (cursor.x / r.width - .5) * 8;
      const y = (cursor.y / r.height - .5) * 6;
      chart.style.setProperty('--chart-offset', `${x.toFixed(2)}px ${y.toFixed(2)}px`);
    }
  }, {passive:true});
  for (const event of ['pointerleave','pointerup','pointercancel']) {
    hero.addEventListener(event,()=>{
      cursor.x = cursor.y = -999;
      if (event !== 'pointerup') chart.style.removeProperty('--chart-offset');
    });
  }
  still.addEventListener('change',sync);
  document.addEventListener('visibilitychange',sync);
  size();
  new ResizeObserver(size).observe(stage);
  new IntersectionObserver(entries=>{
    active = entries[0].isIntersecting;
    sync();
  }).observe(hero);
})();
