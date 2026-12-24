const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Course = require('../models/Course');
const CourseFeePlan = require('../models/CourseFeePlan');
const StudentFee = require('../models/StudentFee');
const FeeReceipt = require('../models/FeeReceipt');
const FeeInvoice = require('../models/FeeInvoice');
const Admission = require('../models/Admission');
const Enquiry = require('../models/Enquiry');
const Counter = require('../models/Counter');
const ExamCandidate = require('../models/ExamCandidate');
const { syncFeeStudentToExamCandidate } = require('../utils/examHelpers');
const {
  MONTH_NAMES,
  parseMonthYear,
  getCurrentMonthInfo,
  generateReceiptNumber,
  generateInvoiceNumber,
  getOrCreateFeeSettings,
  syncInvoiceSettlementToStudentFee,
  computeMonthlyDueReport,
  generateMonthlyBillsForMonth,
  ensureCurrentMonthAutoBilled,
  collectCombinedStudentDues
} = require('../utils/feeBillingHelpers');

// Trigger idempotent start-of-month auto-billing once MongoDB connects
if (mongoose.connection.readyState === 1) {
  ensureCurrentMonthAutoBilled();
} else {
  mongoose.connection.once('open', () => {
    ensureCurrentMonthAutoBilled();
  });
}

const STANDARD_COMPUTER_COURSES = [
  { courseName: 'O Level (NIELIT)', shortCode: 'O-LEVEL', durationMonths: 12, admissionFee: 1000, bookFee: 1200, monthlyFee: 1000 },
  { courseName: 'BCC (Basic Computer Course)', shortCode: 'BCC', durationMonths: 3, admissionFee: 400, bookFee: 300, monthlyFee: 600 },
  { courseName: 'CCA (Certificate in Computer Applications)', shortCode: 'CCA', durationMonths: 6, admissionFee: 500, bookFee: 500, monthlyFee: 550 },
  { courseName: 'DTP (Desktop Publishing)', shortCode: 'DTP', durationMonths: 3, admissionFee: 500, bookFee: 400, monthlyFee: 700 },
  { courseName: 'DIT (Diploma in Information Technology)', shortCode: 'DIT', durationMonths: 12, admissionFee: 800, bookFee: 900, monthlyFee: 650 }
];

function parseDurationMonths(durationStr, fallback = 3) {
  if (!durationStr) return fallback;
  const s = String(durationStr).toLowerCase();
  const yearMatch = s.match(/(\d+)\s*year/);
  if (yearMatch) return Math.max(1, parseInt(yearMatch[1], 10) * 12);
  const monthMatch = s.match(/(\d+)\s*month/);
  if (monthMatch) return Math.max(1, parseInt(monthMatch[1], 10));
  const numMatch = s.match(/(\d+)/);
  if (numMatch) return Math.max(1, parseInt(numMatch[1], 10));
  return fallback;
}

function deriveShortCode(title = '') {
  const paren = title.match(/\(([^)]+)\)/);
  if (paren && paren[1].length <= 12) return paren[1].toUpperCase();
  const firstWord = title.trim().split(/[\s(]/)[0] || '';
  return firstWord.slice(0, 10).toUpperCase();
}

function deriveBreakdownFromCourse(course) {
  const durationMonths = course.durationMonths > 0
    ? course.durationMonths
    : parseDurationMonths(course.duration, 3);

  const hasExplicit =
    (Number(course.admissionFee) || 0) > 0 ||
    (Number(course.bookFee) || 0) > 0 ||
    (Number(course.monthlyFee) || 0) > 0;

  if (hasExplicit) {
    return {
      durationMonths,
      admissionFee: Math.max(0, Number(course.admissionFee) || 0),
      bookFee: Math.max(0, Number(course.bookFee) || 0),
      monthlyFee: Math.max(0, Number(course.monthlyFee) || 0)
    };
  }

  const totalPrice = Number(String(course.price || '').replace(/[^0-9.]/g, '')) || 0;
  if (totalPrice <= 0) {
    return { durationMonths, admissionFee: 500, bookFee: 500, monthlyFee: 500 };
  }

  let admissionFee = totalPrice >= 8000 ? 1000 : totalPrice >= 4000 ? 500 : 400;
  let bookFee = totalPrice >= 8000 ? 1000 : totalPrice >= 4000 ? 500 : 300;

  if (admissionFee + bookFee >= totalPrice) {
    admissionFee = Math.round(totalPrice * 0.2);
    bookFee = Math.round(totalPrice * 0.15);
  }

  const remainder = Math.max(0, totalPrice - admissionFee - bookFee);
  const rawMonthly = durationMonths > 0 ? remainder / durationMonths : remainder;
  const monthlyFee = rawMonthly >= 100
    ? Math.floor(rawMonthly / 50) * 50
    : Math.floor(rawMonthly);
  const leftover = remainder - monthlyFee * durationMonths;
  admissionFee += Math.max(0, Math.round(leftover));

  return { durationMonths, admissionFee, bookFee, monthlyFee };
}

let syncCoursesPromise = null;

async function syncCoursesToFeePlans() {
  if (syncCoursesPromise) return syncCoursesPromise;
  syncCoursesPromise = (async () => {
    const [catalogCourses, existingPlans] = await Promise.all([
      Course.find().sort({ createdAt: 1 }).lean(),
      CourseFeePlan.find().lean()
    ]);

    for (const course of catalogCourses) {
      const matched = existingPlans.find(
        (p) =>
          (p.courseId && String(p.courseId) === String(course._id)) ||
          p.courseName.toLowerCase() === (course.title || '').trim().toLowerCase()
      );

      if (!matched && course.title) {
        const breakdown = deriveBreakdownFromCourse(course);
        try {
          await CourseFeePlan.create({
            courseId: course._id,
            courseName: course.title.trim(),
            shortCode: deriveShortCode(course.title),
            category: 'Computer Course',
            durationMonths: breakdown.durationMonths,
            admissionFee: breakdown.admissionFee,
            bookFee: breakdown.bookFee,
            monthlyFee: breakdown.monthlyFee,
            description: course.description || ''
          });
        } catch (err) {
          if (err.code !== 11000) console.error('Course sync warning:', err.message);
        }
      } else if (matched && course.title) {
        const coursePrice = Number(String(course.price || '').replace(/[^0-9.]/g, '')) || 0;
        const planTotal =
          (Number(matched.admissionFee) || 0) +
          (Number(matched.bookFee) || 0) +
          (Number(matched.monthlyFee) || 0) * (Number(matched.durationMonths) || 0);
        if (coursePrice > 0 && planTotal !== coursePrice) {
          const breakdown = deriveBreakdownFromCourse(course);
          await CourseFeePlan.findByIdAndUpdate(matched._id, {
            $set: {
              courseId: course._id,
              durationMonths: breakdown.durationMonths,
              admissionFee: breakdown.admissionFee,
              bookFee: breakdown.bookFee,
              monthlyFee: breakdown.monthlyFee
            }
          }).catch(() => {});
        }
      }
    }

    const initFlag = await Counter.findById('fee_courses_initialized').lean();
    if (!initFlag) {
      for (const std of STANDARD_COMPUTER_COURSES) {
        const exists = await CourseFeePlan.findOne({
          $or: [
            { courseName: new RegExp(`^${std.courseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
            { shortCode: std.shortCode }
          ]
        }).lean();
        if (!exists) {
          try {
            await CourseFeePlan.create({ ...std, category: 'Computer Course' });
          } catch (_) {
            // ignore duplicate
          }
        }
      }
      try {
        await Counter.findOneAndUpdate(
          { _id: 'fee_courses_initialized' },
          { $set: { seq: 1 } },
          { upsert: true }
        );
      } catch (err) {
        if (err.code !== 11000) console.error('Course init flag warning:', err.message);
      }
    }
  })().finally(() => {
    syncCoursesPromise = null;
  });

  return syncCoursesPromise;
}

function buildMonthlyInstallments(admissionDateVal, durationMonths, monthlyFeeAmount, startIndex = 1, monthOffsetStart = 0) {
  const baseDate = admissionDateVal ? new Date(admissionDateVal) : new Date();
  const validBase = isNaN(baseDate.getTime()) ? new Date() : baseDate;
  const safeDay = Math.min(validBase.getDate(), 28);
  const baseYear = validBase.getFullYear();
  const baseMonth = validBase.getMonth();

  const installments = [];
  for (let i = 0; i < durationMonths; i++) {
    const d = new Date(baseYear, baseMonth + monthOffsetStart + i, safeDay, 12, 0, 0);
    const label = `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`;
    const amt = Math.max(0, Number(monthlyFeeAmount) || 0);
    installments.push({
      monthIndex: startIndex + i,
      monthLabel: label,
      dueDate: d,
      dueAmount: amt,
      paidAmount: 0,
      discount: 0,
      status: amt === 0 ? 'paid' : 'unpaid',
      paidDate: null
    });
  }
  return installments;
}

async function generateFeeRollNumber() {
  const counterId = 'fee_student_niict_roll';
  for (let i = 0; i < 50; i++) {
    const counter = await Counter.findOneAndUpdate(
      { _id: counterId },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    let num = counter.seq;
    if (num < 1301) {
      const updated = await Counter.findOneAndUpdate(
        { _id: counterId, seq: { $lt: 1301 } },
        { $set: { seq: 1301 } },
        { new: true }
      );
      num = updated ? updated.seq : 1301;
    }
    const candidate = `NIICT${num}`;
    const [existsFee, existsExam] = await Promise.all([
      StudentFee.findOne({ rollNumber: candidate }).lean(),
      ExamCandidate.findOne({ $or: [{ registrationNumber: candidate }, { loginId: candidate }] }).lean()
    ]);
    if (!existsFee && !existsExam) return candidate;
  }
  throw new Error('Could not generate unique NIICT roll number');
}

async function applyPaymentAndCreateReceipt(studentFee, payload) {
  const {
    items = [],
    paymentMode = 'Cash',
    transactionRef = '',
    paymentDate,
    collectedBy = 'Admin Office',
    remarks = ''
  } = payload || {};

  if (!Array.isArray(items) || items.length === 0) {
    throw { status: 400, message: 'Select at least one fee item to collect.' };
  }

  const payDateObj = paymentDate ? new Date(paymentDate) : new Date();
  const validPayDate = isNaN(payDateObj.getTime()) ? new Date() : payDateObj;

  const receiptItems = [];
  let totalDiscount = 0;
  let totalAmount = 0;

  for (const rawItem of items) {
    const category = rawItem.category;
    const amount = Math.max(0, Number(rawItem.amount) || 0);
    const discount = Math.max(0, Number(rawItem.discount) || 0);

    if (amount + discount <= 0) {
      throw { status: 400, message: `Amount or discount must be greater than 0 for ${rawItem.label || category}` };
    }

    if (category === 'admission') {
      studentFee.admissionFee.paid += amount;
      studentFee.admissionFee.discount += discount;
      const totalAdmSettled = studentFee.admissionFee.paid + studentFee.admissionFee.discount;
      if (totalAdmSettled > studentFee.admissionFee.total) {
        studentFee.admissionFee.total = totalAdmSettled;
      }
      studentFee.admissionFee.paidDate = validPayDate;
      receiptItems.push({
        category: 'admission',
        label: rawItem.label || 'Admission Fee (प्रवेश शुल्क)',
        amount,
        discount
      });
    } else if (category === 'book') {
      studentFee.bookFee.paid += amount;
      studentFee.bookFee.discount += discount;
      const totalBookSettled = studentFee.bookFee.paid + studentFee.bookFee.discount;
      if (totalBookSettled > studentFee.bookFee.total) {
        studentFee.bookFee.total = totalBookSettled;
      }
      studentFee.bookFee.paidDate = validPayDate;
      if (rawItem.markBooksIssued) {
        studentFee.bookFee.booksIssued = true;
        studentFee.bookFee.booksIssuedDate = validPayDate;
      }
      receiptItems.push({
        category: 'book',
        label: rawItem.label || 'Book & Study Material Fee (किताब शुल्क)',
        amount,
        discount
      });
    } else if (category === 'monthly') {
      const monthIndexNum = rawItem.monthIndex !== undefined && rawItem.monthIndex !== null ? Number(rawItem.monthIndex) : null;
      const rawMonthLabel = (rawItem.monthLabel || '').trim();
      let inst = null;
      if (monthIndexNum) {
        inst = (studentFee.monthlyInstallments || []).find((m) => m.monthIndex === monthIndexNum);
      }
      if (!inst && rawMonthLabel) {
        inst = (studentFee.monthlyInstallments || []).find(
          (m) => (m.monthLabel || '').toLowerCase() === rawMonthLabel.toLowerCase()
        );
      }

      if (!inst) {
        const nextIndex =
          (studentFee.monthlyInstallments || []).reduce((mx, m) => Math.max(mx, m.monthIndex || 0), 0) + 1;
        const labelToUse =
          rawMonthLabel || `${MONTH_NAMES[validPayDate.getMonth()]} ${validPayDate.getFullYear()}`;
        inst = {
          monthIndex: monthIndexNum || nextIndex,
          monthLabel: labelToUse,
          dueDate: validPayDate,
          dueAmount: amount + discount,
          paidAmount: 0,
          discount: 0,
          status: 'unpaid',
          paidDate: null
        };
        studentFee.monthlyInstallments.push(inst);
        inst = studentFee.monthlyInstallments[studentFee.monthlyInstallments.length - 1];
        studentFee.durationMonths = studentFee.monthlyInstallments.length;
      }

      inst.paidAmount += amount;
      inst.discount += discount;
      if (inst.paidAmount + inst.discount > inst.dueAmount) {
        inst.dueAmount = inst.paidAmount + inst.discount;
      }
      inst.paidDate = validPayDate;
      receiptItems.push({
        category: 'monthly',
        label: rawItem.label || `Monthly Tuition Fee - ${inst.monthLabel}`,
        monthIndex: inst.monthIndex,
        monthLabel: inst.monthLabel,
        amount,
        discount
      });
    } else if (['exam', 'lab', 'certificate', 'other'].includes(category)) {
      receiptItems.push({
        category,
        label: rawItem.label || 'Exam / Certificate / Other Fee',
        monthLabel: rawItem.monthLabel || '',
        amount,
        discount
      });
    } else {
      throw { status: 400, message: `Invalid fee category: ${category}` };
    }

    totalAmount += amount;
    totalDiscount += discount;
  }

  await studentFee.save();

  const receiptNumber = await generateReceiptNumber();
  const receipt = await FeeReceipt.create({
    receiptNumber,
    studentFeeId: studentFee._id,
    rollNumber: studentFee.rollNumber,
    studentName: studentFee.studentName,
    fatherName: studentFee.fatherName || '',
    phone: studentFee.phone || '',
    courseName: studentFee.courseName,
    session: studentFee.session || '2026-2027',
    items: receiptItems,
    subtotal: totalAmount + totalDiscount,
    discount: totalDiscount,
    totalAmount,
    paymentMode,
    transactionRef: transactionRef || '',
    paymentDate: validPayDate,
    collectedBy: collectedBy || 'Admin Office',
    remarks: remarks || '',
    totalPaidTillDate: studentFee.totalPaid,
    balanceAfterPayment: studentFee.balanceDue,
    totalCourseFeeSnapshot: studentFee.totalCourseFee,
    status: 'active'
  });

  return { studentFee, receipt };
}

// =========================================================
// 1. SUMMARY / DASHBOARD STATS
// =========================================================
router.get('/summary', async (req, res) => {
  try {
    try {
      await syncCoursesToFeePlans();
    } catch (syncErr) {
      console.warn('Summary course sync skipped:', syncErr.message);
    }
    const [students, receipts, coursePlans] = await Promise.all([
      StudentFee.find().lean(),
      FeeReceipt.find({ status: 'active' }).lean(),
      CourseFeePlan.find({ isActive: true }).lean()
    ]);

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    let totalExpected = 0;
    let totalCollected = 0;
    let totalBalance = 0;
    let totalDiscount = 0;
    let admissionCollected = 0;
    let bookCollected = 0;
    let monthlyCollected = 0;
    let paidStudents = 0;
    let pendingStudents = 0;

    const courseBreakdownMap = new Map();

    for (const s of students) {
      totalExpected += s.totalCourseFee || 0;
      totalCollected += s.totalPaid || 0;
      totalBalance += s.balanceDue || 0;
      totalDiscount += s.totalDiscount || 0;

      const admPaid = s.admissionFee?.paid || 0;
      const bkPaid = s.bookFee?.paid || 0;
      const monPaid = (s.monthlyInstallments || []).reduce((acc, m) => acc + (m.paidAmount || 0), 0);

      admissionCollected += admPaid;
      bookCollected += bkPaid;
      monthlyCollected += monPaid;

      if (s.feeStatus === 'paid') paidStudents++;
      else pendingStudents++;

      const key = s.courseName || 'Other';
      if (!courseBreakdownMap.has(key)) {
        courseBreakdownMap.set(key, {
          courseName: key,
          students: 0,
          expectedFee: 0,
          admissionCollected: 0,
          bookCollected: 0,
          monthlyCollected: 0,
          totalCollected: 0,
          balanceDue: 0
        });
      }
      const entry = courseBreakdownMap.get(key);
      entry.students += 1;
      entry.expectedFee += s.totalCourseFee || 0;
      entry.admissionCollected += admPaid;
      entry.bookCollected += bkPaid;
      entry.monthlyCollected += monPaid;
      entry.totalCollected += s.totalPaid || 0;
      entry.balanceDue += s.balanceDue || 0;
    }

    let todayCollection = 0;
    let todayCash = 0;
    let todayOnline = 0;
    let monthCollection = 0;
    const collectorMap = new Map();

    for (const r of receipts) {
      const dt = new Date(r.paymentDate || r.createdAt);
      const amt = r.totalAmount || 0;
      const isCash = (r.paymentMode || 'Cash') === 'Cash';

      if (dt >= startOfToday) {
        todayCollection += amt;
        if (isCash) todayCash += amt;
        else todayOnline += amt;
      }
      if (dt >= startOfMonth) monthCollection += amt;

      const cName = (r.collectedBy || 'Admin Office').trim();
      if (!collectorMap.has(cName)) {
        collectorMap.set(cName, {
          collectedBy: cName,
          receipts: 0,
          cashTotal: 0,
          onlineTotal: 0,
          totalCollected: 0
        });
      }
      const cEntry = collectorMap.get(cName);
      cEntry.receipts += 1;
      if (isCash) cEntry.cashTotal += amt;
      else cEntry.onlineTotal += amt;
      cEntry.totalCollected += amt;
    }

    res.json({
      totalStudents: students.length,
      paidStudents,
      pendingStudents,
      totalCoursePlans: coursePlans.length,
      totalReceipts: receipts.length,
      totalExpected,
      totalCollected,
      totalBalance,
      totalDiscount,
      admissionCollected,
      bookCollected,
      monthlyCollected,
      todayCollection,
      todayCash,
      todayOnline,
      monthCollection,
      courseBreakdown: Array.from(courseBreakdownMap.values()).sort((a, b) => b.totalCollected - a.totalCollected),
      collectorBreakdown: Array.from(collectorMap.values()).sort((a, b) => b.totalCollected - a.totalCollected)
    });
  } catch (err) {
    console.error('Fee summary error:', err);
    res.status(500).json({ message: 'Failed to load fee summary', error: err.message });
  }
});

// =========================================================
// 2. COURSE FEE PLANS CRUD
// =========================================================
router.get('/courses', async (req, res) => {
  try {
    try {
      await syncCoursesToFeePlans();
    } catch (syncErr) {
      console.warn('Course sync skipped:', syncErr.message);
    }
    const plans = await CourseFeePlan.find().sort({ courseName: 1 });
    res.json(plans);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch course fee plans', error: err.message });
  }
});

router.post('/courses', async (req, res) => {
  try {
    const {
      courseId = null,
      courseName,
      shortCode = '',
      category = 'Computer Course',
      durationMonths,
      admissionFee,
      bookFee,
      certificateFee = 0,
      monthlyFee,
      description = '',
      isActive = true
    } = req.body;

    if (!courseName || !courseName.trim()) {
      return res.status(400).json({ message: 'Course name is required' });
    }

    const plan = await CourseFeePlan.create({
      courseId: courseId || null,
      courseName: courseName.trim(),
      shortCode: shortCode.trim() || deriveShortCode(courseName),
      category,
      durationMonths: Math.max(1, Number(durationMonths) || 3),
      admissionFee: Math.max(0, Number(admissionFee) || 0),
      bookFee: Math.max(0, Number(bookFee) || 0),
      certificateFee: Math.max(0, Number(certificateFee) || 0),
      monthlyFee: Math.max(0, Number(monthlyFee) || 0),
      description,
      isActive
    });

    res.status(201).json(plan);
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ message: 'A fee plan for this course already exists' });
    }
    res.status(400).json({ message: err.message });
  }
});

router.put('/courses/:id', async (req, res) => {
  try {
    const plan = await CourseFeePlan.findById(req.params.id);
    if (!plan) return res.status(404).json({ message: 'Course fee plan not found' });

    const fields = ['courseName', 'shortCode', 'category', 'durationMonths', 'admissionFee', 'bookFee', 'certificateFee', 'monthlyFee', 'description', 'isActive'];
    fields.forEach((f) => {
      if (req.body[f] !== undefined) {
        if (['durationMonths', 'admissionFee', 'bookFee', 'certificateFee', 'monthlyFee'].includes(f)) {
          plan[f] = Math.max(f === 'durationMonths' ? 1 : 0, Number(req.body[f]) || 0);
        } else {
          plan[f] = req.body[f];
        }
      }
    });

    const updated = await plan.save();

    if (updated.courseId) {
      const total =
        (Number(updated.admissionFee) || 0) +
        (Number(updated.bookFee) || 0) +
        (Number(updated.certificateFee) || 0) +
        (Number(updated.monthlyFee) || 0) * (Number(updated.durationMonths) || 1);
      await Course.findByIdAndUpdate(updated.courseId, {
        price: String(total),
        admissionFee: updated.admissionFee,
        bookFee: updated.bookFee,
        monthlyFee: updated.monthlyFee,
        durationMonths: updated.durationMonths
      }).catch(() => {});
    }

    res.json(updated);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.delete('/courses/:id', async (req, res) => {
  try {
    const deleted = await CourseFeePlan.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Course fee plan not found' });
    res.json({ message: 'Course fee plan deleted' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// =========================================================
// 3. UNLINKED ADMISSIONS IMPORT
// =========================================================
router.get('/unlinked-admissions', async (req, res) => {
  try {
    const [admissions, existingFees] = await Promise.all([
      Admission.find().sort({ createdAt: -1 }),
      StudentFee.find({ admissionId: { $ne: null } }, 'admissionId')
    ]);
    const linkedIds = new Set(existingFees.map((f) => String(f.admissionId)));
    const unlinked = admissions.filter((a) => !linkedIds.has(String(a._id)));
    res.json(unlinked);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch unlinked admissions', error: err.message });
  }
});

// =========================================================
// 3.5 ROLL NUMBER / STUDENT AUTO-LOOKUP
// =========================================================
router.get('/lookup', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (!q) return res.json({ feeStudents: [], admissions: [] });

    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exactRx = new RegExp(`^${escaped}$`, 'i');
    const partialRx = new RegExp(escaped, 'i');

    const feeStudents = await StudentFee.find({
      $or: [
        { rollNumber: partialRx },
        { studentName: partialRx },
        { phone: partialRx },
        { fatherName: partialRx }
      ]
    })
      .sort({ updatedAt: -1 })
      .limit(12)
      .lean();

    // Prioritize exact rollNumber match first
    feeStudents.sort((a, b) => {
      const aExact = exactRx.test(a.rollNumber || '') ? 1 : 0;
      const bExact = exactRx.test(b.rollNumber || '') ? 1 : 0;
      return bExact - aExact;
    });

    const linkedAdmIds = new Set(feeStudents.map((s) => s.admissionId).filter(Boolean).map(String));
    const admissionsRaw = await Admission.find({
      $or: [
        { rollNumber: partialRx },
        { name: partialRx },
        { phone: partialRx }
      ]
    })
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    const admissions = admissionsRaw.filter((a) => !linkedAdmIds.has(String(a._id)));
    res.json({ feeStudents, admissions });
  } catch (err) {
    res.status(500).json({ message: 'Lookup failed', error: err.message });
  }
});

// =========================================================
// 4. STUDENT FEE ACCOUNTS CRUD
// =========================================================
router.get('/students', async (req, res) => {
  try {
    const { search = '', course = '', status = '', session = '' } = req.query;
    const query = {};
    if (course && course !== 'All') query.courseName = course;
    if (status && status !== 'All' && status !== 'book_due') query.feeStatus = status;
    if (status === 'book_due') query['bookFee.status'] = { $ne: 'paid' };
    if (session && session !== 'All') query.session = session;

    if (search && search.trim()) {
      const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { studentName: rx },
        { rollNumber: rx },
        { phone: rx },
        { fatherName: rx },
        { courseName: rx }
      ];
    }

    const students = await StudentFee.find(query).sort({ createdAt: -1 }).lean();
    const studentIds = students.map((s) => s._id);

    const [activeReceipts, openInvoices] = studentIds.length
      ? await Promise.all([
          FeeReceipt.find({ studentFeeId: { $in: studentIds }, status: 'active' })
            .sort({ paymentDate: -1, createdAt: -1 })
            .lean(),
          FeeInvoice.find({
            studentFeeId: { $in: studentIds },
            status: { $ne: 'cancelled' },
            balanceAmount: { $gt: 0 }
          })
            .sort({ dueDate: 1, createdAt: 1 })
            .lean()
        ])
      : [[], []];

    const latestByStudent = new Map();
    const countByStudent = new Map();
    for (const r of activeReceipts) {
      const key = String(r.studentFeeId);
      countByStudent.set(key, (countByStudent.get(key) || 0) + 1);
      if (!latestByStudent.has(key)) {
        latestByStudent.set(key, {
          _id: r._id,
          receiptNumber: r.receiptNumber,
          totalAmount: r.totalAmount,
          paymentDate: r.paymentDate || r.createdAt,
          paymentMode: r.paymentMode,
          collectedBy: r.collectedBy || 'Admin Office',
          items: r.items
        });
      }
    }

    const dueSumByStudent = new Map();
    const openInvCountByStudent = new Map();
    for (const inv of openInvoices) {
      const key = String(inv.studentFeeId);
      dueSumByStudent.set(key, (dueSumByStudent.get(key) || 0) + (Number(inv.balanceAmount) || 0));
      openInvCountByStudent.set(key, (openInvCountByStudent.get(key) || 0) + 1);
    }

    const enriched = students.map((s) => {
      const key = String(s._id);
      return {
        ...s,
        receiptCount: countByStudent.get(key) || 0,
        lastReceipt: latestByStudent.get(key) || null,
        liveInvoiceDue: dueSumByStudent.get(key) || 0,
        openInvoiceCount: openInvCountByStudent.get(key) || 0
      };
    });

    res.json(enriched);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch student fee accounts', error: err.message });
  }
});

router.get('/students/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid student fee ID' });
    }
    const [studentFee, receipts, invoices] = await Promise.all([
      StudentFee.findById(req.params.id),
      FeeReceipt.find({ studentFeeId: req.params.id }).sort({ paymentDate: -1, createdAt: -1 }),
      FeeInvoice.find({ studentFeeId: req.params.id, status: { $ne: 'cancelled' } }).sort({ dueDate: 1, createdAt: 1 }).lean()
    ]);
    if (!studentFee) return res.status(404).json({ message: 'Student fee record not found' });
    res.json({ studentFee, receipts, invoices });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post('/students', async (req, res) => {
  try {
    const {
      rollNumber,
      admissionId = null,
      coursePlanId = null,
      studentName,
      fatherName = '',
      motherName = '',
      phone,
      parentPhone = '',
      email = '',
      address = '',
      courseName,
      shortCode = '',
      session = '2026-2027',
      batchTiming = '',
      admissionDate,
      durationMonths,
      dateOfBirth = null,
      religion = '',
      sex = '',
      aadhaarNumber = '',
      education = '',
      centerName = 'NIICT Janghai',
      photo = '',
      admissionFeeTotal,
      admissionFeeDiscount = 0,
      bookFeeTotal,
      bookFeeDiscount = 0,
      totalDiscountAmount,
      monthlyFeeAmount,
      remarks = '',
      initialPayment = null,
      enquiryId = null
    } = req.body;

    if (!studentName || !phone || !courseName) {
      return res.status(400).json({ message: 'Student name, phone, and course are required' });
    }

    const cleanedRoll = (rollNumber || '').trim().toUpperCase();
    const finalRoll = cleanedRoll && cleanedRoll !== 'NIICT'
      ? (/^\d+$/.test(cleanedRoll) ? `NIICT${cleanedRoll}` : cleanedRoll)
      : await generateFeeRollNumber();

    const months = Math.max(1, Number(durationMonths) || 3);
    const admFeeAmt = Math.max(0, Number(admissionFeeTotal) || 0);
    const admDisc = Math.min(admFeeAmt, Math.max(0, Number(admissionFeeDiscount) || 0));
    const bkFeeAmt = Math.max(0, Number(bookFeeTotal) || 0);
    const bkDisc = Math.min(bkFeeAmt, Math.max(0, Number(bookFeeDiscount) || 0));
    const monFeeAmt = Math.max(0, Number(monthlyFeeAmount) || 0);
    const admDateObj = admissionDate ? new Date(admissionDate) : new Date();

    const monthlyInstallments = buildMonthlyInstallments(admDateObj, months, monFeeAmt, 1, 0);

    const studentFee = new StudentFee({
      rollNumber: finalRoll,
      admissionId: admissionId || null,
      coursePlanId: coursePlanId || null,
      studentName: studentName.trim(),
      fatherName: fatherName.trim(),
      motherName: motherName.trim(),
      phone: phone.trim(),
      parentPhone: (parentPhone || '').trim(),
      email: email.trim(),
      address: address.trim(),
      courseName: courseName.trim(),
      shortCode: shortCode.trim() || deriveShortCode(courseName),
      session: session.trim() || '2026-2027',
      batchTiming: batchTiming.trim(),
      admissionDate: admDateObj,
      dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null,
      religion: (religion || '').trim(),
      sex: (sex || '').trim(),
      aadhaarNumber: (aadhaarNumber || '').trim(),
      education: (education || '').trim(),
      centerName: (centerName || 'NIICT Janghai').trim(),
      photo: photo || '',
      durationMonths: months,
      admissionFee: {
        total: admFeeAmt,
        paid: 0,
        discount: admDisc
      },
      bookFee: {
        total: bkFeeAmt,
        paid: 0,
        discount: bkDisc,
        booksIssued: false
      },
      monthlyFeeAmount: monFeeAmt,
      monthlyInstallments,
      remarks
    });

    if (totalDiscountAmount !== undefined) {
      let remDisc = Math.max(0, Number(totalDiscountAmount) || 0);
      const admAvail = Math.max(0, studentFee.admissionFee.total - studentFee.admissionFee.paid);
      const admGive = Math.min(remDisc, admAvail);
      studentFee.admissionFee.discount = admGive;
      remDisc -= admGive;

      const bkAvail = Math.max(0, studentFee.bookFee.total - studentFee.bookFee.paid);
      const bkGive = Math.min(remDisc, bkAvail);
      studentFee.bookFee.discount = bkGive;
      remDisc -= bkGive;

      for (const inst of studentFee.monthlyInstallments) {
        if (remDisc <= 0) break;
        const mAvail = Math.max(0, inst.dueAmount - inst.paidAmount);
        const mGive = Math.min(remDisc, mAvail);
        inst.discount = mGive;
        remDisc -= mGive;
      }
    }

    await studentFee.save();

    if (enquiryId && mongoose.Types.ObjectId.isValid(enquiryId)) {
      await Enquiry.findByIdAndUpdate(enquiryId, {
        $set: {
          status: 'admitted',
          admittedStudentFeeId: studentFee._id,
          admittedRollNumber: studentFee.rollNumber,
          admittedAt: new Date()
        }
      }).catch(() => {});
    }

    let createdReceipt = null;
    if (initialPayment && Array.isArray(initialPayment.items) && initialPayment.items.length > 0) {
      const result = await applyPaymentAndCreateReceipt(studentFee, initialPayment);
      createdReceipt = result.receipt;
    }

    const examCandidate = await syncFeeStudentToExamCandidate(studentFee).catch((e) => {
      console.error('Exam candidate sync warning:', e.message);
      return null;
    });

    res.status(201).json({ studentFee, receipt: createdReceipt, examCandidate });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ message: 'Roll number already exists in Fee Management' });
    }
    res.status(err.status || 400).json({ message: err.message });
  }
});

router.put('/students/:id', async (req, res) => {
  try {
    const studentFee = await StudentFee.findById(req.params.id);
    if (!studentFee) return res.status(404).json({ message: 'Student fee record not found' });

    const {
      studentName,
      fatherName,
      motherName,
      phone,
      parentPhone,
      email,
      address,
      batchTiming,
      session,
      dateOfBirth,
      religion,
      sex,
      aadhaarNumber,
      education,
      centerName,
      photo,
      remarks,
      admissionFeeTotal,
      admissionFeeDiscount,
      bookFeeTotal,
      bookFeeDiscount,
      totalDiscountAmount,
      monthlyFeeAmount,
      durationMonths,
      billingStatus
    } = req.body;

    const previousDob = studentFee.dateOfBirth;
    if (studentName !== undefined) studentFee.studentName = studentName.trim();
    if (fatherName !== undefined) studentFee.fatherName = fatherName.trim();
    if (motherName !== undefined) studentFee.motherName = motherName.trim();
    if (phone !== undefined) studentFee.phone = phone.trim();
    if (parentPhone !== undefined) studentFee.parentPhone = (parentPhone || '').trim();
    if (email !== undefined) studentFee.email = email.trim();
    if (address !== undefined) studentFee.address = address.trim();
    if (batchTiming !== undefined) studentFee.batchTiming = batchTiming.trim();
    if (session !== undefined) studentFee.session = session.trim();
    if (dateOfBirth !== undefined) studentFee.dateOfBirth = dateOfBirth ? new Date(dateOfBirth) : null;
    if (religion !== undefined) studentFee.religion = (religion || '').trim();
    if (sex !== undefined) studentFee.sex = (sex || '').trim();
    if (aadhaarNumber !== undefined) studentFee.aadhaarNumber = (aadhaarNumber || '').trim();
    if (education !== undefined) studentFee.education = (education || '').trim();
    if (centerName !== undefined) studentFee.centerName = (centerName || '').trim();
    if (photo !== undefined) studentFee.photo = photo || '';
    if (remarks !== undefined) studentFee.remarks = remarks;
    if (billingStatus !== undefined && ['active', 'completed', 'dropped', 'paused'].includes(billingStatus)) {
      studentFee.billingStatus = billingStatus;
    }

    if (admissionFeeTotal !== undefined) {
      const val = Math.max(0, Number(admissionFeeTotal) || 0);
      if (val < studentFee.admissionFee.paid) {
        return res.status(400).json({ message: 'Admission fee total cannot be less than already paid amount' });
      }
      studentFee.admissionFee.total = val;
    }
    if (admissionFeeDiscount !== undefined) {
      const d = Math.max(0, Number(admissionFeeDiscount) || 0);
      if (d + studentFee.admissionFee.paid > studentFee.admissionFee.total) {
        return res.status(400).json({ message: 'Admission fee discount + paid cannot exceed total admission fee' });
      }
      studentFee.admissionFee.discount = d;
    }

    if (bookFeeTotal !== undefined) {
      const val = Math.max(0, Number(bookFeeTotal) || 0);
      if (val < studentFee.bookFee.paid) {
        return res.status(400).json({ message: 'Book fee total cannot be less than already paid amount' });
      }
      studentFee.bookFee.total = val;
    }
    if (bookFeeDiscount !== undefined) {
      const d = Math.max(0, Number(bookFeeDiscount) || 0);
      if (d + studentFee.bookFee.paid > studentFee.bookFee.total) {
        return res.status(400).json({ message: 'Book fee discount + paid cannot exceed total book fee' });
      }
      studentFee.bookFee.discount = d;
    }

    if (monthlyFeeAmount !== undefined) {
      const newMonAmt = Math.max(0, Number(monthlyFeeAmount) || 0);
      studentFee.monthlyFeeAmount = newMonAmt;
      studentFee.monthlyInstallments.forEach((inst) => {
        if (inst.paidAmount === 0 && inst.discount === 0) {
          inst.dueAmount = newMonAmt;
        }
      });
    }

    if (durationMonths !== undefined) {
      const targetMonths = Math.max(1, Number(durationMonths) || 1);
      const currentMonths = studentFee.monthlyInstallments.length;
      if (targetMonths > currentMonths) {
        const extra = buildMonthlyInstallments(
          studentFee.admissionDate,
          targetMonths - currentMonths,
          studentFee.monthlyFeeAmount,
          currentMonths + 1,
          currentMonths
        );
        studentFee.monthlyInstallments.push(...extra);
      } else if (targetMonths < currentMonths) {
        const toRemove = studentFee.monthlyInstallments.slice(targetMonths);
        const hasPaid = toRemove.some((m) => (m.paidAmount || 0) > 0);
        if (hasPaid) {
          return res.status(400).json({
            message: 'Cannot reduce duration: trailing months already have recorded payments. Cancel those receipts first.'
          });
        }
        studentFee.monthlyInstallments = studentFee.monthlyInstallments.slice(0, targetMonths);
      }
      studentFee.durationMonths = studentFee.monthlyInstallments.length;
    }

    if (totalDiscountAmount !== undefined) {
      let remDisc = Math.max(0, Number(totalDiscountAmount) || 0);
      const admAvail = Math.max(0, studentFee.admissionFee.total - studentFee.admissionFee.paid);
      const admGive = Math.min(remDisc, admAvail);
      studentFee.admissionFee.discount = admGive;
      remDisc -= admGive;

      const bkAvail = Math.max(0, studentFee.bookFee.total - studentFee.bookFee.paid);
      const bkGive = Math.min(remDisc, bkAvail);
      studentFee.bookFee.discount = bkGive;
      remDisc -= bkGive;

      for (const inst of studentFee.monthlyInstallments) {
        const mAvail = Math.max(0, inst.dueAmount - inst.paidAmount);
        const mGive = Math.min(remDisc, mAvail);
        inst.discount = mGive;
        remDisc -= mGive;
      }
    }

    await studentFee.save();
    await syncFeeStudentToExamCandidate(studentFee, previousDob).catch((e) => {
      console.error('Exam candidate update sync warning:', e.message);
    });
    res.json(studentFee);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.patch('/students/:id/billing-status', async (req, res) => {
  try {
    const { billingStatus } = req.body || {};
    if (!['active', 'completed', 'dropped', 'paused'].includes(billingStatus)) {
      return res.status(400).json({ message: 'Invalid billingStatus value' });
    }
    const studentFee = await StudentFee.findByIdAndUpdate(
      req.params.id,
      { $set: { billingStatus } },
      { new: true }
    );
    if (!studentFee) return res.status(404).json({ message: 'Student fee record not found' });
    res.json(studentFee);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.delete('/students/:id', async (req, res) => {
  try {
    const studentFee = await StudentFee.findById(req.params.id);
    if (!studentFee) return res.status(404).json({ message: 'Student fee account not found' });
    await Promise.all([
      FeeReceipt.deleteMany({ studentFeeId: studentFee._id }),
      FeeInvoice.deleteMany({ studentFeeId: studentFee._id }),
      ExamCandidate.deleteMany({
        $or: [
          { sourceType: 'fee', sourceId: String(studentFee._id) },
          { registrationNumber: studentFee.rollNumber }
        ]
      })
    ]);
    await studentFee.deleteOne();
    res.json({ message: 'Student fee account, invoices, receipts and exam credentials deleted' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Toggle book issue status
router.patch('/students/:id/books', async (req, res) => {
  try {
    const studentFee = await StudentFee.findById(req.params.id);
    if (!studentFee) return res.status(404).json({ message: 'Student fee record not found' });

    const { booksIssued, booksNote } = req.body;
    if (booksIssued !== undefined) {
      studentFee.bookFee.booksIssued = Boolean(booksIssued);
      studentFee.bookFee.booksIssuedDate = booksIssued ? new Date() : null;
    }
    if (booksNote !== undefined) {
      studentFee.bookFee.booksNote = String(booksNote);
    }

    await studentFee.save();
    await syncFeeStudentToExamCandidate(studentFee, previousDob).catch((e) => {
      console.error('Exam candidate update sync warning:', e.message);
    });
    res.json(studentFee);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Add an extra month installment
router.post('/students/:id/add-month', async (req, res) => {
  try {
    const studentFee = await StudentFee.findById(req.params.id);
    if (!studentFee) return res.status(404).json({ message: 'Student fee record not found' });

    const currentLen = studentFee.monthlyInstallments.length;
    const dueAmt = req.body.dueAmount !== undefined ? Math.max(0, Number(req.body.dueAmount) || 0) : studentFee.monthlyFeeAmount;
    const [newMonth] = buildMonthlyInstallments(
      studentFee.admissionDate,
      1,
      dueAmt,
      currentLen + 1,
      currentLen
    );
    if (req.body.monthLabel) newMonth.monthLabel = req.body.monthLabel;

    studentFee.monthlyInstallments.push(newMonth);
    studentFee.durationMonths = studentFee.monthlyInstallments.length;
    await studentFee.save();
    await syncFeeStudentToExamCandidate(studentFee, previousDob).catch((e) => {
      console.error('Exam candidate update sync warning:', e.message);
    });
    res.json(studentFee);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// =========================================================
// 5. COLLECT FEE & GENERATE RECEIPT
// =========================================================
router.post('/students/:id/collect', async (req, res) => {
  try {
    const studentFee = await StudentFee.findById(req.params.id);
    if (!studentFee) return res.status(404).json({ message: 'Student fee account not found' });

    const result = await applyPaymentAndCreateReceipt(studentFee, req.body);
    res.status(201).json(result);
  } catch (err) {
    console.error('Collect fee error:', err);
    res.status(err.status || 400).json({ message: err.message || 'Failed to collect fee' });
  }
});

// =========================================================
// 6. RECEIPTS LIST, DETAIL & CANCEL
// =========================================================
router.get('/receipts', async (req, res) => {
  try {
    const { search = '', paymentMode = '', status = '', studentFeeId = '', from = '', to = '' } = req.query;
    const query = {};
    if (paymentMode && paymentMode !== 'All') query.paymentMode = paymentMode;
    if (status && status !== 'All') query.status = status;
    if (studentFeeId) query.studentFeeId = studentFeeId;

    if (from || to) {
      query.paymentDate = {};
      if (from) query.paymentDate.$gte = new Date(from);
      if (to) {
        const end = new Date(to);
        end.setHours(23, 59, 59, 999);
        query.paymentDate.$lte = end;
      }
    }

    if (search && search.trim()) {
      const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { receiptNumber: rx },
        { studentName: rx },
        { rollNumber: rx },
        { phone: rx },
        { courseName: rx },
        { transactionRef: rx },
        { collectedBy: rx }
      ];
    }

    const receipts = await FeeReceipt.find(query).sort({ paymentDate: -1, createdAt: -1 });
    res.json(receipts);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch receipts', error: err.message });
  }
});

router.get('/receipts/:id', async (req, res) => {
  try {
    const receipt = await FeeReceipt.findById(req.params.id);
    if (!receipt) return res.status(404).json({ message: 'Receipt not found' });
    const studentFee = await StudentFee.findById(receipt.studentFeeId);
    res.json({ receipt, studentFee });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

async function rollbackReceiptEffects(receipt) {
  const studentFee = await StudentFee.findById(receipt.studentFeeId);
  if (studentFee) {
    for (const item of receipt.items || []) {
      const amt = Math.max(0, Number(item.amount) || 0);
      const disc = Math.max(0, Number(item.discount) || 0);

      if (item.category === 'admission') {
        studentFee.admissionFee.paid = Math.max(0, studentFee.admissionFee.paid - amt);
        studentFee.admissionFee.discount = Math.max(0, studentFee.admissionFee.discount - disc);
        if (studentFee.admissionFee.paid === 0) studentFee.admissionFee.paidDate = null;
      } else if (item.category === 'book') {
        studentFee.bookFee.paid = Math.max(0, studentFee.bookFee.paid - amt);
        studentFee.bookFee.discount = Math.max(0, studentFee.bookFee.discount - disc);
        if (studentFee.bookFee.paid === 0) studentFee.bookFee.paidDate = null;
      } else if (item.category === 'monthly') {
        const inst = (studentFee.monthlyInstallments || []).find(
          (m) =>
            (item.monthIndex && m.monthIndex === item.monthIndex) ||
            (item.monthLabel && (m.monthLabel || '').toLowerCase() === item.monthLabel.toLowerCase())
        );
        if (inst) {
          inst.paidAmount = Math.max(0, inst.paidAmount - amt);
          inst.discount = Math.max(0, inst.discount - disc);
          if (inst.paidAmount === 0) inst.paidDate = null;
        }
      }
    }
    await studentFee.save();
  }

  const allocList = Array.isArray(receipt.invoiceAllocations) ? receipt.invoiceAllocations : [];
  const linkedIdSet = new Set(allocList.map((a) => String(a.invoiceId)).filter(Boolean));
  if (receipt.invoiceId) linkedIdSet.add(String(receipt.invoiceId));
  const orQuery = [{ 'payments.receiptId': receipt._id }];
  if (linkedIdSet.size > 0) {
    orQuery.push({ _id: { $in: Array.from(linkedIdSet) } });
  }
  const linkedInvoices = await FeeInvoice.find({ $or: orQuery, status: { $ne: 'cancelled' } });
  for (const inv of linkedInvoices) {
    inv.payments = (inv.payments || []).filter((p) => String(p.receiptId) !== String(receipt._id));
    const alloc = allocList.find((a) => String(a.invoiceId) === String(inv._id));
    if (alloc && Array.isArray(alloc.itemDiscounts)) {
      for (const d of alloc.itemDiscounts) {
        const it = inv.items[d.itemIndex];
        if (it) it.discount = Math.max(0, (Number(it.discount) || 0) - (Number(d.discount) || 0));
      }
    }
    await inv.save();
  }

  return { studentFee, linkedInvoices };
}

async function applyReceiptItemsToStudentFee(studentFee, items = [], validPayDate = new Date()) {
  if (!studentFee) return;
  for (const item of items) {
    const amt = Math.max(0, Number(item.amount) || 0);
    const disc = Math.max(0, Number(item.discount) || 0);
    if (item.category === 'admission') {
      studentFee.admissionFee.paid += amt;
      studentFee.admissionFee.discount += disc;
      const settled = studentFee.admissionFee.paid + studentFee.admissionFee.discount;
      if (settled > studentFee.admissionFee.total) studentFee.admissionFee.total = settled;
      studentFee.admissionFee.paidDate = validPayDate;
    } else if (item.category === 'book') {
      studentFee.bookFee.paid += amt;
      studentFee.bookFee.discount += disc;
      const settled = studentFee.bookFee.paid + studentFee.bookFee.discount;
      if (settled > studentFee.bookFee.total) studentFee.bookFee.total = settled;
      studentFee.bookFee.paidDate = validPayDate;
    } else if (item.category === 'monthly') {
      let inst = (studentFee.monthlyInstallments || []).find(
        (m) =>
          (item.monthIndex && m.monthIndex === item.monthIndex) ||
          (item.monthLabel && (m.monthLabel || '').toLowerCase() === item.monthLabel.toLowerCase())
      );
      if (!inst && item.monthLabel) {
        const nextIdx = (studentFee.monthlyInstallments || []).reduce((mx, m) => Math.max(mx, m.monthIndex || 0), 0) + 1;
        studentFee.monthlyInstallments.push({
          monthIndex: item.monthIndex || nextIdx,
          monthLabel: item.monthLabel,
          dueDate: validPayDate,
          dueAmount: amt + disc,
          paidAmount: 0,
          discount: 0,
          status: 'unpaid',
          paidDate: null
        });
        inst = studentFee.monthlyInstallments[studentFee.monthlyInstallments.length - 1];
        studentFee.durationMonths = studentFee.monthlyInstallments.length;
      }
      if (inst) {
        inst.paidAmount += amt;
        inst.discount += disc;
        if (inst.paidAmount + inst.discount > inst.dueAmount) {
          inst.dueAmount = inst.paidAmount + inst.discount;
        }
        inst.paidDate = validPayDate;
      }
    }
  }
  await studentFee.save();
}

router.post('/receipts', async (req, res) => {
  try {
    const result = await quickCollectFeeReceipt(req.body);
    res.status(201).json(result);
  } catch (err) {
    console.error('Create receipt error:', err);
    res.status(err.status || 400).json({ message: err.message || 'Failed to create receipt' });
  }
});

router.put('/receipts/:id', async (req, res) => {
  try {
    const receipt = await FeeReceipt.findById(req.params.id);
    if (!receipt) return res.status(404).json({ message: 'Receipt not found' });

    const {
      paymentMode,
      transactionRef,
      paymentDate,
      collectedBy,
      remarks,
      items,
      amount,
      discount,
      label,
      category,
      monthLabel
    } = req.body || {};

    const validPayDate = paymentDate && !isNaN(new Date(paymentDate).getTime())
      ? new Date(paymentDate)
      : (receipt.paymentDate || new Date());

    const wantsFinancialEdit =
      amount !== undefined ||
      discount !== undefined ||
      Array.isArray(items) ||
      label !== undefined ||
      category !== undefined ||
      monthLabel !== undefined;

    let studentFee = await StudentFee.findById(receipt.studentFeeId);

    if (wantsFinancialEdit) {
      if (receipt.status === 'cancelled') {
        return res.status(400).json({ message: 'Cancelled receipt amount/items cannot be edited' });
      }
      if (Array.isArray(receipt.invoiceAllocations) && receipt.invoiceAllocations.length > 1) {
        return res.status(400).json({
          message: 'Multi-invoice consolidated receipt amount cannot be edited directly. Delete/cancel and re-collect.'
        });
      }

      let nextItems = [];
      if (Array.isArray(items) && items.length > 0) {
        nextItems = items.map((it) => ({
          category: ['admission', 'book', 'monthly', 'exam', 'lab', 'certificate', 'other'].includes(it.category)
            ? it.category
            : 'other',
          label: String(it.label || 'Fee Payment').trim(),
          monthIndex: it.monthIndex ?? null,
          monthLabel: String(it.monthLabel || '').trim(),
          amount: Math.max(0, Number(it.amount) || 0),
          discount: Math.max(0, Number(it.discount) || 0)
        }));
      } else {
        const first = (receipt.items && receipt.items[0]) || { category: 'other', label: 'Fee Payment', monthLabel: '' };
        const nextCat = ['admission', 'book', 'monthly', 'exam', 'lab', 'certificate', 'other'].includes(category)
          ? category
          : first.category;
        const nextAmt = amount !== undefined ? Math.max(0, Number(amount) || 0) : Number(receipt.totalAmount) || 0;
        const nextDisc = discount !== undefined ? Math.max(0, Number(discount) || 0) : Number(receipt.discount) || 0;
        const nextMonth = monthLabel !== undefined ? String(monthLabel).trim() : (first.monthLabel || '');
        const nextLabel = label !== undefined ? String(label).trim() : first.label;
        nextItems = [
          {
            category: nextCat,
            label: nextLabel || 'Fee Payment',
            monthIndex: nextCat === first.category && nextMonth === (first.monthLabel || '') ? (first.monthIndex ?? null) : null,
            monthLabel: nextMonth,
            amount: nextAmt,
            discount: nextDisc
          }
        ];
      }

      const nextTotal = nextItems.reduce((s, it) => s + Math.max(0, Number(it.amount) || 0), 0);
      const nextDiscTotal = nextItems.reduce((s, it) => s + Math.max(0, Number(it.discount) || 0), 0);
      if (nextTotal <= 0) {
        return res.status(400).json({ message: 'Receipt total amount must be greater than ₹0' });
      }

      const { linkedInvoices } = await rollbackReceiptEffects(receipt);
      studentFee = await StudentFee.findById(receipt.studentFeeId);
      await applyReceiptItemsToStudentFee(studentFee, nextItems, validPayDate);

      receipt.items = nextItems;
      receipt.discount = nextDiscTotal;
      receipt.totalAmount = nextTotal;
      receipt.subtotal = nextTotal + nextDiscTotal;
      if (studentFee) {
        receipt.totalPaidTillDate = studentFee.totalPaid || nextTotal;
      }

      const targetInv = linkedInvoices[0] || (receipt.invoiceId ? await FeeInvoice.findById(receipt.invoiceId) : null);
      if (targetInv && targetInv.status !== 'cancelled') {
        const currentPaid = targetInv.paidAmount || 0;
        const neededTotal = currentPaid + nextTotal + nextDiscTotal;
        if (neededTotal > targetInv.totalAmount && targetInv.items && targetInv.items.length > 0) {
          targetInv.items[0].amount += neededTotal - targetInv.totalAmount;
        }
        targetInv.payments.push({
          receiptId: receipt._id,
          receiptNumber: receipt.receiptNumber,
          amount: nextTotal,
          paymentMode: paymentMode || receipt.paymentMode || 'Cash',
          transactionRef: transactionRef !== undefined ? String(transactionRef).trim() : receipt.transactionRef,
          paymentDate: validPayDate,
          collectedBy: collectedBy !== undefined ? (String(collectedBy).trim() || 'Admin Office') : receipt.collectedBy,
          remarks: remarks !== undefined ? String(remarks).trim() : receipt.remarks
        });
        await targetInv.save();
        receipt.balanceAfterPayment = Math.max(0, targetInv.balanceAmount || 0);
      } else if (studentFee) {
        receipt.balanceAfterPayment = Math.max(0, studentFee.pendingAmount || 0);
      }
    }

    if (paymentMode !== undefined) receipt.paymentMode = paymentMode;
    if (transactionRef !== undefined) receipt.transactionRef = String(transactionRef).trim();
    if (paymentDate !== undefined) receipt.paymentDate = validPayDate;
    if (collectedBy !== undefined) receipt.collectedBy = String(collectedBy).trim() || 'Admin Office';
    if (remarks !== undefined) receipt.remarks = String(remarks).trim();
    await receipt.save();

    if (!wantsFinancialEdit) {
      const linkedInvs = await FeeInvoice.find({ 'payments.receiptId': receipt._id });
      for (const inv of linkedInvs) {
        let touched = false;
        for (const p of inv.payments || []) {
          if (String(p.receiptId) === String(receipt._id)) {
            p.paymentMode = receipt.paymentMode;
            p.transactionRef = receipt.transactionRef;
            p.paymentDate = receipt.paymentDate;
            p.collectedBy = receipt.collectedBy;
            p.remarks = receipt.remarks;
            touched = true;
          }
        }
        if (touched) await inv.save();
      }
    }

    res.json({ receipt, studentFee });
  } catch (err) {
    console.error('Update receipt error:', err);
    res.status(err.status || 400).json({ message: err.message || 'Failed to update receipt' });
  }
});

router.post('/receipts/:id/cancel', async (req, res) => {
  try {
    const receipt = await FeeReceipt.findById(req.params.id);
    if (!receipt) return res.status(404).json({ message: 'Receipt not found' });
    if (receipt.status === 'cancelled') {
      return res.status(400).json({ message: 'Receipt is already cancelled' });
    }

    receipt.status = 'cancelled';
    receipt.cancelledAt = new Date();
    receipt.cancelReason = (req.body && req.body.reason) ? String(req.body.reason).trim() : 'Cancelled by Admin';
    await receipt.save();

    const { studentFee } = await rollbackReceiptEffects(receipt);
    res.json({ receipt, studentFee });
  } catch (err) {
    console.error('Cancel receipt error:', err);
    res.status(500).json({ message: 'Failed to cancel receipt', error: err.message });
  }
});

router.post('/receipts/bulk-delete', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((id) => mongoose.Types.ObjectId.isValid(id)) : [];
    if (ids.length === 0) return res.status(400).json({ message: 'Select at least one receipt to delete' });

    const receipts = await FeeReceipt.find({ _id: { $in: ids } });
    for (const receipt of receipts) {
      if (receipt.status === 'active') {
        await rollbackReceiptEffects(receipt);
      }
      await receipt.deleteOne();
    }
    res.json({ message: `${receipts.length} receipt(s) deleted permanently`, deletedCount: receipts.length });
  } catch (err) {
    console.error('Bulk delete receipts error:', err);
    res.status(500).json({ message: 'Failed to delete receipts', error: err.message });
  }
});

router.delete('/receipts/:id', async (req, res) => {
  try {
    const receipt = await FeeReceipt.findById(req.params.id);
    if (!receipt) return res.status(404).json({ message: 'Receipt not found' });

    let studentFee = null;
    if (receipt.status === 'active') {
      const rolled = await rollbackReceiptEffects(receipt);
      studentFee = rolled.studentFee;
    } else {
      studentFee = await StudentFee.findById(receipt.studentFeeId);
    }

    await receipt.deleteOne();
    res.json({ message: 'Receipt deleted permanently', deletedId: req.params.id, studentFee });
  } catch (err) {
    console.error('Delete receipt error:', err);
    res.status(500).json({ message: 'Failed to delete receipt', error: err.message });
  }
});

// =========================================================
// 7. STRUCTURED INVOICES (BILLING, COLLECT, BATCH GENERATE)
// =========================================================
function normalizeInvoiceItems(rawItems = [], fallbackMonth = '') {
  const clean = [];
  for (const raw of rawItems) {
    if (!raw) continue;
    const category = ['admission', 'book', 'monthly', 'exam', 'lab', 'certificate', 'other'].includes(raw.category)
      ? raw.category
      : 'other';
    const label = (raw.label || '').trim();
    const amount = Math.max(0, Number(raw.amount) || 0);
    const discount = Math.min(amount, Math.max(0, Number(raw.discount) || 0));
    const monthLabel = (raw.monthLabel !== undefined ? String(raw.monthLabel) : fallbackMonth).trim();
    if (!label || amount <= 0) continue;
    clean.push({ category, label, monthLabel, amount, discount });
  }
  return clean;
}

async function applyInvoicePayment({
  invoice,
  amount,
  paymentMode = 'Cash',
  transactionRef = '',
  paymentDate,
  collectedBy = 'Admin Office',
  remarks = '',
  markBooksIssued = false
}) {
  const payAmt = Math.max(0, Number(amount) || 0);
  if (payAmt <= 0) {
    throw { status: 400, message: 'Payment amount must be greater than 0' };
  }
  if (payAmt > invoice.balanceAmount) {
    throw { status: 400, message: `Payment ₹${payAmt} exceeds pending balance ₹${invoice.balanceAmount}` };
  }

  const payDateObj = paymentDate ? new Date(paymentDate) : new Date();
  const validPayDate = isNaN(payDateObj.getTime()) ? new Date() : payDateObj;

  const studentFee = await StudentFee.findById(invoice.studentFeeId);
  const isSingleFullPayment = invoice.paidAmount === 0 && payAmt >= invoice.totalAmount;

  let receiptItems = [];
  let receiptDiscount = 0;

  if (isSingleFullPayment) {
    receiptItems = (invoice.items || []).map((it) => ({
      category: it.category,
      label: it.label,
      monthLabel: it.monthLabel || invoice.billingMonth || '',
      amount: Math.max(0, (Number(it.amount) || 0) - (Number(it.discount) || 0)),
      discount: Number(it.discount) || 0
    }));
    receiptDiscount = Number(invoice.discount) || 0;
  } else {
    const willSettle = payAmt >= invoice.balanceAmount;
    const primaryCat = invoice.items[0]?.category || 'other';
    const joinedLabels = (invoice.items || []).map((it) => it.label).join(' + ');
    receiptItems = [
      {
        category: primaryCat,
        label: `${joinedLabels} (${willSettle ? 'Final Settlement' : 'Installment Payment'})`,
        monthLabel: invoice.billingMonth || invoice.items[0]?.monthLabel || '',
        amount: payAmt,
        discount: 0
      }
    ];
  }

  // Sync summary fields onto StudentFee cleanly
  if (studentFee) {
    syncInvoiceSettlementToStudentFee({
      studentFee,
      invoice,
      paidBefore: invoice.paidAmount || 0,
      payAmt,
      appliedItemDiscounts: [],
      markBooksIssued,
      validPayDate
    });
    await studentFee.save();
  }

  const receiptNumber = await generateReceiptNumber();
  const receipt = await FeeReceipt.create({
    receiptNumber,
    studentFeeId: invoice.studentFeeId,
    invoiceId: invoice._id,
    invoiceNumber: invoice.invoiceNumber,
    rollNumber: invoice.rollNumber,
    studentName: invoice.studentName,
    fatherName: invoice.fatherName || '',
    phone: invoice.phone || '',
    courseName: invoice.courseName,
    session: invoice.session || '2026-2027',
    items: receiptItems,
    subtotal: payAmt + receiptDiscount,
    discount: receiptDiscount,
    totalAmount: payAmt,
    paymentMode,
    transactionRef: transactionRef || '',
    paymentDate: validPayDate,
    collectedBy: (collectedBy || 'Admin Office').trim(),
    remarks: remarks || `Invoice ${invoice.invoiceNumber}`,
    totalPaidTillDate: studentFee?.totalPaid || payAmt,
    balanceAfterPayment: Math.max(0, invoice.balanceAmount - payAmt),
    totalCourseFeeSnapshot: studentFee?.totalCourseFee || invoice.totalAmount,
    status: 'active'
  });

  invoice.payments.push({
    receiptId: receipt._id,
    receiptNumber: receipt.receiptNumber,
    amount: payAmt,
    paymentMode,
    transactionRef: transactionRef || '',
    paymentDate: validPayDate,
    collectedBy: (collectedBy || 'Admin Office').trim(),
    remarks: remarks || ''
  });

  await invoice.save();
  return { invoice, receipt, studentFee };
}

router.get('/invoices', async (req, res) => {
  try {
    const {
      search = '',
      status = 'All',
      course = 'All',
      month = 'All',
      studentFeeId = ''
    } = req.query;

    const allInvoices = await FeeInvoice.find().sort({ createdAt: -1 }).lean();

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    let liveCount = 0;
    let billedTotal = 0;
    let collectedTotal = 0;
    let outstandingTotal = 0;
    let overdueTotal = 0;
    let overdueCount = 0;

    const courseSet = new Set();
    const monthSet = new Set();

    const enriched = allInvoices.map((inv) => {
      const dueDt = inv.dueDate ? new Date(inv.dueDate) : null;
      const isOverdue =
        inv.status !== 'cancelled' &&
        inv.status !== 'paid' &&
        (inv.balanceAmount || 0) > 0 &&
        dueDt &&
        !isNaN(dueDt.getTime()) &&
        dueDt < startOfToday;

      if (inv.courseName) courseSet.add(inv.courseName);
      if (inv.billingMonth) monthSet.add(inv.billingMonth);

      if (inv.status !== 'cancelled') {
        liveCount += 1;
        billedTotal += inv.totalAmount || 0;
        collectedTotal += inv.paidAmount || 0;
        outstandingTotal += inv.balanceAmount || 0;
        if (isOverdue) {
          overdueCount += 1;
          overdueTotal += inv.balanceAmount || 0;
        }
      }

      return {
        ...inv,
        isOverdue,
        effectiveStatus: inv.status === 'cancelled' ? 'cancelled' : isOverdue ? 'overdue' : inv.status
      };
    });

    const q = search.trim().toLowerCase();
    const filtered = enriched.filter((inv) => {
      if (studentFeeId && String(inv.studentFeeId) !== String(studentFeeId)) return false;

      if (status && status !== 'All') {
        const stLower = status.toLowerCase();
        if (stLower === 'overdue') {
          if (!inv.isOverdue) return false;
        } else if (inv.status !== stLower) {
          return false;
        }
      }

      if (course && course !== 'All' && inv.courseName !== course) return false;
      if (month && month !== 'All' && inv.billingMonth !== month) return false;

      if (q) {
        const itemLabels = (inv.items || []).map((i) => `${i.label} ${i.monthLabel || ''}`).join(' ').toLowerCase();
        const collectors = (inv.payments || []).map((p) => p.collectedBy || '').join(' ').toLowerCase();
        const match =
          (inv.invoiceNumber || '').toLowerCase().includes(q) ||
          (inv.studentName || '').toLowerCase().includes(q) ||
          (inv.rollNumber || '').toLowerCase().includes(q) ||
          (inv.fatherName || '').toLowerCase().includes(q) ||
          (inv.phone || '').toLowerCase().includes(q) ||
          (inv.courseName || '').toLowerCase().includes(q) ||
          (inv.billingMonth || '').toLowerCase().includes(q) ||
          itemLabels.includes(q) ||
          collectors.includes(q);
        if (!match) return false;
      }

      return true;
    });

    const collectedPercent = billedTotal > 0 ? Math.round((collectedTotal / billedTotal) * 100) : 0;
    const outstandingPercent = billedTotal > 0 ? Math.max(0, 100 - collectedPercent) : 0;

    res.json({
      invoices: filtered,
      kpis: {
        liveCount,
        billedTotal,
        collectedTotal,
        collectedPercent,
        outstandingTotal,
        outstandingPercent,
        overdueTotal,
        overdueCount
      },
      distinctCourses: Array.from(courseSet).sort(),
      distinctMonths: Array.from(monthSet)
    });
  } catch (err) {
    console.error('List invoices error:', err);
    res.status(500).json({ message: 'Failed to load fee invoices', error: err.message });
  }
});

router.post('/invoices', async (req, res) => {
  try {
    const {
      studentFeeId = null,
      newStudent = null,
      billingMonth = '',
      dueDate,
      items = [],
      notes = '',
      collectPayment = null
    } = req.body;

    const cleanItems = normalizeInvoiceItems(items, billingMonth);
    if (cleanItems.length === 0) {
      return res.status(400).json({ message: 'Please add at least one valid fee item with amount > 0' });
    }

    let studentFee = null;
    let createdNewStudent = false;
    if (studentFeeId) {
      studentFee = await StudentFee.findById(studentFeeId);
      if (!studentFee) {
        return res.status(404).json({ message: 'Selected student not found' });
      }
    } else if (newStudent) {
      const {
        rollNumber,
        studentName,
        fatherName = '',
        motherName = '',
        phone,
        parentPhone = '',
        email = '',
        address = '',
        coursePlanId = null,
        courseName,
        shortCode = '',
        session = '2026-2027',
        batchTiming = 'Morning (09:00 AM)',
        admissionDate,
        dateOfBirth = null,
        religion = '',
        sex = '',
        aadhaarNumber = '',
        education = '',
        centerName = 'NIICT Computer Institute Janghai',
        photo = '',
        admissionFeeTotal,
        bookFeeTotal,
        totalDiscountAmount = 0,
        monthlyFeeAmount = 0,
        enquiryId = null
      } = newStudent;

      if (!studentName || !phone || !courseName) {
        return res.status(400).json({ message: 'Student Name, Mobile Number, and Course are required' });
      }

      const finalRoll = (rollNumber && rollNumber.trim())
        ? rollNumber.trim().toUpperCase()
        : await generateFeeRollNumber();

      const admDateObj = admissionDate ? new Date(admissionDate) : new Date();
      let matchedPlan = null;
      if (coursePlanId) {
        matchedPlan = await CourseFeePlan.findById(coursePlanId).lean();
      } else if (courseName) {
        matchedPlan = await CourseFeePlan.findOne({
          courseName: new RegExp(`^${courseName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
        }).lean();
      }
      const derivedDuration = Math.max(
        1,
        Number(newStudent.durationMonths) || matchedPlan?.durationMonths || 3
      );
      const admTotal = admissionFeeTotal !== undefined ? Math.max(0, Number(admissionFeeTotal) || 0) : (matchedPlan?.admissionFee || 0);
      const bkTotal = bookFeeTotal !== undefined ? Math.max(0, Number(bookFeeTotal) || 0) : (matchedPlan?.bookFee || 0);
      const monAmt = Math.max(0, Number(monthlyFeeAmount) || matchedPlan?.monthlyFee || 0);
      const monthlyInstallments = buildMonthlyInstallments(admDateObj, derivedDuration, monAmt, 1, 0);

      studentFee = new StudentFee({
        rollNumber: finalRoll,
        coursePlanId: coursePlanId || matchedPlan?._id || null,
        studentName: studentName.trim(),
        fatherName: fatherName.trim(),
        motherName: motherName.trim(),
        phone: phone.trim(),
        parentPhone: (parentPhone || '').trim(),
        email: email.trim(),
        address: address.trim(),
        courseName: courseName.trim(),
        shortCode: shortCode.trim() || deriveShortCode(courseName),
        session: session.trim() || '2026-2027',
        batchTiming: batchTiming.trim(),
        admissionDate: isNaN(admDateObj.getTime()) ? new Date() : admDateObj,
        dateOfBirth: dateOfBirth && !isNaN(new Date(dateOfBirth).getTime()) ? new Date(dateOfBirth) : null,
        religion: (religion || '').trim(),
        sex: (sex || '').trim(),
        aadhaarNumber: (aadhaarNumber || '').trim(),
        education: (education || '').trim(),
        centerName: (centerName || 'NIICT Computer Institute Janghai').trim(),
        photo: photo || '',
        durationMonths: derivedDuration,
        admissionFee: { total: admTotal, paid: 0, discount: 0 },
        bookFee: { total: bkTotal, paid: 0, discount: 0, booksIssued: false },
        monthlyFeeAmount: monAmt,
        monthlyInstallments,
        billingStatus: 'active'
      });

      let remDisc = Math.max(0, Number(totalDiscountAmount) || 0);
      if (remDisc > 0) {
        const admGive = Math.min(remDisc, studentFee.admissionFee.total);
        studentFee.admissionFee.discount = admGive;
        remDisc -= admGive;

        const bkGive = Math.min(remDisc, studentFee.bookFee.total);
        studentFee.bookFee.discount = bkGive;
        remDisc -= bkGive;

        for (const inst of studentFee.monthlyInstallments) {
          if (remDisc <= 0) break;
          const mGive = Math.min(remDisc, inst.dueAmount);
          inst.discount = mGive;
          remDisc -= mGive;
        }
      }

      await studentFee.save();
      createdNewStudent = true;
      await syncFeeStudentToExamCandidate(studentFee).catch((e) => {
        console.error('Exam candidate invoice sync warning:', e.message);
      });
      if (enquiryId && mongoose.Types.ObjectId.isValid(enquiryId)) {
        await Enquiry.findByIdAndUpdate(enquiryId, {
          $set: {
            status: 'admitted',
            admittedStudentFeeId: studentFee._id,
            admittedRollNumber: studentFee.rollNumber,
            admittedAt: new Date()
          }
        }).catch(() => {});
      }
    } else {
      return res.status(400).json({ message: 'Please select an existing student or add a new student' });
    }

    const dueDtObj = dueDate ? new Date(dueDate) : new Date();
    const validDue = isNaN(dueDtObj.getTime()) ? new Date() : dueDtObj;
    const finalMonth = (billingMonth || cleanItems.find((i) => i.monthLabel)?.monthLabel || `${MONTH_NAMES[validDue.getMonth()]} ${validDue.getFullYear()}`).trim();

    const invoiceNumber = await generateInvoiceNumber();
    const invoice = await FeeInvoice.create({
      invoiceNumber,
      studentFeeId: studentFee._id,
      rollNumber: studentFee.rollNumber,
      studentName: studentFee.studentName,
      fatherName: studentFee.fatherName || '',
      phone: studentFee.phone || '',
      courseName: studentFee.courseName,
      shortCode: studentFee.shortCode || '',
      batchTiming: studentFee.batchTiming || '',
      session: studentFee.session || '2026-2027',
      billingMonth: finalMonth,
      dueDate: validDue,
      items: cleanItems,
      notes: (notes || '').trim(),
      payments: []
    });

    let createdReceipt = null;
    if (collectPayment && collectPayment.collectNow) {
      const payAmount = collectPayment.amount !== undefined
        ? Math.min(invoice.totalAmount, Math.max(0, Number(collectPayment.amount) || 0))
        : invoice.totalAmount;

      if (payAmount > 0) {
        const payRes = await applyInvoicePayment({
          invoice,
          amount: payAmount,
          paymentMode: collectPayment.paymentMode || 'Cash',
          transactionRef: collectPayment.transactionRef || '',
          paymentDate: collectPayment.paymentDate,
          collectedBy: collectPayment.collectedBy || 'Admin Office',
          remarks: collectPayment.remarks || '',
          markBooksIssued: collectPayment.markBooksIssued !== false
        });
        createdReceipt = payRes.receipt;
        studentFee = payRes.studentFee;
      }
    }

    res.status(201).json({ invoice, receipt: createdReceipt, studentFee });
  } catch (err) {
    if (createdNewStudent && studentFee?._id) {
      await FeeInvoice.deleteMany({ studentFeeId: studentFee._id }).catch(() => {});
      await FeeReceipt.deleteMany({ studentFeeId: studentFee._id }).catch(() => {});
      await StudentFee.findByIdAndDelete(studentFee._id).catch(() => {});
    }
    if (err.code === 11000) {
      return res.status(400).json({ message: 'Roll number or invoice number already exists' });
    }
    res.status(err.status || 400).json({ message: err.message || 'Failed to create invoice' });
  }
});

router.put('/invoices/:id', async (req, res) => {
  try {
    const invoice = await FeeInvoice.findById(req.params.id);
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    if (invoice.status === 'cancelled') {
      return res.status(400).json({ message: 'Cancelled invoice cannot be edited' });
    }

    const { billingMonth, dueDate, items, notes } = req.body;
    if (billingMonth !== undefined) invoice.billingMonth = String(billingMonth).trim();
    if (dueDate !== undefined) {
      const dt = new Date(dueDate);
      if (!isNaN(dt.getTime())) invoice.dueDate = dt;
    }
    if (notes !== undefined) invoice.notes = String(notes).trim();

    if (Array.isArray(items)) {
      const cleanItems = normalizeInvoiceItems(items, invoice.billingMonth);
      if (cleanItems.length === 0) {
        return res.status(400).json({ message: 'Invoice must contain at least one item with amount > 0' });
      }
      const nextNet = cleanItems.reduce((s, it) => s + Math.max(0, it.amount - it.discount), 0);
      if (nextNet < invoice.paidAmount) {
        return res.status(400).json({
          message: `Updated net total (₹${nextNet}) cannot be less than already paid amount (₹${invoice.paidAmount})`
        });
      }
      invoice.items = cleanItems;
    }

    await invoice.save();
    res.json(invoice);
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to update invoice' });
  }
});

router.post('/invoices/:id/pay', async (req, res) => {
  try {
    const invoice = await FeeInvoice.findById(req.params.id);
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    if (invoice.status === 'cancelled') {
      return res.status(400).json({ message: 'Cannot collect payment for a cancelled invoice' });
    }
    if (invoice.balanceAmount <= 0) {
      return res.status(400).json({ message: 'This invoice is already fully paid' });
    }

    const result = await applyInvoicePayment({
      invoice,
      amount: req.body.amount !== undefined ? req.body.amount : invoice.balanceAmount,
      paymentMode: req.body.paymentMode || 'Cash',
      transactionRef: req.body.transactionRef || '',
      paymentDate: req.body.paymentDate,
      collectedBy: req.body.collectedBy || 'Admin Office',
      remarks: req.body.remarks || '',
      markBooksIssued: req.body.markBooksIssued !== false
    });

    res.status(201).json(result);
  } catch (err) {
    res.status(err.status || 400).json({ message: err.message || 'Payment collection failed' });
  }
});

router.post('/invoices/:id/cancel', async (req, res) => {
  try {
    const invoice = await FeeInvoice.findById(req.params.id);
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    if (invoice.status === 'cancelled') {
      return res.status(400).json({ message: 'Invoice is already cancelled' });
    }

    const reason = (req.body && req.body.reason) ? String(req.body.reason).trim() : 'Cancelled by Admin';
    invoice.status = 'cancelled';
    invoice.cancelledAt = new Date();
    invoice.cancelReason = reason;

    // Cancel linked active receipts and rollback StudentFee totals
    const receiptIds = (invoice.payments || []).map((p) => p.receiptId).filter(Boolean);
    if (receiptIds.length > 0) {
      const linkedReceipts = await FeeReceipt.find({ _id: { $in: receiptIds }, status: 'active' });
      const studentFee = await StudentFee.findById(invoice.studentFeeId);
      for (const rcp of linkedReceipts) {
        rcp.status = 'cancelled';
        rcp.cancelledAt = new Date();
        rcp.cancelReason = `Invoice ${invoice.invoiceNumber} cancelled: ${reason}`;
        await rcp.save();

        // Also unlink this cancelled receipt from any sibling invoices (for consolidated receipts)
        const siblingInvoices = await FeeInvoice.find({
          _id: { $ne: invoice._id },
          'payments.receiptId': rcp._id,
          status: { $ne: 'cancelled' }
        });
        const allocList = Array.isArray(rcp.invoiceAllocations) ? rcp.invoiceAllocations : [];
        for (const sib of siblingInvoices) {
          sib.payments = (sib.payments || []).filter((p) => String(p.receiptId) !== String(rcp._id));
          const alloc = allocList.find((a) => String(a.invoiceId) === String(sib._id));
          if (alloc && Array.isArray(alloc.itemDiscounts)) {
            for (const d of alloc.itemDiscounts) {
              const it = sib.items[d.itemIndex];
              if (it) it.discount = Math.max(0, (Number(it.discount) || 0) - (Number(d.discount) || 0));
            }
          }
          await sib.save();
        }

        if (studentFee) {
          for (const item of rcp.items) {
            const amt = Math.max(0, Number(item.amount) || 0);
            const disc = Math.max(0, Number(item.discount) || 0);
            if (item.category === 'admission') {
              studentFee.admissionFee.paid = Math.max(0, studentFee.admissionFee.paid - amt);
              studentFee.admissionFee.discount = Math.max(0, studentFee.admissionFee.discount - disc);
            } else if (item.category === 'book') {
              studentFee.bookFee.paid = Math.max(0, studentFee.bookFee.paid - amt);
              studentFee.bookFee.discount = Math.max(0, studentFee.bookFee.discount - disc);
            } else if (item.category === 'monthly' && item.monthLabel) {
              const inst = (studentFee.monthlyInstallments || []).find(
                (m) => (m.monthLabel || '').toLowerCase() === item.monthLabel.toLowerCase()
              );
              if (inst) {
                inst.paidAmount = Math.max(0, inst.paidAmount - amt);
                inst.discount = Math.max(0, inst.discount - disc);
              }
            }
          }
        }
      }
      if (studentFee) await studentFee.save();
    }

    await invoice.save();
    res.json({ invoice });
  } catch (err) {
    res.status(500).json({ message: 'Failed to cancel invoice', error: err.message });
  }
});

async function deleteInvoiceAndLinkedEffects(invoice) {
  const receiptIdSet = new Set(
    (invoice.payments || []).map((p) => p.receiptId).filter(Boolean).map(String)
  );
  const linkedReceipts = await FeeReceipt.find({
    $or: [
      { _id: { $in: Array.from(receiptIdSet) } },
      { invoiceId: invoice._id },
      { 'invoiceAllocations.invoiceId': invoice._id }
    ]
  });

  for (const rcp of linkedReceipts) {
    if (rcp.status === 'active') {
      await rollbackReceiptEffects(rcp);
    }
    await rcp.deleteOne();
  }

  await invoice.deleteOne();
}

router.post('/invoices/bulk-delete', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((id) => mongoose.Types.ObjectId.isValid(id)) : [];
    if (ids.length === 0) return res.status(400).json({ message: 'Select at least one invoice to delete' });

    const invoices = await FeeInvoice.find({ _id: { $in: ids } });
    for (const inv of invoices) {
      await deleteInvoiceAndLinkedEffects(inv);
    }
    res.json({ message: `${invoices.length} invoice(s) deleted permanently`, deletedCount: invoices.length });
  } catch (err) {
    console.error('Bulk delete invoices error:', err);
    res.status(500).json({ message: 'Failed to delete invoices', error: err.message });
  }
});

router.delete('/invoices/:id', async (req, res) => {
  try {
    const invoice = await FeeInvoice.findById(req.params.id);
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });

    await deleteInvoiceAndLinkedEffects(invoice);
    res.json({ message: 'Invoice deleted permanently', deletedId: req.params.id });
  } catch (err) {
    console.error('Delete invoice error:', err);
    res.status(500).json({ message: 'Failed to delete invoice', error: err.message });
  }
});

router.post('/invoices/batch-generate', async (req, res) => {
  try {
    const {
      studentFeeIds = [],
      courseName = 'All',
      billingMonth = '',
      dueDate,
      includeStudentMonthly = true,
      monthlyOverride = null,
      extraItems = [],
      skipDuplicates = true,
      notes = ''
    } = req.body;

    let targetStudents = [];
    if (Array.isArray(studentFeeIds) && studentFeeIds.length > 0) {
      targetStudents = await StudentFee.find({ _id: { $in: studentFeeIds } });
    } else {
      const q = courseName && courseName !== 'All' ? { courseName } : {};
      targetStudents = await StudentFee.find(q);
    }

    if (targetStudents.length === 0) {
      return res.status(400).json({ message: 'No matching students found to generate invoices' });
    }

    const dueDtObj = dueDate ? new Date(dueDate) : new Date();
    const validDue = isNaN(dueDtObj.getTime()) ? new Date() : dueDtObj;
    const finalMonth = (billingMonth || `${MONTH_NAMES[validDue.getMonth()]} ${validDue.getFullYear()}`).trim();

    const createdInvoices = [];
    let skippedCount = 0;

    for (const s of targetStudents) {
      if (skipDuplicates) {
        const existing = await FeeInvoice.findOne({
          studentFeeId: s._id,
          billingMonth: finalMonth,
          status: { $ne: 'cancelled' }
        });
        if (existing) {
          skippedCount++;
          continue;
        }
      }

      const invItems = [];
      if (includeStudentMonthly) {
        const monAmt = monthlyOverride !== null && monthlyOverride !== '' && Number(monthlyOverride) >= 0
          ? Number(monthlyOverride)
          : (Number(s.monthlyFeeAmount) || 0);
        if (monAmt > 0) {
          invItems.push({
            category: 'monthly',
            label: `Monthly Tuition Fee - ${finalMonth}`,
            monthLabel: finalMonth,
            amount: monAmt,
            discount: 0
          });
        }
      }

      const normalizedExtras = normalizeInvoiceItems(extraItems, finalMonth);
      invItems.push(...normalizedExtras);

      if (invItems.length === 0) {
        skippedCount++;
        continue;
      }

      const invoiceNumber = await generateInvoiceNumber();
      const inv = await FeeInvoice.create({
        invoiceNumber,
        studentFeeId: s._id,
        rollNumber: s.rollNumber,
        studentName: s.studentName,
        fatherName: s.fatherName || '',
        phone: s.phone || '',
        courseName: s.courseName,
        shortCode: s.shortCode || '',
        batchTiming: s.batchTiming || '',
        session: s.session || '2026-2027',
        billingMonth: finalMonth,
        dueDate: validDue,
        items: invItems,
        notes: (notes || '').trim(),
        payments: []
      });
      createdInvoices.push(inv);
    }

    res.status(201).json({
      createdCount: createdInvoices.length,
      skippedCount,
      invoices: createdInvoices
    });
  } catch (err) {
    console.error('Batch generate invoices error:', err);
    res.status(400).json({ message: err.message || 'Batch invoice generation failed' });
  }
});

// =========================================================
// 8. STUDENT-WISE MONTHLY DUE LIST, AUTO-BILLING & FIFO COLLECTION
// =========================================================
router.get('/billing-settings', async (req, res) => {
  try {
    const settings = await getOrCreateFeeSettings();
    res.json(settings);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load billing settings', error: err.message });
  }
});

router.put('/billing-settings', async (req, res) => {
  try {
    const settings = await getOrCreateFeeSettings();
    if (req.body.autoGenerateOnMonthStart !== undefined) {
      settings.autoGenerateOnMonthStart = Boolean(req.body.autoGenerateOnMonthStart);
    }
    if (req.body.monthlyDueDay !== undefined) {
      const d = Math.max(1, Math.min(28, Number(req.body.monthlyDueDay) || 10));
      settings.monthlyDueDay = d;
    }
    await settings.save();
    res.json(settings);
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to save billing settings' });
  }
});

router.get('/monthly-dues', async (req, res) => {
  try {
    const {
      month = '',
      course = 'All',
      status = 'All',
      search = '',
      autoCheck = 'true'
    } = req.query;

    const reqInfo = parseMonthYear(month) || getCurrentMonthInfo();
    const curInfo = getCurrentMonthInfo();

    let autoBilledResult = null;
    if (autoCheck !== 'false' && reqInfo.key === curInfo.key) {
      autoBilledResult = await ensureCurrentMonthAutoBilled();
    }

    const report = await computeMonthlyDueReport({
      targetMonthStr: reqInfo.label,
      course,
      statusFilter: status,
      search
    });

    res.json({
      ...report,
      autoBilledNow: autoBilledResult ? autoBilledResult.createdCount : 0
    });
  } catch (err) {
    console.error('Monthly due report error:', err);
    res.status(500).json({ message: 'Failed to compute monthly due list', error: err.message });
  }
});

router.post('/monthly-dues/generate', async (req, res) => {
  try {
    const {
      month = '',
      dueDay = null,
      courseName = 'All',
      studentFeeIds = null,
      includeDurationCompleted = false
    } = req.body || {};

    const result = await generateMonthlyBillsForMonth({
      targetMonthStr: month,
      dueDay,
      courseName,
      studentFeeIds,
      includeDurationCompleted: Boolean(includeDurationCompleted),
      isAutoTrigger: false
    });

    res.status(201).json(result);
  } catch (err) {
    console.error('Generate monthly dues error:', err);
    res.status(400).json({ message: err.message || 'Failed to generate monthly bills' });
  }
});

router.post('/students/:id/collect-combined', async (req, res) => {
  try {
    const studentFee = await StudentFee.findById(req.params.id);
    if (!studentFee) return res.status(404).json({ message: 'Student fee record not found' });

    const result = await collectCombinedStudentDues({
      studentFee,
      amount: req.body.amount,
      discount: req.body.discount || 0,
      upToMonth: req.body.upToMonth || '',
      includeFuture: Boolean(req.body.includeFuture),
      paymentMode: req.body.paymentMode || 'Cash',
      transactionRef: req.body.transactionRef || '',
      paymentDate: req.body.paymentDate,
      collectedBy: req.body.collectedBy || 'Admin Office',
      remarks: req.body.remarks || '',
      markBooksIssued: req.body.markBooksIssued !== false
    });

    res.status(201).json(result);
  } catch (err) {
    console.error('Combined FIFO collection error:', err);
    res.status(err.status || 400).json({ message: err.message || 'Combined payment collection failed' });
  }
});

// Quick Fee Ledger Collect (Existing Student: Search -> Month -> Amount -> Collected By -> Auto-sync Invoice, StudentFee & Receipt)
async function quickCollectFeeReceipt(payload = {}) {
  const {
    studentFeeId,
    monthLabel = '',
    monthLabels = [],
    monthBreakup = [],
    category = 'monthly',
    customLabel = '',
    amount,
    discount = 0,
    treatAsFullPayment = false,
    paymentMode = 'Cash',
    transactionRef = '',
    paymentDate,
    collectedBy = 'Admin Office',
    remarks = ''
  } = payload;

  if (!studentFeeId || !mongoose.Types.ObjectId.isValid(studentFeeId)) {
    throw { status: 400, message: 'Please select a valid existing student' };
  }

  const studentFee = await StudentFee.findById(studentFeeId);
  if (!studentFee) {
    throw { status: 404, message: 'Student fee record not found' };
  }

  const payAmt = Math.max(0, Number(amount) || 0);
  const singleDiscount = Math.max(0, Number(discount) || 0);
  if (payAmt <= 0) {
    throw { status: 400, message: 'Fee amount must be greater than ₹0' };
  }

  const collectorName = String(collectedBy || '').trim() || 'Admin Office';
  const payDateObj = paymentDate ? new Date(paymentDate) : new Date();
  const validPayDate = isNaN(payDateObj.getTime()) ? new Date() : payDateObj;

  // Multi-month collection (2 or more months together, with optional per-month amount & discount)
  const breakupMap = new Map();
  if (Array.isArray(monthBreakup)) {
    for (const entry of monthBreakup) {
      const mInfo = parseMonthYear(entry?.monthLabel);
      if (mInfo) {
        breakupMap.set(mInfo.key, {
          amount: Math.max(0, Number(entry?.amount) || 0),
          discount: Math.max(0, Number(entry?.discount) || 0)
        });
      }
    }
  }

  const rawMultiSource =
    Array.isArray(monthBreakup) && monthBreakup.length > 0
      ? monthBreakup.map((e) => e?.monthLabel)
      : monthLabels;

  const parsedMultiMonths = Array.isArray(rawMultiSource)
    ? rawMultiSource
        .map((m) => parseMonthYear(m))
        .filter(Boolean)
        .filter((info, idx, arr) => arr.findIndex((x) => x.key === info.key) === idx)
    : [];

  if (parsedMultiMonths.length > 1) {
    const openInvoices = await FeeInvoice.find({
      studentFeeId: studentFee._id,
      status: { $ne: 'cancelled' },
      balanceAmount: { $gt: 0 }
    }).sort({ dueDate: 1, createdAt: 1 });

    const matchedInvs = [];
    for (const mInfo of parsedMultiMonths) {
      const inv = openInvoices.find((i) => {
        const im = parseMonthYear(i.billingMonth, i.dueDate);
        return im && im.key === mInfo.key;
      });
      if (inv) matchedInvs.push(inv);
    }

    const totalMultiDiscount = parsedMultiMonths.reduce(
      (s, mInfo) => s + (breakupMap.get(mInfo.key)?.discount || 0),
      0
    ) || singleDiscount;

    const matchedTotal = matchedInvs.reduce((s, i) => s + (Number(i.balanceAmount) || 0), 0);
    const monthsSummary = parsedMultiMonths.map((m) => m.label).join(', ');

    if (matchedInvs.length === parsedMultiMonths.length && payAmt + totalMultiDiscount <= matchedTotal && breakupMap.size === 0) {
      return collectCombinedStudentDues({
        studentFee,
        amount: payAmt,
        discount: totalMultiDiscount,
        upToMonth: parsedMultiMonths[parsedMultiMonths.length - 1].label,
        includeFuture: true,
        paymentMode,
        transactionRef,
        paymentDate: validPayDate,
        collectedBy: collectorName,
        remarks: remarks || `Multi-Month Fee (${monthsSummary})`,
        markBooksIssued: true
      });
    }

    // Cancel matched unpaid single-month invoices to avoid double-billing when merging into consolidated invoice
    for (const inv of matchedInvs) {
      if ((Number(inv.paidAmount) || 0) === 0) {
        inv.status = 'cancelled';
        inv.notes = `${inv.notes ? `${inv.notes} | ` : ''}Merged into multi-month receipt (${monthsSummary})`;
        await inv.save();
      }
    }

    const defaultRate = Number(studentFee.monthlyFeeAmount) || Math.round(payAmt / parsedMultiMonths.length);
    const items = parsedMultiMonths.map((mInfo) => {
      const inv = matchedInvs.find((i) => {
        const im = parseMonthYear(i.billingMonth, i.dueDate);
        return im && im.key === mInfo.key;
      });
      const custom = breakupMap.get(mInfo.key);
      const baseDue = inv ? Number(inv.balanceAmount) || defaultRate : defaultRate;
      const itemPay = custom ? custom.amount : baseDue;
      const itemDisc = custom ? custom.discount : 0;
      const itemTotal = Math.max(baseDue, itemPay + itemDisc);
      return {
        category: 'monthly',
        label: `Monthly Tuition Fee - ${mInfo.label}`,
        monthLabel: mInfo.label,
        amount: itemTotal,
        discount: itemDisc
      };
    });

    const netItemsSum = items.reduce((s, it) => s + Math.max(0, it.amount - it.discount), 0);
    if (netItemsSum !== payAmt && items.length > 0 && (treatAsFullPayment || payAmt > netItemsSum)) {
      items[items.length - 1].amount = Math.max(0, items[items.length - 1].amount + (payAmt - netItemsSum));
    }

    const invoiceNumber = await generateInvoiceNumber();
    const invoice = await FeeInvoice.create({
      invoiceNumber,
      studentFeeId: studentFee._id,
      rollNumber: studentFee.rollNumber,
      studentName: studentFee.studentName,
      fatherName: studentFee.fatherName || '',
      phone: studentFee.phone || '',
      courseName: studentFee.courseName,
      shortCode: studentFee.shortCode || '',
      batchTiming: studentFee.batchTiming || '',
      session: studentFee.session || '2026-2027',
      billingMonth: `${parsedMultiMonths[0].label} - ${parsedMultiMonths[parsedMultiMonths.length - 1].label}`,
      dueDate: validPayDate,
      items,
      notes: (remarks || `Multi-Month Fee (${monthsSummary})`).trim(),
      payments: []
    });

    return applyInvoicePayment({
      invoice,
      amount: payAmt,
      discount: totalMultiDiscount,
      paymentMode,
      transactionRef,
      paymentDate: validPayDate,
      collectedBy: collectorName,
      remarks: remarks || `Multi-Month Fee (${monthsSummary})`,
      markBooksIssued: true
    });
  }

  const targetInfo = parsedMultiMonths[0] || parseMonthYear(monthLabel) || getCurrentMonthInfo();
  const finalMonth = targetInfo.label;

  const openInvoices = await FeeInvoice.find({
    studentFeeId: studentFee._id,
    status: { $ne: 'cancelled' },
    balanceAmount: { $gt: 0 }
  }).sort({ dueDate: 1, createdAt: 1 });

  const totalOpenBalance = openInvoices.reduce((sum, inv) => sum + (Number(inv.balanceAmount) || 0), 0);
  const matchingInv = openInvoices.find((inv) => {
    const mInfo = parseMonthYear(inv.billingMonth, inv.dueDate);
    if (mInfo && mInfo.key === targetInfo.key) return true;
    return (inv.items || []).some((it) => {
      const itInfo = parseMonthYear(it.monthLabel);
      return itInfo && itInfo.key === targetInfo.key;
    });
  });

  if (matchingInv && payAmt + singleDiscount <= matchingInv.balanceAmount) {
    return applyInvoicePayment({
      invoice: matchingInv,
      amount: payAmt,
      discount: singleDiscount,
      paymentMode,
      transactionRef,
      paymentDate: validPayDate,
      collectedBy: collectorName,
      remarks: remarks || `Fee Ledger (${finalMonth})`,
      markBooksIssued: true
    });
  }

  if (openInvoices.length > 0 && payAmt + singleDiscount <= totalOpenBalance && (!matchingInv || payAmt + singleDiscount > matchingInv.balanceAmount)) {
    return collectCombinedStudentDues({
      studentFee,
      amount: payAmt,
      discount: singleDiscount,
      upToMonth: finalMonth,
      includeFuture: true,
      paymentMode,
      transactionRef,
      paymentDate: validPayDate,
      collectedBy: collectorName,
      remarks: remarks || `Fee Ledger Collection (${finalMonth})`,
      markBooksIssued: true
    });
  }

  if (matchingInv && payAmt > matchingInv.balanceAmount) {
    const extra = payAmt - matchingInv.balanceAmount;
    if (matchingInv.paidAmount === 0 && matchingInv.items.length === 1) {
      matchingInv.items[0].amount = Math.max(matchingInv.items[0].amount, payAmt + (matchingInv.items[0].discount || 0));
    } else {
      matchingInv.items.push({
        category: category || 'other',
        label: customLabel || `Additional Fee - ${finalMonth}`,
        monthLabel: finalMonth,
        amount: extra,
        discount: 0
      });
    }
    await matchingInv.save();
    return applyInvoicePayment({
      invoice: matchingInv,
      amount: payAmt,
      paymentMode,
      transactionRef,
      paymentDate: validPayDate,
      collectedBy: collectorName,
      remarks: remarks || `Fee Ledger (${finalMonth})`,
      markBooksIssued: true
    });
  }

  const safeCat = ['admission', 'book', 'monthly', 'exam', 'lab', 'certificate', 'other'].includes(category)
    ? category
    : 'monthly';
  const defaultLabelMap = {
    monthly: `Monthly Tuition Fee - ${finalMonth}`,
    admission: 'Admission Fee',
    book: 'Book & Study Kit Fee',
    exam: `Examination Fee - ${finalMonth}`,
    lab: `Lab / Practical Fee - ${finalMonth}`,
    certificate: 'Certificate Fee',
    other: 'Other Fee'
  };
  const itemLabel = (customLabel || '').trim() || defaultLabelMap[safeCat] || `Fee - ${finalMonth}`;
  const expectedMonthly = Number(studentFee.monthlyFeeAmount) || 0;
  const billedAmt =
    safeCat === 'monthly' && !treatAsFullPayment && expectedMonthly > payAmt + singleDiscount
      ? expectedMonthly
      : payAmt + singleDiscount;

  const invoiceNumber = await generateInvoiceNumber();
  const invoice = await FeeInvoice.create({
    invoiceNumber,
    studentFeeId: studentFee._id,
    rollNumber: studentFee.rollNumber,
    studentName: studentFee.studentName,
    fatherName: studentFee.fatherName || '',
    phone: studentFee.phone || '',
    courseName: studentFee.courseName,
    shortCode: studentFee.shortCode || '',
    batchTiming: studentFee.batchTiming || '',
    session: studentFee.session || '2026-2027',
    billingMonth: finalMonth,
    dueDate: validPayDate,
    items: [
      {
        category: safeCat,
        label: itemLabel,
        monthLabel: finalMonth,
        amount: billedAmt,
        discount: 0
      }
    ],
    notes: (remarks || `Fee Ledger Entry (${finalMonth})`).trim(),
    payments: []
  });

  return applyInvoicePayment({
    invoice,
    amount: payAmt,
    discount: singleDiscount,
    paymentMode,
    transactionRef,
    paymentDate: validPayDate,
    collectedBy: collectorName,
    remarks: remarks || `Fee Ledger (${finalMonth})`,
    markBooksIssued: true
  });
}

router.post('/ledger/quick-collect', async (req, res) => {
  try {
    const result = await quickCollectFeeReceipt(req.body);
    res.status(201).json(result);
  } catch (err) {
    console.error('Fee ledger quick collect error:', err);
    res.status(err.status || 400).json({ message: err.message || 'Fee collection failed' });
  }
});

module.exports = router;
