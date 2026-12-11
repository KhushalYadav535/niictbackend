const mongoose = require('mongoose');

const invoiceItemSchema = new mongoose.Schema({
  category: {
    type: String,
    enum: ['admission', 'book', 'monthly', 'exam', 'lab', 'certificate', 'other'],
    default: 'other'
  },
  label: { type: String, required: true, trim: true },
  monthLabel: { type: String, default: '', trim: true },
  amount: { type: Number, required: true, min: 0 },
  discount: { type: Number, default: 0, min: 0 }
}, { _id: false });

const invoicePaymentSchema = new mongoose.Schema({
  receiptId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'FeeReceipt',
    default: null
  },
  receiptNumber: { type: String, default: '', trim: true },
  amount: { type: Number, required: true, min: 0 },
  paymentMode: {
    type: String,
    enum: ['Cash', 'Online', 'UPI', 'Bank Transfer', 'Card', 'Cheque'],
    default: 'Cash'
  },
  transactionRef: { type: String, default: '', trim: true },
  paymentDate: { type: Date, default: Date.now },
  collectedBy: { type: String, default: 'Admin Office', trim: true },
  remarks: { type: String, default: '', trim: true }
}, { _id: false });

const feeInvoiceSchema = new mongoose.Schema({
  invoiceNumber: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    index: true
  },
  studentFeeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'StudentFee',
    required: true,
    index: true
  },
  rollNumber: { type: String, required: true, trim: true },
  studentName: { type: String, required: true, trim: true },
  fatherName: { type: String, default: '', trim: true },
  phone: { type: String, default: '', trim: true },
  courseName: { type: String, required: true, trim: true },
  shortCode: { type: String, default: '', trim: true },
  batchTiming: { type: String, default: '', trim: true },
  session: { type: String, default: '2026-2027', trim: true },

  billingMonth: { type: String, default: '', trim: true, index: true },
  dueDate: { type: Date, required: true, default: Date.now, index: true },

  items: {
    type: [invoiceItemSchema],
    validate: {
      validator: (arr) => Array.isArray(arr) && arr.length > 0,
      message: 'Invoice must contain at least one fee item'
    }
  },

  subtotal: { type: Number, default: 0, min: 0 },
  discount: { type: Number, default: 0, min: 0 },
  totalAmount: { type: Number, default: 0, min: 0 },
  paidAmount: { type: Number, default: 0, min: 0 },
  balanceAmount: { type: Number, default: 0, min: 0 },

  status: {
    type: String,
    enum: ['pending', 'partial', 'paid', 'cancelled'],
    default: 'pending',
    index: true
  },

  payments: [invoicePaymentSchema],
  notes: { type: String, default: '', trim: true },
  cancelledAt: { type: Date, default: null },
  cancelReason: { type: String, default: '' }
}, {
  timestamps: true
});

feeInvoiceSchema.methods.recalculate = function () {
  let sub = 0;
  let disc = 0;
  for (const it of this.items || []) {
    const a = Math.max(0, Number(it.amount) || 0);
    const d = Math.max(0, Number(it.discount) || 0);
    sub += a;
    disc += d;
  }
  this.subtotal = sub;
  this.discount = disc;
  this.totalAmount = Math.max(0, sub - disc);

  let paid = 0;
  for (const p of this.payments || []) {
    paid += Math.max(0, Number(p.amount) || 0);
  }
  this.paidAmount = paid;
  this.balanceAmount = Math.max(0, this.totalAmount - paid);

  if (this.status !== 'cancelled') {
    if (this.totalAmount === 0 || this.paidAmount >= this.totalAmount) {
      this.status = 'paid';
      this.balanceAmount = 0;
    } else if (this.paidAmount > 0) {
      this.status = 'partial';
    } else {
      this.status = 'pending';
    }
  }
};

feeInvoiceSchema.pre('validate', function (next) {
  this.recalculate();
  next();
});

module.exports = mongoose.model('FeeInvoice', feeInvoiceSchema);
