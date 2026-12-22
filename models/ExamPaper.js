const mongoose = require('mongoose');

const examQuestionSchema = new mongoose.Schema({
  questionEn: { type: String, default: '', trim: true },
  questionHi: { type: String, default: '', trim: true },
  optionsEn: {
    type: [String],
    default: ['', '', '', '']
  },
  optionsHi: {
    type: [String],
    default: ['', '', '', '']
  },
  correctAnswer: {
    type: Number,
    default: 0,
    min: 0,
    max: 3
  },
  marks: {
    type: Number,
    default: 1,
    min: 0
  }
});

const examPaperSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true
  },
  course: {
    type: String,
    default: 'All Courses',
    trim: true
  },
  session: {
    type: String,
    default: '2026-2027',
    trim: true
  },
  durationMinutes: {
    type: Number,
    default: 90,
    min: 1
  },
  totalQuestionsTarget: {
    type: Number,
    default: 100,
    min: 1
  },
  marksPerQuestion: {
    type: Number,
    default: 1,
    min: 0
  },
  isManagerApproved: {
    type: Boolean,
    default: false
  },
  isActive: {
    type: Boolean,
    default: true
  },
  instructions: {
    type: String,
    default:
      '1. सभी प्रश्न अनिवार्य हैं।\n2. परीक्षा की कुल अवधि 90 मिनट है और कुल 100 बहुविकल्पीय प्रश्न (MCQs) हैं।\n3. प्रश्न पत्र हिन्दी और English दोनों भाषाओं में उपलब्ध है।\n4. समय समाप्त होने पर परीक्षा स्वतः Submit हो जाएगी।'
  },
  questions: {
    type: [examQuestionSchema],
    default: []
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('ExamPaper', examPaperSchema);
