const mongoose = require('mongoose');

const feeSettingSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true,
    default: 'default'
  },
  autoGenerateOnMonthStart: {
    type: Boolean,
    default: true
  },
  monthlyDueDay: {
    type: Number,
    default: 10,
    min: 1,
    max: 28
  },
  lastAutoBilledMonth: {
    type: String,
    default: ''
  },
  lastAutoRunAt: {
    type: Date,
    default: null
  },
  lastAutoCreatedCount: {
    type: Number,
    default: 0
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('FeeSetting', feeSettingSchema);
