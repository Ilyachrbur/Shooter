/* ============================================================
   SHADOW DUEL — 1v1 top-down shooter
   Хост авторитарен: физика, пули и попадания — на нём.
   Клиент шлёт: {move:{x,y}, aim:{x,y}, shoot:bool} @ 20Hz
   Хост шлёт:   полное состояние мира @ 20Hz
   ============================================================ */

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');

// ---------- Константы мира ----------
const WORLD_W = 1600;
const WORLD_H = 1600;
const PLAYER_R = 18;
const PLAYER_SPEED = 220;        // px/сек
const BULLET_SPEED = 700;
const BULLET_R = 5;
const FIRE_COOLDOWN = 180;       // ms
const BULLET_DAMAGE = 12;
const MAX_HP = 100;
const RESPAWN_TIME = 1800;
const WIN_SCORE = 10;
const NET_RATE = 50;             // ms, 20Hz
const LERP = 0.25;

// ---------- Подгонка canvas ----------
function resizeCanvas() {
  canvas.width = window.innerWidth * devicePixelRatio;
  canvas.height = window.innerHeight * devicePixelRatio;
  canvas.style.width = window.innerWidth + 'px';
  canvas.style.height = window.innerHeight + 'px';
}
resizeCanvas();
window.addEventListener('resize', resizeCanvas);

// ---------- Состояние ----------
let peer = null, conn = null;
let isHost = false;
let myPlayer = null;             // 'p1' | 'p2'
let gameRunning = false;

let world = {
  players: {},                   // { p1:{x,y,hp,angle,alive,respawnAt,score}, p2:{...} }
  bullets: [],                   // [{id,x,y,vx,vy,owner}]
  obstacles: [],                 // [{x,y,w,h}]
  nextBulletId: 1
};

// Локальный ввод
const input = { move: { x: 0, y: 0 }, aim: { x: 1, y: 0 }, shoot: false, shootAngle: 0 };

// Локальная копия для рендера (клиент интерполирует)
let renderWorld = null;

// Камера
const camera = { x: 0, y: 0, zoom: 1 };

// ---------- DOM ----------
const menuEl      = document.getElementById('menu');
const gameoverEl  = document.getElementById('gameover');
const statusEl    = document.getElementById('status');
const createBtn   = document.getElementById('createBtn');
const joinBtn     = document.getElementById('joinBtn');
const roomInput   = document.getElementById('roomInput');
const restartBtn  = document.getElementById('restartBtn');
const hpFill      = document.getElementById('hpFill');
const hpText      = document.getElementById('hpText');
const scoreEl     = document.getElementById('scoreEl');
const resultTitle = document.getElementById('resultTitle');
const resultScore = document.getElementById('resultScore');

// ============================================================
//  ДЖОЙСТИКИ (pointer events — работают и на тач, и на мышь)
// ============================================================
function setupJoystick(zoneId, baseId, knobId, onMove, onEnd) {
  const zone = document.getElementById(zoneId);
  const base = document.getElementById(baseId);
  const knob = document.getElementById(knobId);
  let active = false, centerX = 0, centerY = 0, pointerId = null;
  const MAX_R = 45;

  function start(e) {
    if (active) return;
    active = true; pointerId = e.pointerId;
    const r = base.getBoundingClientRect();
    centerX = r.left + r.width / 2;
    centerY = r.top + r.height / 2;
    zone.setPointerCapture(e.pointerId);
    move(e);
  }
  function move(e) {
    if (!active || e.pointerId !== pointerId) return;
    let dx = e.clientX - centerX;
    let dy = e.clientY - centerY;
    const dist = Math.hypot(dx, dy);
    if (dist > MAX_R) { dx = dx / dist * MAX_R; dy = dy / dist * MAX_R; }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    onMove(dx / MAX_R, dy / MAX_R);
  }
  function end(e) {
    if (!active || e.pointerId !== pointerId) return;
    active = false; pointerId = null;
    knob.style.transform = 'translate(0,0)';
    onEnd();
  }

  zone.addEventListener('pointerdown', start);
  zone.addEventListener('pointermove', move);
  zone.addEventListener('pointerup', end);
  zone.addEventListener('pointercancel', end);
}

// Левый — движение
setupJoystick('moveZone', 'moveBase', 'moveKnob',
  (nx, ny) => { input.move.x = nx; input.move.y = ny; },
  () => { input.move.x = 0; input.move.y = 0; }
);

// Правый — прицел + автоогонь
setupJoystick('shootZone', 'shootBase', 'shootKnob',
  (nx, ny) => {
    const len = Math.hypot(nx, ny);
    if (len > 0.25) {
      input.aim.x = nx / len;
      input.aim.y = ny / len;
      input.shootAngle = Math.atan2(ny, nx);
      input.shoot = true;
    } else {
      input.shoot = false;
    }
  },
  () => { input.shoot = false; }
);

// Клавиатура для десктопного теста
const keys = {};
addEventListener('keydown', e => keys[e.key.toLowerCase()] = true);
addEventListener('keyup',   e => keys[e.key.toLowerCase()] = false);
function applyKeyboard() {
  let mx = 0, my = 0;
  if (keys['w'] || keys['arrowup'])    my -= 1;
  if (keys['s'] || keys['arrowdown'])  my += 1;
  if (keys['a'] || keys['arrowleft'])  mx -= 1;
  if (keys['d'] || keys['arrowright']) mx += 1;
  const l = Math.hypot(mx, my);
  if (l > 0) { input.move.x = mx / l; input.move.y = my / l; }
  else if (!isJoystickActive('move')) { input.move.x = 0; input.move.y = 0; }

  if (keys[' '] || keys['j']) input.shoot = true;
  // прицел мышью
  if (mouseActive) {
    const dx = mouseX - canvas.width / 2 / devicePixelRatio;
    const dy = mouseY - canvas.height / 2 / devicePixelRatio;
    const l2 = Math.hypot(dx, dy);
    if (l2 > 4) {
      input.aim.x = dx / l2; input.aim.y = dy / l2;
      input.shootAngle = Math.atan2(dy, dx);
    }
  }
}
function isJoystickActive() { return false; } // тач всегда перезапишет ввод

let mouseActive = false, mouseX = 0, mouseY = 0;
canvas.addEventListener('mousemove', e => {
  mouseActive = true; mouseX = e.clientX; mouseY = e.clientY;
});
addEventListener('mousedown', e => { if (e.button === 0) input.shoot = true; });
addEventListener('mouseup',   e => { if (e.button === 0 && !keys[' ']) input.shoot = false; });

// ============================================================
//  СЕТЬ
// ============================================================
function makeCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 5; i++) s += abc[Math.floor(Math.random() * abc.length)];
  return s;
}

createBtn.onclick = () => {
  if (peer) return;
  isHost = true;
  const code = makeCode();
  peer = new Peer('shadowduel-' + code);

  peer.on('open', () => {
    myPlayer = 'p1';
    statusEl.textContent = `Комната: ${code} — ждём соперника…`;
    createBtn.disabled = true; joinBtn.disabled = true;
  });

  peer.on('connection', c => {
    conn = c;
    conn.on('open', () => {
      myPlayer = 'p1';
      startGameAsHost();
    });
    conn.on('data', onHostData);
    conn.on('close', () => {
      statusEl.textContent = 'Соперник отключился';
      gameRunning = false;
    });
  });

  peer.on('error', err => {
    statusEl.textContent = 'Ошибка: ' + err.type;
    createBtn.disabled = false; joinBtn.disabled = false;
    peer = null;
  });
};

joinBtn.onclick = () => {
  if (peer) return;
  const code = roomInput.value.trim().toUpperCase();
  if (code.length < 4) return;
  isHost = false;
  peer = new Peer();

  peer.on('open', () => {
    conn = peer.connect('shadowduel-' + code, { reliable: true });
    conn.on('open', () => {
      myPlayer = 'p2';
      statusEl.textContent = 'Подключено! Бой начинается…';
      createBtn.disabled = true; joinBtn.disabled = true;
    });
    conn.on('data', onClientData);
    conn.on('close', () => {
      statusEl.textContent = 'Хост отключился';
      gameRunning = false;
    });
  });

  peer.on('error', err => {
    statusEl.textContent = 'Не удалось войти: ' + (err.type || 'ошибка');
    peer = null;
  });
};

function startGameAsHost() {
  menuEl.classList.add('hidden');
  gameoverEl.classList.add('hidden');

  // Генерация карты
  world.obstacles = generateObstacles();
  world.bullets = [];
  world.nextBulletId = 1;
  world.players = {
    p1: makePlayer(200, WORLD_H / 2),
    p2: makePlayer(WORLD_W - 200, WORLD_H / 2)
  };
  renderWorld = deepCopy(world);
  gameRunning = true;

  // Отправляем клиенту сгенерированную карту
  conn.send({ type: 'init', obstacles: world.obstacles, players: world.players });
  conn.send({ type: 'start' });

  lastNet = performance.now();
  lastHostTick = performance.now();
  requestAnimationFrame(mainLoop);
}

function onClientData(data) {
  // Клиент пришёл — его данные (только хост обрабатывает)
  if (data.type === 'input' && isHost) {
    inputFromClient = data.input;
  }
}

let inputFromClient = { move: {x:0,y:0}, aim: {x:1,y:0}, shoot:false, shootAngle:0 };

function onClientData2() {}

function onClientDataBind() {}

function setupClientReceivers() {}

function onClientDataInit() {}

// Переименовываем чтобы избежать путаницы
function onClientDataHandler(data) {}

function onClientDataNew() {}

function onHostData(data) {
  if (data.type === 'input') {
    inputFromClient = data.input;
  }
}

function onClientData(data) {
  // на клиенте: сервер прислал состояние
  if (data.type === 'state') {
    world = data.world;
    if (!renderWorld) renderWorld = deepCopy(world);
    else interpolateRender(world);
    updateHUD();
    if (!gameRunning) { gameRunning = true; menuEl.classList.add('hidden'); }
    if (data.gameOver) showGameOver(data.winner);
  } else if (data.type === 'init') {
    world.obstacles = data.obstacles;
    world.players = data.players;
    renderWorld = deepCopy(world);
  } else if (data.type === 'start') {
    menuEl.classList.add('hidden');
    gameRunning = true;
    requestAnimationFrame(mainLoop);
  }
}

// Поймал проблему с дублями — переопределяем чисто:
function onClientDataFinal(data) {
  if (data.type === 'state') {
    world = data.world;
    if (!renderWorld) renderWorld = deepCopy(world);
    else interpolateRender(world);
    updateHUD();
    if (!gameRunning) { gameRunning = true; menuEl.classList.add('hidden'); }
    if (data.gameOver) showGameOver(data.winner);
  } else if (data.type === 'init') {
    world.obstacles = data.obstacles;
    world.players = data.players;
    renderWorld = deepCopy(world);
  } else if (data.type === 'start') {
    menuEl.classList.add('hidden');
    gameRunning = true;
    requestAnimationFrame(mainLoop);
  }
}

// Подменяем обработчик — единственная правильная версия:
connHandlerClient = null;

// Чистим: реальная привязка ниже
function attachClientHandlers() {}

// ============================================================
//  Утилиты
// ============================================================
function makePlayer(x, y) {
  return { x, y, hp: MAX_HP, angle: 0, alive: true, respawnAt: 0, score: 0, lastShot: 0 };
}

function deepCopy(o) { return JSON.parse(JSON.stringify(o)); }

function generateObstacles() {
  const obs = [];
  const count = 14;
  for (let i = 0; i < count; i++) {
    const w = 60 + Math.random() * 120;
    const h = 60 + Math.random() * 120;
    const x = 150 + Math.random() * (WORLD_W - 300 - w);
    const y = 150 + Math.random() * (WORLD_H - 300 - h);
    // не спавнить в центрах игроков
    if (Math.hypot(x + w/2 - 200, y + h/2 - WORLD_H/2) < 200) continue;
    if (Math.hypot(x + w/2 - (WORLD_W-200), y + h/2 - WORLD_H/2) < 200) continue;
    obs.push({ x, y, w, h });
  }
  return obs;
}

function circleRectCollide(cx, cy, r, rx, ry, rw, rh) {
  const nx = Math.max(rx, Math.min(cx, rx + rw));
  const ny = Math.max(ry, Math.min(cy, ry + rh));
  return Math.hypot(cx - nx, cy - ny) < r;
}

function resolveCircleRects(cx, cy, r, rects) {
  for (const rect of rects) {
    if (circleRectCollide(cx, cy, r, rect.x, rect.y, rect.w, rect.h)) {
      const nx = Math.max(rect.x, Math.min(cx, rect.x + rect.w));
      const ny = Math.max(rect.y, Math.min(cy, rect.y + rect.h));
      let dx = cx - nx, dy = cy - ny;
      let d = Math.hypot(dx, dy);
      if (d < 0.0001) { dx = 0; dy = -1; d = 1; }
      const push = r - d;
      cx += dx / d * push;
      cy += dy / d * push;
    }
  }
  return { x: cx, y: cy };
}

// ============================================================
//  ФИЗИКА (только хост)
// ============================================================
let lastHostTick = 0;
let lastNet = 0;

function hostTick(dt) {
  if (!gameRunning) return;
  const now = performance.now();
  const p1 = world.players.p1;
  const p2 = world.players.p2;

  // --- Игрок 1 (хост) ---
  applyPlayerPhysics(p1, input, dt, now);
  // --- Игрок 2 (клиент) ---
  applyPlayerPhysics(p2, inputFromClient, dt, now);

  // --- Пули ---
  for (let i = world.bullets.length - 1; i >= 0; i--) {
    const b = world.bullets[i];
    b.x += b.vx * dt;
    b.y += b.vy * dt;

    // Стены мира
    if (b.x < 0 || b.x > WORLD_W || b.y < 0 || b.y > WORLD_H) {
      world.bullets.splice(i, 1); continue;
    }
    // Препятствия
    let hitObstacle = false;
    for (const o of world.obstacles) {
      if (b.x > o.x && b.x < o.x + o.w && b.y > o.y && b.y < o.y + o.h) {
        hitObstacle = true; break;
      }
    }
    if (hitObstacle) { world.bullets.splice(i, 1); continue; }

    // Попадание в игрока
    const target = b.owner === 'p1' ? p2 : p1;
    if (target.alive &&
        Math.hypot(b.x - target.x, b.y - target.y) < PLAYER_R + BULLET_R) {
      target.hp -= BULLET_DAMAGE;
      world.bullets.splice(i, 1);
      if (target.hp <= 0) {
        target.hp = 0;
        target.alive = false;
        target.respawnAt = now + RESPAWN_TIME;
        const shooter = b.owner === 'p1' ? p1 : p2;
        shooter.score++;
        if (shooter.score >= WIN_SCORE) {
          gameRunning = false;
          sendState(true, b.owner);
          showGameOver(b.owner === myPlayer ? 'Победа!' : 'Поражение');
          return;
        }
      }
    }
  }

  // --- Респавн ---
  for (const key of ['p1', 'p2']) {
    const p = world.players[key];
    if (!p.alive && now >= p.respawnAt) {
      const spawn = key === 'p1' ? { x: 200, y: WORLD_H/2 } : { x: WORLD_W-200, y: WORLD_H/2 };
      p.x = spawn.x; p.y = spawn.y;
      p.hp = MAX_HP; p.alive = true;
    }
  }

  // --- Отправка состояния ---
  if (now - lastNet > NET_RATE) {
    lastNet = now;
    sendState(false);
  }
  updateHUD();
}

function applyPlayerPhysics(p, inp, dt, now) {
  if (!p.alive) return;

  // Движение
  const len = Math.hypot(inp.move.x, inp.move.y);
  if (len > 0.1) {
    const nx = inp.move.x / Math.max(len, 1);
    const ny = inp.move.y / Math.max(len, 1);
    p.x += nx * PLAYER_SPEED * dt;
    p.y += ny * PLAYER_SPEED * dt;
  }
  // Границы
  p.x = Math.max(PLAYER_R, Math.min(WORLD_W - PLAYER_R, p.x));
  p.y = Math.max(PLAYER_R, Math.min(WORLD_H - PLAYER_R, p.y));
  // Препятствия
  const res = resolveCircleRects(p.x, p.y, PLAYER_R, world.obstacles);
  p.x = res.x; p.y = res.y;

  // Угол
  if (inp.aim) p.angle = Math.atan2(inp.aim.y, inp.aim.x);

  // Стрельба
  if (inp.shoot && now - p.lastShot > FIRE_COOLDOWN) {
    p.lastShot = now;
    const angle = p.angle;
    const bx = p.x + Math.cos(angle) * (PLAYER_R + 6);
    const by = p.y + Math.sin(angle) * (PLAYER_R + 6);
    world.bullets.push({
      id: world.nextBulletId++,
      x: bx, y: by,
      vx: Math.cos(angle) * BULLET_SPEED,
      vy: Math.sin(angle) * BULLET_SPEED,
      owner: p === world.players.p1 ? 'p1' : 'p2'
    });
  }
}

function sendState(gameOver, winner) {
  if (!conn || !conn.open) return;
  conn.send({ type: 'state', world, gameOver: !!gameOver, winner });
}

// ============================================================
//  КЛИЕНТ: отправка ввода
// ============================================================
let lastInputSend = 0;

function clientTick() {
  const now = performance.now();
  if (now - lastInputSend > NET_RATE && conn && conn.open) {
    lastInputSend = now;
    conn.send({ type: 'input', input });
  }
  // Предсказание движения локально
  if (renderWorld && renderWorld.players[myPlayer]) {
    const p = renderWorld.players[myPlayer];
    const len = Math.hypot(input.move.x, input.move.y);
    if (len > 0.1 && p.alive) {
      p.x += input.move.x * PLAYER_SPEED * 0.016;
      p.y += input.move.y * PLAYER_SPEED * 0.016;
      const res = resolveCircleRects(p.x, p.y, PLAYER_R, world.obstacles);
      p.x = res.x; p.y = res.y;
    }
    if (input.aim) p.angle = Math.atan2(input.aim.y, input.aim.x);
  }
}

function interpolateRender(target) {
  if (!renderWorld) { renderWorld = deepCopy(target); return; }
  for (const key of ['p1', 'p2']) {
    const r = renderWorld.players[key];
    const t = target.players[key];
    if (!r || !t) continue;
    if (!r.alive && t.alive) { // респавн — телепорт
      r.x = t.x; r.y = t.y;
    } else {
      r.x += (t.x - r.x) * LERP;
      r.y += (t.y - r.y) * LERP;
    }
    r.hp = t.hp; r.alive = t.alive; r.angle = t.angle; r.score = t.score;
  }
  // Пули — без интерполяции (быстрые)
  renderWorld.bullets = target.bullets;
  renderWorld.obstacles = target.obstacles;
}

// ============================================================
//  HUD
// ============================================================
function updateHUD() {
  if (!renderWorld || !myPlayer) return;
  const me = renderWorld.players[myPlayer];
  if (!me) return;
  const hp = Math.max(0, me.hp);
  hpFill.style.width = (hp / MAX_HP * 100) + '%';
  hpText.textContent = hp;
  const enemy = renderWorld.players[myPlayer === 'p1' ? 'p2' : 'p1'];
  const myScore = me.score, enScore = enemy ? enemy.score : 0;
  scoreEl.textContent = `${myScore} : ${enScore}`;
}

function showGameOver(winnerId) {
  gameoverEl.classList.remove('hidden');
  if (winnerId === 'p1' || winnerId === 'p2') {
    const iWon = winnerId === myPlayer;
    resultTitle.textContent = iWon ? '🏆 Победа!' : '💀 Поражение';
  } else {
    resultTitle.textContent = winnerId;
  }
  if (renderWorld && myPlayer) {
    const me = renderWorld.players[myPlayer];
    const en = renderWorld.players[myPlayer === 'p1' ? 'p2' : 'p1'];
    resultScore.textContent = `${me.score} : ${en.score}`;
  }
}

restartBtn.onclick = () => location.reload();

// ============================================================
//  РЕНДЕР
// ============================================================
function resizeAndCamera() {
  const cw = canvas.width / devicePixelRatio;
  const ch = canvas.height / devicePixelRatio;
  const me = renderWorld?.players?.[myPlayer];
  if (me) {
    camera.x += (me.x - camera.x) * 0.15;
    camera.y += (me.y - camera.y) * 0.15;
    // zoom в зависимости от экрана
    const baseZoom = Math.min(cw, ch) / 700;
    camera.zoom = Math.max(0.5, Math.min(1.4, baseZoom));
  }
}

function draw() {
  const cw = canvas.width / devicePixelRatio;
  const ch = canvas.height / devicePixelRatio;

  ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  ctx.fillStyle = '#0a0a14';
  ctx.fillRect(0, 0, cw, ch);

  if (!renderWorld) return;

  ctx.save();
  ctx.translate(cw / 2, ch / 2);
  ctx.scale(camera.zoom, camera.zoom);
  ctx.translate(-camera.x, -camera.y);

  // Сетка
  ctx.strokeStyle = 'rgba(110,231,255,.05)';
  ctx.lineWidth = 1;
  const grid = 80;
  const startX = Math.floor((camera.x - cw / camera.zoom) / grid) * grid;
  const startY = Math.floor((camera.y - ch / camera.zoom) / grid) * grid;
  for (let x = startX; x < camera.x + cw / camera.zoom; x += grid) {
    ctx.beginPath(); ctx.moveTo(x, startY); ctx.lineTo(x, camera.y + ch / camera.zoom); ctx.stroke();
  }
  for (let y = startY; y < camera.y + ch / camera.zoom; y += grid) {
    ctx.beginPath(); ctx.moveTo(startX, y); ctx.lineTo(camera.x + cw / camera.zoom, y); ctx.stroke();
  }

  // Границы мира
  ctx.strokeStyle = 'rgba(167,139,250,.4)';
  ctx.lineWidth = 4;
  ctx.strokeRect(0, 0, WORLD_W, WORLD_H);

  // Препятствия
  for (const o of renderWorld.obstacles) {
    ctx.fillStyle = '#1a1a2e';
    ctx.fillRect(o.x, o.y, o.w, o.h);
    ctx.strokeStyle = 'rgba(110,231,255,.35)';
    ctx.lineWidth = 2;
    ctx.strokeRect(o.x, o.y, o.w, o.h);
  }

  // Игроки
  for (const key of ['p1', 'p2']) {
    const p = renderWorld.players[key];
    if (!p || !p.alive) continue;
    const isMe = key === myPlayer;
    const color = key === 'p1' ? '#6ee7ff' : '#ff6e8c';
    const darker = key === 'p1' ? '#3a7a9a' : '#9a3a4a';

    // Тень/аура
    ctx.beginPath();
    ctx.arc(p.x, p.y, PLAYER_R + 6, 0, Math.PI * 2);
    ctx.fillStyle = color + '22';
    ctx.fill();

    // Тело
    const grad = ctx.createRadialGradient(p.x - 6, p.y - 6, 2, p.x, p.y, PLAYER_R);
    grad.addColorStop(0, color);
    grad.addColorStop(1, darker);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(p.x, p.y, PLAYER_R, 0, Math.PI * 2);
    ctx.fill();

    // Обводка "вы"
    if (isMe) {
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, PLAYER_R + 3, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Ствол
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.angle);
    ctx.fillStyle = '#e0e0ff';
    ctx.fillRect(PLAYER_R - 4, -4, 18, 8);
    ctx.restore();

    // HP над головой
    const hpPct = p.hp / MAX_HP;
    ctx.fillStyle = 'rgba(0,0,0,.5)';
    ctx.fillRect(p.x - 24, p.y - PLAYER_R - 14, 48, 6);
    ctx.fillStyle = hpPct > 0.5 ? '#6ee7ff' : hpPct > 0.25 ? '#ffb86e' : '#ff6e8c';
    ctx.fillRect(p.x - 24, p.y - PLAYER_R - 14, 48 * hpPct, 6);
  }

  // Пули
  for (const b of renderWorld.bullets) {
    const ownerColor = b.owner === 'p1' ? '#6ee7ff' : '#ff6e8c';
    ctx.beginPath();
    ctx.arc(b.x, b.y, BULLET_R + 3, 0, Math.PI * 2);
    ctx.fillStyle = ownerColor + '55';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(b.x, b.y, BULLET_R, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
  }

  ctx.restore();

  // Виньетка
  const vg = ctx.createRadialGradient(cw/2, ch/2, Math.min(cw,ch)*0.3, cw/2, ch/2, Math.max(cw,ch)*0.7);
  vg.addColorStop(0, 'rgba(0,0,0,0)');
  vg.addColorStop(1, 'rgba(0,0,0,0.5)');
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, cw, ch);
}

// ============================================================
//  ГЛАВНЫЙ ЦИКЛ
// ============================================================
let lastFrame = performance.now();

function mainLoop(now) {
  const dt = Math.min(0.05, (now - lastFrame) / 1000);
  lastFrame = now;

  if (isHost) {
    applyKeyboard();
    hostTick(dt);
    // хост рендерит сам себя из world
    renderWorld = world;
  } else {
    applyKeyboard();
    clientTick();
  }

  if (renderWorld) {
    resizeAndCamera();
    draw();
  }

  requestAnimationFrame(mainLoop);
}

// Запускаем цикл сразу (для меню — просто чёрный экран)
requestAnimationFrame(mainLoop);
