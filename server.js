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
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion,
  Browsers,
} = require('@whiskeysockets/baileys');
const qrcodeTerminal = require('qrcode-terminal');
const { Boom } = require('@hapi/boom');
const cors = require('cors');
const crypto = require('crypto');
const pino = require('pino');

// Keep Baileys logs quiet by default. Set BAILEYS_LOG_LEVEL=debug temporarily
// in Render when collecting diagnostics. Debug logs can contain phone/JID
// metadata, so do not leave debug logging enabled longer than necessary.
const baileysLogger = pino({
  level: process.env.BAILEYS_LOG_LEVEL || 'warn',
});

const requiredFirebaseEnv = [
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
];

const missingFirebaseEnv = requiredFirebaseEnv.filter(
  (name) => !process.env[name]
);

if (missingFirebaseEnv.length) {
  throw new Error(
    `Missing required Firebase environment variables: ${missingFirebaseEnv.join(', ')}`
  );
}

let qrcodePng = null;

try {
  qrcodePng = require('qrcode');
} catch (_) {
  // Optional: install 'qrcode' package to also view QR as PNG at GET /qr
}

const app = express();

app.use(express.json({ limit: '1mb' }));
app.use(cors());

// Initialize Firebase Admin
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

// Use a new default path so old/corrupt auth data is not silently reused.
// You can override this in Render with WHATSAPP_SESSION_PATH.
const SESSION_DB_PATH =
  process.env.WHATSAPP_SESSION_PATH || 'tikram_whatsapp_session_v3';

let waSock;
let isWhatsAppReady = false;
let isConnecting = false;
let latestQrString = null;

// Normalize phone numbers
const cleanPhoneNumber = (phone) => {
  const digits = String(phone ?? '').replace(/[^0-9]/g, '');

  if (/^09\d{8}$/.test(digits)) {
    return `963${digits.slice(1)}`;
  }

  return digits;
};

// Encode Firebase database path keys. Firebase does not allow several
// characters in path segments, so encode BOTH the category and the key ID.
const encodePathKey = (key) =>
  `p_${Buffer.from(String(key ?? ''), 'utf8').toString('base64url')}`;

// ==========================================
// FIREBASE AUTH STATE ADAPTER FOR BAILEYS
// ==========================================
//
// Firebase may contain either legacy nested objects or JSON strings.
// Parse both formats without renaming Baileys fields, preserving
// Buffer/Uint8Array data and protobuf-shaped objects.

async function useFirebaseAuthState(dbPath = SESSION_DB_PATH) {
  const db = getDatabase();
  const ref = db.ref(dbPath);

  // Accept both formats already present in Firebase:
  // 1) JSON strings written by the newer adapter.
  // 2) Plain objects written by the earlier adapter.
  // Round-tripping object records through BufferJSON.reviver restores
  // BufferJSON-encoded Buffer values just like parsing a JSON string.
  const parseAuthValue = (raw, label) => {
    if (raw === null || raw === undefined) return null;

    let parsed;

    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new Error(
          `Invalid JSON in WhatsApp auth data at ${label}: ${error.message}`
        );
      }
    } else if (typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw;
    } else {
      throw new Error(
        `Unsupported WhatsApp auth value at ${label}; ` +
        `expected a JSON string or object, received ${typeof raw}.`
      );
    }

    return JSON.parse(JSON.stringify(parsed), BufferJSON.reviver);
  };

  const stringifyAuthValue = (value) =>
    JSON.stringify(value, BufferJSON.replacer);

  // Load credentials. A missing value means this is a fresh session.
  const credsRaw = (await ref.child('creds').once('value')).val();
  const creds = credsRaw == null
    ? initAuthCreds()
    : parseAuthValue(credsRaw, `${dbPath}/creds`);

  // Serialize writes so rapid creds.update events cannot finish out of order.
  let credsWriteQueue = Promise.resolve();

  const saveCreds = () => {
    const serialized = stringifyAuthValue(creds);
    credsWriteQueue = credsWriteQueue
      .catch((err) => {
        console.error('Previous WhatsApp credentials write failed:', err);
      })
      .then(() => ref.child('creds').set(serialized));

    return credsWriteQueue;
  };

  const keys = {
    get: async (type, ids) => {
      const result = {};

      await Promise.all(ids.map(async (id) => {
        const keyRef = ref
          .child('keys')
          .child(encodePathKey(type))
          .child(encodePathKey(id));

        const raw = (await keyRef.once('value')).val();
        if (raw == null) return;

        const value = parseAuthValue(
          raw,
          `${dbPath}/keys/${type}/${id}`
        );

        result[id] = type === 'app-state-sync-key'
          ? proto.Message.AppStateSyncKeyData.fromObject(value)
          : value;
      }));

      return result;
    },

    set: async (data) => {
      const writes = [];

      for (const [category, categoryValues] of Object.entries(data || {})) {
        for (const [id, value] of Object.entries(categoryValues || {})) {
          const keyRef = ref
            .child('keys')
            .child(encodePathKey(category))
            .child(encodePathKey(id));

          if (value === null || value === undefined) {
            writes.push(keyRef.remove());
          } else {
            // Store one JSON string per key record. This avoids Firebase
            // interpreting nested Baileys object fields as database paths.
            writes.push(keyRef.set(stringifyAuthValue(value)));
          }
        }
      }

      await Promise.all(writes);
    },
  };

  return {
    state: { creds, keys },
    saveCreds,
  };
}

// ==========================================
// KEEP-ALIVE, STATUS & QR ENDPOINTS
// ==========================================

app.get('/', (req, res) => {
  res.status(200).json({
    status: 'online',
    service: 'WhatsApp OTP & Notification Backend',
    whatsappReady: isWhatsAppReady,
    hasPendingQr: Boolean(latestQrString),
    sessionPath: SESSION_DB_PATH,
    timestamp: new Date().toISOString(),
  });
});

app.get('/qr', async (req, res) => {
  if (isWhatsAppReady) {
    return res
      .status(200)
      .send('<h2>WhatsApp is already connected and ready.</h2>');
  }

  if (!latestQrString) {
    return res
      .status(404)
      .send(
        '<h2>No active QR code right now. Check server logs or wait for Baileys to emit a new QR.</h2>'
      );
  }

  if (qrcodePng) {
    try {
      const pngBuffer = await qrcodePng.toBuffer(latestQrString, {
        width: 320,
      });

      res.setHeader('Content-Type', 'image/png');
      return res.send(pngBuffer);
    } catch (err) {
      return res.status(500).send(`Error rendering QR image: ${err.message}`);
    }
  }

  return res.status(200).json({
    message:
      'Install "qrcode" npm package to view PNG, or scan ASCII QR in logs.',
    qr: latestQrString,
  });
});

// ==========================================
// WHATSAPP CONNECTION
// ==========================================

async function connectToWhatsApp() {
  if (isConnecting || (waSock && isWhatsAppReady)) {
    return;
  }

  isConnecting = true;
  isWhatsAppReady = false;

  try {
    const { state, saveCreds } =
      await useFirebaseAuthState(SESSION_DB_PATH);

    // Resolve the live WhatsApp Web revision when possible. The live endpoint
    // can temporarily rate-limit requests (HTTP 429), so do not make a
    // temporary lookup failure prevent the entire WhatsApp socket from
    // starting. This fallback is the last known-good live version recorded
    // by this project on 2026-12-11 (Render log: isLatest: true).
    const lastKnownGoodWaWebVersion = [2, 3000, 1058448691];
    let waWebVersion = lastKnownGoodWaWebVersion;
    let versionSource = 'last-known-good fallback';

    try {
      const versionResult = await fetchLatestWaWebVersion();

      if (
        versionResult?.isLatest === true &&
        Array.isArray(versionResult.version) &&
        versionResult.version.length === 3 &&
        versionResult.version.every(Number.isInteger)
      ) {
        waWebVersion = versionResult.version;
        versionSource = 'live WhatsApp Web lookup';
      } else {
        const reason = versionResult?.error?.message ||
          'lookup returned no verified latest version';
        console.warn(
          `Live WhatsApp Web version lookup unavailable (${reason}); using last known-good version ${waWebVersion.join('.')}.`
        );
      }
    } catch (versionError) {
      const reason = versionError?.message || String(versionError);
      console.warn(
        `Live WhatsApp Web version lookup failed (${reason}); using last known-good version ${waWebVersion.join('.')}.`
      );
    }

    console.log(
      `Using WhatsApp Web version: ${waWebVersion.join('.')} (source: ${versionSource})`
    );

    const socket = makeWASocket({
      version: waWebVersion,
      logger: baileysLogger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      markOnlineOnConnect: false,
      browser: Browsers.ubuntu('Firefox'),
      syncFullHistory: false,
    });

    waSock = socket;

    socket.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        latestQrString = qr;

        console.log(
          '\n📱 Scan this QR with WhatsApp Business > Linked devices:'
        );

        qrcodeTerminal.generate(qr, { small: true });
      }

      if (connection === 'close') {
        if (waSock === socket) {
          waSock = null;
          isWhatsAppReady = false;
          isConnecting = false;
        }

        const statusCode =
          lastDisconnect?.error instanceof Boom
            ? lastDisconnect.error.output?.statusCode
            : lastDisconnect?.error?.output?.statusCode;

        const shouldReconnect =
          statusCode !== DisconnectReason.loggedOut;

        console.log(
          `WhatsApp connection closed (code: ${statusCode ?? 'unknown'}), reconnecting: ${shouldReconnect}`
        );

        if (shouldReconnect) {
          const delayMs =
            statusCode === DisconnectReason.restartRequired
              ? 1000
              : statusCode === 405
                ? 10000
                : 5000;

          setTimeout(() => {
            connectToWhatsApp().catch((err) =>
              console.error('WhatsApp reconnect failed:', err)
            );
          }, delayMs);
        } else {
          latestQrString = null;

          console.error(
            `WhatsApp logged out. Delete "${SESSION_DB_PATH}" in Firebase RTDB and restart to pair again.`
          );
        }
      } else if (connection === 'open') {
        latestQrString = null;
        isConnecting = false;
        isWhatsAppReady = true;

        console.log(
          `✅ WhatsApp connected. Session stored at "${SESSION_DB_PATH}".`
        );
      }
    });

    socket.ev.on('creds.update', () => {
      saveCreds().catch((err) =>
        console.error('Failed to persist WhatsApp credentials:', err)
      );
    });

    socket.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') {
        return;
      }

      for (const incomingMsg of messages || []) {
        if (!incomingMsg?.key?.fromMe && incomingMsg?.message) {
          try {
            await socket.sendMessage(
              incomingMsg.key.remoteJid,
              {
                text: '⚠️ This is an automated notification channel. Please enter your verification code inside the app. Replies are unmonitored.',
              },
              { quoted: incomingMsg }
            );
          } catch (err) {
            console.error(
              'Could not send automated WhatsApp reply:',
              err
            );
          }
        }
      }
    });
  } catch (err) {
    isConnecting = false;
    waSock = null;
    isWhatsAppReady = false;

    console.error('Error initializing WhatsApp socket:', err);

    setTimeout(() => {
      connectToWhatsApp().catch((retryErr) =>
        console.error('WhatsApp initialization retry failed:', retryErr)
      );
    }, 10000);
  }
}

// ==========================================
// WHATSAPP OTP & AUTHENTICATION ROUTES
// ==========================================

// Send OTP
app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const { phoneNumber } = req.body || {};

    if (!phoneNumber) {
      return res.status(400).json({
        error: 'Phone number is required',
      });
    }

    const cleanNumber = cleanPhoneNumber(phoneNumber);

    if (!/^\d{8,15}$/.test(cleanNumber)) {
      return res.status(400).json({
        error:
          'Invalid phone number. Use international format, for example +9639xxxxxxxx.',
      });
    }

    if (!waSock || !isWhatsAppReady) {
      return res.status(503).json({
        error: 'WhatsApp is not connected yet. Please try again shortly.',
      });
    }

    const rtdb = getDatabase();

    try {
      const blacklistSnap = await rtdb
        .ref(`blacklisted_phones/${cleanNumber}`)
        .once('value');

      if (blacklistSnap.exists()) {
        return res.status(403).json({
          error: 'This phone number has been suspended.',
        });
      }
    } catch (ruleErr) {
      console.error('Blacklist lookup failed:', ruleErr);

      return res.status(503).json({
        error: 'Unable to validate this phone number right now.',
      });
    }

    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = Date.now() + 3 * 60 * 1000;

    const otpRef = rtdb.ref(`phone_otps/${cleanNumber}`);

    // Keep the OTP record for diagnostics, but do not allow verification
    // until WhatsApp delivery has been confirmed.
    await otpRef.set({
      code: otpCode,
      expiresAt,
      attempts: 0,
      createdAt: Date.now(),
      deliveryStatus: 'pending',
    });

    try {
      // Resolve the WhatsApp JID first instead of assuming every number
      // uses the @s.whatsapp.net address format.
      const recipientNumber = cleanNumber.replace(/\D/g, '');

      console.log('Checking WhatsApp recipient...');

      const [recipient] = await waSock.onWhatsApp(recipientNumber);

      console.log('Recipient lookup:', {
        exists: recipient?.exists,
        hasJid: Boolean(recipient?.jid),
      });

      if (!recipient?.exists || !recipient?.jid) {
        throw new Error('Recipient is not registered on WhatsApp');
      }

      await waSock.sendMessage(
        recipient.jid,
        {
          text: `Your verification code is: *${otpCode}*\n\nValid for 3 minutes. Do not share this code with anyone.`,
        }
      );
    } catch (sendError) {
      // Preserve the OTP record so we can inspect the failed attempt in RTDB.
      // Verification rejects records unless deliveryStatus is exactly 'sent'.
      await otpRef.update({
        // Do not retain the actual verification secret after a failed send.
        code: null,
        deliveryStatus: 'failed',
        deliveryFailedAt: Date.now(),
        deliveryError: {
          name: String(sendError?.name || 'Error'),
          message: String(sendError?.message || 'WhatsApp delivery failed'),
          statusCode: sendError?.output?.statusCode || sendError?.data?.statusCode || null,
        },
      }).catch((dbError) => {
        console.error('Could not mark OTP delivery as failed:', dbError?.message);
      });

      console.error('WhatsApp OTP delivery failed:', {
        name: sendError?.name,
        message: sendError?.message,
        data: sendError?.data,
        statusCode: sendError?.output?.statusCode,
        stack: sendError?.stack,
      });

      return res.status(502).json({
        error:
          'WhatsApp could not deliver the verification code. The failed attempt was retained for diagnostics; request a new code.',
      });
    }

    // Mark it usable only after Baileys confirms the send operation.
    await otpRef.update({
      deliveryStatus: 'sent',
      sentAt: Date.now(),
      deliveryError: null,
      deliveryFailedAt: null,
    });

    return res.status(200).json({
      success: true,
      message: 'OTP sent successfully via WhatsApp',
    });
  } catch (error) {
    console.error('Error sending OTP:', error);

    return res.status(500).json({
      error: 'Unable to send verification code.',
    });
  }
});

// Verify OTP and issue Firebase custom token
app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { phoneNumber, code } = req.body || {};

    if (!phoneNumber || code === undefined || code === null) {
      return res.status(400).json({
        error: 'Phone number and code are required',
      });
    }

    const cleanNumber = cleanPhoneNumber(phoneNumber);
    const submittedCode = String(code).trim();

    if (
      !/^\d{8,15}$/.test(cleanNumber) ||
      !/^\d{6}$/.test(submittedCode)
    ) {
      return res.status(400).json({
        error: 'Invalid phone number or code.',
      });
    }

    const formattedPhone = `+${cleanNumber}`;

    const otpRef = getDatabase().ref(`phone_otps/${cleanNumber}`);

    let verificationResult = 'missing';

    const transaction = await otpRef.transaction((current) => {
      if (!current) {
        verificationResult = 'missing';
        return;
      }

      if (Date.now() > Number(current.expiresAt || 0)) {
        verificationResult = 'expired';
        return null;
      }

      // Never accept a code whose WhatsApp delivery was not confirmed.
      if (current.deliveryStatus !== 'sent') {
        verificationResult = current.deliveryStatus === 'failed'
          ? 'delivery_failed'
          : 'delivery_pending';
        return; // abort without deleting the diagnostic record
      }

      const attempts = Number(current.attempts || 0);

      if (attempts >= 5) {
        verificationResult = 'locked';
        return null;
      }

      if (String(current.code) !== submittedCode) {
        verificationResult = 'invalid';

        return {
          ...current,
          attempts: attempts + 1,
        };
      }

      verificationResult = 'valid';
      return null;
    });

    if (
      !transaction.committed &&
      verificationResult === 'missing'
    ) {
      return res.status(400).json({
        error: 'OTP expired or not requested.',
      });
    }

    if (verificationResult === 'expired') {
      return res.status(400).json({
        error: 'Verification code has expired.',
      });
    }

    if (verificationResult === 'delivery_failed') {
      return res.status(400).json({
        error: 'WhatsApp did not deliver this code. Please request a new code.',
      });
    }

    if (verificationResult === 'delivery_pending') {
      return res.status(409).json({
        error: 'WhatsApp delivery is not confirmed yet. Please wait or request a new code.',
      });
    }

    if (verificationResult === 'locked') {
      return res.status(429).json({
        error:
          'Too many incorrect attempts. Request a new verification code.',
      });
    }

    if (
      verificationResult === 'invalid' ||
      !transaction.committed
    ) {
      return res.status(400).json({
        error: 'Invalid verification code.',
      });
    }

    const auth = getAuth();
    let userRecord;

    try {
      userRecord = await auth.getUserByPhoneNumber(formattedPhone);
    } catch (error) {
      if (error.code !== 'auth/user-not-found') {
        throw error;
      }

      userRecord = await auth.createUser({
        phoneNumber: formattedPhone,
      });
    }

    if (userRecord.disabled) {
      return res.status(403).json({
        error: 'This account has been suspended.',
      });
    }

    const customToken = await auth.createCustomToken(userRecord.uid);

    return res.status(200).json({
      success: true,
      customToken,
    });
  } catch (error) {
    console.error('Error verifying OTP:', error);

    return res.status(500).json({
      error: 'Unable to verify code right now.',
    });
  }
});

// ==========================================
// NOTIFICATION ENDPOINTS
// ==========================================

app.post('/send-notification', async (req, res) => {
  const { token, title, body, data } = req.body;

  if (!token) {
    return res.status(400).json({
      error: 'Missing FCM device token',
    });
  }

  const message = {
    token: token,

    notification: {
      title: title || 'New Update',
      body: body || '',
    },

    data: Object.fromEntries(
      Object.entries(data || {}).map(([key, value]) => [
        key,
        String(value),
      ])
    ),
  };

  try {
    const response = await getMessaging().send(message);

    res.status(200).json({
      success: true,
      messageId: response,
    });
  } catch (error) {
    console.error('Error sending FCM message:', error);

    res.status(500).json({
      error: error.message,
    });
  }
});

app.post('/send-order-notification', async (req, res) => {
  try {
    const { restaurantId, orderId, customerName } = req.body;

    if (!restaurantId) {
      return res.status(400).json({
        error: 'Missing restaurantId',
      });
    }

    const snapshot = await getDatabase()
      .ref(`restaurants/${restaurantId}/fcmToken`)
      .once('value');

    const fcmToken = snapshot.val();

    if (!fcmToken) {
      return res.status(404).json({
        error: 'Restaurant FCM token not found',
      });
    }

    const message = {
      token: fcmToken,

      notification: {
        title: 'تم استلام طلب جديد! 🍔',
        body: `الطلب رقم #${orderId || ''} تم وضعه من قبل  ${customerName || 'زبون'}.`,
      },

      data: {
        orderId: orderId || '',
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
      },
    };

    const response = await getMessaging().send(message);

    res.status(200).json({
      success: true,
      messageId: response,
    });
  } catch (error) {
    console.error('Error sending order notification:', error);

    res.status(500).json({
      error: error.message,
    });
  }
});

app.post('/send-driver-notification', async (req, res) => {
  try {
    const { driverId, orderId, restaurantName } = req.body;

    if (!driverId) {
      return res.status(400).json({
        error: 'Missing driverId',
      });
    }

    const snapshot = await getDatabase()
      .ref(`users/${driverId}/fcmToken`)
      .once('value');

    const fcmToken = snapshot.val();

    if (!fcmToken) {
      return res.status(404).json({
        error: 'Driver FCM token not found',
      });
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

    res.status(200).json({
      success: true,
      messageId: response,
    });
  } catch (error) {
    console.error('Error sending driver notification:', error);

    res.status(500).json({
      error: error.message,
    });
  }
});

app.post('/send-customer-notification', async (req, res) => {
  try {
    const { customerId, orderId, reason } = req.body;

    if (!customerId) {
      return res.status(400).json({
        error: 'Missing customerId',
      });
    }

    const snapshot = await getDatabase()
      .ref(`users/${customerId}/fcmToken`)
      .once('value');

    const fcmToken = snapshot.val();

    if (!fcmToken) {
      return res.status(404).json({
        error: 'Customer FCM token not found',
      });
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

    res.status(200).json({
      success: true,
      messageId: response,
    });
  } catch (error) {
    console.error('Error sending customer notification:', error);

    res.status(500).json({
      error: error.message,
    });
  }
});

app.post(
  '/send-restaurant-cancellation-notification',
  async (req, res) => {
    try {
      const {
        restaurantId,
        orderId,
        customerName,
        reason,
      } = req.body;

      if (!restaurantId) {
        return res.status(400).json({
          error: 'Missing restaurantId',
        });
      }

      const snapshot = await getDatabase()
        .ref(`restaurants/${restaurantId}/fcmToken`)
        .once('value');

      const fcmToken = snapshot.val();

      if (!fcmToken) {
        return res.status(404).json({
          error: 'Restaurant FCM token not found',
        });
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

      res.status(200).json({
        success: true,
        messageId: response,
      });
    } catch (error) {
      console.error(
        'Error sending restaurant cancellation notification:',
        error
      );

      res.status(500).json({
        error: error.message,
      });
    }
  }
);

// ==========================================
// 404 AND ERROR HANDLERS
// ==========================================

app.use((req, res) => {
  res.status(404).json({
    error: 'Endpoint not found',
  });
});

app.use((err, req, res, next) => {
  console.error('Unhandled HTTP error:', err);

  if (res.headersSent) {
    return next(err);
  }

  res.status(err.status || 500).json({
    error:
      err.status === 400
        ? 'Invalid JSON request body.'
        : 'Internal server error.',
  });
});

// ==========================================
// START SERVER
// ==========================================

const PORT = process.env.PORT || 10000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server is running on port ${PORT}`);
  console.log(`WhatsApp Firebase session path: ${SESSION_DB_PATH}`);
  console.log(`Baileys log level: ${baileysLogger.level}`);
  connectToWhatsApp();
});
