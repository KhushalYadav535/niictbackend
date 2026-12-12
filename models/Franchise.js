const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const loginHistorySchema = new mongoose.Schema({
  loggedInAt: { type: Date, default: Date.now },
  ip: { type: String, default: '' },
  userAgent: { type: String, default: '' },
  identifierUsed: { type: String, default: '' }
}, { _id: false });

const walletTransactionSchema = new mongoose.Schema({
  txnId: { type: String, required: true },
  date: { type: Date, default: Date.now },
  type: { type: String, enum: ['credit', 'debit'], required: true },
  amount: { type: Number, required: true },
  description: { type: String, required: true },
  method: { type: String, default: 'Admin' },
  status: { type: String, default: 'Success' },
  createdBy: { type: String, default: 'System' }
}, { _id: false });

const incentiveTransactionSchema = new mongoose.Schema({
  incId: { type: String, required: true },
  date: { type: Date, default: Date.now },
  amount: { type: Number, required: true },
  description: { type: String, required: true },
  status: { type: String, default: 'Credited' }
}, { _id: false });

const certificateOrderSchema = new mongoose.Schema({
  orderId: { type: String, required: true },
  date: { type: Date, default: Date.now },
  studentIds: [{ type: String }],
  studentNames: [{ type: String }],
  quantity: { type: Number, required: true },
  amount: { type: Number, required: true },
  courierCharge: { type: Number, default: 0 },
  status: {
    type: String,
    enum: ['Processing', 'Printed', 'Shipped', 'Delivered'],
    default: 'Processing'
  },
  trackingNo: { type: String, default: 'Pending' },
  remarks: { type: String, default: '' }
}, { _id: false });

const franchiseSchema = new mongoose.Schema({
  instituteName: { type: String, required: true, trim: true },
  ownerName: { type: String, required: true, trim: true },
  dob: { type: Date },
  pan: { type: String, trim: true, uppercase: true },
  gst: { type: String, trim: true, uppercase: true },
  contact1: { type: String, required: true, trim: true },
  contact2: { type: String, trim: true },
  whatsapp: { type: String, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  ownerAddress: { type: String, trim: true },
  instituteAddress: { type: String, required: true, trim: true },
  pinCode: { type: String, required: true, trim: true },
  district: { type: String, required: true, trim: true },
  state: { type: String, required: true, trim: true },
  password: { type: String, required: true },

  // Franchise accreditation & approval workflow
  centerCode: { type: String, unique: true, sparse: true, trim: true, uppercase: true },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected', 'suspended'],
    default: 'pending'
  },
  registrationSource: {
    type: String,
    enum: ['self', 'admin'],
    default: 'self'
  },
  applicationDate: { type: Date, default: Date.now },
  approvedAt: { type: Date },
  approvedBy: { type: String, default: '' },
  rejectionReason: { type: String, default: '' },
  adminNotes: { type: String, default: '' },

  // Computer Institute Infrastructure details
  totalComputers: { type: Number, default: 0 },
  centerAreaSqFt: { type: Number, default: 0 },
  staffCount: { type: Number, default: 1 },
  hasInternet: { type: Boolean, default: true },
  hasProjector: { type: Boolean, default: false },

  // Center Financials, Signature & Orders
  walletBalance: { type: Number, default: 0 },
  incentiveBalance: { type: Number, default: 0 },
  signatureUrl: { type: String, default: '' },
  walletTransactions: { type: [walletTransactionSchema], default: [] },
  incentiveTransactions: { type: [incentiveTransactionSchema], default: [] },
  certificateOrders: { type: [certificateOrderSchema], default: [] },

  // Center Login & Activity Tracking
  lastLoginAt: { type: Date },
  loginCount: { type: Number, default: 0 },
  loginHistory: { type: [loginHistorySchema], default: [] }
}, {
  timestamps: true
});

franchiseSchema.pre('save', async function(next) {
  if (!this.isModified('password')) return next();
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

franchiseSchema.methods.matchPassword = async function(enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model('Franchise', franchiseSchema);
