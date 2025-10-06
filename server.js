"use strict";
const WebSocket = require("ws");
const BotAIClass = require("./botAI");

const wss = new WebSocket.Server({ port: 8080 });

console.log("✅ Game server running on ws://localhost:8080");

// --- Configuration ---
const CONFIG = {
  UPDATE_RATE: 100,
  MAX_ATTACK_RANGE: 200,
  ATTACK_COOLDOWN: 300,
  BOT_ATTACK_COOLDOWN: 400,
  MAX_PLAYERS: 100,
  START_HEALTH: 1000,
  SWORD_DAMAGE: 20,
  ITEM_RESPAWN_INTERVAL: 500,
  MAX_PICKABLE_SWORDS: 300,
  PICK_RANGE: 50,
  CELL_SIZE: 800,
  ROTATION_SPEED: 200,
  TELEPORT_COOLDOWN: 2000,
  DEATH_DISCONNECT_DELAY: 5000,
  RESPAWN_REQUEST_TIMEOUT: 10000,
  HEALTH_UPDATE_INTERVAL: 5000,
  SHIELD_SPAWN_INTERVAL: 10000,
  POTION_SPAWN_INTERVAL: 10000,
  LEADERBOARD_UPDATE_INTERVAL: 10000,
  LEADERBOARD_SIZE: 10,
  SWORD_UPGRADE_THRESHOLD: 8,
  MAX_SWORD_LEVEL: 9,
  SAFE_SPAWN_RADIUS: 200,
  SAFE_SPAWN_ATTEMPTS: 20,
  ANGLE_TOLERANCE: 15,
  INVULN_AFTER_TELEPORT: 500,
  BOT_SPEED: 180,
  BOT_RETREAT_SPEED: 220,
  LOW_HEALTH_THRESHOLD: 300,
  BOT_ATTACK_RADIUS: 1500,
  BOT_POTION_RADIUS: 1200,
  BOT_SWORD_RADIUS: 2000,
  BOT_WANDER_SPEED: 80,
  BOT_WANDER_RADIUS: 600,
  BOT_WANDER_DURATION: 3000,
  MIN_BOT_DISTANCE: 100,
  BOT_UPDATE_INTERVAL: 150,
};

const MAPS = Object.freeze({
  desert: { start: { x: -22600, y: -1600 }, end: { x: -17500, y: 2000 } },
  grass: { start: { x: -4000, y: -1500 }, end: { x: 1200, y: 1500 } },
});

const TELEPORTERS = Object.freeze([
  {
    map: "grass",
    start: { x: -500, y: 900 },
    end: { x: -30, y: 1380 },
    targetMap: "desert",
  },
  {
    map: "desert",
    start: { x: -22100, y: -220 },
    end: { x: -21600, y: 220 },
    targetMap: "grass",
  },
]);

// --- Game State ---
const gameState = {
  clients: {},
  players: {},
  playersHealth: {},
  playersSwords: {},
  pickables: {},
  stats: {},
  dirtyPlayers: {},
  playerGrid: {},
  itemGrid: {},
  playerKeys: {},
  itemKeys: {},
  playerTeleCooldowns: {},
  lastSwordUpdate: Date.now(),
  lastSwordBroadcast: {},
  botCount: 0,
  lastLeaderboardBroadcast: 0,
};

// Initialize BotAI with config and maps
const BotAI = new BotAIClass(CONFIG, MAPS);

// --- Utilities ---
const generateId = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

const send = (ws, obj) => {
  if (ws?.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ ...obj, ts: Date.now() }));
    } catch (err) {
      console.warn("Failed to send:", err.message);
    }
  }
};

const sendToAll = (obj, excludeId = null) => {
  for (const id in gameState.clients) {
    if (id !== excludeId) send(gameState.clients[id], obj);
  }
};

const sendToMap = (mapName, obj, excludeId = null) => {
  for (const id in gameState.clients) {
    if (id !== excludeId && gameState.players[id]?.map === mapName)
      send(gameState.clients[id], obj);
  }
};

const getCellCoords = (x, y) => ({
  cx: Math.floor(x / CONFIG.CELL_SIZE),
  cy: Math.floor(y / CONFIG.CELL_SIZE),
});

const normalizeAngle = (angle) =>
  typeof angle === "number" && !isNaN(angle) ? (angle + 360) % 360 : 0;

const distance = (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1);

const angleToTarget = (x1, y1, x2, y2) =>
  (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;

// --- Grid Management ---
const updateGrid = (id, x, y, grid, keys) => {
  const { cx, cy } = getCellCoords(x, y);
  const newKey = `${cx},${cy}`;
  const oldKey = keys[id];
  if (oldKey !== newKey) {
    if (oldKey && grid[oldKey]) {
      grid[oldKey].delete(id);
      if (grid[oldKey].size === 0) delete grid[oldKey];
    }
    if (!grid[newKey]) grid[newKey] = new Set();
    grid[newKey].add(id);
    keys[id] = newKey;
  }
};

const removeFromGrid = (id, grid, keys) => {
  const key = keys[id];
  if (key && grid[key]) {
    grid[key].delete(id);
    if (grid[key].size === 0) delete grid[key];
  }
  delete keys[id];
};

const addToPlayerGrid = (id, x, y) =>
  updateGrid(id, x, y, gameState.playerGrid, gameState.playerKeys);

const moveInPlayerGrid = addToPlayerGrid;

const removeFromPlayerGrid = (id) =>
  removeFromGrid(id, gameState.playerGrid, gameState.playerKeys);

const addItemToGrid = (itemId, x, y) => {
  updateGrid(itemId, x, y, gameState.itemGrid, gameState.itemKeys);
  if (gameState.pickables[itemId])
    gameState.pickables[itemId].cell = gameState.itemKeys[itemId];
};

const removeItemFromGrid = (itemId) => {
  const cell = gameState.pickables[itemId]?.cell;
  if (cell && gameState.itemGrid[cell]) {
    gameState.itemGrid[cell].delete(itemId);
    if (gameState.itemGrid[cell].size === 0) delete gameState.itemGrid[cell];
  }
  if (gameState.pickables[itemId]) delete gameState.pickables[itemId].cell;
  delete gameState.itemKeys[itemId];
};

// --- Proximity ---
const getNearbyEntities = (id, grid, entityMap, radius = 2000) => {
  const centerEntity = gameState.players[id];
  if (!centerEntity) return {};
  const { cx, cy } = getCellCoords(centerEntity.x, centerEntity.y);
  const nearby = {};
  const cellRadius = Math.ceil(radius / CONFIG.CELL_SIZE);
  for (let dx = -cellRadius; dx <= cellRadius; dx++) {
    for (let dy = -cellRadius; dy <= cellRadius; dy++) {
      const key = `${cx + dx},${cy + dy}`;
      const set = grid[key];
      if (!set) continue;
      for (const eid of set) {
        if (eid === id || nearby[eid]) continue;
        const other = entityMap[eid];
        if (!other) continue;
        if (other.map && centerEntity.map && other.map !== centerEntity.map)
          continue;
        if (
          distance(centerEntity.x, centerEntity.y, other.x, other.y) <= radius
        )
          nearby[eid] = other;
      }
    }
  }
  return nearby;
};

const getNearbyPlayers = (id, filter = gameState.players, radius = 2000) =>
  getNearbyEntities(id, gameState.playerGrid, filter, radius);

const getNearbyPickables = (id, radius = 2000) =>
  getNearbyEntities(id, gameState.itemGrid, gameState.pickables, radius);

// --- Teleportation ---
const getSafeSpawn = (mapName) => {
  const map = MAPS[mapName] || MAPS.grass;
  for (let i = 0; i < CONFIG.SAFE_SPAWN_ATTEMPTS; i++) {
    const x = Math.random() * (map.end.x - map.start.x) + map.start.x;
    const y = Math.random() * (map.end.y - map.start.y) + map.start.y;
    const ok = !Object.values(gameState.players).some(
      (p) => !p.dead && distance(p.x, p.y, x, y) < CONFIG.SAFE_SPAWN_RADIUS
    );
    if (ok) return { x, y };
  }
  return { x: (map.start.x + map.end.x) / 2, y: (map.start.y + map.end.y) / 2 };
};

const isInTeleporter = (x, y, t) =>
  x >= t.start.x && x <= t.end.x && y >= t.start.y && y <= t.end.y;

const handleTeleportRequest = (playerId, data) => {
  const player = gameState.players[playerId];
  if (!player || player.dead) return;
  gameState.playerTeleCooldowns[playerId] =
    gameState.playerTeleCooldowns[playerId] || {};
  const now = Date.now();
  const tIndex = Number(data.tIndex) || 0;
  const tele = TELEPORTERS[tIndex];
  if (!tele || player.map !== tele.map) {
    send(gameState.clients[playerId], {
      type: "teleportRequest",
      success: false,
      remaining: 0,
    });
    return;
  }
  const last = gameState.playerTeleCooldowns[playerId][tIndex] || 0;
  const remaining = Math.max(0, CONFIG.TELEPORT_COOLDOWN - (now - last));
  if (remaining > 0) {
    send(gameState.clients[playerId], {
      type: "teleportRequest",
      success: false,
      remaining,
    });
    return;
  }
  if (!isInTeleporter(player.x, player.y, tele)) {
    send(gameState.clients[playerId], {
      type: "teleportRequest",
      success: false,
      remaining: 0,
    });
    return;
  }
  gameState.playerTeleCooldowns[playerId][tIndex] = now;
  const targetMap = tele.targetMap;
  const targetSpawn = getSafeSpawn(targetMap);
  player.x = targetSpawn.x;
  player.y = targetSpawn.y;
  player.map = targetMap;
  player.invulnTime = now + CONFIG.INVULN_AFTER_TELEPORT;
  moveInPlayerGrid(playerId, player.x, player.y);
  sendToAll({
    type: "teleportOther",
    id: playerId,
    x: player.x,
    y: player.y,
    map: targetMap,
  });
  send(gameState.clients[playerId], {
    type: "teleport",
    x: player.x,
    y: player.y,
    map: targetMap,
    invuln: CONFIG.INVULN_AFTER_TELEPORT,
  });
  send(gameState.clients[playerId], {
    type: "teleportRequest",
    success: true,
    remaining: CONFIG.TELEPORT_COOLDOWN,
  });
};

// --- Player management ---
const createPlayerData = (spawn, name, mapName, colors, isBot = false) => ({
  x: spawn.x,
  y: spawn.y,
  a: 0,
  fX: false,
  anim: 0,
  map: mapName,
  name: name || "Guest",
  colors: colors || [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  dead: false,
  isBot,
  startTime: Date.now(),
});

const addNewPlayer = (
  playerId,
  ws,
  name,
  mapName = "grass",
  colors = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
) => {
  if (Object.keys(gameState.players).length >= CONFIG.MAX_PLAYERS) return null;
  if (gameState.players[playerId]) return null;
  // Validate colors as an array of numbers
  const validColors =
    Array.isArray(colors) &&
    colors.every((num) => typeof num === "number" && !isNaN(num))
      ? colors
      : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const spawn = getSafeSpawn(mapName);
  gameState.clients[playerId] = ws;
  gameState.players[playerId] = createPlayerData(
    spawn,
    name,
    mapName,
    validColors
  );
  gameState.playersHealth[playerId] = CONFIG.START_HEALTH;
  gameState.playersSwords[playerId] = [];
  gameState.stats[playerId] = { Kills: 0, MAX_Kills: 0 };
  addToPlayerGrid(playerId, spawn.x, spawn.y);
  return spawn;
};

const spawnBot = (mapName) => {
  const botId = `bot_${generateId()}`;
  const spawn = getSafeSpawn(mapName);
  gameState.players[botId] = createPlayerData(
    spawn,
    `Bot ${++gameState.botCount}`,
    mapName,
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    true
  );
  gameState.playersHealth[botId] = CONFIG.START_HEALTH;
  gameState.playersSwords[botId] = [];
  gameState.stats[botId] = { Kills: 0, MAX_Kills: 0 };
  addToPlayerGrid(botId, spawn.x, spawn.y);
  sendToMap(mapName, {
    type: "join",
    id: botId,
    player: gameState.players[botId],
    health: gameState.playersHealth[botId],
  });
  return botId;
};

const removePlayer = (playerId) => {
  sendToAll({ type: "leave", id: playerId });
  removeFromPlayerGrid(playerId);
  delete gameState.clients[playerId];
  delete gameState.players[playerId];
  delete gameState.playersHealth[playerId];
  delete gameState.playersSwords[playerId];
  delete gameState.stats[playerId];
  delete gameState.dirtyPlayers[playerId];
  delete gameState.playerTeleCooldowns[playerId];
  if (gameState.players[playerId]?.isBot) {
    BotAI.cleanup(playerId);
  }
};

// --- Damage and Death ---
const applyDamage = (attackerId, targetId, damage, angle) => {
  const targetHealth = gameState.playersHealth[targetId];
  if (targetHealth <= 0) return;
  gameState.playersHealth[targetId] -= damage;
  sendToMap(gameState.players[targetId].map, {
    type: "damage",
    id: targetId,
    damage,
    angle,
    health: gameState.playersHealth[targetId],
  });
  if (gameState.playersHealth[targetId] <= 0) {
    handleDeath(targetId, attackerId);
  }
};

const handleDeath = (playerId, killerId = null) => {
  const player = gameState.players[playerId];
  if (!player) return;
  player.dead = true;
  player.deathTime = Date.now();
  sendToMap(player.map, { type: "death", id: playerId, killerId });
  if (!player.isBot) {
    const survived = Math.floor((Date.now() - player.startTime) / 1000);
    send(gameState.clients[playerId], {
      type: "deathStats",
      maxKills: gameState.stats[playerId].MAX_Kills,
      survivedTime: survived,
    });
  }
  if (killerId) {
    const killerStats = gameState.stats[killerId];
    if (killerStats) {
      killerStats.Kills++;
      if (killerStats.Kills > killerStats.MAX_Kills)
        killerStats.MAX_Kills = killerStats.Kills;
    }
  }
  setTimeout(() => {
    if (gameState.players[playerId]?.dead) removePlayer(playerId);
  }, CONFIG.DEATH_DISCONNECT_DELAY);
};

const respawnPlayer = (playerId) => {
  const player = gameState.players[playerId];
  if (!player?.dead || !player.respawnRequested) return;
  const mapName = player.map || "grass"; // Respawn on same map
  const spawn = getSafeSpawn(mapName);
  player.x = spawn.x;
  player.y = spawn.y;
  player.dead = false;
  player.respawnRequested = false;
  player.startTime = Date.now();
  gameState.playersHealth[playerId] = CONFIG.START_HEALTH;
  gameState.playersSwords[playerId] = [];
  moveInPlayerGrid(playerId, spawn.x, spawn.y);
  sendToMap(mapName, {
    type: "join",
    id: playerId,
    player,
    health: gameState.playersHealth[playerId],
  });
  send(gameState.clients[playerId], {
    type: "respawn",
    x: spawn.x,
    y: spawn.y,
    map: mapName,
  });
};

// --- Pick handling ---
const handlePick = (playerId, data) => {
  const { itemId, itemName } = data;
  const player = gameState.players[playerId];
  const item = gameState.pickables[itemId];
  if (!player || !item || player.dead || item.map !== player.map) return;
  if (distance(player.x, player.y, item.x, item.y) > CONFIG.PICK_RANGE) return;
  removeItemFromGrid(itemId);
  delete gameState.pickables[itemId];
  const stats = gameState.stats[playerId];
  let healthChanged = false;
  if (itemName === "sword") {
    const swords = gameState.playersSwords[playerId];
    if (swords.length >= CONFIG.MAX_PICKABLE_SWORDS) return;
    const level =
      1 + Math.floor(swords.length / CONFIG.SWORD_UPGRADE_THRESHOLD);
    const color = Math.floor(Math.random() * 5) + 1;
    swords.push({
      swordId: itemId,
      angle: 0,
      health: 100,
      level: Math.min(level, CONFIG.MAX_SWORD_LEVEL),
      color,
      lastAttack: 0,
    });
    resetSwords(swords);
  } else if (itemName === "healthPotion") {
    gameState.playersHealth[playerId] = Math.min(
      gameState.playersHealth[playerId] + 300,
      CONFIG.START_HEALTH
    );
    healthChanged = true;
  } else if (itemName === "shield") {
    // Implement shield logic if needed
  }
  sendToMap(player.map, {
    type: "picked",
    pickerId: playerId,
    itemId,
    itemName,
  });
  if (gameState.clients[playerId]) {
    send(gameState.clients[playerId], {
      type: "stats",
      stats: { [playerId]: stats },
    });
  }
  if (healthChanged)
    sendToMap(player.map, {
      type: "healthUpdate",
      healths: { [playerId]: gameState.playersHealth[playerId] },
    });
  broadcastLeaderboard();
};

const handleSwordAttack = (playerId, data) => {
  const { targetId, swordId } = data;
  const attacker = gameState.players[playerId];
  const target = gameState.players[targetId];
  const swords = gameState.playersSwords[playerId];
  if (!attacker || !target || !swords) return;
  const swordIndex = swords.findIndex((s) => s.swordId === swordId);
  if (swordIndex === -1) return;
  const sword = swords[swordIndex];
  const now = Date.now();
  const cooldown = attacker.isBot
    ? CONFIG.BOT_ATTACK_COOLDOWN
    : CONFIG.ATTACK_COOLDOWN;
  if (now - (sword.lastAttack || 0) < cooldown) return;

  const dist = distance(attacker.x, attacker.y, target.x, target.y);
  const canHit =
    dist <= CONFIG.MAX_ATTACK_RANGE &&
    !target.dead &&
    attacker.map === target.map;

  if (canHit) {
    sword.lastAttack = now;
    applyDamage(
      playerId,
      targetId,
      CONFIG.SWORD_DAMAGE * sword.level,
      sword.angle
    );
    sword.health -= attacker.isBot ? 8 : 10;
    if (sword.health <= 0) {
      swords.splice(swordIndex, 1);
      sendToMap(attacker.map, {
        type: "swordDestroyed",
        pId: playerId,
        sId: swordId,
        a: sword.angle,
      });
      resetSwords(swords);
    }
  }
};

const handleBasicUpdate = (playerId, data) => {
  const { x, y, fX, a, anim } = data;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof a !== "number" ||
    typeof fX !== "boolean"
  )
    return;
  const player = gameState.players[playerId];
  if (!player) return;
  const map = MAPS[player.map];
  if (!map) return;
  player.x = Math.max(map.start.x, Math.min(x, map.end.x));
  player.y = Math.max(map.start.y, Math.min(y, map.end.y));
  player.fX = fX;
  player.a = normalizeAngle(a);
  if (anim === 0 || anim === 1) player.anim = anim;
  moveInPlayerGrid(playerId, player.x, player.y);
  gameState.dirtyPlayers[playerId] = player;
};

// --- Sword Management ---
const resetSwords = (swords) => {
  if (swords.length === 0) return;
  const step = 360 / swords.length;
  swords.forEach((sword, index) => {
    sword.angle = index * step;
  });
};

const updateSwords = (allPlayersSwords) => {
  const now = Date.now();
  for (const playerId in allPlayersSwords) {
    const swords = allPlayersSwords[playerId];
    if (!swords || swords.length === 0) continue;
    swords.forEach((sword) => {
      if (now - (sword.lastAttack || 0) > CONFIG.ROTATION_SPEED) {
        sword.angle = normalizeAngle(sword.angle + 5); // Rotate swords
      }
    });
  }
  gameState.lastSwordUpdate = now;
};

// --- Leaderboard ---
const getLeaderboard = () => {
  return Object.entries(gameState.stats)
    .filter(([id]) => !gameState.players[id]?.dead)
    .sort(([, a], [, b]) => b.Kills - a.Kills)
    .slice(0, CONFIG.LEADERBOARD_SIZE)
    .map(([id, stats]) => ({
      id,
      name: gameState.players[id]?.name || "Unknown",
      Kills: stats.Kills,
    }));
};

const broadcastLeaderboard = () => {
  const now = Date.now();
  if (
    now - gameState.lastLeaderboardBroadcast <
    CONFIG.LEADERBOARD_UPDATE_INTERVAL
  )
    return;
  const leaderboard = getLeaderboard();
  sendToAll({ type: "leaderboard", leaderboard });
  gameState.lastLeaderboardBroadcast = now;
};

// --- Item Spawning ---
const spawnPickable = (type) => {
  const mapNames = Object.keys(MAPS);
  const mapName = mapNames[Math.floor(Math.random() * mapNames.length)];
  const map = MAPS[mapName];
  const x = Math.random() * (map.end.x - map.start.x) + map.start.x;
  const y = Math.random() * (map.end.y - map.start.y) + map.start.y;
  const itemId = generateId();
  gameState.pickables[itemId] = { x, y, type, map: mapName };
  addItemToGrid(itemId, x, y);
  sendToMap(mapName, {
    type: "pickables",
    pickables: { [itemId]: gameState.pickables[itemId] },
  });
};

// --- WebSocket handling ---
wss.on("connection", (ws) => {
  let playerId = null;
  ws.on("message", (message) => {
    let data;
    try {
      data = JSON.parse(message);
    } catch (err) {
      console.warn("Failed to parse message:", err.message);
      return;
    }
    if (!playerId && data.type === "join" && typeof data.id === "string") {
      playerId = data.id;
      // Validate colors as an array of numbers
      const colors =
        Array.isArray(data.colors) &&
        data.colors.every((num) => typeof num === "number" && !isNaN(num))
          ? data.colors
          : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      const spawn = addNewPlayer(
        playerId,
        ws,
        data.name,
        data.mapName || "grass",
        colors
      );
      if (!spawn) {
        send(ws, {
          type: "error",
          message: "Failed to join: Server full or ID taken",
        });
        ws.close();
        return;
      }
      sendToMap(
        gameState.players[playerId].map,
        {
          type: "join",
          id: playerId,
          player: gameState.players[playerId],
          health: gameState.playersHealth[playerId],
        },
        playerId
      );
      send(ws, {
        type: "welcome",
        id: playerId,
        players: gameState.players,
        healths: gameState.playersHealth,
        playersSwords: gameState.playersSwords,
        pickables: gameState.pickables,
        stats: gameState.stats,
      });
      broadcastLeaderboard();
      console.log(`🆕 Player connected: ${playerId}`);
      return;
    }
    if (!playerId) return;

    switch (data.type) {
      case "basic":
        handleBasicUpdate(playerId, data);
        break;
      case "pick":
        handlePick(playerId, data);
        break;
      case "sag":
        handleSwordAttack(playerId, data);
        break;
      case "teleportRequest":
        handleTeleportRequest(playerId, data);
        break;
      case "respawnRequest":
        if (gameState.players[playerId] && gameState.players[playerId].dead) {
          const now = Date.now();
          if (
            now - gameState.players[playerId].deathTime <
            CONFIG.RESPAWN_REQUEST_TIMEOUT
          ) {
            gameState.players[playerId].respawnRequested = true;
            send(ws, { type: "respawnRequestAck", success: true });
          } else {
            send(ws, {
              type: "respawnRequestAck",
              success: false,
              reason: "timeout",
            });
          }
        }
        break;
      case "respawnNow":
        respawnPlayer(playerId);
        break;
    }
  });

  ws.on("close", () => {
    if (playerId) {
      console.log("🔌 Player disconnected:", playerId);
      if (gameState.players[playerId] && !gameState.players[playerId].dead)
        handleDeath(playerId);
      else removePlayer(playerId);
    }
  });

  ws.on("error", (err) =>
    console.warn(`WebSocket error for ${playerId}:`, err.message)
  );
});

// --- Main game loop ---
setInterval(() => {
  updateSwords(gameState.playersSwords);

  for (const pid in gameState.clients) {
    const ws = gameState.clients[pid];
    if (!ws) continue;
    const nearbyDirtyPlayers = getNearbyPlayers(
      pid,
      gameState.dirtyPlayers,
      2000
    );
    const nearbyPlayers = getNearbyPlayers(pid, gameState.players, 2000);
    const nearbySwords = {};

    if (gameState.playersSwords[pid])
      nearbySwords[pid] = gameState.playersSwords[pid].map((s) => ({
        swordId: s.swordId,
        angle: s.angle,
        health: s.health,
        level: s.level,
        color: s.color,
      }));

    for (const npid in nearbyPlayers) {
      if (gameState.playersSwords[npid])
        nearbySwords[npid] = gameState.playersSwords[npid].map((s) => ({
          swordId: s.swordId,
          angle: s.angle,
          health: s.health,
          level: s.level,
          color: s.color,
        }));
    }

    if (Object.keys(nearbyDirtyPlayers).length > 0)
      send(ws, { type: "basicUpdate", players: nearbyDirtyPlayers });
    if (Object.values(nearbySwords).some((arr) => arr.length > 0)) {
      const now = Date.now();
      gameState.lastSwordBroadcast[pid] =
        gameState.lastSwordBroadcast[pid] || 0;
      if (now - gameState.lastSwordBroadcast[pid] >= 300) {
        send(ws, { type: "swordUpdate", playersSwords: nearbySwords });
        gameState.lastSwordBroadcast[pid] = now;
      }
    }
  }
  gameState.dirtyPlayers = {};
}, CONFIG.UPDATE_RATE);

// --- Bot update loop ---
setInterval(() => {
  const bots = Object.keys(gameState.players).filter(
    (id) => gameState.players[id]?.isBot && !gameState.players[id]?.dead
  );
  for (const id of bots) {
    BotAI.update(
      id,
      gameState,
      getNearbyPlayers,
      getNearbyPickables,
      moveInPlayerGrid,
      handlePick,
      applyDamage,
      sendToMap,
      resetSwords
    );
  }
}, CONFIG.BOT_UPDATE_INTERVAL);

// --- Periodic tasks ---
setInterval(() => {
  sendToAll({ type: "healthUpdate", healths: gameState.playersHealth });
}, CONFIG.HEALTH_UPDATE_INTERVAL);

setInterval(() => spawnPickable("sword"), CONFIG.ITEM_RESPAWN_INTERVAL);
setInterval(() => spawnPickable("shield"), CONFIG.SHIELD_SPAWN_INTERVAL);
setInterval(() => spawnPickable("healthPotion"), CONFIG.POTION_SPAWN_INTERVAL);
setInterval(broadcastLeaderboard, CONFIG.LEADERBOARD_UPDATE_INTERVAL);

// --- Startup bots ---
const totalBots = 40;
const spawnInterval = 100;
let spawnedBots = 0;
const spawnBotInterval = setInterval(() => {
  const mapName = Math.random() > 0.5 ? "grass" : "desert";
  spawnBot(mapName);
  spawnedBots++;
  if (spawnedBots >= totalBots) {
    clearInterval(spawnBotInterval);
  }
}, spawnInterval);

// --- Graceful shutdown ---
const shutdown = () => {
  console.log("🛑 Shutting down game server...");
  sendToAll({
    type: "serverShutdown",
    message: "Server shutting down in 1 second",
  });
  setTimeout(() => {
    for (const id in gameState.clients) {
      try {
        gameState.clients[id].close();
      } catch (e) {}
    }
    wss.close(() => {
      console.log("✅ Server shutdown complete");
      process.exit(0);
    });
  }, 1000);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

console.log(`🎮 Game server ready - Max players: ${CONFIG.MAX_PLAYERS}`);
