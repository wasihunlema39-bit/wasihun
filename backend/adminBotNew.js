'use strict';
require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const db = require('./firebase');

const TOKEN = process.env.ADMIN_BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID || '').trim();
if (!TOKEN) throw new Error('ADMIN_BOT_TOKEN is missing.');
if (!ADMIN_ID) throw new Error('ADMIN_ID is missing.');

const bot = new TelegramBot(TOKEN, {
  polling: { autoStart: true, interval: 500, params: { timeout: 10 } }
});
const sessionsRef = db.ref('adminBotSessions');
const SESSION_TTL_MS = 30 * 60 * 1000;

function isAdmin(update) {
  return String(update && update.from && update.from.id || '') === ADMIN_ID;
}
function money(value) {
  return (Number(value) || 0).toFixed(2) + ' Br';
}
function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('251')) digits = digits.slice(3);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}
function phoneCandidates(value) {
  const canonical = normalizePhone(value);
  if (!/^\d{9}$/.test(canonical)) return [];
  return [...new Set([canonical, '0' + canonical, '251' + canonical, '+251' + canonical])];
}
function mainKeyboard() {
  return { inline_keyboard: [[
    { text: '➕ Add Balance', callback_data: 'balance:add' },
    { text: '➖ Remove Balance', callback_data: 'balance:remove' }
  ]] };
}
function confirmationKeyboard() {
  return { inline_keyboard: [[
    { text: '✅ Confirm', callback_data: 'balance:confirm' },
    { text: '❌ Cancel', callback_data: 'balance:cancel' }
  ]] };
}
async function saveSession(adminId, session) {
  await sessionsRef.child(String(adminId)).set({ ...session, updatedAt: Date.now() });
}
async function getSession(adminId) {
  const snapshot = await sessionsRef.child(String(adminId)).once('value');
  const session = snapshot.val();
  if (!session) return null;
  if (!session.updatedAt || Date.now() - Number(session.updatedAt) > SESSION_TTL_MS) {
    await sessionsRef.child(String(adminId)).remove();
    return null;
  }
  return session;
}
async function clearSession(adminId) {
  await sessionsRef.child(String(adminId)).remove();
}
async function findPlayerByPhone(phone) {
  const candidates = phoneCandidates(phone);
  if (!candidates.length) return { error: 'invalid' };
  const matches = new Map();

  // Query only the phone field; never download the complete players collection.
  for (const candidate of candidates) {
    const snapshot = await db.ref('players')
      .orderByChild('phone')
      .equalTo(candidate)
      .limitToFirst(2)
      .once('value');
    snapshot.forEach(child => {
      if (child.key && child.val()) matches.set(child.key, child.val());
    });
    if (matches.size > 1) break;
  }
  if (matches.size === 0) return { error: 'not_found' };
  if (matches.size > 1) return { error: 'duplicate' };
  const [playerId, player] = matches.entries().next().value;
  return { playerId, player };
}
async function beginAction(chatId, adminId, action) {
  await saveSession(adminId, { action, step: 'phone', chatId: String(chatId) });
  await bot.sendMessage(chatId,
    (action === 'add' ? '➕ ADD BALANCE' : '➖ REMOVE BALANCE') +
    '\n\nSend the player’s registered phone number.\n\nSend /cancel to stop.');
}
async function showMenu(chatId, messageId) {
  const text = '👑 Admin Balance Panel\n\nChoose one action:';
  if (messageId) {
    try {
      await bot.editMessageText(text, {
        chat_id: chatId, message_id: messageId, reply_markup: mainKeyboard()
      });
      return;
    } catch (_) {}
  }
  await bot.sendMessage(chatId, text, { reply_markup: mainKeyboard() });
}

let pollingRecoveryInProgress = false;
let pollingRetryDelay = 15000;

bot.on('polling_error', error => {
  const message = String(error && error.message || '');
  console.error('[AdminBalanceBot polling error]', error.code || message);

  // Telegram allows only one getUpdates poller per bot token.
  // During a rolling deploy, the old instance may briefly overlap the new one.
  if (error && error.code === 'ETELEGRAM' && /409 Conflict/.test(message)) {
    if (pollingRecoveryInProgress) return;
    pollingRecoveryInProgress = true;

    bot.stopPolling()
      .catch(stopError => {
        console.error('[AdminBalanceBot stop after 409]', stopError.message);
      })
      .finally(() => {
        const delay = pollingRetryDelay;
        pollingRetryDelay = Math.min(pollingRetryDelay * 2, 60000);
        console.warn(`[AdminBalanceBot] Telegram poll conflict; retrying in ${delay / 1000}s.`);

        const retryTimer = setTimeout(async () => {
          try {
            await bot.startPolling();
            pollingRetryDelay = 15000;
            console.log('[AdminBalanceBot] Polling recovered.');
          } catch (startError) {
            console.error('[AdminBalanceBot polling restart failed]', startError.message);
          } finally {
            pollingRecoveryInProgress = false;
          }
        }, delay);

        if (typeof retryTimer.unref === 'function') retryTimer.unref();
      });
  }
});

bot.onText(/^\/start$/, async msg => {
  if (!isAdmin(msg) || msg.chat.type !== 'private') {
    if (msg.chat && msg.chat.type === 'private') await bot.sendMessage(msg.chat.id, '⛔ Admin access only.');
    return;
  }
  try {
    await clearSession(msg.from.id);
    await showMenu(msg.chat.id);
  } catch (error) {
    console.error('[AdminBalanceBot start error]', error.message);
    await bot.sendMessage(msg.chat.id, 'Could not open the admin menu. Please try again.');
  }
});

bot.onText(/^\/cancel$/, async msg => {
  if (!isAdmin(msg) || msg.chat.type !== 'private') return;
  await clearSession(msg.from.id);
  await bot.sendMessage(msg.chat.id, 'Cancelled. Use /start to begin again.');
});

bot.on('callback_query', async query => {
  if (!isAdmin(query) || !query.message || query.message.chat.type !== 'private') {
    await bot.answerCallbackQuery(query.id, { text: 'Admin access only.', show_alert: true }).catch(() => {});
    return;
  }
  const chatId = query.message.chat.id;
  const adminId = String(query.from.id);
  const action = query.data;
  await bot.answerCallbackQuery(query.id).catch(() => {});

  try {
    if (action === 'balance:add' || action === 'balance:remove') {
      await beginAction(chatId, adminId, action.endsWith(':add') ? 'add' : 'remove');
      return;
    }

    // Compatibility for the existing player-details Add Balance button.
    // Older admin menu messages use p_act_add_bal_<playerId>.
    if (action.startsWith('p_act_add_bal_')) {
      const playerId = action.slice('p_act_add_bal_'.length);
      if (!playerId) {
        await bot.sendMessage(chatId, 'Invalid player. Please open the player details again.');
        return;
      }
      const playerSnapshot = await db.ref('players/' + playerId).once('value');
      const player = playerSnapshot.val();
      if (!player) {
        await bot.sendMessage(chatId, 'Player not found. No balance was changed.');
        return;
      }
      const currentBalance = Number(player.balance || 0);
      if (!Number.isFinite(currentBalance) || currentBalance < 0) {
        await bot.sendMessage(chatId, 'Player balance is invalid. No balance was changed.');
        return;
      }
      await saveSession(adminId, {
        action: 'add',
        step: 'amount',
        playerId,
        playerName: player.first_name || player.firstName || player.username || 'Player',
        phone: player.phone || 'N/A',
        currentBalance
      });
      await bot.sendMessage(chatId,
        '➕ ADD BALANCE\\n\\n' +
        'Player: ' + (player.first_name || player.firstName || player.username || 'Player') + '\\n' +
        'Player ID: ' + playerId + '\\n' +
        'Current balance: ' + money(currentBalance) + '\\n\\n' +
        'Send the amount in Birr (numbers only).');
      return;
    }
    if (action === 'balance:cancel') {
      await clearSession(adminId);
      await bot.sendMessage(chatId, 'Cancelled. Use /start to begin again.');
      return;
    }
    if (action !== 'balance:confirm') return;

    const session = await getSession(adminId);
    if (!session || session.step !== 'confirm' || String(session.chatId) !== String(chatId)) {
      await bot.sendMessage(chatId, 'This confirmation has expired or is already being processed. Use /start to begin again.');
      return;
    }

    // Claim the confirmation atomically so repeated Telegram callbacks cannot credit twice.
    const sessionRef = sessionsRef.child(adminId);
    const claim = await sessionRef.transaction(current => {
      if (!current || current.step !== 'confirm' || String(current.chatId) !== String(chatId)) return;
      return { ...current, step: 'processing', processingAt: Date.now() };
    });
    if (!claim.committed) {
      await bot.sendMessage(chatId, 'This balance change is already being processed or has expired. No second credit was made.');
      return;
    }

    const balanceRef = db.ref('players/' + session.playerId + '/balance');
    const amount = Number(session.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      await clearSession(adminId);
      await bot.sendMessage(chatId, 'Invalid amount. Please start again.');
      return;
    }

    const result = await balanceRef.transaction(current => {
      const balance = current === null ? 0 : Number(current);
      if (!Number.isFinite(balance) || balance < 0) return;
      if (session.action === 'remove' && balance < amount) return;
      const next = session.action === 'add' ? balance + amount : balance - amount;
      return Math.round(next * 100) / 100;
    });

    if (!result.committed) {
      const current = Number(result.snapshot.val() || 0);
      await clearSession(adminId);
      await bot.sendMessage(chatId,
        '❌ Balance was not changed. The player may not have enough balance.\nCurrent balance: ' + money(current));
      return;
    }

    const newBalance = Number(result.snapshot.val() || 0);
    const oldBalance = session.action === 'add'
      ? Math.round((newBalance - amount) * 100) / 100
      : Math.round((newBalance + amount) * 100) / 100;

    try {
      const transactionRef = db.ref('transactions').push();
      await transactionRef.set({
        type: session.action === 'add' ? 'admin_add_balance' : 'admin_remove_balance',
        playerId: session.playerId,
        telegramId: session.playerId,
        amount,
        oldBalance,
        newBalance,
        status: 'completed',
        createdAt: new Date().toISOString(),
        adminId: ADMIN_ID
      });
    } catch (logError) {
      console.error('[AdminBalanceBot transaction log error]', logError.message);
      await clearSession(adminId);
      await bot.sendMessage(chatId,
        '⚠️ Balance changed to ' + money(newBalance) +
        ', but transaction history could not be saved. Please check Firebase.');
      return;
    }

    await clearSession(adminId);
    await bot.sendMessage(chatId,
      '✅ Balance ' + (session.action === 'add' ? 'added' : 'removed') + '.\n\n' +
      'Player ID: ' + session.playerId + '\n' +
      'Amount: ' + money(amount) + '\n' +
      'Previous balance: ' + money(oldBalance) + '\n' +
      'New balance: ' + money(newBalance),
      { reply_markup: mainKeyboard() });
  } catch (error) {
    console.error('[AdminBalanceBot callback error]', error);
    await clearSession(adminId).catch(() => {});
    await bot.sendMessage(chatId, '⚠️ The operation failed. Please try again.');
  }
});

bot.on('message', async msg => {
  if (!msg.text || msg.text.startsWith('/') || !isAdmin(msg)) return;
  if (!msg.chat || msg.chat.type !== 'private') return;
  const adminId = String(msg.from.id);
  const chatId = msg.chat.id;

  try {
    console.log('[AdminBalanceBot] Admin text received', { chatId, step: 'checking-session' });
    const session = await getSession(adminId);
    if (!session || String(session.chatId) !== String(chatId)) {
      await bot.sendMessage(chatId, 'No pending action. Send /start and choose Add or Remove Balance.');
      return;
    }

    if (session.step === 'phone') {
      // Acknowledge immediately so the admin knows the phone message reached this handler.
      await bot.sendMessage(chatId, '🔎 Checking the registered phone number...');
      let found;
      try {
        found = await findPlayerByPhone(msg.text.trim());
      } catch (lookupError) {
        console.error('[AdminBalanceBot phone lookup error]', lookupError);
        await bot.sendMessage(chatId, '⚠️ Could not check the player right now. Your Add Balance request is still open. Please send the phone number again.');
        return;
      }
      if (found.error === 'invalid') {
        await bot.sendMessage(chatId, 'Invalid phone number. Send the registered Ethiopian phone number.');
        return;
      }
      if (found.error === 'not_found') {
        await bot.sendMessage(chatId, 'Player not found. Check the number and try again, or send /cancel.');
        return;
      }
      if (found.error === 'duplicate') {
        await bot.sendMessage(chatId, 'More than one player has this phone number. No balance was changed. Resolve the duplicate records first.');
        return;
      }

      const player = found.player;
      const currentBalance = Number(player.balance || 0);
      if (!Number.isFinite(currentBalance) || currentBalance < 0) {
        await bot.sendMessage(chatId, '⚠️ The player balance is invalid. No balance was changed. Please contact support.');
        return;
      }
      await saveSession(adminId, {
        ...session,
        step: 'amount',
        playerId: found.playerId,
        playerName: player.first_name || player.firstName || player.username || 'Player',
        phone: player.phone || msg.text.trim(),
        currentBalance
      });
      await bot.sendMessage(chatId,
        '✅ Player found\n\n' +
        'Name: ' + (player.first_name || player.firstName || player.username || 'Player') + '\n' +
        'Phone: ' + (player.phone || msg.text.trim()) + '\n' +
        'Current balance: ' + money(currentBalance) +
        '\n\nSend the amount in Birr (numbers only).');
      return;
    }

    if (session.step === 'amount') {
      const raw = msg.text.trim();
      if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
        await bot.sendMessage(chatId, 'Enter a valid amount, e.g. 100 or 125.50.');
        return;
      }
      const amount = Number(raw);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
        await bot.sendMessage(chatId, 'Amount must be greater than 0 and no more than 10,000,000 Br.');
        return;
      }
      if (session.action === 'remove' && session.currentBalance < amount) {
        await bot.sendMessage(chatId,
          '❌ Insufficient balance. Current balance: ' + money(session.currentBalance) +
          '\nEnter a smaller amount or send /cancel.');
        return;
      }

      await saveSession(adminId, { ...session, step: 'confirm', amount });
      const newBalance = session.action === 'add'
        ? session.currentBalance + amount
        : session.currentBalance - amount;

      await bot.sendMessage(chatId,
        'Please confirm this change:\n\n' +
        'Action: ' + (session.action === 'add' ? 'ADD BALANCE' : 'REMOVE BALANCE') + '\n' +
        'Player: ' + session.playerName + '\n' +
        'Phone: ' + session.phone + '\n' +
        'Amount: ' + money(amount) + '\n' +
        'Current balance: ' + money(session.currentBalance) + '\n' +
        'New balance: ' + money(newBalance),
        { reply_markup: confirmationKeyboard() });
    }
  } catch (error) {
    console.error('[AdminBalanceBot message error]', error);
    await clearSession(adminId).catch(() => {});
    await bot.sendMessage(chatId, '⚠️ Could not process that input. Use /start to try again.');
  }
});

console.log('[AdminBalanceBot] Started polling.');
module.exports = bot;
