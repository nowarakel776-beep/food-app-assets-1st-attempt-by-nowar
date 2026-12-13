const express = require('express');
const { initializeApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const { getDatabase } = require('firebase-admin/database');
const { getAuth } = require('firebase-admin/auth');
const { default: makeWASocket, DisconnectReason, initAuthCreds, BufferJSON, proto, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const qrcodeTerminal = require('qrcode-terminal'); 
const QRCodeImage = require('qrcode');
const { Boom } = require('@hapi/boom');
const cors = require('cors');

const app = express();
app.use(express.json());
app.use(cors());

// Global state variables for QR tracking
let currentQrCode = null;
let currentQrImageData = null;

// Clean and handle sensitive string tokens safely across environment bounds
const parsePrivateKey = (key) => {
  if (!key) return undefined;
  if (!key.includes('-----BEGIN PRIVATE KEY-----')) {
    try {
      return Buffer.from(key, 'base64').toString('utf8');
    } catch (e) {
      console.error('Failed decoding base64 private key string:', e.message);
    }
  }
  return key.replace(/\\n/g, '\n').replace(/\n/g, '\n');
};

// Initialize Firebase Admin SDK
initializeApp({
  credential: cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: parsePrivateKey(process.env.FIREBASE_PRIVATE_KEY),
  }),
  databaseURL: "https://foodiehub-5919d-default-rtdb.firebaseio.com/"
});

let waSock;
let isWhatsAppReady = false;

// Helper to escape characters that Firebase Realtime Database rejects (., $, #, [, ])
const sanitizeKey = (key) => {
  if (typeof key !== 'string') return key;
  return key
    .replace(/\./g, '_dot_')
    .replace(/\#/g, '_hash_')
    .replace(/\$/g, '_dollar_')
    .replace(/\[/g, '_open_')
    .replace(/\]/g, '_close_');
};

// Helper to restore keys back to their original form when loading them into Baileys
const desanitizeKey = (key) => {
  if (typeof key !== 'string') return key;
  return key
    .replace(/_dot_/g, '.')
    .replace(/_hash_/g, '#')
    .replace(/_dollar_/g, '$')
    .replace(/_open_/g, '[')
    .replace(/_close_/g, ']');
};

// Firebase Authentication State Mapping Adapter with integrated safe path conversion
async function useFirebaseAuthState(dbPath = 'whatsapp_auth_session') {
  const db = getDatabase();
  const ref = db.ref(dbPath);

  const snapshot = await ref.once('value');
  const data = snapshot.val() || {};

  let creds = data.creds ? JSON.parse(JSON.stringify(data.creds), BufferJSON.reviver) : initAuthCreds();

  const saveCreds = async () => {
    const serializedCreds = JSON.parse(JSON.stringify(creds, BufferJSON.replacer));
    await ref.child('creds').set(serializedCreds);
  };

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const cleanType = sanitizeKey(type);
          const dataSnap = await ref.child('keys').child(cleanType).once('value');
          const allKeys = dataSnap.val() || {};
          const obj = {};
          for (const id of ids) {
            const cleanId = sanitizeKey(id);
            let value = allKeys[cleanId];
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
            const cleanCategory = sanitizeKey(category);
            for (const id of Object.keys(data[category])) {
              const cleanId = sanitizeKey(id);
              const value = data[category][id];
              const path = ref.child('keys').child(cleanCategory).child(cleanId);
              if (value) {
                tasks.push(path.set(JSON.parse(JSON.stringify(value, BufferJSON.replacer))));
              } else {
                tasks.push(path.remove());
              }
            }
          }
          await Promise.all(tasks);
        }
      }
    },
    saveCreds
  };
}

// Global server system uptime health check route
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'online',
    service: 'Tikram WhatsApp OTP & Notification Backend',
    whatsappReady: isWhatsAppReady,
    timestamp: new Date().toISOString()
  });
});

// Web visual gateway built explicitly for headless hosting environments like Render
app.get('/qrcode', (req, res) => {
  if (isWhatsAppReady) {
    return res.send('<h1>✅ WhatsApp connected successfully!</h1>');
  }
  if (!currentQrImageData) {
    return res.send('<h1>⏳ Waiting for QR code... Refreshing in a few seconds.</h1><script>setTimeout(() => { location.reload(); }, 5000);</script>');
  }
  
  res.send(`
    <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; font-family: Arial, sans-serif;">
      <h2>Scan this QR code with WhatsApp</h2>
      <img src="${currentQrImageData}" style="border: 1px solid #ccc; padding: 10px; border-radius: 8px; box-shadow: 0 4px 6px rgba(0,0,0,0.1);" />
      <p style="color: #666; margin-top: 15px;">This page reloads automatically every 5 seconds if a new code is generated.</p>
    </div>
    <script>
      setTimeout(() => { location.reload(); }, 5000);
    </script>
  `);
});

// Initialize Socket Connection Pipeline
async function connectToWhatsApp() {
  isWhatsAppReady = false;
  const { state, saveCreds } = await useFirebaseAuthState('tikram_whatsapp_session');

  let version = [2, 3000, 1015901307]; 
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
    console.log(`Fetched latest WhatsApp Web version: v${version.join('.')}`);
  } catch (err) {
    console.log('Failed to fetch latest web version, utilizing fallback stack:', err.message);
  }

  waSock = makeWASocket({
    auth: state,
    version, 
    markOnlineOnConnect: false,
    browser: ['Ubuntu', 'Chrome', '20.0.04'] 
  });

  waSock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      currentQrCode = qr;
      console.log('=== NEW QR CODE RECEIVED ===');
      
      qrcodeTerminal.generate(qr, { small: true });

      try {
        currentQrImageData = await QRCodeImage.toDataURL(qr);
      } catch (err) {
        console.error('Failed to generate Base64 QR Image:', err);
      }
    }

    if (connection === 'close') {
      isWhatsAppReady = false;
      currentQrCode = null;
      currentQrImageData = null;
      const shouldReconnect = (lastDisconnect?.error instanceof Boom)?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log('Connection closed, reconnecting:', shouldReconnect);
      if (shouldReconnect) {
        connectToWhatsApp();
      }
    } else if (connection === 'open') {
      console.log('✅ WhatsApp bot connected successfully!');
      currentQrCode = null;
      currentQrImageData = null;
      setTimeout(() => {
        isWhatsAppReady = true;
      }, 3000);
    }
  });

  waSock.ev.on('creds.update', saveCreds);

  waSock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type === 'notify') {
      const incomingMsg = messages[0];
      if (!incomingMsg.key.fromMe && incomingMsg.message) {
        const senderJid = incomingMsg.key.remoteJid;
        await waSock.sendMessage(senderJid, { 
          text: "⚠️ This is an automated notification channel. Please enter your verification code inside the app. Replies are unmonitored." 
        }, { quoted: incomingMsg });
      }
    }
  });
}

const cleanPhoneNumber = (phone) => {
  const digits = String(phone ?? '').replace(/[^0-9]/g, '');
  if (/^09\d{8}$/.test(digits)) {
    return `963${digits.slice(1)}`;
  }
  return digits;
};

// ==========================================
// --- WHATSAPP OTP ROUTES ---
// ==========================================
app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber) return res.status(400).json({ error: 'Phone number is required' });

    const cleanNumber = cleanPhoneNumber(phoneNumber);
    const rtdb = getDatabase();

    if (!waSock || !isWhatsAppReady) {
      return res.status(503).json({ error: 'WhatsApp bot is still syncing. Please try again in 5 seconds.' });
    }

    try {
      const blacklistSnap = await rtdb.ref(`blacklisted_phones/${cleanNumber}`).once('value');
      if (blacklistSnap.exists()) {
        return res.status(403).json({ error: 'This phone number has been suspended.' });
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
      text: `Your verification code is: *${otpCode}*\n\nValid for 3 minutes.` 
    });

    res.status(200).json({ success: true, message: 'OTP sent successfully via WhatsApp' });
  } catch (error) {
    console.error('Error sending OTP:', error);
    res.status(500).json({ error: 'Internal server error: ' + error.message });
  }
});

app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { phoneNumber, code } = req.body;
    if (!phoneNumber || !code) return res.status(400).json({ error: 'Phone number and code are required' });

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
      return res.status(400).json({ error: 'Invalid or expired verification code' });
    }

    await otpRef.remove();

    let uid;
    try {
      const userRecord = await getAuth().getUserByPhoneNumber(formattedPhone);
      uid = userRecord.uid;
      
      if (userRecord.disabled) {
        return res.status(403).json({ error: 'This account has been suspended.' });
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
// --- FCM NOTIFICATION ENDPOINTS ---
// ==========================================
app.post('/send-notification', async (req, res) => {
  const { token, title, body, data } = req.body;
  if (!token) return res.status(400).json({ error: 'Missing FCM device token' });

  const message = {
    token: token,
    notification: { title: title || 'New Update', body: body || '' },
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
    if (!restaurantId) return res.status(400).json({ error: 'Missing restaurantId' });

    const snapshot = await getDatabase().ref(`restaurants/${restaurantId}/fcmToken`).once('value');
    const fcmToken = snapshot.val();
    if (!fcmToken) return res.status(404).json({ error: 'Restaurant FCM token not found' });

    const message = {
      token: fcmToken,
      notification: {
        title: 'تم استلام طلب جديد! 🍔',
        body: `الطلب رقم #${orderId || ''} تم وضعه من قبل ${customerName || 'زبون'}.`,
      },
      data: { orderId: orderId || '', click_action: 'FLUTTER_NOTIFICATION_CLICK' },
    };

    const response = await getMessaging().send(message);
    res.status(200).json({ success: true, messageId: response });
  } catch (error) {
    console.error('Error sending order notification:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/send-driver-notification', async (req, res) => {
  try {
    const { driverId, orderId, restaurantName } = req.body;
    if (!driverId) return res.status(400).json({ error: 'Missing driverId' });

    const snapshot = await getDatabase().ref(`users/${driverId}/fcmToken`).once('value');
    const fcmToken = snapshot.val();
    if (!fcmToken) return res.status(404).json({ error: 'Driver FCM token not found' });

    const message = {
      token: fcmToken,
      notification: {
        title: 'لديك مهمة جديدة! 🚚',
        body: `لديك طلب في ${restaurantName || 'مطعم'}.`,
      },
      data: { orderId: orderId || '', click_action: 'FLUTTER_NOTIFICATION_CLICK' },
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
    if (!customerId) return res.status(400).json({ error: 'Missing customerId' });

    const snapshot = await getDatabase().ref(`users/${customerId}/fcmToken`).once('value');
    const fcmToken = snapshot.val();
    if (!fcmToken) return res.status(404).json({ error: 'Customer FCM token not found' });

    const message = {
      token: fcmToken,
      notification: {
        title: 'تم إلغاء الطلب ❌',
        body: `عذراً، تم إلغاء طلبك رقم #${orderId || ''}. السبب: ${reason || 'غير متوفر'}`,
      },
      data: { orderId: orderId || '', reason: reason || '', click_action: 'FLUTTER_NOTIFICATION_CLICK' },
    };

    const response = await getMessaging().send(message);
    res.status(200).json({ success: true, messageId: response });
  } catch (error) {
    console.error('Error sending customer notification:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/send-restaurant-cancellation-notification', async (req, res) => {
  try {
    const { restaurantId, orderId, customerName, reason } = req.body;
    if (!restaurantId) return res.status(400).json({ error: 'Missing restaurantId' });

    const snapshot = await getDatabase().ref(`restaurants/${restaurantId}/fcmToken`).once('value');
    const fcmToken = snapshot.val();
    if (!fcmToken) return res.status(404).json({ error: 'Restaurant FCM token not found' });

    const message = {
      token: fcmToken,
      notification: {
        title: 'تم إلغاء الطلب من قبل الزبون ❌',
        body: `الزبون ${customerName || 'الزبون'} قام بإلغاء الطلب رقم #${orderId || ''}. السبب: ${reason || 'غير متوفر'}`,
      },
      data: { orderId: orderId || '', reason: reason || '', click_action: 'FLUTTER_NOTIFICATION_CLICK' },
    };

    const response = await getMessaging().send(message);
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
