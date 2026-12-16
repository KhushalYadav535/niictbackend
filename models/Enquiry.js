const mongoose = require('mongoose');

const enquirySchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  fatherName: {
    type: String,
    default: '',
    trim: true
  },
  phone: {
    type: String,
    required: true,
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
  enquiryDate: {
    type: Date,
    default: Date.now
  },
  followUpDate: {
    type: Date,
    default: null
  },
  remarks: {
    type: String,
    default: '',
    trim: true
  },
  status: {
    type: String,
    enum: ['pending', 'admitted', 'closed'],
    default: 'pending',
    index: true
  },
  admittedStudentFeeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'StudentFee',
    default: null
  },
  admittedRollNumber: {
    type: String,
    default: '',
    trim: true
  },
  admittedAt: {
    type: Date,
    default: null
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('Enquiry', enquirySchema);
