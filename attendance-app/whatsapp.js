const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');

// Silent logger without external pino dependency (prevents Node.js diagnostics_channel incompatibility in Electron)
const silentLogger = {
  level: 'silent',
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => silentLogger
};

require('dotenv').config();

const INSTITUTE_NAME = process.env.INSTITUTE_NAME || 'DOT-CMC Computer Center';
const SIMULATE = process.env.SIMULATE_WHATSAPP === 'true';

// Determine persistent auth credentials directory
let authDir;
try {
  const { app } = require('electron');
  if (app && app.getPath) {
    authDir = path.join(app.getPath('userData'), 'whatsapp-auth');
  } else {
    authDir = path.resolve(__dirname, 'whatsapp-auth');
  }
} catch (e) {
  authDir = path.resolve(__dirname, 'whatsapp-auth');
}

if (!fs.existsSync(authDir)) {
  fs.mkdirSync(authDir, { recursive: true });
}

let sock = null;
let currentQRDataUrl = null;
let currentStatus = 'INITIALIZING'; // INITIALIZING, qr_ready, authenticated, ready, disconnected, error
let lastError = null;
let pushName = null;
let connectedPhone = null;
let reconnectAttempts = 0;

// Format phone number to WhatsApp JID (e.g., 919893177887@s.whatsapp.net)
function formatWhatsAppJid(phone) {
  let cleaned = (phone || '').toString().replace(/\D/g, '');
  if (cleaned.length === 10) {
    cleaned = '91' + cleaned;
  } else if (cleaned.length === 12 && cleaned.startsWith('91')) {
    cleaned = cleaned;
  } else if (cleaned.length === 11 && cleaned.startsWith('0')) {
    cleaned = '91' + cleaned.substring(1);
  }
  return `${cleaned}@s.whatsapp.net`;
}

/**
 * Initialize or connect embedded Baileys WhatsApp client
 */
async function initWhatsApp() {
  if (SIMULATE) {
    console.log('[WhatsApp] Running in simulated mode.');
    currentStatus = 'ready';
    return;
  }

  try {
    const {
      default: makeWASocket,
      useMultiFileAuthState,
      DisconnectReason,
      fetchLatestWaWebVersion,
      fetchLatestBaileysVersion
    } = await import('@whiskeysockets/baileys');

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const timeoutPromise = new Promise(resolve => setTimeout(() => resolve(null), 4000));
    let versionInfo = await Promise.race([
      fetchLatestWaWebVersion().catch(() => null),
      timeoutPromise
    ]);
    if (!versionInfo || !versionInfo.version) {
      versionInfo = await Promise.race([
        fetchLatestBaileysVersion().catch(() => null),
        timeoutPromise
      ]);
    }
    const version = versionInfo?.version || [2, 3000, 1056643362];
    const isLatest = versionInfo?.isLatest ?? true;

    lastError = null;
    console.log(`[WhatsApp] Initializing Baileys version ${version.join('.')} (Latest: ${isLatest})`);

    sock = makeWASocket({
      version,
      auth: state,
      logger: silentLogger,
      printQRInTerminal: false,
      browser: ['DOT-CMC Attendance', 'Desktop', '1.0.0'],
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        currentStatus = 'qr_ready';
        try {
          currentQRDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 8 });
          console.log('[WhatsApp] New QR code generated.');
        } catch (qrErr) {
          console.error('[WhatsApp] QR generation error:', qrErr);
        }
      }

      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error)?.output?.statusCode;
        const errMsg = lastDisconnect?.error?.message || `Code ${statusCode || 'unknown'}`;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.log(`[WhatsApp] Connection closed. Reason code: ${statusCode}. Reconnecting: ${shouldReconnect}`);
        
        currentStatus = 'disconnected';
        currentQRDataUrl = null;
        lastError = `Disconnected (${errMsg})`;

        if (statusCode === DisconnectReason.loggedOut) {
          console.log('[WhatsApp] Logged out. Clearing credentials to allow re-linking.');
          try {
            fs.rmSync(authDir, { recursive: true, force: true });
            fs.mkdirSync(authDir, { recursive: true });
          } catch (rmErr) {
            console.error('[WhatsApp] Failed to clear auth dir:', rmErr);
          }
          setTimeout(() => initWhatsApp(), 2000);
        } else if (shouldReconnect) {
          reconnectAttempts++;
          const delay = Math.min(reconnectAttempts * 2000, 10000);
          console.log(`[WhatsApp] Reconnecting in ${delay}ms...`);
          setTimeout(() => initWhatsApp(), delay);
        }
      } else if (connection === 'open') {
        reconnectAttempts = 0;
        currentStatus = 'ready';
        currentQRDataUrl = null;
        lastError = null;
        pushName = sock.user?.name || 'DOT-CMC WhatsApp';
        connectedPhone = sock.user?.id ? sock.user.id.split(':')[0] : null;
        console.log(`[WhatsApp] Connected successfully as ${pushName} (${connectedPhone})`);
      }
    });

  } catch (err) {
    console.error('[WhatsApp] Failed to initialize Baileys:', err);
    currentStatus = 'error';
    lastError = err.message || String(err);
    setTimeout(() => initWhatsApp(), 5000);
  }
}

/**
 * Send WhatsApp text message to single recipient
 */
async function sendSingleMessage(jid, message) {
  if (SIMULATE) {
    console.log(`[SIMULATE WHATSAPP] Sending to ${jid}:\n${message}`);
    return { success: true, simulated: true, jid, message };
  }

  if (!sock || currentStatus !== 'ready') {
    console.warn(`[WHATSAPP SKIPPED] Cannot send to ${jid}: WhatsApp client is not connected (Status: ${currentStatus})`);
    return { success: false, error: `WhatsApp not connected (Status: ${currentStatus})` };
  }

  try {
    const result = await sock.sendMessage(jid, { text: message });
    console.log(`[WHATSAPP SENT] Delivered to ${jid}`);
    return { success: true, response: result };
  } catch (error) {
    console.error(`[WHATSAPP ERROR] Failed to send to ${jid}:`, error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Send WhatsApp attendance notification to parent (ENTRY or EXIT)
 * Supports multiple numbers (primary + secondary)
 */
async function sendAttendanceAlert(studentName, rollNo, parentPhone, timeString, type = 'ENTRY', secondaryPhone = null) {
  let message = '';
  if (type === 'ENTRY') {
    message = `🔔 *${INSTITUTE_NAME}*\n\n` +
      `Dear Parent,\n` +
      `*${studentName}* has entered the institute at *${timeString}*.\n\n` +
      `प्रिय अभिभावक,\n` +
      `*${studentName}* संस्थान में *${timeString}* पर उपस्थित हो गए हैं।`;
  } else {
    message = `🔔 *${INSTITUTE_NAME}*\n\n` +
      `Dear Parent,\n` +
      `*${studentName}* has left the institute at *${timeString}*.\n\n` +
      `प्रिय अभिभावक,\n` +
      `*${studentName}* संस्थान से *${timeString}* पर निकल गए हैं।`;
  }

  const phoneNumbers = [parentPhone];
  if (secondaryPhone && secondaryPhone.trim() && secondaryPhone.trim() !== parentPhone.trim()) {
    phoneNumbers.push(secondaryPhone.trim());
  }

  const results = [];
  for (const phone of phoneNumbers) {
    const jid = formatWhatsAppJid(phone);
    const res = await sendSingleMessage(jid, message);
    results.push({ phone, jid, ...res });
  }

  const anySuccess = results.some(r => r.success);
  return {
    success: anySuccess,
    results
  };
}

/**
 * Send Welcome Registration Message to Parent(s)
 */
async function sendWelcomeRegistrationAlert(studentName, parentPhone, secondaryPhone = null) {
  const message = `🎉 *Welcome to ${INSTITUTE_NAME}*\n\n` +
    `Dear Parent,\n` +
    `We are pleased to inform you that *${studentName}* has been successfully registered at ${INSTITUTE_NAME}.\n\n` +
    `📌 *Important Notice:*\n` +
    `Please *save this WhatsApp number* to your contacts. You will receive all daily arrival and departure attendance alerts for *${studentName}* directly from this number.\n\n` +
    `For any queries, assistance, or guidance, feel free to contact us:\n` +
    `📞 *9685192443*\n` +
    `📞 *07562796465*\n\n` +
    `----------------------------------\n\n` +
    `प्रिय अभिभावक,\n` +
    `हमें आपको सूचित करते हुए अत्यंत प्रसन्नता हो रही है कि *${studentName}* का पंजीकरण ${INSTITUTE_NAME} में सफलतापूर्वक हो गया है।\n\n` +
    `📌 *महत्वपूर्ण सूचना:*\n` +
    `कृपया *इस व्हाट्सएप नंबर को अपने संपर्कों (Contacts) में सेव कर लें।* *${studentName}* के दैनिक आने और जाने (उपस्थिति) के सभी संदेश आपको इसी नंबर से प्राप्त होंगे।\n\n` +
    `किसी भी प्रकार की जानकारी, सहायता या मार्गदर्शन के लिए आप हमसे संपर्क कर सकते हैं:\n` +
    `📞 *9685192443*\n` +
    `📞 *07562796465*`;

  const phoneNumbers = [parentPhone];
  if (secondaryPhone && secondaryPhone.trim() && secondaryPhone.trim() !== parentPhone.trim()) {
    phoneNumbers.push(secondaryPhone.trim());
  }

  const results = [];
  for (const phone of phoneNumbers) {
    const jid = formatWhatsAppJid(phone);
    const res = await sendSingleMessage(jid, message);
    results.push({ phone, jid, ...res });
  }

  const anySuccess = results.some(r => r.success);
  return {
    success: anySuccess,
    results
  };
}

/**
 * Get current session status & metadata
 */
function getSessionStatus() {
  return {
    status: currentStatus,
    pushName: pushName || 'DOT-CMC WhatsApp',
    phone: connectedPhone,
    hasQR: !!currentQRDataUrl,
    lastError
  };
}

/**
 * Get current QR data URL
 */
function getCurrentQR() {
  return currentQRDataUrl;
}

/**
 * Reset WhatsApp auth and re-initialize for fresh QR
 */
async function resetWhatsAppSession() {
  try {
    if (sock) {
      try { sock.end(undefined); } catch (e) {}
      sock = null;
    }
    currentQRDataUrl = null;
    currentStatus = 'INITIALIZING';
    lastError = null;
    reconnectAttempts = 0;
    fs.rmSync(authDir, { recursive: true, force: true });
    fs.mkdirSync(authDir, { recursive: true });
  } catch (err) {
    console.error('[WhatsApp] Reset error:', err);
  }
  initWhatsApp();
}

// Automatically start Baileys WhatsApp client when module is loaded
initWhatsApp();

module.exports = {
  sendAttendanceAlert,
  sendWelcomeRegistrationAlert,
  getSessionStatus,
  getCurrentQR,
  resetWhatsAppSession,
  formatWhatsAppJid,
  initWhatsApp
};
