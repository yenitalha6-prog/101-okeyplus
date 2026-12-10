const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true } });

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();
const COLORS = ['red', 'blue', 'black', 'yellow'];
const BOT_NAMES = ['Bot Ahmet', 'Bot Zeynep', 'Bot Mehmet', 'Bot Elif'];
const uid = () => crypto.randomBytes(8).toString('hex');

function createDeck() {
  const deck = [];
  let id = 1;
  for (let copy = 0; copy < 2; copy++) {
    for (const s of COLORS) {
      for (let n = 1; n <= 13; n++) {
        deck.push({ id: id++, s, n });
      }
    }
  }
  deck.push({ id: id++, s: 'fake', n: 0 });
  deck.push({ id: id++, s: 'fake', n: 0 });

  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function isOkey(tile, game) {
  return tile.s === game.okey.s && tile.n === game.okey.n;
}

function getEffectiveTile(tile, game) {
  if (tile.s === 'fake') return { s: game.okey.s, n: game.okey.n };
  return { s: tile.s, n: tile.n };
}

function sortHand(hand) {
  return hand.sort((a, b) => COLORS.indexOf(a.s) - COLORS.indexOf(b.s) || a.n - b.n || a.id - b.id);
}

function evaluateMeld(tiles, game) {
  if (!Array.isArray(tiles) || tiles.length < 3) return null;

  const mapped = tiles.map(t => {
    if (isOkey(t, game)) return { wild: true, raw: t };
    const eff = getEffectiveTile(t, game);
    return { wild: false, s: eff.s, n: eff.n, raw: t };
  });

  const fixed = mapped.filter(m => !m.wild);
  if (fixed.length === 0) return null;

  const targetNum = fixed[0].n;
  if (fixed.every(m => m.n === targetNum) && tiles.length <= 4) {
    const usedColors = new Set(fixed.map(m => m.s));
    if (usedColors.size === fixed.length) {
      return { valid: true, type: 'set', points: targetNum * tiles.length };
    }
  }

  const targetSuit = fixed[0].s;
  if (fixed.every(m => m.s === targetSuit) && tiles.length <= 13) {
    const fixedNums = fixed.map(m => m.n).sort((a, b) => a - b);
    if (new Set(fixedNums).size === fixedNums.length) {
      const minVal = fixedNums[0];
      const maxVal = fixedNums[fixedNums.length - 1];
      const span = maxVal - minVal + 1;

      if (span <= tiles.length) {
        let bestStart = null;
        for (let start = 1; start <= 13 - tiles.length + 1; start++) {
          const end = start + tiles.length - 1;
          if (minVal >= start && maxVal <= end) {
            bestStart = start;
          }
        }
        if (bestStart !== null) {
          let sum = 0;
          for (let i = 0; i < tiles.length; i++) sum += bestStart + i;
          return { valid: true, type: 'run', points: sum };
        }
      }
    }
  }

  return null;
}

function isValidPair(tiles, game) {
  if (!Array.isArray(tiles) || tiles.length !== 2) return false;
  const [a, b] = tiles;
  if (isOkey(a, game) || isOkey(b, game)) return true;
  const ea = getEffectiveTile(a, game);
  const eb = getEffectiveTile(b, game);
  return ea.s === eb.s && ea.n === eb.n;
}

function makeGame(room) {
  let deck = createDeck();
  let indicator = deck.pop();
  while (indicator.s === 'fake') {
    deck.unshift(indicator);
    indicator = deck.pop();
  }
  const okey = { s: indicator.s, n: indicator.n === 13 ? 1 : indicator.n + 1 };

  const players = room.players.map(p => ({
    ...p,
    hand: [],
    opened: false,
    openType: null,
    score: p.score || 0
  }));

  players.forEach((p, idx) => {
    const count = idx === 0 ? 22 : 21;
    for (let k = 0; k < count; k++) p.hand.push(deck.pop());
    sortHand(p.hand);
  });

  return {
    players,
    deck,
    discardsBySeat: [[], [], [], []], // Her koltuğun kendi attığı taş yığını
    lastDiscardSeat: null,
    indicator,
    okey,
    turn: 0,
    phase: 'play',
    tookDiscardTile: null,
    tookFromSeat: null,
    table: [],
    finished: false,
    winner: null,
    history: ['Yeni el başladı! Gösterge: ' + indicator.n]
  };
}

function getRoomState(room) {
  const g = room.game;
  return {
    code: room.code,
    host: room.host,
    players: room.players.map((p, i) => ({
      id: p.id,
      name: p.name,
      isBot: !!p.isBot,
      connected: p.connected,
      seat: i,
      score: g ? g.players[i].score : (p.score || 0)
    })),
    started: !!g,
    game: g ? {
      turn: g.turn,
      phase: g.phase,
      deckCount: g.deck.length,
      seatDiscards: g.discardsBySeat.map(arr => arr.slice(-1)[0] || null),
      lastDiscardSeat: g.lastDiscardSeat,
      tookDiscardTile: g.tookDiscardTile,
      indicator: g.indicator,
      okey: g.okey,
      handsCount: g.players.map(p => p.hand.length),
      opened: g.players.map(p => p.opened),
      openType: g.players.map(p => p.openType),
      table: g.table,
      finished: g.finished,
      winner: g.winner,
      history: g.history.slice(-10)
    } : null
  };
}

function broadcast(room) {
  io.to(room.code).emit('state', getRoomState(room));
}

function sendHands(room) {
  if (!room.game) return;
  room.players.forEach(p => {
    if (!p.isBot && p.socket) {
      const gp = room.game.players.find(x => x.id === p.id);
      if (gp) io.to(p.socket).emit('hand', gp.hand);
    }
  });
}

function finishRound(room, winner, endedByOkeyDiscard = false, deckEmpty = false) {
  const g = room.game;
  if (g.finished) return;
  g.finished = true;
  g.winner = winner ? winner.name : 'Deste Bitti';

  const multiplier = endedByOkeyDiscard ? 2 : 1;

  for (const p of g.players) {
    if (winner && p.id === winner.id && !deckEmpty) {
      p.score -= 101 * multiplier;
      const rp = room.players.find(x => x.id === p.id);
      if (rp) rp.score = p.score;
      continue;
    }

    let handSum = p.hand.reduce((sum, t) => {
      if (isOkey(t, g)) return sum + 101;
      if (t.s === 'fake') return sum + g.okey.n;
      return sum + t.n;
    }, 0);

    let penalty = 0;
    if (!p.opened) {
      penalty = (202 + handSum) * multiplier;
    } else if (p.openType === 'pairs') {
      penalty = (handSum * 2) * multiplier;
    } else {
      penalty = handSum * multiplier;
    }
    p.score += penalty;

    const rp = room.players.find(x => x.id === p.id);
    if (rp) rp.score = p.score;
  }

  if (deckEmpty) {
    g.history.push('Destede taş kalmadı! El puanları hesaplandı.');
  } else {
    g.history.push(`${winner.name} eli bitirdi! ${endedByOkeyDiscard ? '(Okey atarak bitirdi - 2x Ceza!)' : ''}`);
  }
}

// --- BOT YAPAY ZEKA ---
function findBestMeldsForBot(hand, game) {
  const usedIds = new Set();
  const melds = [];

  for (const color of COLORS) {
    const suited = hand
      .filter(t => !isOkey(t, game) && !usedIds.has(t.id) && getEffectiveTile(t, game).s === color)
      .sort((a, b) => getEffectiveTile(a, game).n - getEffectiveTile(b, game).n);

    const byNum = new Map();
    for (const t of suited) {
      const n = getEffectiveTile(t, game).n;
      if (!byNum.has(n)) byNum.set(n, t);
    }

    let run = [];
    for (let n = 1; n <= 13; n++) {
      if (byNum.has(n)) {
        run.push(byNum.get(n));
      } else {
        if (run.length >= 3) {
          const ev = evaluateMeld(run, game);
          if (ev) {
            melds.push({ tiles: run, points: ev.points });
            run.forEach(t => usedIds.add(t.id));
          }
        }
        run = [];
      }
    }
    if (run.length >= 3) {
      const ev = evaluateMeld(run, game);
      if (ev) {
        melds.push({ tiles: run, points: ev.points });
        run.forEach(t => usedIds.add(t.id));
      }
    }
  }

  for (let n = 1; n <= 13; n++) {
    const sameNum = [];
    const seenColors = new Set();
    for (const t of hand) {
      if (isOkey(t, game) || usedIds.has(t.id)) continue;
      const eff = getEffectiveTile(t, game);
      if (eff.n === n && !seenColors.has(eff.s)) {
        seenColors.add(eff.s);
        sameNum.push(t);
      }
    }
    if (sameNum.length >= 3) {
      const ev = evaluateMeld(sameNum, game);
      if (ev) {
        melds.push({ tiles: sameNum, points: ev.points });
        sameNum.forEach(t => usedIds.add(t.id));
      }
    }
  }

  const okeys = hand.filter(t => isOkey(t, game) && !usedIds.has(t.id));
  for (const ok of okeys) {
    let completed = false;
    for (let n = 13; n >= 1; n--) {
      const pair = [];
      const cols = new Set();
      for (const t of hand) {
        if (isOkey(t, game) || usedIds.has(t.id)) continue;
        const eff = getEffectiveTile(t, game);
        if (eff.n === n && !cols.has(eff.s)) {
          cols.add(eff.s);
          pair.push(t);
        }
      }
      if (pair.length === 2) {
        const group = [...pair, ok];
        const ev = evaluateMeld(group, game);
        if (ev) {
          melds.push({ tiles: group, points: ev.points });
          group.forEach(t => usedIds.add(t.id));
          completed = true;
          break;
        }
      }
    }
    if (completed) continue;

    for (const color of COLORS) {
      const rem = hand
        .filter(t => !isOkey(t, game) && !usedIds.has(t.id) && getEffectiveTile(t, game).s === color)
        .sort((a, b) => getEffectiveTile(b, game).n - getEffectiveTile(a, game).n);
      for (let i = 0; i < rem.length - 1; i++) {
        const n1 = getEffectiveTile(rem[i], game).n;
        const n2 = getEffectiveTile(rem[i + 1], game).n;
        if (n1 - n2 === 1 || n1 - n2 === 2) {
          const group = [rem[i + 1], rem[i], ok];
          const ev = evaluateMeld(group, game);
          if (ev) {
            melds.push({ tiles: group, points: ev.points });
            group.forEach(t => usedIds.add(t.id));
            completed = true;
            break;
          }
        }
      }
      if (completed) break;
    }
  }

  const totalPoints = melds.reduce((s, m) => s + m.points, 0);
  return { melds, totalPoints, usedIds };
}

function chooseBotDiscard(hand, usedIds, game) {
  const candidates = hand.filter(t => !usedIds.has(t.id) && !isOkey(t, game));
  const pool = candidates.length > 0 ? candidates : hand.filter(t => !isOkey(t, game));
  if (pool.length === 0) return hand[0];

  let bestTile = pool[0];
  let lowestScore = 999;

  for (const t of pool) {
    const eff = getEffectiveTile(t, game);
    let synergy = 0;
    for (const other of hand) {
      if (other.id === t.id) continue;
      const oeff = getEffectiveTile(other, game);
      if (oeff.n === eff.n && oeff.s !== eff.s) synergy += 3;
      if (oeff.s === eff.s && Math.abs(oeff.n - eff.n) === 1) synergy += 4;
      if (oeff.s === eff.s && Math.abs(oeff.n - eff.n) === 2) synergy += 2;
    }
    if (synergy < lowestScore) {
      lowestScore = synergy;
      bestTile = t;
    }
  }
  return bestTile;
}

function scheduleBotIfNeeded(room) {
  const g = room.game;
  if (!g || g.finished) return;
  const currentPlayer = g.players[g.turn];
  if (!currentPlayer || !currentPlayer.isBot) return;

  setTimeout(() => {
    if (!room.game || room.game.finished) return;
    const game = room.game;
    const botSeat = game.turn;
    const bot = game.players[botSeat];
    if (!bot || !bot.isBot) return;

    if (game.phase === 'draw') {
      const prevSeat = (botSeat + 3) % 4;
      const prevPile = game.discardsBySeat[prevSeat];
      const topDiscard = prevPile[prevPile.length - 1];
      let tookFromDiscard = false;

      if (!bot.opened && topDiscard) {
        const testHand = [...bot.hand, topDiscard];
        const sim = findBestMeldsForBot(testHand, game);
        if (sim.totalPoints >= 101 && sim.usedIds.has(topDiscard.id)) {
          prevPile.pop();
          bot.hand.push(topDiscard);
          game.tookDiscardTile = topDiscard.id;
          game.tookFromSeat = prevSeat;
          tookFromDiscard = true;
          game.history.push(`${bot.name} yandan taş aldı.`);
        }
      }

      if (!tookFromDiscard) {
        const drawn = game.deck.pop();
        if (!drawn) {
          finishRound(room, null, false, true);
          broadcast(room);
          return;
        }
        bot.hand.push(drawn);
        game.history.push(`${bot.name} ortadan taş çekti.`);
      }
      sortHand(bot.hand);
      game.phase = 'play';
    }

    const analysis = findBestMeldsForBot(bot.hand, game);

    if (!bot.opened && analysis.totalPoints >= 101) {
      bot.opened = true;
      bot.openType = 'normal';
      game.tookDiscardTile = null;
      game.tookFromSeat = null;
      for (const m of analysis.melds) {
        game.table.push({
          owner: bot.name,
          tiles: m.tiles,
          type: evaluateMeld(m.tiles, game)?.type || 'meld'
        });
        const mIds = new Set(m.tiles.map(x => x.id));
        bot.hand = bot.hand.filter(t => !mIds.has(t.id));
      }
      game.history.push(`${bot.name} ${analysis.totalPoints} puanla elini açtı!`);
    } else if (bot.opened) {
      for (const m of analysis.melds) {
        if (bot.hand.length - m.tiles.length >= 1) {
          game.table.push({
            owner: bot.name,
            tiles: m.tiles,
            type: evaluateMeld(m.tiles, game)?.type || 'meld'
          });
          const mIds = new Set(m.tiles.map(x => x.id));
          bot.hand = bot.hand.filter(t => !mIds.has(t.id));
        }
      }
      for (let i = bot.hand.length - 1; i >= 0; i--) {
        if (bot.hand.length <= 1) break;
        const tile = bot.hand[i];
        if (isOkey(tile, game)) continue;
        for (const tableMeld of game.table) {
          if (tableMeld.type === 'pair') continue;
          const combined = [...tableMeld.tiles, tile];
          if (evaluateMeld(combined, game)) {
            tableMeld.tiles.push(tile);
            bot.hand.splice(i, 1);
            game.history.push(`${bot.name} masaya taş işledi.`);
            break;
          }
        }
      }
    }

    if (bot.hand.length === 0) {
      finishRound(room, bot, false, false);
      broadcast(room);
      return;
    }

    const postAnalysis = findBestMeldsForBot(bot.hand, game);
    const discardTile = chooseBotDiscard(bot.hand, postAnalysis.usedIds, game);
    const idx = bot.hand.findIndex(t => t.id === discardTile.id);
    const [thrown] = bot.hand.splice(idx, 1);
    game.discardsBySeat[botSeat].push(thrown);
    game.lastDiscardSeat = botSeat;

    if (bot.hand.length === 0) {
      finishRound(room, bot, isOkey(thrown, game), false);
    } else if (game.deck.length === 0) {
      finishRound(room, null, false, true);
    } else {
      game.turn = (game.turn + 1) % 4;
      game.phase = 'draw';
      game.tookDiscardTile = null;
      game.tookFromSeat = null;
    }

    sortHand(bot.hand);
    sendHands(room);
    broadcast(room);
    scheduleBotIfNeeded(room);
  }, 1100);
}

// --- SOCKET.IO OLAYLARI ---
io.on('connection', socket => {
  socket.on('createRoom', ({ name }) => {
    const code = crypto.randomBytes(3).toString('hex').toUpperCase();
    const token = uid();
    const player = {
      id: token,
      name: String(name || 'Oyuncu').trim().slice(0, 16),
      isBot: false,
      connected: true,
      socket: socket.id,
      score: 0
    };
    const room = {
      code,
      host: token,
      players: [player],
      game: null,
      tokens: new Map([[token, player]])
    };
    rooms.set(code, room);
    socket.join(code);
    socket.data = { room: code, playerId: token };
    socket.emit('joined', { code, token, seat: 0 });
    broadcast(room);
  });

  socket.on('joinRoom', ({ code, name, token }) => {
    const room = rooms.get(String(code || '').trim().toUpperCase());
    if (!room) return socket.emit('errorMsg', 'Oda bulunamadı.');

    const existing = token && room.tokens.get(token);
    if (existing) {
      existing.socket = socket.id;
      existing.connected = true;
      socket.data = { room: room.code, playerId: existing.id };
      socket.join(room.code);
      socket.emit('joined', { code: room.code, token: existing.id, seat: room.players.indexOf(existing) });
      if (room.game) {
        const gp = room.game.players.find(p => p.id === existing.id);
        socket.emit('hand', gp ? gp.hand : []);
      }
      broadcast(room);
      return;
    }

    if (room.game) return socket.emit('errorMsg', 'Oyun devam ediyor, yeni oyuncu katılamaz.');
    if (room.players.length >= 4) return socket.emit('errorMsg', 'Masa dolu (4/4).');

    const id = uid();
    const player = {
      id,
      name: String(name || 'Oyuncu').trim().slice(0, 16),
      isBot: false,
      connected: true,
      socket: socket.id,
      score: 0
    };
    room.players.push(player);
    room.tokens.set(id, player);
    socket.data = { room: room.code, playerId: id };
    socket.join(room.code);
    socket.emit('joined', { code: room.code, token: id, seat: room.players.length - 1 });
    broadcast(room);
  });

  socket.on('addBot', () => {
    const room = rooms.get(socket.data?.room);
    if (!room) return;
    if (socket.data.playerId !== room.host) return socket.emit('errorMsg', 'Sadece oda sahibi bot ekleyebilir.');
    if (room.game) return socket.emit('errorMsg', 'Oyun başladıktan sonra bot eklenemez.');
    if (room.players.length >= 4) return socket.emit('errorMsg', 'Masa zaten dolu.');

    const usedNames = new Set(room.players.map(p => p.name));
    const botName = BOT_NAMES.find(n => !usedNames.has(n)) || `Bot ${room.players.length + 1}`;
    const botId = 'bot_' + uid();
    room.players.push({
      id: botId,
      name: botName,
      isBot: true,
      connected: true,
      socket: null,
      score: 0
    });
    broadcast(room);
  });

  socket.on('removeBot', ({ botId }) => {
    const room = rooms.get(socket.data?.room);
    if (!room || room.game) return;
    if (socket.data.playerId !== room.host) return;
    room.players = room.players.filter(p => !(p.id === botId && p.isBot));
    broadcast(room);
  });

  socket.on('startGame', () => {
    const room = rooms.get(socket.data?.room);
    if (!room) return;
    if (socket.data.playerId !== room.host) return socket.emit('errorMsg', 'Yalnızca oda sahibi oyunu başlatabilir.');
    if (room.players.length !== 4) return socket.emit('errorMsg', 'Başlamak için 4 koltuk dolu olmalı (Eksik varsa Bot Ekle).');

    room.game = makeGame(room);
    sendHands(room);
    broadcast(room);
    scheduleBotIfNeeded(room);
  });

  socket.on('draw', () => {
    const room = rooms.get(socket.data?.room);
    if (!room?.game || room.game.finished) return;
    const g = room.game;
    const p = g.players[g.turn];
    if (p.id !== socket.data.playerId) return socket.emit('errorMsg', 'Sıra sende değil.');
    if (g.phase !== 'draw') return socket.emit('errorMsg', 'Zaten taş çektin, şimdi taş atmalısın.');

    const tile = g.deck.pop();
    if (!tile) {
      finishRound(room, null, false, true);
      broadcast(room);
      return;
    }
    p.hand.push(tile);
    sortHand(p.hand);
    g.phase = 'play';
    sendHands(room);
    broadcast(room);
  });

  socket.on('takeDiscard', () => {
    const room = rooms.get(socket.data?.room);
    if (!room?.game || room.game.finished) return;
    const g = room.game;
    const mySeat = g.turn;
    const p = g.players[mySeat];
    if (p.id !== socket.data.playerId) return socket.emit('errorMsg', 'Sıra sende değil.');
    if (g.phase !== 'draw') return socket.emit('errorMsg', 'Zaten taş çektin.');

    const prevSeat = (mySeat + 3) % 4;
    const prevPile = g.discardsBySeat[prevSeat];
    if (!prevPile || prevPile.length === 0) return socket.emit('errorMsg', 'Solundaki oyuncunun attığı taş yok.');

    const tile = prevPile.pop();
    p.hand.push(tile);
    sortHand(p.hand);
    g.phase = 'play';
    g.tookDiscardTile = p.opened ? null : tile.id;
    g.tookFromSeat = p.opened ? null : prevSeat;
    g.history.push(`${p.name} yandan taş aldı.`);
    sendHands(room);
    broadcast(room);
  });

  socket.on('returnDiscard', () => {
    const room = rooms.get(socket.data?.room);
    if (!room?.game || room.game.finished) return;
    const g = room.game;
    const p = g.players[g.turn];
    if (p.id !== socket.data.playerId || !g.tookDiscardTile) return;

    const idx = p.hand.findIndex(t => t.id === g.tookDiscardTile);
    if (idx !== -1) {
      const [returned] = p.hand.splice(idx, 1);
      const targetSeat = g.tookFromSeat !== null ? g.tookFromSeat : (g.turn + 3) % 4;
      g.discardsBySeat[targetSeat].push(returned);
      g.tookDiscardTile = null;
      g.tookFromSeat = null;
      g.phase = 'draw';
      p.score += 101;
      const rp = room.players.find(x => x.id === p.id);
      if (rp) rp.score = p.score;
      g.history.push(`${p.name} yandan aldığı taşı açamadı (+101 ceza) ve geri koydu.`);
      sortHand(p.hand);
      sendHands(room);
      broadcast(room);
    }
  });

  socket.on('openMelds', ({ melds, mode }) => {
    const room = rooms.get(socket.data?.room);
    if (!room?.game || room.game.finished) return;
    const g = room.game;
    const p = g.players[g.turn];
    if (p.id !== socket.data.playerId) return socket.emit('errorMsg', 'Sıra sende değil.');
    if (g.phase !== 'play') return socket.emit('errorMsg', 'Önce taş çekmelisin.');
    if (p.opened) return socket.emit('errorMsg', 'Elini zaten açtın.');
    if (!Array.isArray(melds) || melds.length === 0) return socket.emit('errorMsg', 'Açmak için perleri seç.');

    const allIds = melds.flat();
    if (new Set(allIds).size !== allIds.length) return socket.emit('errorMsg', 'Aynı taşı iki perde kullanamazsın.');
    if (g.tookDiscardTile && !allIds.includes(g.tookDiscardTile)) {
      return socket.emit('errorMsg', 'Yandan aldığın taşı açtığın perlerde kullanmak zorundasın!');
    }

    const groups = melds.map(ids => ids.map(id => p.hand.find(t => t.id === id)));
    if (groups.some(gr => gr.some(t => !t))) return socket.emit('errorMsg', 'Seçilen taşlar elinde bulunamadı.');

    if (mode === 'pairs') {
      if (groups.length < 5 || groups.some(gr => !isValidPair(gr, g))) {
        return socket.emit('errorMsg', 'Çift açmak için en az 5 geçerli çift seçmelisin.');
      }
      p.openType = 'pairs';
      groups.forEach(gr => g.table.push({ owner: p.name, tiles: gr, type: 'pair' }));
      g.history.push(`${p.name} ${groups.length} çift ile elini açtı!`);
    } else {
      let totalPoints = 0;
      const evaluated = [];
      for (const gr of groups) {
        const ev = evaluateMeld(gr, g);
        if (!ev) return socket.emit('errorMsg', 'Seçilen gruplardan biri geçerli bir per değil!');
        totalPoints += ev.points;
        evaluated.push({ tiles: gr, type: ev.type });
      }
      if (totalPoints < 101) {
        return socket.emit('errorMsg', `Toplam puan ${totalPoints}. El açmak için en az 101 puan gerekli!`);
      }
      p.openType = 'normal';
      evaluated.forEach(ev => g.table.push({ owner: p.name, tiles: ev.tiles, type: ev.type }));
      g.history.push(`${p.name} ${totalPoints} puanla elini açtı!`);
    }

    p.opened = true;
    g.tookDiscardTile = null;
    g.tookFromSeat = null;
    const idSet = new Set(allIds);
    p.hand = p.hand.filter(t => !idSet.has(t.id));
    sortHand(p.hand);

    if (p.hand.length === 0) finishRound(room, p, false, false);
    sendHands(room);
    broadcast(room);
  });

  socket.on('layMeld', ({ ids }) => {
    const room = rooms.get(socket.data?.room);
    if (!room?.game || room.game.finished) return;
    const g = room.game;
    const p = g.players[g.turn];
    if (p.id !== socket.data.playerId) return socket.emit('errorMsg', 'Sıra sende değil.');
    if (g.phase !== 'play' || !p.opened) return socket.emit('errorMsg', 'Taş işlemek için önce elini açmış olmalısın.');
    if (!Array.isArray(ids) || ids.length === 0) return socket.emit('errorMsg', 'İşlenecek taşları seç.');

    const tiles = ids.map(id => p.hand.find(t => t.id === id));
    if (tiles.some(t => !t)) return socket.emit('errorMsg', 'Taş elinde bulunamadı.');

    if (ids.length === 1) {
      const tile = tiles[0];
      let placed = false;

      if (p.openType === 'pairs') {
        for (const m of g.table) {
          if (m.type === 'pair' && m.tiles.length < 4 && isValidPair([m.tiles[0], tile], g)) {
            m.tiles.push(tile);
            placed = true;
            break;
          }
        }
      } else {
        for (const m of g.table) {
          if (m.type === 'pair') continue;
          if (evaluateMeld([...m.tiles, tile], g)) {
            m.tiles.push(tile);
            placed = true;
            break;
          }
        }
      }
      if (!placed) return socket.emit('errorMsg', 'Bu taş masadaki uygun perlere işlenemiyor.');
      g.history.push(`${p.name} masaya işlek taş attı.`);
    } else {
      if (p.openType === 'pairs') {
        if (!isValidPair(tiles, g)) return socket.emit('errorMsg', 'Çift açtığın için sadece yeni çift indirebilirsin.');
        g.table.push({ owner: p.name, tiles, type: 'pair' });
      } else {
        const ev = evaluateMeld(tiles, g);
        if (!ev) return socket.emit('errorMsg', 'Seçilen taşlar geçerli bir per oluşturmuyor.');
        g.table.push({ owner: p.name, tiles, type: ev.type });
      }
      g.history.push(`${p.name} yere yeni grup indirdi.`);
    }

    const idSet = new Set(ids);
    p.hand = p.hand.filter(t => !idSet.has(t.id));
    sortHand(p.hand);

    if (p.hand.length === 0) finishRound(room, p, false, false);
    sendHands(room);
    broadcast(room);
  });

  socket.on('discard', ({ id }) => {
    const room = rooms.get(socket.data?.room);
    if (!room?.game || room.game.finished) return;
    const g = room.game;
    const mySeat = g.turn;
    const p = g.players[mySeat];
    if (p.id !== socket.data.playerId) return socket.emit('errorMsg', 'Sıra sende değil.');
    if (g.phase !== 'play') return socket.emit('errorMsg', 'Önce ortadan veya yandan taş çekmelisin.');
    if (g.tookDiscardTile) {
      return socket.emit('errorMsg', 'Yandan taş aldın! Önce elini açmalı ya da taşı geri koymalısın.');
    }

    const idx = p.hand.findIndex(t => t.id === id);
    if (idx < 0) return socket.emit('errorMsg', 'Taş elinde yok.');

    const [thrown] = p.hand.splice(idx, 1);
    g.discardsBySeat[mySeat].push(thrown);
    g.lastDiscardSeat = mySeat;

    const threwOkey = isOkey(thrown, g);
    if (threwOkey && p.hand.length > 0) {
      p.score += 101;
      const rp = room.players.find(x => x.id === p.id);
      if (rp) rp.score = p.score;
      g.history.push(`${p.name} yere OKEY attı! (+101 Ceza Puanı)`);
    }

    if (p.hand.length === 0) {
      finishRound(room, p, threwOkey, false);
    } else if (g.deck.length === 0) {
      finishRound(room, null, false, true);
    } else {
      g.turn = (g.turn + 1) % 4;
      g.phase = 'draw';
    }

    sortHand(p.hand);
    sendHands(room);
    broadcast(room);
    scheduleBotIfNeeded(room);
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data?.room);
    if (!room) return;
    const p = room.tokens.get(socket.data.playerId);
    if (p) {
      p.connected = false;
      p.socket = null;
    }
    broadcast(room);
  });
});

setInterval(() => {
  for (const [code, room] of rooms) {
    const humans = room.players.filter(p => !p.isBot);
    if (humans.every(p => !p.connected) && !room.game) {
      rooms.delete(code);
    }
  }
}, 60000);

const port = process.env.PORT || 3000;
server.listen(port, () => console.log('101 Okey Plus v3 Server aktif: ' + port));
