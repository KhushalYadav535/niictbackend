const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const Student = require('../models/Student');
const Result = require('../models/Result');
const Admission = require('../models/Admission');
const StudentFee = require('../models/StudentFee');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const escapeRegex = (str = '') => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const dobMatches = (recordDob, inputDob) => {
  if (!inputDob || !recordDob) return true;
  const r = new Date(recordDob);
  const i = new Date(inputDob);
  if (isNaN(r.getTime()) || isNaN(i.getTime())) return true;
  return Math.abs(r.getTime() - i.getTime()) <= 36 * 60 * 60 * 1000;
};

const JWT_SECRET = process.env.JWT_SECRET || 'franchise_secret_key';

function extractFranchiseIdFromToken(req) {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) return null;
    const token = auth.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);
    return decoded?.id || null;
  } catch {
    return null;
  }
}

// Set up multer for file uploads
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = path.join(__dirname, '../uploads/students');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({ 
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
  fileFilter: (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|pdf/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    
    if (extname && mimetype) {
      return cb(null, true);
    } else {
      cb(new Error('Only jpeg, jpg, png, pdf files are allowed'));
    }
  }
});

// Upload fields
const uploadFields = upload.fields([
  { name: 'profilePhoto', maxCount: 1 },
  { name: 'marksheetCertificate', maxCount: 1 },
  { name: 'aadharCard', maxCount: 1 }
]);

// Get all students (optionally filtered by franchiseId, status, session, resultStatus)
router.get('/', async (req, res) => {
  try {
    const { status, session, franchiseId, resultStatus } = req.query;
    let filter = {};
    if (status) filter.status = status;
    if (session) filter.session = session;
    if (resultStatus) filter.resultStatus = resultStatus;

    const resolvedFranchiseId = franchiseId || extractFranchiseIdFromToken(req);
    if (resolvedFranchiseId) {
      filter.franchiseId = resolvedFranchiseId;
    }

    const students = await Student.find(filter)
      .populate('franchiseId', 'instituteName centerCode district state')
      .sort({ createdAt: -1 });
    res.json(students);
  } catch (err) {
    console.error('Error fetching students:', err);
    res.status(500).json({ message: 'Failed to fetch students', error: err.message });
  }
});

// Bulk update exam details for selected students
router.patch('/bulk-exam', async (req, res) => {
  try {
    const { studentIds = [], examDetails } = req.body;
    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return res.status(400).json({ message: 'No students selected' });
    }
    await Student.updateMany(
      { _id: { $in: studentIds } },
      { $set: { examDetails } }
    );
    res.json({ message: 'Exam schedule updated for selected students' });
  } catch (err) {
    res.status(400).json({ message: 'Failed to update exam schedule', error: err.message });
  }
});

// Public Marksheet & Student Center Verification Endpoint (MUST BE BEFORE /:id)
router.get('/verify-marksheet', async (req, res) => {
  try {
    const rawQuery = (req.query.query || '').trim();
    const dob = (req.query.dob || '').trim();

    if (!rawQuery) {
      return res.status(400).json({
        verified: false,
        message: 'Please enter Roll Number, Enrollment / Student ID, or Student Name.'
      });
    }

    const cleanUpper = rawQuery.toUpperCase();
    const candidateIds = [rawQuery, cleanUpper];
    if (/^\d{1,6}$/.test(rawQuery)) {
      candidateIds.push(rawQuery.padStart(6, '0'));
    }

    // 1. Check Course Students (Franchise Study Centers + Center Marksheets)
    const studentOr = [{ studentId: { $in: candidateIds } }];
    if (dob) {
      studentOr.push({ studentName: new RegExp(`^${escapeRegex(rawQuery)}$`, 'i') });
    }
    const courseStudent = await Student.findOne({ $or: studentOr })
      .populate('franchiseId', 'instituteName centerCode ownerName district state instituteAddress status approvedAt');

    if (courseStudent) {
      if (dob && courseStudent.dob && !dobMatches(courseStudent.dob, dob)) {
        return res.status(404).json({
          verified: false,
          message: 'Student record found, but Date of Birth does not match. Please verify your DOB.'
        });
      }

      const f = courseStudent.franchiseId;
      const allottedCenter = f
        ? {
            isFranchise: true,
            centerName: f.instituteName,
            centerCode: f.centerCode || 'NIICT-ATC',
            directorName: f.ownerName,
            location: [f.district, f.state].filter(Boolean).join(', '),
            address: f.instituteAddress,
            centerStatus: f.status,
            verifiedCenter: f.status === 'approved'
          }
        : {
            isFranchise: false,
            centerName: 'NIICT Main Center (Janghai)',
            centerCode: 'NIICT-HO-001',
            directorName: 'NIICT Head Office',
            location: 'Janghai, Jaunpur (U.P.)',
            address: 'Janghai Station Road, Besides Nagrik Degree College, Janghai Jaunpur (U.P.)',
            centerStatus: 'approved',
            verifiedCenter: true
          };

      const marksheetIssued =
        courseStudent.resultStatus === 'generated' &&
        courseStudent.marks !== null &&
        courseStudent.marks !== undefined;

      return res.json({
        verified: true,
        recordType: 'course_student',
        marksheetIssued,
        verificationCode: `NIICT-VER-${courseStudent.studentId}`,
        student: {
          _id: courseStudent._id,
          studentId: courseStudent.studentId,
          studentName: courseStudent.studentName,
          fatherName: courseStudent.fatherName,
          motherName: courseStudent.motherName || '',
          dob: courseStudent.dob,
          course: courseStudent.courseInterest || courseStudent.courseType || 'Computer Course',
          session: courseStudent.session,
          semester: courseStudent.semester || 'Final',
          marks: courseStudent.marks,
          totalMarks: courseStudent.totalMarks || 100,
          percentage: courseStudent.marks,
          grade: courseStudent.grade || '',
          subjects: courseStudent.subjects || [],
          typingSpeedEng: courseStudent.typingSpeedEng,
          typingSpeedHin: courseStudent.typingSpeedHin,
          resultStatus: courseStudent.resultStatus || 'pending',
          feeStatus: courseStudent.status,
          issueDate: courseStudent.issueDate || courseStudent.updatedAt,
          profilePhoto: courseStudent.profilePhoto || '',
          examDetails: courseStudent.examDetails || null
        },
        allottedCenter
      });
    }

    // 2. Check Published Exam Results (Competition / State Exam)
    const numMatch = cleanUpper.match(/\d+/);
    const numPart = numMatch ? numMatch[0] : '';
    const resultOr = [{ rollNumber: cleanUpper }, { rollNumber: `NIICT${cleanUpper}` }];
    if (numPart) {
      resultOr.push({ numericRoll: numPart }, { rollNumber: `NIICT${numPart}` }, { rollNumber: numPart });
    }
    if (dob) {
      resultOr.push({ name: new RegExp(`^${escapeRegex(rawQuery)}$`, 'i') });
    }
    const examResult = await Result.findOne({ $or: resultOr, isPublished: true }).sort({ session: -1 });

    if (examResult) {
      if (dob && examResult.dob && !dobMatches(examResult.dob, dob)) {
        return res.status(404).json({
          verified: false,
          message: 'Result record found, but Date of Birth does not match.'
        });
      }

      return res.json({
        verified: true,
        recordType: 'exam_result',
        marksheetIssued: true,
        verificationCode: `NIICT-RES-${examResult.rollNumber}`,
        student: {
          _id: examResult._id,
          studentId: examResult.rollNumber,
          studentName: examResult.name,
          fatherName: examResult.fatherName,
          motherName: examResult.motherName || '',
          dob: examResult.dob || null,
          course: examResult.subject || 'GK & Computer Literacy',
          session: examResult.session || '2026-2027',
          semester: 'State Level Examination',
          marks: examResult.marks,
          totalMarks: examResult.totalMarks || 100,
          percentage: examResult.percentage ?? Math.round((Math.max(0, examResult.marks) / (examResult.totalMarks || 100)) * 100),
          grade: examResult.grade || 'A',
          rank: examResult.rank,
          resultStatus: 'generated',
          examStatus: examResult.status || 'Passed',
          issueDate: examResult.examDate || examResult.publishedAt || examResult.updatedAt,
          school: examResult.school || ''
        },
        allottedCenter: {
          isFranchise: false,
          centerName: 'NIICT Computer Institute Janghai — Main Center (Head Office)',
          centerCode: 'NIICT-HO-001',
          directorName: 'Controller of Examination, NIICT',
          location: 'Janghai, Jaunpur (U.P.)',
          address: 'Janghai Station Road, Besides Nagrik Degree College, Janghai Jaunpur (U.P.)',
          centerStatus: 'approved',
          verifiedCenter: true
        }
      });
    }

    // 3. Check Head Office Direct Admissions & Fee Student Records
    const admOr = [{ rollNumber: new RegExp(`^${escapeRegex(rawQuery)}$`, 'i') }];
    if (dob) {
      admOr.push({ name: new RegExp(`^${escapeRegex(rawQuery)}$`, 'i') });
    }
    const admission = await Admission.findOne({ $or: admOr });

    if (admission) {
      if (dob && admission.dateOfBirth && !dobMatches(admission.dateOfBirth, dob)) {
        return res.status(404).json({
          verified: false,
          message: 'Admission record found, but Date of Birth does not match.'
        });
      }

      const isAdmApproved = ['approved', 'Approved'].includes(admission.status);
      return res.json({
        verified: true,
        recordType: 'admission',
        marksheetIssued: false,
        verificationCode: `NIICT-ADM-${admission.rollNumber || String(admission._id).slice(-6).toUpperCase()}`,
        student: {
          _id: admission._id,
          studentId: admission.rollNumber || String(admission._id).slice(-6).toUpperCase(),
          studentName: admission.name,
          fatherName: admission.fathersName,
          motherName: admission.mothersName,
          dob: admission.dateOfBirth,
          course: admission.course,
          session: admission.admissionMonth || new Date(admission.dateOfAdmission || admission.createdAt).getFullYear().toString(),
          semester: 'Enrolled Course',
          marks: null,
          totalMarks: 100,
          resultStatus: 'pending',
          feeStatus: admission.status,
          issueDate: admission.dateOfAdmission || admission.applicationDate,
          profilePhoto: admission.image || ''
        },
        allottedCenter: {
          isFranchise: false,
          centerName: admission.centerName || 'NIICT Janghai (Main Center)',
          centerCode: 'NIICT-HO-001',
          directorName: 'NIICT Head Office',
          location: 'Janghai, Jaunpur (U.P.)',
          address: 'Janghai Station Road, Besides Nagrik Degree College, Janghai Jaunpur (U.P.)',
          centerStatus: isAdmApproved ? 'approved' : 'pending',
          verifiedCenter: isAdmApproved
        }
      });
    }

    const feeStudent = await StudentFee.findOne({ rollNumber: cleanUpper });
    if (feeStudent) {
      return res.json({
        verified: true,
        recordType: 'admission',
        marksheetIssued: false,
        verificationCode: `NIICT-FEE-${feeStudent.rollNumber}`,
        student: {
          _id: feeStudent._id,
          studentId: feeStudent.rollNumber,
          studentName: feeStudent.studentName,
          fatherName: feeStudent.fatherName || '',
          motherName: feeStudent.motherName || '',
          course: feeStudent.courseName,
          session: feeStudent.session,
          semester: 'Enrolled Course',
          marks: null,
          totalMarks: 100,
          resultStatus: 'pending',
          issueDate: feeStudent.admissionDate
        },
        allottedCenter: {
          isFranchise: false,
          centerName: 'NIICT Janghai (Main Center)',
          centerCode: 'NIICT-HO-001',
          directorName: 'NIICT Head Office',
          location: 'Janghai, Jaunpur (U.P.)',
          address: 'Janghai Station Road, Besides Nagrik Degree College, Janghai Jaunpur (U.P.)',
          centerStatus: 'approved',
          verifiedCenter: true
        }
      });
    }

    return res.status(404).json({
      verified: false,
      message: 'No official NIICT marksheet or enrollment record found for these details. Please check your Roll / Enrollment Number or contact your study center.'
    });
  } catch (err) {
    console.error('Error verifying marksheet:', err);
    res.status(500).json({ verified: false, message: 'Verification service error', error: err.message });
  }
});

// Get single student by ID
router.get('/:id', async (req, res) => {
  try {
    const student = await Student.findById(req.params.id)
      .populate('franchiseId', 'instituteName centerCode district state');
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }
    res.json(student);
  } catch (err) {
    console.error('Error fetching student:', err);
    res.status(500).json({ message: 'Failed to fetch student', error: err.message });
  }
});

// Create new student
router.post('/', uploadFields, async (req, res) => {
  try {
    const studentData = { ...req.body };

    // Link student to franchise center if provided or via franchise JWT
    if (!studentData.franchiseId) {
      const tokenFranchiseId = extractFranchiseIdFromToken(req);
      if (tokenFranchiseId) {
        studentData.franchiseId = tokenFranchiseId;
      }
    }

    // Handle file uploads
    if (req.files) {
      if (req.files.profilePhoto) {
        studentData.profilePhoto = '/uploads/students/' + req.files.profilePhoto[0].filename;
      }
      if (req.files.marksheetCertificate) {
        studentData.marksheetCertificate = '/uploads/students/' + req.files.marksheetCertificate[0].filename;
      }
      if (req.files.aadharCard) {
        studentData.aadharCard = '/uploads/students/' + req.files.aadharCard[0].filename;
      }
    }
    
    const student = new Student(studentData);
    const savedStudent = await student.save();
    
    res.status(201).json({
      message: 'Student added successfully',
      student: savedStudent
    });
  } catch (err) {
    console.error('Error adding student:', err);
    if (err.code === 11000) {
      return res.status(400).json({ message: 'Email or student ID already exists' });
    }
    res.status(400).json({ message: 'Failed to add student', error: err.message });
  }
});

// Update student
router.put('/:id', uploadFields, async (req, res) => {
  try {
    const studentData = { ...req.body };
    
    // Handle file uploads
    if (req.files) {
      if (req.files.profilePhoto) {
        studentData.profilePhoto = '/uploads/students/' + req.files.profilePhoto[0].filename;
      }
      if (req.files.marksheetCertificate) {
        studentData.marksheetCertificate = '/uploads/students/' + req.files.marksheetCertificate[0].filename;
      }
      if (req.files.aadharCard) {
        studentData.aadharCard = '/uploads/students/' + req.files.aadharCard[0].filename;
      }
    }
    
    const student = await Student.findByIdAndUpdate(
      req.params.id,
      studentData,
      { new: true, runValidators: true }
    );
    
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }
    
    res.json({ message: 'Student updated successfully', student });
  } catch (err) {
    console.error('Error updating student:', err);
    res.status(400).json({ message: 'Failed to update student', error: err.message });
  }
});

// Update student status (pending/paid)
router.patch('/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    if (!['pending', 'paid'].includes(status)) {
      return res.status(400).json({ message: 'Invalid status. Must be pending or paid' });
    }
    
    const student = await Student.findByIdAndUpdate(
      req.params.id,
      { status: status },
      { new: true }
    );
    
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }
    
    res.json({ message: 'Student status updated successfully', student });
  } catch (err) {
    console.error('Error updating status:', err);
    res.status(400).json({ message: 'Failed to update status', error: err.message });
  }
});

// Update student marks / typing / result status
router.patch('/:id/marks', async (req, res) => {
  try {
    const {
      marks,
      totalMarks,
      grade,
      subjects,
      semester,
      resultStatus,
      typingSpeedEng,
      typingSpeedHin,
      issueDate
    } = req.body;

    const update = {};
    if (marks !== undefined) update.marks = marks === '' || marks === null ? null : Number(marks);
    if (totalMarks !== undefined) update.totalMarks = Number(totalMarks) || 100;
    if (grade !== undefined) update.grade = grade;
    if (Array.isArray(subjects)) update.subjects = subjects;
    if (semester !== undefined) update.semester = semester;
    if (resultStatus !== undefined) update.resultStatus = resultStatus;
    if (typingSpeedEng !== undefined) update.typingSpeedEng = typingSpeedEng === '' || typingSpeedEng === null ? null : Number(typingSpeedEng);
    if (typingSpeedHin !== undefined) update.typingSpeedHin = typingSpeedHin === '' || typingSpeedHin === null ? null : Number(typingSpeedHin);
    if (issueDate !== undefined) update.issueDate = issueDate;

    // Auto-derive grade & resultStatus if marks provided and grade omitted
    if (update.marks !== undefined && update.marks !== null && !update.grade) {
      const m = update.marks;
      update.grade = m >= 85 ? 'A+' : m >= 75 ? 'A' : m >= 60 ? 'B' : m >= 45 ? 'C' : m >= 33 ? 'D' : 'F';
      if (!update.resultStatus) update.resultStatus = 'generated';
      if (!update.issueDate) update.issueDate = new Date();
    }

    const student = await Student.findByIdAndUpdate(
      req.params.id,
      { $set: update },
      { new: true, runValidators: true }
    );
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }
    res.json({ message: 'Marks updated successfully', student });
  } catch (err) {
    res.status(400).json({ message: 'Failed to update marks', error: err.message });
  }
});

// Delete student
router.delete('/:id', async (req, res) => {
  try {
    const student = await Student.findByIdAndDelete(req.params.id);
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }
    res.json({ message: 'Student deleted successfully' });
  } catch (err) {
    console.error('Error deleting student:', err);
    res.status(500).json({ message: 'Failed to delete student', error: err.message });
  }
});

module.exports = router;
