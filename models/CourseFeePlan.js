const mongoose = require('mongoose');

const courseFeePlanSchema = new mongoose.Schema({
  courseId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Course',
    default: null
  },
  courseName: {
    type: String,
    required: true,
    trim: true,
    unique: true
  },
  shortCode: {
    type: String,
    trim: true,
    default: ''
  },
  category: {
    type: String,
    trim: true,
    default: 'Computer Course'
  },
  durationMonths: {
    type: Number,
    required: true,
    min: 1,
    default: 3
  },
  admissionFee: {
    type: Number,
    required: true,
    min: 0,
    default: 0
  },
  bookFee: {
    type: Number,
    required: true,
    min: 0,
    default: 0
  },
  certificateFee: {
    type: Number,
    min: 0,
    default: 0
  },
  monthlyFee: {
    type: Number,
    required: true,
    min: 0,
    default: 0
  },
  description: {
    type: String,
    default: ''
  },
  isActive: {
    type: Boolean,
    default: true
  }
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

courseFeePlanSchema.virtual('totalCourseFee').get(function () {
  return (
    (Number(this.admissionFee) || 0) +
    (Number(this.bookFee) || 0) +
    (Number(this.certificateFee) || 0) +
    (Number(this.monthlyFee) || 0) * (Number(this.durationMonths) || 0)
  );
});

module.exports = mongoose.model('CourseFeePlan', courseFeePlanSchema);
