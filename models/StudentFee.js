const mongoose = require('mongoose');

const monthlyInstallmentSchema = new mongoose.Schema({
  monthIndex: { type: Number, required: true },
  monthLabel: { type: String, required: true },
  dueDate: { type: Date },
  dueAmount: { type: Number, required: true, min: 0, default: 0 },
  paidAmount: { type: Number, default: 0, min: 0 },
  discount: { type: Number, default: 0, min: 0 },
  status: {
    type: String,
    enum: ['unpaid', 'partial', 'paid'],
    default: 'unpaid'
  },
  paidDate: { type: Date, default: null }
}, { _id: false });

const studentFeeSchema = new mongoose.Schema({
  rollNumber: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    index: true
  },
  admissionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admission',
    default: null
  },
  coursePlanId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CourseFeePlan',
    default: null
  },
  studentName: {
    type: String,
    required: true,
    trim: true
  },
  fatherName: {
    type: String,
    default: '',
    trim: true
  },
  motherName: {
    type: String,
    default: '',
    trim: true
  },
  phone: {
    type: String,
    required: true,
    trim: true
  },
  parentPhone: {
    type: String,
    default: '',
    trim: true
  },
  email: {
    type: String,
    default: '',
    trim: true
  },
  address: {
    type: String,
    default: '',
    trim: true
  },
  courseName: {
    type: String,
    required: true,
    trim: true
  },
  shortCode: {
    type: String,
    default: '',
    trim: true
  },
  session: {
    type: String,
    default: '2026-2027',
    trim: true
  },
  batchTiming: {
    type: String,
    default: '',
    trim: true
  },
  admissionDate: {
    type: Date,
    default: Date.now
  },
  durationMonths: {
    type: Number,
    required: true,
    min: 1,
    default: 3
  },

  admissionFee: {
    total: { type: Number, required: true, min: 0, default: 0 },
    paid: { type: Number, default: 0, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: ['unpaid', 'partial', 'paid'], default: 'unpaid' },
    paidDate: { type: Date, default: null }
  },

  bookFee: {
    total: { type: Number, required: true, min: 0, default: 0 },
    paid: { type: Number, default: 0, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: ['unpaid', 'partial', 'paid'], default: 'unpaid' },
    paidDate: { type: Date, default: null },
    booksIssued: { type: Boolean, default: false },
    booksIssuedDate: { type: Date, default: null },
    booksNote: { type: String, default: '' }
  },

  monthlyFeeAmount: {
    type: Number,
    required: true,
    min: 0,
    default: 0
  },

  monthlyInstallments: [monthlyInstallmentSchema],

  totalCourseFee: { type: Number, default: 0 },
  totalDiscount: { type: Number, default: 0 },
  totalPaid: { type: Number, default: 0 },
  balanceDue: { type: Number, default: 0 },
  feeStatus: {
    type: String,
    enum: ['unpaid', 'partial', 'paid'],
    default: 'unpaid'
  },
  billingStatus: {
    type: String,
    enum: ['active', 'completed', 'dropped', 'paused'],
    default: 'active',
    index: true
  },
  dateOfBirth: { type: Date, default: null },
  religion: { type: String, default: '', trim: true },
  sex: { type: String, default: '', trim: true },
  aadhaarNumber: { type: String, default: '', trim: true },
  education: { type: String, default: '', trim: true },
  centerName: { type: String, default: 'NIICT Computer Institute Janghai', trim: true },
  photo: { type: String, default: '' },
  remarks: { type: String, default: '' }
}, {
  timestamps: true
});

function computeHeadStatus(total, paid, discount) {
  const t = Math.max(0, Number(total) || 0);
  const p = Math.max(0, Number(paid) || 0);
  const d = Math.max(0, Number(discount) || 0);
  const effectiveDue = Math.max(0, t - d);
  if (effectiveDue === 0 || p >= effectiveDue) return 'paid';
  if (p > 0) return 'partial';
  return 'unpaid';
}

studentFeeSchema.methods.recalculateTotals = function () {
  this.admissionFee.status = computeHeadStatus(
    this.admissionFee.total,
    this.admissionFee.paid,
    this.admissionFee.discount
  );
  this.bookFee.status = computeHeadStatus(
    this.bookFee.total,
    this.bookFee.paid,
    this.bookFee.discount
  );

  let monthlyTotalDue = 0;
  let monthlyTotalPaid = 0;
  let monthlyTotalDiscount = 0;

  (this.monthlyInstallments || []).forEach((inst) => {
    inst.status = computeHeadStatus(inst.dueAmount, inst.paidAmount, inst.discount);
    monthlyTotalDue += Math.max(0, Number(inst.dueAmount) || 0);
    monthlyTotalPaid += Math.max(0, Number(inst.paidAmount) || 0);
    monthlyTotalDiscount += Math.max(0, Number(inst.discount) || 0);
  });

  this.totalCourseFee =
    Math.max(0, Number(this.admissionFee.total) || 0) +
    Math.max(0, Number(this.bookFee.total) || 0) +
    monthlyTotalDue;

  this.totalDiscount =
    Math.max(0, Number(this.admissionFee.discount) || 0) +
    Math.max(0, Number(this.bookFee.discount) || 0) +
    monthlyTotalDiscount;

  this.totalPaid =
    Math.max(0, Number(this.admissionFee.paid) || 0) +
    Math.max(0, Number(this.bookFee.paid) || 0) +
    monthlyTotalPaid;

  this.balanceDue = Math.max(0, this.totalCourseFee - this.totalDiscount - this.totalPaid);

  if (this.balanceDue === 0 && (this.totalPaid > 0 || this.totalCourseFee === 0 || this.totalDiscount >= this.totalCourseFee)) {
    this.feeStatus = 'paid';
  } else if (this.totalPaid > 0) {
    this.feeStatus = 'partial';
  } else {
    this.feeStatus = 'unpaid';
  }
};

studentFeeSchema.pre('save', function (next) {
  this.recalculateTotals();
  next();
});

module.exports = mongoose.model('StudentFee', studentFeeSchema);
