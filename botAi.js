"use strict";

// botAI.js - Modular bot AI system

class BotAI {
  constructor(config, maps) {
    this.config = config;
    this.maps = maps;
    this.state = {
      wanderTargets: {},
      lastDamageTime: {},
    };
  }

  findNearest(x, y, entities, filter = () => true) {
    let nearest = null;
    let minDist = Infinity;
    for (const eid in entities) {
      const ent = entities[eid];
      if (!filter(ent)) continue;
      const d = this.distance(x, y, ent.x, ent.y);
      if (d < minDist) {
        minDist = d;
        nearest = { ...ent, id: eid, dist: d };
      }
    }
    return nearest;
  }

  distance(x1, y1, x2, y2) {
    return Math.hypot(x2 - x1, y2 - y1);
  }

  normalizeAngle(angle) {
    return typeof angle === "number" && !isNaN(angle) ? (angle + 360) % 360 : 0;
  }

  clampToMap(entity) {
    const map = this.maps[entity.map] || this.maps.grass;
    entity.x = Math.max(map.start.x, Math.min(entity.x, map.end.x));
    entity.y = Math.max(map.start.y, Math.min(entity.y, map.end.y));
  }

  getWanderTarget(id, bot) {
    const now = Date.now();
    let wander = this.state.wanderTargets[id];
    const reached =
      wander && this.distance(bot.x, bot.y, wander.x, wander.y) < 20;
    const expired =
      wander && now - wander.timestamp > this.config.BOT_WANDER_DURATION;

    if (!wander || reached || expired) {
      const map = this.maps[bot.map];
      const angle = Math.random() * Math.PI * 2;
      let wx = bot.x + Math.cos(angle) * this.config.BOT_WANDER_RADIUS;
      let wy = bot.y + Math.sin(angle) * this.config.BOT_WANDER_RADIUS;
      wx = Math.max(map.start.x + 100, Math.min(wx, map.end.x - 100));
      wy = Math.max(map.start.y + 100, Math.min(wy, map.end.y - 100));
      wander = { x: wx, y: wy, timestamp: now };
      this.state.wanderTargets[id] = wander;
    }
    return wander;
  }

  update(
    id,
    gameState,
    getNearbyPlayers,
    getNearbyPickables,
    moveInPlayerGrid,
    handlePick,
    applyDamage,
    sendToMap,
    resetSwords
  ) {
    const bot = gameState.players[id];
    if (!bot || bot.dead) return;

    const now = Date.now();
    const delta = this.config.BOT_UPDATE_INTERVAL / 1000;
    const swords = gameState.playersSwords[id] || [];
    const health = gameState.playersHealth[id] || 0;

    let target = null;
    let speed = this.config.BOT_SPEED;

    // Priority 1: Pick up nearby items
    const nearbyItems = getNearbyPickables(id, this.config.PICK_RANGE);
    for (const itemId in nearbyItems) {
      const item = nearbyItems[itemId];
      if (
        this.distance(bot.x, bot.y, item.x, item.y) <= this.config.PICK_RANGE
      ) {
        handlePick(id, { itemId, itemName: item.type });
      }
    }

    // Priority 2: Retreat if low health or under attack without sword
    const lastDamage = this.state.lastDamageTime[id] || 0;
    const underAttack = now - lastDamage < 2000;
    if (
      health < this.config.LOW_HEALTH_THRESHOLD ||
      (underAttack && swords.length === 0)
    ) {
      const enemies = getNearbyPlayers(id, undefined, 800);
      const nearest = this.findNearest(bot.x, bot.y, enemies);
      if (nearest) {
        speed = this.config.BOT_RETREAT_SPEED;
        const dx = bot.x - nearest.x;
        const dy = bot.y - nearest.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 0) {
          const moveDist = speed * delta;
          bot.x += (dx / dist) * moveDist;
          bot.y += (dy / dist) * moveDist;
          this.clampToMap(bot);
          bot.a = this.normalizeAngle((Math.atan2(dy, dx) * 180) / Math.PI);
          bot.fX = dx < 0;
          bot.anim = 1;
          moveInPlayerGrid(id, bot.x, bot.y);
          gameState.dirtyPlayers[id] = bot;
          return;
        }
      }
    }

    // Priority 3: Attack if has swords
    if (swords.length > 0) {
      const enemies = getNearbyPlayers(
        id,
        undefined,
        this.config.BOT_ATTACK_RADIUS
      );
      const nearestEnemy = this.findNearest(
        bot.x,
        bot.y,
        enemies,
        (e) => !e.dead
      );

      if (nearestEnemy && nearestEnemy.dist <= this.config.MAX_ATTACK_RANGE) {
        target = nearestEnemy;

        // Try to attack with any available sword
        for (const sword of swords) {
          if (
            now - (sword.lastAttack || 0) >=
            this.config.BOT_ATTACK_COOLDOWN
          ) {
            const canHit = nearestEnemy.dist <= this.config.MAX_ATTACK_RANGE;
            if (canHit) {
              sword.lastAttack = now;
              applyDamage(
                id,
                nearestEnemy.id,
                this.config.SWORD_DAMAGE * sword.level,
                sword.angle
              );
              sword.health -= 8;
              if (sword.health <= 0) {
                const idx = swords.indexOf(sword);
                if (idx !== -1) swords.splice(idx, 1);
                sendToMap(bot.map, {
                  type: "swordDestroyed",
                  pId: id,
                  sId: sword.swordId,
                  a: sword.angle,
                });
                resetSwords(swords);
              }
              break;
            }
          }
        }
      } else if (
        nearestEnemy &&
        nearestEnemy.dist > this.config.MAX_ATTACK_RANGE
      ) {
        // Move towards enemy
        target = nearestEnemy;
      }
    }

    // Priority 4: Seek health potion if low health
    if (!target && health < this.config.LOW_HEALTH_THRESHOLD) {
      const items = getNearbyPickables(id, this.config.BOT_POTION_RADIUS);
      const potions = Object.fromEntries(
        Object.entries(items).filter(([_, it]) => it.type === "healthPotion")
      );
      if (Object.keys(potions).length > 0) {
        target = this.findNearest(bot.x, bot.y, potions);
        speed = this.config.BOT_RETREAT_SPEED;
      }
    }

    // Priority 5: Seek sword if has none
    if (!target && swords.length === 0) {
      const items = getNearbyPickables(id, this.config.BOT_SWORD_RADIUS);
      const swordItems = Object.fromEntries(
        Object.entries(items).filter(([_, it]) => it.type === "sword")
      );
      if (Object.keys(swordItems).length > 0) {
        target = this.findNearest(bot.x, bot.y, swordItems);
        speed = this.config.BOT_SPEED * 1.3;
      }
    }

    // Priority 6: Wander
    if (!target) {
      target = this.getWanderTarget(id, bot);
      speed = this.config.BOT_WANDER_SPEED;
    }

    // Execute movement
    if (target) {
      const dx = target.x - bot.x;
      const dy = target.y - bot.y;
      const dist = Math.hypot(dx, dy);

      if (dist > 5) {
        const moveDist = speed * delta;
        const ratio = Math.min(moveDist / dist, 1);
        bot.x += dx * ratio;
        bot.y += dy * ratio;
        this.clampToMap(bot);
        bot.a = this.normalizeAngle((Math.atan2(dy, dx) * 180) / Math.PI);
        bot.fX = dx < 0;
        bot.anim = 1;
        moveInPlayerGrid(id, bot.x, bot.y);
        gameState.dirtyPlayers[id] = bot;
      } else {
        bot.anim = 0;
      }
    }
  }

  recordDamage(botId) {
    this.state.lastDamageTime[botId] = Date.now();
  }

  cleanup(botId) {
    delete this.state.wanderTargets[botId];
    delete this.state.lastDamageTime[botId];
  }
}

module.exports = BotAI;