const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');
const { makeWASocket, useMultiFileAuthState, DisconnectReason, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode');

const app = express();
app.use(cors());
app.use(bodyParser.json({ limit: '50mb' }));
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));

const PORT = process.env.PORT || 3000;
const API_TOKEN = process.env.API_TOKEN || 'ysrly_super_secret_token_2026';

// Store active connections and their QR codes
const sessions = {};
const qrCodes = {};
const connectionStates = {};

// Logger
const logger = pino({ level: 'silent' });

// Middleware to authenticate requests
const authenticate = (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || authHeader !== `Bearer ${API_TOKEN}`) {
        return res.status(401).json({ status: 'error', message: 'Unauthorized' });
    }
    next();
};

app.use(authenticate);

// Helper to initialize a Baileys session
const initializeSession = async (tenantId) => {
    if (sessions[tenantId]) {
        return sessions[tenantId];
    }

    const authDir = path.join(__dirname, 'baileys_auth_info', `session-${tenantId}`);
    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    const sock = makeWASocket({
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        printQRInTerminal: false,
        logger,
        browser: ['Ysrly Gateway', 'Chrome', '1.0.0'],
    });

    sock.ev.on('creds.update', saveCreds);

    connectionStates[tenantId] = 'connecting';
    
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        if (connection) {
            connectionStates[tenantId] = connection; // 'open', 'close', 'connecting'
        }
        
        if (qr) {
            console.log(`[Tenant ${tenantId}] QR Received`);
            qrcode.toDataURL(qr, (err, url) => {
                if (!err) {
                    qrCodes[tenantId] = url;
                }
            });
        }

        if (connection === 'close') {
            const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log(`[Tenant ${tenantId}] Connection closed due to`, lastDisconnect.error, ', reconnecting:', shouldReconnect);
            
            delete qrCodes[tenantId];
            delete sessions[tenantId];

            if (shouldReconnect) {
                initializeSession(tenantId);
            } else {
                delete connectionStates[tenantId];
                // If logged out, delete auth folder
                fs.rmSync(authDir, { recursive: true, force: true });
            }
        } else if (connection === 'open') {
            console.log(`[Tenant ${tenantId}] Opened connection`);
            delete qrCodes[tenantId]; // clear QR once ready
        }
    });

    sessions[tenantId] = sock;
    return sock;
};


// 1. Create/Get Session
app.post('/api/whatsapp-sessions', async (req, res) => {
    const { tenant_id } = req.body;
    if (!tenant_id) return res.status(400).json({ status: 'error', message: 'tenant_id is required' });

    await initializeSession(tenant_id);

    return res.json({
        status: 'ok',
        data: { id: tenant_id },
        message: 'Session initialization started'
    });
});


// 2. Get QR Code
app.get('/api/whatsapp-sessions/:tenant_id/qrcode', (req, res) => {
    const { tenant_id } = req.params;
    
    // Check if client is actually ready (connected)
    const sock = sessions[tenant_id];
    
    // Baileys provides the user info if connected
    if (sock && sock.user) {
        return res.json({ status: 'error', message: 'Already connected' });
    }

    if (qrCodes[tenant_id]) {
        return res.json({
            status: 'ok',
            data: { qrCodeBase64: qrCodes[tenant_id] }
        });
    }

    return res.status(404).json({ status: 'error', message: 'QR Code not available yet, please wait or retry.' });
});


// 3. Check Status
app.get('/api/whatsapp-sessions/:tenant_id/status', async (req, res) => {
    const { tenant_id } = req.params;
    const sock = sessions[tenant_id];

    if (!sock) {
        await initializeSession(tenant_id);
        return res.json({ status: 'ok', data: { status: 'connecting' } });
    }

    if (connectionStates[tenant_id] === 'connecting') {
        return res.json({ status: 'ok', data: { status: 'connecting' } });
    }

    if (sock.user && connectionStates[tenant_id] === 'open') {
        return res.json({ status: 'ok', data: { status: 'connected' } });
    }

    return res.json({ status: 'ok', data: { status: 'disconnected' } });
});


// 4. Send Message
app.post('/api/whatsapp-messages/send', async (req, res) => {
    const { tenant_id, to, body, pdf_base64 } = req.body;
    
    if (!tenant_id || !to || !body) {
        return res.status(400).json({ status: 'error', message: 'tenant_id, to, and body are required' });
    }

    let sock = sessions[tenant_id];
    
    if (!sock) {
        sock = await initializeSession(tenant_id);
    }

    // Wait up to 10 seconds if it's currently connecting
    if (connectionStates[tenant_id] === 'connecting') {
        for (let i = 0; i < 20; i++) {
            await new Promise(resolve => setTimeout(resolve, 500));
            if (connectionStates[tenant_id] !== 'connecting') break;
        }
    }

    if (!sock.user || connectionStates[tenant_id] !== 'open') {
         return res.status(400).json({ status: 'error', message: 'Client is not connected' });
    }

    try {
        // Clean up the phone number and add @s.whatsapp.net
        let jid = to.replace(/[^0-9]/g, '');
        if (!jid.endsWith('@s.whatsapp.net')) {
            jid = `${jid}@s.whatsapp.net`;
        }

        const [result] = await sock.onWhatsApp(jid);
        if(!result?.exists) {
            return res.status(400).json({ status: 'error', message: 'Phone number does not exist on WhatsApp' });
        }

        if (pdf_base64) {
            const buffer = Buffer.from(pdf_base64, 'base64');
            // Send text message first so links are clickable
            await sock.sendMessage(result.jid, { text: body });
            // Send document second without caption
            await sock.sendMessage(result.jid, { 
                document: buffer, 
                mimetype: 'application/pdf', 
                fileName: "Invoice.pdf"
            });
        } else {
            await sock.sendMessage(result.jid, { text: body });
        }
        
        return res.json({ status: 'ok', message: 'Message sent successfully' });

    } catch (error) {
        console.error(`[Tenant ${tenant_id}] Send message error:`, error);
        return res.status(500).json({ status: 'error', message: 'Failed to send message: ' + error.message });
    }
});


// 5. Disconnect Session
app.post('/api/whatsapp-sessions/:tenant_id/disconnect', async (req, res) => {
    const { tenant_id } = req.params;
    const sock = sessions[tenant_id];

    if (sock) {
        try {
            await sock.logout();
        } catch (e) {
            console.error(e);
        }
        delete sessions[tenant_id];
        delete qrCodes[tenant_id];
    }
    
    // Cleanup local auth folder
    const authDir = path.join(__dirname, 'baileys_auth_info', `session-${tenant_id}`);
    if (fs.existsSync(authDir)) {
        fs.rmSync(authDir, { recursive: true, force: true });
    }

    return res.json({ status: 'ok', message: 'Session disconnected and deleted' });
});


// Restore existing sessions on boot
const restoreSessions = () => {
    const authDir = path.join(__dirname, 'baileys_auth_info');
    if (!fs.existsSync(authDir)) {
        fs.mkdirSync(authDir);
        return;
    }

    const folders = fs.readdirSync(authDir);
    folders.forEach(async (folder) => {
        if (folder.startsWith('session-')) {
            const tenantId = folder.replace('session-', '');
            console.log(`[BOOT] Restoring session for tenant: ${tenantId}`);
            await initializeSession(tenantId);
        }
    });
};


app.listen(PORT, () => {
    console.log(`Baileys WhatsApp Gateway running on port ${PORT}`);
    restoreSessions();
});
