const mongoose = require('mongoose');
const StudentFee = require('../models/StudentFee');
const FeeReceipt = require('../models/FeeReceipt');
const FeeInvoice = require('../models/FeeInvoice');
const Counter = require('../models/Counter');
const FeeSetting = require('../models/FeeSetting');

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_LOOKUP = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11
};

function makeMonthInfo(year, monthIndex) {
  const m = Math.max(0, Math.min(11, Number(monthIndex) || 0));
  const y = Number(year);
  return {
    monthIndex: m,
    year: y,
    key: y * 100 + (m + 1),
    label: `${MONTH_NAMES[m]} ${y}`
  };
}

function parseMonthYear(str, fallbackDate = null) {
  if (str) {
    const raw = String(str).trim();
    // Format: "Dec 2026", "December 2026", "Dec-2026", "Dec 26"
    let match = raw.match(/^([a-zA-Z]+)[\s,\-/]+(\d{2,4})$/);
    if (match) {
      const mIdx = MONTH_LOOKUP[match[1].toLowerCase()];
      if (mIdx !== undefined) {
        let yr = parseInt(match[2], 10);
        if (yr < 100) yr += 2000;
        return makeMonthInfo(yr, mIdx);
      }
    }
    // Format: "2026-12" or "2026/12"
    match = raw.match(/^(\d{4})[\-/](\d{1,2})$/);
    if (match) {
      const yr = parseInt(match[1], 10);
      const mNum = parseInt(match[2], 10);
      if (mNum >= 1 && mNum <= 12) {
        return makeMonthInfo(yr, mNum - 1);
      }
    }
    // Format: "12/2026" or "12-2026"
    match = raw.match(/^(\d{1,2})[\-/](\d{4})$/);
    if (match) {
      const mNum = parseInt(match[1], 10);
      const yr = parseInt(match[2], 10);
      if (mNum >= 1 && mNum <= 12) {
        return makeMonthInfo(yr, mNum - 1);
      }
    }
  }

  if (fallbackDate) {
    const d = new Date(fallbackDate);
    if (!isNaN(d.getTime())) {
      return makeMonthInfo(d.getFullYear(), d.getMonth());
    }
  }
  return null;
}

function getCurrentMonthInfo() {
  const now = new Date();
  return makeMonthInfo(now.getFullYear(), now.getMonth());
}

function buildMonthlyDueDate(monthInfo, dueDay = 10) {
  const d = Math.max(1, Math.min(28, Number(dueDay) || 10));
  return new Date(monthInfo.year, monthInfo.monthIndex, d, 12, 0, 0);
}

function monthsBetween(fromDate, toMonthInfo) {
  if (!fromDate || !toMonthInfo) return 0;
  const d = new Date(fromDate);
  if (isNaN(d.getTime())) return 0;
  return (toMonthInfo.year - d.getFullYear()) * 12 + (toMonthInfo.monthIndex - d.getMonth());
}

async function generateReceiptNumber() {
  const counterId = 'fee_receipt_seq';
  const year = new Date().getFullYear();
  for (let i = 0; i < 15; i++) {
    const counter = await Counter.findOneAndUpdate(
      { _id: counterId },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    const candidate = `NIICT-RCP-${year}-${String(counter.seq).padStart(4, '0')}`;
    const exists = await FeeReceipt.findOne({ receiptNumber: candidate });
    if (!exists) return candidate;
  }
  throw new Error('Could not generate unique receipt number');
}

async function generateInvoiceNumber() {
  const counterId = 'fee_invoice_seq';
  const year = new Date().getFullYear();
  for (let i = 0; i < 15; i++) {
    const counter = await Counter.findOneAndUpdate(
      { _id: counterId },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    const candidate = `${year}-NIICT-${String(counter.seq).padStart(5, '0')}`;
    const exists = await FeeInvoice.findOne({ invoiceNumber: candidate });
    if (!exists) return candidate;
  }
  throw new Error('Could not generate unique invoice number');
}

async function getOrCreateFeeSettings() {
  return FeeSetting.findOneAndUpdate(
    { key: 'default' },
    {
      $setOnInsert: {
        key: 'default',
        autoGenerateOnMonthStart: true,
        monthlyDueDay: 10
      }
    },
    { upsert: true, new: true }
  );
}

/**
 * Sync an invoice payment (full or partial) + optional extra item discounts onto StudentFee
 * sequentially across items so multi-category invoices never over-allocate a single head.
 */
function syncInvoiceSettlementToStudentFee({
  studentFee,
  invoice,
  paidBefore,
  payAmt,
  appliedItemDiscounts = [],
  markBooksIssued = false,
  validPayDate
}) {
  if (!studentFee) return;

  const discountByIdx = new Map();
  for (const d of appliedItemDiscounts) {
    discountByIdx.set(d.itemIndex, (discountByIdx.get(d.itemIndex) || 0) + (Number(d.discount) || 0));
  }

  let skipPaid = Math.max(0, Number(paidBefore) || 0);
  let remPay = Math.max(0, Number(payAmt) || 0);
  const items = invoice.items || [];

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const netAmt = Math.max(0, (Number(it.amount) || 0) - (Number(it.discount) || 0));
    const newlyAddedDisc = discountByIdx.get(idx) || 0;

    // Portion of prior payments consumed by this item
    const priorForThis = Math.min(skipPaid, netAmt + newlyAddedDisc);
    skipPaid -= priorForThis;

    const remainingPayCapacity = Math.max(0, netAmt - priorForThis);
    const allocPay = Math.min(remPay, remainingPayCapacity);
    remPay -= allocPay;

    if (allocPay <= 0 && newlyAddedDisc <= 0) continue;

    if (it.category === 'admission') {
      studentFee.admissionFee.paid += allocPay;
      studentFee.admissionFee.discount += newlyAddedDisc;
      const settled = studentFee.admissionFee.paid + studentFee.admissionFee.discount;
      if (settled > studentFee.admissionFee.total) {
        studentFee.admissionFee.total = settled;
      }
      if (allocPay > 0) studentFee.admissionFee.paidDate = validPayDate;
    } else if (it.category === 'book') {
      studentFee.bookFee.paid += allocPay;
      studentFee.bookFee.discount += newlyAddedDisc;
      const settled = studentFee.bookFee.paid + studentFee.bookFee.discount;
      if (settled > studentFee.bookFee.total) {
        studentFee.bookFee.total = settled;
      }
      if (allocPay > 0) studentFee.bookFee.paidDate = validPayDate;
      if (markBooksIssued && allocPay > 0) {
        studentFee.bookFee.booksIssued = true;
        studentFee.bookFee.booksIssuedDate = validPayDate;
      }
    } else if (it.category === 'monthly') {
      const mLbl = (
        it.monthLabel ||
        invoice.billingMonth ||
        `${MONTH_NAMES[validPayDate.getMonth()]} ${validPayDate.getFullYear()}`
      ).trim();
      let inst = (studentFee.monthlyInstallments || []).find(
        (m) => (m.monthLabel || '').toLowerCase() === mLbl.toLowerCase()
      );
      if (!inst) {
        const nextIdx =
          (studentFee.monthlyInstallments || []).reduce((mx, m) => Math.max(mx, m.monthIndex || 0), 0) + 1;
        studentFee.monthlyInstallments.push({
          monthIndex: nextIdx,
          monthLabel: mLbl,
          dueDate: invoice.dueDate || validPayDate,
          dueAmount: Math.max(Number(it.amount) || 0, allocPay + (Number(it.discount) || 0)),
          paidAmount: 0,
          discount: 0,
          status: 'unpaid',
          paidDate: null
        });
        inst = studentFee.monthlyInstallments[studentFee.monthlyInstallments.length - 1];
        studentFee.durationMonths = studentFee.monthlyInstallments.length;
      }
      inst.paidAmount += allocPay;
      inst.discount += newlyAddedDisc;
      if (inst.paidAmount + inst.discount > inst.dueAmount) {
        inst.dueAmount = inst.paidAmount + inst.discount;
      }
      if (allocPay > 0) inst.paidDate = validPayDate;
    }
  }
}

/**
 * Split one invoice's paidAmount FIFO across its items so mixed-month invoices classify accurately.
 */
function splitInvoiceAcrossMonths(inv, targetKey) {
  const invMonthInfo = parseMonthYear(inv.billingMonth, inv.dueDate);
  const invMonthKey = invMonthInfo ? invMonthInfo.key : targetKey;
  const invMonthLabel = inv.billingMonth || (invMonthInfo ? invMonthInfo.label : '');

  const items = Array.isArray(inv.items) && inv.items.length > 0
    ? inv.items
    : [{ category: 'other', label: 'Fee', monthLabel: invMonthLabel, amount: inv.totalAmount || 0, discount: 0 }];

  const annotated = items.map((it, idx) => {
    const itInfo = parseMonthYear(it.monthLabel);
    const mKey = itInfo ? itInfo.key : invMonthKey;
    const mLabel = itInfo ? itInfo.label : (it.monthLabel || invMonthLabel);
    const netAmt = Math.max(0, (Number(it.amount) || 0) - (Number(it.discount) || 0));
    return {
      idx,
      category: it.category || 'other',
      label: it.label || 'Fee',
      monthKey: mKey,
      monthLabel: mLabel,
      netAmt
    };
  });

  // Sort chronologically to mirror FIFO settlement if an invoice contains multiple months
  const sorted = annotated.slice().sort((a, b) => a.monthKey - b.monthKey || a.idx - b.idx);
  let remPaid = Math.max(0, Number(inv.paidAmount) || 0);

  for (const s of sorted) {
    const allocPaid = Math.min(remPaid, s.netAmt);
    remPaid -= allocPaid;
    s.paidAmt = allocPaid;
    s.remAmt = Math.max(0, s.netAmt - allocPaid);
  }

  return { invMonthInfo, invMonthKey, invMonthLabel, splits: sorted };
}

/**
 * Compute comprehensive Student-wise Monthly Due Register for a given month.
 */
async function computeMonthlyDueReport({
  targetMonthStr = '',
  course = 'All',
  statusFilter = 'All',
  search = ''
} = {}) {
  const targetInfo = parseMonthYear(targetMonthStr) || getCurrentMonthInfo();
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  const [allStudents, allInvoices, settings] = await Promise.all([
    StudentFee.find().sort({ createdAt: -1 }).lean(),
    FeeInvoice.find({ status: { $ne: 'cancelled' } }).sort({ dueDate: 1, createdAt: 1 }).lean(),
    getOrCreateFeeSettings()
  ]);

  const invoicesByStudent = new Map();
  for (const inv of allInvoices) {
    const key = String(inv.studentFeeId);
    if (!invoicesByStudent.has(key)) invoicesByStudent.set(key, []);
    invoicesByStudent.get(key).push(inv);
  }

  const courseSet = new Set();
  const evaluatedRows = [];

  for (const s of allStudents) {
    if (s.courseName) courseSet.add(s.courseName);

    const billingStatus = s.billingStatus || 'active';
    const sInvoices = (invoicesByStudent.get(String(s._id)) || []).slice().sort((a, b) => {
      const aK = parseMonthYear(a.billingMonth, a.dueDate)?.key || 0;
      const bK = parseMonthYear(b.billingMonth, b.dueDate)?.key || 0;
      if (aK !== bK) return aK - bK;
      const aD = new Date(a.dueDate || a.createdAt).getTime();
      const bD = new Date(b.dueDate || b.createdAt).getTime();
      return aD - bD;
    });

    const invoicedCategories = new Set();
    const invoicedMonthKeys = new Set();
    const coveredMonthlyKeys = new Set();

    let previousDue = 0;
    let currentMonthBilled = 0;
    let currentMonthPaid = 0;
    let currentMonthDue = 0;
    let futureDue = 0;
    let overdueAmount = 0;

    const previousBreakdown = [];
    const currentBreakdown = [];
    const futureBreakdown = [];
    const openInvoices = [];

    for (const inv of sInvoices) {
      const { invMonthKey, splits } = splitInvoiceAcrossMonths(inv, targetInfo.key);
      invoicedMonthKeys.add(invMonthKey);

      for (const it of inv.items || []) {
        if (it.category === 'admission' || it.category === 'book') {
          invoicedCategories.add(it.category);
        }
        const itInfo = parseMonthYear(it.monthLabel);
        if (itInfo) {
          invoicedMonthKeys.add(itInfo.key);
          if (it.category === 'monthly') coveredMonthlyKeys.add(itInfo.key);
        } else if (it.category === 'monthly' && invMonthKey) {
          coveredMonthlyKeys.add(invMonthKey);
        }
      }

      const dueDt = inv.dueDate ? new Date(inv.dueDate) : null;
      const isOverdue =
        inv.status !== 'paid' &&
        (inv.balanceAmount || 0) > 0 &&
        dueDt &&
        !isNaN(dueDt.getTime()) &&
        dueDt < startOfToday;

      if ((inv.balanceAmount || 0) > 0) {
        if (isOverdue) overdueAmount += inv.balanceAmount;
        openInvoices.push({
          _id: inv._id,
          invoiceNumber: inv.invoiceNumber,
          billingMonth: inv.billingMonth,
          monthKey: invMonthKey,
          dueDate: inv.dueDate,
          totalAmount: inv.totalAmount || 0,
          paidAmount: inv.paidAmount || 0,
          balanceAmount: inv.balanceAmount || 0,
          status: inv.status,
          isOverdue,
          items: inv.items || []
        });
      }

      for (const sp of splits) {
        if (sp.monthKey === targetInfo.key) {
          currentMonthBilled += sp.netAmt;
          currentMonthPaid += sp.paidAmt;
        }
        if (sp.remAmt <= 0) continue;

        const entry = {
          source: 'invoice',
          invoiceId: inv._id,
          invoiceNumber: inv.invoiceNumber,
          category: sp.category,
          monthKey: sp.monthKey,
          monthLabel: sp.monthLabel,
          label: sp.label,
          balance: sp.remAmt,
          dueDate: inv.dueDate,
          isOverdue: Boolean(isOverdue || sp.monthKey < targetInfo.key),
          status: inv.status
        };

        if (sp.monthKey < targetInfo.key) {
          previousDue += sp.remAmt;
          previousBreakdown.push(entry);
        } else if (sp.monthKey === targetInfo.key) {
          currentMonthDue += sp.remAmt;
          currentBreakdown.push(entry);
        } else {
          futureDue += sp.remAmt;
          futureBreakdown.push(entry);
        }
      }
    }

    // Check un-invoiced StudentFee ledger heads without double-counting
    const admMonthInfo = parseMonthYear(null, s.admissionDate) || targetInfo;
    const unbilledItems = [];

    if (!invoicedCategories.has('admission')) {
      const admNet = Math.max(0, (Number(s.admissionFee?.total) || 0) - (Number(s.admissionFee?.discount) || 0));
      const admPaid = Math.max(0, Number(s.admissionFee?.paid) || 0);
      const admRem = Math.max(0, admNet - admPaid);
      if (admMonthInfo.key === targetInfo.key) {
        currentMonthBilled += admNet;
        currentMonthPaid += admPaid;
      }
      if (admRem > 0) {
        const entry = {
          source: 'ledger_head',
          category: 'admission',
          monthKey: admMonthInfo.key,
          monthLabel: admMonthInfo.label,
          label: 'Admission Fee (Unbilled)',
          balance: admRem,
          isOverdue: admMonthInfo.key < targetInfo.key
        };
        unbilledItems.push(entry);
        if (admMonthInfo.key < targetInfo.key) {
          previousDue += admRem;
          previousBreakdown.push(entry);
        } else if (admMonthInfo.key === targetInfo.key) {
          currentMonthDue += admRem;
          currentBreakdown.push(entry);
        } else {
          futureDue += admRem;
          futureBreakdown.push(entry);
        }
      }
    }

    if (!invoicedCategories.has('book')) {
      const bkNet = Math.max(0, (Number(s.bookFee?.total) || 0) - (Number(s.bookFee?.discount) || 0));
      const bkPaid = Math.max(0, Number(s.bookFee?.paid) || 0);
      const bkRem = Math.max(0, bkNet - bkPaid);
      if (admMonthInfo.key === targetInfo.key) {
        currentMonthBilled += bkNet;
        currentMonthPaid += bkPaid;
      }
      if (bkRem > 0) {
        const entry = {
          source: 'ledger_head',
          category: 'book',
          monthKey: admMonthInfo.key,
          monthLabel: admMonthInfo.label,
          label: 'Book & Kit Fee (Unbilled)',
          balance: bkRem,
          isOverdue: admMonthInfo.key < targetInfo.key
        };
        unbilledItems.push(entry);
        if (admMonthInfo.key < targetInfo.key) {
          previousDue += bkRem;
          previousBreakdown.push(entry);
        } else if (admMonthInfo.key === targetInfo.key) {
          currentMonthDue += bkRem;
          currentBreakdown.push(entry);
        } else {
          futureDue += bkRem;
          futureBreakdown.push(entry);
        }
      }
    }

    for (const inst of s.monthlyInstallments || []) {
      const instInfo = parseMonthYear(inst.monthLabel, inst.dueDate);
      if (!instInfo) continue;

      const instPaid = Math.max(0, Number(inst.paidAmount) || 0);
      if (instPaid > 0 || inst.status === 'paid') {
        coveredMonthlyKeys.add(instInfo.key);
      }

      if (invoicedMonthKeys.has(instInfo.key)) continue;

      const instNet = Math.max(0, (Number(inst.dueAmount) || 0) - (Number(inst.discount) || 0));
      const instRem = Math.max(0, instNet - instPaid);

      if (instInfo.key === targetInfo.key) {
        currentMonthBilled += instNet;
        currentMonthPaid += instPaid;
      }

      if (instRem > 0 && instInfo.key <= targetInfo.key) {
        const entry = {
          source: 'ledger_installment',
          category: 'monthly',
          monthIndex: inst.monthIndex,
          monthKey: instInfo.key,
          monthLabel: instInfo.label,
          label: `Monthly Fee - ${instInfo.label} (Unbilled)`,
          balance: instRem,
          isOverdue: instInfo.key < targetInfo.key
        };
        unbilledItems.push(entry);
        if (instInfo.key < targetInfo.key) {
          previousDue += instRem;
          previousBreakdown.push(entry);
        } else if (instInfo.key === targetInfo.key) {
          currentMonthDue += instRem;
          currentBreakdown.push(entry);
        }
      }
    }

    // Aggregate previousBreakdown by monthLabel for clean UI chips
    const prevMonthMap = new Map();
    for (const p of previousBreakdown) {
      const lbl = p.monthLabel || 'Prior Due';
      if (!prevMonthMap.has(lbl)) {
        prevMonthMap.set(lbl, { monthLabel: lbl, monthKey: p.monthKey || 0, amount: 0, labels: [] });
      }
      const grp = prevMonthMap.get(lbl);
      grp.amount += p.balance;
      if (p.label && !grp.labels.includes(p.label)) grp.labels.push(p.label);
    }
    const previousMonthsSummary = Array.from(prevMonthMap.values()).sort((a, b) => a.monthKey - b.monthKey);

    const totalDue = previousDue + currentMonthDue;
    const overallTotalDue = totalDue + futureDue;

    const monthsElapsed = s.admissionDate ? monthsBetween(new Date(s.admissionDate), targetInfo) : 0;
    const durMonths = Number(s.durationMonths) || 1;
    const durationCompleted = durMonths > 1 && coveredMonthlyKeys.size >= durMonths && monthsElapsed >= durMonths;

    const hasCurrentMonthEntry =
      invoicedMonthKeys.has(targetInfo.key) ||
      (s.monthlyInstallments || []).some((m) => {
        const mi = parseMonthYear(m.monthLabel, m.dueDate);
        return mi && mi.key === targetInfo.key && ((m.paidAmount || 0) > 0 || m.status === 'paid');
      });

    const canBillCurrentMonth =
      billingStatus === 'active' &&
      (Number(s.monthlyFeeAmount) || 0) > 0 &&
      admMonthInfo.key <= targetInfo.key &&
      !hasCurrentMonthEntry &&
      !durationCompleted;

    // Exclude inactive students who owe zero and weren't billed in target month
    if (billingStatus !== 'active' && overallTotalDue === 0 && currentMonthBilled === 0) {
      continue;
    }

    let dueCategory = 'clear';
    if (previousDue > 0 && currentMonthDue > 0) dueCategory = 'defaulter';
    else if (previousDue > 0) dueCategory = 'arrears_only';
    else if (currentMonthDue > 0) dueCategory = 'current_due';

    let currentMonthStatus = 'not_billed';
    if (currentMonthDue > 0 && currentMonthPaid > 0) currentMonthStatus = 'partial';
    else if (currentMonthDue > 0) currentMonthStatus = 'pending';
    else if (currentMonthBilled > 0 && currentMonthDue === 0) currentMonthStatus = 'paid';
    else if (hasCurrentMonthEntry) currentMonthStatus = 'paid';
    else if (durationCompleted) currentMonthStatus = 'course_done';

    evaluatedRows.push({
      studentFeeId: s._id,
      rollNumber: s.rollNumber,
      studentName: s.studentName,
      fatherName: s.fatherName || '',
      phone: s.phone || '',
      courseName: s.courseName,
      shortCode: s.shortCode || '',
      batchTiming: s.batchTiming || '',
      admissionDate: s.admissionDate,
      durationMonths: durMonths,
      monthlyFeeAmount: Number(s.monthlyFeeAmount) || 0,
      billingStatus,
      durationCompleted,
      canBillCurrentMonth,
      currentMonthStatus,
      dueCategory,
      previousDue,
      previousMonthsSummary,
      previousBreakdown,
      currentMonthBilled,
      currentMonthPaid,
      currentMonthDue,
      currentBreakdown,
      totalDue,
      futureDue,
      futureBreakdown,
      overallTotalDue,
      overdueAmount,
      openInvoices,
      unbilledItems
    });
  }

  // Sort: urgent defaulters (highest previous + total due) first, then current due, then clear
  evaluatedRows.sort((a, b) => {
    const rank = { defaulter: 0, arrears_only: 1, current_due: 2, clear: 3 };
    const rDiff = (rank[a.dueCategory] ?? 9) - (rank[b.dueCategory] ?? 9);
    if (rDiff !== 0) return rDiff;
    if (b.totalDue !== a.totalDue) return b.totalDue - a.totalDue;
    return (a.studentName || '').localeCompare(b.studentName || '');
  });

  // Compute global institute summary before filtering
  const summary = {
    targetMonth: targetInfo.label,
    totalStudents: evaluatedRows.length,
    studentsWithDue: 0,
    defaulterCount: 0,
    bothMonthsDueCount: 0,
    currentOnlyCount: 0,
    clearCount: 0,
    pendingBillingCount: 0,
    totalPreviousDue: 0,
    totalCurrentMonthBilled: 0,
    totalCurrentMonthCollected: 0,
    totalCurrentMonthDue: 0,
    grandTotalDue: 0,
    totalFutureDue: 0
  };

  for (const row of evaluatedRows) {
    if (row.totalDue > 0) summary.studentsWithDue += 1;
    if (row.previousDue > 0) summary.defaulterCount += 1;
    if (row.dueCategory === 'defaulter') summary.bothMonthsDueCount += 1;
    if (row.dueCategory === 'current_due') summary.currentOnlyCount += 1;
    if (row.totalDue === 0) summary.clearCount += 1;
    if (row.canBillCurrentMonth) summary.pendingBillingCount += 1;
    summary.totalPreviousDue += row.previousDue;
    summary.totalCurrentMonthBilled += row.currentMonthBilled;
    summary.totalCurrentMonthCollected += row.currentMonthPaid;
    summary.totalCurrentMonthDue += row.currentMonthDue;
    summary.grandTotalDue += row.totalDue;
    summary.totalFutureDue += row.futureDue;
  }

  // Apply optional filters
  const q = String(search || '').trim().toLowerCase();
  const filteredRows = evaluatedRows.filter((row) => {
    if (course && course !== 'All' && row.courseName !== course) return false;
    if (statusFilter && statusFilter !== 'All') {
      if (statusFilter === 'due_only' && row.totalDue <= 0) return false;
      else if (statusFilter === 'defaulter' && row.previousDue <= 0) return false;
      else if (statusFilter === 'both_due' && row.dueCategory !== 'defaulter') return false;
      else if (statusFilter === 'arrears_only' && row.dueCategory !== 'arrears_only') return false;
      else if (statusFilter === 'current_due' && row.dueCategory !== 'current_due') return false;
      else if (statusFilter === 'clear' && row.totalDue > 0) return false;
      else if (statusFilter === 'not_billed' && !row.canBillCurrentMonth) return false;
    }
    if (q) {
      const hit =
        (row.rollNumber || '').toLowerCase().includes(q) ||
        (row.studentName || '').toLowerCase().includes(q) ||
        (row.fatherName || '').toLowerCase().includes(q) ||
        (row.phone || '').toLowerCase().includes(q) ||
        (row.courseName || '').toLowerCase().includes(q);
      if (!hit) return false;
    }
    return true;
  });

  return {
    targetMonth: targetInfo.label,
    targetMonthKey: targetInfo.key,
    settings: {
      autoGenerateOnMonthStart: settings.autoGenerateOnMonthStart !== false,
      monthlyDueDay: settings.monthlyDueDay || 10,
      lastAutoBilledMonth: settings.lastAutoBilledMonth || '',
      lastAutoRunAt: settings.lastAutoRunAt || null,
      lastAutoCreatedCount: settings.lastAutoCreatedCount || 0
    },
    summary,
    distinctCourses: Array.from(courseSet).sort(),
    students: filteredRows
  };
}

/**
 * Generate monthly tuition invoices for eligible active students for a target month.
 */
async function generateMonthlyBillsForMonth({
  targetMonthStr = '',
  dueDay = null,
  courseName = 'All',
  studentFeeIds = null,
  includeDurationCompleted = false,
  isAutoTrigger = false
} = {}) {
  const targetInfo = parseMonthYear(targetMonthStr) || getCurrentMonthInfo();
  const settings = await getOrCreateFeeSettings();
  const effectiveDueDay = dueDay !== null && dueDay !== undefined ? Number(dueDay) || 10 : settings.monthlyDueDay || 10;
  const dueDate = buildMonthlyDueDate(targetInfo, effectiveDueDay);

  const query = {};
  if (Array.isArray(studentFeeIds) && studentFeeIds.length > 0) {
    query._id = { $in: studentFeeIds };
  } else if (courseName && courseName !== 'All') {
    query.courseName = courseName;
  }

  const targetStudents = await StudentFee.find(query).lean();
  if (targetStudents.length === 0) {
    return {
      targetMonth: targetInfo.label,
      dueDate,
      createdCount: 0,
      skippedCount: 0,
      durationCompletedCount: 0,
      invoices: []
    };
  }

  const ids = targetStudents.map((s) => s._id);
  const existingInvoices = await FeeInvoice.find({
    studentFeeId: { $in: ids },
    status: { $ne: 'cancelled' }
  }).lean();

  const invoicesByStudent = new Map();
  for (const inv of existingInvoices) {
    const key = String(inv.studentFeeId);
    if (!invoicesByStudent.has(key)) invoicesByStudent.set(key, []);
    invoicesByStudent.get(key).push(inv);
  }

  const createdInvoices = [];
  let skippedCount = 0;
  let durationCompletedCount = 0;

  for (const s of targetStudents) {
    const billingStatus = s.billingStatus || 'active';
    const monAmt = Math.max(0, Number(s.monthlyFeeAmount) || 0);
    if (billingStatus !== 'active' || monAmt <= 0) {
      skippedCount += 1;
      continue;
    }

    const admMonthInfo = parseMonthYear(null, s.admissionDate) || targetInfo;
    if (admMonthInfo.key > targetInfo.key) {
      skippedCount += 1;
      continue;
    }

    const sInvoices = invoicesByStudent.get(String(s._id)) || [];
    const coveredKeys = new Set();

    for (const inv of sInvoices) {
      const mInfo = parseMonthYear(inv.billingMonth, inv.dueDate);
      if (mInfo && (inv.items || []).some((it) => it.category === 'monthly')) {
        coveredKeys.add(mInfo.key);
      }
      for (const it of inv.items || []) {
        const itInfo = parseMonthYear(it.monthLabel);
        if (itInfo && it.category === 'monthly') {
          coveredKeys.add(itInfo.key);
        }
      }
    }

    for (const inst of s.monthlyInstallments || []) {
      const instInfo = parseMonthYear(inst.monthLabel, inst.dueDate);
      if (!instInfo) continue;
      const isSettled = (inst.paidAmount || 0) > 0 || inst.status === 'paid';
      if (isSettled) {
        coveredKeys.add(instInfo.key);
      }
    }

    const durMonths = Math.max(1, Number(s.durationMonths) || 1);
    const totalMonthsSpan = Math.max(0, monthsBetween(new Date(admMonthInfo.year, admMonthInfo.monthIndex, 1), targetInfo));

    // Build all pending/unbilled months from admission month up to targetInfo (within course duration unless overridden)
    const monthsToBill = [];
    for (let offset = 0; offset <= totalMonthsSpan; offset++) {
      const mInfo = makeMonthInfo(admMonthInfo.year, admMonthInfo.monthIndex + offset);
      if (mInfo.key > targetInfo.key) break;
      if (!includeDurationCompleted && coveredKeys.size + monthsToBill.length >= durMonths) {
        break;
      }
      if (!coveredKeys.has(mInfo.key)) {
        monthsToBill.push(mInfo);
      }
    }

    if (monthsToBill.length === 0) {
      const elapsed = s.admissionDate ? monthsBetween(new Date(s.admissionDate), targetInfo) : 0;
      if (durMonths > 1 && coveredKeys.size >= durMonths && elapsed >= durMonths && !includeDurationCompleted) {
        durationCompletedCount += 1;
      }
      skippedCount += 1;
      continue;
    }

    for (const mInfo of monthsToBill) {
      const mDueDate = buildMonthlyDueDate(mInfo, effectiveDueDay);
      const matchedInst = (s.monthlyInstallments || []).find((inst) => {
        const instInfo = parseMonthYear(inst.monthLabel, inst.dueDate);
        return instInfo && instInfo.key === mInfo.key;
      });
      const instAmt = matchedInst ? (Number(matchedInst.dueAmount) || monAmt) : monAmt;
      const instDisc = matchedInst ? Math.min(instAmt, Math.max(0, Number(matchedInst.discount) || 0)) : 0;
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
        billingMonth: mInfo.label,
        dueDate: mDueDate,
        items: [
          {
            category: 'monthly',
            label: `Monthly Tuition Fee - ${mInfo.label}`,
            monthLabel: mInfo.label,
            amount: instAmt,
            discount: instDisc
          }
        ],
        notes: isAutoTrigger
          ? `Auto-generated Start-of-Month Fee (${mInfo.label})`
          : `Monthly Due List Billing (${mInfo.label})`,
        payments: []
      });
      createdInvoices.push(inv);
    }
  }

  return {
    targetMonth: targetInfo.label,
    dueDate,
    createdCount: createdInvoices.length,
    skippedCount,
    durationCompletedCount,
    invoices: createdInvoices
  };
}

/**
 * Idempotent Start-of-Month Auto-Generator: runs cleanly once per calendar month
 * when enabled in FeeSetting, even across server restarts or cold starts.
 */
async function ensureCurrentMonthAutoBilled() {
  if (mongoose.connection.readyState !== 1) return null;
  const settings = await getOrCreateFeeSettings();
  if (!settings.autoGenerateOnMonthStart) return null;

  const curInfo = getCurrentMonthInfo();
  const lockId = `auto_billed_${curInfo.year}_${String(curInfo.monthIndex + 1).padStart(2, '0')}`;

  const existingLock = await Counter.findOneAndUpdate(
    { _id: lockId },
    { $setOnInsert: { seq: Date.now() } },
    { upsert: true, new: false }
  );

  // If existingLock is non-null, another process/request already ran this month's auto-billing
  if (existingLock) return null;

  try {
    const result = await generateMonthlyBillsForMonth({
      targetMonthStr: curInfo.label,
      dueDay: settings.monthlyDueDay || 10,
      isAutoTrigger: true
    });
    settings.lastAutoBilledMonth = curInfo.label;
    settings.lastAutoRunAt = new Date();
    settings.lastAutoCreatedCount = result.createdCount;
    await settings.save();
    return result;
  } catch (err) {
    // Release lock on failure so a subsequent request can retry cleanly
    await Counter.deleteOne({ _id: lockId }).catch(() => {});
    console.error('Auto month-start billing error:', err.message);
    return null;
  }
}

/**
 * FIFO Combined Payment Collection across open FeeInvoices (oldest first) + unbilled ledger items,
 * issuing ONE single consolidated FeeReceipt.
 */
async function collectCombinedStudentDues({
  studentFee,
  amount = 0,
  discount = 0,
  upToMonth = '',
  includeFuture = false,
  paymentMode = 'Cash',
  transactionRef = '',
  paymentDate = null,
  collectedBy = 'Admin Office',
  remarks = '',
  markBooksIssued = true
}) {
  const payAmt = Math.max(0, Number(amount) || 0);
  const discAmt = Math.max(0, Number(discount) || 0);

  if (payAmt + discAmt <= 0) {
    throw { status: 400, message: 'Payment amount or discount must be greater than ₹0' };
  }

  const upToInfo = upToMonth ? parseMonthYear(upToMonth) : null;
  const payDateObj = paymentDate ? new Date(paymentDate) : new Date();
  const validPayDate = isNaN(payDateObj.getTime()) ? new Date() : payDateObj;

  // 1. Fetch open invoices sorted chronologically oldest first (FIFO)
  const allNonCancelledInvoices = await FeeInvoice.find({
    studentFeeId: studentFee._id,
    status: { $ne: 'cancelled' }
  });

  const openInvoices = allNonCancelledInvoices
    .filter((inv) => (inv.balanceAmount || 0) > 0)
    .sort((a, b) => {
      const aK = parseMonthYear(a.billingMonth, a.dueDate)?.key || 0;
      const bK = parseMonthYear(b.billingMonth, b.dueDate)?.key || 0;
      if (aK !== bK) return aK - bK;
      const aD = new Date(a.dueDate || a.createdAt).getTime();
      const bD = new Date(b.dueDate || b.createdAt).getTime();
      if (aD !== bD) return aD - bD;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

  const eligibleInvoices = openInvoices.filter((inv) => {
    if (includeFuture || !upToInfo) return true;
    const invKey = parseMonthYear(inv.billingMonth, inv.dueDate)?.key || 0;
    return invKey <= upToInfo.key;
  });

  // 2. Also identify un-invoiced StudentFee ledger dues up to upToInfo (preventing double counting)
  const invoicedCategories = new Set();
  const invoicedMonthKeys = new Set();
  for (const inv of allNonCancelledInvoices) {
    const mInfo = parseMonthYear(inv.billingMonth, inv.dueDate);
    if (mInfo) invoicedMonthKeys.add(mInfo.key);
    for (const it of inv.items || []) {
      if (it.category === 'admission' || it.category === 'book') invoicedCategories.add(it.category);
      const itInfo = parseMonthYear(it.monthLabel);
      if (itInfo) invoicedMonthKeys.add(itInfo.key);
    }
  }

  const admRem = !invoicedCategories.has('admission')
    ? Math.max(0, (studentFee.admissionFee?.total || 0) - (studentFee.admissionFee?.discount || 0) - (studentFee.admissionFee?.paid || 0))
    : 0;
  const bookRem = !invoicedCategories.has('book')
    ? Math.max(0, (studentFee.bookFee?.total || 0) - (studentFee.bookFee?.discount || 0) - (studentFee.bookFee?.paid || 0))
    : 0;

  const eligibleUnbilledMonths = (studentFee.monthlyInstallments || [])
    .filter((inst) => {
      const info = parseMonthYear(inst.monthLabel, inst.dueDate);
      if (!info) return false;
      if (invoicedMonthKeys.has(info.key)) return false;
      if (!includeFuture && upToInfo && info.key > upToInfo.key) return false;
      const rem = Math.max(0, (inst.dueAmount || 0) - (inst.discount || 0) - (inst.paidAmount || 0));
      return rem > 0;
    })
    .sort((a, b) => (a.monthIndex || 0) - (b.monthIndex || 0));

  const invoiceDueSum = eligibleInvoices.reduce((s, inv) => s + (inv.balanceAmount || 0), 0);
  const unbilledDueSum =
    admRem +
    bookRem +
    eligibleUnbilledMonths.reduce(
      (s, m) => s + Math.max(0, (m.dueAmount || 0) - (m.discount || 0) - (m.paidAmount || 0)),
      0
    );
  const totalEligibleDue = invoiceDueSum + unbilledDueSum;

  if (totalEligibleDue <= 0) {
    throw { status: 400, message: 'No pending dues found for this student in the selected period' };
  }
  if (payAmt + discAmt > totalEligibleDue) {
    throw {
      status: 400,
      message: `Amount + discount (₹${payAmt + discAmt}) exceeds total pending due (₹${totalEligibleDue})`
    };
  }

  const receiptId = new mongoose.Types.ObjectId();
  const receiptNumber = await generateReceiptNumber();

  let remPay = payAmt;
  let remDisc = discAmt;
  const receiptItems = [];
  const invoiceAllocations = [];

  // 3A. Allocate FIFO across open FeeInvoices (oldest first)
  for (const inv of eligibleInvoices) {
    if (remPay <= 0 && remDisc <= 0) break;

    const origBalance = inv.balanceAmount || 0;
    const origPaid = inv.paidAmount || 0;

    // Apply discount first onto eligible items (without exceeding item net amount)
    let invDisc = 0;
    const appliedItemDiscounts = [];
    if (remDisc > 0) {
      let targetDiscForInv = Math.min(remDisc, origBalance);
      for (let i = 0; i < (inv.items || []).length && targetDiscForInv > 0; i++) {
        const it = inv.items[i];
        const room = Math.max(0, (Number(it.amount) || 0) - (Number(it.discount) || 0));
        const applyD = Math.min(targetDiscForInv, room);
        if (applyD > 0) {
          it.discount = (Number(it.discount) || 0) + applyD;
          invDisc += applyD;
          targetDiscForInv -= applyD;
          appliedItemDiscounts.push({ itemIndex: i, discount: applyD });
        }
      }
      remDisc -= invDisc;
    }

    const balAfterDisc = Math.max(0, origBalance - invDisc);
    const invPay = Math.min(remPay, balAfterDisc);
    remPay -= invPay;

    if (invPay <= 0 && invDisc <= 0) continue;

    const remainingAfter = Math.max(0, balAfterDisc - invPay);
    const willSettle = remainingAfter === 0;
    const isCleanFullSingle = origPaid === 0 && willSettle;

    if (isCleanFullSingle) {
      for (let i = 0; i < (inv.items || []).length; i++) {
        const it = inv.items[i];
        const net = Math.max(0, (Number(it.amount) || 0) - (Number(it.discount) || 0));
        const newDiscObj = appliedItemDiscounts.find((d) => d.itemIndex === i);
        receiptItems.push({
          category: it.category,
          label: `${it.label} (${inv.invoiceNumber})`,
          monthLabel: it.monthLabel || inv.billingMonth || '',
          amount: net,
          discount: newDiscObj ? newDiscObj.discount : 0
        });
      }
    } else {
      const joined = (inv.items || []).map((i) => i.label).join(' + ');
      receiptItems.push({
        category: inv.items[0]?.category || 'monthly',
        label: `${joined} (${inv.invoiceNumber} - ${willSettle ? 'Final Settlement' : `Partial, ₹${remainingAfter} left`})`,
        monthLabel: inv.billingMonth || inv.items[0]?.monthLabel || '',
        amount: invPay,
        discount: invDisc
      });
    }

    syncInvoiceSettlementToStudentFee({
      studentFee,
      invoice: inv,
      paidBefore: origPaid,
      payAmt: invPay,
      appliedItemDiscounts,
      markBooksIssued,
      validPayDate
    });

    if (invPay > 0) {
      inv.payments.push({
        receiptId,
        receiptNumber,
        amount: invPay,
        paymentMode,
        transactionRef: transactionRef || '',
        paymentDate: validPayDate,
        collectedBy: (collectedBy || 'Admin Office').trim(),
        remarks: remarks || ''
      });
    }

    await inv.save();
    invoiceAllocations.push({
      invoiceId: inv._id,
      invoiceNumber: inv.invoiceNumber,
      amount: invPay,
      discount: invDisc,
      itemDiscounts: appliedItemDiscounts
    });
  }

  // 3B. Settle any remaining amount onto unbilled StudentFee heads (admission -> book -> monthly)
  if ((remPay > 0 || remDisc > 0) && admRem > 0) {
    const d = Math.min(remDisc, admRem);
    remDisc -= d;
    const p = Math.min(remPay, admRem - d);
    remPay -= p;
    if (p > 0 || d > 0) {
      studentFee.admissionFee.paid += p;
      studentFee.admissionFee.discount += d;
      if (p > 0) studentFee.admissionFee.paidDate = validPayDate;
      receiptItems.push({ category: 'admission', label: 'Admission Fee', amount: p, discount: d });
    }
  }

  if ((remPay > 0 || remDisc > 0) && bookRem > 0) {
    const d = Math.min(remDisc, bookRem);
    remDisc -= d;
    const p = Math.min(remPay, bookRem - d);
    remPay -= p;
    if (p > 0 || d > 0) {
      studentFee.bookFee.paid += p;
      studentFee.bookFee.discount += d;
      if (p > 0) studentFee.bookFee.paidDate = validPayDate;
      if (markBooksIssued && p > 0) {
        studentFee.bookFee.booksIssued = true;
        studentFee.bookFee.booksIssuedDate = validPayDate;
      }
      receiptItems.push({ category: 'book', label: 'Book & Study Kit Fee', amount: p, discount: d });
    }
  }

  for (const inst of eligibleUnbilledMonths) {
    if (remPay <= 0 && remDisc <= 0) break;
    const rem = Math.max(0, (inst.dueAmount || 0) - (inst.discount || 0) - (inst.paidAmount || 0));
    const d = Math.min(remDisc, rem);
    remDisc -= d;
    const p = Math.min(remPay, rem - d);
    remPay -= p;
    if (p > 0 || d > 0) {
      inst.paidAmount += p;
      inst.discount += d;
      if (p > 0) inst.paidDate = validPayDate;
      receiptItems.push({
        category: 'monthly',
        label: `Monthly Tuition Fee - ${inst.monthLabel}`,
        monthIndex: inst.monthIndex,
        monthLabel: inst.monthLabel,
        amount: p,
        discount: d
      });
    }
  }

  await studentFee.save();

  const remainingDueAfter = Math.max(0, totalEligibleDue - (payAmt + discAmt));
  const invNumbers = invoiceAllocations.map((a) => a.invoiceNumber).filter(Boolean);

  const receipt = await FeeReceipt.create({
    _id: receiptId,
    receiptNumber,
    studentFeeId: studentFee._id,
    invoiceId: invoiceAllocations[0]?.invoiceId || null,
    invoiceNumber: invNumbers.join(', '),
    invoiceAllocations,
    rollNumber: studentFee.rollNumber,
    studentName: studentFee.studentName,
    fatherName: studentFee.fatherName || '',
    phone: studentFee.phone || '',
    courseName: studentFee.courseName,
    session: studentFee.session || '2026-2027',
    items: receiptItems,
    subtotal: payAmt + discAmt,
    discount: discAmt,
    totalAmount: payAmt,
    paymentMode,
    transactionRef: transactionRef || '',
    paymentDate: validPayDate,
    collectedBy: (collectedBy || 'Admin Office').trim(),
    remarks: remarks || (invNumbers.length > 0 ? `Combined FIFO Settlement (${invNumbers.join(', ')})` : 'Combined Fee Settlement'),
    totalPaidTillDate: studentFee.totalPaid,
    balanceAfterPayment: remainingDueAfter,
    totalCourseFeeSnapshot: studentFee.totalCourseFee,
    status: 'active'
  });

  return {
    receipt,
    studentFee,
    invoiceAllocations,
    remainingDueAfter
  };
}

module.exports = {
  MONTH_NAMES,
  parseMonthYear,
  getCurrentMonthInfo,
  buildMonthlyDueDate,
  monthsBetween,
  generateReceiptNumber,
  generateInvoiceNumber,
  getOrCreateFeeSettings,
  syncInvoiceSettlementToStudentFee,
  computeMonthlyDueReport,
  generateMonthlyBillsForMonth,
  ensureCurrentMonthAutoBilled,
  collectCombinedStudentDues
};
