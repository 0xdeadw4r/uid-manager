require('dotenv').config();
const express = require('express');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const bodyParser = require('body-parser');
const path = require('path');
const mongoose = require('mongoose');
const axios = require('axios');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const PDFDocument = require('pdfkit');
const moment = require('moment');
const passport = require('./config/passport');
const { generateNetworkFingerprint, checkNetworkFingerprint } = require('./middleware/fingerprint');
const { notifyLogin, notifyUIDCreated, notifyUIDDeleted, notifyAdminAction, notifyCreditAdded } = require('./services/discordService');
const { restoreAllMembers, addUserToGuild, getRestorationStats } = require('./services/discordRestore');
const nowpayments = require('./services/nowpayments');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString()
  });
});

const connectDB = async () => {
  try {
    await mongoose.connect(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000,
    });
    console.log('✅ MongoDB connected successfully');
    await initializeAdmin();
    await migrateUsers();
  } catch (err) {
    console.error('❌ MongoDB connection error:', err.message);
  }
};

connectDB();

mongoose.connection.on('connected', () => {
  console.log('✅ MongoDB connected');
});

mongoose.connection.on('error', (err) => {
  console.error('⚠️ MongoDB error:', err.message);
});

mongoose.connection.on('disconnected', () => {
  console.log('⚠️ MongoDB disconnected');
  setTimeout(connectDB, 5000);
});

const User = require('./models/User');
const UID = require('./models/UID');
const Activity = require('./models/Activity');
const LoginHistory = require('./models/LoginHistory');
const Invoice = require('./models/Invoice');

app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static('public'));

if (!process.env.SESSION_SECRET) {
  console.error('❌ FATAL: SESSION_SECRET environment variable is required for security!');
  console.error('❌ Application will not start without SESSION_SECRET');
  process.exit(1);
}

app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: MongoStore.create({
    mongoUrl: process.env.MONGODB_URI,
    touchAfter: 24 * 3600,
    mongoOptions: {
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000
    }
  }),
  cookie: {
    secure: false,
    maxAge: 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax'
  },
  proxy: true
}));

app.use(passport.initialize());
app.use(passport.session());

app.use(['/dashboard', '/packages', '/admin', '/settings', '/security', '/invoices'], checkNetworkFingerprint);

async function initializeAdmin() {
  try {
    const adminExists = await User.findOne({ username: 'admin' });
    if (!adminExists) {
      if (!process.env.ADMIN_PASSWORD) {
        console.error('❌ FATAL: ADMIN_PASSWORD environment variable is required to create admin account!');
        console.error('❌ Set ADMIN_PASSWORD to a secure password before starting the application');
        process.exit(1);
      }
      
      await User.create({
        username: 'admin',
        password: process.env.ADMIN_PASSWORD,
        isAdmin: true,
        isSuperAdmin: true,
        isOwner: false,
        isLimitedAdmin: false,
        credits: 1000,
        whitelisted: true,
        isGuest: false,
        adminLevel: 'super'
      });
      console.log('✅ Admin user created (username: admin)');
    }
  } catch (error) {
    console.error('⚠️ Error creating admin:', error.message);
  }
}

async function migrateUsers() {
  try {
    const result = await User.updateMany(
      { isOwner: { $exists: false } },
      {
        $set: {
          isOwner: false
        }
      }
    );
    if (result.modifiedCount > 0) {
      console.log(`✅ Migrated ${result.modifiedCount} users with Owner field`);
    }
  } catch (error) {
    console.error('⚠️ Migration error:', error.message);
  }
}

async function logActivity(username, type, description) {
  try {
    await Activity.create({ username, type, description });
    await Activity.cleanup();
  } catch (error) {
    console.error('Activity log error:', error.message);
  }
}

async function logLoginAttempt(username, success, ip = 'unknown') {
  try {
    await LoginHistory.create({ username, success, ip });
  } catch (error) {
    console.error('Login history error:', error.message);
  }
}

function calculateTimeLeft(expiresAt) {
  const now = new Date();
  const expires = new Date(expiresAt);
  const diff = expires - now;

  if (diff <= 0) return 'Expired';

  const hours = Math.floor(diff / (1000 * 60 * 60));
  const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));

  if (hours > 24) {
    const days = Math.floor(hours / 24);
    return `${days}d ${hours % 24}h`;
  }

  return `${hours}h ${minutes}m`;
}

function generateBackupCodes() {
  const codes = [];
  for (let i = 0; i < 10; i++) {
    const code = Math.random().toString(36).substring(2, 10).toUpperCase();
    codes.push(code);
  }
  return codes;
}

async function generateInvoiceNumber() {
  try {
    const lastInvoice = await Invoice.findOne().sort({ createdAt: -1 }).exec();

    let nextNumber = 1;
    if (lastInvoice && lastInvoice.invoiceNumber) {
      const lastNumberPart = lastInvoice.invoiceNumber.split('-').pop();
      nextNumber = parseInt(lastNumberPart) + 1;
    }

    const year = new Date().getFullYear();
    return `INV-${year}-${String(nextNumber).padStart(6, '0')}`;
  } catch (error) {
    console.error('Invoice number generation error:', error);
    const timestamp = Date.now();
    return `INV-${new Date().getFullYear()}-${String(timestamp).slice(-6)}`;
  }
}

const PACKAGES = {
  '1day': { name: '1 Day', hours: 24, credits: 1, price: 0.50 },
  '3days': { name: '3 Days', hours: 72, credits: 3, price: 1.30, popular: true },
  '7days': { name: '7 Days', hours: 168, credits: 5, price: 2.33 },
  '14days': { name: '14 Days', hours: 336, credits: 10, price: 3.50 },
  '30days': { name: '30 Days', hours: 720, credits: 15, price: 5.20 }
};

function requireAuth(req, res, next) {
  if (req.session.user) {
    next();
  } else {
    res.redirect('/login');
  }
}

function requireAdmin(req, res, next) {
  if (req.session.user && (req.session.user.isAdmin || req.session.user.isSuperAdmin || req.session.user.isOwner)) {
    next();
  } else {
    res.status(403).json({ error: 'Admin access required' });
  }
}

function requireSuperAdminOnly(req, res, next) {
  if (req.session.user && req.session.user.isSuperAdmin) {
    next();
  } else {
    res.status(403).json({ error: 'Super Admin access required' });
  }
}

async function checkUserPaused(req, res, next) {
  if (req.session.user && !req.session.user.isAdmin && !req.session.user.isOwner) {
    try {
      const user = await User.findOne({ username: req.session.user.username });
      if (user && user.isPaused) {
        req.session.destroy();
        return res.status(403).json({
          error: 'Your account has been paused. Please contact administrator.'
        });
      }
    } catch (err) {
      console.error('Check pause error:', err);
    }
  }
  next();
}

async function require2FAForUID(req, res, next) {
  if (req.session.user && !req.session.user.isAdmin && !req.session.user.isOwner) {
    try {
      const user = await User.findOne({ username: req.session.user.username });

      if (user.isGuest) {
        return next();
      }

      if (!user.twoFactorEnabled) {
        return res.status(403).json({
          error: '2FA Required: Two-Factor Authentication must be enabled to create UIDs. Please enable it in Security settings.',
          requires2FA: true
        });
      }
    } catch (err) {
      console.error('2FA check error:', err);
    }
  }
  next();
}

app.get('/auth/discord', passport.authenticate('discord'));

app.get('/auth/discord/callback',
  passport.authenticate('discord', { failureRedirect: '/login' }),
  async (req, res) => {
    try {
      const ip = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;

      const user = await User.findById(req.user._id);

      if (!user.isGuest && !user.isAdmin && !user.isOwner && !user.networkFingerprint) {
        const fingerprint = generateNetworkFingerprint(req);
        user.networkFingerprint = fingerprint;
        user.fingerprintLockedAt = new Date();
        await user.save();
        console.log(`🔒 Network fingerprint locked for ${user.username}`);
      }

      req.session.user = {
        username: user.username,
        isAdmin: user.isAdmin,
        isSuperAdmin: user.isSuperAdmin,
        isOwner: user.isOwner,
        isGuest: user.isGuest
      };

      await logActivity(user.username, 'discord-auth', 'Authenticated via Discord OAuth');
      await logLoginAttempt(user.username, true, ip);
      await notifyLogin(user.username, ip, user.isAdmin || user.isOwner, true);

      res.redirect('/dashboard');
    } catch (error) {
      console.error('Discord callback error:', error);
      res.redirect('/login?error=discord_auth_failed');
    }
  }
);

app.get('/', (req, res) => {
  if (req.session.user) {
    res.redirect('/dashboard');
  } else {
    res.redirect('/login');
  }
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'login.html'));
});

app.get('/register', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'register.html'));
});

app.get('/dashboard', requireAuth, async (req, res) => {
  try {
    const user = await User.findOne({ username: req.session.user.username });

    if (user && user.isGuest) {
      return res.sendFile(path.join(__dirname, 'views', 'guest-dashboard.html'));
    }

    res.sendFile(path.join(__dirname, 'views', 'dashboard.html'));
  } catch (error) {
    res.sendFile(path.join(__dirname, 'views', 'dashboard.html'));
  }
});

app.get('/packages', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'packages.html'));
});

app.get('/admin', requireAuth, requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'admin.html'));
});

app.get('/settings', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'settings.html'));
});

app.get('/security', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'security.html'));
});

app.get('/invoices', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'invoices.html'));
});

app.post('/api/register', async (req, res) => {
  const { username, password, isGuest } = req.body;
  const ip = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  try {
    const existingUser = await User.findOne({ username: username.toLowerCase() });
    if (existingUser) {
      return res.status(400).json({ error: 'Username already taken' });
    }

    const guestStatus = isGuest === true || isGuest === 'true';

    await User.create({
      username: username.toLowerCase(),
      password: password,
      isAdmin: false,
      isSuperAdmin: false,
      isOwner: false,
      isLimitedAdmin: false,
      adminLevel: 'none',
      credits: guestStatus ? 0 : 10,
      isGuest: guestStatus,
      guestPassUsed: false,
      whitelisted: true
    });

    await logActivity(username, 'registration', guestStatus ? 'New guest account created' : 'New account created');
    await logLoginAttempt(username, true, ip);
    await notifyAdminAction('System', guestStatus ? 'New Guest Registration' : 'New Registration', username);

    res.json({
      success: true,
      message: guestStatus ? 'Guest account created successfully! Verify with Discord to get 1 free UID.' : 'Account created successfully',
      isGuest: guestStatus
    });
  } catch (error) {
    console.error('Registration error:', error.message);
    res.status(500).json({ error: 'Registration failed: ' + error.message });
  }
});

app.post('/api/login', async (req, res) => {
  const { username, password, token } = req.body;
  const ip = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;

  try {
    const user = await User.findOne({ username: username.toLowerCase() });

    if (!user) {
      await logLoginAttempt(username, false, ip);
      await notifyLogin(username, ip, false, false);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    if (user.password !== password) {
      user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
      user.lastFailedLogin = new Date();
      await user.save();
      await logLoginAttempt(username, false, ip);
      await notifyLogin(username, ip, false, false);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    if (user.isPaused && !user.isAdmin && !user.isOwner) {
      await logLoginAttempt(username, false, ip);
      await notifyLogin(username, ip, user.isAdmin || user.isOwner, false);
      return res.status(403).json({ error: 'Your account has been paused. Please contact administrator.' });
    }

    if (user.accountLocked && !user.isAdmin && !user.isOwner) {
      await logLoginAttempt(username, false, ip);
      return res.status(403).json({ error: `Account locked: ${user.lockReason || 'Security reasons'}` });
    }

    if (!user.isAdmin && !user.isGuest && !user.isOwner && !user.networkFingerprint) {
      const fingerprint = generateNetworkFingerprint(req);
      user.networkFingerprint = fingerprint;
      user.fingerprintLockedAt = new Date();
      await user.save();
      console.log(`🔒 Network fingerprint locked for ${username}`);
    }

    if (!user.isAdmin && !user.isGuest && !user.isOwner && user.networkFingerprint) {
      const currentFingerprint = generateNetworkFingerprint(req);
      if (user.networkFingerprint !== currentFingerprint) {
        await logLoginAttempt(username, false, ip);
        await logActivity(username, 'security', `Login attempt from different network: ${ip}`);
        await notifyLogin(username, ip, false, false);
        return res.status(403).json({
          error: 'Network security violation. Your account is locked to a different network. Contact admin to reset.',
          networkLocked: true
        });
      }
    }

    if (user.twoFactorEnabled && !user.isGuest) {
      if (!token) {
        return res.status(200).json({
          requires2FA: true,
          message: 'Please enter your 2FA code'
        });
      }

      const verified = speakeasy.totp.verify({
        secret: user.twoFactorSecret,
        encoding: 'base32',
        token: token,
        window: 2
      });

      let usedBackupCode = false;
      if (!verified && user.backupCodes && user.backupCodes.includes(token)) {
        user.backupCodes = user.backupCodes.filter(code => code !== token);
        await user.save();
        usedBackupCode = true;
      } else if (!verified) {
        await logLoginAttempt(username, false, ip);
        await notifyLogin(username, ip, user.isAdmin || user.isOwner, false);
        return res.status(401).json({ error: 'Invalid 2FA code' });
      }

      if (usedBackupCode) {
        await logActivity(username, 'security', 'Used backup code for login');
      }
    }

    user.failedLoginAttempts = 0;
    user.lastLoginAt = new Date();
    user.lastLoginIP = ip;
    await user.save();

    await logLoginAttempt(username, true, ip);
    await logActivity(username, 'login', `Logged in successfully from IP: ${ip}`);
    await notifyLogin(username, ip, user.isAdmin || user.isOwner, true);

    req.session.user = {
      username: user.username,
      isAdmin: user.isAdmin,
      isSuperAdmin: user.isSuperAdmin,
      isOwner: user.isOwner,
      isGuest: user.isGuest
    };

    req.session.save((err) => {
      if (err) {
        console.error('Session save error:', err);
        return res.status(500).json({ error: 'Session error' });
      }
      res.json({
        success: true,
        username: user.username,
        isAdmin: user.isAdmin,
        isSuperAdmin: user.isSuperAdmin,
        isOwner: user.isOwner,
        isGuest: user.isGuest
      });
    });
  } catch (error) {
    console.error('Login error:', error.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

app.get('/api/user', requireAuth, async (req, res) => {
  try {
    const user = await User.findOne({ username: req.session.user.username });
    res.json({
      username: user.username,
      isAdmin: user.isAdmin,
      isSuperAdmin: user.isSuperAdmin,
      isOwner: user.isOwner,
      isGuest: user.isGuest,
      credits: user.credits,
      discordVerified: user.discordVerified,
      guestPassUsed: user.guestPassUsed,
      guestPassType: user.guestPassType,
      twoFactorEnabled: user.twoFactorEnabled,
      adminLevel: user.adminLevel
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

app.post('/api/2fa/setup', requireAuth, async (req, res) => {
  try {
    const user = await User.findOne({ username: req.session.user.username });

    if (user.twoFactorEnabled) {
      return res.status(400).json({ error: '2FA is already enabled' });
    }

    const secret = speakeasy.generateSecret({
      name: `UID Manager (${user.username})`,
      length: 32
    });

    const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url);

    user.twoFactorSecret = secret.base32;
    await user.save();

    res.json({
      success: true,
      secret: secret.base32,
      qrCode: qrCodeUrl
    });
  } catch (error) {
    console.error('2FA setup error:', error.message);
    res.status(500).json({ error: 'Failed to setup 2FA' });
  }
});

app.post('/api/2fa/verify', requireAuth, async (req, res) => {
  const { token } = req.body;

  try {
    const user = await User.findOne({ username: req.session.user.username });

    if (!user.twoFactorSecret) {
      return res.status(400).json({ error: 'Please setup 2FA first' });
    }

    const verified = speakeasy.totp.verify({
      secret: user.twoFactorSecret,
      encoding: 'base32',
      token: token,
      window: 2
    });

    if (!verified) {
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    const backupCodes = generateBackupCodes();

    user.twoFactorEnabled = true;
    user.backupCodes = backupCodes;
    user.twoFactorEnabledAt = new Date();
    await user.save();

    await logActivity(user.username, 'security', 'Enabled two-factor authentication');
    await notifyAdminAction(user.username, 'Enabled 2FA', 'Security');

    res.json({
      success: true,
      message: '2FA enabled successfully',
      backupCodes: backupCodes
    });
  } catch (error) {
    console.error('2FA verify error:', error.message);
    res.status(500).json({ error: 'Failed to enable 2FA' });
  }
});

app.post('/api/2fa/disable', requireAuth, async (req, res) => {
  const { password, token } = req.body;

  try {
    const user = await User.findOne({ username: req.session.user.username });

    if (!user.twoFactorEnabled) {
      return res.status(400).json({ error: '2FA is not enabled' });
    }

    if (user.password !== password) {
      return res.status(401).json({ error: 'Incorrect password' });
    }

    const verified = speakeasy.totp.verify({
      secret: user.twoFactorSecret,
      encoding: 'base32',
      token: token,
      window: 2
    });

    if (!verified) {
      return res.status(400).json({ error: 'Invalid 2FA code' });
    }

    user.twoFactorEnabled = false;
    user.twoFactorSecret = null;
    user.backupCodes = [];
    await user.save();

    await logActivity(user.username, 'security', 'Disabled two-factor authentication');
    await notifyAdminAction(user.username, 'Disabled 2FA', 'Security');

    res.json({
      success: true,
      message: '2FA disabled successfully'
    });
  } catch (error) {
    console.error('2FA disable error:', error.message);
    res.status(500).json({ error: 'Failed to disable 2FA' });
  }
});

app.get('/api/2fa/status', requireAuth, async (req, res) => {
  try {
    const user = await User.findOne({ username: req.session.user.username });

    res.json({
      enabled: user.twoFactorEnabled,
      hasBackupCodes: user.backupCodes && user.backupCodes.length > 0
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get 2FA status' });
  }
});

app.get('/api/packages', requireAuth, async (req, res) => {
  try {
    const user = await User.findOne({ username: req.session.user.username });

    if (user.isGuest) {
      const guestPackages = {
        '1day': PACKAGES['1day'],
      };
      return res.json(guestPackages);
    }

    res.json(PACKAGES);
  } catch (error) {
    res.json(PACKAGES);
  }
});

app.post('/api/create-uid', requireAuth, checkUserPaused, require2FAForUID, async (req, res) => {
  const { uid, packageId } = req.body;
  const username = req.session.user.username;

  const selectedPackage = PACKAGES[packageId];
  if (!selectedPackage) {
    return res.status(400).json({ error: 'Invalid package' });
  }

  try {
    const user = await User.findOne({ username });

    if (user.isGuest) {
      if (!user.discordVerified) {
        return res.status(403).json({
          error: 'Discord verification required. Please authorize with Discord to create UIDs.',
          requiresDiscord: true,
          discordAuthUrl: '/auth/discord'
        });
      }

      if (user.guestPassUsed) {
        return res.status(403).json({
          error: 'Guest pass already used. Contact admin to upgrade your account for more UIDs.',
          guestPassUsed: true
        });
      }

      if (packageId !== '1day') {
        return res.status(403).json({
          error: 'Guest users can only use 1 Day.',
          guestOnly: true
        });
      }

      console.log(`✅ Guest user ${username} using free pass`);
    } else {
      if (user.credits < selectedPackage.credits) {
        return res.status(400).json({
          error: 'Insufficient credits',
          required: selectedPackage.credits,
          current: user.credits
        });
      }
    }

    const existingUID = await UID.findOne({ uid });
    if (existingUID) {
      return res.status(400).json({ error: 'UID already exists' });
    }

    const apiUrl = `${process.env.BASE_URL}?api=${process.env.API_KEY}&action=create&uid=${uid}&duration=${selectedPackage.hours}`;
    await axios.post(apiUrl, {}, { timeout: 10000 });

    if (user.isGuest) {
      user.guestPassUsed = true;
      user.guestPassType = packageId;
      user.guestPassExpiresAt = new Date(Date.now() + selectedPackage.hours * 60 * 60 * 1000);
      await user.save();
    } else {
      user.credits -= selectedPackage.credits;
      await user.save();
    }

    const expiresAt = new Date(Date.now() + selectedPackage.hours * 60 * 60 * 1000);
    await UID.create({
      uid,
      duration: selectedPackage.hours,
      createdBy: username,
      expiresAt,
      status: 'active'
    });

    if (!user.isGuest) {
      const creditValue = 10;
      const subtotal = selectedPackage.credits * creditValue;
      const tax = subtotal * 0.18;
      const total = subtotal + tax;

      await Invoice.create({
        invoiceNumber: await generateInvoiceNumber(),
        username,
        type: 'uid_creation',
        amount: subtotal,
        credits: selectedPackage.credits,
        packageName: selectedPackage.name,
        uid,
        subtotal,
        tax,
        taxRate: 18,
        total,
        status: 'paid',
        paymentMethod: 'credit_deduction',
        notes: `UID created with ${selectedPackage.name} package`
      });
    }

    await logActivity(username, 'uid-create', user.isGuest ? `Guest used free pass: ${uid}` : `Created UID ${uid} with ${selectedPackage.name} package`);
    await notifyUIDCreated(username, uid, selectedPackage.name, user.isGuest ? 0 : selectedPackage.credits);

    res.json({
      success: true,
      uid,
      package: selectedPackage.name,
      creditsUsed: user.isGuest ? 0 : selectedPackage.credits,
      creditsRemaining: user.credits,
      isGuest: user.isGuest,
      guestPassUsed: user.guestPassUsed
    });
  } catch (error) {
    console.error('UID creation error:', error.message);
    res.status(500).json({ error: error.response?.data?.message || 'Failed to create UID' });
  }
});

app.post('/api/delete-uid', requireAuth, checkUserPaused, async (req, res) => {
  const { uid } = req.body;
  const username = req.session.user.username;
  const isAdmin = req.session.user.isAdmin || req.session.user.isOwner;

  if (!uid) {
    return res.status(400).json({ error: 'UID is required' });
  }

  try {
    const user = await User.findOne({ username });

    if (user.isGuest && !isAdmin) {
      return res.status(403).json({
        error: 'Guest users cannot delete UIDs. Contact admin for assistance.',
        isGuest: true
      });
    }

    if (!isAdmin && !user.twoFactorEnabled) {
      return res.status(403).json({
        error: '2FA Required: Two-Factor Authentication must be enabled to delete UIDs.',
        requires2FA: true
      });
    }

    const uidRecord = await UID.findOne({ uid });
    if (!uidRecord) {
      return res.status(404).json({ error: 'UID not found' });
    }

    if (!isAdmin && uidRecord.createdBy !== username) {
      return res.status(403).json({
        error: 'You can only delete UIDs that you created.',
        ownership: false
      });
    }

    const apiUrl = `${process.env.BASE_URL}?api=${process.env.API_KEY}&action=delete&uid=${uid}`;
    await axios.post(apiUrl, {}, { timeout: 10000 });

    await UID.deleteOne({ uid });
    await logActivity(username, 'uid-delete', `Deleted UID ${uid}`);
    await notifyUIDDeleted(username, uid);

    res.json({
      success: true,
      message: `UID ${uid} deleted successfully`
    });
  } catch (error) {
    console.error('UID deletion error:', error.message);
    res.status(500).json({
      error: error.response?.data?.message || 'Failed to delete UID'
    });
  }
});

app.get('/api/admin/uids', requireAuth, requireAdmin, async (req, res) => {
  try {
    const uids = await UID.find().sort({ createdAt: -1 });

    const uidsWithStatus = uids.map(uid => {
      const uidObj = uid.toObject();
      uidObj.status = uid.updateStatus();
      uidObj.timeLeft = calculateTimeLeft(uid.expiresAt);
      return uidObj;
    });

    await logActivity(req.session.user.username, 'uid-list', 'Viewed UID list');

    res.json({
      success: true,
      uids: uidsWithStatus
    });
  } catch (error) {
    console.error('UID list error:', error.message);
    res.json({
      success: false,
      error: 'Failed to fetch UID list',
      uids: []
    });
  }
});

app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const currentUser = await User.findOne({ username: req.session.user.username });

    let users;
    if (currentUser.isOwner && !currentUser.isSuperAdmin) {
      users = await User.find({
        isAdmin: false,
        isSuperAdmin: false,
        isOwner: false,
        isLimitedAdmin: false
      })
        .select('username credits isPaused whitelistedIP isGuest discordVerified guestPassUsed networkFingerprint')
        .sort({ createdAt: -1 });
    } else {
      users = await User.find()
        .select('username credits isPaused whitelistedIP isGuest discordVerified guestPassUsed networkFingerprint isAdmin isSuperAdmin isOwner adminLevel')
        .sort({ createdAt: -1 });
    }

    res.json(users);
  } catch (error) {
    console.error('Get users error:', error.message);
    res.status(500).json([]);
  }
});

app.post('/api/admin/give-credits', requireAuth, requireAdmin, async (req, res) => {
  const { username, amount } = req.body;

  try {
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    user.credits += amount;
    await user.save();

    const subtotal = amount * 10;
    const tax = subtotal * 0.18;
    const total = subtotal + tax;

    const invoice = await Invoice.create({
      invoiceNumber: await generateInvoiceNumber(),
      username: user.username,
      type: 'credit_purchase',
      amount: subtotal,
      credits: amount,
      subtotal,
      tax,
      taxRate: 18,
      total,
      status: 'paid',
      paymentMethod: 'admin_credit',
      notes: `Credits added by administrator`
    });

    await logActivity(req.session.user.username, 'credit', `Gave ${amount} credits to ${username} - Invoice: ${invoice.invoiceNumber}`);
    await notifyCreditAdded(req.session.user.username, username, amount, user.credits);

    res.json({
      success: true,
      newBalance: user.credits,
      invoiceNumber: invoice.invoiceNumber
    });
  } catch (error) {
    console.error('Give credits error:', error);
    res.status(500).json({ error: 'Failed to add credits' });
  }
});

app.post('/api/admin/create-account', requireAuth, requireAdmin, async (req, res) => {
  const { username, password, isAdmin, isGuest } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  try {
    const existingUser = await User.findOne({ username: username.toLowerCase() });
    if (existingUser) {
      return res.status(400).json({ error: 'User already exists' });
    }

    const currentUser = await User.findOne({ username: req.session.user.username });
    const guestStatus = isGuest === true || isGuest === 'true';
    const adminStatus = isAdmin === true || isAdmin === 'true';

    let newUserData = {
      username: username.toLowerCase(),
      password,
      isGuest: guestStatus,
      credits: guestStatus ? 0 : 10,
      whitelisted: true
    };

    if (adminStatus) {
      if (currentUser.isOwner && !currentUser.isSuperAdmin) {
        // Owner can only create other Owners (same limited permissions)
        newUserData.isAdmin = false;
        newUserData.isSuperAdmin = false;
        newUserData.isOwner = true;
        newUserData.isLimitedAdmin = false;
        newUserData.adminLevel = 'owner';
        newUserData.credits = 5000;
      } else {
        // Super Admin creates full Super Admin
        newUserData.isAdmin = true;
        newUserData.isSuperAdmin = true;
        newUserData.isOwner = false;
        newUserData.isLimitedAdmin = false;
        newUserData.adminLevel = 'super';
      }
    } else {
      // Regular user
      newUserData.isAdmin = false;
      newUserData.isSuperAdmin = false;
      newUserData.isOwner = false;
      newUserData.isLimitedAdmin = false;
      newUserData.adminLevel = 'none';
    }

    await User.create(newUserData);

    const roleText = guestStatus ? 'Guest' : (adminStatus ? (currentUser.isOwner ? 'Owner' : 'Admin') : 'Regular');
    await logActivity(req.session.user.username, 'admin', `Created account for ${username} (${roleText})`);
    await notifyAdminAction(req.session.user.username, 'Created Account', `${username} (${roleText})`);

    res.json({ success: true, message: `User ${username} created successfully` });
  } catch (error) {
    console.error('Create account error:', error.message);
    res.status(500).json({ error: 'Failed to create account: ' + error.message });
  }
});

app.post('/api/admin/create-owner', requireAuth, requireSuperAdminOnly, async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  try {
    const existingUser = await User.findOne({ username: username.toLowerCase() });
    if (existingUser) {
      return res.status(400).json({ error: 'User already exists' });
    }

    await User.create({
      username: username.toLowerCase(),
      password,
      isAdmin: false,
      isSuperAdmin: false,
      isOwner: true,
      isLimitedAdmin: false,
      adminLevel: 'owner',
      isGuest: false,
      credits: 5000,
      whitelisted: true
    });

    await logActivity(req.session.user.username, 'admin', `Created Owner account: ${username}`);
    await notifyAdminAction(req.session.user.username, 'Created Owner Account', username);

    res.json({ success: true, message: `Owner "${username}" created successfully` });
  } catch (error) {
    console.error('Create owner error:', error.message);
    res.status(500).json({ error: 'Failed to create owner: ' + error.message });
  }
});

app.post('/api/admin/pause-user', requireAuth, requireAdmin, async (req, res) => {
  const { username } = req.body;

  try {
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.isAdmin || user.isOwner) {
      return res.status(400).json({ error: 'Cannot pause admin or owner users' });
    }

    user.isPaused = !user.isPaused;
    user.pausedAt = user.isPaused ? new Date() : null;
    await user.save();

    const action = user.isPaused ? 'Paused User' : 'Resumed User';
    await logActivity(req.session.user.username, 'admin', `${action} ${username}`);
    await notifyAdminAction(req.session.user.username, action, username);

    res.json({
      success: true,
      isPaused: user.isPaused,
      message: `User ${username} ${user.isPaused ? 'paused' : 'resumed'} successfully`
    });
  } catch (error) {
    console.error('Pause user error:', error.message);
    res.status(500).json({ error: 'Failed to update user status' });
  }
});

app.post('/api/admin/delete-user', requireAuth, requireAdmin, async (req, res) => {
  const { username } = req.body;

  try {
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.isAdmin || user.isOwner) {
      return res.status(400).json({ error: 'Cannot delete admin or owner users' });
    }

    await UID.deleteMany({ createdBy: username.toLowerCase() });
    await Activity.deleteMany({ username: username.toLowerCase() });
    await LoginHistory.deleteMany({ username: username.toLowerCase() });
    await Invoice.deleteMany({ username: username.toLowerCase() });
    await User.deleteOne({ username: username.toLowerCase() });

    await logActivity(req.session.user.username, 'admin', `Deleted user ${username} and all associated data`);
    await notifyAdminAction(req.session.user.username, 'Deleted User', username);

    res.json({
      success: true,
      message: `User ${username} deleted successfully`
    });
  } catch (error) {
    console.error('Delete user error:', error.message);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

app.post('/api/admin/delete-guest-bulk', requireAuth, requireAdmin, async (req, res) => {
  const { username } = req.body;

  try {
    const user = await User.findOne({ username: username.toLowerCase() });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (!user.isGuest) {
      return res.status(400).json({ error: 'This user is not a guest. Use regular delete function.' });
    }

    const uidCount = await UID.countDocuments({ createdBy: username.toLowerCase() });
    const uids = await UID.find({ createdBy: username.toLowerCase() });

    for (const uidDoc of uids) {
      try {
        const apiUrl = `${process.env.BASE_URL}?api=${process.env.API_KEY}&action=delete&uid=${uidDoc.uid}`;
        await axios.post(apiUrl, {}, { timeout: 10000 });
        console.log(`✅ Deleted UID ${uidDoc.uid} from API`);
      } catch (error) {
        console.error(`⚠️ Failed to delete UID ${uidDoc.uid} from API:`, error.message);
      }
    }

    await UID.deleteMany({ createdBy: username.toLowerCase() });
    await Activity.deleteMany({ username: username.toLowerCase() });
    await LoginHistory.deleteMany({ username: username.toLowerCase() });
    await Invoice.deleteMany({ username: username.toLowerCase() });
    await User.deleteOne({ username: username.toLowerCase() });

    await logActivity(
      req.session.user.username,
      'admin',
      `Bulk deleted guest ${username} and ${uidCount} UIDs`
    );

    await notifyAdminAction(
      req.session.user.username,
      'Bulk Delete Guest',
      `${username} (${uidCount} UIDs deleted)`
    );

    res.json({
      success: true,
      message: `Guest ${username} and ${uidCount} UIDs deleted successfully`,
      uidsDeleted: uidCount
    });
  } catch (error) {
    console.error('Bulk delete error:', error.message);
    res.status(500).json({ error: 'Failed to bulk delete guest' });
  }
});

app.post('/api/admin/upgrade-guest', requireAuth, requireAdmin, async (req, res) => {
  const { username, credits } = req.body;

  try {
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (!user.isGuest) {
      return res.status(400).json({ error: 'User is not a guest' });
    }

    user.upgradeToRegular(credits || 10);
    await user.save();

    await logActivity(req.session.user.username, 'admin', `Upgraded guest ${username} to regular user with ${credits} credits`);
    await notifyAdminAction(req.session.user.username, 'Upgraded Guest', `${username} → Regular User`);

    res.json({
      success: true,
      message: `${username} upgraded to regular user successfully`,
      credits: user.credits
    });
  } catch (error) {
    console.error('Upgrade guest error:', error);
    res.status(500).json({ error: 'Failed to upgrade guest' });
  }
});

app.get('/api/admin/guests', requireAuth, requireAdmin, async (req, res) => {
  try {
    const guests = await User.find({ isGuest: true })
      .select('username discordVerified guestPassUsed guestPassType createdAt')
      .sort({ createdAt: -1 });

    res.json(guests);
  } catch (error) {
    console.error('Get guests error:', error);
    res.status(500).json({ error: 'Failed to fetch guests' });
  }
});

app.get('/api/admin/user-ips', requireAuth, requireAdmin, async (req, res) => {
  try {
    const currentUser = await User.findOne({ username: req.session.user.username });

    let users;
    if (currentUser.isOwner && !currentUser.isSuperAdmin) {
      // Owner can only see regular users and guests, NOT admins
      users = await User.find({
        isAdmin: false,
        isSuperAdmin: false,
        isOwner: false,
        isLimitedAdmin: false
      })
        .select('username whitelistedIP ipSetAt isPaused networkFingerprint fingerprintLockedAt')
        .sort({ createdAt: -1 });
    } else {
      // Super Admin sees everyone
      users = await User.find()
        .select('username whitelistedIP ipSetAt isPaused networkFingerprint fingerprintLockedAt')
        .sort({ createdAt: -1 });
    }

    console.log(`✅ Fetched ${users.length} users with IPs`);
    res.json(users);
  } catch (error) {
    console.error('Get user IPs error:', error.message);
    res.status(500).json({ error: 'Failed to fetch user IPs' });
  }
});

app.post('/api/admin/reset-ip', requireAuth, requireAdmin, async (req, res) => {
  const { username } = req.body;

  try {
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.isAdmin || user.isOwner) {
      return res.status(400).json({ error: 'Cannot reset admin or owner IP' });
    }

    const oldIP = user.whitelistedIP;
    user.whitelistedIP = null;
    user.ipSetAt = null;
    await user.save();

    await logActivity(req.session.user.username, 'admin', `Reset IP whitelist for ${username} (was: ${oldIP})`);
    await notifyAdminAction(req.session.user.username, 'Reset IP', `${username} (${oldIP})`);

    res.json({
      success: true,
      message: `IP whitelist reset for ${username}. They can login from any IP on their next login.`,
      oldIP: oldIP
    });
  } catch (error) {
    console.error('Reset IP error:', error.message);
    res.status(500).json({ error: 'Failed to reset IP' });
  }
});

app.post('/api/admin/reset-network', requireAuth, requireAdmin, async (req, res) => {
  const { username } = req.body;

  try {
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.isAdmin || user.isOwner) {
      return res.status(400).json({ error: 'Cannot reset admin or owner network' });
    }

    user.resetNetworkFingerprint();
    await user.save();

    await logActivity(req.session.user.username, 'admin', `Reset network fingerprint for ${username}`);
    await notifyAdminAction(req.session.user.username, 'Reset Network Lock', username);

    res.json({
      success: true,
      message: `Network fingerprint reset for ${username}. They can login from any network on their next login.`
    });
  } catch (error) {
    console.error('Reset network error:', error);
    res.status(500).json({ error: 'Failed to reset network fingerprint' });
  }
});

app.post('/api/admin/restore-members', requireAuth, requireSuperAdminOnly, async (req, res) => {
  const { newGuildId, botToken } = req.body;

  if (!newGuildId || !botToken) {
    return res.status(400).json({ error: 'Guild ID and Bot Token required' });
  }

  try {
    const results = await restoreAllMembers(newGuildId, botToken);

    await logActivity(
      req.session.user.username,
      'admin',
      `Restored ${results.success} members to new server ${newGuildId}`
    );

    res.json({
      success: true,
      message: `Restoration complete: ${results.success}/${results.total} members added`,
      stats: results
    });
  } catch (error) {
    console.error('Restoration error:', error);
    res.status(500).json({ error: 'Failed to restore members' });
  }
});

app.post('/api/admin/add-to-guild', requireAuth, requireSuperAdminOnly, async (req, res) => {
  const { username, guildId, botToken } = req.body;

  try {
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const result = await addUserToGuild(user.discordId, guildId, botToken);

    if (result.success) {
      res.json({ success: true, message: `Added ${username} to server` });
    } else {
      res.status(400).json({ error: result.error });
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to add user to guild' });
  }
});

app.get('/api/admin/restoration-stats', requireAuth, requireSuperAdminOnly, async (req, res) => {
  try {
    const stats = await getRestorationStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: 'Failed to get stats' });
  }
});

app.get('/api/invoices', requireAuth, async (req, res) => {
  try {
    const username = req.session.user.username;
    const isAdmin = req.session.user.isAdmin || req.session.user.isOwner;

    let query = {};
    if (!isAdmin) {
      query = { username };
    }

    const invoices = await Invoice.find(query)
      .sort({ createdAt: -1 })
      .limit(50);

    res.json(invoices);
  } catch (error) {
    console.error('Get invoices error:', error);
    res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

app.get('/api/invoice/:invoiceNumber/pdf', requireAuth, async (req, res) => {
  try {
    const { invoiceNumber } = req.params;
    const username = req.session.user.username;
    const isAdmin = req.session.user.isAdmin || req.session.user.isOwner;

    const invoice = await Invoice.findOne({ invoiceNumber });

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    if (!isAdmin && invoice.username !== username) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const doc = new PDFDocument({ margin: 50 });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=Invoice-${invoiceNumber}.pdf`);

    doc.pipe(res);

    doc.fontSize(20).text('UID MANAGER', 50, 50);
    doc.fontSize(10).text('Professional UID Management System', 50, 75);
    doc.fontSize(10).text('EliteBlaze Development', 50, 90);
    doc.fontSize(10).text('support@uidmanager.com', 50, 105);

    doc.fontSize(20).text('INVOICE', 400, 50);
    doc.fontSize(12).text(invoiceNumber, 400, 75);
    doc.fontSize(10).text(`Date: ${moment(invoice.createdAt).format('DD MMM YYYY')}`, 400, 95);

    doc.moveTo(50, 130).lineTo(550, 130).stroke();

    doc.fontSize(12).text('BILL TO:', 50, 150);
    doc.fontSize(10)
      .text(invoice.billingAddress?.name || invoice.username, 50, 170)
      .text(invoice.billingAddress?.email || '', 50, 185)
      .text(invoice.billingAddress?.phone || '', 50, 200);

    doc.fontSize(12).text('INVOICE DETAILS:', 350, 150);
    doc.fontSize(10)
      .text(`Status: ${invoice.status.toUpperCase()}`, 350, 170)
      .text(`Payment Method: ${invoice.paymentMethod}`, 350, 185)
      .text(`Currency: ${invoice.currency}`, 350, 200);

    doc.moveTo(50, 230).lineTo(550, 230).stroke();

    const tableTop = 250;
    doc.fontSize(11).font('Helvetica-Bold');
    doc.text('Description', 50, tableTop);
    doc.text('Qty', 300, tableTop);
    doc.text('Rate', 380, tableTop);
    doc.text('Amount', 480, tableTop, { align: 'right' });

    doc.moveTo(50, tableTop + 15).lineTo(550, tableTop + 15).stroke();

    let y = tableTop + 25;
    doc.font('Helvetica').fontSize(10);

    let description = '';
    if (invoice.type === 'credit_purchase') {
      description = `Credit Purchase - ${invoice.credits} Credits`;
    } else if (invoice.type === 'uid_creation') {
      description = `UID Creation - ${invoice.packageName || 'Package'}\\nUID: ${invoice.uid}`;
    } else if (invoice.type === 'refund') {
      description = `Refund - ${invoice.notes}`;
    }

    doc.text(description, 50, y);
    doc.text('1', 300, y);
    doc.text(`${invoice.currency} ${invoice.subtotal.toFixed(2)}`, 380, y);
    doc.text(`${invoice.currency} ${invoice.subtotal.toFixed(2)}`, 480, y, { align: 'right' });

    y += 80;
    doc.moveTo(50, y).lineTo(550, y).stroke();

    y += 15;
    doc.text('Subtotal:', 350, y);
    doc.text(`${invoice.currency} ${invoice.subtotal.toFixed(2)}`, 480, y, { align: 'right' });

    y += 20;
    doc.text(`Tax (${invoice.taxRate}%):`, 350, y);
    doc.text(`${invoice.currency} ${invoice.tax.toFixed(2)}`, 480, y, { align: 'right' });

    y += 20;
    doc.moveTo(350, y).lineTo(550, y).stroke();

    y += 15;
    doc.fontSize(12).font('Helvetica-Bold');
    doc.text('Total:', 350, y);
    doc.text(`${invoice.currency} ${invoice.total.toFixed(2)}`, 480, y, { align: 'right' });

    doc.fontSize(8).text('Thank you for your business!', 50, 700, { align: 'center' });
    doc.text('This is a computer-generated invoice and does not require a signature.', 50, 715, { align: 'center' });

    doc.end();

  } catch (error) {
    console.error('Generate PDF error:', error);
    res.status(500).json({ error: 'Failed to generate PDF' });
  }
});

app.get('/api/activity', requireAuth, async (req, res) => {
  try {
    const username = req.session.user.username;
    let query = {};

    if (!req.session.user.isAdmin && !req.session.user.isOwner) {
      query = { username };
    }

    const activities = await Activity.find(query)
      .sort({ timestamp: -1 })
      .limit(20);

    res.json(activities);
  } catch (error) {
    res.status(500).json([]);
  }
});

app.get('/api/login-history', requireAuth, async (req, res) => {
  try {
    const username = req.session.user.username;
    let query = {};

    if (!req.session.user.isAdmin && !req.session.user.isOwner) {
      query = { username };
    }

    const history = await LoginHistory.find(query)
      .sort({ timestamp: -1 })
      .limit(20);

    res.json(history);
  } catch (error) {
    res.status(500).json([]);
  }
});

// ============================================
// PAYMENT ROUTES (NOWPayments)
// ============================================

app.get('/buy-credits', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'buy-credits.html'));
});

app.post('/api/payment/create', requireAuth, async (req, res) => {
  const { credits } = req.body;
  const username = req.session.user.username;

  if (!credits || credits < 1) {
    return res.status(400).json({ error: 'Invalid credit amount' });
  }

  const amountUSD = credits * 1;

  try {
    const orderId = `${username}-${Date.now()}`;

    const payment = await nowpayments.createPayment(
      amountUSD,
      orderId,
      username
    );

    await Invoice.create({
      invoiceNumber: await generateInvoiceNumber(),
      username,
      type: 'credit_purchase',
      amount: amountUSD,
      credits,
      status: 'pending',
      paymentMethod: 'crypto',
      currency: 'USDT',
      subtotal: amountUSD,
      tax: 0,
      taxRate: 0,
      total: amountUSD
    });

    await logActivity(username, 'payment', `Initiated crypto payment for ${credits} credits`);

    res.json({
      success: true,
      paymentId: payment.payment_id,
      payAddress: payment.pay_address,
      payAmount: payment.pay_amount,
      payCurrency: payment.pay_currency
    });
  } catch (error) {
    console.error('Payment error:', error);
    res.status(500).json({ error: 'Failed to create payment' });
  }
});

app.post('/api/payment/webhook', async (req, res) => {
  try {
    const { payment_id, payment_status } = req.body;

    if (payment_status === 'finished' || payment_status === 'confirmed') {
      const invoice = await Invoice.findOne({ invoiceNumber: payment_id.toString() });

      if (invoice && invoice.status === 'pending') {
        invoice.status = 'paid';
        await invoice.save();

        const user = await User.findOne({ username: invoice.username });
        user.credits += invoice.credits;
        await user.save();

        await logActivity(invoice.username, 'payment', `Payment confirmed: ${invoice.credits} credits added`);
        await notifyCreditAdded('Crypto Payment', invoice.username, invoice.credits, user.credits);

        console.log(`✅ Payment confirmed: ${invoice.credits} credits → ${invoice.username}`);
      }
    }

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Webhook error:', error);
    res.status(500).json({ error: 'Failed' });
  }
});

app.get('/api/payment/status/:paymentId', requireAuth, async (req, res) => {
  try {
    const { paymentId } = req.params;

    const status = await nowpayments.getPaymentStatus(paymentId);
    const invoice = await Invoice.findOne({ invoiceNumber: paymentId.toString() });

    res.json({
      paymentStatus: status.payment_status,
      invoiceStatus: invoice ? invoice.status : 'not_found',
      credits: invoice ? invoice.credits : 0
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to check status' });
  }
});


app.post('/api/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const username = req.session.user.username;

  try {
    const user = await User.findOne({ username });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.password !== currentPassword) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    user.password = newPassword;
    user.lastPasswordChange = new Date();
    await user.save();

    await logActivity(username, 'security', 'Password changed');
    await notifyAdminAction(username, 'Changed Password', 'Security');

    res.json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to change password' });
  }
});

app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

app.use((err, req, res, next) => {
  console.error('Server error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 Server running on port ${PORT}`);
  console.log(`🚀 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`✅ Server ready - accepting connections`);
  console.log(`🔐 Discord OAuth: ${process.env.DISCORD_CLIENT_ID ? 'Configured' : 'Not configured'}`);
  console.log(`🔒 Network Security: Enabled (Guests excluded)`);
  console.log(`🔄 Member Restoration: ${process.env.DISCORD_CLIENT_ID ? 'Available' : 'Requires Discord setup'}`);
});

server.on('error', (err) => {
  console.error('❌ Server error:', err.message);
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use`);
  }
});

const gracefulShutdown = async (signal) => {
  console.log(`${signal} signal received: closing server`);
  server.close(async () => {
    try {
      await mongoose.connection.close();
      console.log('MongoDB connection closed');
      process.exit(0);
    } catch (err) {
      console.error('Error during shutdown:', err);
      process.exit(1);
    }
  });
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

module.exports = app;
