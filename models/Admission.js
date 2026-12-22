const mongoose = require('mongoose');

const admissionSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true
  },
  fathersName: {
    type: String,
    required: true
  },
  mothersName: {
    type: String,
    required: true
  },
  email: {
    type: String,
    required: false,
    default: ''
  },
  phone: {
    type: String,
    required: true
  },
  parentPhone: {
    type: String,
    default: ''
  },
  course: {
    type: String,
    required: true
  },
  religion: {
    type: String,
    default: ''
  },
  sex: {
    type: String,
    default: ''
  },
  aadhaarNumber: {
    type: String,
    default: ''
  },
  centerName: {
    type: String,
    default: 'NIICT Computer Institute Janghai'
  },
  admissionFee: {
    type: Number,
    default: 0
  },
  admissionMonth: {
    type: String,
    default: ''
  },
  dateOfBirth: {
    type: Date,
    required: true
  },
  dateOfAdmission: {
    type: Date,
    required: true,
    default: Date.now
  },
  address: {
    type: String,
    required: true
  },
  education: {
    type: String,
    required: true
  },
  image: {
    type: String,
    required: false // Make image optional
  },
  applicationDate: {
    type: Date,
    default: Date.now
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected'],
    default: 'pending'
  },
  rollNumber: {
    type: String,
    required: false,
    unique: true,
    index: true
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('Admission', admissionSchema);
