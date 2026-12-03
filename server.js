const express = require('express');
const cors = require('cors');
const axios = require('axios');
const FormData = require('form-data');
const { PDFDocument, StandardFonts, degrees } = require('pdf-lib');
const fs = require('fs').promises;
const path = require('path');
const QRCode = require('qrcode');
const { Telegraf, Markup } = require('telegraf');
const Tesseract = require('tesseract.js');
const https = require('https');

const app = express();
const port = Number(process.env.PORT || 3175);

app.use(cors());
app.use(express.json());

// ============ TELEGRAM BOT TOKEN ============
const BOT_TOKEN = process.env.BOT_TOKEN || '';
if (!BOT_TOKEN) throw new Error('BOT_TOKEN is required. Set it in the hosting provider environment.');
const bot = new Telegraf(BOT_TOKEN);

bot.catch((err, ctx) => {
    console.error(`Telegram Bot Error (${ctx?.updateType || 'update'}):`, err.message);
});

// ============ ADMIN USER ID ============
const ADMIN_ID = process.env.ADMIN_ID || '';

// ============ RAZORPAY PAYMENT LINK ============
const RAZORPAY_PAYMENT_URL = process.env.RAZORPAY_PAYMENT_URL || "https://razorpay.me/@Vehicleservice";

// ============ CONSTANTS ============
const DATA_DIR = process.env.DATA_DIR || __dirname;
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const TELEGRAM_BACKUP_STATE_FILE = path.join(DATA_DIR, 'telegram-backup-state.json');

// ============ PRICE PLANS ============
const PLANS = {
    '1': { amount: 20, credits: 1, label: '1 Credit (₹20)' },
    '2': { amount: 40, credits: 2, label: '2 Credits (₹40)' },
    '3': { amount: 100, credits: 5, label: '5 Credits (₹100)' },
    '4': { amount: 200, credits: 12, label: '12 Credits (₹200) 🔥 Best Deal!' }
};

// ============ STATE MAP ============
const STATE_MAP = {
    "AP": "Andhra Pradesh", "UP": "Uttar Pradesh", "MH": "Maharashtra",
    "HR": "Haryana", "DL": "Delhi", "KA": "Karnataka", "TN": "Tamil Nadu",
    "GJ": "Gujarat", "WB": "West Bengal", "RJ": "Rajasthan", "MP": "Madhya Pradesh",
    "PB": "Punjab", "BR": "Bihar", "OD": "Odisha", "AS": "Assam", "KL": "Kerala",
    "UK": "UTTRAKHAND",
};

// ============ AWAITING UTR STATE (in-memory) ============
const awaitingUtr = new Map();
const restoreRequests = new Map();
const pendingRestores = new Map();
const AWAIT_UTR_TTL = 5 * 60 * 1000; // 5 minutes

function setAwaitingUtr(userId) {
    awaitingUtr.set(String(userId), Date.now() + AWAIT_UTR_TTL);
}
function isAwaitingUtr(userId) {
    const exp = awaitingUtr.get(String(userId));
    if (!exp) return false;
    if (Date.now() > exp) { awaitingUtr.delete(String(userId)); return false; }
    return true;
}
function clearAwaitingUtr(userId) {
    awaitingUtr.delete(String(userId));
}

// ============ GENERATE PAYMENT QR ============
async function generatePaymentQR(planKey) {
    try {
        const qrBuffer = await QRCode.toBuffer(RAZORPAY_PAYMENT_URL, {
            width: 300,
            margin: 2,
            color: { dark: '#000000', light: '#ffffff' }
        });
        return qrBuffer;
    } catch (error) {
        console.error('QR Generation Error:', error);
        return null;
    }
}

// ============ USER MANAGEMENT ============
async function getUsers() {
    try {
        const data = await fs.readFile(USERS_FILE, 'utf-8');
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw error;
    }
}

async function saveUsers(users) {
    const temporaryPath = `${USERS_FILE}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(users, null, 2));
    await fs.rename(temporaryPath, USERS_FILE);
    if (ADMIN_ID) {
        if (telegramBackupTimer) clearTimeout(telegramBackupTimer);
        telegramBackupTimer = null;
        try {
            await enqueueTelegramBackup();
        } catch (error) {
            console.error('User data saved locally; Telegram backup will retry:', error.message);
        }
    }
}

// Keep a single, refreshed JSON backup in the admin's private Telegram chat.
// Updates are debounced so a burst of related writes produces one upload.
let telegramBackupTimer = null;
let telegramBackupQueue = Promise.resolve();

function enqueueTelegramBackup() {
    const currentBackup = telegramBackupQueue.then(refreshTelegramBackup);
    telegramBackupQueue = currentBackup.catch((error) => {
        console.error('Telegram backup failed:', error.message);
        const status = error.response?.error_code;
        if ((status == null || status === 429 || status >= 500) && !telegramBackupTimer) {
            scheduleTelegramBackup(30000);
        }
    });
    return currentBackup;
}

function scheduleTelegramBackup(delayMs = 1500) {
    if (!ADMIN_ID) return;
    if (telegramBackupTimer) clearTimeout(telegramBackupTimer);
    telegramBackupTimer = setTimeout(() => {
        telegramBackupTimer = null;
        enqueueTelegramBackup().catch(() => {});
    }, delayMs);
    telegramBackupTimer.unref?.();
}

async function readTelegramBackupState() {
    try {
        return JSON.parse(await fs.readFile(TELEGRAM_BACKUP_STATE_FILE, 'utf8'));
    } catch {
        return {};
    }
}

async function writeTelegramBackupState(state) {
    const temporaryPath = `${TELEGRAM_BACKUP_STATE_FILE}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(state, null, 2));
    await fs.rename(temporaryPath, TELEGRAM_BACKUP_STATE_FILE);
}

async function refreshTelegramBackup() {
    if (!ADMIN_ID) return;
    const users = await getUsers();
    const payload = Buffer.from(JSON.stringify({
        format: 'rc-pdf-user-backup',
        version: 1,
        updatedAt: new Date().toISOString(),
        users
    }, null, 2));
    if (payload.length > 49 * 1024 * 1024) {
        throw new Error('users backup exceeds Telegram file size limit');
    }

    const state = await readTelegramBackupState();
    const media = {
        type: 'document',
        media: { source: payload, filename: 'users-backup.json' },
        caption: `Automatic user and credit backup · ${new Date().toISOString()}`
    };

    if (state.messageId) {
        try {
            await bot.telegram.editMessageMedia(ADMIN_ID, state.messageId, undefined, media);
            await writeTelegramBackupState({ messageId: state.messageId, updatedAt: new Date().toISOString() });
            return;
        } catch (error) {
            if (error.response?.error_code !== 400) throw error;
        }
    }

    const message = await bot.telegram.sendDocument(
        ADMIN_ID,
        { source: payload, filename: 'users-backup.json' },
        { caption: media.caption }
    );
    await writeTelegramBackupState({ messageId: message.message_id, updatedAt: new Date().toISOString() });
}

async function getUser(userId) {
    const users = await getUsers();
    return users[userId] || { credits: 0, transactions: [] };
}

async function updateUser(userId, data) {
    const users = await getUsers();
    users[userId] = { ...users[userId], ...data };
    await saveUsers(users);
}

async function addCredit(userId, txnId, amount, planKey) {
    const user = await getUser(userId);
    const plan = PLANS[planKey];

    if (txnId && !String(txnId).startsWith('refund') && !String(txnId).startsWith('admin_')) {
        const users = await getUsers();
        for (const [uid, uData] of Object.entries(users)) {
            const existingTxn = uData.transactions?.find(t =>
                t.txn_id && t.txn_id.toLowerCase() === String(txnId).toLowerCase()
            );
            if (existingTxn) {
                return {
                    success: false,
                    message: 'This payment/UTR has already been used.',
                    user: user
                };
            }
        }
    }

    let creditsToAdd = 1;
    if (plan) {
        creditsToAdd = plan.credits;
    } else if (amount >= 200) {
        creditsToAdd = 12;
    } else if (amount >= 100) {
        creditsToAdd = 5;
    } else if (amount >= 40) {
        creditsToAdd = 2;
    }

    user.credits = (user.credits || 0) + creditsToAdd;
    user.transactions = user.transactions || [];
    user.transactions.push({
        txn_id: txnId,
        amount: amount || (plan ? plan.amount : 20),
        credits_added: creditsToAdd,
        plan: planKey || 'custom',
        date: new Date().toISOString(),
        type: 'credit'
    });
    delete user.selectedPlan;
    await updateUser(userId, user);
    return {
        success: true,
        message: `${creditsToAdd} credits added successfully`,
        creditsAdded: creditsToAdd,
        user: user
    };
}

async function adminAddCredit(userId, credits) {
    const user = await getUser(userId);
    user.credits = (user.credits || 0) + credits;
    user.transactions = user.transactions || [];
    user.transactions.push({
        txn_id: `admin_${Date.now()}`,
        amount: 0,
        credits_added: credits,
        plan: 'admin',
        date: new Date().toISOString(),
        type: 'credit'
    });
    await updateUser(userId, user);
    return { success: true, user: user };
}

async function useCredit(userId) {
    if (String(userId) === ADMIN_ID) {
        return true;
    }

    const user = await getUser(userId);
    if (user.credits <= 0) return false;
    user.credits -= 1;
    user.transactions = user.transactions || [];
    user.transactions.push({
        date: new Date().toISOString(),
        type: 'debit'
    });
    await updateUser(userId, user);
    return true;
}

// ============ HELPER FUNCTIONS ============
function formatDate(dateStr) {
    if (!dateStr) return '';
    if (dateStr.match(/^\d{2}-[A-Za-z]{3}-\d{4}\$/)) {
        const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                        'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };
        const parts = dateStr.split('-');
        return `${parts[0]}/${months[parts[1]]}/${parts[2]}`;
    }
    if (dateStr.match(/^\d{2}-\d{2}-\d{4}\$/)) return dateStr.replace(/-/g, '/');
    if (dateStr.match(/^\d{2}\/\d{2}\/\d{4}\$/)) return dateStr;
    return dateStr;
}

// ============ VAHANGO DATE FORMATTER ============
function formatDateVahango(dateStr) {
    if (!dateStr || dateStr === 'NA' || dateStr === '') return 'NA';
    const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                    'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };

    let m = String(dateStr).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})\$/);
    if (m) {
        const day = m[1].padStart(2, '0');
        const mon = months[m[2]] || m[2];
        return `${day}/${mon}/${m[3]}`;
    }

    m = String(dateStr).match(/^(\d{2})\/(\d{2})\/(\d{4})\$/);
    if (m) return dateStr;

    m = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})\$/);
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;

    return dateStr;
}

function safeString(value) {
    if (value === null || value === undefined) return '';
    return String(value);
}

// ============ EXTRACT VEHICLE DATA FUNCTIONS ============
function extractVehicleDataFromChuchirandiki(data) {
    const rcData = data?.data || {};

    function cleanAddress(addr) {
        if (!addr || addr === 'NA' || addr === '') return 'NA';
        let cleaned = addr.replace(/WEF-\d{2}-\d{2}-\d{4}/g, '').trim();
        cleaned = cleaned.replace(/,\s*,/g, ',').replace(/,\s*\$/g, '');
        cleaned = cleaned.replace(/,\s*\$/, '');
        return cleaned || 'NA';
    }

    let address = 'NA';
    if (rcData.permanent_address && rcData.permanent_address !== '' && rcData.permanent_address !== ', 999999') {
        address = cleanAddress(rcData.permanent_address);
    } else if (rcData.present_address && rcData.present_address !== '' && rcData.present_address !== ', 999999') {
        address = cleanAddress(rcData.present_address);
    }

    let ownerName = rcData.owner_name || 'NA';
    if (ownerName === 'THE PARTNER' || ownerName === 'NA' || ownerName === '') {
        ownerName = 'NA';
    }

    let dateOfRegn = rcData.registration_date || 'NA';
    if (dateOfRegn && dateOfRegn !== 'NA') {
        const parts = dateOfRegn.split('-');
        if (parts.length === 3) {
            dateOfRegn = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
    }

    let vehicleClass = 'NA';
    const vehicleType = rcData.vehicle_type_processed || rcData.vehicle_type || '';
    if (vehicleType === 'HGV') {
        vehicleClass = 'Goods Carrier(HGV)';
    } else if (vehicleType === 'LMV' || vehicleType === 'MISC' && rcData.is_commercial === false) {
        vehicleClass = 'Motor Cab';
    } else if (vehicleType === '2W' || vehicleType === 'M-Cycle') {
        vehicleClass = 'Motorcycle/Scooter';
    } else if (rcData.asset_type === 'vehicle' && rcData.is_commercial === false) {
        vehicleClass = 'Motor Cab';
    }

    let maker = rcData.make_name2 || 'NA';
    let model = rcData.model_name2 || 'NA';

    if (rcData.make_model && rcData.make_model !== 'null null' && rcData.make_model !== 'NA') {
        const parts = rcData.make_model.split(' ');
        if (parts.length >= 2) {
            if (maker === 'NA') maker = parts[0];
            if (model === 'NA') model = parts.slice(1).join(' ');
        }
    }

    let fuelType = rcData.fuel_type || 'NA';

    let regnValidity = rcData.previous_policy_expiry_date || 'NA';
    if (regnValidity && regnValidity !== 'NA') {
        const parts = regnValidity.split('-');
        if (parts.length === 3) {
            const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                            'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };
            const month = months[parts[1]] || parts[1];
            regnValidity = `${parts[2]}/${month}/${parts[0]}`;
        }
    }

    let insuranceExpiry = rcData.previous_policy_expiry_date || 'NA';
    if (insuranceExpiry && insuranceExpiry !== 'NA') {
        const parts = insuranceExpiry.split('-');
        if (parts.length === 3) {
            const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                            'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };
            const month = months[parts[1]] || parts[1];
            insuranceExpiry = `${parts[2]}/${month}/${parts[0]}`;
        }
    }

    let insuranceCompany = rcData.previous_insurer || 'NA';
    if (insuranceCompany !== 'NA') {
        insuranceCompany = insuranceCompany.split('-').map(word =>
            word.charAt(0).toUpperCase() + word.slice(1)
        ).join(' ');
    }

    let color = rcData.vehicle_color || 'NA';
    let registeredAt = rcData.registration_address || 'NA';
    let year = rcData.registration_year || 'NA';
    let manufacturingDate = year;
    if (year && year !== 'NA') {
        const month = rcData.registration_month || '1';
        manufacturingDate = `${month.padStart(2, '0')}/${year}`;
    }

    let chassisNumber = rcData.chassis_number || 'NA';
    let engineNumber = rcData.engine_number || 'NA';
    let regnNo = rcData.asset_number || data.registration_number || 'NA';
    let stateCode = 'NA';
    if (regnNo && regnNo !== 'NA') {
        stateCode = regnNo.substring(0, 2).toUpperCase();
    }
    let state = stateCode !== 'NA' ? STATE_MAP[stateCode] || 'NA' : 'NA';

    return {
        regnNo: safeString(regnNo),
        dateOfRegn: dateOfRegn,
        regnValidity: regnValidity,
        chassisNumber: safeString(chassisNumber),
        engineNumber: safeString(engineNumber),
        ownerName: ownerName,
        sonOf: 'NA',
        address: address,
        ownerSerial: '1',
        maker: maker,
        model: model,
        fuelType: fuelType,
        vehicleClass: vehicleClass,
        cylinders: 'NA',
        cubicCapacity: 'NA',
        manufacturingDate: manufacturingDate,
        manufacturerDate: manufacturingDate,
        stateCode: stateCode,
        normsType: 'NA',
        registeredAt: registeredAt,
        seatCapacity: 'NA',
        unladenWeight: 'NA',
        wheelbase: 'NA',
        bodyType: 'NA',
        color: color,
        financerDetails: 'NA',
        financed: false,
        insuranceCompany: insuranceCompany,
        insurancePolicyNumber: 'NA',
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: insuranceExpiry,
        pucNumber: 'NA',
        pucExpiryDate: 'NA',
        fitnessExpiryDate: regnValidity,
        fitUpTo: regnValidity,
        taxPaidUpto: 'NA',
        taxUpto: 'NA',
        vehicleStatus: 'NA',
        blacklistStatus: 'NA',
        permitType: 'NA',
        permitNumber: 'NA',
        permitIssueDate: 'NA',
        permitValidFrom: 'NA',
        permitValidUpto: 'NA',
        vehicleCategory: rcData.vehicle_type || 'NA',
        vehicleGrossWeight: 'NA',
        sleeperCapacity: '0',
        standingCapacity: '0',
        yearOfPurchase: year,
        pincode: 'NA',
        city: 'NA',
        state: state,
        vehicleAge: 'NA',
        variant: 'NA'
    };
}

function extractVehicleDataFromRandkikichut(data) {
    const rcData = data?.data || {};

    function cleanAddress(addr) {
        if (!addr || addr === 'NA' || addr === '') return 'NA';
        let cleaned = addr.replace(/WEF-\d{2}-\d{2}-\d{4}/g, '').trim();
        cleaned = cleaned.replace(/,\s*,/g, ',').replace(/,\s*\$/g, '');
        cleaned = cleaned.replace(/,\s*\$/, '');
        return cleaned || 'NA';
    }

    let stateCode = (rcData.rc_number || '').substring(0, 2).toUpperCase();
    let state = 'NA';
    let registeredAt = rcData.registered_at || 'NA';
    if (registeredAt && registeredAt !== 'NA') {
        const parts = registeredAt.split(',');
        if (parts.length > 1) {
            state = parts[parts.length - 1].trim();
        } else {
            state = registeredAt.trim();
        }
    }

    let address = 'NA';
    if (rcData.permanent_address && rcData.permanent_address !== '' && rcData.permanent_address !== ', 999999') {
        address = cleanAddress(rcData.permanent_address);
    } else if (rcData.present_address && rcData.present_address !== '' && rcData.present_address !== ', 999999') {
        address = cleanAddress(rcData.present_address);
    }

    let ownerName = rcData.owner_name || 'NA';
    if (ownerName === 'THE PARTNER' || ownerName === 'NA' || ownerName === '') {
        ownerName = 'NA';
    }

    let fatherName = rcData.father_name || 'NA';
    if (fatherName === '' || fatherName === 'NA') {
        fatherName = 'NA';
    } else {
        fatherName = String(fatherName).replace(/^\s*[SDWC]\/O\.?\s*/i, '').trim();
        if (fatherName === '') fatherName = 'NA';
    }

    let dateOfRegn = rcData.registration_date || 'NA';
    if (dateOfRegn && dateOfRegn !== 'NA') {
        const parts = dateOfRegn.split('-');
        if (parts.length === 3) {
            dateOfRegn = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
    }

    let vehicleClass = rcData.vehicle_category_description || 'NA';
    if (!vehicleClass || vehicleClass === 'NA') {
        const category = rcData.vehicle_category || '';
        if (category === 'HGV') {
            vehicleClass = 'Goods Carrier(HGV)';
        } else if (category === 'LMV') {
            vehicleClass = 'Motor Cab';
        } else if (category === '2W' || category === 'M-Cycle') {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (category === '4W') {
            vehicleClass = 'Motor Cab';
        }
    }

    let maker = 'NA';
    if (rcData.makeData?.v_make_display_name) {
        maker = rcData.makeData.v_make_display_name;
    } else if (rcData.maker_description) {
        maker = rcData.maker_description;
    }

    let model = rcData.maker_model || 'NA';
    let fuelType =
