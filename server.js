const express = require('express');
const { initializeApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const { getDatabase } = require('firebase-admin/database');
const { getAuth } = require('firebase-admin/auth');
const {
  default: makeWASocket,
  DisconnectReason,
  initAuthCreds,
  BufferJSON,
  proto,
  fetchLatestBaileysVersion,
  Browsers,
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const { Boom } = require('@hapi/boom');
const cors = require('cors');

// Prevent background Baileys errors (e.g., 400 bad-request on retry/assertSessions) from crashing Render
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ Unhandled Promise Rejection (guarded):', reason?.message || reason);
});

process.on('uncaughtException', (err) => {
  console.error('⚠️ Uncaught Exception (guarded):', err?.message || err);
});

const app = express();
app.use(express.json());
app.use(cors());

// Initialize Firebase Admin using environment variables & Realtime Database URL
initializeApp({
  credential: cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY
      ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
      : undefined,
  }),
  databaseURL:
    process.env.FIREBASE_DATABASE_URL ||
    'https://foodiehub-5919d-default-rtdb.firebaseio.com',
});

const SESSION_DB_PATH =
  process.env.WHATSAPP_SESSION_PATH || 'tikram_whatsapp_session';

let waSock;
let isWhatsAppReady = false;
let isConnecting = false;
let hasSavedCreds = false;

// Helper to clean and normalize phone numbers (supports 09xxxxxxxx and +963xxxxxxxxx)
const cleanPhoneNumber = (phone) => {
  const digits = String(phone ?? '').replace(/[^0-9]/g, '');
  if (/^09\d{8}$/.test(digits)) {
    return `963${digits.slice(1)}`;
  }
  return digits;
};

// Firebase RTDB forbids '.', '#', '$', '/', '[', and ']' in both path segments and nested object keys
const sanitizeKey = (key) =>
  String(key ?? '')
    .replace(/[.#$/\[\]]/g, '_')
    .trim();

const sanitizeObjectKeys = (value) => {
  if (Array.isArray(value)) {
    return value.map(sanitizeObjectKeys);
  }
  if (value !== null && typeof value === 'object') {
    const cleaned = {};
    for (const [k, v] of Object.entries(value)) {
      const safeK = sanitizeKey(k) || '_empty_';
      cleaned[safeK] = sanitizeObjectKeys(v);
    }
    return cleaned;
  }
  return value;
};

const serializeForDb = (val) =>
  sanitizeObjectKeys(JSON.parse(JSON.stringify(val, BufferJSON.replacer)));

// ==========================================
// --- ADMIN WHATSAPP ORDERS RADAR HELPER ---
// ==========================================
const alertedNewOrders = new Set();

async function sendAdminOrderAlert({
  eventType,
  orderId,
  restaurantId,
  customerId,
  customerName,
  reason,
  notificationTitle,
  notificationBody,
  prefetchedOrderData,
}) {
  if (process.env.ENABLE_ADMIN_WHATSAPP_CC !== 'true') return;

  const adminRaw = process.env.ADMIN_WHATSAPP_NUMBER;
  if (!adminRaw || !waSock || !isWhatsAppReady) return;

  const adminClean = cleanPhoneNumber(adminRaw);
  if (!adminClean) return;

  const adminJid = `${adminClean}@s.whatsapp.net`;
  const rtdb = getDatabase();

  let restaurantName = restaurantId || 'غير معروف';
  let restaurantPhone = '';
  let orderData = prefetchedOrderData || null;

  try {
    if (restaurantId) {
      const restSnap = await rtdb.ref(`restaurants/${restaurantId}`).once('value');
      if (restSnap.exists()) {
        const restVal = restSnap.val() || {};
        restaurantName = restVal.name || restVal.title || restaurantId;
        restaurantPhone = restVal.phone || restVal.phoneNumber || '';
      }
    }
  } catch (err) {
    console.error('Admin radar restaurant lookup error:', err.message);
  }

  try {
    if (!orderData && orderId && restaurantId) {
      const restOrderSnap = await rtdb
        .ref(`restaurants/${restaurantId}/orders/${orderId}`)
        .once('value');
      if (restOrderSnap.exists()) {
        orderData = restOrderSnap.val() || {};
      } else {
        const histSnap = await rtdb
          .ref(`restaurants/${restaurantId}/restaurantHistory/${orderId}`)
          .once('value');
        if (histSnap.exists()) {
          orderData = histSnap.val() || {};
        } else {
          const orderSnap = await rtdb.ref(`${restaurantId}/orders/${orderId}`).once('value');
          if (orderSnap.exists()) {
            orderData = orderSnap.val() || {};
          }
        }
      }
    }
  } catch (err) {
    console.error('Admin radar order lookup error:', err.message);
  }

  if (orderData?.name && restaurantName === (restaurantId || 'غير معروف')) {
    restaurantName = orderData.name;
  }

  const resolvedCustomerName =
    customerName ||
    orderData?.customerName ||
    orderData?.userName ||
    customerId ||
    'زبون';

  const resolvedCustomerPhone =
    orderData?.phone || orderData?.customerPhone || orderData?.phoneNumber || '';

  const resolvedAddress =
    orderData?.deliveryAddress || orderData?.address || orderData?.location || '';

  const resolvedSpecialRequest = orderData?.specialRequest || '';
  const resolvedStatus = orderData?.status || '';
  const resolvedTotal = orderData?.totalPrice ?? orderData?.total ?? orderData?.price;
  const resolvedReason = reason || orderData?.cancelReason || orderData?.reason || 'غير متوفر';

  // RTDB items is a JSON array or object of text values (with fallback for string)
  let itemsLines = '';
  const rawItems = orderData?.items;
  if (rawItems && typeof rawItems === 'object') {
    const vals = (Array.isArray(rawItems) ? rawItems : Object.values(rawItems))
      .map((v) => {
        if (typeof v === 'string') return v.trim();
        if (v && typeof v === 'object') {
          return `${v.qty || v.quantity || 1}x ${v.name || v.title || ''}`.trim();
        }
        return '';
      })
      .filter(Boolean);
    if (vals.length > 0) {
      itemsLines = vals.map((line) => `• ${line}`).join('\n');
    }
  } else if (typeof rawItems === 'string' && rawItems.trim()) {
    itemsLines = `• ${rawItems.trim()}`;
  }

  let header = '📦 *تحديث طلب*';
  if (eventType === 'NEW_ORDER') {
    header = `🍔 *طلب جديد — طلب #${orderId || ''}*`;
  } else if (eventType === 'CANCELLED_BY_CUSTOMER') {
    header = `❌ *إلغاء من الزبون — طلب #${orderId || ''}*`;
  } else if (eventType === 'CANCELLED_BY_RESTAURANT') {
    header = `🛑 *إلغاء من المطعم — طلب #${orderId || ''}*`;
  }

  const lines = [
    header,
    '━━━━━━━━━━━━━━',
    `🏪 المطعم: ${restaurantName}`,
    ...(restaurantPhone ? [`📞 هاتف المطعم: ${restaurantPhone}`] : []),
    `👤 الزبون: ${resolvedCustomerName}`,
    ...(resolvedCustomerPhone ? [`📱 هاتف الزبون: ${resolvedCustomerPhone}`] : []),
    ...(resolvedAddress ? [`📍 العنوان: ${resolvedAddress}`] : []),
    ...(orderData?.address && orderData?.deliveryAddress
      ? [`🗺️ أقرب دلالة: ${orderData.address}`]
      : []),
    ...(itemsLines ? ['', '🛒 العناصر:', itemsLines] : []),
    ...(resolvedSpecialRequest ? [`📝 ملاحظات: ${resolvedSpecialRequest}`] : []),
    ...(resolvedTotal !== undefined && resolvedTotal !== null
      ? [`💰 المجموع: ${resolvedTotal}`]
      : []),
    ...(resolvedStatus ? [`📌 الحالة: ${resolvedStatus}`] : []),
    ...(eventType !== 'NEW_ORDER' ? [`📝 السبب: ${resolvedReason}`] : []),
  ];

  try {
    await waSock.sendMessage(adminJid, { text: lines.join('\n') });
  } catch (err) {
    console.error('Admin WhatsApp radar send failed:', err.message);
  }
}

// ==========================================
// --- REALTIME DB LISTENER FOR NEW ORDERS ---
// ==========================================
let isOrderRadarAttached = false;

function startNewOrdersRadarListener() {
  if (isOrderRadarAttached) return;
  isOrderRadarAttached = true;

  const rtdb = getDatabase();
  const restaurantsRef = rtdb.ref('restaurants');
  const attachedRestaurants = new Set();
  const radarBootTimestamp = Date.now();

  const attachRestaurantOrdersListener = (restaurantId) => {
    if (!restaurantId || attachedRestaurants.has(restaurantId)) return;
    attachedRestaurants.add(restaurantId);

    const ordersRef = rtdb.ref(`restaurants/${restaurantId}/orders`);

    ordersRef.on('child_added', (orderSnap) => {
      const orderId = orderSnap.key;
      const orderData = orderSnap.val() || {};

      if (!orderId || alertedNewOrders.has(orderId)) return;

      // Ignore historical existing orders loaded on server startup
      const orderTs = Number(orderData.timestamp || 0);
      if (orderTs && orderTs < radarBootTimestamp - 15000) {
        alertedNewOrders.add(orderId);
        return;
      }

      if (orderData.status && orderData.status !== 'Pending') {
        alertedNewOrders.add(orderId);
        return;
      }

      alertedNewOrders.add(orderId);

      // Small delay to ensure all child fields are written and avoid racing with HTTP endpoint
      setTimeout(() => {
        sendAdminOrderAlert({
          eventType: 'NEW_ORDER',
          orderId,
          restaurantId: orderData.restaurantId || restaurantId,
          customerId: orderData.customerId,
          customerName: orderData.customerName,
          prefetchedOrderData: orderData,
        });
      }, 1500);
    });
  };

  restaurantsRef.on('child_added', (restSnap) => {
    attachRestaurantOrdersListener(restSnap.key);
  });

  console.log('📡 RTDB New Orders Radar listener active on restaurants/*/orders');
}

// ==========================================
// --- FIREBASE AUTH STATE ADAPTER FOR BAILEYS ---
// ==========================================
async function useFirebaseAuthState(dbPath = SESSION_DB_PATH) {
  const db = getDatabase();
  const ref = db.ref(dbPath);

  const snapshot = await ref.once('value');
  const data = snapshot.val() || {};

  const credsFound = Boolean(data.creds);
  let creds = credsFound
    ? JSON.parse(JSON.stringify(data.creds), BufferJSON.reviver)
    : initAuthCreds();

  const saveCreds = async () => {
    await ref.child('creds').set(serializeForDb(creds));
  };

  return {
    credsFound,
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const safeCategory = sanitizeKey(type);
          if (!safeCategory) return {};
          const dataSnap = await ref
            .child('keys')
            .child(safeCategory)
            .once('value');
          const allKeys = dataSnap.val() || {};
          const obj = {};
          for (const id of ids) {
            const safeId = sanitizeKey(id);
            if (!safeId) continue;
            let value = allKeys[safeId] ?? allKeys[id];
            if (value) {
              if (type === 'app-state-sync-key') {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              obj[id] = JSON.parse(JSON.stringify(value), BufferJSON.reviver);
            }
          }
          return obj;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            const safeCategory = sanitizeKey(category);
            if (!safeCategory) continue;
            for (const id of Object.keys(data[category])) {
              const safeId = sanitizeKey(id);
              if (!safeId) continue;
              const value = data[category][id];
              const path = ref.child('keys').child(safeCategory).child(safeId);
              if (value) {
                tasks.push(path.set(serializeForDb(value)));
              } else {
                tasks.push(path.remove());
              }
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds,
  };
}

// ==========================================
// --- KEEP-ALIVE & STATUS ENDPOINT ---
// ==========================================
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'online',
    service: 'Tikram WhatsApp OTP & Notification Backend',
    whatsappReady: isWhatsAppReady,
    sessionFoundInRtdb: hasSavedCreds,
    sessionPath: SESSION_DB_PATH,
    timestamp: new Date().toISOString(),
  });
});

// Initialize Baileys WhatsApp Connection with Firebase RTDB Persistence
async function connectToWhatsApp() {
  if (isConnecting) return;
  isConnecting = true;
  isWhatsAppReady = false;

  try {
    const { credsFound, state, saveCreds } =
      await useFirebaseAuthState(SESSION_DB_PATH);
    hasSavedCreds = credsFound;

    if (credsFound) {
      console.log(
        `🔄 Found saved WhatsApp creds & keys in RTDB (${SESSION_DB_PATH}). Restoring session...`
      );
    } else {
      console.log(
        `🆕 No saved WhatsApp creds found in RTDB (${SESSION_DB_PATH}). Generating QR code for linking...`
      );
    }

    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(
      `Using WA Web version: ${version.join('.')} (isLatest: ${isLatest})`
    );

    waSock = makeWASocket({
      version,
      printQRInTerminal: false,
      auth: state,
      markOnlineOnConnect: false,
      browser: Browsers.ubuntu('Firefox'),
      syncFullHistory: false,
      getMessage: async () => undefined,
    });

    waSock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log(
          '\n📱 Scan this QR code with your WhatsApp Business app (Linked Devices):'
        );
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'close') {
        isWhatsAppReady = false;
        isConnecting = false;

        const statusCode =
          lastDisconnect?.error instanceof Boom
            ? lastDisconnect.error.output?.statusCode
            : lastDisconnect?.error?.output?.statusCode;

        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.log(
          `Connection closed (code: ${statusCode ?? 'unknown'}), reconnecting:`,
          shouldReconnect
        );

        if (shouldReconnect) {
          const delayMs =
            statusCode === DisconnectReason.restartRequired
              ? 0
              : statusCode === 405
              ? 10000
              : 2000;
          setTimeout(() => {
            connectToWhatsApp();
          }, delayMs);
        } else {
          hasSavedCreds = false;
          console.log(
            `❌ Session logged out. Delete "${SESSION_DB_PATH}" in RTDB and redeploy to scan a new QR code.`
          );
        }
      } else if (connection === 'open') {
        hasSavedCreds = true;
        isConnecting = false;
        console.log(
          `✅ WhatsApp bot connected! Session & keys stored in RTDB at "${SESSION_DB_PATH}".`
        );
        setTimeout(() => {
          isWhatsAppReady = true;
          startNewOrdersRadarListener();
        }, 3000);
      }
    });

    // Save updated credentials and Signal/session keys to Firebase RTDB
    waSock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (err) {
        console.error('Error saving creds to RTDB:', err.message);
      }
    });

    // Silent/unmonitored notice for inbound direct replies from users
    waSock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      try {
        const incomingMsg = messages?.[0];
        if (!incomingMsg || incomingMsg.key.fromMe || !incomingMsg.message) return;

        const senderJid = incomingMsg.key.remoteJid;
        // Only reply to standard direct user JIDs (ignore groups, status broadcasts, and @lid)
        if (!senderJid || !senderJid.endsWith('@s.whatsapp.net')) return;

        await waSock.sendMessage(
          senderJid,
          {
            text: '⚠️ This is an automated notification channel. Please enter your verification code inside the app. Replies are unmonitored.',
          },
          { quoted: incomingMsg }
        );
      } catch (err) {
        console.error('Error sending auto-reply notice:', err.message);
      }
    });
  } catch (err) {
    isConnecting = false;
    console.error('Error connecting to WhatsApp:', err);
    setTimeout(() => {
      connectToWhatsApp();
    }, 5000);
  }
}

// ==========================================
// --- WHATSAPP OTP & AUTHENTICATION ROUTES ---
// ==========================================

// 1. Send OTP Route
app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber) {
      return res.status(400).json({ error: 'Phone number is required' });
    }

    const cleanNumber = cleanPhoneNumber(phoneNumber);
    const rtdb = getDatabase();

    if (!waSock || !isWhatsAppReady) {
      return res.status(503).json({
        error:
          'WhatsApp bot is still syncing. Please try again in 5 seconds.',
      });
    }

    try {
      const blacklistSnap = await rtdb
        .ref(`blacklisted_phones/${cleanNumber}`)
        .once('value');
      if (blacklistSnap.exists()) {
        return res
          .status(403)
          .json({ error: 'This phone number has been suspended.' });
      }
    } catch (ruleErr) {
      console.log('Skipping blacklist check:', ruleErr.message);
    }

    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 3 * 60 * 1000;

    await rtdb.ref(`phone_otps/${cleanNumber}`).set({
      code: otpCode,
      expiresAt: expiresAt,
    });

    const recipientJid = `${cleanNumber}@s.whatsapp.net`;

    await waSock.sendMessage(recipientJid, {
      text: `Your verification code is: *${otpCode}*\n\nValid for 3 minutes.`,
    });

    res
      .status(200)
      .json({ success: true, message: 'OTP sent successfully via WhatsApp' });
  } catch (error) {
    console.error('Error sending OTP:', error);
    res
      .status(500)
      .json({ error: 'Internal server error: ' + error.message });
  }
});

// 2. Verify OTP & Issue Firebase Custom Token Route
app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { phoneNumber, code } = req.body;
    if (!phoneNumber || !code) {
      return res
        .status(400)
        .json({ error: 'Phone number and code are required' });
    }

    const cleanNumber = cleanPhoneNumber(phoneNumber);
    const formattedPhone = `+${cleanNumber}`;
    const rtdb = getDatabase();

    const otpRef = rtdb.ref(`phone_otps/${cleanNumber}`);
    const otpSnap = await otpRef.once('value');

    if (!otpSnap.exists()) {
      return res.status(400).json({ error: 'OTP expired or not requested' });
    }

    const otpData = otpSnap.val();
    if (otpData.code !== code || Date.now() > otpData.expiresAt) {
      return res
        .status(400)
        .json({ error: 'Invalid or expired verification code' });
    }

    await otpRef.remove();

    let uid;
    try {
      const userRecord = await getAuth().getUserByPhoneNumber(formattedPhone);
      uid = userRecord.uid;

      if (userRecord.disabled) {
        return res
          .status(403)
          .json({ error: 'This account has been suspended.' });
      }
    } catch (e) {
      const newUserRecord = await getAuth().createUser({
        phoneNumber: formattedPhone,
      });
      uid = newUserRecord.uid;
    }

    const customToken = await getAuth().createCustomToken(uid);

    res.status(200).json({ success: true, customToken });
  } catch (error) {
    console.error('Error verifying OTP:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==========================================
// --- EXISTING NOTIFICATION ENDPOINTS ---
// ==========================================

app.post('/send-notification', async (req, res) => {
  const { token, title, body, data } = req.body;

  if (!token) {
    return res.status(400).json({ error: 'Missing FCM device token' });
  }

  const message = {
    token: token,
    notification: {
      title: title || 'New Update',
      body: body || '',
    },
    data: data || {},
  };

  try {
    const response = await getMessaging().send(message);
    res.status(200).json({ success: true, messageId: response });
  } catch (error) {
    console.error('Error sending FCM message:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/send-order-notification', async (req, res) => {
  try {
    const { restaurantId, orderId, customerName } = req.body;

    if (!restaurantId) {
      return res.status(400).json({ error: 'Missing restaurantId' });
    }

    const snapshot = await getDatabase()
      .ref(`restaurants/${restaurantId}/fcmToken`)
      .once('value');
    const fcmToken = snapshot.val();

    if (!fcmToken) {
      return res.status(404).json({ error: 'Restaurant FCM token not found' });
    }

    const notificationTitle = 'تم استلام طلب جديد! 🍔';
    const notificationBody = `الطلب رقم #${orderId || ''} تم وضعه من قبل  ${customerName || 'زبون'}.`;

    const message = {
      token: fcmToken,
      notification: {
        title: notificationTitle,
        body: notificationBody,
      },
      data: {
        orderId: orderId || '',
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
      },
    };

    const response = await getMessaging().send(message);

    // Admin WhatsApp CC for new order (deduplicated with RTDB listener)
    if (!orderId || !alertedNewOrders.has(orderId)) {
      if (orderId) alertedNewOrders.add(orderId);
      sendAdminOrderAlert({
        eventType: 'NEW_ORDER',
        orderId,
        restaurantId,
        customerName,
        notificationTitle,
        notificationBody,
      });
    }

    res.status(200).json({ success: true, messageId: response });
  } catch (error) {
    console.error('Error sending order notification:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/send-driver-notification', async (req, res) => {
  try {
    const { driverId, orderId, restaurantName } = req.body;

    if (!driverId) {
      return res.status(400).json({ error: 'Missing driverId' });
    }

    const snapshot = await getDatabase()
      .ref(`users/${driverId}/fcmToken`)
      .once('value');
    const fcmToken = snapshot.val();

    if (!fcmToken) {
      return res.status(404).json({ error: 'Driver FCM token not found' });
    }

    const message = {
      token: fcmToken,
      notification: {
        title: 'لديك مهمة جديدة! 🚚',
        body: `لديك طلب في  ${restaurantName || 'مطعم'}.`,
      },
      data: {
        orderId: orderId || '',
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
      },
    };

    const response = await getMessaging().send(message);
    res.status(200).json({ success: true, messageId: response });
  } catch (error) {
    console.error('Error sending driver notification:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/send-customer-notification', async (req, res) => {
  try {
    const { customerId, orderId, reason } = req.body;

    if (!customerId) {
      return res.status(400).json({ error: 'Missing customerId' });
    }

    const snapshot = await getDatabase()
      .ref(`users/${customerId}/fcmToken`)
      .once('value');
    const fcmToken = snapshot.val();

    if (!fcmToken) {
      return res.status(404).json({ error: 'Customer FCM token not found' });
    }

    const message = {
      token: fcmToken,
      notification: {
        title: 'تم إلغاء الطلب ❌',
        body: `عذراً، تم إلغاء طلبك رقم #${orderId || ''}. السبب: ${reason || 'غير متوفر'}`,
      },
      data: {
        orderId: orderId || '',
        reason: reason || '',
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
      },
    };

    const response = await getMessaging().send(message);

    // Admin WhatsApp CC for restaurant-initiated cancellation
    sendAdminOrderAlert({
      eventType: 'CANCELLED_BY_RESTAURANT',
      orderId,
      customerId,
      reason,
    });

    res.status(200).json({ success: true, messageId: response });
  } catch (error) {
    console.error('Error sending customer notification:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/send-restaurant-cancellation-notification', async (req, res) => {
  try {
    const { restaurantId, orderId, customerName, reason } = req.body;

    if (!restaurantId) {
      return res.status(400).json({ error: 'Missing restaurantId' });
    }

    const snapshot = await getDatabase()
      .ref(`restaurants/${restaurantId}/fcmToken`)
      .once('value');
    const fcmToken = snapshot.val();

    if (!fcmToken) {
      return res.status(404).json({ error: 'Restaurant FCM token not found' });
    }

    const message = {
      token: fcmToken,
      notification: {
        title: 'تم إلغاء الطلب من قبل الزبون ❌',
        body: `الزبون ${customerName || 'الزبون'} قام بإلغاء الطلب رقم #${orderId || ''}. السبب: ${reason || 'غير متوفر'}`,
      },
      data: {
        orderId: orderId || '',
        reason: reason || '',
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
      },
    };

    const response = await getMessaging().send(message);

    // Admin WhatsApp CC for customer-initiated cancellation
    sendAdminOrderAlert({
      eventType: 'CANCELLED_BY_CUSTOMER',
      orderId,
      restaurantId,
      customerName,
      reason,
    });

    res.status(200).json({ success: true, messageId: response });
  } catch (error) {
    console.error('Error sending restaurant cancellation notification:', error);
    res.status(500).json({ error: error.message });
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server is running on port ${PORT}`);
  connectToWhatsApp();
});
