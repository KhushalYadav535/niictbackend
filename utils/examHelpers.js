const ExamCandidate = require('../models/ExamCandidate');
const ExamPaper = require('../models/ExamPaper');

const sanitizeText = (v) => (v === undefined || v === null ? '' : String(v).trim());

function formatDobIso(dobVal) {
  if (!dobVal) return '';
  if (dobVal instanceof Date) {
    if (isNaN(dobVal.getTime())) return '';
    return dobVal.toISOString().split('T')[0];
  }
  const s = sanitizeText(dobVal);
  if (!s) return '';
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  const dmyMatch = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (dmyMatch) {
    return `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
  }
  const dt = new Date(s);
  return isNaN(dt.getTime()) ? '' : dt.toISOString().split('T')[0];
}

function formatDobPassword(dobVal) {
  const s = sanitizeText(dobVal);
  if (!s) return '';
  if (dobVal instanceof Date) {
    if (isNaN(dobVal.getTime())) return '';
    const dd = String(dobVal.getUTCDate()).padStart(2, '0');
    const mm = String(dobVal.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = dobVal.getUTCFullYear();
    return `${dd}${mm}${yyyy}`;
  }
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return `${isoMatch[3]}${isoMatch[2]}${isoMatch[1]}`;
  }
  const dmyMatch = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (dmyMatch) {
    return `${dmyMatch[1].padStart(2, '0')}${dmyMatch[2].padStart(2, '0')}${dmyMatch[3]}`;
  }
  const dt = new Date(s);
  if (!isNaN(dt.getTime())) {
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = dt.getUTCFullYear();
    return `${dd}${mm}${yyyy}`;
  }
  return '';
}

async function syncFeeStudentToExamCandidate(studentFee, previousDob = null) {
  if (!studentFee) return null;

  const reg = sanitizeText(studentFee.rollNumber);
  if (!reg) return null;

  const dobIso = formatDobIso(studentFee.dateOfBirth);
  const dobPass = formatDobPassword(dobIso || studentFee.dateOfBirth);
  const prevDobPass = formatDobPassword(previousDob);

  const existing = await ExamCandidate.findOne({
    $or: [
      { sourceType: 'fee', sourceId: String(studentFee._id) },
      { registrationNumber: reg },
      { loginId: new RegExp(`^${reg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
    ]
  });

  if (existing) {
    existing.studentName = sanitizeText(studentFee.studentName) || existing.studentName;
    existing.fatherName = sanitizeText(studentFee.fatherName);
    existing.dob = dobIso || existing.dob;
    existing.course = sanitizeText(studentFee.courseName) || existing.course;
    existing.photo = studentFee.photo || existing.photo || '';
    existing.phone = sanitizeText(studentFee.phone);
    if (
      dobPass &&
      (!existing.password ||
        existing.password === existing.registrationNumber ||
        (prevDobPass && existing.password === prevDobPass))
    ) {
      existing.password = dobPass;
    }
    await existing.save();
    return existing;
  }

  const activePaper = await ExamPaper.findOne({ isActive: true }).sort({ createdAt: -1 });
  const created = await ExamCandidate.create({
    examPaperId: activePaper?._id || null,
    registrationNumber: reg,
    loginId: reg,
    password: dobPass || reg,
    studentName: sanitizeText(studentFee.studentName),
    fatherName: sanitizeText(studentFee.fatherName),
    dob: dobIso,
    course: sanitizeText(studentFee.courseName),
    photo: studentFee.photo || '',
    phone: sanitizeText(studentFee.phone),
    sourceType: 'fee',
    sourceId: String(studentFee._id),
    permissionGranted: false
  });
  return created;
}

module.exports = {
  formatDobIso,
  formatDobPassword,
  syncFeeStudentToExamCandidate
};
