const path = require("path");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
});

const PORT = process.env.PORT || 3000;
const XCOINS_PER_KILL = 100;
const MAP_HALF = 120;
const SHOT_COOLDOWN_MS = 82;
const MAX_SHOT_RANGE = 86;
const SHOT_ORIGIN_TOLERANCE = 8;
const AIM_DOT_MIN = 0.9;
const HIT_RADIUS = 5.5;
const FIXED_DAMAGE = 22;
const MAX_MOVE_DELTA = 9;

const players = new Map();
let botIdCounter = 0;

function randomSpawn() {
  const x = (Math.random() - 0.5) * MAP_HALF * 1.6;
  const z = (Math.random() - 0.5) * MAP_HALF * 1.6;
  return { x, z };
}

function ensureBots(count = 4) {
  const humans = [...players.values()].filter((p) => !p.isBot).length;
  const wantBots = Math.max(0, count - humans);
  const bots = [...players.values()].filter((p) => p.isBot);
  while (bots.length < wantBots) {
    const id = `bot_${++botIdCounter}`;
    const spawn = randomSpawn();
    players.set(id, {
      id,
      isBot: true,
      x: spawn.x,
      z: spawn.z,
      rotY: Math.random() * Math.PI * 2,
      vx: 0,
      vz: 0,
      hp: 100,
      kills: 0,
      xcoins: 0,
      name: `Bot ${bots.length + 1}`,
    });
    bots.push(players.get(id));
  }
}

function syncBots(dt) {
  for (const p of players.values()) {
    if (!p.isBot || p.hp <= 0) continue;
    const speed = 14 + Math.sin(Date.now() * 0.001 + p.id.length) * 4;
    p.rotY += (Math.random() - 0.45) * dt * 1.2;
    p.vx = Math.sin(p.rotY) * speed * dt;
    p.vz = Math.cos(p.rotY) * speed * dt;
    p.x += p.vx;
    p.z += p.vz;
    p.x = Math.max(-MAP_HALF, Math.min(MAP_HALF, p.x));
    p.z = Math.max(-MAP_HALF, Math.min(MAP_HALF, p.z));
  }
}

setInterval(() => {
  syncBots(1 / 20);
  io.emit("state", serializeState());
}, 50);

function sq(n) {
  return n * n;
}

/**
 * Prüft Schuss serverseitig: Ursprung nahe am Spieler, Einheitsrichtung,
 * Ziel in Reichweite und nah genug an der Schusslinie.
 */
function validateShot(attacker, target, ox, oy, oz, dx, dy, dz) {
  if (!target || target.hp <= 0 || target.id === attacker.id) return false;
  const nums = [ox, oy, oz, dx, dy, dz];
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return false;

  const drift = Math.hypot(attacker.x - ox, attacker.z - oz);
  if (drift > SHOT_ORIGIN_TOLERANCE || Math.abs(oy - 1.2) > 2.5) return false;

  const len = Math.hypot(dx, dy, dz);
  if (len < 0.92 || len > 1.08) return false;
  dx /= len;
  dy /= len;
  dz /= len;

  const tx = target.x;
  const ty = 1;
  const tz = target.z;
  const fx = tx - ox;
  const fy = ty - oy;
  const fz = tz - oz;
  const dist = Math.hypot(fx, fy, fz);
  if (dist > MAX_SHOT_RANGE || dist < 0.4) return false;

  const toLen = dist;
  const nd = (fx / toLen) * dx + (fy / toLen) * dy + (fz / toLen) * dz;
  if (nd < AIM_DOT_MIN) return false;

  const proj = fx * dx + fy * dy + fz * dz;
  if (proj < 0) return false;
  const px = ox + dx * proj;
  const py = oy + dy * proj;
  const pz = oz + dz * proj;
  const perpSq = sq(tx - px) + sq(ty - py) + sq(tz - pz);
  if (perpSq > sq(HIT_RADIUS)) return false;

  return true;
}

function serializeState() {
  return {
    players: [...players.values()].map((p) => ({
      id: p.id,
      isBot: !!p.isBot,
      x: p.x,
      z: p.z,
      rotY: p.rotY,
      hp: p.hp,
      kills: p.kills,
      xcoins: p.xcoins,
      name: p.name || "Spieler",
    })),
  };
}

app.use(express.static(path.join(__dirname, "public")));

io.on("connection", (socket) => {
  const spawn = randomSpawn();
  const id = socket.id;
  players.set(id, {
    id,
    isBot: false,
    x: spawn.x,
    z: spawn.z,
    rotY: 0,
    vx: 0,
    vz: 0,
    hp: 100,
    kills: 0,
    xcoins: 0,
    name: `Spieler`,
  });
  ensureBots(5);

  socket.emit("init", { id, state: serializeState(), xcoinsPerKill: XCOINS_PER_KILL });

  socket.broadcast.emit("playerJoined", { id });

  socket.on("rename", (name) => {
    const p = players.get(id);
    if (!p || typeof name !== "string") return;
    p.name = name.slice(0, 24).trim() || "Spieler";
    io.emit("state", serializeState());
  });

  socket.on("move", (data) => {
    const p = players.get(id);
    if (!p || p.isBot) return;
    if (typeof data.x !== "number" || typeof data.z !== "number" || typeof data.rotY !== "number") return;
    let nx = Math.max(-MAP_HALF, Math.min(MAP_HALF, data.x));
    let nz = Math.max(-MAP_HALF, Math.min(MAP_HALF, data.z));
    const step = Math.hypot(nx - p.x, nz - p.z);
    if (step > MAX_MOVE_DELTA) {
      const s = MAX_MOVE_DELTA / step;
      nx = p.x + (nx - p.x) * s;
      nz = p.z + (nz - p.z) * s;
    }
    p.x = nx;
    p.z = nz;
    p.rotY = data.rotY;
  });

  socket.on("hit", (payload) => {
    const attacker = players.get(id);
    const targetId = payload && payload.targetId;
    const target = typeof targetId === "string" ? players.get(targetId) : null;
    const o = payload && payload.origin;
    const d = payload && payload.dir;
    if (!attacker || attacker.isBot || attacker.hp <= 0 || !target) return;

    const now = Date.now();
    if (now - (attacker.lastShotAt || 0) < SHOT_COOLDOWN_MS) return;

    const ok = validateShot(attacker, target, o && o.x, o && o.y, o && o.z, d && d.x, d && d.y, d && d.z);
    if (!ok) return;

    attacker.lastShotAt = now;
    target.hp -= FIXED_DAMAGE;
    if (target.hp <= 0) {
      target.hp = 0;
      attacker.kills += 1;
      attacker.xcoins += XCOINS_PER_KILL;
      io.emit("kill", {
        killerId: id,
        victimId: targetId,
        xcoinsAwarded: XCOINS_PER_KILL,
      });
      setTimeout(() => {
        const respawn = randomSpawn();
        target.hp = 100;
        target.x = respawn.x;
        target.z = respawn.z;
        io.emit("state", serializeState());
      }, 1200);
    }
    io.emit("state", serializeState());
  });

  socket.on("disconnect", () => {
    players.delete(id);
    io.emit("playerLeft", { id });
    io.emit("state", serializeState());
  });
});

server.listen(PORT, () => {
  console.log(`Auto-Shooter: http://localhost:${PORT}`);
});
