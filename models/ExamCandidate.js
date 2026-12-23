const mongoose = require('mongoose');

const examCandidateSchema = new mongoose.Schema({
  examPaperId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ExamPaper',
    default: null,
    index: true
  },
  registrationNumber: {
    type: String,
    required: true,
    trim: true,
    index: true
  },
  loginId: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    index: true
  },
  password: {
    type: String,
    required: true,
    trim: true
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
  dob: {
    type: String,
    default: '',
    trim: true
  },
  course: {
    type: String,
    default: '',
    trim: true
  },
  photo: {
    type: String,
    default: ''
  },
  phone: {
    type: String,
    default: '',
    trim: true
  },
  sourceType: {
    type: String,
    enum: ['manual', 'fee', 'student', 'admission', 'competition'],
    default: 'manual'
  },
  sourceId: {
    type: String,
    default: ''
  },
  candidateType: {
    type: String,
    enum: ['niict', 'external'],
    default: 'niict',
    index: true
  },
  instituteName: {
    type: String,
    default: 'NIICT Computer Institute Janghai',
    trim: true
  },
  // Center Manager MUST grant permission before student can start the exam
  permissionGranted: {
    type: Boolean,
    default: false,
    index: true
  },
  examStatus: {
    type: String,
    enum: ['not_started', 'in_progress', 'submitted'],
    default: 'not_started',
    index: true
  },
  startedAt: { type: Date, default: null },
  submittedAt: { type: Date, default: null },
  answers: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  },
  markedForReview: {
    type: [Number],
    default: []
  },
  score: { type: Number, default: 0 },
  totalMarks: { type: Number, default: 0 },
  correctCount: { type: Number, default: 0 },
  wrongCount: { type: Number, default: 0 },
  unattemptedCount: { type: Number, default: 0 },
  totalQuestionsAttempted: { type: Number, default: 0 },
  percentage: { type: Number, default: 0 },
  timeTakenSeconds: { type: Number, default: 0 }
}, {
  timestamps: true
});

module.exports = mongoose.model('ExamCandidate', examCandidateSchema);
