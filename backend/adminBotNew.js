/**
 * Dj Bingo - New Admin Telegram Bot
 * Required Render variables:
 * ADMIN_BOT_TOKEN
 * ADMIN_ID
 */

require('dotenv').config();

const TelegramBot = require('node-telegram-bot-api');

const TOKEN = process.env.ADMIN_BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID || '').trim();

if (!TOKEN) throw new Error('ADMIN_BOT_TOKEN is missing.');
if (!ADMIN_ID) throw new Error('ADMIN_ID is missing.');

let db;

try {
  db = require('./firebase.js');
} catch (err) {
  db = require('./firebase');
}

const bot = new TelegramBot(TOKEN, {
  polling: {
    autoStart: true,
    interval: 300,
    params: { timeout: 10 }
  }
});
const playerBroadcastBot = new TelegramBot(
  process.env.TELEGRAM_BOT_TOKEN
);
const sessions = new Map();

// Persist balance workflows so Render restarts cannot erase a pending phone/amount step.
const balanceSessionsRef = db.ref('adminBotSessions');
async function saveBalanceSession(userId, session) {
  await balanceSessionsRef.child(String(userId)).set({ ...session, updatedAt: Date.now() });
}
async function getBalanceSession(userId) {
  const snap = await balanceSessionsRef.child(String(userId)).once('value');
  return snap.val();
}
async function clearBalanceSession(userId) {
  await balanceSessionsRef.child(String(userId)).remove();
}

bot.on('polling_error', (err) => {
  console.error('[AdminBotNew polling error]', err.code || err.message);
});

function isAdmin(msg) {
  return String(msg?.from?.id || '') === ADMIN_ID;
}

function money(value) {
  return `${(Number(value) || 0).toFixed(2)} Br`;
}
function normalizePhone(phone) {
  let digits = String(phone || '').replace(/\D/g, '');

  if (digits.startsWith('251')) digits = digits.slice(3);
  if (digits.startsWith('0')) digits = digits.slice(1);

  return digits;
}

function menuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '👥 Players', callback_data: 'players' },
        { text: '🎮 Rooms', callback_data: 'rooms' }
      ],
      [
        { text: '💰 Transactions', callback_data: 'transactions' },
        { text: '📊 Statistics', callback_data: 'stats' }
      ],
      [
        { text: '➕ Add Balance', callback_data: 'add_balance' },
        { text: '➖ Remove Balance', callback_data: 'remove_balance' }
      ],[
  { text: '🤖 Simulated Players', callback_data: 'simulated_players' }
],
      [
        { text: '📢 Broadcast', callback_data: 'broadcast' },
        { text: '🔄 Refresh', callback_data: 'home' }
      ]
    ]
  };
}

function backKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '⬅️ Admin Menu', callback_data: 'home' }]
    ]
  };
}

async function showMenu(chatId, messageId = null) {
  const text =
    '👑 *ZA Bingo Admin Panel*\n\n' +
    'Choose an admin action:';

  const options = {
    parse_mode: 'Markdown',
    reply_markup: menuKeyboard()
  };

  if (messageId) {
    try {
      await bot.editMessageText(text, {
        chat_id: chatId,
        message_id: messageId,
        ...options
      });
      return;
    } catch (err) {}
  }

  await bot.sendMessage(chatId, text, options);
}

async function sendOrEdit(chatId, messageId, text, keyboard) {
  const options = {
    parse_mode: 'Markdown',
    reply_markup: keyboard
  };

  if (messageId) {
    try {
      await bot.editMessageText(text, {
        chat_id: chatId,
        message_id: messageId,
        ...options
      });
      return;
    } catch (err) {}
  }

  await bot.sendMessage(chatId, text, options);
}

// ===============================
// PLAYERS
// ===============================

async function showPlayers(chatId, messageId, page = 0) {
  const snapshot = await db.ref('players').once('value');
  const players = snapshot.val() || {};

  const realPlayers = Object.entries(players)
    .filter(([id, player]) =>
      player && !/^sim_\d+$/.test(id)
    )
    .sort((a, b) => a[0].localeCompare(b[0]));

  const total = realPlayers.length;
  const perPage = 8;
  const totalPages = Math.ceil(total / perPage);

  page = Math.max(0, Math.min(page, Math.max(0, totalPages - 1)));

  const currentPlayers = realPlayers.slice(page * perPage, (page + 1) * perPage);

  let text =
    `👥 *ALL REAL PLAYERS*\n\n` +
    `Total players: *${total}*\n` +
    `Page: ${page + 1}/${Math.max(1, totalPages)}\n\n`;

  if (total === 0) {
    text += 'No real players found.';
  }

  for (const [id, player] of currentPlayers) {
    const name = player.firstName || player.first_name || player.username || 'Player';

    text +=
      `👤 *${name}*\n` +
      `ID: \`${id}\`\n` +
      `Balance: *${money(player.balance)}*\n\n`;
  }

  const keyboard = [];
  const navigation = [];

  if (page > 0) {
    navigation.push({
      text: '⬅️ Previous',
      callback_data: `players_page:${page - 1}`
    });
  }

  if (page + 1 < totalPages) {
    navigation.push({
      text: 'Next ➡️',
      callback_data: `players_page:${page + 1}`
    });
  }

  if (navigation.length) keyboard.push(navigation);

  keyboard.push([
    { text: '⬅️ Admin Menu', callback_data: 'home' }
  ]);

  await sendOrEdit(chatId, messageId, text, {
    inline_keyboard: keyboard
  });
}

// ===============================
// SIMULATED PLAYERS
// ===============================

async function showSimulatedPlayers(chatId, messageId) {
  const playersSnap = await db.ref('players').once('value');
  const players = playersSnap.val() || {};

  const blocksSnap = await db.ref('simulatedPlayerBlocks').once('value');
  const blocks = blocksSnap.val() || {};

  const keyboard = [];

  for (let i = 1; i <= 75; i++) {
    const id = `sim_${i}`;
    const player = players[id] || {};
    const name = player.name || player.firstName || `Simulated Player ${i}`;
    const blocked = blocks[id] === true;

    keyboard.push([{
      text: `${blocked ? '🔴 Blocked' : '🟢 Active'} — ${name}`,
      callback_data: `sim_player:${id}`
    }]);
  }

  keyboard.push([
    { text: '⬅️ Admin Menu', callback_data: 'home' }
  ]);

  await sendOrEdit(
    chatId,
    messageId,
    '🤖 *Simulated Players*\n\nChoose a simulated player:',
    { inline_keyboard: keyboard }
  );
}

async function showSimulatedPlayerAction(chatId, messageId, id) {
  if (!/^sim_(?:[1-9]|[1-6][0-9]|7[0-5])$/.test(id)) return;

  const playerSnap = await db.ref(`players/${id}`).once('value');
  const player = playerSnap.val() || {};

  const blockedSnap = await db.ref(`simulatedPlayerBlocks/${id}`).once('value');
  const blocked = blockedSnap.val() === true;

  const name = player.name || player.firstName || id;

  await sendOrEdit(
    chatId,
    messageId,
    `🤖 *${name}*\nID: \`${id}\`\nStatus: *${blocked ? 'Blocked' : 'Active'}*`,
    {
      inline_keyboard: [
        [{
          text: blocked ? '🟢 Unblock' : '🔴 Block',
          callback_data: `${blocked ? 'sim_unblock' : 'sim_block'}:${id}`
        }],
        [{
          text: '⬅️ Back',
          callback_data: 'simulated_players'
        }]
      ]
    }
  );
}

async function setSimulatedPlayerBlocked(id, blocked) {
  if (!/^sim_(?:[1-9]|[1-6][0-9]|7[0-5])$/.test(id)) {
    throw new Error('Invalid simulated player ID');
  }

  await db.ref(`simulatedPlayerBlocks/${id}`).set(blocked);
}

// ===============================
// GAME ROOMS
// ===============================

async function showRooms(chatId, messageId) {
  let snapshot = await db.ref('rooms').once('value');
  let rooms = snapshot.val();

  if (!rooms) {
    snapshot = await db.ref('game_rooms').once('value');
    rooms = snapshot.val();
  }

  rooms = rooms || {};
  const ids = Object.keys(rooms);

  let text = `🎮 *Game Rooms (${ids.length})*\n\n`;

  if (ids.length === 0) {
    text += 'No room records found.';
  }

  for (const id of ids.slice(0, 20)) {
    const room = rooms[id] || {};
    const playerCount = room.players
      ? Object.keys(room.players).length
      : Number(room.playerCount || 0);

    text +=
      `*Room:* ${id}\n` +
      `Players: ${playerCount}\n` +
      `Status: ${room.status || room.state || 'N/A'}\n\n`;
  }

  await sendOrEdit(chatId, messageId, text, backKeyboard());
}

// ===============================
// TRANSACTIONS
// ===============================

async function showTransactions(chatId, messageId) {
  const snapshot = await db.ref('transactions')
    .limitToLast(15)
    .once('value');

  const transactions = snapshot.val() || {};
  const rows = Object.entries(transactions).reverse();

  let text = `💰 *Recent Transactions (${rows.length})*\n\n`;

  if (rows.length === 0) {
    text += 'No transactions found.';
  }

  for (const [id, tx] of rows) {
    if (!tx) continue;

    text +=
      `ID: \`${id}\`\n` +
      `Type: ${tx.type || 'N/A'}\n` +
      `Amount: ${money(tx.amount)}\n` +
      `Status: ${tx.status || 'N/A'}\n` +
      `Player: \`${tx.telegramId || tx.playerId || 'N/A'}\`\n\n`;
  }

  await sendOrEdit(chatId, messageId, text, backKeyboard());
}

// ===============================
// STATISTICS
// ===============================

async function showStats(chatId, messageId) {
  const [playersSnap, txSnap, roomsSnap] = await Promise.all([
    db.ref('players').once('value'),
    db.ref('transactions').once('value'),
    db.ref('rooms').once('value')
  ]);

  const players = playersSnap.val() || {};
  const transactions = txSnap.val() || {};
  const rooms = roomsSnap.val() || {};

  const totalBalance = Object.values(players).reduce(
    (sum, player) => sum + (Number(player?.balance) || 0),
    0
  );

  const pending = Object.values(transactions).filter(
    tx => tx && String(tx.status).toLowerCase() === 'pending'
  ).length;

  const text =
    `📊 *Platform Statistics*\n\n` +
    `Players: *${Object.keys(players).length}*\n` +
    `Rooms: *${Object.keys(rooms).length}*\n` +
    `Transactions: *${Object.keys(transactions).length}*\n` +
    `Pending transactions: *${pending}*\n` +
    `Total player balances: *${money(totalBalance)}*`;

  await sendOrEdit(chatId, messageId, text, backKeyboard());
}

// ===============================
// BALANCE MANAGEMENT
// ===============================

async function startBalanceAction(chatId, userId, action) {
  await saveBalanceSession(userId, { action, step: 'playerId' });

  await bot.sendMessage(
    chatId,
    `Send the player's phone number to ${action === 'add' ? 'add' : 'remove'} balance.\n\nSend /cancel to stop.`
  );
}

// ===============================
// BROADCAST
// ===============================

async function startBroadcast(chatId, userId) {
  sessions.set(String(userId), {
    action: 'broadcast',
    step: 'message'
  });

  await bot.sendMessage(
    chatId,
    'Send the announcement text to broadcast to registered players.\n\nSend /cancel to stop.'
  );
}

// ===============================
// START COMMAND
// ===============================

bot.onText(/^\/start$/, async (msg) => {
  if (!isAdmin(msg)) {
    await bot.sendMessage(msg.chat.id, '⛔ Admin access only.');
    return;
  }

  sessions.delete(String(msg.from.id));
  await clearBalanceSession(msg.from.id);
  await showMenu(msg.chat.id);
});

bot.onText(/^\/cancel$/, async (msg) => {
  if (!isAdmin(msg)) return;

  sessions.delete(String(msg.from.id));
  await clearBalanceSession(msg.from.id);

  await bot.sendMessage(
    msg.chat.id,
    'Cancelled. Use /start to open the admin menu.'
  );
});

// ===============================
// MENU BUTTONS
// ===============================

bot.on('callback_query', async (query) => {
  if (!isAdmin(query)) {
    await bot.answerCallbackQuery(query.id, {
      text: 'Admin access only.',
      show_alert: true
    }).catch(() => {});
    return;
  }

  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const userId = String(query.from.id);

  await bot.answerCallbackQuery(query.id).catch(() => {});

  try {
if (query.data.startsWith('players_page:')) {
  const page = Number(query.data.split(':')[1]);

  if (!Number.isInteger(page) || page < 0) {
    return;
  }

  await showPlayers(chatId, messageId, page);
  return;
}
  if (query.data === 'simulated_players') {
    await showSimulatedPlayers(chatId, messageId);
    return;
  }

  if (query.data.startsWith('sim_player:')) {
    const id = query.data.split(':')[1];
    await showSimulatedPlayerAction(chatId, messageId, id);
    return;
  }

  if (
    query.data.startsWith('sim_block:') ||
    query.data.startsWith('sim_unblock:')
  ) {
    const [action, id] = query.data.split(':');
    const blocked = action === 'sim_block';

    await setSimulatedPlayerBlocked(id, blocked);
    await showSimulatedPlayerAction(chatId, messageId, id);
    return;
  }

  
    switch (query.data) {
      case 'home':
        sessions.delete(userId);
        await clearBalanceSession(userId);
        await showMenu(chatId, messageId);
        break;

      case 'players':
        await showPlayers(chatId, messageId);
        break;

      case 'rooms':
        await showRooms(chatId, messageId);
        break;

      case 'transactions':
        await showTransactions(chatId, messageId);
        break;

      case 'stats':
        await showStats(chatId, messageId);
        break;

      case 'add_balance':
        await startBalanceAction(chatId, userId, 'add');
        break;

      case 'remove_balance':
        await startBalanceAction(chatId, userId, 'remove');
        break;

      case 'broadcast':
        await startBroadcast(chatId, userId);
        break;

      default:
        await bot.sendMessage(chatId, 'Unknown action.');
    }
  } catch (err) {
    console.error('[AdminBotNew callback error]', err);
    await bot.sendMessage(chatId, '⚠️ Action failed. Check Render logs.');
  }
});

// ===============================
// ADMIN TEXT INPUTS
// ===============================

bot.on('message', async (msg) => {
  if (!msg.text || msg.text.startsWith('/')) return;
  if (!isAdmin(msg)) return;

  const userId = String(msg.from.id);
  let session;
  try {
    session = await getBalanceSession(userId);
  } catch (err) {
    console.error('[AdminBotNew session read error]', err);
    await bot.sendMessage(msg.chat.id, '⚠️ Could not load the pending action. Send /start and try again.');
    return;
  }
  if (!session) session = sessions.get(userId);
  if (!session) {
    await bot.sendMessage(msg.chat.id, 'No pending action. Send /start, then choose Add Balance or Remove Balance.');
    return;
  }

  try {
    // BROADCAST MESSAGE
    if (session.action === 'broadcast') {
      const announcement = msg.text.trim();

      if (!announcement) {
        await bot.sendMessage(msg.chat.id, 'Message cannot be empty.');
        return;
      }

      const snapshot = await db.ref('players').once('value');
      const players = snapshot.val() || {};
      const ids = Object.keys(players);

      let sent = 0;
      let failed = 0;

      for (const id of ids) {
        try {
          await playerBroadcastBot.sendMessage(
  id,
  `📢 Dj Bingo Announcement\n\n${announcement}`
);
          sent++;
        } catch (err) {
          failed++;
        }
      }

      sessions.delete(userId);

      await bot.sendMessage(
        msg.chat.id,
        `Broadcast finished.\nSent: ${sent}\nFailed: ${failed}`
      );

      return;
    }

    // ADD / REMOVE BALANCE
    if (session.action === 'add' || session.action === 'remove') {
      if (session.step === 'playerId') {
  const phoneInput = normalizePhone(msg.text);

  if (!phoneInput || phoneInput.length < 9) {
    await bot.sendMessage(
      msg.chat.id,
      'Invalid phone number. Send the registered phone number.'
    );
    return;
  }

  console.info('[AdminBotNew] Looking up player by phone', { adminId: userId, digits: phoneInput.length });
  // Query only matching phone records. Do not download the entire players
  // collection: that can exhaust the small Render instance's Node.js heap.
  const phoneVariants = [...new Set([
    phoneInput,
    `0${phoneInput}`,
    `251${phoneInput}`,
    `+251${phoneInput}`
  ])];
  const phoneFields = ['phone', 'phoneNumber', 'contact/phone_number'];
  const matchedPlayers = new Map();
  // Run the indexed lookups one at a time. Keeping many Firebase snapshots
  // alive concurrently can exceed this service's 512 MB container memory.
  for (const field of phoneFields) {
    for (const value of phoneVariants) {
      const snap = await db.ref('players')
        .orderByChild(field)
        .equalTo(value)
        .once('value');
      const found = snap.val() || {};
      for (const [id, player] of Object.entries(found)) {
        const storedPhone = normalizePhone(
          player?.phone || player?.phoneNumber || player?.contact?.phone_number
        );
        if (storedPhone === phoneInput) matchedPlayers.set(id, player);
      }
    }
  }
  const matches = [...matchedPlayers.entries()];

  if (matches.length === 0) {
    await bot.sendMessage(
      msg.chat.id,
      'Player not found. Make sure they registered and shared their phone number.'
    );
    return;
  }

  if (matches.length > 1) {
    await bot.sendMessage(
      msg.chat.id,
      'More than one player has this phone number. No balance was changed. Please resolve the duplicate player records first.'
    );
    return;
  }

  const [playerId, player] = matches[0];

  session.playerId = playerId;
  session.step = 'amount';
  await saveBalanceSession(userId, session);

  await bot.sendMessage(
    msg.chat.id,
    `Player found: ${player.first_name || player.firstName || player.username || playerId}\n` +
    `Current balance: ${money(player.balance)}\n\n` +
    'Send the amount in Br (number only).'
  );

  return;
}

if (session.step === 'amount') {
  const amount = Number(msg.text.trim());

  if (!Number.isFinite(amount) || amount <= 0) {
    await bot.sendMessage(
      msg.chat.id,
      'Invalid amount. Send a number greater than 0.'
    );
    return;
  }

  const balanceRef = db.ref(
    `players/${session.playerId}/balance`
  );

 
const balanceSnapshot = await balanceRef.once('value');
const startingBalance = Number(balanceSnapshot.val() || 0);

const result = await balanceRef.transaction((current) => {
  const balance = current === null
    ? startingBalance
    : Number(current);

  const newBalance = session.action === 'add'
    ? balance + amount
    : balance - amount;

  if (newBalance < 0) return;

  return Math.round(newBalance * 100) / 100;
});



if (!result.committed) {
  const currentBalance = Number(result.snapshot.val() || 0);

  await clearBalanceSession(userId);
  sessions.delete(userId);

  await bot.sendMessage(
    msg.chat.id,
    `❌ Insufficient balance!\n\n` +
    `Current balance: ${money(currentBalance)}\n` +
    `You cannot remove more than the available balance.`
  );

  return;
}


  const newBalance = Number(result.snapshot.val() || 0);

  const txRef = db.ref('transactions').push();

  await txRef.set({
    type: session.action === 'add'
      ? 'admin_add_balance'
      : 'admin_remove_balance',
    playerId: session.playerId,
    telegramId: session.playerId,
    amount,
    newBalance,
    status: 'completed',
    createdAt: new Date().toISOString(),
    adminId: ADMIN_ID
  });

  await clearBalanceSession(userId);
  sessions.delete(userId);

  await bot.sendMessage(
    msg.chat.id,
    `✅ Balance ${session.action === 'add' ? 'added' : 'removed'}.\n\n` +
    `Player: ${session.playerId}\n` +
    `Amount: ${money(amount)}\n` +
    `New balance: ${money(newBalance)}`
  );
}
    }
  } catch (err) {
    console.error('[AdminBotNew message error]', err);
    sessions.delete(userId);
    await clearBalanceSession(userId).catch(() => {});

    await bot.sendMessage(
      msg.chat.id,
      '⚠️ Operation failed. Check Render logs.'
    );
  }
});

console.log('[AdminBotNew] Started polling.');

module.exports = bot;
