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
    if (dateStr.match(/^\d{2}-[A-Za-z]{3}-\d{4}$/)) {
        const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                        'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };
        const parts = dateStr.split('-');
        return `${parts[0]}/${months[parts[1]]}/${parts[2]}`;
    }
    if (dateStr.match(/^\d{2}-\d{2}-\d{4}$/)) return dateStr.replace(/-/g, '/');
    if (dateStr.match(/^\d{2}\/\d{2}\/\d{4}$/)) return dateStr;
    return dateStr;
}

// ============ VAHANGO DATE FORMATTER ============
function formatDateVahango(dateStr) {
    if (!dateStr || dateStr === 'NA' || dateStr === '') return 'NA';
    const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                    'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };

    let m = String(dateStr).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
    if (m) {
        const day = m[1].padStart(2, '0');
        const mon = months[m[2]] || m[2];
        return `${day}/${mon}/${m[3]}`;
    }

    m = String(dateStr).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (m) return dateStr;

    m = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})$/);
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
        cleaned = cleaned.replace(/,\s*,/g, ',').replace(/,\s*$/g, '');
        cleaned = cleaned.replace(/,\s*$/, '');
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
        cleaned = cleaned.replace(/,\s*,/g, ',').replace(/,\s*$/g, '');
        cleaned = cleaned.replace(/,\s*$/, '');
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
    let fuelType = rcData.fuel_type || 'NA';

    let manufacturingDate = rcData.manufacturing_date || 'NA';
    if (manufacturingDate && manufacturingDate !== 'NA') {
        const parts = manufacturingDate.split('/');
        if (parts.length === 2) {
            const month = parts[0].padStart(2, '0');
            const year = parts[1];
            manufacturingDate = `${month}/${year}`;
        }
    }

    let manufacturerDate = rcData.manufacturing_date_formatted || rcData.manufacturing_date || 'NA';
    if (manufacturerDate && manufacturerDate !== 'NA') {
        const parts = manufacturerDate.split('-');
        if (parts.length === 3) {
            manufacturerDate = `${parts[2]}/${parts[1]}/${parts[0]}`;
        } else if (parts.length === 2) {
            manufacturerDate = `${parts[0]}/${parts[1]}`;
        }
    }

    let regnValidity = 'NA';
    if (rcData.tax_paid_upto && rcData.tax_paid_upto !== 'NA') {
        regnValidity = rcData.tax_paid_upto;
    } else if (rcData.fit_up_to && rcData.fit_up_to !== 'NA') {
        regnValidity = rcData.fit_up_to;
    } else if (rcData.tax_upto && rcData.tax_upto !== 'NA') {
        regnValidity = rcData.tax_upto;
    }
    if (regnValidity && regnValidity !== 'NA') {
        const parts = regnValidity.split('-');
        if (parts.length === 3) {
            regnValidity = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
    }

    let insuranceExpiry = rcData.insurance_upto || 'NA';
    if (insuranceExpiry && insuranceExpiry !== 'NA') {
        const parts = insuranceExpiry.split('-');
        if (parts.length === 3) {
            insuranceExpiry = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
    }

    let fitnessExpiry = rcData.fit_up_to || 'NA';
    if (fitnessExpiry && fitnessExpiry !== 'NA') {
        const parts = fitnessExpiry.split('-');
        if (parts.length === 3) {
            fitnessExpiry = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
    }

    let bodyType = rcData.body_type || 'NA';
    let permitType = rcData.permit_type || 'NA';
    let permitValidUpto = rcData.permit_valid_upto || 'NA';
    if (permitValidUpto && permitValidUpto !== 'NA') {
        const parts = permitValidUpto.split('-');
        if (parts.length === 3) {
            permitValidUpto = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
    }

    function parseOwnerSerial(val) {
        if (!val || val === 'NA' || val === '') return '1';
        const s = String(val).trim().toLowerCase();
        const wordMap = {
            'first': '1', 'second': '2', 'third': '3', 'fourth': '4',
            'fifth': '5', 'sixth': '6', 'seventh': '7', 'eighth': '8',
            'ninth': '9', 'tenth': '10'
        };
        for (const [word, num] of Object.entries(wordMap)) {
            if (s.includes(word)) return num;
        }
        const ordinalMatch = s.match(/(\d+)\s*(st|nd|rd|th)/);
        if (ordinalMatch) return ordinalMatch[1];
        const numMatch = s.match(/(\d+)/);
        if (numMatch) return numMatch[1];
        return '1';
    }

    return {
        regnNo: safeString(rcData.rc_number || 'NA'),
        dateOfRegn: dateOfRegn,
        regnValidity: regnValidity,
        chassisNumber: safeString(rcData.vehicle_chasi_number || 'NA'),
        engineNumber: safeString(rcData.vehicle_engine_number || 'NA'),
        ownerName: ownerName,
        sonOf: fatherName,
        address: address,
        ownerSerial: parseOwnerSerial(rcData.owner_number),
        maker: maker,
        model: model,
        fuelType: fuelType,
        vehicleClass: vehicleClass,
        cylinders: safeString(rcData.no_cylinders || 'NA'),
        cubicCapacity: safeString(rcData.cubic_capacity || 'NA'),
        manufacturingDate: manufacturingDate,
        manufacturerDate: manufacturerDate,
        stateCode: stateCode,
        normsType: safeString(rcData.norms_type || 'NA'),
        registeredAt: registeredAt,
        seatCapacity: safeString(rcData.seat_capacity || 'NA'),
        unladenWeight: safeString(rcData.unladen_weight || 'NA'),
        wheelbase: safeString(rcData.wheelbase || 'NA'),
        bodyType: bodyType,
        color: safeString(rcData.color || 'NA'),
        financerDetails: safeString(rcData.financer || 'NA'),
        financed: rcData.financed || false,
        insuranceCompany: safeString(rcData.insurance_company || 'NA'),
        insurancePolicyNumber: safeString(rcData.insurance_policy_number || 'NA'),
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: safeString(rcData.insurance_upto || 'NA'),
        pucNumber: safeString(rcData.pucc_number || 'NA'),
        pucExpiryDate: safeString(rcData.pucc_upto || 'NA'),
        fitnessExpiryDate: fitnessExpiry,
        fitUpTo: safeString(rcData.fit_up_to || 'NA'),
        taxPaidUpto: safeString(rcData.tax_paid_upto || 'NA'),
        taxUpto: safeString(rcData.tax_upto || 'NA'),
        vehicleStatus: safeString(rcData.rc_status || 'NA'),
        blacklistStatus: safeString(rcData.blacklist_status || 'NA'),
        permitType: permitType,
        permitNumber: safeString(rcData.permit_number || 'NA'),
        permitIssueDate: safeString(rcData.permit_issue_date || 'NA'),
        permitValidFrom: safeString(rcData.permit_valid_from || 'NA'),
        permitValidUpto: permitValidUpto,
        vehicleCategory: safeString(rcData.vehicle_category || 'NA'),
        vehicleGrossWeight: safeString(rcData.vehicle_gross_weight || 'NA'),
        sleeperCapacity: safeString(rcData.sleeper_capacity || '0'),
        standingCapacity: safeString(rcData.standing_capacity || '0'),
        yearOfPurchase: safeString(rcData.yearofPurchase || 'NA'),
        pincode: 'NA',
        city: 'NA',
        state: state,
        vehicleAge: 'NA',
        variant: 'NA'
    };
}

function extractVehicleDataFromCjpindiax(data) {
    const regResult = data?.registrationResult || {};
    const premiumReq = data?.premiumRequest?.motorPremiumRequest || {};

    function cleanAddress(addr) {
        if (!addr || addr === 'NA' || addr === '') return 'NA';
        let cleaned = addr.replace(/WEF-\d{2}-\d{2}-\d{4}/g, '').trim();
        cleaned = cleaned.replace(/,\s*,/g, ',').replace(/,\s*$/g, '');
        cleaned = cleaned.replace(/,\s*$/, '');
        return cleaned || 'NA';
    }

    let vehicleClass = 'NA';
    if (regResult.vertical === 'CV') {
        vehicleClass = 'Goods Carrier(HGV)';
    } else if (regResult.vertical === 'TW') {
        vehicleClass = 'Motorcycle/Scooter';
    } else if (regResult.vertical === 'FW') {
        vehicleClass = 'Motor Cab';
    } else if (regResult.cvVehicleClass) {
        if (regResult.cvVehicleClass === 'GCV') {
            vehicleClass = 'Goods Carrier(HGV)';
        } else if (regResult.cvVehicleClass === 'LMV') {
            vehicleClass = 'Motor Cab';
        } else {
            vehicleClass = regResult.cvVehicleClass;
        }
    } else if (premiumReq.cvVehicleClass) {
        if (premiumReq.cvVehicleClass === 'GCV') {
            vehicleClass = 'Goods Carrier(HGV)';
        } else if (premiumReq.cvVehicleClass === 'LMV') {
            vehicleClass = 'Motor Cab';
        } else {
            vehicleClass = premiumReq.cvVehicleClass;
        }
    }

    let ownerName = 'NA';
    if (regResult.ownerFirstName && regResult.ownerLastName) {
        ownerName = `${regResult.ownerFirstName} ${regResult.ownerLastName}`.trim();
    } else if (regResult.ownerFirstName) {
        ownerName = regResult.ownerFirstName;
    } else if (premiumReq.customerName) {
        ownerName = premiumReq.customerName;
    }
    if (ownerName === 'TP Tata Motors Lpt' || ownerName === '') {
        ownerName = 'NA';
    }

    let address = 'NA';
    if (regResult.corrAddress && regResult.corrAddress !== '') {
        address = cleanAddress(regResult.corrAddress);
    } else if (regResult.permanentAddress && regResult.permanentAddress !== '') {
        address = cleanAddress(regResult.permanentAddress);
    }

    let registeredAt = 'NA';
    if (regResult.rto?.lntLoc) {
        registeredAt = regResult.rto.lntLoc;
    } else if (premiumReq.rtoDesp) {
        registeredAt = premiumReq.rtoDesp;
    }

    let stateCode = 'NA';
    if (regResult.reg1) {
        stateCode = regResult.reg1;
    } else if (premiumReq.rtoId) {
        stateCode = premiumReq.rtoId.substring(0, 2);
    } else if (regResult.registrationNo) {
        stateCode = regResult.registrationNo.substring(0, 2);
    }

    let dateOfRegn = regResult.registrationDate || premiumReq.registrationDate || 'NA';
    if (dateOfRegn && dateOfRegn !== 'NA') {
        const parts = dateOfRegn.split('/');
        if (parts.length === 3) {
            dateOfRegn = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
    }

    let regnValidity = regResult.expiryDt || premiumReq.expiryDt || 'NA';
    if (regnValidity && regnValidity !== 'NA') {
        const parts = regnValidity.split('/');
        if (parts.length === 3) {
            regnValidity = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
    }

    let insuranceExpiry = regResult.expiryDt || premiumReq.expiryDt || 'NA';
    if (insuranceExpiry && insuranceExpiry !== 'NA') {
        const parts = insuranceExpiry.split('/');
        if (parts.length === 3) {
            insuranceExpiry = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
    }

    let financerDetails = regResult.financierName || 'NA';
    let previousInsurer = regResult.previousInsurer || premiumReq.previousInsurer || 'NA';
    let previousPolicyNumber = regResult.prePolicyNo || premiumReq.previousPolicyNumber || 'NA';
    let maker = regResult.make || premiumReq.make || 'NA';
    let model = regResult.model || premiumReq.model || 'NA';
    let fuelType = regResult.fuel || premiumReq.fuel || 'NA';
    let cubicCapacity = String(regResult.cubicCapacity || premiumReq.cubicCapacity || 'NA');
    let grossWeight = String(regResult.grossWeight || premiumReq.grossWeight || 'NA');
    let seatCapacity = String(regResult.carryingCapacity || regResult.seatingCapacity || premiumReq.carryingCapacity || '2');
    let bodyType = regResult.bodyType || 'NA';
    let year = regResult.year || premiumReq.year || 'NA';
    let manufacturingDate = year;
    if (year && year !== 'NA') {
        manufacturingDate = `01/${year}`;
    }
    let chassisNumber = regResult.chasisno || 'NA';
    let engineNumber = regResult.engineno || 'NA';
    let regnNo = regResult.registrationNo || premiumReq.registrationNo || 'NA';
    let vehicleStatus = regResult.status || 'NA';
    if (vehicleStatus === 'SUCCESS') {
        vehicleStatus = 'Active';
    }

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
        cubicCapacity: cubicCapacity,
        manufacturingDate: manufacturingDate,
        manufacturerDate: manufacturingDate,
        stateCode: stateCode,
        normsType: 'NA',
        registeredAt: registeredAt,
        seatCapacity: seatCapacity,
        unladenWeight: 'NA',
        wheelbase: 'NA',
        bodyType: bodyType,
        color: 'NA',
        financerDetails: financerDetails,
        financed: financerDetails !== 'NA',
        insuranceCompany: previousInsurer,
        insurancePolicyNumber: previousPolicyNumber,
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: insuranceExpiry,
        pucNumber: 'NA',
        pucExpiryDate: 'NA',
        fitnessExpiryDate: regnValidity,
        fitUpTo: regnValidity,
        taxPaidUpto: regnValidity,
        taxUpto: regnValidity,
        vehicleStatus: vehicleStatus,
        blacklistStatus: 'NA',
        permitType: 'NA',
        permitNumber: 'NA',
        permitIssueDate: 'NA',
        permitValidFrom: 'NA',
        permitValidUpto: 'NA',
        vehicleCategory: regResult.vertical || 'NA',
        vehicleGrossWeight: grossWeight,
        sleeperCapacity: '0',
        standingCapacity: '0',
        yearOfPurchase: year,
        pincode: 'NA',
        city: 'NA',
        state: stateCode ? STATE_MAP[stateCode] || 'NA' : 'NA',
        vehicleAge: 'NA',
        variant: 'NA'
    };
}

// ============ RC-PDF-API EXTRACTOR ============
function extractVehicleDataFromRcPdfApi(data) {
    if (!data || typeof data !== 'object') return null;
    const d = data.data && typeof data.data === 'object' ? data.data : data;

    const pick = (...values) => {
        for (const value of values) {
            if (value === null || value === undefined) continue;
            const text = String(value).trim();
            if (text && !/^(NA|N\/A|NULL|UNDEFINED)$/i.test(text)) return text;
        }
        return 'NA';
    };

    const toDDMMYYYY = (value) => {
        const text = pick(value);
        if (text === 'NA') return 'NA';
        let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/);
        if (m) return `${m[3].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[1]}`;
        m = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
        if (m) return `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
        m = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
        if (m) {
            const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
            return `${m[1].padStart(2, '0')}/${months[m[2].toLowerCase()] || m[2]}/${m[3]}`;
        }
        return text;
    };

    const toMonthYear = (value) => {
        const text = pick(value);
        if (text === 'NA') return 'NA';
        let m = text.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?(?:T.*)?$/);
        if (m) return `${m[2].padStart(2, '0')}/${m[1]}`;
        m = text.match(/^(\d{1,2})\/(\d{4})$/);
        if (m) return `${m[1].padStart(2, '0')}/${m[2]}`;
        m = text.match(/^([A-Za-z]{3})\s+(\d{4})$/);
        if (m) {
            const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
            return `${months[m[1].toLowerCase()] || m[1]}/${m[2]}`;
        }
        return text;
    };

    const regnNo = pick(d.regnNo, d.reg_number, d.rc_number, d.registration_number, d.registrationNo, data.regnNo, data.registration_number);
    const stateCodeRaw = pick(d.stateCode, d.rto_code, regnNo === 'NA' ? null : regnNo.slice(0, 2));
    const stateCode = stateCodeRaw === 'NA' ? 'NA' : stateCodeRaw.slice(0, 2).toUpperCase();
    const state = pick(d.state, stateCode === 'NA' ? null : STATE_MAP[stateCode]);
    const dateOfRegn = toDDMMYYYY(pick(d.dateOfRegn, d.reg_date, d.registration_date, d.registrationDate));
    const fitnessExpiry = toDDMMYYYY(pick(d.fitnessExpiryDate, d.fitUpTo, d.fitness_upto, d.fit_up_to, d.regnValidity));
    const regnValidity = toDDMMYYYY(pick(d.regnValidity, d.rc_expiry, fitnessExpiry));
    const insuranceExpiry = toDDMMYYYY(pick(d.insuranceExpiryDate, d.insuranceUpto, d.insurance_expiry, d.insurance_upto));
    const pucExpiry = toDDMMYYYY(pick(d.pucExpiryDate, d.pucc_expiry, d.pucc_upto));
    const manufacturingDate = toMonthYear(pick(d.manufacturingDate, d.manufacturerDate, d.manufacturer_month_year, d.manufacturing_date));
    const financerDetails = pick(d.financerDetails, d.financer);
    const financed = d.financed === true || /^(true|yes|1)$/i.test(String(d.financed)) || financerDetails !== 'NA';

    const hasAnyField = [
        regnNo, d.chassisNumber, d.chassis_no, d.vehicle_chasi_number,
        d.engineNumber, d.engine_no, d.vehicle_engine_number,
        d.ownerName, d.owner_name, d.maker, d.make, d.model
    ].some((v) => pick(v) !== 'NA');
    if (!hasAnyField) return null;

    return {
        regnNo,
        dateOfRegn,
        regnValidity,
        chassisNumber: pick(d.chassisNumber, d.chassis_no, d.vehicle_chasi_number, d.chasisno),
        engineNumber: pick(d.engineNumber, d.engine_no, d.vehicle_engine_number, d.engineno),
        ownerName: pick(d.ownerName, d.owner_name),
        sonOf: pick(d.sonOf, d.father_name),
        address: pick(d.address, d.present_address, d.permanent_address),
        ownerSerial: pick(d.ownerSerial, d.owner_number, d.owner_count) === 'NA' ? '1' : pick(d.ownerSerial, d.owner_number, d.owner_count),
        maker: pick(d.maker, d.make, d.maker_description),
        model: pick(d.model, d.maker_model),
        fuelType: pick(d.fuelType, d.fuel, d.fuel_type),
        vehicleClass: pick(d.vehicleClass, d.class, d.vehicle_class, d.vehicle_category_description),
        cylinders: pick(d.cylinders, d.no_cylinders),
        cubicCapacity: pick(d.cubicCapacity, d.cc, d.cubic_capacity),
        manufacturingDate,
        manufacturerDate: toDDMMYYYY(pick(d.manufacturerDate, d.manufacturingDate)) === 'NA' ? manufacturingDate : toDDMMYYYY(pick(d.manufacturerDate, d.manufacturingDate)),
        stateCode,
        normsType: pick(d.normsType, d.emission_norm, d.norms_type),
        registeredAt: pick(d.registeredAt, d.rto, d.registered_at),
        seatCapacity: pick(d.seatCapacity, d.seats, d.seat_capacity),
        unladenWeight: pick(d.unladenWeight, d.unladen_weight),
        wheelbase: pick(d.wheelbase),
        bodyType: pick(d.bodyType, d.body_type),
        color: pick(d.color, d.vehicle_color),
        financerDetails,
        financed,
        insuranceCompany: pick(d.insuranceCompany, d.insurance_company),
        insurancePolicyNumber: pick(d.insurancePolicyNumber, d.insurance_no, d.insurance_policy_number),
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: insuranceExpiry,
        pucNumber: pick(d.pucNumber, d.pucc_number),
        pucExpiryDate: pucExpiry,
        fitnessExpiryDate: fitnessExpiry,
        fitUpTo: fitnessExpiry,
        taxPaidUpto: toDDMMYYYY(pick(d.taxPaidUpto, d.taxUpto, d.tax_upto, d.tax_paid_upto)),
        taxUpto: toDDMMYYYY(pick(d.taxUpto, d.taxPaidUpto, d.tax_upto, d.tax_paid_upto)),
        vehicleStatus: pick(d.vehicleStatus, d.rc_status),
        blacklistStatus: pick(d.blacklistStatus, d.blacklist_status),
        permitType: pick(d.permitType, d.permit_type),
        permitNumber: pick(d.permitNumber, d.permit_no, d.permit_number),
        permitIssueDate: toDDMMYYYY(pick(d.permitIssueDate, d.permit_issued_dt, d.permit_issue_date)),
        permitValidFrom: toDDMMYYYY(pick(d.permitValidFrom, d.permit_valid_from)),
        permitValidUpto: toDDMMYYYY(pick(d.permitValidUpto, d.permit_valid_upto)),
        vehicleCategory: pick(d.vehicleCategory, d.vehicle_category, d.class),
        vehicleGrossWeight: pick(d.vehicleGrossWeight, d.gross_vehicle_weight, d.vehicle_gross_weight),
        sleeperCapacity: pick(d.sleeperCapacity, d.sleeper_capacity) === 'NA' ? '0' : pick(d.sleeperCapacity, d.sleeper_capacity),
        standingCapacity: pick(d.standingCapacity, d.standing_capacity) === 'NA' ? '0' : pick(d.standingCapacity, d.standing_capacity),
        yearOfPurchase: pick(d.yearOfPurchase, d.yearofPurchase, d.variant_year),
        pincode: pick(d.pincode),
        city: pick(d.city),
        state,
        vehicleAge: pick(d.vehicleAge, d.vehicle_age),
        variant: pick(d.variant)
    };
}

// ============ ACKO EXTRACTOR ============
// Mainly for address fallback (and any other fields Acko provides)
function extractVehicleDataFromAcko(data) {
    const d = data?.data || {};

    function cleanAddress(addr) {
        if (!addr || addr === 'NA' || addr === '') return 'NA';
        let cleaned = String(addr).replace(/WEF-\d{2}-\d{2}-\d{4}/g, '').trim();
        cleaned = cleaned.replace(/,\s*,/g, ',').replace(/,\s*$/g, '');
        cleaned = cleaned.replace(/,\s*$/, '');
        // Remove trailing ", -999999" or ", 999999"
        cleaned = cleaned.replace(/,\s*-?999999\s*$/, '').trim();
        cleaned = cleaned.replace(/,\s*$/, '').trim();
        return cleaned || 'NA';
    }

    // Address (present or permanent)
    let address = 'NA';
    if (d.present_address && d.present_address !== '' && d.present_address !== ', 999999') {
        address = cleanAddress(d.present_address);
    } else if (d.permanent_address && d.permanent_address !== '' && d.permanent_address !== ', 999999') {
        address = cleanAddress(d.permanent_address);
    }

    // Owner name
    let ownerName = d.owner_name || 'NA';
    if (ownerName === 'THE PARTNER' || ownerName === 'NA' || ownerName === '') {
        ownerName = 'NA';
    }

    // Registration date: "11-Apr-2013" -> "11/04/2013"
    let dateOfRegn = d.registration_date || 'NA';
    if (dateOfRegn && dateOfRegn !== 'NA') {
        const parts = dateOfRegn.split('-');
        if (parts.length === 3) {
            const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                            'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };
            const month = months[parts[1]] || parts[1];
            dateOfRegn = `${parts[0].padStart(2, '0')}/${month}/${parts[2]}`;
        }
    }

    // Insurance expiry: "28-Aug-2026" -> "28/08/2026"
    let insuranceExpiry = d.previous_policy_expiry_date || 'NA';
    if (insuranceExpiry && insuranceExpiry !== 'NA') {
        const parts = insuranceExpiry.split('-');
        if (parts.length === 3) {
            const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                            'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };
            const month = months[parts[1]] || parts[1];
            insuranceExpiry = `${parts[0].padStart(2, '0')}/${month}/${parts[2]}`;
        }
    }

    // Vehicle class
    let vehicleClass = 'NA';
    const vt = d.vehicle_type_processed || d.vehicle_type || '';
    if (vt === 'HGV') {
        vehicleClass = 'Goods Carrier(HGV)';
    } else if (vt === 'LMV' || vt === 'PRIVATE_CAR') {
        vehicleClass = 'Motor Cab';
    } else if (vt === '2W' || vt === 'M-Cycle') {
        vehicleClass = 'Motorcycle/Scooter';
    }

    // Maker / Model
    let maker = d.make_name2 || d.make_name || 'NA';
    let model = d.model_name2 || d.model_name || 'NA';
    if (d.make_model && d.make_model !== 'null null' && d.make_model !== 'NA') {
        const parts = d.make_model.split(' ');
        if (parts.length >= 2) {
            if (maker === 'NA') maker = parts[0];
            if (model === 'NA') model = parts.slice(1).join(' ');
        }
    }

    // Manufacturing date
    let manufacturingDate = 'NA';
    if (d.registration_month && d.registration_year) {
        manufacturingDate = `${String(d.registration_month).padStart(2, '0')}/${d.registration_year}`;
    } else if (d.registration_year) {
        manufacturingDate = `01/${d.registration_year}`;
    }

    // Reg number
    const regnNo = d.asset_number || data.registration_number || 'NA';
    let stateCode = 'NA';
    if (regnNo && regnNo !== 'NA') {
        stateCode = regnNo.substring(0, 2).toUpperCase();
    }
    let state = stateCode !== 'NA' ? STATE_MAP[stateCode] || 'NA' : 'NA';

    // Insurance company
    let insuranceCompany = d.previous_insurer || 'NA';
    if (insuranceCompany !== 'NA' && insuranceCompany !== '') {
        insuranceCompany = String(insuranceCompany).split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    }

    return {
        regnNo: safeString(regnNo),
        dateOfRegn: dateOfRegn,
        regnValidity: 'NA',
        chassisNumber: safeString(d.chassis_number || 'NA'),
        engineNumber: safeString(d.engine_number || 'NA'),
        ownerName: ownerName,
        sonOf: 'NA',
        address: address,
        ownerSerial: '1',
        maker: safeString(maker),
        model: safeString(model),
        fuelType: safeString(d.fuel_type || 'NA'),
        vehicleClass: vehicleClass,
        cylinders: 'NA',
        cubicCapacity: 'NA',
        manufacturingDate: manufacturingDate,
        manufacturerDate: manufacturingDate,
        stateCode: stateCode,
        normsType: 'NA',
        registeredAt: safeString(d.registration_address || 'NA'),
        seatCapacity: 'NA',
        unladenWeight: 'NA',
        wheelbase: 'NA',
        bodyType: 'NA',
        color: safeString(d.vehicle_color || 'NA'),
        financerDetails: 'NA',
        financed: false,
        insuranceCompany: safeString(insuranceCompany),
        insurancePolicyNumber: 'NA',
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: insuranceExpiry,
        pucNumber: 'NA',
        pucExpiryDate: 'NA',
        fitnessExpiryDate: 'NA',
        fitUpTo: 'NA',
        taxPaidUpto: 'NA',
        taxUpto: 'NA',
        vehicleStatus: 'NA',
        blacklistStatus: 'NA',
        permitType: 'NA',
        permitNumber: 'NA',
        permitIssueDate: 'NA',
        permitValidFrom: 'NA',
        permitValidUpto: 'NA',
        vehicleCategory: safeString(d.vehicle_type || 'NA'),
        vehicleGrossWeight: 'NA',
        sleeperCapacity: '0',
        standingCapacity: '0',
        yearOfPurchase: safeString(d.registration_year || 'NA'),
        pincode: 'NA',
        city: 'NA',
        state: state,
        vehicleAge: 'NA',
        variant: 'NA'
    };
}

// ============ NB INSURANCE (ratna) EXTRACTOR ============
function extractVehicleDataFromNBInsurance(data) {
    const d = data || {};

    let dateOfRegn = d.regDate || 'NA';
    if (dateOfRegn && dateOfRegn !== 'NA' && !/^\d{2}\/\d{2}\/\d{4}$/.test(dateOfRegn)) {
        const m = String(dateOfRegn).match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (m) dateOfRegn = `${m[3]}/${m[2]}/${m[1]}`;
    }

    let regnNo = d.regNo || 'NA';
    if (regnNo && regnNo !== 'NA') {
        regnNo = String(regnNo).split(' ')[0].trim();
    }

    let maker = d.make || 'NA';
    let model = d.model || 'NA';
    let variant = d.variant || 'NA';

    let cubicCapacity = 'NA';
    if (variant && variant !== 'NA') {
        const ccMatch = String(variant).match(/\(([\d.]+)\s*CC\)/i);
        if (ccMatch) cubicCapacity = ccMatch[1];
    }

    const engineNumber = d.engineNo || 'NA';
    const chassisNumber = d.chasisNo || 'NA';
    const financerDetails = d.financerName || 'NA';

    let vehicleClass = 'NA';
    if (d.vehicelClass) {
        const vc = String(d.vehicelClass).toUpperCase();
        if (vc === 'PV' || vc === '2W') vehicleClass = 'Motor Cab';
        else if (vc === 'CV') vehicleClass = 'Goods Carrier(HGV)';
        else vehicleClass = d.vehicelClass;
    }

    let stateCode = 'NA';
    if (regnNo && regnNo !== 'NA' && regnNo.length >= 2) {
        stateCode = regnNo.substring(0, 2).toUpperCase();
    }
    let state = stateCode !== 'NA' ? (STATE_MAP[stateCode] || 'NA') : 'NA';

    return {
        regnNo: safeString(regnNo),
        dateOfRegn: dateOfRegn,
        regnValidity: 'NA',
        chassisNumber: safeString(chassisNumber),
        engineNumber: safeString(engineNumber),
        ownerName: 'NA',
        sonOf: 'NA',
        address: 'NA',
        ownerSerial: '1',
        maker: safeString(maker),
        model: safeString(model),
        fuelType: 'NA',
        vehicleClass: vehicleClass,
        cylinders: 'NA',
        cubicCapacity: safeString(cubicCapacity),
        manufacturingDate: d.manuYear ? `01/${d.manuYear}` : 'NA',
        manufacturerDate: d.manuYear ? `01/${d.manuYear}` : 'NA',
        stateCode: stateCode,
        normsType: 'NA',
        registeredAt: 'NA',
        seatCapacity: 'NA',
        unladenWeight: 'NA',
        wheelbase: 'NA',
        bodyType: 'NA',
        color: 'NA',
        financerDetails: safeString(financerDetails),
        financed: financerDetails !== 'NA',
        insuranceCompany: 'NA',
        insurancePolicyNumber: 'NA',
        insuranceExpiryDate: 'NA',
        insuranceUpto: 'NA',
        pucNumber: 'NA',
        pucExpiryDate: 'NA',
        fitnessExpiryDate: 'NA',
        fitUpTo: 'NA',
        taxPaidUpto: 'NA',
        taxUpto: 'NA',
        vehicleStatus: 'NA',
        blacklistStatus: 'NA',
        permitType: 'NA',
        permitNumber: 'NA',
        permitIssueDate: 'NA',
        permitValidFrom: 'NA',
        permitValidUpto: 'NA',
        vehicleCategory: safeString(d.vehicelClass || 'NA'),
        vehicleGrossWeight: 'NA',
        sleeperCapacity: '0',
        standingCapacity: '0',
        yearOfPurchase: safeString(d.manuYear || 'NA'),
        pincode: 'NA',
        city: 'NA',
        state: state,
        vehicleAge: safeString(d.vehicelAge || 'NA'),
        variant: safeString(variant)
    };
}

// ============ NB INSURANCE API CALLER ============
async function fetchNBInsuranceData(vehicleNumber) {
    try {
        if (!process.env.NBINSURANCE_SEC || !process.env.NBINSURANCE_AUTHORIZATION) return null;
        const cleanNumber = String(vehicleNumber || '').toUpperCase().trim().replace(/\s/g, '');
        if (!cleanNumber) return null;

        const payload = {
            "data": "c/LQJEKkBHu7xUEAtdkYWoFQdqwnPemf9vlqOPQ4J/vcFe4Kqhv2brsgX+4uxOsjlr0xrBqyiGlYCIjK4Fdm07YyxFvg/ipYAvCxMqAPzMsGxEeaz8+95B59G7XLVBDHmuSvpuPLNZX1vKd+8p5xK6GNNpPQRY6xymzJLes8nwWmPev00cVSdCMEVbH/DH0Aq0uw0RQ1lVORUGKgXXEV1mtXZXefj6TR63dGO1j/Pd0=",
            "sec": process.env.NBINSURANCE_SEC
        };

        const headers = {
            "Host": "nbinsurance.in:8001",
            "User-Agent": "Mozilla/5.0 (Linux; Android 16; AI+ Nova 2 Ultra Build/BP2A.250605.031.A3) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.25 Mobile Safari/537.36",
            "Accept": "application/json, text/plain, */*",
            "Content-Type": "application/json",
            "authorization": process.env.NBINSURANCE_AUTHORIZATION,
            "vehiclenumber": cleanNumber,
            "module": "Car",
            "clientname": "NIRMALBANG",
            "server": "LIVE",
            "origin": "https://motor.nbinsurance.in",
            "referer": "https://motor.nbinsurance.in/",
            "accept-language": "en-IN,en-US;q=0.9,en;q=0.8"
        };

        const response = await axios.post(
            'https://nbinsurance.in:8001/api/CommonService/getvahandetails',
            payload,
            {
                headers,
                timeout: 20000,
                httpsAgent: new https.Agent({ rejectUnauthorized: false })
            }
        );

        if (response.data) {
            const d = response.data || {};
            if (d.engineNo || d.chasisNo || d.regNo) {
                return extractVehicleDataFromNBInsurance(d);
            }
        }
        return null;
    } catch (error) {
        console.error('NB Insurance API error:', error.message);
        return null;
    }
}

// ============ VAHANGO EXTRACTOR (NEW FORMAT) ============
function extractVehicleDataFromVahango(data) {
    // Support both old shape (vehicleinfo/vahango) and new shape ({ success, data: {...} })
    const vi = data?.vehicleinfo || {};
    const vh = data?.vahango || {};
    const d = data?.data || {};          // new format: data.data
    const raw = d.raw || vi.raw || {};

    function toDDMMYYYY(val) {
        if (!val || val === 'NA' || val === '') return 'NA';
        const s = String(val).trim();
        // YYYY-MM-DD
        let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (m) return `${m[3]}/${m[2]}/${m[1]}`;
        // DD-Mon-YYYY
        m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
        if (m) {
            const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                            'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };
            return `${m[1].padStart(2, '0')}/${months[m[2]] || m[2]}/${m[3]}`;
        }
        // already DD/MM/YYYY
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s;
        // DD/M/YYYY or D/MM/YYYY
        m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (m) return `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
        return s;
    }

    function isMaskedValue(v) {
        if (!v || v === 'NA' || v === '') return true;
        const s = String(v);
        // XXXX / **** / partial mask at end
        if (/X{3,}/i.test(s) || /\*{3,}/.test(s)) return true;
        if (/[*●•]/.test(s)) return true;
        return false;
    }

    const regnNo = d.reg_number || vi.reg_number || vh.reg_number || data.reg_number || d.reg_no || 'NA';

    let vehicleClass = d.class || vi.class || vh.class || d.vehicle_class || raw.vehicle_class || 'NA';
    if (vehicleClass !== 'NA') {
        const upper = String(vehicleClass).toUpperCase();
        if (upper.includes('M-CYCLE') || upper.includes('2WN') || upper.includes('SCOOTER') || upper.includes('MOTORCYCLE')) {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (upper.includes('MOTOR CAR') || upper.includes('MOTOR CAB') || upper.includes('4WN') || upper.includes('LMV')) {
            vehicleClass = 'Motor Cab';
        } else if (upper.includes('HGV') || upper.includes('GOODS')) {
            vehicleClass = 'Goods Carrier(HGV)';
        }
    }

    let stateCode = d.rto_code || vi.rto_code || vh.rto_code || raw.rto_code || 'NA';
    if (stateCode && stateCode.length > 2) {
        stateCode = String(stateCode).substring(0, 2).toUpperCase();
    } else if (regnNo && regnNo !== 'NA' && regnNo.length >= 2) {
        stateCode = regnNo.substring(0, 2).toUpperCase();
    }
    const state = stateCode !== 'NA' ? (STATE_MAP[stateCode] || 'NA') : 'NA';

    const registeredAt = d.rto || vi.rto || vh.rto || raw.rto_name || 'NA';

    // Dates — prefer new field names, convert YYYY-MM-DD → DD/MM/YYYY
    const fitnessExpiry = toDDMMYYYY(d.fitness_upto || vi.fitness_upto || vh.fitness_upto || raw.fitness_upto);
    const insuranceExpiry = toDDMMYYYY(d.insurance_expiry || vi.insurance_expiry || vh.insurance_expiry || raw.insurance_expiry);
    const pucExpiry = toDDMMYYYY(d.pucc_expiry || vi.pucc_expiry || vh.pucc_expiry || raw.pucc_expiry);
    const dateOfRegn = toDDMMYYYY(d.reg_date || vi.reg_date || vh.reg_date || raw.registration_date);
    let regnValidity = toDDMMYYYY(d.rc_expiry || vi.rc_expiry || raw.rc_expiry_date || d.fitness_upto);
    if (regnValidity === 'NA') regnValidity = fitnessExpiry;

    // Manufacturing
    let manufacturingDate = 'NA';
    const mmv = raw.manufacturer_month_year || d.manufacturer_month_year || vi.raw?.manufacturer_month_year;
    if (mmv && mmv !== 'NA') {
        manufacturingDate = String(mmv); // e.g. "03/2017"
    } else if (raw.variant_year || d.year) {
        manufacturingDate = `01/${raw.variant_year || d.year}`;
    }

    let vehicleStatus = d.rc_status || vi.rc_status || vh.rc_status || raw.rc_status || 'NA';
    if (String(vehicleStatus).toUpperCase() === 'ACTIVE') vehicleStatus = 'Active';

    const financerRaw = d.financer || vi.financer || vh.financer || raw.financer || 'NA';
    const financerDetails = (financerRaw === 'ON CASH' || financerRaw === '') ? 'NA' : financerRaw;
    const financed = financerDetails !== 'NA' && financerDetails !== '';

    let fatherName = vh.father_name || d.father_name || 'NA';
    if (!fatherName || fatherName === 'NA' || fatherName === '') {
        fatherName = 'NA';
    } else {
        fatherName = String(fatherName).replace(/^\s*[SDWC]\/O\.?\s*/i, '').trim() || 'NA';
    }

    function parseOwnerSerial(val) {
        if (!val || val === 'NA' || val === '') return '1';
        const s = String(val).trim().toLowerCase();
        const wordMap = {
            'first': '1', 'second': '2', 'third': '3', 'fourth': '4',
            'fifth': '5', 'sixth': '6', 'seventh': '7', 'eighth': '8',
            'ninth': '9', 'tenth': '10'
        };
        for (const [word, num] of Object.entries(wordMap)) {
            if (s.includes(word)) return num;
        }
        const ordinalMatch = s.match(/(\d+)\s*(st|nd|rd|th)/);
        if (ordinalMatch) return ordinalMatch[1];
        const numMatch = s.match(/(\d+)/);
        if (numMatch) return numMatch[1];
        return '1';
    }
    const ownerSerial = parseOwnerSerial(d.owner_count || vi.owner_count || vh.owner_count || raw.owner_count);

    const cylinders = d.cylinders || vi.cylinders || vh.cylinders || raw.cylinders_no || 'NA';
    let cubicCapacity = d.cc || vi.cc || vh.cc || raw.cubic_capacity || 'NA';
    if (cubicCapacity === '0') cubicCapacity = 'NA';

    const seatCapacity = d.seats || vi.seats || vh.seats || raw.seat_capacity || 'NA';
    const unladenWeight = raw.gross_vehicle_weight || d.gross_vehicle_weight || 'NA';
    const maker = d.make || vi.make || vh.make || raw.make_name || 'NA';
    const model = d.model || vi.model || vh.model || raw.model_name || 'NA';
    const variant = d.variant || vi.variant || vh.variant || raw.variant_name || 'NA';
    const fuelType = d.fuel || vi.fuel || vh.fuel || raw.fuel_type || 'NA';
    const normsType = d.emission_norm || vi.emission_norm || vh.emission_norm || raw.emission_norm || 'NA';
    const color = d.color || vi.color || vh.color || raw.vehicle_color || 'NA';
    const bodyType = d.body_type || vi.body_type || vh.body_type || raw.body_type || 'NA';
    const insuranceCompany = d.insurance_company || vi.insurance_company || vh.insurance_company || raw.insurance_company || 'NA';
    const pucNumber = d.pucc_number || vi.pucc_number || vh.pucc_number || raw.pucc_number || 'NA';

    // Owner name from new format
    const ownerName = d.owner_name || vi.owner_name || vh.owner_name || raw.owner_name || 'NA';

    // Engine / Chassis — Vahango often masks with XXXX → leave NA so other APIs can fill
    let engineNumber = d.engine_no || vi.engine_no || raw.engine_number || 'NA';
    let chassisNumber = d.chassis_no || vi.chassis_no || raw.chassis_number || 'NA';
    if (isMaskedValue(engineNumber)) engineNumber = 'NA';
    if (isMaskedValue(chassisNumber)) chassisNumber = 'NA';

    let address = 'NA';
    if (d.address && d.address !== 'NA') address = String(d.address).trim();
    else if (vi.address && vi.address !== 'NA') address = String(vi.address).trim();
    else if (vh.address && vh.address !== 'NA') address = String(vh.address).trim();
    address = address.replace(/^,\s*/, '').trim() || 'NA';

    return {
        regnNo: safeString(regnNo),
        dateOfRegn: dateOfRegn,
        engineNumber: safeString(engineNumber),
        chassisNumber: safeString(chassisNumber),
        regnValidity: regnValidity,
        ownerName: safeString(ownerName),
        sonOf: safeString(fatherName),
        address: safeString(address),
        ownerSerial: safeString(ownerSerial),
        maker: safeString(maker),
        model: safeString(model),
        fuelType: safeString(fuelType),
        vehicleClass: vehicleClass,
        cylinders: safeString(cylinders),
        cubicCapacity: safeString(cubicCapacity),
        manufacturingDate: manufacturingDate,
        manufacturerDate: manufacturingDate,
        stateCode: stateCode,
        normsType: safeString(normsType),
        registeredAt: registeredAt,
        seatCapacity: safeString(seatCapacity),
        unladenWeight: safeString(unladenWeight),
        wheelbase: 'NA',
        bodyType: safeString(bodyType),
        color: safeString(color),
        financerDetails: safeString(financerDetails),
        financed: financed,
        insuranceCompany: safeString(insuranceCompany),
        insurancePolicyNumber: d.insurance_no || vh.insurance_no || 'NA',
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: insuranceExpiry,
        pucNumber: safeString(pucNumber),
        pucExpiryDate: pucExpiry,
        fitnessExpiryDate: fitnessExpiry,
        fitUpTo: fitnessExpiry,
        taxPaidUpto: d.tax_upto || vh.tax_upto || 'NA',
        taxUpto: d.tax_upto || vh.tax_upto || 'NA',
        vehicleStatus: vehicleStatus,
        blacklistStatus: 'NA',
        permitType: 'NA',
        permitNumber: 'NA',
        permitIssueDate: 'NA',
        permitValidFrom: 'NA',
        permitValidUpto: 'NA',
        vehicleCategory: d.class || vi.class || 'NA',
        vehicleGrossWeight: safeString(raw.gross_vehicle_weight || 'NA'),
        sleeperCapacity: '0',
        standingCapacity: '0',
        yearOfPurchase: safeString(raw.variant_year || 'NA'),
        pincode: 'NA',
        city: 'NA',
        state: state,
        vehicleAge: 'NA',
        variant: safeString(variant),
        nocDetails: 'NA'
    };
}

// ============ 91-AZURE EXTRACTOR (all-fields fallback) ============
function extractVehicleDataFrom91Azure(response) {
    const d = response?.data || {};
    const pick = (...values) => {
        for (const value of values) {
            if (value === null || value === undefined) continue;
            const text = String(value).trim();
            if (text && !/^(NA|N\/A|NULL|UNDEFINED)$/i.test(text)) return text;
        }
        return 'NA';
    };
    const toDDMMYYYY = (value) => {
        const text = pick(value);
        let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/);
        if (match) return `${match[3].padStart(2, '0')}/${match[2].padStart(2, '0')}/${match[1]}`;
        match = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
        if (match) return `${match[1].padStart(2, '0')}/${match[2].padStart(2, '0')}/${match[3]}`;
        match = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
        if (match) {
            const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
            return `${match[1].padStart(2, '0')}/${months[match[2].toLowerCase()] || match[2]}/${match[3]}`;
        }
        return text;
    };
    const toMonthYear = (value) => {
        const text = pick(value);
        let match = text.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?(?:T.*)?$/);
        if (match) return `${match[2].padStart(2, '0')}/${match[1]}`;
        match = text.match(/^(\d{1,2})\/(\d{4})$/);
        if (match) return `${match[1].padStart(2, '0')}/${match[2]}`;
        match = text.match(/^([A-Za-z]{3})\s+(\d{4})$/);
        if (match) {
            const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
            return `${months[match[1].toLowerCase()] || match[1]}/${match[2]}`;
        }
        return text;
    };

    const regnNo = pick(d.rc_number, d.registration_number);
    const address = pick(d.present_address, d.permanent_address);
    const stateCodeRaw = pick(d.rtoData?.state?.state_code, d.rto_code, regnNo.slice(0, 2));
    const stateCode = stateCodeRaw === 'NA' ? 'NA' : stateCodeRaw.slice(0, 2).toUpperCase();
    const state = pick(d.rtoData?.state?.state_name, STATE_MAP[stateCode]);
    const engine = d.response_metadata?.masked_engine ? 'NA' : pick(d.vehicle_engine_number);
    const chassis = d.response_metadata?.masked_chassis ? 'NA' : pick(d.vehicle_chasi_number);
    const maskedId = (value) => /X{3,}|\*{3,}|[*●•]/i.test(String(value));
    const financerDetails = pick(d.financer);
    const financed = d.financed === true || /^(true|yes|1)$/i.test(String(d.financed)) || financerDetails !== 'NA';
    const fitnessExpiry = toDDMMYYYY(d.fit_up_to);
    const insuranceExpiry = toDDMMYYYY(d.insurance_upto || d.sell_car?.insurance?.expiry);
    const pucExpiry = toDDMMYYYY(d.pucc_upto);
    const pincode = address.match(/\b\d{6}\b/)?.[0] || 'NA';
    const variant = pick(d.variant?.variant_name, d.variant?.name, d.modelData?.v_model_display_name);

    return {
        regnNo,
        dateOfRegn: toDDMMYYYY(d.registration_date),
        engineNumber: maskedId(engine) ? 'NA' : engine,
        chassisNumber: maskedId(chassis) ? 'NA' : chassis,
        regnValidity: fitnessExpiry,
        ownerName: pick(d.owner_name),
        sonOf: pick(d.father_name),
        address,
        ownerSerial: pick(d.owner_number),
        maker: pick(d.maker_description, d.makeData?.v_make_display_name),
        model: pick(d.maker_model, d.modelData?.v_model_display_name),
        fuelType: pick(d.fuel_type, d.sell_car?.fuel_type),
        vehicleClass: pick(d.vehicle_category_description, d.vehicle_category),
        cylinders: pick(d.no_cylinders),
        cubicCapacity: pick(d.cubic_capacity),
        manufacturingDate: toMonthYear(d.manufacturing_date_formatted || d.manufacturing_date),
        manufacturerDate: toMonthYear(d.manufacturing_date_formatted || d.manufacturing_date),
        stateCode,
        normsType: pick(d.norms_type),
        registeredAt: pick(d.registered_at, d.rtoData?.rto?.rto_name),
        seatCapacity: pick(d.seat_capacity),
        unladenWeight: pick(d.unladen_weight),
        wheelbase: pick(d.wheelbase),
        bodyType: pick(d.body_type),
        color: pick(d.color),
        financerDetails,
        financed,
        insuranceCompany: pick(d.insurance_company),
        insurancePolicyNumber: pick(d.insurance_policy_number),
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: insuranceExpiry,
        pucNumber: pick(d.pucc_number),
        pucExpiryDate: pucExpiry,
        fitnessExpiryDate: fitnessExpiry,
        fitUpTo: fitnessExpiry,
        taxPaidUpto: toDDMMYYYY(d.tax_paid_upto || d.tax_upto),
        taxUpto: toDDMMYYYY(d.tax_upto || d.tax_paid_upto),
        vehicleStatus: pick(d.rc_status),
        blacklistStatus: pick(d.blacklist_status),
        permitType: pick(d.permit_type),
        permitNumber: pick(d.permit_number, d.national_permit_number),
        permitIssueDate: toDDMMYYYY(d.permit_issue_date),
        permitValidFrom: toDDMMYYYY(d.permit_valid_from),
        permitValidUpto: toDDMMYYYY(d.permit_valid_upto, d.national_permit_upto),
        vehicleCategory: pick(d.vehicle_category_description, d.vehicle_category),
        vehicleGrossWeight: pick(d.vehicle_gross_weight),
        sleeperCapacity: pick(d.sleeper_capacity),
        standingCapacity: pick(d.standing_capacity),
        yearOfPurchase: pick(d.yearofPurchase, d.sell_car?.manufacturing_year),
        pincode,
        city: 'NA',
        state,
        vehicleAge: 'NA',
        variant,
        nocDetails: pick(d.noc_details)
    };
}

function extractVehicleData(data, source) {
    if (source === 'v2') {
        const signzyData = data.meta_data?.signzy_response?.result || {};
        let vehicleClass = '';
        if (signzyData.class) {
            vehicleClass = safeString(signzyData.class);
        } else if (signzyData.vehicleCategory) {
            const category = safeString(signzyData.vehicleCategory);
            if (category === '2WN') {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (category === '4WN') {
                vehicleClass = 'Motor Cab';
            } else {
                vehicleClass = category;
            }
        } else if (data.is_two_wheeler === true) {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (data.is_four_wheeler === true) {
            vehicleClass = 'Motor Cab';
        }
        if (!vehicleClass) {
            if (data.vehicle_details?.vehicle_type === 'two_wheeler') {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (data.vehicle_details?.vehicle_type === 'four_wheeler') {
                vehicleClass = 'Motor Cab';
            }
        }
        return {
            regnNo: safeString(signzyData.regNo || data.registration_number || data.registration_no),
            dateOfRegn: formatDate(safeString(signzyData.regDate || data.registration_date || data.vehicle_details?.registration_date)),
            regnValidity: formatDate(safeString(signzyData.rcExpiryDate)),
            chassisNumber: safeString(signzyData.chassis || data.chassis_number || data.vehicle_details?.chassis_no),
            engineNumber: safeString(signzyData.engine || data.engine_number || data.vehicle_details?.engine_no),
            ownerName: safeString(signzyData.owner || data.customer_details?.full_name || 'NA'),
            sonOf: safeString(signzyData.ownerFatherName || data.nominee_details?.name || 'NA'),
            address: safeString(signzyData.presentAddress || signzyData.permanentAddress || data.customer_details?.communication_address?.address_line || 'NA'),
            maker: safeString(signzyData.vehicleManufacturerName || 'NA'),
            model: safeString(signzyData.model || 'NA'),
            fuelType: safeString(signzyData.type || 'NA'),
            vehicleClass: vehicleClass || 'NA',
            cylinders: safeString(signzyData.vehicleCylindersNo || 'NA'),
            cubicCapacity: safeString(signzyData.vehicleCubicCapacity || 'NA'),
            manufacturingDate: formatDate(safeString(signzyData.vehicleManufacturingMonthYear || data.manufactured_year || data.vehicle_details?.manufacture_date)),
            stateCode: safeString(signzyData.rtoCode || data.rb_rto_code || (signzyData.regNo || '').substring(0, 2).toUpperCase()),
            normsType: safeString(signzyData.normsType || 'NA'),
            registeredAt: safeString(signzyData.regAuthority || 'NA'),
            seatCapacity: safeString(signzyData.vehicleSeatCapacity || 'NA'),
            unladenWeight: safeString(signzyData.unladenWeight || 'NA'),
            wheelbase: safeString(signzyData.wheelbase || 'NA'),
            bodyType: safeString(signzyData.bodyType || data.vehicle_details?.vehicle_type || 'NA'),
            color: safeString(signzyData.vehicleColour || data.vehicle_details?.vehicle_color || 'NA'),
            financerDetails: safeString(signzyData.rcFinancer || data.vehicle_details?.financer_details || 'NA'),
            ownerSerial: '1',
            insuranceCompany: 'NA',
            insurancePolicyNumber: 'NA',
            insuranceExpiryDate: 'NA',
            pucNumber: 'NA',
            pucExpiryDate: 'NA',
            fitnessExpiryDate: 'NA',
            vehicleStatus: 'NA',
            pincode: 'NA',
            city: 'NA',
            state: 'NA',
            vehicleAge: 'NA',
            variant: 'NA',
            manufacturerDate: 'NA'
        };
    } else if (source === 'v3') {
        const vahanResponse = data.data?.vahanresponse || {};
        const vahanData = vahanResponse.data?.vahan_data || {};
        const regDetails = vahanResponse.data?.registration_details || {};
        const mmvDetails = vahanResponse.data?.mmv_details || {};
        let parsedResponse = {};
        try {
            if (vahanData.response) {
                parsedResponse = JSON.parse(vahanData.response).result || {};
            }
        } catch (e) {}
        let ownerName = 'NA';
        if (regDetails.user_name && regDetails.user_name !== 'NA') {
            ownerName = regDetails.user_name;
        } else if (parsedResponse.user_name && parsedResponse.user_name !== 'NA') {
            ownerName = parsedResponse.user_name;
        } else if (vahanData.user_name && vahanData.user_name !== 'NA') {
            ownerName = vahanData.user_name;
        } else if (parsedResponse.user_first_name || parsedResponse.user_second_name) {
            ownerName = `${parsedResponse.user_first_name || ''} ${parsedResponse.user_second_name || ''}`.trim();
            if (!ownerName) ownerName = 'NA';
        }
        let fatherName = 'NA';
        if (regDetails.user_father_name && regDetails.user_father_name !== 'NA') {
            fatherName = regDetails.user_father_name;
        } else if (vahanData.father_name && vahanData.father_name !== 'NA') {
            fatherName = vahanData.father_name;
        } else if (parsedResponse.father_name && parsedResponse.father_name !== 'NA') {
            fatherName = parsedResponse.father_name;
        }
        if (fatherName !== 'NA') {
            fatherName = String(fatherName).replace(/^\s*[SDWC]\/O\.?\s*/i, '').trim();
            if (fatherName === '') fatherName = 'NA';
        }
        let address = 'NA';
        const presentAddr = vahanData.user_present_address || parsedResponse.user_present_address || '';
        const permAddr = vahanData.user_permanent_address || parsedResponse.user_permanent_address || '';
        if (presentAddr && presentAddr !== 'NA' && presentAddr !== '' && presentAddr !== ', 999999') {
            address = presentAddr;
        } else if (permAddr && permAddr !== 'NA' && permAddr !== '' && permAddr !== ', 999999') {
            address = permAddr;
        } else if (regDetails.extra) {
            try {
                const extra = JSON.parse(regDetails.extra);
                if (extra.customer_details?.address && extra.customer_details.address !== ', 999999') {
                    address = extra.customer_details.address;
                }
            } catch (e) {}
        }
        let fuelType = 'NA';
        if (regDetails.fuel_type && regDetails.fuel_type !== 'NA') {
            fuelType = regDetails.fuel_type;
        } else if (vahanData.vehicle_fuel_description && vahanData.vehicle_fuel_description !== 'NA') {
            fuelType = vahanData.vehicle_fuel_description;
        } else if (mmvDetails.fuel_type && mmvDetails.fuel_type !== 'NA') {
            fuelType = mmvDetails.fuel_type;
        }
        let vehicleClass = 'NA';
        if (regDetails.vehicle_class_description && regDetails.vehicle_class_description !== 'NA') {
            vehicleClass = regDetails.vehicle_class_description;
            if (vehicleClass.includes('M-Cycle') || vehicleClass.includes('2WN')) {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (vehicleClass.includes('Motor Cab') || vehicleClass.includes('4WN')) {
                vehicleClass = 'Motor Cab';
            }
        } else if (vahanData.vehicle_class_description && vahanData.vehicle_class_description !== 'NA') {
            vehicleClass = vahanData.vehicle_class_description;
            if (vehicleClass.includes('M-Cycle') || vehicleClass.includes('2WN')) {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (vehicleClass.includes('Motor Cab') || vehicleClass.includes('4WN')) {
                vehicleClass = 'Motor Cab';
            }
        } else if (mmvDetails.vehicle_category) {
            if (mmvDetails.vehicle_category === '2W') {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (mmvDetails.vehicle_category === '4W') {
                vehicleClass = 'Motor Cab';
            }
        }
        let manufacturingDate = 'NA';
        if (regDetails.manufacture_date && regDetails.manufacture_date !== 'NA') {
            manufacturingDate = formatDate(regDetails.manufacture_date);
        } else if (vahanData.vehicle_manufactured_date && vahanData.vehicle_manufactured_date !== 'NA') {
            manufacturingDate = formatDate(vahanData.vehicle_manufactured_date);
        } else if (parsedResponse.vehicle_manufactured_date && parsedResponse.vehicle_manufactured_date !== 'NA') {
            manufacturingDate = formatDate(parsedResponse.vehicle_manufactured_date);
        }
        let maker = 'NA';
        if (vahanData.vehicle_maker_description && vahanData.vehicle_maker_description !== 'NA') {
            maker = vahanData.vehicle_maker_description;
        } else if (regDetails.vehicle_make && regDetails.vehicle_make !== 'NA') {
            maker = regDetails.vehicle_make;
        } else if (mmvDetails.manufacturer_name && mmvDetails.manufacturer_name !== 'NA') {
            maker = mmvDetails.manufacturer_name;
        }
        let model = 'NA';
        if (vahanData.vehicle_make_model && vahanData.vehicle_make_model !== 'NA') {
            model = vahanData.vehicle_make_model;
        } else if (regDetails.vehicle_model && regDetails.vehicle_model !== 'NA') {
            model = regDetails.vehicle_model;
        } else if (mmvDetails.model_name && mmvDetails.model_name !== 'NA') {
            model = mmvDetails.model_name;
        }
        let regnValidity = 'NA';
        if (vahanData.rc_expiry_date && vahanData.rc_expiry_date !== 'NA') {
            regnValidity = formatDate(vahanData.rc_expiry_date);
        } else if (parsedResponse.rc_expiry_date && parsedResponse.rc_expiry_date !== 'NA') {
            regnValidity = formatDate(parsedResponse.rc_expiry_date);
        }
        return {
            regnNo: safeString(regDetails.registration_number || vahanData.rc_registration_number || data.vehicle_number || 'NA'),
            dateOfRegn: formatDate(safeString(regDetails.registration_date || vahanData.rc_registration_date || parsedResponse.rc_registration_date || 'NA')),
            regnValidity: regnValidity,
            chassisNumber: safeString(regDetails.chassis_number || vahanData.rc_chassis_number || parsedResponse.rc_chassis_number || 'NA'),
            engineNumber: safeString(regDetails.engine_number || vahanData.rc_engine_number || parsedResponse.rc_engine_number || 'NA'),
            ownerName: ownerName,
            sonOf: fatherName,
            address: address,
            maker: maker,
            model: model,
            fuelType: fuelType,
            vehicleClass: vehicleClass,
            cylinders: safeString(vahanData.vehicle_number_of_cylinders || parsedResponse.vehicle_number_of_cylinders || mmvDetails.cylinders || 'NA'),
            cubicCapacity: safeString(regDetails.cubic_capacity || vahanData.vehicle_cubic_capacity || parsedResponse.vehicle_cubic_capacity || mmvDetails.cc || 'NA'),
            manufacturingDate: manufacturingDate,
            stateCode: safeString(vahanData.rc_state_code || parsedResponse.rc_state_code || regDetails.rto_code || (regDetails.registration_number || '').substring(0, 2).toUpperCase()),
            normsType: safeString(vahanData.norms_description || parsedResponse.norms_description || 'NA'),
            registeredAt: safeString(vahanData.rc_registration_location || parsedResponse.rc_registration_location || 'NA'),
            seatCapacity: safeString(regDetails.seating_capacity || vahanData.vehicle_seating_capacity || parsedResponse.vehicle_seating_capacity || mmvDetails.seating_capacity || 'NA'),
            unladenWeight: safeString(vahanData.vehicle_unladen_weight || parsedResponse.vehicle_unladen_weight || 'NA'),
            wheelbase: safeString(vahanData.vehicle_wheelbase || parsedResponse.vehicle_wheelbase || 'NA'),
            bodyType: safeString(vahanData.body_type_description || parsedResponse.body_type_description || mmvDetails.body_type || 'NA'),
            color: safeString(regDetails.vehicle_color || vahanData.vehicle_color || parsedResponse.vehicle_color || 'NA'),
            financerDetails: safeString(vahanData.financer || parsedResponse.financer || regDetails.financier_details || 'NA'),
            ownerSerial: safeString(vahanData.vehicle_owner_number || parsedResponse.vehicle_owner_number || '1'),
            insuranceCompany: safeString(vahanData.insurance_company || parsedResponse.insurance?.company || 'NA'),
            insurancePolicyNumber: safeString(vahanData.insurance_policy_number || parsedResponse.insurance?.policy_number || 'NA'),
            insuranceExpiryDate: formatDate(safeString(vahanData.insurance_expiry_date || parsedResponse.insurance?.expiry_date || 'NA')),
            pucNumber: safeString(vahanData.rc_pucc_no || parsedResponse.rc_pucc_no || 'NA'),
            pucExpiryDate: formatDate(safeString(vahanData.rc_pucc_expiry_date || parsedResponse.rc_pucc_expiry_date || 'NA')),
            fitnessExpiryDate: formatDate(safeString(vahanData.rc_fit_upto || parsedResponse.rc_fit_upto || 'NA')),
            vehicleStatus: safeString(vahanData.rc_status || parsedResponse.rc_status || 'NA'),
            pincode: safeString(vahanData.pincode || parsedResponse.pincode || regDetails.pincode || 'NA'),
            city: safeString(vahanData.city || parsedResponse.city || regDetails.city || 'NA'),
            state: safeString(vahanData.state || parsedResponse.state || regDetails.state || 'NA'),
            vehicleAge: safeString(vahanData.vehicle_age || parsedResponse.vehicle_age || 'NA'),
            variant: safeString(mmvDetails.variant_name || 'NA'),
            manufacturerDate: safeString(regDetails.manufacture_date || 'NA')
        };
    } else if (source === 'v4') {
        const regResult = data.registrationResult || {};
        const premiumReq = data.premiumRequest?.motorPremiumRequest || {};
        const ownerName = `${regResult.ownerFirstName || ''} ${regResult.ownerLastName || ''}`.trim();
        let vehicleClass = '';
        if (regResult.vertical === 'TW') {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (regResult.vertical === 'CV') {
            vehicleClass = 'Motor Cab';
        } else if (premiumReq.cvVehicleClass) {
            vehicleClass = premiumReq.cvVehicleClass;
        } else if (regResult.cvVehicleClass) {
            vehicleClass = regResult.cvVehicleClass;
        } else if (premiumReq.cvWheels === '2' || premiumReq.cvVehicleType === '2W') {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (premiumReq.cvWheels === '4' || premiumReq.cvVehicleType === '4W') {
            vehicleClass = 'Motor Cab';
        } else {
            vehicleClass = 'NA';
        }
        return {
            regnNo: safeString(regResult.registrationNo || premiumReq.registrationNo),
            dateOfRegn: formatDate(safeString(regResult.registrationDate || premiumReq.registrationDate)),
            regnValidity: '',
            chassisNumber: safeString(regResult.chasisno),
            engineNumber: safeString(regResult.engineno),
            ownerName: safeString(ownerName || 'NA'),
            sonOf: 'NA',
            address: safeString(regResult.corrAddress || regResult.permanentAddress || 'NA'),
            maker: safeString(regResult.make || premiumReq.make),
            model: safeString(regResult.model || premiumReq.model),
            fuelType: safeString(regResult.fuel || premiumReq.fuel),
            vehicleClass: vehicleClass,
            cylinders: safeString(regResult.cylinders || premiumReq.cylinders || 'NA'),
            cubicCapacity: safeString(regResult.cubicCapacity || premiumReq.cubicCapacity),
            manufacturingDate: formatDate(safeString(regResult.year || premiumReq.year)),
            stateCode: safeString(regResult.reg1 || (regResult.registrationNo || '').substring(0, 2).toUpperCase()),
            normsType: safeString(regResult.normsType || premiumReq.normsType || 'NA'),
            registeredAt: safeString(regResult.rto?.lntLoc || premiumReq.rtoDesp || ''),
            seatCapacity: safeString(regResult.seatingCapacity || premiumReq.carryingCapacity),
            unladenWeight: safeString(regResult.unladenWeight || ''),
            wheelbase: safeString(regResult.wheelbase || ''),
            bodyType: safeString(regResult.bodyType || ''),
            color: safeString(regResult.vehicleColour || ''),
            financerDetails: safeString(regResult.financierName || 'NA'),
            ownerSerial: '1',
            insuranceCompany: 'NA',
            insurancePolicyNumber: 'NA',
            insuranceExpiryDate: 'NA',
            pucNumber: 'NA',
            pucExpiryDate: 'NA',
            fitnessExpiryDate: 'NA',
            vehicleStatus: 'NA',
            pincode: 'NA',
            city: 'NA',
            state: 'NA',
            vehicleAge: 'NA',
            variant: 'NA',
            manufacturerDate: 'NA'
        };
    }
    return {};
}

// ============ KKN KN EXTRACTOR (engine + chassis priority) ============
function extractVehicleDataFromKknkn(data) {
    const resp = data?.data?.response || data?.response || {};
    if (!resp || (!resp.chassis && !resp.engine && !resp.regNo && !resp.owner)) {
        return null;
    }

    let dateOfRegn = resp.regDate || 'NA';
    if (dateOfRegn && dateOfRegn !== 'NA') {
        const parts = String(dateOfRegn).split('/');
        if (parts.length === 3) {
            dateOfRegn = `${parts[0].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[2]}`;
        }
    }

    let manufacturingDate = 'NA';
    if (resp.manufacturerMonthYear) {
        manufacturingDate = String(resp.manufacturerMonthYear);
    } else if (resp.manufacturerYear) {
        manufacturingDate = `01/${resp.manufacturerYear}`;
    }

    let vehicleClass = resp.vehicleClass || 'NA';
    if (vehicleClass !== 'NA') {
        const upper = String(vehicleClass).toUpperCase();
        if (upper.includes('M-CYCLE') || upper.includes('2WN') || upper.includes('SCOOTER') || upper.includes('MOTORCYCLE')) {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (upper.includes('MOTOR CAR') || upper.includes('MOTOR CAB') || upper.includes('LMV') || upper.includes('4WN')) {
            vehicleClass = 'Motor Cab';
        } else if (upper.includes('HGV') || upper.includes('GOODS')) {
            vehicleClass = 'Goods Carrier(HGV)';
        }
    }

    const regnNo = safeString(resp.regNo || data.vehicle_number || 'NA');
    let stateCode = 'NA';
    if (regnNo && regnNo !== 'NA' && regnNo.length >= 2) {
        stateCode = regnNo.substring(0, 2).toUpperCase();
    }

    return {
        regnNo: regnNo,
        dateOfRegn: dateOfRegn,
        regnValidity: 'NA',
        chassisNumber: safeString(resp.chassis || 'NA'),
        engineNumber: safeString(resp.engine || 'NA'),
        ownerName: safeString(resp.owner || 'NA'),
        sonOf: safeString(resp.ownerFatherName || 'NA'),
        address: safeString(resp.presentAddress || resp.permAddress || 'NA'),
        ownerSerial: '1',
        maker: safeString(resp.manufacturer || 'NA'),
        model: safeString(resp.vehicle || 'NA'),
        fuelType: safeString(resp.fuelType || 'NA'),
        vehicleClass: vehicleClass,
        cylinders: 'NA',
        cubicCapacity: safeString(resp.cubicCapacity != null ? String(resp.cubicCapacity) : 'NA'),
        manufacturingDate: manufacturingDate,
        manufacturerDate: manufacturingDate,
        stateCode: stateCode,
        normsType: 'NA',
        registeredAt: safeString(resp.rtoData?.rtoName || resp.regAuthority || 'NA'),
        seatCapacity: safeString(resp.seatCapacity != null ? String(resp.seatCapacity) : 'NA'),
        unladenWeight: 'NA',
        wheelbase: 'NA',
        bodyType: 'NA',
        color: safeString(resp.color || 'NA'),
        financerDetails: safeString(resp.financerName || 'NA'),
        financed: !!(resp.financerName && resp.financerName !== ''),
        insuranceCompany: safeString(resp.insuranceCompanyName || 'NA'),
        insurancePolicyNumber: safeString(resp.insurancePolicyNumber || 'NA'),
        insuranceExpiryDate: safeString(resp.insuranceUpto || 'NA'),
        insuranceUpto: safeString(resp.insuranceUpto || 'NA'),
        pucNumber: safeString(resp.puccNumber || 'NA'),
        pucExpiryDate: safeString(resp.puccValidUpto || 'NA'),
        fitnessExpiryDate: 'NA',
        fitUpTo: 'NA',
        taxPaidUpto: 'NA',
        taxUpto: 'NA',
        vehicleStatus: safeString(resp.statusDesc || resp.status || 'NA'),
        blacklistStatus: 'NA',
        permitType: 'NA',
        permitNumber: 'NA',
        permitIssueDate: 'NA',
        permitValidFrom: 'NA',
        permitValidUpto: 'NA',
        vehicleCategory: safeString(resp.vehicleType || 'NA'),
        vehicleGrossWeight: 'NA',
        sleeperCapacity: '0',
        standingCapacity: '0',
        yearOfPurchase: safeString(resp.manufacturerYear || 'NA'),
        pincode: safeString(resp.pincode || 'NA'),
        city: 'NA',
        state: stateCode !== 'NA' ? (STATE_MAP[stateCode] || 'NA') : 'NA',
        vehicleAge: safeString(resp.vehicleAge || 'NA'),
        variant: safeString(resp.variant || 'NA')
    };
}

// ============ LODI-ALPHA EXTRACTOR (fill missing details — NO engine/chassis) ============
function extractVehicleDataFromLodi(data) {
    if (!data || data.status !== true) return null;

    function toDDMMYYYY(val) {
        if (!val || val === 'NA' || val === '' || val === null) return 'NA';
        const s = String(val).trim();
        // DD-Mon-YYYY e.g. 25-Apr-2017
        let m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
        if (m) {
            const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                            'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };
            return `${m[1].padStart(2, '0')}/${months[m[2]] || m[2]}/${m[3]}`;
        }
        // YYYY-MM-DD
        m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (m) return `${m[3]}/${m[2]}/${m[1]}`;
        // already DD/MM/YYYY
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s;
        m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (m) return `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
        return s;
    }

    function parseOwnerSerial(val) {
        if (!val || val === 'NA' || val === '') return '1';
        const s = String(val).trim().toLowerCase();
        const wordMap = {
            'first': '1', 'second': '2', 'third': '3', 'fourth': '4',
            'fifth': '5', 'sixth': '6', 'seventh': '7', 'eighth': '8',
            'ninth': '9', 'tenth': '10'
        };
        for (const [word, num] of Object.entries(wordMap)) {
            if (s.includes(word)) return num;
        }
        const ordinalMatch = s.match(/(\d+)\s*(st|nd|rd|th)/);
        if (ordinalMatch) return ordinalMatch[1];
        const numMatch = s.match(/(\d+)/);
        if (numMatch) return numMatch[1];
        return '1';
    }

    let vehicleClass = data.class || 'NA';
    if (vehicleClass !== 'NA') {
        const upper = String(vehicleClass).toUpperCase();
        if (upper.includes('M-CYCLE') || upper.includes('2WN') || upper.includes('SCOOTER') || upper.includes('MOTORCYCLE')) {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (upper.includes('MOTOR CAR') || upper.includes('MOTOR CAB') || upper.includes('LMV') || upper.includes('4WN')) {
            vehicleClass = 'Motor Cab';
        } else if (upper.includes('HGV') || upper.includes('GOODS')) {
            vehicleClass = 'Goods Carrier(HGV)';
        }
    }

    const regnNo = safeString(data.reg_number || 'NA');
    let stateCode = data.rto_code || 'NA';
    if (stateCode && stateCode.length > 2) {
        stateCode = String(stateCode).substring(0, 2).toUpperCase();
    } else if (regnNo && regnNo !== 'NA' && regnNo.length >= 2) {
        stateCode = regnNo.substring(0, 2).toUpperCase();
    }

    let fatherName = data.father_name || 'NA';
    if (fatherName && fatherName !== 'NA') {
        fatherName = String(fatherName).replace(/^\s*[SDWC]\/O\.?\s*/i, '').trim() || 'NA';
    }

    const financerRaw = data.financer || 'NA';
    const financerDetails = (financerRaw === 'ON CASH' || financerRaw === '' || financerRaw === 'NA') ? 'NA' : financerRaw;

    let vehicleStatus = data.rc_status || 'NA';
    if (String(vehicleStatus).toUpperCase() === 'ACTIVE') vehicleStatus = 'Active';

    // engine/chassis intentionally NOT taken (user request + usually masked)
    return {
        regnNo: regnNo,
        dateOfRegn: toDDMMYYYY(data.reg_date),
        regnValidity: toDDMMYYYY(data.fitness_upto),
        chassisNumber: 'NA',   // NEVER from lodi
        engineNumber: 'NA',    // NEVER from lodi
        ownerName: safeString(data.owner_name || 'NA'),
        sonOf: safeString(fatherName),
        address: 'NA',
        ownerSerial: parseOwnerSerial(data.owner_serial || data.owner_count),
        maker: safeString(data.make || 'NA'),
        model: safeString(data.model || 'NA'),
        fuelType: safeString(data.fuel || 'NA'),
        vehicleClass: vehicleClass,
        cylinders: safeString(data.cylinders || 'NA'),
        cubicCapacity: safeString(data.cc ? String(data.cc).replace(/\.0$/, '') : 'NA'),
        manufacturingDate: 'NA',
        manufacturerDate: 'NA',
        stateCode: stateCode,
        normsType: safeString(data.emission_norm || 'NA'),
        registeredAt: safeString(data.rto || 'NA'),
        seatCapacity: safeString(data.seats || 'NA'),
        unladenWeight: safeString(data.unladen_weight || 'NA'),
        wheelbase: 'NA',
        bodyType: safeString(data.body_type || 'NA'),
        color: safeString(data.color || 'NA'),
        financerDetails: safeString(financerDetails),
        financed: financerDetails !== 'NA',
        insuranceCompany: safeString(data.insurance_company || 'NA'),
        insurancePolicyNumber: safeString(data.insurance_no || 'NA'),
        insuranceExpiryDate: toDDMMYYYY(data.insurance_expiry),
        insuranceUpto: toDDMMYYYY(data.insurance_expiry),
        pucNumber: safeString(data.pucc_number || 'NA'),
        pucExpiryDate: toDDMMYYYY(data.pucc_expiry),
        fitnessExpiryDate: toDDMMYYYY(data.fitness_upto),
        fitUpTo: toDDMMYYYY(data.fitness_upto),
        taxPaidUpto: toDDMMYYYY(data.tax_upto),
        taxUpto: toDDMMYYYY(data.tax_upto),
        vehicleStatus: vehicleStatus,
        blacklistStatus: safeString(data.blacklist_details || 'NA'),
        permitType: safeString(data.permit_type || 'NA'),
        permitNumber: safeString(data.permit_no || 'NA'),
        permitIssueDate: toDDMMYYYY(data.permit_issued_dt),
        permitValidFrom: toDDMMYYYY(data.permit_valid_from),
        permitValidUpto: toDDMMYYYY(data.permit_valid_upto),
        vehicleCategory: safeString(data.class || 'NA'),
        vehicleGrossWeight: 'NA',
        sleeperCapacity: safeString(data.sleeping_capacity || '0'),
        standingCapacity: '0',
        yearOfPurchase: 'NA',
        pincode: 'NA',
        city: 'NA',
        state: stateCode !== 'NA' ? (STATE_MAP[stateCode] || 'NA') : 'NA',
        vehicleAge: safeString(data.vehicle_age || 'NA'),
        variant: safeString(data.variant || 'NA'),
        nocDetails: safeString(data.noc_details || 'NA')
    };
}

// ============ 91-AZURE EXTRACTOR (all-fields fallback) ============
function extractVehicleDataFrom91Azure(response) {
    const d = response?.data || {};
    const pick = (...values) => {
        for (const value of values) {
            if (value === null || value === undefined) continue;
            const text = String(value).trim();
            if (text && !/^(NA|N\/A|NULL|UNDEFINED)$/i.test(text)) return text;
        }
        return 'NA';
    };
    const toDDMMYYYY = (value) => {
        const text = pick(value);
        let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/);
        if (match) return `${match[3].padStart(2, '0')}/${match[2].padStart(2, '0')}/${match[1]}`;
        match = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
        if (match) return `${match[1].padStart(2, '0')}/${match[2].padStart(2, '0')}/${match[3]}`;
        match = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
        if (match) {
            const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
            return `${match[1].padStart(2, '0')}/${months[match[2].toLowerCase()] || match[2]}/${match[3]}`;
        }
        return text;
    };
    const toMonthYear = (value) => {
        const text = pick(value);
        let match = text.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?(?:T.*)?$/);
        if (match) return `${match[2].padStart(2, '0')}/${match[1]}`;
        match = text.match(/^(\d{1,2})\/(\d{4})$/);
        if (match) return `${match[1].padStart(2, '0')}/${match[2]}`;
        match = text.match(/^([A-Za-z]{3})\s+(\d{4})$/);
        if (match) {
            const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
            return `${months[match[1].toLowerCase()] || match[1]}/${match[2]}`;
        }
        return text;
    };

    const regnNo = pick(d.rc_number, d.registration_number);
    const address = pick(d.present_address, d.permanent_address);
    const stateCodeRaw = pick(d.rtoData?.state?.state_code, d.rto_code, regnNo.slice(0, 2));
    const stateCode = stateCodeRaw === 'NA' ? 'NA' : stateCodeRaw.slice(0, 2).toUpperCase();
    const state = pick(d.rtoData?.state?.state_name, STATE_MAP[stateCode]);
    const engine = d.response_metadata?.masked_engine ? 'NA' : pick(d.vehicle_engine_number);
    const chassis = d.response_metadata?.masked_chassis ? 'NA' : pick(d.vehicle_chasi_number);
    const maskedId = (value) => /X{3,}|\*{3,}|[*●•]/i.test(String(value));
    const financerDetails = pick(d.financer);
    const financed = d.financed === true || /^(true|yes|1)$/i.test(String(d.financed)) || financerDetails !== 'NA';
    const fitnessExpiry = toDDMMYYYY(d.fit_up_to);
    const insuranceExpiry = toDDMMYYYY(d.insurance_upto || d.sell_car?.insurance?.expiry);
    const pucExpiry = toDDMMYYYY(d.pucc_upto);
    const pincode = address.match(/\b\d{6}\b/)?.[0] || 'NA';
    const variant = pick(d.variant?.variant_name, d.variant?.name, d.modelData?.v_model_display_name);

    return {
        regnNo,
        dateOfRegn: toDDMMYYYY(d.registration_date),
        engineNumber: maskedId(engine) ? 'NA' : engine,
        chassisNumber: maskedId(chassis) ? 'NA' : chassis,
        regnValidity: fitnessExpiry,
        ownerName: pick(d.owner_name),
        sonOf: pick(d.father_name),
        address,
        ownerSerial: pick(d.owner_number),
        maker: pick(d.maker_description, d.makeData?.v_make_display_name),
        model: pick(d.maker_model, d.modelData?.v_model_display_name),
        fuelType: pick(d.fuel_type, d.sell_car?.fuel_type),
        vehicleClass: pick(d.vehicle_category_description, d.vehicle_category),
        cylinders: pick(d.no_cylinders),
        cubicCapacity: pick(d.cubic_capacity),
        manufacturingDate: toMonthYear(d.manufacturing_date_formatted || d.manufacturing_date),
        manufacturerDate: toMonthYear(d.manufacturing_date_formatted || d.manufacturing_date),
        stateCode,
        normsType: pick(d.norms_type),
        registeredAt: pick(d.registered_at, d.rtoData?.rto?.rto_name),
        seatCapacity: pick(d.seat_capacity),
        unladenWeight: pick(d.unladen_weight),
        wheelbase: pick(d.wheelbase),
        bodyType: pick(d.body_type),
        color: pick(d.color),
        financerDetails,
        financed,
        insuranceCompany: pick(d.insurance_company),
        insurancePolicyNumber: pick(d.insurance_policy_number),
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: insuranceExpiry,
        pucNumber: pick(d.pucc_number),
        pucExpiryDate: pucExpiry,
        fitnessExpiryDate: fitnessExpiry,
        fitUpTo: fitnessExpiry,
        taxPaidUpto: toDDMMYYYY(d.tax_paid_upto || d.tax_upto),
        taxUpto: toDDMMYYYY(d.tax_upto || d.tax_paid_upto),
        vehicleStatus: pick(d.rc_status),
        blacklistStatus: pick(d.blacklist_status),
        permitType: pick(d.permit_type),
        permitNumber: pick(d.permit_number, d.national_permit_number),
        permitIssueDate: toDDMMYYYY(d.permit_issue_date),
        permitValidFrom: toDDMMYYYY(d.permit_valid_from),
        permitValidUpto: toDDMMYYYY(d.permit_valid_upto, d.national_permit_upto),
        vehicleCategory: pick(d.vehicle_category_description, d.vehicle_category),
        vehicleGrossWeight: pick(d.vehicle_gross_weight),
        sleeperCapacity: pick(d.sleeper_capacity),
        standingCapacity: pick(d.standing_capacity),
        yearOfPurchase: pick(d.yearofPurchase, d.sell_car?.manufacturing_year),
        pincode,
        city: 'NA',
        state,
        vehicleAge: 'NA',
        variant,
        nocDetails: pick(d.noc_details)
    };
}

function extractVehicleData(data, source) {
    if (source === 'v2') {
        const signzyData = data.meta_data?.signzy_response?.result || {};
        let vehicleClass = '';
        if (signzyData.class) {
            vehicleClass = safeString(signzyData.class);
        } else if (signzyData.vehicleCategory) {
            const category = safeString(signzyData.vehicleCategory);
            if (category === '2WN') {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (category === '4WN') {
                vehicleClass = 'Motor Cab';
            } else {
                vehicleClass = category;
            }
        } else if (data.is_two_wheeler === true) {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (data.is_four_wheeler === true) {
            vehicleClass = 'Motor Cab';
        }
        if (!vehicleClass) {
            if (data.vehicle_details?.vehicle_type === 'two_wheeler') {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (data.vehicle_details?.vehicle_type === 'four_wheeler') {
                vehicleClass = 'Motor Cab';
            }
        }
        return {
            regnNo: safeString(signzyData.regNo || data.registration_number || data.registration_no),
            dateOfRegn: formatDate(safeString(signzyData.regDate || data.registration_date || data.vehicle_details?.registration_date)),
            regnValidity: formatDate(safeString(signzyData.rcExpiryDate)),
            chassisNumber: safeString(signzyData.chassis || data.chassis_number || data.vehicle_details?.chassis_no),
            engineNumber: safeString(signzyData.engine || data.engine_number || data.vehicle_details?.engine_no),
            ownerName: safeString(signzyData.owner || data.customer_details?.full_name || 'NA'),
            sonOf: safeString(signzyData.ownerFatherName || data.nominee_details?.name || 'NA'),
            address: safeString(signzyData.presentAddress || signzyData.permanentAddress || data.customer_details?.communication_address?.address_line || 'NA'),
            maker: safeString(signzyData.vehicleManufacturerName || 'NA'),
            model: safeString(signzyData.model || 'NA'),
            fuelType: safeString(signzyData.type || 'NA'),
            vehicleClass: vehicleClass || 'NA',
            cylinders: safeString(signzyData.vehicleCylindersNo || 'NA'),
            cubicCapacity: safeString(signzyData.vehicleCubicCapacity || 'NA'),
            manufacturingDate: formatDate(safeString(signzyData.vehicleManufacturingMonthYear || data.manufactured_year || data.vehicle_details?.manufacture_date)),
            stateCode: safeString(signzyData.rtoCode || data.rb_rto_code || (signzyData.regNo || '').substring(0, 2).toUpperCase()),
            normsType: safeString(signzyData.normsType || 'NA'),
            registeredAt: safeString(signzyData.regAuthority || 'NA'),
            seatCapacity: safeString(signzyData.vehicleSeatCapacity || 'NA'),
            unladenWeight: safeString(signzyData.unladenWeight || 'NA'),
            wheelbase: safeString(signzyData.wheelbase || 'NA'),
            bodyType: safeString(signzyData.bodyType || data.vehicle_details?.vehicle_type || 'NA'),
            color: safeString(signzyData.vehicleColour || data.vehicle_details?.vehicle_color || 'NA'),
            financerDetails: safeString(signzyData.rcFinancer || data.vehicle_details?.financer_details || 'NA'),
            ownerSerial: '1',
            insuranceCompany: 'NA',
            insurancePolicyNumber: 'NA',
            insuranceExpiryDate: 'NA',
            pucNumber: 'NA',
            pucExpiryDate: 'NA',
            fitnessExpiryDate: 'NA',
            vehicleStatus: 'NA',
            pincode: 'NA',
            city: 'NA',
            state: 'NA',
            vehicleAge: 'NA',
            variant: 'NA',
            manufacturerDate: 'NA'
        };
    } else if (source === 'v3') {
        const vahanResponse = data.data?.vahanresponse || {};
        const vahanData = vahanResponse.data?.vahan_data || {};
        const regDetails = vahanResponse.data?.registration_details || {};
        const mmvDetails = vahanResponse.data?.mmv_details || {};
        let parsedResponse = {};
        try {
            if (vahanData.response) {
                parsedResponse = JSON.parse(vahanData.response).result || {};
            }
        } catch (e) {}
        let ownerName = 'NA';
        if (regDetails.user_name && regDetails.user_name !== 'NA') {
            ownerName = regDetails.user_name;
        } else if (parsedResponse.user_name && parsedResponse.user_name !== 'NA') {
            ownerName = parsedResponse.user_name;
        } else if (vahanData.user_name && vahanData.user_name !== 'NA') {
            ownerName = vahanData.user_name;
        } else if (parsedResponse.user_first_name || parsedResponse.user_second_name) {
            ownerName = `${parsedResponse.user_first_name || ''} ${parsedResponse.user_second_name || ''}`.trim();
            if (!ownerName) ownerName = 'NA';
        }
        let fatherName = 'NA';
        if (regDetails.user_father_name && regDetails.user_father_name !== 'NA') {
            fatherName = regDetails.user_father_name;
        } else if (vahanData.father_name && vahanData.father_name !== 'NA') {
            fatherName = vahanData.father_name;
        } else if (parsedResponse.father_name && parsedResponse.father_name !== 'NA') {
            fatherName = parsedResponse.father_name;
        }
        if (fatherName !== 'NA') {
            fatherName = String(fatherName).replace(/^\s*[SDWC]\/O\.?\s*/i, '').trim();
            if (fatherName === '') fatherName = 'NA';
        }
        let address = 'NA';
        const presentAddr = vahanData.user_present_address || parsedResponse.user_present_address || '';
        const permAddr = vahanData.user_permanent_address || parsedResponse.user_permanent_address || '';
        if (presentAddr && presentAddr !== 'NA' && presentAddr !== '' && presentAddr !== ', 999999') {
            address = presentAddr;
        } else if (permAddr && permAddr !== 'NA' && permAddr !== '' && permAddr !== ', 999999') {
            address = permAddr;
        } else if (regDetails.extra) {
            try {
                const extra = JSON.parse(regDetails.extra);
                if (extra.customer_details?.address && extra.customer_details.address !== ', 999999') {
                    address = extra.customer_details.address;
                }
            } catch (e) {}
        }
        let fuelType = 'NA';
        if (regDetails.fuel_type && regDetails.fuel_type !== 'NA') {
            fuelType = regDetails.fuel_type;
        } else if (vahanData.vehicle_fuel_description && vahanData.vehicle_fuel_description !== 'NA') {
            fuelType = vahanData.vehicle_fuel_description;
        } else if (mmvDetails.fuel_type && mmvDetails.fuel_type !== 'NA') {
            fuelType = mmvDetails.fuel_type;
        }
        let vehicleClass = 'NA';
        if (regDetails.vehicle_class_description && regDetails.vehicle_class_description !== 'NA') {
            vehicleClass = regDetails.vehicle_class_description;
            if (vehicleClass.includes('M-Cycle') || vehicleClass.includes('2WN')) {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (vehicleClass.includes('Motor Cab') || vehicleClass.includes('4WN')) {
                vehicleClass = 'Motor Cab';
            }
        } else if (vahanData.vehicle_class_description && vahanData.vehicle_class_description !== 'NA') {
            vehicleClass = vahanData.vehicle_class_description;
            if (vehicleClass.includes('M-Cycle') || vehicleClass.includes('2WN')) {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (vehicleClass.includes('Motor Cab') || vehicleClass.includes('4WN')) {
                vehicleClass = 'Motor Cab';
            }
        } else if (mmvDetails.vehicle_category) {
            if (mmvDetails.vehicle_category === '2W') {
                vehicleClass = 'Motorcycle/Scooter';
            } else if (mmvDetails.vehicle_category === '4W') {
                vehicleClass = 'Motor Cab';
            }
        }
        let manufacturingDate = 'NA';
        if (regDetails.manufacture_date && regDetails.manufacture_date !== 'NA') {
            manufacturingDate = formatDate(regDetails.manufacture_date);
        } else if (vahanData.vehicle_manufactured_date && vahanData.vehicle_manufactured_date !== 'NA') {
            manufacturingDate = formatDate(vahanData.vehicle_manufactured_date);
        } else if (parsedResponse.vehicle_manufactured_date && parsedResponse.vehicle_manufactured_date !== 'NA') {
            manufacturingDate = formatDate(parsedResponse.vehicle_manufactured_date);
        }
        let maker = 'NA';
        if (vahanData.vehicle_maker_description && vahanData.vehicle_maker_description !== 'NA') {
            maker = vahanData.vehicle_maker_description;
        } else if (regDetails.vehicle_make && regDetails.vehicle_make !== 'NA') {
            maker = regDetails.vehicle_make;
        } else if (mmvDetails.manufacturer_name && mmvDetails.manufacturer_name !== 'NA') {
            maker = mmvDetails.manufacturer_name;
        }
        let model = 'NA';
        if (vahanData.vehicle_make_model && vahanData.vehicle_make_model !== 'NA') {
            model = vahanData.vehicle_make_model;
        } else if (regDetails.vehicle_model && regDetails.vehicle_model !== 'NA') {
            model = regDetails.vehicle_model;
        } else if (mmvDetails.model_name && mmvDetails.model_name !== 'NA') {
            model = mmvDetails.model_name;
        }
        let regnValidity = 'NA';
        if (vahanData.rc_expiry_date && vahanData.rc_expiry_date !== 'NA') {
            regnValidity = formatDate(vahanData.rc_expiry_date);
        } else if (parsedResponse.rc_expiry_date && parsedResponse.rc_expiry_date !== 'NA') {
            regnValidity = formatDate(parsedResponse.rc_expiry_date);
        }
        return {
            regnNo: safeString(regDetails.registration_number || vahanData.rc_registration_number || data.vehicle_number || 'NA'),
            dateOfRegn: formatDate(safeString(regDetails.registration_date || vahanData.rc_registration_date || parsedResponse.rc_registration_date || 'NA')),
            regnValidity: regnValidity,
            chassisNumber: safeString(regDetails.chassis_number || vahanData.rc_chassis_number || parsedResponse.rc_chassis_number || 'NA'),
            engineNumber: safeString(regDetails.engine_number || vahanData.rc_engine_number || parsedResponse.rc_engine_number || 'NA'),
            ownerName: ownerName,
            sonOf: fatherName,
            address: address,
            maker: maker,
            model: model,
            fuelType: fuelType,
            vehicleClass: vehicleClass,
            cylinders: safeString(vahanData.vehicle_number_of_cylinders || parsedResponse.vehicle_number_of_cylinders || mmvDetails.cylinders || 'NA'),
            cubicCapacity: safeString(regDetails.cubic_capacity || vahanData.vehicle_cubic_capacity || parsedResponse.vehicle_cubic_capacity || mmvDetails.cc || 'NA'),
            manufacturingDate: manufacturingDate,
            stateCode: safeString(vahanData.rc_state_code || parsedResponse.rc_state_code || regDetails.rto_code || (regDetails.registration_number || '').substring(0, 2).toUpperCase()),
            normsType: safeString(vahanData.norms_description || parsedResponse.norms_description || 'NA'),
            registeredAt: safeString(vahanData.rc_registration_location || parsedResponse.rc_registration_location || 'NA'),
            seatCapacity: safeString(regDetails.seating_capacity || vahanData.vehicle_seating_capacity || parsedResponse.vehicle_seating_capacity || mmvDetails.seating_capacity || 'NA'),
            unladenWeight: safeString(vahanData.vehicle_unladen_weight || parsedResponse.vehicle_unladen_weight || 'NA'),
            wheelbase: safeString(vahanData.vehicle_wheelbase || parsedResponse.vehicle_wheelbase || 'NA'),
            bodyType: safeString(vahanData.body_type_description || parsedResponse.body_type_description || mmvDetails.body_type || 'NA'),
            color: safeString(regDetails.vehicle_color || vahanData.vehicle_color || parsedResponse.vehicle_color || 'NA'),
            financerDetails: safeString(vahanData.financer || parsedResponse.financer || regDetails.financier_details || 'NA'),
            ownerSerial: safeString(vahanData.vehicle_owner_number || parsedResponse.vehicle_owner_number || '1'),
            insuranceCompany: safeString(vahanData.insurance_company || parsedResponse.insurance?.company || 'NA'),
            insurancePolicyNumber: safeString(vahanData.insurance_policy_number || parsedResponse.insurance?.policy_number || 'NA'),
            insuranceExpiryDate: formatDate(safeString(vahanData.insurance_expiry_date || parsedResponse.insurance?.expiry_date || 'NA')),
            pucNumber: safeString(vahanData.rc_pucc_no || parsedResponse.rc_pucc_no || 'NA'),
            pucExpiryDate: formatDate(safeString(vahanData.rc_pucc_expiry_date || parsedResponse.rc_pucc_expiry_date || 'NA')),
            fitnessExpiryDate: formatDate(safeString(vahanData.rc_fit_upto || parsedResponse.rc_fit_upto || 'NA')),
            vehicleStatus: safeString(vahanData.rc_status || parsedResponse.rc_status || 'NA'),
            pincode: safeString(vahanData.pincode || parsedResponse.pincode || regDetails.pincode || 'NA'),
            city: safeString(vahanData.city || parsedResponse.city || regDetails.city || 'NA'),
            state: safeString(vahanData.state || parsedResponse.state || regDetails.state || 'NA'),
            vehicleAge: safeString(vahanData.vehicle_age || parsedResponse.vehicle_age || 'NA'),
            variant: safeString(mmvDetails.variant_name || 'NA'),
            manufacturerDate: safeString(regDetails.manufacture_date || 'NA')
        };
    } else if (source === 'v4') {
        const regResult = data.registrationResult || {};
        const premiumReq = data.premiumRequest?.motorPremiumRequest || {};
        const ownerName = `${regResult.ownerFirstName || ''} ${regResult.ownerLastName || ''}`.trim();
        let vehicleClass = '';
        if (regResult.vertical === 'TW') {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (regResult.vertical === 'CV') {
            vehicleClass = 'Motor Cab';
        } else if (premiumReq.cvVehicleClass) {
            vehicleClass = premiumReq.cvVehicleClass;
        } else if (regResult.cvVehicleClass) {
            vehicleClass = regResult.cvVehicleClass;
        } else if (premiumReq.cvWheels === '2' || premiumReq.cvVehicleType === '2W') {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (premiumReq.cvWheels === '4' || premiumReq.cvVehicleType === '4W') {
            vehicleClass = 'Motor Cab';
        } else {
            vehicleClass = 'NA';
        }
        return {
            regnNo: safeString(regResult.registrationNo || premiumReq.registrationNo),
            dateOfRegn: formatDate(safeString(regResult.registrationDate || premiumReq.registrationDate)),
            regnValidity: '',
            chassisNumber: safeString(regResult.chasisno),
            engineNumber: safeString(regResult.engineno),
            ownerName: safeString(ownerName || 'NA'),
            sonOf: 'NA',
            address: safeString(regResult.corrAddress || regResult.permanentAddress || 'NA'),
            maker: safeString(regResult.make || premiumReq.make),
            model: safeString(regResult.model || premiumReq.model),
            fuelType: safeString(regResult.fuel || premiumReq.fuel),
            vehicleClass: vehicleClass,
            cylinders: safeString(regResult.cylinders || premiumReq.cylinders || 'NA'),
            cubicCapacity: safeString(regResult.cubicCapacity || premiumReq.cubicCapacity),
            manufacturingDate: formatDate(safeString(regResult.year || premiumReq.year)),
            stateCode: safeString(regResult.reg1 || (regResult.registrationNo || '').substring(0, 2).toUpperCase()),
            normsType: safeString(regResult.normsType || premiumReq.normsType || 'NA'),
            registeredAt: safeString(regResult.rto?.lntLoc || premiumReq.rtoDesp || ''),
            seatCapacity: safeString(regResult.seatingCapacity || premiumReq.carryingCapacity),
            unladenWeight: safeString(regResult.unladenWeight || ''),
            wheelbase: safeString(regResult.wheelbase || ''),
            bodyType: safeString(regResult.bodyType || ''),
            color: safeString(regResult.vehicleColour || ''),
            financerDetails: safeString(regResult.financierName || 'NA'),
            ownerSerial: '1',
            insuranceCompany: 'NA',
            insurancePolicyNumber: 'NA',
            insuranceExpiryDate: 'NA',
            pucNumber: 'NA',
            pucExpiryDate: 'NA',
            fitnessExpiryDate: 'NA',
            vehicleStatus: 'NA',
            pincode: 'NA',
            city: 'NA',
            state: 'NA',
            vehicleAge: 'NA',
            variant: 'NA',
            manufacturerDate: 'NA'
        };
    }
    return {};
}

// ============ KKN KN EXTRACTOR (engine + chassis priority) ============
function extractVehicleDataFromKknkn(data) {
    const resp = data?.data?.response || data?.response || {};
    if (!resp || (!resp.chassis && !resp.engine && !resp.regNo && !resp.owner)) {
        return null;
    }

    let dateOfRegn = resp.regDate || 'NA';
    if (dateOfRegn && dateOfRegn !== 'NA') {
        const parts = String(dateOfRegn).split('/');
        if (parts.length === 3) {
            dateOfRegn = `${parts[0].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${parts[2]}`;
        }
    }

    let manufacturingDate = 'NA';
    if (resp.manufacturerMonthYear) {
        manufacturingDate = String(resp.manufacturerMonthYear);
    } else if (resp.manufacturerYear) {
        manufacturingDate = `01/${resp.manufacturerYear}`;
    }

    let vehicleClass = resp.vehicleClass || 'NA';
    if (vehicleClass !== 'NA') {
        const upper = String(vehicleClass).toUpperCase();
        if (upper.includes('M-CYCLE') || upper.includes('2WN') || upper.includes('SCOOTER') || upper.includes('MOTORCYCLE')) {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (upper.includes('MOTOR CAR') || upper.includes('MOTOR CAB') || upper.includes('LMV') || upper.includes('4WN')) {
            vehicleClass = 'Motor Cab';
        } else if (upper.includes('HGV') || upper.includes('GOODS')) {
            vehicleClass = 'Goods Carrier(HGV)';
        }
    }

    const regnNo = safeString(resp.regNo || data.vehicle_number || 'NA');
    let stateCode = 'NA';
    if (regnNo && regnNo !== 'NA' && regnNo.length >= 2) {
        stateCode = regnNo.substring(0, 2).toUpperCase();
    }

    return {
        regnNo: regnNo,
        dateOfRegn: dateOfRegn,
        regnValidity: 'NA',
        chassisNumber: safeString(resp.chassis || 'NA'),
        engineNumber: safeString(resp.engine || 'NA'),
        ownerName: safeString(resp.owner || 'NA'),
        sonOf: safeString(resp.ownerFatherName || 'NA'),
        address: safeString(resp.presentAddress || resp.permAddress || 'NA'),
        ownerSerial: '1',
        maker: safeString(resp.manufacturer || 'NA'),
        model: safeString(resp.vehicle || 'NA'),
        fuelType: safeString(resp.fuelType || 'NA'),
        vehicleClass: vehicleClass,
        cylinders: 'NA',
        cubicCapacity: safeString(resp.cubicCapacity != null ? String(resp.cubicCapacity) : 'NA'),
        manufacturingDate: manufacturingDate,
        manufacturerDate: manufacturingDate,
        stateCode: stateCode,
        normsType: 'NA',
        registeredAt: safeString(resp.rtoData?.rtoName || resp.regAuthority || 'NA'),
        seatCapacity: safeString(resp.seatCapacity != null ? String(resp.seatCapacity) : 'NA'),
        unladenWeight: 'NA',
        wheelbase: 'NA',
        bodyType: 'NA',
        color: safeString(resp.color || 'NA'),
        financerDetails: safeString(resp.financerName || 'NA'),
        financed: !!(resp.financerName && resp.financerName !== ''),
        insuranceCompany: safeString(resp.insuranceCompanyName || 'NA'),
        insurancePolicyNumber: safeString(resp.insurancePolicyNumber || 'NA'),
        insuranceExpiryDate: safeString(resp.insuranceUpto || 'NA'),
        insuranceUpto: safeString(resp.insuranceUpto || 'NA'),
        pucNumber: safeString(resp.puccNumber || 'NA'),
        pucExpiryDate: safeString(resp.puccValidUpto || 'NA'),
        fitnessExpiryDate: 'NA',
        fitUpTo: 'NA',
        taxPaidUpto: 'NA',
        taxUpto: 'NA',
        vehicleStatus: safeString(resp.statusDesc || resp.status || 'NA'),
        blacklistStatus: 'NA',
        permitType: 'NA',
        permitNumber: 'NA',
        permitIssueDate: 'NA',
        permitValidFrom: 'NA',
        permitValidUpto: 'NA',
        vehicleCategory: safeString(resp.vehicleType || 'NA'),
        vehicleGrossWeight: 'NA',
        sleeperCapacity: '0',
        standingCapacity: '0',
        yearOfPurchase: safeString(resp.manufacturerYear || 'NA'),
        pincode: safeString(resp.pincode || 'NA'),
        city: 'NA',
        state: stateCode !== 'NA' ? (STATE_MAP[stateCode] || 'NA') : 'NA',
        vehicleAge: safeString(resp.vehicleAge || 'NA'),
        variant: safeString(resp.variant || 'NA')
    };
}

// ============ LODI-ALPHA EXTRACTOR (fill missing details — NO engine/chassis) ============
function extractVehicleDataFromLodi(data) {
    if (!data || data.status !== true) return null;

    function toDDMMYYYY(val) {
        if (!val || val === 'NA' || val === '' || val === null) return 'NA';
        const s = String(val).trim();
        // DD-Mon-YYYY e.g. 25-Apr-2017
        let m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
        if (m) {
            const months = { 'Jan': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'May': '05', 'Jun': '06',
                            'Jul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Nov': '11', 'Dec': '12' };
            return `${m[1].padStart(2, '0')}/${months[m[2]] || m[2]}/${m[3]}`;
        }
        // YYYY-MM-DD
        m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (m) return `${m[3]}/${m[2]}/${m[1]}`;
        // already DD/MM/YYYY
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s;
        m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (m) return `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
        return s;
    }

    function parseOwnerSerial(val) {
        if (!val || val === 'NA' || val === '') return '1';
        const s = String(val).trim().toLowerCase();
        const wordMap = {
            'first': '1', 'second': '2', 'third': '3', 'fourth': '4',
            'fifth': '5', 'sixth': '6', 'seventh': '7', 'eighth': '8',
            'ninth': '9', 'tenth': '10'
        };
        for (const [word, num] of Object.entries(wordMap)) {
            if (s.includes(word)) return num;
        }
        const ordinalMatch = s.match(/(\d+)\s*(st|nd|rd|th)/);
        if (ordinalMatch) return ordinalMatch[1];
        const numMatch = s.match(/(\d+)/);
        if (numMatch) return numMatch[1];
        return '1';
    }

    let vehicleClass = data.class || 'NA';
    if (vehicleClass !== 'NA') {
        const upper = String(vehicleClass).toUpperCase();
        if (upper.includes('M-CYCLE') || upper.includes('2WN') || upper.includes('SCOOTER') || upper.includes('MOTORCYCLE')) {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (upper.includes('MOTOR CAR') || upper.includes('MOTOR CAB') || upper.includes('LMV') || upper.includes('4WN')) {
            vehicleClass = 'Motor Cab';
        } else if (upper.includes('HGV') || upper.includes('GOODS')) {
            vehicleClass = 'Goods Carrier(HGV)';
        }
    }

    const regnNo = safeString(data.reg_number || 'NA');
    let stateCode = data.rto_code || 'NA';
    if (stateCode && stateCode.length > 2) {
        stateCode = String(stateCode).substring(0, 2).toUpperCase();
    } else if (regnNo && regnNo !== 'NA' && regnNo.length >= 2) {
        stateCode = regnNo.substring(0, 2).toUpperCase();
    }

    let fatherName = data.father_name || 'NA';
    if (fatherName && fatherName !== 'NA') {
        fatherName = String(fatherName).replace(/^\s*[SDWC]\/O\.?\s*/i, '').trim() || 'NA';
    }

    const financerRaw = data.financer || 'NA';
    const financerDetails = (financerRaw === 'ON CASH' || financerRaw === '' || financerRaw === 'NA') ? 'NA' : financerRaw;

    let vehicleStatus = data.rc_status || 'NA';
    if (String(vehicleStatus).toUpperCase() === 'ACTIVE') vehicleStatus = 'Active';

    // engine/chassis intentionally NOT taken (user request + usually masked)
    return {
        regnNo: regnNo,
        dateOfRegn: toDDMMYYYY(data.reg_date),
        regnValidity: toDDMMYYYY(data.fitness_upto),
        chassisNumber: 'NA',   // NEVER from lodi
        engineNumber: 'NA',    // NEVER from lodi
        ownerName: safeString(data.owner_name || 'NA'),
        sonOf: safeString(fatherName),
        address: 'NA',
        ownerSerial: parseOwnerSerial(data.owner_serial || data.owner_count),
        maker: safeString(data.make || 'NA'),
        model: safeString(data.model || 'NA'),
        fuelType: safeString(data.fuel || 'NA'),
        vehicleClass: vehicleClass,
        cylinders: safeString(data.cylinders || 'NA'),
        cubicCapacity: safeString(data.cc ? String(data.cc).replace(/\.0$/, '') : 'NA'),
        manufacturingDate: 'NA',
        manufacturerDate: 'NA',
        stateCode: stateCode,
        normsType: safeString(data.emission_norm || 'NA'),
        registeredAt: safeString(data.rto || 'NA'),
        seatCapacity: safeString(data.seats || 'NA'),
        unladenWeight: safeString(data.unladen_weight || 'NA'),
        wheelbase: 'NA',
        bodyType: safeString(data.body_type || 'NA'),
        color: safeString(data.color || 'NA'),
        financerDetails: safeString(financerDetails),
        financed: financerDetails !== 'NA',
        insuranceCompany: safeString(data.insurance_company || 'NA'),
        insurancePolicyNumber: safeString(data.insurance_no || 'NA'),
        insuranceExpiryDate: toDDMMYYYY(data.insurance_expiry),
        insuranceUpto: toDDMMYYYY(data.insurance_expiry),
        pucNumber: safeString(data.pucc_number || 'NA'),
        pucExpiryDate: toDDMMYYYY(data.pucc_expiry),
        fitnessExpiryDate: toDDMMYYYY(data.fitness_upto),
        fitUpTo: toDDMMYYYY(data.fitness_upto),
        taxPaidUpto: toDDMMYYYY(data.tax_upto),
        taxUpto: toDDMMYYYY(data.tax_upto),
        vehicleStatus: vehicleStatus,
        blacklistStatus: safeString(data.blacklist_details || 'NA'),
        permitType: safeString(data.permit_type || 'NA'),
        permitNumber: safeString(data.permit_no || 'NA'),
        permitIssueDate: toDDMMYYYY(data.permit_issued_dt),
        permitValidFrom: toDDMMYYYY(data.permit_valid_from),
        permitValidUpto: toDDMMYYYY(data.permit_valid_upto),
        vehicleCategory: safeString(data.class || 'NA'),
        vehicleGrossWeight: 'NA',
        sleeperCapacity: safeString(data.sleeping_capacity || '0'),
        standingCapacity: '0',
        yearOfPurchase: 'NA',
        pincode: 'NA',
        city: 'NA',
        state: stateCode !== 'NA' ? (STATE_MAP[stateCode] || 'NA') : 'NA',
        vehicleAge: safeString(data.vehicle_age || 'NA'),
        variant: safeString(data.variant || 'NA'),
        nocDetails: safeString(data.noc_details || 'NA')
    };
}

// ============ 91-AZURE EXTRACTOR (all-fields fallback) ============
function extractVehicleDataFrom91Azure(response) {
    const d = response?.data || {};
    const pick = (...values) => {
        for (const value of values) {
            if (value === null || value === undefined) continue;
            const text = String(value).trim();
            if (text && !/^(NA|N\/A|NULL|UNDEFINED)$/i.test(text)) return text;
        }
        return 'NA';
    };
    const toDDMMYYYY = (value) => {
        const text = pick(value);
        let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/);
        if (match) return `${match[3].padStart(2, '0')}/${match[2].padStart(2, '0')}/${match[1]}`;
        match = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
        if (match) return `${match[1].padStart(2, '0')}/${match[2].padStart(2, '0')}/${match[3]}`;
        match = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
        if (match) {
            const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
            return `${match[1].padStart(2, '0')}/${months[match[2].toLowerCase()] || match[2]}/${match[3]}`;
        }
        return text;
    };
    const toMonthYear = (value) => {
        const text = pick(value);
        let match = text.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?(?:T.*)?$/);
        if (match) return `${match[2].padStart(2, '0')}/${match[1]}`;
        match = text.match(/^(\d{1,2})\/(\d{4})$/);
        if (match) return `${match[1].padStart(2, '0')}/${match[2]}`;
        match = text.match(/^([A-Za-z]{3})\s+(\d{4})$/);
        if (match) {
            const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
            return `${months[match[1].toLowerCase()] || match[1]}/${match[2]}`;
        }
        return text;
    };

    const regnNo = pick(d.rc_number, d.registration_number);
    const address = pick(d.present_address, d.permanent_address);
    const stateCodeRaw = pick(d.rtoData?.state?.state_code, d.rto_code, regnNo.slice(0, 2));
    const stateCode = stateCodeRaw === 'NA' ? 'NA' : stateCodeRaw.slice(0, 2).toUpperCase();
    const state = pick(d.rtoData?.state?.state_name, STATE_MAP[stateCode]);
    const engine = d.response_metadata?.masked_engine ? 'NA' : pick(d.vehicle_engine_number);
    const chassis = d.response_metadata?.masked_chassis ? 'NA' : pick(d.vehicle_chasi_number);
    const maskedId = (value) => /X{3,}|\*{3,}|[*●•]/i.test(String(value));
    const financerDetails = pick(d.financer);
    const financed = d.financed === true || /^(true|yes|1)$/i.test(String(d.financed)) || financerDetails !== 'NA';
    const fitnessExpiry = toDDMMYYYY(d.fit_up_to);
    const insuranceExpiry = toDDMMYYYY(d.insurance_upto || d.sell_car?.insurance?.expiry);
    const pucExpiry = toDDMMYYYY(d.pucc_upto);
    const pincode = address.match(/\b\d{6}\b/)?.[0] || 'NA';
    const variant = pick(d.variant?.variant_name, d.variant?.name, d.modelData?.v_model_display_name);

    return {
        regnNo,
        dateOfRegn: toDDMMYYYY(d.registration_date),
        engineNumber: maskedId(engine) ? 'NA' : engine,
        chassisNumber: maskedId(chassis) ? 'NA' : chassis,
        regnValidity: fitnessExpiry,
        ownerName: pick(d.owner_name),
        sonOf: pick(d.father_name),
        address,
        ownerSerial: pick(d.owner_number),
        maker: pick(d.maker_description, d.makeData?.v_make_display_name),
        model: pick(d.maker_model, d.modelData?.v_model_display_name),
        fuelType: pick(d.fuel_type, d.sell_car?.fuel_type),
        vehicleClass: pick(d.vehicle_category_description, d.vehicle_category),
        cylinders: pick(d.no_cylinders),
        cubicCapacity: pick(d.cubic_capacity),
        manufacturingDate: toMonthYear(d.manufacturing_date_formatted || d.manufacturing_date),
        manufacturerDate: toMonthYear(d.manufacturing_date_formatted || d.manufacturing_date),
        stateCode,
        normsType: pick(d.norms_type),
        registeredAt: pick(d.registered_at, d.rtoData?.rto?.rto_name),
        seatCapacity: pick(d.seat_capacity),
        unladenWeight: pick(d.unladen_weight),
        wheelbase: pick(d.wheelbase),
        bodyType: pick(d.body_type),
        color: pick(d.color),
        financerDetails,
        financed,
        insuranceCompany: pick(d.insurance_company),
        insurancePolicyNumber: pick(d.insurance_policy_number),
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: insuranceExpiry,
        pucNumber: pick(d.pucc_number),
        pucExpiryDate: pucExpiry,
        fitnessExpiryDate: fitnessExpiry,
        fitUpTo: fitnessExpiry,
        taxPaidUpto: toDDMMYYYY(d.tax_paid_upto || d.tax_upto),
        taxUpto: toDDMMYYYY(d.tax_upto || d.tax_paid_upto),
        vehicleStatus: pick(d.rc_status),
        blacklistStatus: pick(d.blacklist_status),
        permitType: pick(d.permit_type),
        permitNumber: pick(d.permit_number, d.national_permit_number),
        permitIssueDate: toDDMMYYYY(d.permit_issue_date),
        permitValidFrom: toDDMMYYYY(d.permit_valid_from),
        permitValidUpto: toDDMMYYYY(d.permit_valid_upto, d.national_permit_upto),
        vehicleCategory: pick(d.vehicle_category_description, d.vehicle_category),
        vehicleGrossWeight: pick(d.vehicle_gross_weight),
        sleeperCapacity: pick(d.sleeper_capacity),
        standingCapacity: pick(d.standing_capacity),
        yearOfPurchase: pick(d.yearofPurchase, d.sell_car?.manufacturing_year),
        pincode,
        city: 'NA',
        state,
        vehicleAge: 'NA',
        variant,
        nocDetails: pick(d.noc_details)
    };
}

// ============ POLL-LAC-DELTA EXTRACTOR (missing-fields fallback) ============
function extractVehicleDataFromPoll(response, fallbackRegNo = '') {
    if (typeof response === 'string') {
        try { response = JSON.parse(response); } catch { return null; }
    }
    if (!response || typeof response !== 'object') return null;
    if (response.success === false || response.data?.success === false) return null;

    const d = response?.data?.data && typeof response.data.data === 'object'
        ? response.data.data
        : (response?.data && typeof response.data === 'object' ? response.data : null);
    if (!d || typeof d !== 'object') return null;

    const pick = (...values) => {
        for (const value of values) {
            if (value === null || value === undefined) continue;
            const text = String(value).trim();
            if (text && !/^(NA|N\/A|NULL|UNDEFINED)$/i.test(text)) return text;
        }
        return 'NA';
    };

    const toDDMMYYYY = (value) => {
        const text = pick(value);
        if (text === 'NA') return 'NA';
        let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/);
        if (match) return `${match[3].padStart(2, '0')}/${match[2].padStart(2, '0')}/${match[1]}`;
        match = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
        if (match) return `${match[1].padStart(2, '0')}/${match[2].padStart(2, '0')}/${match[3]}`;
        match = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
        if (match) {
            const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
            return `${match[1].padStart(2, '0')}/${months[match[2].toLowerCase()] || match[2]}/${match[3]}`;
        }
        return text;
    };

    const maskedId = (value) => /X{3,}|\*{3,}|[*●•]/i.test(String(value));
    const oth = d.othherData && typeof d.othherData === 'object' ? d.othherData : {};
    const ins = d.insurance && typeof d.insurance === 'object' ? d.insurance : {};

    const hasAnyField = [
        d.RegNumber, oth.owner_name, d.name, oth.chassisNo, oth.engineNo,
        d.brand, d.model, d.vahanModel
    ].some((v) => pick(v) !== 'NA');
    if (!hasAnyField) return null;

    const rtoCode = pick(d.rtoCode, d.rtoDetail?.rto);
    const rawRegSuffix = pick(d.RegNumber, d.regNumber, d.reg_number);
    const cleanRegSuffix = rawRegSuffix !== 'NA' ? rawRegSuffix.replace(/[^A-Za-z0-9]/g, '').toUpperCase() : '';
    const cleanRtoCode = rtoCode !== 'NA' ? rtoCode.replace(/[^A-Za-z0-9]/g, '').toUpperCase() : '';

    let regnNo = 'NA';
    const isFullRegNo = (val) => /^[A-Z]{2}\d{1,2}[A-Z]{1,3}\d{1,4}$/.test(val);
    if (cleanRegSuffix && cleanRtoCode && cleanRegSuffix.startsWith(cleanRtoCode) && isFullRegNo(cleanRegSuffix)) {
        regnNo = cleanRegSuffix;
    } else if (cleanRtoCode && cleanRegSuffix) {
        regnNo = `${cleanRtoCode}${cleanRegSuffix}`;
    } else if (cleanRegSuffix && isFullRegNo(cleanRegSuffix)) {
        regnNo = cleanRegSuffix;
    } else {
        regnNo = pick(fallbackRegNo, cleanRegSuffix);
    }

    const stateCodeRaw = pick(d.rtoState, d.rtoDetail?.state, cleanRtoCode, regnNo === 'NA' ? null : regnNo.slice(0, 2));
    const stateCode = stateCodeRaw === 'NA' ? 'NA' : stateCodeRaw.slice(0, 2).toUpperCase();
    const state = stateCode !== 'NA' ? (STATE_MAP[stateCode] || 'NA') : 'NA';

    const address = pick(oth.corosAddress, oth.permanentAddress, d.address);
    const pincode = address !== 'NA' ? (address.match(/\b\d{6}\b/)?.[0] || 'NA') : 'NA';
    const city = pick(d.city, d.rtoCity, d.rtoDetail?.city, d.rto_name);
    const registeredAt = pick(d.rto_name, d.rtoCity, d.rtoDetail?.city, d.city);

    let sonOf = pick(oth.father_name, d.father_name);
    if (sonOf !== 'NA') {
        sonOf = sonOf.replace(/^\s*[SDWC]\/O\.?\s*/i, '').trim() || 'NA';
    }

    const engineRaw = pick(oth.engineNo, oth.engine_no, d.engineNo);
    const chassisRaw = pick(oth.chassisNo, oth.chassis_no, d.chassisNo);

    const financerRaw = pick(oth.finenciarName, oth.financerName, oth.financierName, d.financer);
    const financerDetails = /^(ON CASH|NONE|CASH)$/i.test(financerRaw) ? 'NA' : financerRaw;
    const financed = financerDetails !== 'NA';

    const fitnessExpiry = toDDMMYYYY(pick(oth.fitness, d.fitness, d.fit_up_to));
    const insuranceExpiry = toDDMMYYYY(pick(d.previousPolicyExpDateObj, d.previousPolicyExpDate, ins.insurance_upto));
    const pucExpiry = toDDMMYYYY(ins.pucc_upto);

    let manufacturingDate = 'NA';
    const regYear = pick(d.reg_year);
    const regMonth = pick(d.reg_month);
    if (regMonth !== 'NA' && regYear !== 'NA') {
        manufacturingDate = `${regMonth.padStart(2, '0')}/${regYear}`;
    } else if (regYear !== 'NA') {
        manufacturingDate = `01/${regYear}`;
    }

    const maker = pick(d.brand, d.logo);
    const model = pick(d.vahanModel, d.model, d.flaModel);
    const variant = pick(d.vahanModel, d.flaModel, d.model);

    const rawType = pick(d.type, response.vehicle_type);
    let vehicleClass = rawType;
    if (rawType !== 'NA') {
        const lowerType = rawType.toLowerCase();
        if (['car', '4w', 'lmv', 'four_wheeler', 'private_car'].includes(lowerType)) {
            vehicleClass = 'Motor Cab';
        } else if (['bike', 'scooter', '2w', 'two_wheeler', 'motorcycle', 'm-cycle'].includes(lowerType)) {
            vehicleClass = 'Motorcycle/Scooter';
        } else if (['cv', 'hgv', 'goods', 'truck', 'commercial'].includes(lowerType)) {
            vehicleClass = 'Goods Carrier(HGV)';
        }
    }

    // Extract fuel/cc/seating from variant list only when unambiguous or matched in vahanModel
    const variants = Array.isArray(d.variant?.variant) ? d.variant.variant : [];
    let fuelType = pick(d.fuel_type, d.fuel);
    if (fuelType === 'NA' && variants.length > 0) {
        const uniqueFuels = [...new Set(variants.map(v => pick(v?.fuel_type).toUpperCase()).filter(v => v !== 'NA'))];
        if (uniqueFuels.length === 1) {
            fuelType = uniqueFuels[0];
        } else if (model !== 'NA') {
            const mFuel = model.toUpperCase().match(/\b(DIESEL|PETROL|CNG|LPG|ELECTRIC|HYBRID)\b/);
            if (mFuel) fuelType = mFuel[1];
        }
    }

    let cubicCapacity = pick(d.cc, d.cubic_capacity);
    if (cubicCapacity === 'NA' && variants.length > 0) {
        const uniqueCCs = [...new Set(variants.map(v => Number(v?.cc)).filter(n => Number.isFinite(n) && n > 0))];
        if (uniqueCCs.length === 1) {
            cubicCapacity = String(uniqueCCs[0]);
        }
    }

    let seatCapacity = pick(d.seats, d.seat_capacity);
    if (seatCapacity === 'NA' && variants.length > 0) {
        const uniqueSeats = [...new Set(variants.map(v => Number(v?.seating)).filter(n => Number.isFinite(n) && n > 0))];
        if (uniqueSeats.length === 1) {
            seatCapacity = String(uniqueSeats[0]);
        } else if (model !== 'NA') {
            const seatMatch = model.match(/\b(\d{1,2})\s*(?:S|STR)\b/i);
            if (seatMatch && (uniqueSeats.length === 0 || uniqueSeats.includes(Number(seatMatch[1])))) {
                seatCapacity = seatMatch[1];
            }
        }
    }

    return {
        regnNo,
        dateOfRegn: toDDMMYYYY(pick(d.reg_date, d.registration_date)),
        regnValidity: fitnessExpiry,
        chassisNumber: chassisRaw !== 'NA' && !maskedId(chassisRaw) ? chassisRaw : 'NA',
        engineNumber: engineRaw !== 'NA' && !maskedId(engineRaw) ? engineRaw : 'NA',
        ownerName: pick(oth.owner_name, d.name, d.owner_name),
        sonOf,
        address,
        ownerSerial: '1',
        maker,
        model,
        fuelType,
        vehicleClass,
        cylinders: 'NA',
        cubicCapacity,
        manufacturingDate,
        manufacturerDate: manufacturingDate,
        stateCode,
        normsType: 'NA',
        registeredAt,
        seatCapacity,
        unladenWeight: 'NA',
        wheelbase: 'NA',
        bodyType: 'NA',
        color: 'NA',
        financerDetails,
        financed,
        insuranceCompany: pick(ins.insurance_comp, ins.fla_insurance_comp),
        insurancePolicyNumber: pick(ins.insurance_policy_no),
        insuranceExpiryDate: insuranceExpiry,
        insuranceUpto: insuranceExpiry,
        pucNumber: pick(ins.pucc_no),
        pucExpiryDate: pucExpiry,
        fitnessExpiryDate: fitnessExpiry,
        fitUpTo: fitnessExpiry,
        taxPaidUpto: 'NA',
        taxUpto: 'NA',
        vehicleStatus: 'NA',
        blacklistStatus: 'NA',
        permitType: 'NA',
        permitNumber: 'NA',
        permitIssueDate: 'NA',
        permitValidFrom: 'NA',
        permitValidUpto: 'NA',
        vehicleCategory: rawType,
        vehicleGrossWeight: 'NA',
        sleeperCapacity: '0',
        standingCapacity: '0',
        yearOfPurchase: regYear,
        pincode,
        city,
        state,
        vehicleAge: 'NA',
        variant,
        nocDetails: 'NA'
    };
}

// ============ getVehicleData ============
async function getVehicleData(vehicleNumber) {
    try {
        const cleanNumber = vehicleNumber.toUpperCase().trim().replace(/\s/g, '');

        const [
            formData,
            cjpData,
            randData,
            chuchiData,
            rcPdfApiData,
            kknknData,
            vahangoData,
            ackoData,
            nbData,
            lodiData,
            azure91Data
        ] = await Promise.all([
            (async () => {
                try {
                    const apiUrl = `https://thumping-showcase-finlike.ngrok-free.dev/api/vehicle-details-only?regn_no=${cleanNumber}`;
                    const apiRes = await axios.get(apiUrl, { timeout: 10000 });
                    return extractVehicleData(apiRes.data, 'v2');
                } catch (e) {
                    return {};
                }
            })(),
            (async () => {
                try {
                    const cjpUrl = `https://cjpindiax.vercel.app/api/vehicle-details/${cleanNumber}`;
                    const cjpRes = await axios.get(cjpUrl, { timeout: 15000, headers: { 'Accept': 'application/json' } });
                    return cjpRes.data ? extractVehicleDataFromCjpindiax(cjpRes.data) : null;
                } catch (e) { return null; }
            })(),
            (async () => {
                try {
                    const randkikichutUrl = `https://randkikichut.vercel.app/?vehicle_number=${cleanNumber}`;
                    const randRes = await axios.get(randkikichutUrl, { timeout: 15000, headers: { 'Accept': 'application/json' } });
                    return (randRes.data && randRes.data.data) ? extractVehicleDataFromRandkikichut(randRes.data) : null;
                } catch (e) { return null; }
            })(),
            (async () => {
                try {
                    const chuchiUrl = `https://chuchirandiki.vercel.app/api/vehicle?reg_no=${cleanNumber}`;
                    const chuchiRes = await axios.get(chuchiUrl, { timeout: 15000, headers: { 'Accept': 'application/json' } });
                    return (chuchiRes.data && chuchiRes.data.success) ? extractVehicleDataFromChuchirandiki(chuchiRes.data) : null;
                } catch (e) { return null; }
            })(),
            (async () => {
                try {
                    const rcPdfApiUrl = `https://rc-pdf-api-olive.vercel.app/api/vehicle-details/${cleanNumber}`;
                    const rcPdfApiRes = await axios.get(rcPdfApiUrl, { timeout: 15000, headers: { 'Accept': 'application/json' } });
                    return rcPdfApiRes.data ? extractVehicleDataFromRcPdfApi(rcPdfApiRes.data) : null;
                } catch (e) { return null; }
            })(),
            (async () => {
                try {
                    const kknknUrl = `https://kknkn.vercel.app/vehicle/${cleanNumber}`;
                    const kknknRes = await axios.get(kknknUrl, { timeout: 10000 });
                    return kknknRes.data ? extractVehicleDataFromKknkn(kknknRes.data) : null;
                } catch (e) { return null; }
            })(),
            (async () => {
                try {
                    const vahangoUrl = `https://vahango-gray.vercel.app/api/rc?reg_number=${cleanNumber}`;
                    const vahangoRes = await axios.get(vahangoUrl, { timeout: 15000, headers: { 'Accept': 'application/json' } });
                    if (vahangoRes.data && (
                        vahangoRes.data.vehicleinfo ||
                        vahangoRes.data.vahango ||
                        vahangoRes.data.success === true ||
                        vahangoRes.data.data ||
                        (vahangoRes.data.status === true && vahangoRes.data.data)
                    )) {
                        return extractVehicleDataFromVahango(vahangoRes.data);
                    }
                    return null;
                } catch (e) {
                    console.error('Vahango API error:', e.message);
                    return null;
                }
            })(),
            (async () => {
                try {
                    const ackoUrl = `https://acko-psi.vercel.app/api/vehicle?reg_no=${cleanNumber}`;
                    const ackoRes = await axios.get(ackoUrl, { timeout: 15000, headers: { 'Accept': 'application/json' } });
                    return (ackoRes.data && ackoRes.data.success && ackoRes.data.data) ? extractVehicleDataFromAcko(ackoRes.data) : null;
                } catch (e) {
                    console.error('Acko API error:', e.message);
                    return null;
                }
            })(),
            (async () => {
                try {
                    return await fetchNBInsuranceData(cleanNumber);
                } catch (e) {
                    console.error('NB Insurance fetch error:', e.message);
                    return null;
                }
            })(),
            (async () => {
                try {
                    const lodiUrl = `https://lodi-alpha.vercel.app/?reg_number=${cleanNumber}`;
                    const lodiRes = await axios.get(lodiUrl, { timeout: 15000, headers: { 'Accept': 'application/json' } });
                    return (lodiRes.data && lodiRes.data.status === true) ? extractVehicleDataFromLodi(lodiRes.data) : null;
                } catch (e) {
                    console.error('Lodi API error:', e.message);
                    return null;
                }
            })(),
            (async () => {
                try {
                    const azure91Url = `https://91-azure.vercel.app/rc?regNo=${encodeURIComponent(cleanNumber)}`;
                    const azure91Res = await axios.get(azure91Url, { timeout: 15000, headers: { 'Accept': 'application/json' } });
                    return (azure91Res.data?.data && typeof azure91Res.data.data === 'object') ? extractVehicleDataFrom91Azure(azure91Res.data) : null;
                } catch (e) {
                    console.error('91-Azure API error:', e.message);
                    return null;
                }
            })()
        ]);

        const template = {
            regnNo: 'NA', dateOfRegn: 'NA', regnValidity: 'NA', chassisNumber: 'NA',
            engineNumber: 'NA', ownerName: 'NA', sonOf: 'NA', address: 'NA',
            maker: 'NA', model: 'NA', fuelType: 'NA', vehicleClass: 'NA',
            cylinders: 'NA', cubicCapacity: 'NA', manufacturingDate: 'NA',
            manufacturerDate: 'NA', stateCode: 'NA', normsType: 'NA',
            registeredAt: 'NA', seatCapacity: 'NA', unladenWeight: 'NA',
            wheelbase: 'NA', bodyType: 'NA', color: 'NA', financerDetails: 'NA',
            ownerSerial: '1', insuranceCompany: 'NA', insurancePolicyNumber: 'NA',
            insuranceExpiryDate: 'NA', pucNumber: 'NA', pucExpiryDate: 'NA',
            fitnessExpiryDate: 'NA', vehicleStatus: 'NA', pincode: 'NA',
            city: 'NA', state: 'NA', vehicleAge: 'NA', variant: 'NA',
            permitType: 'NA', permitNumber: 'NA', permitIssueDate: 'NA',
            permitValidFrom: 'NA', permitValidUpto: 'NA', vehicleCategory: 'NA',
            vehicleGrossWeight: 'NA', sleeperCapacity: '0', standingCapacity: '0',
            yearOfPurchase: 'NA', blacklistStatus: 'NA', financed: false,
            fitUpTo: 'NA', taxPaidUpto: 'NA', taxUpto: 'NA', insuranceUpto: 'NA'
        };

        // ========== VAHANGO FIRST for almost everything ==========
        // Engine/Chassis: rc-pdf-api + kknkn preferred (Vahango often masks with XXXX)
        // Owner name: Vahango if unmasked, else other APIs
        const dataSources = [
            { name: 'vahango',       data: vahangoData },   // PRIMARY — all fields except engine/chassis
            { name: 'acko',          data: ackoData },
            { name: 'kknkn',         data: kknknData },
            { name: 'rc-pdf-api',    data: rcPdfApiData },
            { name: 'primary',       data: formData },
            { name: 'cjpindiax',     data: cjpData },
            { name: 'randkikichut',  data: randData },
            { name: 'chuchirandiki', data: chuchiData },
            { name: 'nbinsurance',   data: nbData },
            { name: 'lodi',          data: lodiData },
            { name: '91-azure',      data: azure91Data }    // final fallback — fills any remaining detail
        ];

        // Helpers for masked detection (local to getVehicleData)
        function isMaskedName(name) {
            if (!name || name === 'NA' || name === '') return true;
            const s = String(name).trim();
            if (s.length < 2) return true;
            if (/[*●•]/.test(s)) return true;
            if (/^[\sX.\-]+$/i.test(s)) return true;
            if (/[A-Za-z]\*{2,}[A-Za-z]?/.test(s)) return true;
            if (/\*{2,}/.test(s) || /_{2,}/.test(s)) return true;
            return false;
        }
        function isValidUnmaskedName(name) {
            if (!name || name === 'NA' || name === '') return false;
            if (isMaskedName(name)) return false;
            const junk = ['THE PARTNER', 'TP Tata Motors Lpt', 'null null', 'NA NA', 'undefined'];
            if (junk.some(j => String(name).toUpperCase().includes(j.toUpperCase()))) return false;
            if (!/[A-Za-z]{2,}/.test(name)) return false;
            return true;
        }
        function isMaskedId(val) {
            if (!val) return true;
            const s = String(val).trim();
            if (!s || /^(NA|N\/A|NULL|UNDEFINED)$/i.test(s)) return true;
            if (/X{2,}/i.test(s) || /\*{2,}/.test(s) || /[*●•]/.test(s)) return true;
            return false;
        }
        function isMissingFieldValue(key, val) {
            if (key === 'ownerName') return !isValidUnmaskedName(val);
            if (key === 'engineNumber' || key === 'chassisNumber') return isMaskedId(val);
            if (val === null || val === undefined) return true;
            const s = String(val).trim();
            if (!s || /^(NA|N\/A|NULL|UNDEFINED)$/i.test(s)) return true;
            if (key === 'address' && (/^[,\s\-]*999999$/.test(s) || /^[,\s.\-]+$/.test(s))) return true;
            return false;
        }

        let finalData = { ...template };

        // Parse owner serial / count to integer (handles "3", "Second Owner", "2nd", etc.)
        function ownerSerialToInt(val) {
            if (val === null || val === undefined || val === '' || val === 'NA') return 0;
            const s = String(val).trim().toLowerCase();
            const wordMap = {
                'first': 1, 'second': 2, 'third': 3, 'fourth': 4,
                'fifth': 5, 'sixth': 6, 'seventh': 7, 'eighth': 8,
                'ninth': 9, 'tenth': 10
            };
            for (const [word, num] of Object.entries(wordMap)) {
                if (s.includes(word)) return num;
            }
            const ordinalMatch = s.match(/(\d+)\s*(st|nd|rd|th)/);
            if (ordinalMatch) return parseInt(ordinalMatch[1], 10) || 0;
            const numMatch = s.match(/(\d+)/);
            if (numMatch) return parseInt(numMatch[1], 10) || 0;
            return 0;
        }

        for (const source of dataSources) {
            if (!source.data) continue;
            for (const [key, value] of Object.entries(source.data)) {
                // OWNER NAME: never take masked
                if (key === 'ownerName') {
                    if (!isValidUnmaskedName(value)) continue;
                    if (!isValidUnmaskedName(finalData.ownerName)) {
                        finalData.ownerName = value;
                    }
                    continue;
                }

                // OWNER SERIAL: skip here — we take MAX across all sources below
                if (key === 'ownerSerial') {
                    continue;
                }

                // ENGINE / CHASSIS: skip masked XXXX values
                if ((key === 'engineNumber' || key === 'chassisNumber') && isMaskedId(value)) {
                    continue;
                }

                const currentVal = finalData[key];
                const isCurrentEmpty = currentVal === 'NA' || currentVal === '' || currentVal === null || currentVal === undefined;
                const isValueValid = value !== 'NA' && value !== '' && value !== null && value !== undefined;

                if (isCurrentEmpty && isValueValid) {
                    finalData[key] = value;
                }
            }
        }

        // ========== OWNER SERIAL: highest (last) owner count across ALL APIs ==========
        // e.g. one API=1, another=2, Vahango=3 → use 3
        let maxOwnerSerial = 0;
        for (const source of dataSources) {
            if (!source.data || source.data.ownerSerial == null) continue;
            const n = ownerSerialToInt(source.data.ownerSerial);
            if (n > maxOwnerSerial) maxOwnerSerial = n;
        }
        finalData.ownerSerial = maxOwnerSerial > 0 ? String(maxOwnerSerial) : '1';

        // ========== FORCE engine + chassis from rc-pdf-api / kknkn (unmasked) ==========
        for (const src of [rcPdfApiData, kknknData]) {
            if (!src) continue;
            if (src.chassisNumber && !isMaskedId(src.chassisNumber)) {
                finalData.chassisNumber = src.chassisNumber;
            }
            if (src.engineNumber && !isMaskedId(src.engineNumber)) {
                finalData.engineNumber = src.engineNumber;
            }
        }

        // ========== POLL-LAC-DELTA (fill any data missed in main APIs) ==========
        const pollFillKeys = [
            'regnNo', 'dateOfRegn', 'regnValidity', 'chassisNumber', 'engineNumber',
            'ownerName', 'address', 'maker', 'model', 'fuelType', 'vehicleClass',
            'cubicCapacity', 'manufacturingDate', 'manufacturerDate', 'stateCode',
            'registeredAt', 'seatCapacity', 'financerDetails', 'insuranceCompany',
            'insurancePolicyNumber', 'insuranceExpiryDate', 'insuranceUpto',
            'pucNumber', 'fitnessExpiryDate', 'fitUpTo', 'vehicleCategory',
            'yearOfPurchase', 'pincode', 'city', 'state', 'variant'
        ];
        const missingKeysForPoll = pollFillKeys.filter((key) => isMissingFieldValue(key, finalData[key]));

        if (missingKeysForPoll.length > 0) {
            const pollUrl = `https://poll-lac-delta.vercel.app/vehicle/${encodeURIComponent(cleanNumber)}`;
            let pollData = null;
            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    const pollRes = await axios.get(pollUrl, {
                        timeout: 30000,
                        headers: {
                            'Accept': 'application/json',
                            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
                        }
                    });
                    pollData = extractVehicleDataFromPoll(pollRes.data, cleanNumber);
                    if (pollData) break;
                } catch (e) {
                    console.error(`Poll API error (attempt ${attempt}):`, e.message);
                }
            }

            if (pollData) {
                const filledFields = [];
                for (const [key, value] of Object.entries(pollData)) {
                    if (key === 'ownerName') {
                        if (isValidUnmaskedName(value) && !isValidUnmaskedName(finalData.ownerName)) {
                            finalData.ownerName = value;
                            filledFields.push(key);
                        }
                        continue;
                    }
                    if (key === 'ownerSerial') continue;
                    if ((key === 'engineNumber' || key === 'chassisNumber') && isMaskedId(value)) {
                        continue;
                    }
                    const isValueValid = !isMissingFieldValue(key, value);
                    if (isMissingFieldValue(key, finalData[key]) && isValueValid) {
                        finalData[key] = value;
                        filledFields.push(key);
                    }
                }
                if (finalData.financerDetails && finalData.financerDetails !== 'NA') {
                    finalData.financed = true;
                }
                console.log(`✅ Poll API filled (${filledFields.length}):`, filledFields.join(', ') || 'none');
            }
        }

        // Final ownerName safety net
        if (!isValidUnmaskedName(finalData.ownerName)) {
            for (const source of dataSources) {
                if (source.data && isValidUnmaskedName(source.data.ownerName)) {
                    finalData.ownerName = source.data.ownerName;
                    break;
                }
            }
        }
        if (isMaskedName(finalData.ownerName)) {
            finalData.ownerName = 'NA';
        }

        if (finalData.regnNo === 'NA' || finalData.regnNo === '') {
            finalData.regnNo = cleanNumber;
        }
        if (finalData.stateCode === 'NA' || finalData.stateCode === '') {
            finalData.stateCode = cleanNumber.substring(0, 2).toUpperCase();
        }
        if (finalData.state === 'NA' && finalData.stateCode !== 'NA') {
            finalData.state = STATE_MAP[finalData.stateCode] || 'NA';
        }

        return finalData;
    } catch (error) {
        console.error('Vehicle data error:', error.message);
        return null;
    }
}

// ============ GENERATE QR CODE (PDF) ============
async function generateQRCode(data) {
    const xmlString = `<?xml version="1.0"?><root><book><PrintLetterBarcodeData RegNo="${data.regnNo || ''}" ChassisNo="${data.chassisNumber || ''}" EngineNo="${data.engineNumber || ''}" OwnerName="${data.ownerName || ''}" FatherName="${data.sonOf || ''}" Address="${data.address || ''}" RegDate="${data.dateOfRegn || ''}" ExpiryDate="${data.regnValidity || ''}"/></book></root>`;
    return await QRCode.toBuffer(xmlString, { width: 140, margin: 0, color: { dark: '#000000', light: '#ffffff' } });
}

// ============ DRAW PDF CONTENT ============
function drawPdfContent(page, formData, font, boldFont) {
    const safe = (val) => val || 'NA';
    page.drawText(safe(formData.regnNo), { x: 104, y: 756, size: 5.8, font: font });
    page.drawText(safe(formData.regnNo), { x: 313, y: 756, size: 5.8, font: font });
    page.drawText(safe(formData.dateOfRegn), { x: 156, y: 756, size: 5.8, font: font });
    page.drawText(safe(formData.regnValidity), { x: 205, y: 756, size: 5.8, font: font });
    page.drawText(safe(formData.ownerSerial || '1'), { x: 279.5, y: 757, size: 5.8, font: boldFont });
    page.drawText(safe(formData.chassisNumber), { x: 104, y: 737, size: 6, font: font });
    page.drawText(safe(formData.engineNumber), { x: 104, y: 718, size: 6, font: font });
    page.drawText(safe(formData.ownerName), { x: 104, y: 700, size: 5.8, font: font });
    page.drawText(safe(formData.sonOf), { x: 104, y: 681, size: 5.8, font: font });
    page.drawText(safe(formData.fuelType), { x: 44, y: 684, size: 5.8, font: font });
    page.drawText(safe(formData.normsType), { x: 44, y: 666, size: 5.8, font: font });
    page.drawText(safe(formData.vehicleClass), { x: 423, y: 785, size: 6.8, font: font });
    const stateShort = (formData.regnNo || '').substring(0, 2).toUpperCase();
    const stateFull = STATE_MAP[stateShort] || '';
    if (stateFull) {
        page.drawText(stateFull, { x: 175, y: 777, size: 7, font: boldFont });
        page.drawText(stateShort, { x: 331, y: 782, size: 6.6, font: font });
        page.drawText(stateShort, { x: 276, y: 784, size: 6.6, font: font });
    }
    page.drawText(safe(formData.maker), { x: 395, y: 758, size: 5.8, font: font });
    page.drawText(safe(formData.model), { x: 395, y: 740, size: 5.8, font: font });
    page.drawText(safe(formData.color), { x: 395, y: 722, size: 5.8, font: font });
    page.drawText(safe(formData.bodyType), { x: 470, y: 722, size: 5.8, font: font });
    page.drawText(safe(formData.seatCapacity), { x: 395, y: 704, size: 5.8, font: font });
    page.drawText(safe(formData.unladenWeight), { x: 395, y: 685, size: 5.8, font: font });
    page.drawText(safe(formData.cubicCapacity), { x: 395, y: 665, size: 5.8, font: font });
    page.drawText(safe(formData.wheelbase), { x: 500, y: 665, size: 5.8, font: font });
    page.drawText(safe(formData.manufacturingDate), { x: 313, y: 660, size: 5.8, font: font });
    page.drawText(safe(formData.cylinders), { x: 371, y: 651, size: 6.2, font: font });
    page.drawText(safe(formData.financerDetails), { x: 395, y: 647, size: 5.8, font: font });
    if (formData.registeredAt) {
        const textWidth = font.widthOfTextAtSize(safe(formData.registeredAt), 5.8);
        const startX = 550 - textWidth;
        page.drawText(safe(formData.registeredAt), { x: startX, y: 647, size: 5.8, font: font });
    }
    if (formData.address && formData.address !== 'NA') {
        const words = String(formData.address).split(' ');
        const lines = [];
        let currentLine = '';
        for (const word of words) {
            const testLine = currentLine ? `${currentLine} ${word}` : word;
            const width = font.widthOfTextAtSize(testLine, 5.8);
            if (width > 156 && currentLine.length > 0) {
                lines.push(currentLine);
                currentLine = word;
            } else {
                currentLine = testLine;
            }
        }
        if (currentLine) lines.push(currentLine);
        let y = 663;
        for (const line of lines) {
            page.drawText(safe(line), { x: 104, y: y, size: 5.8, font: font });
            y -= 9;
        }
    }
    if (formData.dateOfRegn) {
        page.drawText(safe(formData.dateOfRegn), { x: 287, y: 710, size: 5, font: font, rotate: degrees(90) });
    }
}

// ============ GENERATE PDF (with template selection) ============
async function generatePDF(formData, templateType = 'normal') {
    const templateFile = templateType === 'chip' ? 'rc_chip.pdf' : 'rc.pdf';
    const templatePath = path.join(__dirname, templateFile);
    const templateBytes = await fs.readFile(templatePath);
    const pdfDoc = await PDFDocument.load(templateBytes);
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const page = pdfDoc.getPages()[0];
    drawPdfContent(page, formData, font, boldFont);
    const qrBuffer = await generateQRCode(formData);
    const qrImage = await pdfDoc.embedPng(qrBuffer);
    page.drawImage(qrImage, { x: 313, y: 680, width: 72, height: 72 });
    return await pdfDoc.save();
}

// ============ UPLOAD TO TEMPFILE ============
async function uploadToTempfile(pdfBytes, filename) {
    try {
        const formData = new FormData();
        formData.append('files', Buffer.from(pdfBytes), { filename: filename, contentType: 'application/pdf' });
        formData.append('expiryHours', '24');

        const response = await axios.post('https://tempfile.org/api/upload/local', formData, {
            headers: { ...formData.getHeaders() },
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            timeout: 30000
        });

        if (response.data && response.data.success && response.data.files && response.data.files.length > 0) {
            return {
                success: true,
                files: response.data.files,
                pdf_direct_url: `https://tempfile.org/${response.data.files[0].id}/download`,
                pdf_url: response.data.files[0].url
            };
        } else {
            return { success: false, error: 'Upload failed: Invalid response' };
        }
    } catch (error) {
        console.error('Upload Error:', error.message);
        return { success: false, error: error.message };
    }
}

// ============ EXTRACT PAYMENT DETAILS FROM IMAGE (OCR) ============
async function extractPaymentDetailsFromImage(imageBuffer) {
    try {
        console.log('🔍 Running OCR on screenshot...');

        const result = await Tesseract.recognize(
            imageBuffer,
            'eng',
            {
                logger: m => {
                    if (m.status === 'recognizing text') {
                        console.log(`⏳ OCR Progress: ${Math.round(m.progress * 100)}%`);
                    }
                }
            }
        );

        const text = result.data?.text || '';
        console.log(`📝 OCR Extracted Text:\n${text}`);

        let paymentId = null;

        const razorpayPatterns = [
            /\b(pay_[a-zA-Z0-9]{10,24})\b/i,
            /\b(pay-[a-zA-Z0-9]{10,24})\b/i,
            /\b(pay\.[a-zA-Z0-9]{10,24})\b/i,
            /\bpay[_\s.:-]+([a-zA-Z0-9]{10,24})\b/i,
            /(?:Payment\s*ID|Razorpay(?:\s*Payment)?\s*ID|Txn\s*ID|Transaction\s*ID)\s*[:.\s-]*([pP][aA][yY][_\-\.\s:]?[a-zA-Z0-9]{10,24})/i,
            /(?:Payment\s*ID|Razorpay)\s*[:.\s-]*([a-zA-Z0-9]{12,22})/i
        ];

        for (const pattern of razorpayPatterns) {
            const match = text.match(pattern);
            if (match) {
                let id = match[1] || match[0];
                id = id.trim();
                if (/^pay/i.test(id)) {
                    id = id.replace(/^pay[_\-\.\s:]*/i, 'pay_');
                } else if (id.length >= 12) {
                    id = 'pay_' + id;
                }
                paymentId = id;
                console.log(`✅ Found Razorpay UTR: ${paymentId}`);
                break;
            }
        }

        let extractedAmount = null;
        const planAmounts = [200, 100, 40, 20];
        for (const pa of planAmounts) {
            const regex = new RegExp(`(?:₹|Rs\\.?|INR|Amount|Paid)?\\s*${pa}(?:\\.00)?\\b`, 'i');
            if (regex.test(text)) {
                extractedAmount = pa;
                console.log(`✅ Detected Plan Amount from OCR: ₹${extractedAmount}`);
                break;
            }
        }

        if (!extractedAmount) {
            const amountPatterns = [
                /(?:Amount\s*Paid|Amount|Paid|Total|INR|₹|Rs\.?)\s*[:.\s-]*₹?\s*([0-9]+(?:\.[0-9]{1,2})?)/i,
                /(?:₹|Rs\.?)\s*([0-9]+)/i
            ];
            for (const pattern of amountPatterns) {
                const match = text.match(pattern);
                if (match) {
                    const amt = parseFloat(match[1]);
                    if (amt >= 20) {
                        extractedAmount = amt;
                        console.log(`✅ Detected Amount: ₹${extractedAmount}`);
                        break;
                    }
                }
            }
        }

        return {
            paymentId: paymentId,
            amount: extractedAmount,
            rawText: text
        };
    } catch (error) {
        console.error('OCR Error:', error.message);
        return { paymentId: null, amount: null, rawText: '' };
    }
}

// ============ VERIFY UTR VIA RAZORPAY API (utrx) ============
async function verifyUtrViaRazorpay(utr) {
    try {
        const cleanId = String(utr || '').trim();
        if (!cleanId) {
            return { verified: false, message: 'Empty UTR.' };
        }

        const isRazorpayId = /^pay_[a-zA-Z0-9]{10,24}$/i.test(cleanId);
        if (!isRazorpayId) {
            return { verified: false, message: 'Invalid UTR. Must start with "pay_" (e.g. pay_TjXhaK7K3ypnpl)' };
        }

        const url = `https://utrx.vercel.app/api/razorpay?id=${encodeURIComponent(cleanId)}`;
        const response = await axios.get(url, { timeout: 15000 });
        const data = response.data;

        if (!data || data.found !== true || !Array.isArray(data.results) || data.results.length === 0) {
            return { verified: false, message: 'UTR not found on Razorpay. Please check and try again.' };
        }

        const result = data.results[0];

        const status = String(result.payment || '').toLowerCase();
        if (status !== 'success') {
            return { verified: false, message: `Payment status is "${result.payment}". Only successful payments can be credited.` };
        }

        const amount = parseFloat(result.money || '0');
        if (!amount || amount < 20) {
            return { verified: false, message: `Amount ₹${amount} is less than minimum ₹20.` };
        }

        return {
            verified: true,
            transaction: {
                amount: amount,
                payer: result.name || result.customer || 'Unknown',
                phone: result.phone || 'N/A',
                status: result.payment,
                txn_id: result.txn_id || cleanId,
                utr: result.utr || cleanId,
                date: `${result.date || ''} ${result.time || ''}`.trim(),
                source: result.source || 'razorpay'
            }
        };
    } catch (error) {
        console.error('UTR verify error:', error.message);
        return { verified: false, message: 'Verification failed. Please try again later.' };
    }
}

function planKeyFromAmount(amount) {
    if (amount >= 200) return '4';
    if (amount >= 100) return '3';
    if (amount >= 40)  return '2';
    return '1';
}

// ============ TELEGRAM BOT COMMANDS ============

// ============ START COMMAND ============
bot.start(async (ctx) => {
    const userId = ctx.from.id;
    const user = await getUser(userId);
    const isAdmin = String(userId) === ADMIN_ID;

    if (isAdmin) {
        scheduleTelegramBackup(0);
        const users = await getUsers();
        return ctx.reply(
`👑 Welcome Admin!

🤖 RC PDF Generator Bot - Admin Panel

📌 Features:
- Unlimited PDF Generation (FREE)
- /rc VEHICLE_NUMBER - Generate any PDF
- /addcredit USER_ID CREDITS - Add credits manually
- /users - List all users

📌 Commands:
/start - Show this menu
/rc MH05EB5066 - Generate RC PDF (FREE)
/addcredit USER_ID CREDITS
/backup - Refresh the private Telegram data backup
/restore - Restore from a backup file
/users

📊 Total Users: ${Object.keys(users).length}`
        );
    }

    await ctx.reply(
`🤖 Welcome to RC PDF Generator Bot!

🚗 What is this bot?
Generate official RC PDF (Registration Certificate) for any vehicle in India.

📄 Two Formats Available:
- 📄 Normal RC Form
- 💳 Chip RC Form

💳 Price Plans:
- ₹20 → 1 Credit (1 PDF)
- ₹40 → 2 Credits (2 PDFs) 🎯
- ₹100 → 5 Credits (5 PDFs) 🔥
- ₹200 → 12 Credits (12 PDFs) ⭐ Best Deal!

📌 How to pay & get credits:
1️⃣ Click "💳 Pay on Razorpay" below or choose a plan
2️⃣ Pay the amount on Razorpay
3️⃣ Send the payment screenshot here in this chat
4️⃣ Bot will auto-detect your UTR (pay_...) and credit your account instantly! ✅

💰 Your Balance: ${user.credits || 0} Credits
💡 1 Credit = 1 RC PDF

📌 Commands:
/start - Show this menu
/rc MH05EB5066 - Generate RC PDF
/balance - Check credits
/plans - View price plans
/claim - Claim payment manually
/help - Help`
    );

    await ctx.reply(
        '💳 Choose Your Plan or Pay Directly:',
        Markup.inlineKeyboard([
            [Markup.button.url('💳 Pay on Razorpay (Open Link)', RAZORPAY_PAYMENT_URL)],
            [
                Markup.button.callback('🪙 1 Credit (₹20)', 'plan_1'),
                Markup.button.callback('🪙 2 Credits (₹40) 🎯', 'plan_2')
            ],
            [
                Markup.button.callback('🪙 5 Credits (₹100) 🔥', 'plan_3'),
                Markup.button.callback('⭐ 12 Credits (₹200)', 'plan_4')
            ],
            [Markup.button.callback('💰 Check Balance', 'check_balance')]
        ])
    );
});

// ============ TELEGRAM BACKUP AND RESTORE ============
function isAdmin(ctx) {
    return String(ctx.from?.id || '') === ADMIN_ID;
}

function validateUsersBackup(parsed) {
    const users = parsed?.format === 'rc-pdf-user-backup' ? parsed.users : parsed;
    if (!users || typeof users !== 'object' || Array.isArray(users)) {
        throw new Error('Backup must contain a users object.');
    }
    for (const [userId, user] of Object.entries(users)) {
        if (!/^\d+$/.test(userId) || !user || typeof user !== 'object' || Array.isArray(user)) {
            throw new Error('Backup contains an invalid user record.');
        }
        // Older backups may omit credits for a user that has never purchased any.
        // Normalize that case before writing the file so arithmetic stays numeric.
        if (user.credits == null) user.credits = 0;
        const credits = typeof user.credits === 'string' && user.credits.trim() !== ''
            ? Number(user.credits.trim())
            : user.credits;
        if (!Number.isSafeInteger(credits) || credits < 0) {
            throw new Error(`Invalid credit balance for user ${userId}: ${JSON.stringify(user.credits)} (expected a non-negative integer).`);
        }
        user.credits = credits;
        if (user.transactions != null && !Array.isArray(user.transactions)) {
            throw new Error('Backup contains an invalid transaction list.');
        }
    }
    return users;
}

bot.command('backup', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('This command is for the admin only.');
    if (telegramBackupTimer) clearTimeout(telegramBackupTimer);
    telegramBackupTimer = null;
    try {
        await enqueueTelegramBackup();
        return ctx.reply('Latest user and credit backup was refreshed in this private chat.');
    } catch {
        return ctx.reply('Backup upload failed. I will retry automatically; check that the bot can message you.');
    }
});

bot.command('restore', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('This command is for the admin only.');
    restoreRequests.set(String(ctx.from.id), Date.now() + 5 * 60 * 1000);
    return ctx.reply('Send the users-backup.json file here within 5 minutes. I will show a preview before replacing current data.');
});

bot.command('cancelrestore', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('This command is for the admin only.');
    restoreRequests.delete(String(ctx.from.id));
    pendingRestores.delete(String(ctx.from.id));
    return ctx.reply('Restore cancelled. Current user data was not changed.');
});

bot.command('confirmrestore', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('This command is for the admin only.');
    const adminId = String(ctx.from.id);
    const pending = pendingRestores.get(adminId);
    if (!pending || Date.now() > pending.expiresAt) {
        pendingRestores.delete(adminId);
        return ctx.reply('No pending restore. Run /restore and send a backup file first.');
    }
    const temporaryPath = `${USERS_FILE}.restore.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(pending.users, null, 2));
    await fs.rename(temporaryPath, USERS_FILE);
    pendingRestores.delete(adminId);
    scheduleTelegramBackup(0);
    return ctx.reply(`Restore complete: ${Object.keys(pending.users).length} user records loaded. A fresh backup is queued.`);
});

bot.on('document', async (ctx) => {
    if (!isAdmin(ctx)) return;
    const adminId = String(ctx.from.id);
    const expiresAt = restoreRequests.get(adminId);
    if (!expiresAt) return;
    if (Date.now() > expiresAt) {
        restoreRequests.delete(adminId);
        return ctx.reply('Restore request expired. Run /restore to try again.');
    }

    const document = ctx.message.document;
    if (!document.file_name?.toLowerCase().endsWith('.json') || (document.file_size || 0) > 5 * 1024 * 1024) {
        return ctx.reply('Please send a JSON backup file smaller than 5 MB.');
    }

    try {
        const fileUrl = await bot.telegram.getFileLink(document.file_id);
        const response = await axios.get(fileUrl.href || String(fileUrl), {
            responseType: 'arraybuffer',
            timeout: 15000,
            maxContentLength: 5 * 1024 * 1024
        });
        const parsed = JSON.parse(Buffer.from(response.data).toString('utf8'));
        const users = validateUsersBackup(parsed);
        restoreRequests.delete(adminId);
        pendingRestores.set(adminId, { users, expiresAt: Date.now() + 5 * 60 * 1000 });
        return ctx.reply(`Backup looks valid and contains ${Object.keys(users).length} user records. This will replace current data. Send /confirmrestore to continue or /cancelrestore to cancel.`);
    } catch (error) {
        console.error('Backup file validation failed:', error.message);
        return ctx.reply(`Could not restore that backup: ${error.message}`);
    }
});

// ============ PLANS COMMAND ============
bot.command('plans', async (ctx) => {
    await ctx.reply(
`💳 Price Plans

- ₹20 → 1 Credit (1 PDF)
- ₹40 → 2 Credits (2 PDFs) 🎯
- ₹100 → 5 Credits (5 PDFs) 🔥
- ₹200 → 12 Credits (12 PDFs) ⭐ Best Deal!

💡 1 Credit = 1 RC PDF

👇 Neeche se plan choose karo:`,
        Markup.inlineKeyboard([
            [
                Markup.button.callback('🪙 1 Credit (₹20)', 'plan_1'),
                Markup.button.callback('🪙 2 Credits (₹40)', 'plan_2')
            ],
            [
                Markup.button.callback('🪙 5 Credits (₹100)', 'plan_3'),
                Markup.button.callback('⭐ 12 Credits (₹200)', 'plan_4')
            ]
        ])
    );
});

// ============ PLAN BUTTONS ============
bot.action(/plan_([1-4])/, async (ctx) => {
    await ctx.answerCbQuery();
    const planKey = ctx.match[1];
    const plan = PLANS[planKey];

    if (!plan) {
        return ctx.reply('❌ Invalid plan selected.');
    }

    const userId = ctx.from.id;
    await updateUser(userId, { selectedPlan: planKey });

    const qrBuffer = await generatePaymentQR(planKey);

    const paymentMessage =
`💳 ${plan.label}

💰 Amount: ₹${plan.amount}
🪙 Credits: ${plan.credits} RC PDFs

🔗 Payment Link:
${RAZORPAY_PAYMENT_URL}

📌 How to pay & get credits:
1️⃣ Click "💳 Pay ₹${plan.amount} on Razorpay" button below
2️⃣ Pay ₹${plan.amount} on the Razorpay page
3️⃣ After payment, you'll get a Payment ID (UTR) like:
   pay_TjXhaK7K3ypnpl
4️⃣ Send a screenshot of the success page here
   OR type the UTR manually:
   /claim pay_TjXhaK7K3ypnpl
5️⃣ ${plan.credits} credits will be added automatically! ✅

⚠️ Important:
- UTR must start with "pay_"
- Example: pay_TjXhaK7K3ypnpl
- Ek UTR sirf ek baar use hota hai

After payment, generate PDF anytime:
/rc MH05EB5066`;

    if (qrBuffer) {
        await ctx.replyWithPhoto(
            { source: qrBuffer },
            {
                caption: paymentMessage,
                ...Markup.inlineKeyboard([
                    [Markup.button.url(`💳 Pay ₹${plan.amount} on Razorpay`, RAZORPAY_PAYMENT_URL)],
                    [Markup.button.callback('📸 Screenshot Help', 'screenshot_help')],
                    [Markup.button.callback('🔄 Change Plan', 'change_plan')]
                ])
            }
        );
    } else {
        await ctx.reply(
            paymentMessage,
            Markup.inlineKeyboard([
                [Markup.button.url(`💳 Pay ₹${plan.amount} on Razorpay`, RAZORPAY_PAYMENT_URL)],
                [Markup.button.callback('📸 Screenshot Help', 'screenshot_help')],
                [Markup.button.callback('🔄 Change Plan', 'change_plan')]
            ])
        );
    }
});

// ============ CHANGE PLAN ============
bot.action('change_plan', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply(
        '💳 Choose Your Plan:',
        Markup.inlineKeyboard([
            [
                Markup.button.callback('🪙 1 Credit (₹20)', 'plan_1'),
                Markup.button.callback('🪙 2 Credits (₹40)', 'plan_2')
            ],
            [
                Markup.button.callback('🪙 5 Credits (₹100)', 'plan_3'),
                Markup.button.callback('⭐ 12 Credits (₹200)', 'plan_4')
            ]
        ])
    );
});

// ============ SCREENSHOT HELP ============
bot.action('screenshot_help', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply(
`📸 How to send screenshot:

1️⃣ Pay on Razorpay page
2️⃣ Take a screenshot of "Payment Successful" screen
3️⃣ Make sure UTR (pay_xxxxxxxxxxxx) is visible
4️⃣ Send the screenshot in this chat
5️⃣ Bot will auto-extract and credit!

💡 If OCR fails, bot will ask you to type UTR manually.

📌 UTR format (must start with "pay_"):
pay_TjXhaK7K3ypnpl

💡 You can also type UTR manually:
/claim pay_TjXhaK7K3ypnpl`
    );
});

// ============ HELP ============
bot.command('help', async (ctx) => {
    const userId = ctx.from.id;

    if (String(userId) === ADMIN_ID) {
        return ctx.reply(
`👑 Admin Help

📌 Admin Features:
- Unlimited PDF Generation (FREE)
- No credits required

📌 Commands:
/start - Show admin menu
/rc VEHICLE_NUMBER - Generate PDF (FREE)
/addcredit USER_ID CREDITS
/users
/broadcast MESSAGE - Send message to all users

💡 Example:
/rc MH05EB5066`
        );
    }

    await ctx.reply(
`📚 Help & Instructions

🤖 What is this bot?
Generate official RC PDF for any vehicle in India.

📄 Two Formats Available:
- 📄 Normal RC Form
- 💳 Chip RC Form

💳 Price Plans:
- ₹20 → 1 Credit (1 PDF)
- ₹40 → 2 Credits (2 PDFs)
- ₹100 → 5 Credits (5 PDFs)
- ₹200 → 12 Credits (12 PDFs) ⭐ Best Deal!

📌 How to use:
1️⃣ /plans → choose a plan → payment link milega
2️⃣ Pay on Razorpay page
3️⃣ Send payment screenshot showing UTR (pay_...)
4️⃣ Bot auto-credits your account!
   (If OCR fails, bot will ask you to type UTR manually)
5️⃣ /rc VEHICLE_NUMBER → choose Normal or Chip form → get PDF

📌 Commands:
/start - Show menu
/rc MH05EB5066 - Generate RC PDF (choose form)
/balance - Check credits
/plans - View plans
/claim pay_TjXhaK7K3ypnpl - Claim payment manually
/cancel - Cancel pending UTR submission
/help - This help

📌 UTR format (must start with "pay_"):
pay_TjXhaK7K3ypnpl

🔒 Note: 1 Credit = 1 RC PDF`
    );
});

// ============ BALANCE ============
bot.command('balance', async (ctx) => {
    const userId = ctx.from.id;
    const user = await getUser(userId);

    if (String(userId) === ADMIN_ID) {
        return ctx.reply(
`👑 Admin Balance

Credits: ∞ (Unlimited)
💡 Admin has unlimited PDF access!`
        );
    }

    if (user.credits > 0) {
        await ctx.reply(
`💰 Your Balance

Credits: ${user.credits || 0}

✅ You have ${user.credits} credits!
Use /rc VEHICLE_NUMBER to generate PDF.

Example: /rc MH05EB5066`
        );
    } else {
        await ctx.reply(
`💰 Your Balance

Credits: ${user.credits || 0}

❌ No credits left!

💳 Choose a plan:
/plans - View plans`
        );
    }
});

// ============ CANCEL ============
bot.command('cancel', async (ctx) => {
    const userId = ctx.from.id;
    if (isAwaitingUtr(userId)) {
        clearAwaitingUtr(userId);
        await ctx.reply('✅ Cancelled. UTR submission band kar diya.\n\n/start - Main menu');
    } else {
        await ctx.reply('Kuch cancel karne ke liye pending nahi hai.\n\n/start - Main menu');
    }
});

// ============ RC COMMAND — Ask template type ============
bot.command('rc', async (ctx) => {
    try {
        const userId = ctx.from.id;
        const message = ctx.message.text;
        const parts = message.split(' ');

        if (parts.length < 2) {
            return ctx.reply(
`❌ Usage: /rc VEHICLE_NUMBER

Example: /rc MH05EB5066

💡 You need 1 credit to generate RC PDF.
Check /balance to see your credits.
/plans - Add credits`
            );
        }

        const vehicleNumber = parts[1].toUpperCase().trim();

        if (!vehicleNumber.match(/^[A-Z]{2}\d{1,2}[A-Z]{1,2}\d{1,4}$/)) {
            return ctx.reply(
`❌ Invalid Vehicle Number

Sahi format: MH05EB5066
Example: UP42P0433, HR55AN5068`
            );
        }

        const user = await getUser(userId);
        const isAdmin = String(userId) === ADMIN_ID;

        if (!isAdmin && user.credits <= 0) {
            return ctx.reply(
`❌ No Credits Left!

💰 Your Balance: ${user.credits || 0}

💳 Choose a plan:
/plans - View plans
Send screenshot for auto-credit!`
            );
        }

        await ctx.reply(
`📄 Choose RC PDF Type for ${vehicleNumber}

Select which format you want:`,
            Markup.inlineKeyboard([
                [Markup.button.callback('📄 Normal RC Form', `rc_normal_${vehicleNumber}`)],
                [Markup.button.callback('💳 Chip RC Form', `rc_chip_${vehicleNumber}`)],
                [Markup.button.callback('❌ Cancel', 'rc_cancel')]
            ])
        );

    } catch (error) {
        console.error('RC Command Error:', error);
        await ctx.reply(`❌ Error: ${error.message}`);
    }
});

// ============ RC TEMPLATE SELECTION HANDLERS ============
bot.action(/^rc_normal_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const vehicleNumber = ctx.match[1];
    await ctx.editMessageText(`📄 Selected: Normal RC Form\n🚗 Vehicle: ${vehicleNumber}`).catch(() => {});
    await handleRcGeneration(ctx, vehicleNumber, 'normal');
});

bot.action(/^rc_chip_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const vehicleNumber = ctx.match[1];
    await ctx.editMessageText(`💳 Selected: Chip RC Form\n🚗 Vehicle: ${vehicleNumber}`).catch(() => {});
    await handleRcGeneration(ctx, vehicleNumber, 'chip');
});

bot.action('rc_cancel', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.editMessageText('❌ Cancelled.').catch(() => {});
});

// ============ RC GENERATION HELPER ============
async function handleRcGeneration(ctx, vehicleNumber, templateType) {
    try {
        const userId = ctx.from.id;
        const user = await getUser(userId);
        const isAdmin = String(userId) === ADMIN_ID;

        if (!isAdmin && user.credits <= 0) {
            return ctx.reply(
`❌ No Credits Left!

💰 Your Balance: ${user.credits || 0}

💳 Choose a plan:
/plans - View plans`
            );
        }

        const templateName = templateType === 'chip' ? '💳 Chip RC' : '📄 Normal RC';

        const processingMsg = await ctx.reply(
`⏳ Generating ${templateName} PDF...

🚗 Vehicle: ${vehicleNumber}
${isAdmin ? '👑 Admin: FREE Generation' : `💳 Credits: ${user.credits}`}

⏱️ Please wait 15-20 seconds...`
        );

        const vehicleData = await getVehicleData(vehicleNumber);
        if (!vehicleData) {
            await ctx.deleteMessage(processingMsg.message_id).catch(() => {});
            return ctx.reply(
`❌ Vehicle Not Found

Could not find data for: ${vehicleNumber}
Please check the number and try again.`
            );
        }

        const creditUsed = await useCredit(userId);
        if (!creditUsed) {
            await ctx.deleteMessage(processingMsg.message_id).catch(() => {});
            return ctx.reply(
`❌ No Credits Left!

Please add credits first.
/plans - View plans`
            );
        }

        const pdfBytes = await generatePDF(vehicleData, templateType);
        const uploadRes = await uploadToTempfile(pdfBytes, `RC_${vehicleData.regnNo}_${templateType}.pdf`);

        await ctx.deleteMessage(processingMsg.message_id).catch(() => {});

        if (uploadRes.success) {
            const newUser = await getUser(userId);

            const downloadUrl = uploadRes.pdf_direct_url || uploadRes.files?.[0]?.url || 'Not available';
            const browserUrl = uploadRes.pdf_url || uploadRes.files?.[0]?.url || 'Not available';

            const caption =
`✅ ${templateName} PDF Generated Successfully!

🚗 Number: ${vehicleData.regnNo}
👤 Owner: ${vehicleData.ownerName}
👨 Father: ${vehicleData.sonOf}
🏭 Maker: ${vehicleData.maker}
🚘 Model: ${vehicleData.model}
⛽ Fuel: ${vehicleData.fuelType}
🚗 Class: ${vehicleData.vehicleClass}
📅 Registration: ${vehicleData.dateOfRegn}
📅 Validity: ${vehicleData.regnValidity}

${isAdmin ? '👑 Admin: FREE Generation (Unlimited)' : `💳 Credits Left: ${newUser.credits || 0}`}

📥 Download: ${downloadUrl}`;

            await ctx.replyWithPhoto(
                'https://img.icons8.com/color/96/000000/pdf.png',
                { caption: caption }
            );

            if (downloadUrl !== 'Not available') {
                await ctx.reply(
                    '📥 Download RC PDF:',
                    Markup.inlineKeyboard([
                        [Markup.button.url('📥 Download', downloadUrl)],
                        [Markup.button.url('🌐 Browser', browserUrl)]
                    ])
                );
            } else {
                await ctx.reply(
                    `⚠️ Download Link: ${downloadUrl}`
                );
            }

            if (!isAdmin) {
                const finalUser = await getUser(userId);
                if (finalUser.credits <= 0) {
                    await ctx.reply(
`⚠️ No Credits Left!

💳 Choose a plan for more credits:
/plans - View plans`
                    );
                } else {
                    await ctx.reply(
`✅ You have ${finalUser.credits} credits left!

Use /rc VEHICLE_NUMBER for more PDFs.`
                    );
                }
            } else {
                await ctx.reply(
`👑 Admin: You have unlimited PDF access!

Use /rc VEHICLE_NUMBER anytime.`
                );
            }

        } else {
            if (!isAdmin) {
                await addCredit(userId, `refund_${Date.now()}`, 0, '1');
            }
            await ctx.reply(
`❌ PDF Generation Failed

${uploadRes.error || 'Unknown error'}

Please try again later.
${!isAdmin ? 'Your credit has been refunded.' : ''}`
            );
        }

    } catch (error) {
        console.error('handleRcGeneration error:', error);
        await ctx.reply(`❌ Error: ${error.message}`);
    }
}

// ============ HANDLE PHOTO — OCR → UTR → RAZORPAY VERIFY → CREDIT ============
bot.on('photo', async (ctx) => {
    let processingMsg = null;
    try {
        const userId = ctx.from.id;

        processingMsg = await ctx.reply(
            '📸 Processing screenshot...\n🔍 Extracting UTR via OCR...'
        );

        const photo = ctx.message.photo[ctx.message.photo.length - 1];
        const file = await ctx.telegram.getFile(photo.file_id);
        const fileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`;
        const response = await axios.get(fileUrl, { responseType: 'arraybuffer' });
        const imageBuffer = Buffer.from(response.data);

        const paymentDetails = await extractPaymentDetailsFromImage(imageBuffer);
        const paymentId = paymentDetails.paymentId;

        if (!paymentId) {
            await ctx.deleteMessage(processingMsg.message_id).catch(() => {});
            setAwaitingUtr(userId);

            await ctx.reply(
`❌ Screenshot se UTR detect nahi ho paya

💡 Koi baat nahi! Aap manually UTR bhej sakte ho:

📌 UTR must start with "pay_"
📌 Example:
pay_TjXhaK7K3ypnpl

👇 Ab bas apna UTR yahan type karke bhejo:

Example:
pay_TjXhaK7K3ypnpl

⏱️ 5 minute ke andar bhejo.
❌ Cancel: /cancel`
            );

            if (ADMIN_ID && String(userId) !== ADMIN_ID) {
                try {
                    await ctx.telegram.sendPhoto(
                        ADMIN_ID,
                        photo.file_id,
                        { caption: `⚠️ OCR failed — user se UTR maanga\n👤 User: \`${userId}\` (@${ctx.from.username || ctx.from.first_name})\n\nManually credit:\n/addcredit ${userId} 1` }
                    );
                } catch (e) { console.error('Admin forward error:', e.message); }
            }
            return;
        }

        await ctx.reply(
            `🔍 Verifying UTR with Razorpay...\n📋 UTR: ${paymentId}`
        );

        const verifyRes = await verifyUtrViaRazorpay(paymentId);

        if (!verifyRes.verified) {
            await ctx.deleteMessage(processingMsg.message_id).catch(() => {});
            setAwaitingUtr(userId);

            await ctx.reply(
`❌ Screenshot se mila UTR verify nahi hua

📋 Detected: ${paymentId}
❌ Reason: ${verifyRes.message}

💡 Manually UTR bhejo:

📌 UTR must start with "pay_"
📌 Example:
pay_TjXhaK7K3ypnpl

👇 Apna sahi UTR type karke bhejo:

⏱️ 5 minute ke andar bhejo.
❌ Cancel: /cancel`
            );

            if (ADMIN_ID && String(userId) !== ADMIN_ID) {
                try {
                    await ctx.telegram.sendPhoto(
                        ADMIN_ID,
                        photo.file_id,
                        { caption: `⚠️ UTR verify failed\n👤 User: \`${userId}\` (@${ctx.from.username || ctx.from.first_name})\n📋 Detected: \`${paymentId}\`\n❌ ${verifyRes.message}\n\nManually credit:\n/addcredit ${userId} 1` }
                    );
                } catch (e) { console.error('Admin forward error:', e.message); }
            }
            return;
        }

        const verifiedTxnId = verifyRes.transaction.txn_id || paymentId;
        const users = await getUsers();
        let alreadyUsed = false;
        let usedByUser = null;

        for (const [uid, userData] of Object.entries(users)) {
            const existingTxn = userData.transactions?.find(t =>
                t.txn_id && String(t.txn_id).toLowerCase() === String(verifiedTxnId).toLowerCase()
            );
            if (existingTxn) { alreadyUsed = true; usedByUser = uid; break; }
        }

        if (alreadyUsed) {
            await ctx.deleteMessage(processingMsg.message_id).catch(() => {});
            const u = await getUser(userId);

            if (String(usedByUser) === String(userId)) {
                return ctx.reply(
`⚠️ UTR Already Used!

📋 UTR: ${verifiedTxnId}
💳 Your Credits: ${u.credits || 0}

❌ Ye UTR pehle hi aapke account mein credit ho chuki hai.
Har UTR sirf ek baar credit hoti hai.

💳 Need more credits?
/plans - View plans`
                );
            } else {
                return ctx.reply(
`⚠️ UTR Already Claimed!

📋 UTR: ${verifiedTxnId}

❌ Ye UTR kisi aur user ne pehle hi use kar li hai.

💳 Need credits?
/plans - View plans`
                );
            }
        }

        const verifiedAmount = verifyRes.transaction.amount;
        const planKey = planKeyFromAmount(verifiedAmount);
        const plan = PLANS[planKey];

        const creditResult = await addCredit(userId, verifiedTxnId, verifiedAmount, planKey);
        await ctx.deleteMessage(processingMsg.message_id).catch(() => {});

        if (!creditResult.success) {
            return ctx.reply(`⚠️ ${creditResult.message}\n📋 UTR: ${verifiedTxnId}`);
        }

        const updatedUser = creditResult.user;

        await ctx.reply(
`✅ UTR Verified & Credits Added!

🎉 UTR: ${verifiedTxnId}
💰 Amount: ₹${verifiedAmount}
👤 Payer: ${verifyRes.transaction.payer}
📊 Status: ${verifyRes.transaction.status}
🎯 Plan: ${plan.label}
🪙 Credits Added: +${plan.credits}
💳 Total Balance: ${updatedUser.credits} Credits

🚗 Generate your RC PDF now:
/rc MH05EB5066`,
            Markup.inlineKeyboard([
                [Markup.button.callback('📄 Generate RC PDF', 'generate_rc')],
                [Markup.button.callback('💰 Check Balance', 'check_balance')]
            ])
        );

        if (ADMIN_ID && String(userId) !== ADMIN_ID) {
            try {
                await ctx.telegram.sendMessage(
                    ADMIN_ID,
`🔔 *New Payment Auto-Credited!*

👤 User ID: \`${userId}\`
👤 Name: ${ctx.from.first_name || 'User'} (@${ctx.from.username || 'none'})
💳 UTR: \`${verifiedTxnId}\`
💰 Amount: ₹${verifiedAmount}
📊 Status: ${verifyRes.transaction.status}
🪙 Credits: +${plan.credits}
📊 Total Credits: ${updatedUser.credits}`,
                    { parse_mode: 'Markdown' }
                );
            } catch (e) { console.error('Admin notify error:', e.message); }
        }

    } catch (error) {
        console.error('Photo handler error:', error);
        if (processingMsg) {
            await ctx.deleteMessage(processingMsg.message_id).catch(() => {});
        }
        await ctx.reply(
`❌ Error processing screenshot: ${error.message}

💡 Type your UTR manually:
/claim pay_TjXhaK7K3ypnpl`
        );
    }
});

// ============ HANDLE TEXT — MANUAL UTR ============
bot.on('text', async (ctx, next) => {
    try {
        const userId = ctx.from.id;
        const text = (ctx.message.text || '').trim();

        if (text.startsWith('/')) return next();
        if (!isAwaitingUtr(userId)) return next();

        const isRazorpayId = /^pay[_-]?[a-zA-Z0-9]{10,24}$/i.test(text);

        if (!isRazorpayId) {
            return ctx.reply(
`❌ Ye valid UTR nahi lagta

📌 UTR must start with "pay_"
📌 Example:
pay_TjXhaK7K3ypnpl

👇 Dobara bhejo ya /cancel karke exit karo.`
            );
        }

        let paymentId = text.replace(/^pay[_-]?/i, 'pay_');

        clearAwaitingUtr(userId);

        const processingMsg = await ctx.reply(
            `🔍 Verifying UTR with Razorpay...\n📋 UTR: ${paymentId}`
        );

        const verifyRes = await verifyUtrViaRazorpay(paymentId);

        if (!verifyRes.verified) {
            await ctx.deleteMessage(processingMsg.message_id).catch(() => {});
            setAwaitingUtr(userId);
            return ctx.reply(
`❌ Verification Failed

${verifyRes.message}

📋 UTR: ${paymentId}

💡 Tips:
- UTR sahi hai? (must start with "pay_")
- Payment successful thi?
- Payment kam se kam ₹20 ka tha?

👇 Dobara sahi UTR bhejo (5 min):
Example: pay_TjXhaK7K3ypnpl`
            );
        }

        const verifiedTxnId = verifyRes.transaction.txn_id || paymentId;
        const users = await getUsers();
        let alreadyUsed = false;
        let usedByUser = null;

        for (const [uid, userData] of Object.entries(users)) {
            const existingTxn = userData.transactions?.find(t =>
                t.txn_id && String(t.txn_id).toLowerCase() === String(verifiedTxnId).toLowerCase()
            );
            if (existingTxn) { alreadyUsed = true; usedByUser = uid; break; }
        }

        if (alreadyUsed) {
            await ctx.deleteMessage(processingMsg.message_id).catch(() => {});
            const u = await getUser(userId);

            if (String(usedByUser) === String(userId)) {
                return ctx.reply(
`⚠️ UTR Already Used!

📋 UTR: ${verifiedTxnId}
💳 Your Credits: ${u.credits || 0}

❌ Ye UTR pehle hi aapke account mein credit ho chuki hai.`
                );
            } else {
                return ctx.reply(
`⚠️ UTR Already Claimed!

📋 UTR: ${verifiedTxnId}

❌ Ye UTR kisi aur user ne pehle hi use kar li hai.`
                );
            }
        }

        const verifiedAmount = verifyRes.transaction.amount;
        const planKey = planKeyFromAmount(verifiedAmount);
        const plan = PLANS[planKey];

        const creditResult = await addCredit(userId, verifiedTxnId, verifiedAmount, planKey);
        await ctx.deleteMessage(processingMsg.message_id).catch(() => {});

        if (!creditResult.success) {
            return ctx.reply(`⚠️ ${creditResult.message}\n📋 UTR: ${verifiedTxnId}`);
        }

        const updatedUser = creditResult.user;

        await ctx.reply(
`✅ UTR Verified & Credits Added!

🎉 UTR: ${verifiedTxnId}
💰 Amount: ₹${verifiedAmount}
👤 Payer: ${verifyRes.transaction.payer}
📊 Status: ${verifyRes.transaction.status}
🎯 Plan: ${plan.label}
🪙 Credits Added: +${plan.credits}
💳 Total Balance: ${updatedUser.credits} Credits

🚗 Generate your RC PDF now:
/rc MH05EB5066`,
            Markup.inlineKeyboard([
                [Markup.button.callback('📄 Generate RC PDF', 'generate_rc')],
                [Markup.button.callback('💰 Check Balance', 'check_balance')]
            ])
        );

        if (ADMIN_ID && String(userId) !== ADMIN_ID) {
            try {
                await ctx.telegram.sendMessage(
                    ADMIN_ID,
`🔔 *Manual UTR Verified & Credited!*

👤 User ID: \`${userId}\`
👤 Name: ${ctx.from.first_name || 'User'} (@${ctx.from.username || 'none'})
💳 UTR: \`${verifiedTxnId}\`
💰 Amount: ₹${verifiedAmount}
📊 Status: ${verifyRes.transaction.status}
🪙 Credits: +${plan.credits}
📊 Total Credits: ${updatedUser.credits}`,
                    { parse_mode: 'Markdown' }
                );
            } catch (e) { console.error('Admin notify error:', e.message); }
        }

    } catch (error) {
        console.error('Text handler error:', error);
        try { await ctx.reply(`❌ Error: ${error.message}`); } catch (_) {}
    }
});

// ============ CLAIM COMMAND ============
bot.command('claim', async (ctx) => {
    try {
        const userId = ctx.from.id;
        const parts = ctx.message.text.trim().split(/\s+/);

        if (parts.length < 2) {
            return ctx.reply(
`💡 Usage: /claim <UTR>

📌 UTR must start with "pay_"
📌 Example:
/claim pay_TjXhaK7K3ypnpl

📌 UTR kahan milega?
Razorpay Payment Successful screen par milega.

💳 Plan choose karne ke liye:
/plans`
            );
        }

        let paymentId = parts[1].trim();

        if (/^pay[_-]?[a-zA-Z0-9]{10,24}$/i.test(paymentId)) {
            paymentId = paymentId.replace(/^pay[_-]?/i, 'pay_');
        } else if (!/^pay_[a-zA-Z0-9]{10,24}$/i.test(paymentId)) {
            return ctx.reply(
`❌ Invalid UTR format!

📌 UTR must start with "pay_" followed by letters/numbers
📌 Example:
pay_TjXhaK7K3ypnpl

👇 Sahi UTR bhejo:
/claim pay_xxxxxxxxxxxx`
            );
        }

        clearAwaitingUtr(userId);

        const waitMsg = await ctx.reply(`🔍 Verifying UTR with Razorpay...\n📋 ${paymentId}`);
        const verifyRes = await verifyUtrViaRazorpay(paymentId);

        if (!verifyRes.verified) {
            await ctx.deleteMessage(waitMsg.message_id).catch(() => {});
            return ctx.reply(
`❌ Verification Failed

${verifyRes.message}

📋 UTR: ${paymentId}

💡 Tips:
- UTR sahi hai? (must start with "pay_")
- Payment successful thi?
- Payment kam se kam ₹20 ka tha?
- Razorpay link se hi pay kiya?

💳 Plan choose karo:
/plans`
            );
        }

        const verifiedTxnId = verifyRes.transaction.txn_id || paymentId;
        const users = await getUsers();
        for (const [uid, userData] of Object.entries(users)) {
            const existing = userData.transactions?.find(t =>
                t.txn_id && String(t.txn_id).toLowerCase() === String(verifiedTxnId).toLowerCase()
            );
            if (existing) {
                await ctx.deleteMessage(waitMsg.message_id).catch(() => {});
                return ctx.reply(
`⚠️ Already Used!

📋 UTR: ${verifiedTxnId}
❌ Ye UTR pehle hi claim ho chuki hai.`
                );
            }
        }

        const amount = verifyRes.transaction.amount;
        const planKey = planKeyFromAmount(amount);
        const plan = PLANS[planKey];

        const creditResult = await addCredit(userId, verifiedTxnId, amount, planKey);
        await ctx.deleteMessage(waitMsg.message_id).catch(() => {});

        if (!creditResult.success) {
            return ctx.reply(`⚠️ ${creditResult.message}`);
        }

        await ctx.reply(
`✅ UTR Verified & Credits Added!

🎉 UTR: ${verifiedTxnId}
💰 Amount: ₹${amount}
👤 Payer: ${verifyRes.transaction.payer}
🎯 Plan: ${plan.label}
🪙 Credits Added: +${plan.credits}
💳 Total Balance: ${creditResult.user.credits} Credits

🚗 Generate your RC PDF:
/rc MH05EB5066`,
            Markup.inlineKeyboard([
                [Markup.button.callback('📄 Generate RC PDF', 'generate_rc')],
                [Markup.button.callback('💰 Check Balance', 'check_balance')]
            ])
        );

        if (ADMIN_ID && String(userId) !== ADMIN_ID) {
            try {
                await ctx.telegram.sendMessage(
                    ADMIN_ID,
`🔔 *Payment Claimed (Verified)*

👤 User ID: \`${userId}\` (@${ctx.from.username || ctx.from.first_name})
💳 UTR: \`${verifiedTxnId}\`
💰 Amount: ₹${amount}
🪙 Credits: +${plan.credits}
📊 Total: ${creditResult.user.credits}`,
                    { parse_mode: 'Markdown' }
                );
            } catch (e) { console.error('Admin notify error:', e.message); }
        }
    } catch (err) {
        console.error('Claim command error:', err);
        ctx.reply(`❌ Error: ${err.message}`);
    }
});

// ============ ADMIN: ADD CREDIT ============
bot.command('addcredit', async (ctx) => {
    const fromId = String(ctx.from.id);
    if (fromId !== ADMIN_ID) {
        return ctx.reply('❌ You are not authorized to use this command.');
    }

    const parts = ctx.message.text.trim().split(/\s+/);
    if (parts.length < 3) {
        return ctx.reply(
`👑 Admin Usage:
/addcredit USER_ID CREDITS

Example:
/addcredit 849118795 5`
        );
    }

    const targetUserId = parts[1].trim();
    const credits = parseInt(parts[2], 10);

    if (isNaN(credits) || credits <= 0) {
        return ctx.reply('❌ Credits must be a positive number.');
    }

    const result = await adminAddCredit(targetUserId, credits);
    await ctx.reply(
`✅ Added ${credits} credits to User ${targetUserId}!
💳 User Total Credits: ${result.user.credits}`
    );

    try {
        await ctx.telegram.sendMessage(
            targetUserId,
`🎉 Admin has added ${credits} credits to your account!

💳 Current Balance: ${result.user.credits} Credits

🚗 Use /rc VEHICLE_NUMBER to generate RC PDF!
Example: /rc MH05EB5066`
        );
    } catch (err) {
        console.log(`Could not notify user ${targetUserId}:`, err.message);
    }
});

// ============ ADMIN: BROADCAST MESSAGE ============
bot.command(['broadcast', 'broadcastmessage', 'broadcast_message', 'broadcastmeesage'], async (ctx) => {
    const fromId = String(ctx.from.id);
    if (fromId !== ADMIN_ID) {
        return ctx.reply('❌ You are not authorized to use this command.');
    }

    const text = ctx.message.text
        .replace(/^\/+(?:broadcast|broadcastmessage|broadcast_message|broadcastmeesage)\b/i, '')
        .trim();

    if (!text) {
        return ctx.reply(
`👑 Admin Usage:
/broadcast MESSAGE

Example:
/broadcast Maintenance update: bot is back online!`
        );
    }

    const users = await getUsers();
    const userIds = Object.keys(users).filter(uid => uid && uid !== ADMIN_ID);

    if (userIds.length === 0) {
        return ctx.reply('No users found in database to broadcast to.');
    }

    let sent = 0;
    let failed = 0;

    for (const uid of userIds) {
        try {
            await ctx.telegram.sendMessage(uid, text, { disable_web_page_preview: true });
            sent += 1;
        } catch (err) {
            failed += 1;
            console.log(`Broadcast failed for user ${uid}:`, err.message);
        }
    }

    await ctx.reply(`📣 Broadcast sent to ${sent} users${failed ? ` (${failed} failed)` : ''}.`);
});

// ============ ADMIN: LIST USERS ============
bot.command('users', async (ctx) => {
    const fromId = String(ctx.from.id);
    if (fromId !== ADMIN_ID) {
        return ctx.reply('❌ You are not authorized.');
    }

    const users = await getUsers();
    const userEntries = Object.entries(users);

    if (userEntries.length === 0) {
        return ctx.reply('No users found in database.');
    }

    let msg = `📊 *Registered Users (${userEntries.length}):*\n\n`;
    for (const [uid, uData] of userEntries.slice(-20)) {
        msg += `• \`${uid}\`: *${uData.credits || 0} credits* (txns: ${uData.transactions?.length || 0})\n`;
    }

    if (userEntries.length > 20) {
        msg += `\n...showing last 20 of ${userEntries.length} users.`;
    }

    await ctx.reply(msg, { parse_mode: 'Markdown' });
});

// ============ BUTTON CALLBACKS ============
bot.action('generate_rc', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply(
`📄 Generate RC PDF

/rc MH05EB5066

Replace MH05EB5066 with your vehicle number.`
    );
});

bot.action('check_balance', async (ctx) => {
    await ctx.answerCbQuery();
    const userId = ctx.from.id;
    const user = await getUser(userId);

    if (String(userId) === ADMIN_ID) {
        return ctx.reply(
`👑 Admin Balance

Credits: ∞ (Unlimited)
💡 Admin has unlimited PDF access!`
        );
    }

    await ctx.reply(
`💰 Your Balance

Credits: ${user.credits || 0}

💡 1 Credit = 1 RC PDF
/plans - Add more credits`
    );
});

// ============ API ROUTES ============

app.get('/api/verify-razorpay', async (req, res) => {
    try {
        const { utr, payment_id } = req.query;
        const id = utr || payment_id;
        if (!id) return res.status(400).json({ success: false, error: 'utr or payment_id required' });
        const result = await verifyUtrViaRazorpay(id);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/vehicle-details', async (req, res) => {
    try {
        const { regn_no } = req.query;
        if (!regn_no) {
            return res.status(400).json({
                success: false,
                error: 'regn_no query parameter is required'
            });
        }

        const vehicleData = await getVehicleData(regn_no);
        if (!vehicleData) {
            return res.status(404).json({
                success: false,
                error: 'Vehicle data not found'
            });
        }

        res.json({
            success: true,
            data: vehicleData
        });
    } catch (error) {
        console.error('Vehicle details API error:', error.message);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

app.get('/api/cjpindiax', async (req, res) => {
    try {
        const { vehicle_number } = req.query;
        if (!vehicle_number) {
            return res.status(400).json({
                success: false,
                error: 'vehicle_number query parameter is required'
            });
        }

        const cleanNumber = vehicle_number.toUpperCase().trim().replace(/\s/g, '');
        const apiUrl = `https://cjpindiax.vercel.app/api/vehicle-details/${cleanNumber}`;
        const response = await axios.get(apiUrl, {
            timeout: 15000,
            headers: { 'Accept': 'application/json' }
        });

        if (response.data) {
            const extractedData = extractVehicleDataFromCjpindiax(response.data);
            return res.json({
                success: true,
                source: 'cjpindiax',
                raw: response.data,
                extracted: extractedData
            });
        } else {
            return res.status(404).json({
                success: false,
                error: 'Vehicle not found in cjpindiax API'
            });
        }
    } catch (error) {
        console.error('Cjpindiax API error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/randkikichut', async (req, res) => {
    try {
        const { vehicle_number } = req.query;
        if (!vehicle_number) {
            return res.status(400).json({
                success: false,
                error: 'vehicle_number query parameter is required'
            });
        }

        const cleanNumber = vehicle_number.toUpperCase().trim().replace(/\s/g, '');
        const apiUrl = `https://randkikichut.vercel.app/?vehicle_number=${cleanNumber}`;
        const response = await axios.get(apiUrl, {
            timeout: 15000,
            headers: { 'Accept': 'application/json' }
        });

        if (response.data && response.data.data) {
            const extractedData = extractVehicleDataFromRandkikichut(response.data);
            return res.json({
                success: true,
                source: 'randkikichut',
                raw: response.data,
                extracted: extractedData
            });
        } else {
            return res.status(404).json({
                success: false,
                error: 'Vehicle not found in randkikichut API'
            });
        }
    } catch (error) {
        console.error('Randkikichut API error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/chuchirandiki', async (req, res) => {
    try {
        const { vehicle_number } = req.query;
        if (!vehicle_number) {
            return res.status(400).json({
                success: false,
                error: 'vehicle_number query parameter is required'
            });
        }

        const cleanNumber = vehicle_number.toUpperCase().trim().replace(/\s/g, '');
        const apiUrl = `https://chuchirandiki.vercel.app/api/vehicle?reg_no=${cleanNumber}`;
        const response = await axios.get(apiUrl, {
            timeout: 15000,
            headers: { 'Accept': 'application/json' }
        });

        if (response.data && response.data.success) {
            const extractedData = extractVehicleDataFromChuchirandiki(response.data);
            return res.json({
                success: true,
                source: 'chuchirandiki',
                raw: response.data,
                extracted: extractedData
            });
        } else {
            return res.status(404).json({
                success: false,
                error: 'Vehicle not found in chuchirandiki API'
            });
        }
    } catch (error) {
        console.error('Chuchirandiki API error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/rc-pdf-api', async (req, res) => {
    try {
        const { vehicle_number, regn_no } = req.query;
        const reg = vehicle_number || regn_no;
        if (!reg) {
            return res.status(400).json({
                success: false,
                error: 'vehicle_number or regn_no query parameter is required'
            });
        }

        const cleanNumber = reg.toUpperCase().trim().replace(/\s/g, '');
        const apiUrl = `https://rc-pdf-api-olive.vercel.app/api/vehicle-details/${cleanNumber}`;
        const response = await axios.get(apiUrl, {
            timeout: 15000,
            headers: { 'Accept': 'application/json' }
        });

        if (response.data) {
            const extractedData = extractVehicleDataFromRcPdfApi(response.data);
            return res.json({
                success: true,
                source: 'rc-pdf-api',
                raw: response.data,
                extracted: extractedData
            });
        } else {
            return res.status(404).json({
                success: false,
                error: 'Vehicle not found in rc-pdf-api'
            });
        }
    } catch (error) {
        console.error('rc-pdf-api error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/vahango', async (req, res) => {
    try {
        const { vehicle_number } = req.query;
        if (!vehicle_number) {
            return res.status(400).json({
                success: false,
                error: 'vehicle_number query parameter is required'
            });
        }

        const cleanNumber = vehicle_number.toUpperCase().trim().replace(/\s/g, '');
        const apiUrl = `https://vahango-gray.vercel.app/api/rc?reg_number=${cleanNumber}`;
        const response = await axios.get(apiUrl, {
            timeout: 15000,
            headers: { 'Accept': 'application/json' }
        });

        if (response.data && (
            response.data.vehicleinfo ||
            response.data.vahango ||
            response.data.success === true ||
            response.data.data ||
            (response.data.status === true && response.data.data)
        )) {
            const extractedData = extractVehicleDataFromVahango(response.data);
            return res.json({
                success: true,
                source: 'vahango',
                raw: response.data,
                extracted: extractedData
            });
        } else {
            return res.status(404).json({
                success: false,
                error: 'Vehicle not found in vahango API'
            });
        }
    } catch (error) {
        console.error('Vahango API error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============ ACKO API ROUTE ============
app.get('/api/acko', async (req, res) => {
    try {
        const { vehicle_number } = req.query;
        if (!vehicle_number) {
            return res.status(400).json({
                success: false,
                error: 'vehicle_number query parameter is required'
            });
        }

        const cleanNumber = vehicle_number.toUpperCase().trim().replace(/\s/g, '');
        const apiUrl = `https://acko-psi.vercel.app/api/vehicle?reg_no=${cleanNumber}`;
        const response = await axios.get(apiUrl, {
            timeout: 15000,
            headers: { 'Accept': 'application/json' }
        });

        if (response.data && response.data.success && response.data.data) {
            const extractedData = extractVehicleDataFromAcko(response.data);
            return res.json({
                success: true,
                source: 'acko',
                raw: response.data,
                extracted: extractedData
            });
        } else {
            return res.status(404).json({
                success: false,
                error: 'Vehicle not found in Acko API'
            });
        }
    } catch (error) {
        console.error('Acko API error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============ NB INSURANCE API ROUTE ============
app.get('/api/nbinsurance', async (req, res) => {
    try {
        const { vehicle_number } = req.query;
        if (!vehicle_number) {
            return res.status(400).json({
                success: false,
                error: 'vehicle_number query parameter is required'
            });
        }

        const cleanNumber = vehicle_number.toUpperCase().trim().replace(/\s/g, '');
        const data = await fetchNBInsuranceData(cleanNumber);

        if (data) {
            return res.json({
                success: true,
                source: 'nbinsurance',
                extracted: data
            });
        } else {
            return res.status(404).json({
                success: false,
                error: 'Vehicle not found in NB Insurance API'
            });
        }
    } catch (error) {
        console.error('NB Insurance API error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============ LODI-ALPHA API ROUTE ============
app.get('/api/lodi', async (req, res) => {
    try {
        const { vehicle_number } = req.query;
        if (!vehicle_number) {
            return res.status(400).json({
                success: false,
                error: 'vehicle_number query parameter is required'
            });
        }

        const cleanNumber = vehicle_number.toUpperCase().trim().replace(/\s/g, '');
        const apiUrl = `https://lodi-alpha.vercel.app/?reg_number=${cleanNumber}`;
        const response = await axios.get(apiUrl, {
            timeout: 15000,
            headers: { 'Accept': 'application/json' }
        });

        if (response.data && response.data.status === true) {
            const extractedData = extractVehicleDataFromLodi(response.data);
            return res.json({
                success: true,
                source: 'lodi',
                raw: response.data,
                extracted: extractedData
            });
        } else {
            return res.status(404).json({
                success: false,
                error: 'Vehicle not found in Lodi API'
            });
        }
    } catch (error) {
        console.error('Lodi API error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============ POLL-LAC-DELTA API ROUTE ============
app.get('/api/poll', async (req, res) => {
    try {
        const { vehicle_number, regn_no } = req.query;
        const reg = vehicle_number || regn_no;
        if (!reg) {
            return res.status(400).json({
                success: false,
                error: 'vehicle_number or regn_no query parameter is required'
            });
        }

        const cleanNumber = reg.toUpperCase().trim().replace(/\s/g, '');
        const apiUrl = `https://poll-lac-delta.vercel.app/vehicle/${encodeURIComponent(cleanNumber)}`;
        const response = await axios.get(apiUrl, {
            timeout: 15000,
            headers: { 'Accept': 'application/json' }
        });

        const extractedData = extractVehicleDataFromPoll(response.data, cleanNumber);
        if (extractedData) {
            return res.json({
                success: true,
                source: 'poll',
                raw: response.data,
                extracted: extractedData
            });
        } else {
            return res.status(404).json({
                success: false,
                error: 'Vehicle not found in Poll API'
            });
        }
    } catch (error) {
        console.error('Poll API error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/vehicle-full', async (req, res) => {
    try {
        const { regn_no } = req.query;
        if (!regn_no) {
            return res.status(400).json({
                success: false,
                error: 'regn_no query parameter is required'
            });
        }

        const cleanNumber = regn_no.toUpperCase().trim().replace(/\s/g, '');
        const result = {
            vehicle_number: cleanNumber,
            sources: {}
        };

        try {
            const cjpRes = await axios.get(`https://cjpindiax.vercel.app/api/vehicle-details/${cleanNumber}`, {
                timeout: 10000, headers: { 'Accept': 'application/json' }
            });
            if (cjpRes.data) result.sources.cjpindiax = { success: true, data: cjpRes.data };
        } catch (e) { result.sources.cjpindiax = { success: false, error: e.message }; }

        try {
            const randRes = await axios.get(`https://randkikichut.vercel.app/?vehicle_number=${cleanNumber}`, {
                timeout: 10000, headers: { 'Accept': 'application/json' }
            });
            if (randRes.data) result.sources.randkikichut = { success: true, data: randRes.data };
        } catch (e) { result.sources.randkikichut = { success: false, error: e.message }; }

        try {
            const chuchiRes = await axios.get(`https://chuchirandiki.vercel.app/api/vehicle?reg_no=${cleanNumber}`, {
                timeout: 10000, headers: { 'Accept': 'application/json' }
            });
            if (chuchiRes.data) result.sources.chuchirandiki = { success: true, data: chuchiRes.data };
        } catch (e) { result.sources.chuchirandiki = { success: false, error: e.message }; }

        try {
            const primaryRes = await axios.get(`https://thumping-showcase-finlike.ngrok-free.dev/api/vehicle-details-only?regn_no=${cleanNumber}`, { timeout: 10000 });
            if (primaryRes.data) result.sources.primary = { success: true, data: primaryRes.data };
        } catch (e) { result.sources.primary = { success: false, error: e.message }; }

        try {
            const rcPdfApiRes = await axios.get(`https://rc-pdf-api-olive.vercel.app/api/vehicle-details/${cleanNumber}`, { timeout: 10000 });
            if (rcPdfApiRes.data) result.sources.rc_pdf_api = { success: true, data: rcPdfApiRes.data };
        } catch (e) { result.sources.rc_pdf_api = { success: false, error: e.message }; }

        try {
            const kknknRes = await axios.get(`https://kknkn.vercel.app/vehicle/${cleanNumber}`, { timeout: 10000 });
            if (kknknRes.data) result.sources.kknkn = { success: true, data: kknknRes.data };
        } catch (e) { result.sources.kknkn = { success: false, error: e.message }; }

        try {
            const vahangoRes = await axios.get(`https://vahango-gray.vercel.app/api/rc?reg_number=${cleanNumber}`, {
                timeout: 10000, headers: { 'Accept': 'application/json' }
            });
            if (vahangoRes.data) result.sources.vahango = { success: true, data: vahangoRes.data };
        } catch (e) { result.sources.vahango = { success: false, error: e.message }; }

        try {
            const ackoRes = await axios.get(`https://acko-psi.vercel.app/api/vehicle?reg_no=${cleanNumber}`, {
                timeout: 10000, headers: { 'Accept': 'application/json' }
            });
            if (ackoRes.data) result.sources.acko = { success: true, data: ackoRes.data };
        } catch (e) { result.sources.acko = { success: false, error: e.message }; }

        try {
            const nbData = await fetchNBInsuranceData(cleanNumber);
            if (nbData) result.sources.nbinsurance = { success: true, data: nbData };
        } catch (e) { result.sources.nbinsurance = { success: false, error: e.message }; }

        try {
            const lodiRes = await axios.get(`https://lodi-alpha.vercel.app/?reg_number=${cleanNumber}`, {
                timeout: 10000, headers: { 'Accept': 'application/json' }
            });
            if (lodiRes.data) result.sources.lodi = { success: true, data: lodiRes.data };
        } catch (e) { result.sources.lodi = { success: false, error: e.message }; }

        try {
            const azure91Res = await axios.get(`https://91-azure.vercel.app/rc?regNo=${encodeURIComponent(cleanNumber)}`, {
                timeout: 10000, headers: { 'Accept': 'application/json' }
            });
            if (azure91Res.data) result.sources.azure_91 = { success: true, data: azure91Res.data };
        } catch (e) { result.sources.azure_91 = { success: false, error: e.message }; }

        try {
            const pollRes = await axios.get(`https://poll-lac-delta.vercel.app/vehicle/${encodeURIComponent(cleanNumber)}`, {
                timeout: 10000, headers: { 'Accept': 'application/json' }
            });
            if (pollRes.data) result.sources.poll = { success: true, data: pollRes.data };
        } catch (e) { result.sources.poll = { success: false, error: e.message }; }

        const mergedData = await getVehicleData(cleanNumber);
        result.merged = mergedData;

        res.json(result);
    } catch (error) {
        console.error('Vehicle full API error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/health', (req, res) => {
    res.json({ status: 'healthy', timestamp: Date.now() });
});

// ============ START BOT AND SERVER ============
fs.mkdir(DATA_DIR, { recursive: true }).then(() => bot.launch())
    .then(() => {
        console.log('🤖 Telegram Bot is running!');
        scheduleTelegramBackup(0);
        app.listen(port, () => {
    console.log(`✅ Server running on http://localhost:${port}`);
    console.log(`\n📌 APIs:`);
    console.log(`   GET /api/verify-razorpay?utr=pay_xxx - Verify UTR via Razorpay`);
    console.log(`   GET /api/cjpindiax?vehicle_number=xxx`);
    console.log(`   GET /api/randkikichut?vehicle_number=xxx`);
    console.log(`   GET /api/chuchirandiki?vehicle_number=xxx`);
    console.log(`   GET /api/rc-pdf-api?vehicle_number=xxx`);
    console.log(`   GET /api/vahango?vehicle_number=xxx`);
    console.log(`   GET /api/acko?vehicle_number=xxx`);
    console.log(`   GET /api/nbinsurance?vehicle_number=xxx`);
    console.log(`   GET /api/lodi?vehicle_number=xxx`);
    console.log(`   GET /api/poll?vehicle_number=xxx`);
    console.log(`   GET /api/vehicle-details?regn_no=xxx`);
    console.log(`   GET /api/vehicle-full?regn_no=xxx`);
    console.log(`   GET /health`);
    console.log(`\n🤖 Telegram Bot Commands:`);
    console.log(`   /start - Show menu (Admin: admin panel | User: plans)`);
    console.log(`   /rc MH05EB5066 - Get RC PDF (choose Normal/Chip)`);
    console.log(`   /balance - Check credits`);
    console.log(`   /plans - View plans`);
    console.log(`   /claim pay_xxx - Claim payment manually`);
    console.log(`   /cancel - Cancel pending UTR submission`);
    console.log(`   /help - Help`);
    console.log(`\n💳 Plans:`);
    console.log(`   ₹20 → 1 Credit | ₹40 → 2 Credits`);
    console.log(`   ₹100 → 5 Credits | ₹200 → 12 Credits`);
    console.log(`\n📸 Screenshot → OCR → UTR → Razorpay verify → Credit`);
    console.log(`🔒 One UTR = One Credit Only!`);
    console.log(`👑 Admin ID: ${ADMIN_ID} - Unlimited PDF Access!`);
    console.log(`\n📄 RC PDF Templates:`);
    console.log(`   • rc.pdf      → Normal RC Form`);
    console.log(`   • rc_chip.pdf → Chip RC Form`);
    console.log(`\n🌐 Data Sources (priority order):`);
    console.log(`   1. vahango     ← PRIMARY (all fields except engine/chassis)`);
    console.log(`   2. acko`);
    console.log(`   3. kknkn      ← engine/chassis`);
    console.log(`   4. rc-pdf-api ← engine/chassis`);
    console.log(`   5. primary / cjpindiax / randkikichut / chuchirandiki / nbinsurance`);
    console.log(`   6. lodi        ← last, only fill still-missing (NO engine/chassis)`);
    console.log(`   7. 91-azure    ← final fallback for all remaining details`);
    console.log(`   8. poll        ← fallback to fill any still-missing details`);
    console.log(`\n🔒 Owner: Vahango unmasked name first, else other APIs — never S***AR / ****`);
    console.log(`🔑 Engine/Chassis: rc-pdf-api → kknkn only (Vahango/Lodi XXXX skipped)`);
    console.log(`📅 Dates (fitness/regnValidity/insurance): Vahango → DD/MM/YYYY`);
        });
    })
    .catch((err) => {
        console.error('Startup error:', err);
        process.exit(1);
    });

process.once('SIGINT', () => {
    bot.stop('SIGINT');
    process.exit(0);
});
process.once('SIGTERM', () => {
    bot.stop('SIGTERM');
    process.exit(0);
});
  
