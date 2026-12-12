const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Franchise = require('../models/Franchise');
const Student = require('../models/Student');
const Counter = require('../models/Counter');

const JWT_SECRET = process.env.JWT_SECRET || 'franchise_secret_key';

const generateToken = (id) => {
  return jwt.sign({ id, role: 'franchise' }, JWT_SECRET, { expiresIn: '30d' });
};

const escapeRegex = (str = '') => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const sanitizeFranchise = (doc) => {
  if (!doc) return null;
  const obj = doc.toObject ? doc.toObject() : { ...doc };
  delete obj.password;
  return obj;
};

const isAdminRequest = (req) => {
  const xAdmin = req.headers['x-admin-token'];
  const auth = req.headers.authorization;
  return xAdmin === 'admin-token' || auth === 'Bearer admin-token';
};

const requireAdmin = (req, res, next) => {
  if (!isAdminRequest(req)) {
    return res.status(401).json({ message: 'Admin authorization required' });
  }
  next();
};

const verifyFranchiseAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Authorization token required' });
    }
    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);
    const franchise = await Franchise.findById(decoded.id);
    if (!franchise) {
      return res.status(401).json({ message: 'Franchise account not found' });
    }
    if (franchise.status !== 'approved') {
      return res.status(403).json({
        code: franchise.status.toUpperCase(),
        status: franchise.status,
        message:
          franchise.status === 'pending'
            ? 'Your application is pending admin approval.'
            : franchise.status === 'suspended'
            ? 'Your center access has been suspended by Admin.'
            : 'Your application is not active. Please contact NIICT Admin.'
      });
    }
    req.franchise = franchise;
    next();
  } catch (err) {
    return res.status(401).json({ message: 'Invalid or expired session token' });
  }
};

async function generateCenterCode() {
  for (let i = 0; i < 20; i++) {
    const counter = await Counter.findOneAndUpdate(
      { _id: 'franchiseCenterCode' },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    const candidate = `NIICT-ATC-${String(counter.seq).padStart(3, '0')}`;
    const existing = await Franchise.findOne({ centerCode: candidate });
    if (!existing) return candidate;
  }
  throw new Error('Could not generate unique center code');
}

// Multer setup for center signature uploads
const signatureStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    const dir = path.join(__dirname, '../uploads/signatures');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase() || '.png';
    cb(null, `sig_${req.franchise._id}_${Date.now()}${ext}`);
  }
});

const uploadSignature = multer({
  storage: signatureStorage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = /png|jpg|jpeg|webp/;
    const extOk = allowed.test(path.extname(file.originalname).toLowerCase());
    const mimeOk = allowed.test(file.mimetype);
    if (extOk && mimeOk) return cb(null, true);
    cb(new Error('Only PNG, JPG, JPEG, or WEBP signature images are allowed'));
  }
});

// =========================================================================
// PUBLIC & ADMIN LISTING / DISCOVERY ROUTES (MUST BE BEFORE /:id)
// =========================================================================

// GET /api/franchise - List all franchises with live student counts
router.get('/', async (req, res) => {
  try {
    const franchises = await Franchise.find()
      .select('-password')
      .sort({ createdAt: -1 })
      .lean();

    const studentStats = await Student.aggregate([
      { $match: { franchiseId: { $ne: null } } },
      {
        $group: {
          _id: '$franchiseId',
          total: { $sum: 1 },
          paid: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, 1, 0] } },
          pending: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } }
        }
      }
    ]);

    const statsMap = new Map(
      studentStats.map((s) => [String(s._id), s])
    );

    const enriched = franchises.map((f) => {
      const st = statsMap.get(String(f._id));
      return {
        ...f,
        studentCount: st?.total || 0,
        paidStudentCount: st?.paid || 0,
        pendingStudentCount: st?.pending || 0
      };
    });

    res.json(enriched);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// GET /api/franchise/activity-summary - Admin telemetry across centers
router.get('/activity-summary', requireAdmin, async (req, res) => {
  try {
    const franchises = await Franchise.find().select('-password').lean();
    const totalStudents = await Student.countDocuments({ franchiseId: { $ne: null } });

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    const recentLogins = [];
    const recentOrders = [];
    let totalLogins = 0;
    let loggedInToday = 0;

    franchises.forEach((f) => {
      totalLogins += f.loginCount || 0;
      if (f.lastLoginAt && new Date(f.lastLoginAt) >= startOfToday) {
        loggedInToday += 1;
      }
      if (Array.isArray(f.loginHistory)) {
        f.loginHistory.forEach((h) => {
          recentLogins.push({
            franchiseId: f._id,
            instituteName: f.instituteName,
            ownerName: f.ownerName,
            email: f.email,
            centerCode: f.centerCode || '—',
            status: f.status,
            loggedInAt: h.loggedInAt,
            ip: h.ip || '',
            userAgent: h.userAgent || '',
            identifierUsed: h.identifierUsed || f.email,
            loginCount: f.loginCount || 0
          });
        });
      }
      if (Array.isArray(f.certificateOrders)) {
        f.certificateOrders.forEach((ord) => {
          recentOrders.push({
            franchiseId: f._id,
            instituteName: f.instituteName,
            centerCode: f.centerCode || '—',
            ...ord
          });
        });
      }
    });

    recentLogins.sort((a, b) => new Date(b.loggedInAt) - new Date(a.loggedInAt));
    recentOrders.sort((a, b) => new Date(b.date) - new Date(a.date));

    res.json({
      counts: {
        total: franchises.length,
        approved: franchises.filter((f) => f.status === 'approved').length,
        pending: franchises.filter((f) => f.status === 'pending').length,
        rejected: franchises.filter((f) => f.status === 'rejected').length,
        suspended: franchises.filter((f) => f.status === 'suspended').length,
        totalLogins,
        loggedInToday,
        totalStudents,
        pendingOrders: recentOrders.filter((o) => o.status === 'Processing').length
      },
      recentLogins: recentLogins.slice(0, 40),
      recentOrders: recentOrders.slice(0, 40)
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// GET /api/franchise/status-check?query=... - Public status check by email, phone or centerCode
router.get('/status-check', async (req, res) => {
  try {
    const q = (req.query.query || '').trim();
    if (!q) {
      return res.status(400).json({ message: 'Please enter registered Email, Phone, or Center Code' });
    }

    const franchise = await Franchise.findOne({
      $or: [
        { email: new RegExp(`^${escapeRegex(q)}$`, 'i') },
        { contact1: q },
        { centerCode: q.toUpperCase() }
      ]
    }).select('instituteName ownerName status centerCode applicationDate approvedAt rejectionReason registrationSource district state');

    if (!franchise) {
      return res.status(404).json({ message: 'No franchise application found for this Email, Phone, or Center Code.' });
    }

    res.json(franchise);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// GET /api/franchise/verify/:code - Public Authorized Center verification
router.get('/verify/:code', async (req, res) => {
  try {
    const code = (req.params.code || '').trim().toUpperCase();
    const franchise = await Franchise.findOne({ centerCode: code, status: 'approved' })
      .select('instituteName ownerName centerCode district state instituteAddress approvedAt status');

    if (!franchise) {
      return res.status(404).json({ message: 'No active authorized center found with this Center Code.' });
    }
    res.json(franchise);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================================
// AUTHENTICATED FRANCHISE PORTAL (/me) ROUTES
// =========================================================================

// GET /api/franchise/me - Live authenticated center profile
router.get('/me', verifyFranchiseAuth, async (req, res) => {
  res.json(sanitizeFranchise(req.franchise));
});

// PATCH /api/franchise/me - Update safe center profile fields or password
router.patch('/me', verifyFranchiseAuth, async (req, res) => {
  try {
    const franchise = req.franchise;
    const allowedFields = [
      'contact2',
      'whatsapp',
      'ownerAddress',
      'instituteAddress',
      'totalComputers',
      'centerAreaSqFt',
      'staffCount',
      'hasInternet',
      'hasProjector'
    ];

    allowedFields.forEach((field) => {
      if (req.body[field] !== undefined) {
        franchise[field] = req.body[field];
      }
    });

    if (req.body.newPassword) {
      if (!req.body.currentPassword) {
        return res.status(400).json({ message: 'Current password is required to set a new password' });
      }
      const isCurrentValid = await franchise.matchPassword(req.body.currentPassword);
      if (!isCurrentValid) {
        return res.status(400).json({ message: 'Current password is incorrect' });
      }
      if (String(req.body.newPassword).length < 6) {
        return res.status(400).json({ message: 'New password must be at least 6 characters' });
      }
      franchise.password = req.body.newPassword;
    }

    const updated = await franchise.save();
    res.json({
      message: 'Profile updated successfully',
      franchise: sanitizeFranchise(updated)
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// POST /api/franchise/me/signature - Upload & save center signature
router.post('/me/signature', verifyFranchiseAuth, uploadSignature.single('signature'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'Signature image file is required' });
    }
    const franchise = req.franchise;
    franchise.signatureUrl = `/uploads/signatures/${req.file.filename}`;
    const updated = await franchise.save();
    res.json({
      message: 'Signature uploaded and saved successfully',
      signatureUrl: updated.signatureUrl,
      franchise: sanitizeFranchise(updated)
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// POST /api/franchise/me/wallet/add - Record wallet balance recharge
router.post('/me/wallet/add', verifyFranchiseAuth, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    const method = (req.body.method || 'UPI').toUpperCase();
    const reference = (req.body.reference || '').trim();

    if (!amount || isNaN(amount) || amount < 100) {
      return res.status(400).json({ message: 'Minimum amount to add is ₹100' });
    }

    const franchise = req.franchise;
    const txnId = `TXN-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`;

    franchise.walletBalance = (franchise.walletBalance || 0) + amount;
    franchise.walletTransactions.unshift({
      txnId,
      date: new Date(),
      type: 'credit',
      amount,
      description: reference
        ? `Wallet Recharge via ${method} (Ref: ${reference})`
        : `Wallet Recharge via ${method}`,
      method,
      status: 'Success',
      createdBy: franchise.ownerName
    });

    const updated = await franchise.save();
    res.json({
      message: `₹${amount} added to wallet successfully`,
      txnId,
      walletBalance: updated.walletBalance,
      franchise: sanitizeFranchise(updated)
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// POST /api/franchise/me/pay-students - Pay / confirm registration fee for center's pending students
router.post('/me/pay-students', verifyFranchiseAuth, async (req, res) => {
  try {
    const { studentIds = [], feePerStudent = 500, paymentSource = 'wallet' } = req.body;
    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return res.status(400).json({ message: 'Please select at least one student' });
    }

    const franchise = req.franchise;
    const students = await Student.find({
      _id: { $in: studentIds },
      franchiseId: franchise._id,
      status: 'pending'
    });

    if (students.length === 0) {
      return res.status(404).json({ message: 'No matching pending students found for your center' });
    }

    const perFee = Math.max(0, Number(feePerStudent) || 0);
    const totalAmount = students.length * perFee;

    if (paymentSource === 'wallet' && totalAmount > 0) {
      if ((franchise.walletBalance || 0) < totalAmount) {
        return res.status(400).json({
          message: `Insufficient wallet balance (₹${franchise.walletBalance || 0}). Required ₹${totalAmount}. Please Add Fund or choose Direct/Cash Settlement.`
        });
      }
      franchise.walletBalance -= totalAmount;
      franchise.walletTransactions.unshift({
        txnId: `TXN-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`,
        date: new Date(),
        type: 'debit',
        amount: totalAmount,
        description: `Student Fee Settlement (${students.length} student${students.length > 1 ? 's' : ''})`,
        method: 'Wallet',
        status: 'Success',
        createdBy: franchise.ownerName
      });
      await franchise.save();
    }

    await Student.updateMany(
      { _id: { $in: students.map((s) => s._id) } },
      { $set: { status: 'paid' } }
    );

    res.json({
      message: `${students.length} student(s) marked as Paid successfully`,
      paidCount: students.length,
      totalAmount,
      franchise: sanitizeFranchise(franchise)
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// POST /api/franchise/me/orders - Create physical certificate/marksheet order
router.post('/me/orders', verifyFranchiseAuth, async (req, res) => {
  try {
    const { studentIds = [], studentNames = [], quantity, unitFee = 100, remarks = '', paymentSource = 'wallet' } = req.body;
    const qty = Number(quantity) || studentIds.length || 0;
    if (qty <= 0) {
      return res.status(400).json({ message: 'Quantity or selected students must be at least 1' });
    }

    const courierCharge = qty >= 3 ? 0 : 70;
    const totalAmount = qty * Math.max(0, Number(unitFee) || 100) + courierCharge;
    const franchise = req.franchise;

    if (paymentSource === 'wallet') {
      if ((franchise.walletBalance || 0) < totalAmount) {
        return res.status(400).json({
          message: `Insufficient wallet balance (₹${franchise.walletBalance || 0}). Required ₹${totalAmount} (includes ₹${courierCharge} courier).`
        });
      }
      franchise.walletBalance -= totalAmount;
      franchise.walletTransactions.unshift({
        txnId: `TXN-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`,
        date: new Date(),
        type: 'debit',
        amount: totalAmount,
        description: `Certificate Order (${qty} pcs)`,
        method: 'Wallet',
        status: 'Success',
        createdBy: franchise.ownerName
      });
    }

    const orderId = `ORD-${new Date().getFullYear()}-${String((franchise.certificateOrders?.length || 0) + 1).padStart(3, '0')}`;
    franchise.certificateOrders.unshift({
      orderId,
      date: new Date(),
      studentIds,
      studentNames,
      quantity: qty,
      amount: totalAmount,
      courierCharge,
      status: 'Processing',
      trackingNo: 'Pending',
      remarks
    });

    const updated = await franchise.save();
    res.status(201).json({
      message: `Certificate order ${orderId} submitted successfully`,
      orderId,
      franchise: sanitizeFranchise(updated)
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// =========================================================================
// REGISTRATION & LOGIN ROUTES
// =========================================================================

// POST /api/franchise - Public Self-Registration (ALWAYS pending admin approval)
router.post('/', async (req, res) => {
  try {
    const normalizedEmail = (req.body.email || '').trim().toLowerCase();
    if (!normalizedEmail) {
      return res.status(400).json({ message: 'Email is required' });
    }
    if (!req.body.password || String(req.body.password).length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters' });
    }

    const existing = await Franchise.findOne({
      email: new RegExp(`^${escapeRegex(normalizedEmail)}$`, 'i')
    });
    if (existing) {
      return res.status(400).json({ message: 'Email already registered' });
    }

    const franchise = new Franchise({
      instituteName: req.body.instituteName,
      ownerName: req.body.ownerName,
      dob: req.body.dob || undefined,
      pan: req.body.pan || '',
      gst: req.body.gst || '',
      contact1: req.body.contact1,
      contact2: req.body.contact2 || '',
      whatsapp: req.body.whatsapp || '',
      email: normalizedEmail,
      ownerAddress: req.body.ownerAddress || '',
      instituteAddress: req.body.instituteAddress,
      pinCode: req.body.pinCode,
      district: req.body.district,
      state: req.body.state,
      password: req.body.password,
      totalComputers: Number(req.body.totalComputers) || 0,
      centerAreaSqFt: Number(req.body.centerAreaSqFt) || 0,
      staffCount: Number(req.body.staffCount) || 1,
      hasInternet: req.body.hasInternet !== undefined ? Boolean(req.body.hasInternet) : true,
      hasProjector: Boolean(req.body.hasProjector),
      // Strictly enforce pending status for public registrations
      status: 'pending',
      registrationSource: 'self'
    });

    const newFranchise = await franchise.save();
    res.status(201).json({
      _id: newFranchise._id,
      instituteName: newFranchise.instituteName,
      ownerName: newFranchise.ownerName,
      email: newFranchise.email,
      contact1: newFranchise.contact1,
      status: newFranchise.status,
      registrationSource: newFranchise.registrationSource,
      applicationDate: newFranchise.applicationDate
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ message: 'Email already registered' });
    }
    res.status(400).json({ message: err.message });
  }
});

// POST /api/franchise/admin-create - Admin Direct Registration (IMMEDIATE approval + Center Code)
router.post('/admin-create', requireAdmin, async (req, res) => {
  try {
    const normalizedEmail = (req.body.email || '').trim().toLowerCase();
    if (!normalizedEmail) {
      return res.status(400).json({ message: 'Email is required' });
    }
    if (!req.body.password || String(req.body.password).length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters' });
    }

    const existing = await Franchise.findOne({
      email: new RegExp(`^${escapeRegex(normalizedEmail)}$`, 'i')
    });
    if (existing) {
      return res.status(400).json({ message: 'A franchise with this email already exists' });
    }

    const centerCode = await generateCenterCode();
    const initialWallet = Math.max(0, Number(req.body.walletBalance) || 0);
    const walletTransactions = [];
    if (initialWallet > 0) {
      walletTransactions.push({
        txnId: `TXN-${Date.now().toString().slice(-6)}01`,
        date: new Date(),
        type: 'credit',
        amount: initialWallet,
        description: 'Opening Wallet Balance (Admin Setup)',
        method: 'Admin',
        status: 'Success',
        createdBy: 'Admin'
      });
    }

    const franchise = new Franchise({
      instituteName: req.body.instituteName,
      ownerName: req.body.ownerName,
      dob: req.body.dob || undefined,
      pan: req.body.pan || '',
      gst: req.body.gst || '',
      contact1: req.body.contact1,
      contact2: req.body.contact2 || '',
      whatsapp: req.body.whatsapp || '',
      email: normalizedEmail,
      ownerAddress: req.body.ownerAddress || '',
      instituteAddress: req.body.instituteAddress,
      pinCode: req.body.pinCode,
      district: req.body.district,
      state: req.body.state,
      password: req.body.password,
      totalComputers: Number(req.body.totalComputers) || 0,
      centerAreaSqFt: Number(req.body.centerAreaSqFt) || 0,
      staffCount: Number(req.body.staffCount) || 1,
      hasInternet: req.body.hasInternet !== undefined ? Boolean(req.body.hasInternet) : true,
      hasProjector: Boolean(req.body.hasProjector),
      adminNotes: req.body.adminNotes || '',
      walletBalance: initialWallet,
      walletTransactions,
      // Instant approval for admin-created centers
      centerCode,
      status: 'approved',
      registrationSource: 'admin',
      approvedAt: new Date(),
      approvedBy: 'Admin'
    });

    const newFranchise = await franchise.save();
    res.status(201).json({
      message: 'Franchise registered and immediately approved!',
      franchise: sanitizeFranchise(newFranchise)
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ message: 'Email or Center Code already registered' });
    }
    res.status(400).json({ message: err.message });
  }
});

// POST /api/franchise/login - Center Login (supports Email OR Center Code, enforces Admin approval)
router.post('/login', async (req, res) => {
  try {
    const rawIdentifier = (req.body.identifier || req.body.email || '').trim();
    const password = req.body.password || '';

    if (!rawIdentifier || !password) {
      return res.status(400).json({ message: 'Email / Center Code and password are required' });
    }

    const franchise = await Franchise.findOne({
      $or: [
        { email: new RegExp(`^${escapeRegex(rawIdentifier)}$`, 'i') },
        { centerCode: rawIdentifier.toUpperCase() }
      ]
    });

    if (!franchise) {
      return res.status(401).json({ message: 'Invalid Email / Center Code or password' });
    }

    const isMatch = await franchise.matchPassword(password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid Email / Center Code or password' });
    }

    if (franchise.status === 'pending') {
      return res.status(403).json({
        code: 'PENDING_APPROVAL',
        status: 'pending',
        message: 'Your application is pending Admin approval. You can log in once NIICT Admin approves your franchise.'
      });
    }

    if (franchise.status === 'rejected') {
      return res.status(403).json({
        code: 'REJECTED',
        status: 'rejected',
        message: franchise.rejectionReason
          ? `Your franchise application was rejected: ${franchise.rejectionReason}`
          : 'Your franchise application was rejected. Please contact NIICT Head Office.'
      });
    }

    if (franchise.status === 'suspended') {
      return res.status(403).json({
        code: 'SUSPENDED',
        status: 'suspended',
        message: 'Your franchise center login has been suspended. Please contact NIICT Admin.'
      });
    }

    // Ensure legacy approved franchises also receive a centerCode
    if (!franchise.centerCode) {
      franchise.centerCode = await generateCenterCode();
    }
    if (!franchise.approvedAt) {
      franchise.approvedAt = franchise.updatedAt || franchise.createdAt || new Date();
    }

    // Track login telemetry
    const clientIp =
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      req.socket?.remoteAddress ||
      '';
    const userAgent = (req.headers['user-agent'] || '').slice(0, 180);

    franchise.lastLoginAt = new Date();
    franchise.loginCount = (franchise.loginCount || 0) + 1;
    franchise.loginHistory.unshift({
      loggedInAt: franchise.lastLoginAt,
      ip: clientIp,
      userAgent,
      identifierUsed: rawIdentifier
    });
    if (franchise.loginHistory.length > 30) {
      franchise.loginHistory = franchise.loginHistory.slice(0, 30);
    }

    await franchise.save();

    const safeData = sanitizeFranchise(franchise);
    res.json({
      ...safeData,
      token: generateToken(franchise._id)
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================================
// INDIVIDUAL FRANCHISE ADMIN MANAGEMENT ROUTES (/:id)
// =========================================================================

// GET /api/franchise/:id - Full franchise profile + center's students
router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid franchise ID format' });
    }
    const franchise = await Franchise.findById(req.params.id).select('-password');
    if (!franchise) return res.status(404).json({ message: 'Franchise not found' });

    const students = await Student.find({ franchiseId: franchise._id })
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      ...franchise.toObject(),
      students
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// PATCH /api/franchise/:id - Admin update status, details, wallet, password, or orders
router.patch('/:id', requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid franchise ID format' });
    }
    const franchise = await Franchise.findById(req.params.id);
    if (!franchise) return res.status(404).json({ message: 'Franchise not found' });

    // Status transitions
    if (req.body.status && ['pending', 'approved', 'rejected', 'suspended'].includes(req.body.status)) {
      franchise.status = req.body.status;
      if (req.body.status === 'approved') {
        if (!franchise.centerCode) {
          franchise.centerCode = await generateCenterCode();
        }
        if (!franchise.approvedAt) {
          franchise.approvedAt = new Date();
        }
        franchise.approvedBy = 'Admin';
        franchise.rejectionReason = '';
      } else if (req.body.status === 'rejected' && req.body.rejectionReason !== undefined) {
        franchise.rejectionReason = req.body.rejectionReason;
      }
    }

    if (req.body.rejectionReason !== undefined && req.body.status !== 'approved') {
      franchise.rejectionReason = req.body.rejectionReason;
    }

    // Editable profile fields
    const editableFields = [
      'instituteName',
      'ownerName',
      'dob',
      'pan',
      'gst',
      'contact1',
      'contact2',
      'whatsapp',
      'ownerAddress',
      'instituteAddress',
      'pinCode',
      'district',
      'state',
      'totalComputers',
      'centerAreaSqFt',
      'staffCount',
      'hasInternet',
      'hasProjector',
      'adminNotes'
    ];
    editableFields.forEach((field) => {
      if (req.body[field] !== undefined) {
        franchise[field] = req.body[field];
      }
    });

    if (req.body.email !== undefined) {
      const normalized = String(req.body.email).trim().toLowerCase();
      if (normalized && normalized !== franchise.email) {
        const dup = await Franchise.findOne({
          _id: { $ne: franchise._id },
          email: new RegExp(`^${escapeRegex(normalized)}$`, 'i')
        });
        if (dup) {
          return res.status(400).json({ message: 'Another center already uses this email' });
        }
        franchise.email = normalized;
      }
    }

    // Admin Password Reset
    if (req.body.newPassword) {
      if (String(req.body.newPassword).length < 6) {
        return res.status(400).json({ message: 'Password must be at least 6 characters' });
      }
      franchise.password = req.body.newPassword;
    }

    // Admin Wallet Adjustment
    if (req.body.walletAdjustment && Number(req.body.walletAdjustment.amount) > 0) {
      const adjAmount = Number(req.body.walletAdjustment.amount);
      const adjType = req.body.walletAdjustment.type === 'debit' ? 'debit' : 'credit';
      const adjDesc = (req.body.walletAdjustment.description || '').trim() ||
        (adjType === 'credit' ? 'Wallet Credited by Admin' : 'Wallet Debited by Admin');

      if (adjType === 'debit' && (franchise.walletBalance || 0) < adjAmount) {
        return res.status(400).json({ message: 'Cannot debit more than current wallet balance' });
      }

      franchise.walletBalance =
        adjType === 'credit'
          ? (franchise.walletBalance || 0) + adjAmount
          : (franchise.walletBalance || 0) - adjAmount;

      franchise.walletTransactions.unshift({
        txnId: `TXN-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`,
        date: new Date(),
        type: adjType,
        amount: adjAmount,
        description: adjDesc,
        method: 'Admin',
        status: 'Success',
        createdBy: 'Admin'
      });
    }

    // Admin Incentive Award
    if (req.body.incentiveAdjustment && Number(req.body.incentiveAdjustment.amount) > 0) {
      const incAmt = Number(req.body.incentiveAdjustment.amount);
      const incDesc = (req.body.incentiveAdjustment.description || '').trim() || 'Center Incentive Credited by Admin';
      franchise.incentiveBalance = (franchise.incentiveBalance || 0) + incAmt;
      franchise.incentiveTransactions.unshift({
        incId: `INC-${Date.now().toString().slice(-6)}`,
        date: new Date(),
        amount: incAmt,
        description: incDesc,
        status: 'Credited'
      });
    }

    // Certificate Order update
    if (req.body.orderUpdate && req.body.orderUpdate.orderId) {
      const { orderId, status: orderStatus, trackingNo, remarks } = req.body.orderUpdate;
      const ord = franchise.certificateOrders.find((o) => o.orderId === orderId);
      if (ord) {
        if (orderStatus) ord.status = orderStatus;
        if (trackingNo !== undefined) ord.trackingNo = trackingNo;
        if (remarks !== undefined) ord.remarks = remarks;
      }
    }

    const updatedFranchise = await franchise.save();
    res.json(sanitizeFranchise(updatedFranchise));
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// DELETE /api/franchise/:id
router.delete('/:id', requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid franchise ID format' });
    }

    const deletedFranchise = await Franchise.findByIdAndDelete(req.params.id);
    if (!deletedFranchise) return res.status(404).json({ message: 'Franchise not found' });

    res.json({ message: 'Franchise deleted successfully', deletedId: deletedFranchise._id });
  } catch (err) {
    res.status(500).json({ message: 'Error deleting franchise' });
  }
});

module.exports = router;
