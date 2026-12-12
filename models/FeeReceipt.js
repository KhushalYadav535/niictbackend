const mongoose = require('mongoose');

const receiptItemSchema = new mongoose.Schema({
  category: {
    type: String,
    enum: ['admission', 'book', 'monthly', 'exam', 'lab', 'certificate', 'other'],
    required: true
  },
  label: { type: String, required: true },
  monthIndex: { type: Number, default: null },
  monthLabel: { type: String, default: null },
  amount: { type: Number, required: true, min: 0 },
  discount: { type: Number, default: 0, min: 0 }
}, { _id: false });

const feeReceiptSchema = new mongoose.Schema({
  receiptNumber: {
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
  invoiceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'FeeInvoice',
    default: null,
    index: true
  },
  invoiceNumber: { type: String, default: '', trim: true },
  invoiceAllocations: {
    type: [
      new mongoose.Schema({
        invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeInvoice', required: true },
        invoiceNumber: { type: String, default: '', trim: true },
        amount: { type: Number, default: 0, min: 0 },
        discount: { type: Number, default: 0, min: 0 },
        itemDiscounts: {
          type: [
            new mongoose.Schema({
              itemIndex: { type: Number, required: true },
              discount: { type: Number, default: 0, min: 0 }
            }, { _id: false })
          ],
          default: []
        }
      }, { _id: false })
    ],
    default: []
  },
  rollNumber: { type: String, required: true },
  studentName: { type: String, required: true },
  fatherName: { type: String, default: '' },
  phone: { type: String, default: '' },
  courseName: { type: String, required: true },
  session: { type: String, default: '2026-2027' },

  items: {
    type: [receiptItemSchema],
    validate: {
      validator: (arr) => Array.isArray(arr) && arr.length > 0,
      message: 'Receipt must contain at least one fee item'
    }
  },

  subtotal: { type: Number, required: true, min: 0 },
  discount: { type: Number, default: 0, min: 0 },
  totalAmount: { type: Number, required: true, min: 0 },

  paymentMode: {
    type: String,
    enum: ['Cash', 'Online', 'UPI', 'Bank Transfer', 'Card', 'Cheque'],
    default: 'Cash'
  },
  transactionRef: { type: String, default: '', trim: true },
  paymentDate: { type: Date, default: Date.now },
  collectedBy: { type: String, default: 'Admin Office', trim: true },
  remarks: { type: String, default: '', trim: true },

  totalPaidTillDate: { type: Number, default: 0 },
  balanceAfterPayment: { type: Number, default: 0 },
  totalCourseFeeSnapshot: { type: Number, default: 0 },

  status: {
    type: String,
    enum: ['active', 'cancelled'],
    default: 'active'
  },
  cancelledAt: { type: Date, default: null },
  cancelReason: { type: String, default: '' }
}, {
  timestamps: true
});

module.exports = mongoose.model('FeeReceipt', feeReceiptSchema);
